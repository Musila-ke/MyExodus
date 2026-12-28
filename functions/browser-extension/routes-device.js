'use strict';
// Authenticated browser device routes (plan §4.10, §4.11, §8.7): stateless ticket
// challenge, combined sync check-in, activation acknowledgement, unpair request and the
// revocation-scope receipt/acknowledgement pair. Identity comes only from the ticket + the
// device record.

const { randomUUID } = require('node:crypto');
const { base64urlDecode, sha256Hex, verifyP256P1363 } = require('./crypto');
const { canonicalize } = require('./json');
const {
  TICKET_PROTOCOL,
  TICKET_LIFETIME_MS,
  challengeSigningMessage,
  issueTicket,
  randomNonceB64u,
} = require('./protocol');
const {
  SCOPES,
  HOST_ACCESS,
  PRIVATE_WINDOW_COVERAGE,
  ENFORCEMENT,
  isUuid,
  isUint64Decimal,
  isSha256Hex,
  isNonNegativeInt,
  isSafeString,
  isB64uOfBytes,
  hasExactKeys,
} = require('./validators');
const { ApiError } = require('./errors');
const { hashForLog, logEvent } = require('./observe');
const {
  COL,
  HOUR_MS,
  PRESENCE_WRITE_COALESCE_MS,
  UNINSTALL_ROTATE_BELOW_MS,
  idempotencyRef,
  idempotencyRecord,
  idempotencyReplay,
  compareUint64,
} = require('./store');
const {
  verifyDeviceRequest,
  enforceRateLimit,
  ipRateSuffix,
  timeProofOf,
  isDeviceIdHeader,
} = require('./auth');
const { issueUninstallCapability } = require('./uninstall');
const { permissionLossKinds } = require('./browser-alerts');

const CHALLENGE_KEYS = ['method', 'path', 'requestId', 'bodySha256', 'scope', 'clientNonce'];
const SYNC_KEYS = [
  'lastPolicyEpoch', 'lastPolicyRevision', 'activeDatasetVersion', 'activeRuleDigest',
  'activeRuleCount', 'browserVersion', 'extensionVersion', 'hostAccess',
  'privateWindowCoverage', 'enforcement',
];
const ACK_KEYS = [
  'policyEpoch', 'policyRevision', 'datasetVersion', 'activeRuleDigest', 'activeRuleCount',
  'activationId',
];
const UNPAIR_KEYS = ['requestId', 'reasonCode'];
const REVOCATION_ACK_KEYS = [
  'receiptId', 'cleanupVerified', 'remainingOwnedDynamicRuleCount', 'requestId',
];
const NORMAL_ROUTE_NAMES = new Set(['sync', 'ack', 'events', 'unpair-request']);
const CHALLENGE_DEVICE_HOURLY = 120;
const CHALLENGE_IP_HOURLY = 600;

function deviceAuth(ctx, scope) {
  return verifyDeviceRequest({
    db: ctx.db,
    deps: ctx.deps,
    headers: ctx.headers,
    method: ctx.method,
    path: ctx.path,
    query: ctx.query,
    rawBody: ctx.rawBody,
    requestId: ctx.requestId,
    deviceId: ctx.params.deviceId,
    scope,
    nowMs: ctx.nowMs,
  });
}

function permittedChallengeRoute(deviceId, scope, method, path) {
  const base = `/api/v1/browser/devices/${deviceId}`;
  if (scope === 'normal') {
    return method === 'POST' && path.startsWith(`${base}/`) &&
      NORMAL_ROUTE_NAMES.has(path.slice(base.length + 1));
  }
  if (path === `${base}/revocation-receipt`) return method === 'GET';
  if (path === `${base}/revocation-ack`) return method === 'POST';
  return false;
}

