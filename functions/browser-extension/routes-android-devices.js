'use strict';
// Android device management routes (plan §4.11, §8.7): paginated device list, opaque
// per-device policy envelope publication, revocation with a signed control receipt and the
// approved/denied unpair decision. Every route derives the account UID from the verified
// Firebase token and takes deviceId from the route.

const { sha256Hex } = require('./crypto');
const { canonicalize } = require('./json');
const {
  isUuid,
  isKeyId,
  isUint64Decimal,
  isRfc3339Utc,
  hasExactKeys,
  UNPAIR_DECISIONS,
  REVOKE_REASONS,
} = require('./validators');
const { ApiError } = require('./errors');
const { hashForLog, logEvent } = require('./observe');
const {
  COL,
  DEVICE_LIST_PAGE_SIZE,
  idempotencyRef,
  idempotencyRecord,
  idempotencyReplay,
  deviceListItem,
  encodeDeviceCursor,
  decodeDeviceCursor,
  compareUint64,
  revocationOf,
} = require('./store');
const { authenticateAndroid } = require('./auth');
const { validateEnvelope } = require('./routes-android-pairing');

const POLICY_KEYS = [
  'requestId', 'policyEpoch', 'policyRevision', 'issuedAtUtc', 'androidPolicyKeyId', 'envelope',
];
const REVOKE_KEYS = ['requestId', 'reasonCode'];
const UNPAIR_DECISION_KEYS = ['requestId', 'unpairRequestId', 'decision'];

async function listDevices(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  let cursor = null;
  const rawCursor = ctx.query.cursor;
  if (rawCursor !== undefined) {
    if (typeof rawCursor !== 'string') throw new ApiError('VALIDATION_FAILED');
    cursor = decodeDeviceCursor(rawCursor);
    if (!cursor) throw new ApiError('VALIDATION_FAILED');
  }
  let query = ctx.db.collection(COL.devices)
    .where('accountUid', '==', auth.uid)
    .orderBy('createdAtServerMs', 'asc')
    .orderBy('deviceId', 'asc')
    .limit(DEVICE_LIST_PAGE_SIZE + 1);
  if (cursor) query = query.startAfter(cursor.createdAtServerMs, cursor.deviceId);
  const snap = await query.get();
  const docs = snap.docs.slice(0, DEVICE_LIST_PAGE_SIZE);
  const devices = docs.map((doc) =>
    deviceListItem({ ...doc.data(), deviceId: doc.id }, ctx.nowMs, ctx.deps.presenceCache));
  const last = docs[docs.length - 1];
  const nextCursor = snap.docs.length > DEVICE_LIST_PAGE_SIZE
    ? encodeDeviceCursor({ createdAtServerMs: last.get('createdAtServerMs'), deviceId: last.id })
    : null;
  return { status: 200, json: { devices, nextCursor } };
}

