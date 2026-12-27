'use strict';
// Android policy-key registration/rotation and pairing approval (plan §4.11, §8.7):
// Firebase-authenticated writes that bind the Android-keystore policy key to the account,
// revoke the prior epoch on rotation and turn a browser pairing session into an approved
// session carrying the SAS transcript and the encrypted initial policy envelope.

const { base64urlDecode, sha256Hex, verifyP256P1363 } = require('./crypto');
const { canonicalize } = require('./json');
const { keyRegisterSigningMessage, sasTranscriptOf } = require('./protocol');
const {
  isUuid,
  isKeyId,
  isP256PointB64u,
  isSha256Hex,
  isB64uOfBytes,
  hasExactKeys,
  envelopeHeaderIssue,
} = require('./validators');
const { ApiError } = require('./errors');
const { hashForLog, logEvent } = require('./observe');
const {
  COL,
  HOUR_MS,
  idempotencyRef,
  idempotencyRecord,
  idempotencyReplay,
  revocationOf,
} = require('./store');
const { authenticateAndroid, enforceRateLimit, ipRateSuffix } = require('./auth');
const { isRecentAuthentication } = require('../guest-transition-logic');

const KEY_REGISTER_KEYS = ['keyId', 'policyEpoch', 'algorithm', 'publicKey', 'proofSignature', 'requestId'];
const APPROVE_KEYS = [
  'deviceId', 'androidPolicyKeyId', 'androidPolicyPublicKey', 'policyEpoch', 'sasConfirmed',
  'initialPolicyEnvelope', 'initialPolicyDigest', 'requestId',
];
const ENVELOPE_KEYS = ['header', 'ciphertext'];
const MAX_ENVELOPE_CIPHERTEXT_BYTES = 512 * 1024;
const PAIRING_APPROVE_ACCOUNT_HOURLY = 120;
const PAIRING_APPROVE_IP_HOURLY = 600;

/** Opaque envelope shape + metadata + size (§8.7); returns the ciphertext bytes. */
function validateEnvelope(envelope) {
  if (!hasExactKeys(envelope, ENVELOPE_KEYS)) throw new ApiError('POLICY_ENVELOPE_INVALID');
  if (envelopeHeaderIssue(envelope.header) !== null) throw new ApiError('POLICY_ENVELOPE_INVALID');
  const ciphertext = base64urlDecode(envelope.ciphertext);
  if (!ciphertext || ciphertext.length < 16) throw new ApiError('POLICY_ENVELOPE_INVALID');
  if (ciphertext.length > MAX_ENVELOPE_CIPHERTEXT_BYTES) throw new ApiError('POLICY_CAPACITY_EXCEEDED');
  return ciphertext;
}