async function issueChallenge(ctx) {
  const { deviceId } = ctx.params;
  if (!isDeviceIdHeader(ctx.headers, deviceId)) throw new ApiError('DEVICE_PROOF_INVALID');
  const body = ctx.body;
  if (!hasExactKeys(body, CHALLENGE_KEYS) ||
      (body.method !== 'GET' && body.method !== 'POST') ||
      typeof body.path !== 'string' || body.path.length < 1 || body.path.length > 256 ||
      !isUuid(body.requestId) || !isSha256Hex(body.bodySha256) ||
      !SCOPES.has(body.scope) || !isB64uOfBytes(body.clientNonce, 32)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const signature = base64urlDecode(ctx.headers['x-mx-challenge-signature'] || '');
  if (!signature || signature.length !== 64) throw new ApiError('DEVICE_PROOF_INVALID');

  await enforceRateLimit(ctx.db, `rate-limits/browserChallengeIp_${ipRateSuffix(ctx.sourceIp)}`,
    CHALLENGE_IP_HOURLY, HOUR_MS, ctx.nowMs);
  const snap = await ctx.db.doc(`${COL.devices}/${deviceId}`).get();
  if (!snap.exists) throw new ApiError('NOT_FOUND');
  const device = snap.data();

  const bodyJcsHash = sha256Hex(Buffer.from(canonicalize(body), 'utf8'));
  const message = challengeSigningMessage(deviceId, bodyJcsHash, ctx.requestId);
  const keyPoint = base64urlDecode(device.browserSigningPublicKey);
  if (!keyPoint || !verifyP256P1363(keyPoint, Buffer.from(message, 'utf8'), signature)) {
    throw new ApiError('DEVICE_PROOF_INVALID');
  }
  await enforceRateLimit(ctx.db, `rate-limits/browserChallengeDevice_${deviceId}`,
    CHALLENGE_DEVICE_HOURLY, HOUR_MS, ctx.nowMs);

  if (body.scope === 'normal' && device.deviceStatus === 'revoked') throw new ApiError('DEVICE_REVOKED');
  if (device.deviceStatus !== 'paired' && device.deviceStatus !== 'revoked') {
    throw new ApiError('DEVICE_STATE_CONFLICT');
  }
  if (body.scope === 'revocation' && device.deviceStatus !== 'revoked') {
    throw new ApiError('SCOPE_NOT_PERMITTED');
  }
  if (!permittedChallengeRoute(deviceId, body.scope, body.method, body.path)) {
    throw new ApiError('SCOPE_NOT_PERMITTED');
  }

  const signer = ctx.deps.ticketKeys[0];
  const expiresAtServerMs = ctx.nowMs + TICKET_LIFETIME_MS;
  const payload = {
    protocol: TICKET_PROTOCOL,
    keyId: signer.keyId,
    deviceId,
    method: body.method,
    path: body.path,
    bodySha256: body.bodySha256,
    requestId: ctx.requestId,
    clientNonce: body.clientNonce,
    challengeNonce: randomNonceB64u(),
    expiresAtServerMs,
    scope: body.scope,
  };
  const ticket = issueTicket({ keyId: signer.keyId, secret: signer.secret, payload });
  return {
    status: 200,
    json: {
      ticket,
      expiresAtServerMs,
      serverTimeMs: ctx.nowMs,
      serverTimeProof: timeProofOf(ctx.deps, deviceId, ctx.requestId, ctx.nowMs),
    },
  };
}

function validateSyncBody(body) {
  if (!hasExactKeys(body, SYNC_KEYS)) throw new ApiError('VALIDATION_FAILED');
  const bothNull = body.lastPolicyEpoch === null && body.lastPolicyRevision === null;
  const bothSet = isUuid(body.lastPolicyEpoch) && isUint64Decimal(body.lastPolicyRevision);
  if (!bothNull && !bothSet) throw new ApiError('VALIDATION_FAILED');
  if (body.activeDatasetVersion !== null && !isUint64Decimal(body.activeDatasetVersion)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (body.activeRuleDigest !== null && !isSha256Hex(body.activeRuleDigest)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (!isNonNegativeInt(body.activeRuleCount)) throw new ApiError('VALIDATION_FAILED');
  if (!isSafeString(body.browserVersion, 64) || !isSafeString(body.extensionVersion, 64)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (!HOST_ACCESS.has(body.hostAccess) || !PRIVATE_WINDOW_COVERAGE.has(body.privateWindowCoverage) ||
      !ENFORCEMENT.has(body.enforcement)) {
    throw new ApiError('VALIDATION_FAILED');
  }
}

async function syncDevice(ctx) {
  await deviceAuth(ctx, 'normal');
  const body = ctx.body;
  validateSyncBody(body);
  const { deviceId } = ctx.params;
  const nowMs = ctx.nowMs;
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const policyRef = ctx.db.doc(`${COL.devicePolicies}/${deviceId}`);
  const currentRef = ctx.db.doc(`${COL.datasetCurrent}/current`);

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [deviceSnap, policySnap, currentSnap] = await Promise.all([
      tx.get(deviceRef), tx.get(policyRef), tx.get(currentRef),
    ]);
    if (!deviceSnap.exists) throw new ApiError('TICKET_INVALID');
    const fresh = deviceSnap.data();
    if (fresh.deviceStatus === 'revoked') throw new ApiError('DEVICE_REVOKED');
    if (fresh.deviceStatus !== 'paired') throw new ApiError('DEVICE_STATE_CONFLICT');

    const patch = {};
    if (fresh.browserVersion !== body.browserVersion) patch.browserVersion = body.browserVersion;
    if (fresh.extensionVersion !== body.extensionVersion) patch.extensionVersion = body.extensionVersion;
    if (fresh.hostAccess !== body.hostAccess) patch.hostAccess = body.hostAccess;
    if (fresh.enforcement !== body.enforcement) patch.enforcement = body.enforcement;
    if (fresh.privateWindowCoverage !== body.privateWindowCoverage) {
      patch.privateWindowCoverage = body.privateWindowCoverage;
    }
    if (fresh.activeDatasetVersion !== body.activeDatasetVersion) {
      patch.activeDatasetVersion = body.activeDatasetVersion;
    }
    if (fresh.activeRuleDigest !== body.activeRuleDigest) patch.activeRuleDigest = body.activeRuleDigest;
    if (fresh.activeRuleCount !== body.activeRuleCount) patch.activeRuleCount = body.activeRuleCount;
    const lastSeenDue = !isNonNegativeInt(fresh.lastSeenAtServerMs) ||
      nowMs - fresh.lastSeenAtServerMs >= PRESENCE_WRITE_COALESCE_MS;
    if (lastSeenDue) patch.lastSeenAtServerMs = nowMs;

    let issued = null;
    const currentCap = fresh.uninstallCapability;
    const capFresh = currentCap && typeof currentCap.expiresAtServerMs === 'number' &&
      currentCap.expiresAtServerMs - nowMs >= UNINSTALL_ROTATE_BELOW_MS;
    if (!capFresh) {
      issued = issueUninstallCapability(nowMs);
      patch.uninstallCapability = {
        hash: issued.hash,
        issuedAtServerMs: nowMs,
        expiresAtServerMs: issued.expiresAtServerMs,
      };
      tx.set(ctx.db.doc(`${COL.uninstallCapabilities}/${issued.hash}`), {
        deviceId,
        accountUid: fresh.accountUid,
        createdAtServerMs: nowMs,
        expiresAtServerMs: issued.expiresAtServerMs,
        consumedAtServerMs: null,
      });
    }

    let policyEnvelope = null;
    if (policySnap.exists) {
      const policy = policySnap.data();
      const upToDate = body.lastPolicyEpoch === policy.policyEpoch &&
        body.lastPolicyRevision !== null &&
        compareUint64(body.lastPolicyRevision, policy.policyRevision) >= 0;
      if (!upToDate) policyEnvelope = policy.envelope;
    }

    let datasetManifest = null;
    if (currentSnap.exists) {
      const currentDoc = currentSnap.data();
      const manifest = currentDoc.manifest;
      const manifestVersion = currentDoc.datasetVersion ??
        (manifest && typeof manifest.datasetVersion === 'string' ? manifest.datasetVersion : null);
      if (isUint64Decimal(manifestVersion)) {
        const behind = body.activeDatasetVersion === null ||
          compareUint64(manifestVersion, body.activeDatasetVersion) > 0;
        if (behind) datasetManifest = manifest;
      }
    }

    const permissionChanged = patch.hostAccess !== undefined || patch.enforcement !== undefined ||
      patch.privateWindowCoverage !== undefined;
    // #187 (ADR #378): a real loss transition queues one durable partner-alert job per kind
    // in the same transaction, so a reported loss can never commit without its notification.
    const permissionLosses = permissionLossKinds(fresh, body);
    for (const kind of permissionLosses) {
      tx.set(ctx.db.doc(`${COL.permissionNotifications}/${randomUUID()}`), {
        deviceId,
        accountUid: fresh.accountUid,
        kind,
        status: 'PENDING',
        attempts: 0,
        createdAtServerMs: nowMs,
        updatedAtMs: nowMs,
      });
    }
    if (Object.keys(patch).length > 0) tx.set(deviceRef, patch, { merge: true });
    return {
      policyEnvelope,
      datasetManifest,
      permissionChanged,
      permissionLosses,
      uninstallSignalUrl: issued
        ? `${ctx.deps.publicBaseUrl}/api/v1/browser/uninstall-signal/${issued.capability}`
        : null,
      uninstallSignalExpiresAtServerMs: issued ? issued.expiresAtServerMs : null,
    };
  });

  ctx.deps.presenceCache.set(deviceId, nowMs);
  if (outcome.permissionChanged) {
    logEvent(ctx.deps, 'info', 'device_permission_changed', {
      device: hashForLog(deviceId),
      hostAccess: body.hostAccess,
      enforcement: body.enforcement,
      privateWindowCoverage: body.privateWindowCoverage,
    });
  }
  for (const kind of outcome.permissionLosses) {
    logEvent(ctx.deps, 'info', 'permission_alert_queued', { device: hashForLog(deviceId), kind });
  }
  return {
    status: 200,
    json: {
      deviceId,
      policyEnvelope: outcome.policyEnvelope,
      datasetManifest: outcome.datasetManifest,
      presence: 'accepted',
      policyFreshness: 'current',
      lastSuccessfulSyncAtServerMs: nowMs,
      uninstallSignalUrl: outcome.uninstallSignalUrl,
      uninstallSignalExpiresAtServerMs: outcome.uninstallSignalExpiresAtServerMs,
      serverTimeMs: nowMs,
      serverTimeProof: timeProofOf(ctx.deps, deviceId, ctx.requestId, nowMs),
      correlationId: ctx.requestId,
    },
  };
}

async function ackActivation(ctx) {
  await deviceAuth(ctx, 'normal');
  const body = ctx.body;
  if (!hasExactKeys(body, ACK_KEYS) || !isUuid(body.policyEpoch) || !isUint64Decimal(body.policyRevision) ||
      !isUint64Decimal(body.datasetVersion) || !isSha256Hex(body.activeRuleDigest) ||
      !isNonNegativeInt(body.activeRuleCount) || !isUuid(body.activationId)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const { deviceId } = ctx.params;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, deviceId, ctx.requestId);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, deviceSnap] = await Promise.all([tx.get(idemRef), tx.get(deviceRef)]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('TICKET_INVALID');
    const device = deviceSnap.data();
    if (device.deviceStatus === 'revoked') throw new ApiError('DEVICE_REVOKED');
    if (device.deviceStatus !== 'paired') throw new ApiError('DEVICE_STATE_CONFLICT');
    if (body.policyEpoch !== device.policyEpoch) throw new ApiError('POLICY_REVISION_CONFLICT');
    if (device.acknowledgedPolicyRevision != null &&
        compareUint64(body.policyRevision, device.acknowledgedPolicyRevision) < 0) {
      throw new ApiError('POLICY_REVISION_CONFLICT');
    }
    if (device.acknowledgedDatasetVersion != null &&
        compareUint64(body.datasetVersion, device.acknowledgedDatasetVersion) < 0) {
      throw new ApiError('POLICY_REVISION_CONFLICT');
    }
    tx.set(deviceRef, {
      acknowledgedPolicyRevision: body.policyRevision,
      acknowledgedDatasetVersion: body.datasetVersion,
      lastActivationId: body.activationId,
      activeRuleDigest: body.activeRuleDigest,
      activeRuleCount: body.activeRuleCount,
      lastAckAtServerMs: nowMs,
    }, { merge: true });
    const responseBody = {
      deviceId,
      activationId: body.activationId,
      policyEpoch: body.policyEpoch,
      policyRevision: body.policyRevision,
      datasetVersion: body.datasetVersion,
      acknowledged: true,
    };
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody };
  });

  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  logEvent(ctx.deps, 'info', 'activation_acked', { device: hashForLog(deviceId) });
  return { status: outcome.status, json: outcome.body };
}