async function publishPolicy(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  const uid = auth.uid;
  const body = ctx.body;
  if (!hasExactKeys(body, POLICY_KEYS) || !isUuid(body.requestId) || !isUuid(body.policyEpoch) ||
      !isUint64Decimal(body.policyRevision) || !isRfc3339Utc(body.issuedAtUtc) ||
      !isKeyId(body.androidPolicyKeyId)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  validateEnvelope(body.envelope);
  const header = body.envelope.header;
  const { deviceId } = ctx.params;
  if (header.accountUid !== uid || header.deviceId !== deviceId ||
      header.policyEpoch !== body.policyEpoch || header.revision !== body.policyRevision ||
      header.issuedAtUtc !== body.issuedAtUtc ||
      header.androidPolicyKeyId !== body.androidPolicyKeyId) {
    throw new ApiError('POLICY_ENVELOPE_INVALID');
  }

  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, uid, ctx.requestId);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const accountRef = ctx.db.doc(`${COL.accounts}/${uid}`);
  const policyRef = ctx.db.doc(`${COL.devicePolicies}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, deviceSnap, accountSnap, policySnap] = await Promise.all([
      tx.get(idemRef), tx.get(deviceRef), tx.get(accountRef), tx.get(policyRef),
    ]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('NOT_FOUND');
    const device = deviceSnap.data();
    if (device.accountUid !== uid) throw new ApiError('FORBIDDEN');
    const account = accountSnap.exists ? accountSnap.data() : null;
    if (!account || account.policyEpoch !== body.policyEpoch ||
        account.policyKeyId !== body.androidPolicyKeyId) {
      throw new ApiError('POLICY_KEY_CONFLICT');
    }
    if (device.deviceStatus === 'revoked') throw new ApiError('DEVICE_STATE_CONFLICT');
    if (device.policyEpoch !== body.policyEpoch) throw new ApiError('POLICY_REVISION_CONFLICT');

    const responseBody = {
      deviceId,
      policyEpoch: body.policyEpoch,
      policyRevision: body.policyRevision,
      envelopeStored: true,
      requestId: ctx.requestId,
    };

    let alreadyStored = false;
    if (policySnap.exists) {
      const stored = policySnap.data();
      if (stored.policyEpoch !== body.policyEpoch) throw new ApiError('POLICY_REVISION_CONFLICT');
      const cmp = compareUint64(body.policyRevision, stored.policyRevision);
      if (cmp < 0) throw new ApiError('POLICY_REVISION_CONFLICT');
      if (cmp === 0) {
        if (canonicalize(stored.envelope) !== canonicalize(body.envelope)) {
          throw new ApiError('POLICY_REVISION_INTEGRITY_CONFLICT');
        }
        alreadyStored = true;
      }
    }
    if (!alreadyStored) {
      tx.set(policyRef, {
        deviceId,
        policyEpoch: body.policyEpoch,
        policyRevision: body.policyRevision,
        issuedAtUtc: body.issuedAtUtc,
        envelope: body.envelope,
        storedAtServerMs: nowMs,
      });
      tx.set(deviceRef, { activePolicyRevision: body.policyRevision }, { merge: true });
    }
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody, stored: !alreadyStored };
  });

  const logged = outcome.replay ? outcome.replay.body : outcome.body;
  logEvent(ctx.deps, 'info', 'policy_published', {
    device: hashForLog(deviceId),
    revision: logged.policyRevision,
    stored: outcome.stored === true,
    replayed: !!outcome.replay,
  });
  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  return { status: outcome.status, json: outcome.body };
}

async function revokeDevice(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  const uid = auth.uid;
  const body = ctx.body;
  if (!hasExactKeys(body, REVOKE_KEYS) || !isUuid(body.requestId) ||
      !REVOKE_REASONS.has(body.reasonCode)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const { deviceId } = ctx.params;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, uid, ctx.requestId);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, deviceSnap] = await Promise.all([tx.get(idemRef), tx.get(deviceRef)]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('NOT_FOUND');
    const device = { ...deviceSnap.data(), deviceId };
    if (device.accountUid !== uid) throw new ApiError('FORBIDDEN');

    let responseBody;
    if (device.deviceStatus === 'revoked' && device.revocation && device.revocation.receiptId) {
      responseBody = {
        deviceId,
        deviceStatus: 'revoked',
        receiptId: device.revocation.receiptId,
        revokedAtServerMs: device.revocation.revokedAtServerMs,
        alreadyRevoked: true,
      };
    } else {
      const revocation = revocationOf({
        controlKey: ctx.deps.controlKey,
        device,
        reasonCode: body.reasonCode,
        revokedAtServerMs: nowMs,
      });
      tx.set(deviceRef, {
        deviceStatus: 'revoked',
        revocation,
        pendingUnpairRequest: null,
      }, { merge: true });
      responseBody = {
        deviceId,
        deviceStatus: 'revoked',
        receiptId: revocation.receiptId,
        revokedAtServerMs: revocation.revokedAtServerMs,
        alreadyRevoked: false,
      };
    }
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody };
  });

  if (!outcome.replay) ctx.deps.presenceCache.delete(deviceId);
  const logged = outcome.replay ? outcome.replay.body : outcome.body;
  logEvent(ctx.deps, 'info', 'device_revoked', {
    device: hashForLog(deviceId),
    reason: body.reasonCode,
    alreadyRevoked: logged.alreadyRevoked,
    replayed: !!outcome.replay,
  });
  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  return { status: outcome.status, json: outcome.body };
}

async function unpairDecision(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  const uid = auth.uid;
  const body = ctx.body;
  if (!hasExactKeys(body, UNPAIR_DECISION_KEYS) || !isUuid(body.requestId) ||
      !isUuid(body.unpairRequestId) || !UNPAIR_DECISIONS.has(body.decision)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const { deviceId } = ctx.params;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, uid, ctx.requestId);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, deviceSnap] = await Promise.all([tx.get(idemRef), tx.get(deviceRef)]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('NOT_FOUND');
    const device = { ...deviceSnap.data(), deviceId };
    if (device.accountUid !== uid) throw new ApiError('FORBIDDEN');
    const pending = device.pendingUnpairRequest;
    if (!pending || pending.unpairRequestId !== body.unpairRequestId) {
      throw new ApiError('UNPAIR_REQUEST_INVALID');
    }

    let responseBody;
    if (body.decision === 'deny') {
      tx.set(deviceRef, { pendingUnpairRequest: null }, { merge: true });
      responseBody = {
        deviceId,
        unpairRequestId: body.unpairRequestId,
        decision: 'deny',
        deviceStatus: device.deviceStatus,
        receiptId: null,
      };
    } else {
      const revocation = revocationOf({
        controlKey: ctx.deps.controlKey,
        device,
        reasonCode: 'approved_unpair',
        revokedAtServerMs: nowMs,
      });
      tx.set(deviceRef, {
        deviceStatus: 'revoked',
        revocation,
        pendingUnpairRequest: null,
      }, { merge: true });
      responseBody = {
        deviceId,
        unpairRequestId: body.unpairRequestId,
        decision: 'approve',
        deviceStatus: 'revoked',
        receiptId: revocation.receiptId,
        alreadyRevoked: false,
      };
    }
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody };
  });

  if (!outcome.replay && body.decision === 'approve') ctx.deps.presenceCache.delete(deviceId);
  logEvent(ctx.deps, 'info', 'unpair_decision', {
    device: hashForLog(deviceId),
    decision: body.decision,
    replayed: !!outcome.replay,
  });
  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  return { status: outcome.status, json: outcome.body };
}

module.exports = {
  listDevices,
  publishPolicy,
  revokeDevice,
  unpairDecision,
};