async function registerPolicyKey(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  const uid = auth.uid;
  const body = ctx.body;
  if (!hasExactKeys(body, KEY_REGISTER_KEYS) || !isKeyId(body.keyId) || !isUuid(body.policyEpoch) ||
      body.algorithm !== 'ES256-P256' || !isP256PointB64u(body.publicKey) ||
      !isB64uOfBytes(body.proofSignature, 64) || !isUuid(body.requestId)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const message = keyRegisterSigningMessage({
    accountUid: uid,
    keyId: body.keyId,
    policyEpoch: body.policyEpoch,
    algorithm: body.algorithm,
    publicKey: body.publicKey,
    requestId: body.requestId,
  });
  if (!verifyP256P1363(base64urlDecode(body.publicKey), message, base64urlDecode(body.proofSignature))) {
    throw new ApiError('KEY_PROOF_INVALID');
  }
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, uid, ctx.requestId);
  const accountRef = ctx.db.doc(`${COL.accounts}/${uid}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, accountSnap] = await Promise.all([tx.get(idemRef), tx.get(accountRef)]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    const existing = accountSnap.exists ? accountSnap.data() : null;

    if (existing && existing.policyEpoch === body.policyEpoch) {
      if (existing.policyKeyId !== body.keyId || existing.policyPublicKey !== body.publicKey) {
        throw new ApiError('POLICY_KEY_CONFLICT');
      }
      const responseBody = {
        keyId: body.keyId,
        policyEpoch: body.policyEpoch,
        status: 'already_registered',
        registeredAtServerMs: existing.keyRegisteredAtServerMs,
      };
      tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
      return { status: 200, body: responseBody };
    }

    const revokedDeviceIds = [];
    if (existing) {
      // New epoch = phone recovery. §4.11's "existing account-recovery authorization" is
      // the repo's recent-authentication gate (guest-transition-logic §8.4).
      if (!isRecentAuthentication(auth.token, Math.floor(nowMs / 1000))) {
        throw new ApiError('REAUTH_REQUIRED');
      }
      const devicesSnap = await tx.get(ctx.db.collection(COL.devices).where('accountUid', '==', uid));
      for (const doc of devicesSnap.docs) {
        const device = doc.data();
        if (device.deviceStatus === 'revoked' && device.revocation) continue;
        tx.set(doc.ref, {
          deviceStatus: 'revoked',
          revocation: revocationOf({
            controlKey: ctx.deps.controlKey,
            device: { ...device, deviceId: doc.id, accountUid: uid, policyEpoch: device.policyEpoch },
            reasonCode: 'android_key_epoch_rotated',
            revokedAtServerMs: nowMs,
          }),
          pendingUnpairRequest: null,
        }, { merge: true });
        revokedDeviceIds.push(doc.id);
      }
    }

    const responseBody = {
      keyId: body.keyId,
      policyEpoch: body.policyEpoch,
      status: 'registered',
      registeredAtServerMs: nowMs,
    };
    tx.set(accountRef, {
      accountUid: uid,
      policyKeyId: body.keyId,
      policyEpoch: body.policyEpoch,
      policyPublicKey: body.publicKey,
      policyKeyAlgorithm: body.algorithm,
      keyRegisteredAtServerMs: nowMs,
      createdAtServerMs: existing && existing.createdAtServerMs != null ? existing.createdAtServerMs : nowMs,
      updatedAtServerMs: nowMs,
    }, { merge: true });
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody, rotated: Boolean(existing), revokedDeviceIds };
  });

  if (outcome.revokedDeviceIds) {
    for (const deviceId of outcome.revokedDeviceIds) ctx.deps.presenceCache.delete(deviceId);
  }
  const logged = outcome.replay ? outcome.replay.body : outcome.body;
  logEvent(ctx.deps, 'info', 'policy_key_registered', {
    account: hashForLog(uid),
    status: logged.status,
    rotated: outcome.rotated === true,
    replayed: !!outcome.replay,
    revokedDevices: outcome.revokedDeviceIds ? outcome.revokedDeviceIds.length : 0,
  });
  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  return { status: outcome.status, json: outcome.body };
}

async function approvePairing(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  const uid = auth.uid;
  await enforceRateLimit(ctx.db, `rate-limits/browserPairingApprove_${uid}`,
    PAIRING_APPROVE_ACCOUNT_HOURLY, HOUR_MS, ctx.nowMs);
  await enforceRateLimit(ctx.db, `rate-limits/browserPairingApproveIp_${ipRateSuffix(ctx.sourceIp)}`,
    PAIRING_APPROVE_IP_HOURLY, HOUR_MS, ctx.nowMs);
  const body = ctx.body;
  if (!hasExactKeys(body, APPROVE_KEYS) || !isUuid(body.deviceId) || !isKeyId(body.androidPolicyKeyId) ||
      !isP256PointB64u(body.androidPolicyPublicKey) || !isUuid(body.policyEpoch) ||
      typeof body.sasConfirmed !== 'boolean' || !isSha256Hex(body.initialPolicyDigest) ||
      !isUuid(body.requestId)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (body.sasConfirmed !== true) throw new ApiError('SAS_NOT_CONFIRMED');
  validateEnvelope(body.initialPolicyEnvelope);
  const header = body.initialPolicyEnvelope.header;
  if (header.accountUid !== uid || header.deviceId !== body.deviceId ||
      header.policyEpoch !== body.policyEpoch ||
      header.androidPolicyKeyId !== body.androidPolicyKeyId) {
    throw new ApiError('POLICY_ENVELOPE_INVALID');
  }

  const sessionId = ctx.params.sessionId;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, uid, ctx.requestId);
  const sessionRef = ctx.db.doc(`${COL.pairingSessions}/${sessionId}`);
  const accountRef = ctx.db.doc(`${COL.accounts}/${uid}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, sessionSnap, accountSnap] = await Promise.all([
      tx.get(idemRef), tx.get(sessionRef), tx.get(accountRef),
    ]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!sessionSnap.exists) throw new ApiError('NOT_FOUND');
    const session = sessionSnap.data();
    const account = accountSnap.exists ? accountSnap.data() : null;
    if (!account || account.policyEpoch !== body.policyEpoch ||
        account.policyKeyId !== body.androidPolicyKeyId ||
        account.policyPublicKey !== body.androidPolicyPublicKey) {
      throw new ApiError('POLICY_KEY_CONFLICT');
    }
    if (body.deviceId !== session.deviceId) throw new ApiError('VALIDATION_FAILED');

    const state = session.state;
    if ((state === 'waiting_for_android' || state === 'approved') && nowMs >= session.expiresAtServerMs) {
      throw new ApiError('PAIRING_EXPIRED');
    }
    if (state === 'approved') {
      const same = session.androidUid === uid &&
        session.androidPolicyKeyId === body.androidPolicyKeyId &&
        session.androidPolicyPublicKey === body.androidPolicyPublicKey &&
        session.policyEpoch === body.policyEpoch &&
        session.initialPolicyDigest === body.initialPolicyDigest &&
        canonicalize(session.initialPolicyEnvelope) === canonicalize(body.initialPolicyEnvelope);
      if (!same) throw new ApiError('PAIRING_STATE_INVALID');
      const responseBody = {
        sessionId,
        state: 'approved',
        deviceId: session.deviceId,
        approvedAtServerMs: session.approvedAtServerMs,
      };
      tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
      return { status: 200, body: responseBody, alreadyApproved: true };
    }
    if (state !== 'waiting_for_android') throw new ApiError('PAIRING_STATE_INVALID');

    const approved = {
      ...session,
      androidUid: uid,
      androidPolicyKeyId: body.androidPolicyKeyId,
      androidPolicyPublicKey: body.androidPolicyPublicKey,
      policyEpoch: body.policyEpoch,
      initialPolicyRevision: header.revision,
      initialPolicyDigest: body.initialPolicyDigest,
      initialPolicyEnvelope: body.initialPolicyEnvelope,
    };
    const sasTranscript = sasTranscriptOf(approved);
    const responseBody = {
      sessionId,
      state: 'approved',
      deviceId: session.deviceId,
      approvedAtServerMs: nowMs,
    };
    tx.set(sessionRef, {
      state: 'approved',
      androidUid: uid,
      androidPolicyKeyId: approved.androidPolicyKeyId,
      androidPolicyPublicKey: approved.androidPolicyPublicKey,
      policyEpoch: approved.policyEpoch,
      initialPolicyRevision: approved.initialPolicyRevision,
      initialPolicyDigest: approved.initialPolicyDigest,
      initialPolicyEnvelope: approved.initialPolicyEnvelope,
      sasTranscript,
      approvedAtServerMs: nowMs,
    }, { merge: true });
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody, approvedNow: true };
  });

  if (outcome.replay) {
    logEvent(ctx.deps, 'info', 'pairing_approve_replay', { account: hashForLog(uid) });
    return { status: outcome.replay.status, json: outcome.replay.body };
  }
  if (outcome.approvedNow) {
    logEvent(ctx.deps, 'info', 'pairing_approved', {
      account: hashForLog(uid), device: hashForLog(outcome.body.deviceId),
    });
  }
  return { status: outcome.status, json: outcome.body };
}

module.exports = {
  MAX_ENVELOPE_CIPHERTEXT_BYTES,
  validateEnvelope,
  registerPolicyKey,
  approvePairing,
};