async function requestUnpair(ctx) {
  await deviceAuth(ctx, 'normal');
  const body = ctx.body;
  if (!hasExactKeys(body, UNPAIR_KEYS) || !isUuid(body.requestId) ||
      body.reasonCode !== 'user_requested') {
    throw new ApiError('VALIDATION_FAILED');
  }
  const { deviceId } = ctx.params;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, deviceId, ctx.requestId);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, deviceSnap] = await Promise.all([tx.get(idemRef), tx.get(deviceRef)]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('TICKET_INVALID');
    const device = deviceSnap.data();
    if (device.deviceStatus === 'revoked') throw new ApiError('DEVICE_REVOKED');
    if (device.deviceStatus !== 'paired') throw new ApiError('DEVICE_STATE_CONFLICT');
    const responseBody = { status: 'pending_android_approval', requestId: ctx.requestId };
    if (!device.pendingUnpairRequest) {
      tx.set(deviceRef, {
        pendingUnpairRequest: {
          unpairRequestId: randomUUID(),
          requestId: ctx.requestId,
          reasonCode: 'user_requested',
          requestedAtServerMs: nowMs,
        },
      }, { merge: true });
    }
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody };
  });

  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  logEvent(ctx.deps, 'info', 'unpair_requested', { device: hashForLog(deviceId) });
  return { status: outcome.status, json: outcome.body };
}

async function getRevocationReceipt(ctx) {
  const { device } = await deviceAuth(ctx, 'revocation');
  if (!device.revocation || !device.revocation.receipt) throw new ApiError('NOT_FOUND');
  return { status: 200, json: device.revocation.receipt };
}

async function ackRevocation(ctx) {
  await deviceAuth(ctx, 'revocation');
  const body = ctx.body;
  if (!hasExactKeys(body, REVOCATION_ACK_KEYS) || !isUuid(body.receiptId) ||
      typeof body.cleanupVerified !== 'boolean' ||
      !isNonNegativeInt(body.remainingOwnedDynamicRuleCount) || !isUuid(body.requestId)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (body.cleanupVerified !== true) throw new ApiError('VALIDATION_FAILED');
  const { deviceId } = ctx.params;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, deviceId, ctx.requestId);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, deviceSnap] = await Promise.all([tx.get(idemRef), tx.get(deviceRef)]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('TICKET_INVALID');
    const device = deviceSnap.data();
    const revocation = device.revocation;
    if (!revocation || !revocation.receiptId) throw new ApiError('NOT_FOUND');
    if (revocation.receiptId !== body.receiptId) throw new ApiError('RECEIPT_MISMATCH');
    let remaining = body.remainingOwnedDynamicRuleCount;
    if (revocation.ack) {
      remaining = revocation.ack.remainingOwnedDynamicRuleCount;
    } else {
      tx.set(deviceRef, {
        revocation: {
          ...revocation,
          ack: {
            acknowledgedAtServerMs: nowMs,
            remainingOwnedDynamicRuleCount: body.remainingOwnedDynamicRuleCount,
          },
        },
      }, { merge: true });
    }
    const responseBody = {
      deviceId,
      receiptId: body.receiptId,
      cleanupAcknowledged: true,
      remainingOwnedDynamicRuleCount: remaining,
    };
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody };
  });

  if (outcome.replay) return { status: outcome.replay.status, json: outcome.replay.body };
  logEvent(ctx.deps, 'info', 'revocation_acked', { device: hashForLog(deviceId) });
  return { status: outcome.status, json: outcome.body };
}

module.exports = {
  issueChallenge,
  syncDevice,
  ackActivation,
  requestUnpair,
  getRevocationReceipt,
  ackRevocation,
};
