'use strict';
// Unpaired/public browser routes (plan §4.9, §4.11, §8.7): pairing session create/poll/
// complete (capability-gated), the publisher-signed dataset manifest + immutable pack, and
// the one-time uninstall landing callback (no request header).

const { randomUUID } = require('node:crypto');
const {
  base64urlEncode,
  base64urlDecode,
  randomBytes,
  sha256Hex,
  timingSafeEqual,
  verifyP256P1363,
} = require('./crypto');
const { canonicalize } = require('./json');
const {
  pairCompleteSigningMessage,
  randomNonceB64u,
} = require('./protocol');
const {
  BROWSER_FAMILIES,
  isUuid,
  isPairingCapability,
  isSafeString,
  isP256PointB64u,
  isB64uOfBytes,
  isSha256Hex,
  isNonNegativeInt,
  hasExactKeys,
} = require('./validators');
const { ApiError } = require('./errors');
const { hashForLog, logEvent } = require('./observe');
const {
  COL,
  HOUR_MS,
  PAIRING_SESSION_LIFETIME_MS,
  PAIRING_MAX_INVALID_COMPLETIONS,
} = require('./store');
const { enforceRateLimit, ipRateSuffix, timeProofOf } = require('./auth');
const { UNINSTALL_LANDING_HTML, consumeUninstallSignal } = require('./uninstall');

const PROTOCOL_VERSION = 'myexodus-browser-v1';
const CREATE_KEYS = [
  'protocolVersion', 'browserFamily', 'browserVersion', 'browserLabel',
  'browserEcdhPublicKey', 'browserSigningPublicKey',
];
const COMPLETE_KEYS = ['requestId', 'sasConfirmed', 'deviceProof'];

function capabilityMatches(storedHash, capability) {
  const actual = Buffer.from(sha256Hex(Buffer.from(capability, 'utf8')), 'hex');
  const expected = typeof storedHash === 'string' ? Buffer.from(storedHash, 'hex') : Buffer.alloc(0);
  return expected.length === 32 && timingSafeEqual(expected, actual);
}

function effectiveStateOf(session, nowMs) {
  if ((session.state === 'waiting_for_android' || session.state === 'approved') &&
      nowMs >= session.expiresAtServerMs) return 'expired';
  return session.state;
}

async function createPairingSession(ctx) {
  const body = ctx.body;
  if (!hasExactKeys(body, CREATE_KEYS)) throw new ApiError('VALIDATION_FAILED');
  if (body.protocolVersion !== PROTOCOL_VERSION || !BROWSER_FAMILIES.has(body.browserFamily)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (!isSafeString(body.browserVersion, 64) || !isSafeString(body.browserLabel, 80)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (!isP256PointB64u(body.browserEcdhPublicKey) || !isP256PointB64u(body.browserSigningPublicKey)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  await enforceRateLimit(ctx.db, `rate-limits/browserPairingCreate_${ipRateSuffix(ctx.sourceIp)}`,
    60, HOUR_MS, ctx.nowMs);

  const sessionId = base64urlEncode(randomBytes(24));
  const pairingCapability = base64urlEncode(randomBytes(32));
  const serverNonce = randomNonceB64u();
  const deviceId = randomUUID();
  const expiresAtServerMs = ctx.nowMs + PAIRING_SESSION_LIFETIME_MS;
  await ctx.db.doc(`${COL.pairingSessions}/${sessionId}`).set({
    sessionId,
    deviceId,
    capabilityHash: sha256Hex(Buffer.from(pairingCapability, 'utf8')),
    serverNonce,
    protocolVersion: PROTOCOL_VERSION,
    browserFamily: body.browserFamily,
    browserVersion: body.browserVersion,
    browserLabel: body.browserLabel,
    browserEcdhPublicKey: body.browserEcdhPublicKey,
    browserSigningPublicKey: body.browserSigningPublicKey,
    state: 'waiting_for_android',
    invalidAttempts: 0,
    createdAtServerMs: ctx.nowMs,
    expiresAtServerMs,
  });
  logEvent(ctx.deps, 'info', 'pairing_session_created', { device: hashForLog(deviceId) });
  return {
    status: 201,
    json: {
      sessionId,
      pairingCapability,
      serverNonce,
      deviceId,
      expiresAtServerMs,
      serverTimeMs: ctx.nowMs,
      serverTimeProof: timeProofOf(ctx.deps, deviceId, ctx.requestId, ctx.nowMs),
    },
  };
}

async function loadCapabilitySession(ctx) {
  const capability = ctx.headers['x-mx-pairing-capability'];
  if (!isPairingCapability(capability)) throw new ApiError('PAIRING_CAPABILITY_INVALID');
  const snap = await ctx.db.doc(`${COL.pairingSessions}/${ctx.params.sessionId}`).get();
  if (!snap.exists) throw new ApiError('NOT_FOUND');
  const session = snap.data();
  if (!capabilityMatches(session.capabilityHash, capability)) throw new ApiError('PAIRING_CAPABILITY_INVALID');
  return session;
}

async function pollPairingSession(ctx) {
  await enforceRateLimit(ctx.db, `rate-limits/browserPairingPoll_${ipRateSuffix(ctx.sourceIp)}`,
    600, HOUR_MS, ctx.nowMs);
  const session = await loadCapabilitySession(ctx);
  const approved = session.state === 'approved' || session.state === 'completed';
  return {
    status: 200,
    json: {
      sessionId: ctx.params.sessionId,
      state: effectiveStateOf(session, ctx.nowMs),
      deviceId: session.deviceId,
      expiresAtServerMs: session.expiresAtServerMs,
      androidPolicyKeyId: approved ? session.androidPolicyKeyId : null,
      androidPolicyPublicKey: approved ? session.androidPolicyPublicKey : null,
      policyEpoch: approved ? session.policyEpoch : null,
      initialPolicyRevision: approved ? session.initialPolicyRevision : null,
      initialPolicyDigest: approved ? session.initialPolicyDigest : null,
      sasTranscript: approved ? session.sasTranscript : null,
      initialPolicyEnvelope: approved ? session.initialPolicyEnvelope : null,
      serverTimeMs: ctx.nowMs,
      serverTimeProof: timeProofOf(ctx.deps, session.deviceId, ctx.requestId, ctx.nowMs),
    },
  };
}

async function recordInvalidAttempt(ctx, sessionRef) {
  const outcome = await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(sessionRef);
    if (!snap.exists) return { cancelled: false };
    const session = snap.data();
    if (effectiveStateOf(session, ctx.nowMs) !== 'approved') return { cancelled: false };
    const attempts = (Number(session.invalidAttempts) || 0) + 1;
    const cancelled = attempts >= PAIRING_MAX_INVALID_COMPLETIONS;
    const patch = { invalidAttempts: attempts };
    if (cancelled) {
      patch.state = 'cancelled';
      patch.cancelledAtServerMs = ctx.nowMs;
      patch.cancelReason = 'too_many_invalid_attempts';
    }
    tx.set(sessionRef, patch, { merge: true });
    return { cancelled };
  });
  if (outcome.cancelled) {
    logEvent(ctx.deps, 'info', 'pairing_cancelled', { session: hashForLog(ctx.params.sessionId) });
  }
}

async function completePairing(ctx) {
  await enforceRateLimit(ctx.db, `rate-limits/browserPairingComplete_${ipRateSuffix(ctx.sourceIp)}`,
    600, HOUR_MS, ctx.nowMs);
  const body = ctx.body;
  if (!hasExactKeys(body, COMPLETE_KEYS) || !isUuid(body.requestId) ||
      typeof body.sasConfirmed !== 'boolean' || !isB64uOfBytes(body.deviceProof, 64)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const capability = ctx.headers['x-mx-pairing-capability'];
  if (!isPairingCapability(capability)) throw new ApiError('PAIRING_CAPABILITY_INVALID');
  const sessionRef = ctx.db.doc(`${COL.pairingSessions}/${ctx.params.sessionId}`);
  const snap = await sessionRef.get();
  if (!snap.exists) throw new ApiError('NOT_FOUND');
  const session = snap.data();
  if (!capabilityMatches(session.capabilityHash, capability)) throw new ApiError('PAIRING_CAPABILITY_INVALID');

  if (body.sasConfirmed !== true) {
    await recordInvalidAttempt(ctx, sessionRef);
    throw new ApiError('SAS_NOT_CONFIRMED');
  }
  if (effectiveStateOf(session, ctx.nowMs) === 'expired') throw new ApiError('PAIRING_EXPIRED');
  if (session.state !== 'approved' && session.state !== 'completed') {
    throw new ApiError('PAIRING_STATE_INVALID');
  }

  const transcriptDigest = sha256Hex(Buffer.from(canonicalize(session.sasTranscript), 'utf8'));
  const message = pairCompleteSigningMessage(
    ctx.params.sessionId, session.deviceId, transcriptDigest, ctx.requestId, session.serverNonce,
  );
  const keyPoint = base64urlDecode(session.browserSigningPublicKey);
  const proofOk = !!keyPoint &&
    verifyP256P1363(keyPoint, Buffer.from(message, 'utf8'), base64urlDecode(body.deviceProof));
  if (!proofOk) {
    await recordInvalidAttempt(ctx, sessionRef);
    throw new ApiError('DEVICE_PROOF_INVALID');
  }

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(sessionRef);
    if (!freshSnap.exists) return { kind: 'not_found' };
    const fresh = freshSnap.data();
    if (fresh.state === 'completed') {
      if (fresh.completionRequestId === ctx.requestId) return { kind: 'replay', body: fresh.completionResult };
      return { kind: 'consumed' };
    }
    if (fresh.state !== 'approved') return { kind: 'state' };
    if (ctx.nowMs >= fresh.expiresAtServerMs) return { kind: 'expired' };

    const deviceRef = ctx.db.doc(`${COL.devices}/${fresh.deviceId}`);
    const policyRef = ctx.db.doc(`${COL.devicePolicies}/${fresh.deviceId}`);
    const [deviceSnap, policySnap] = await Promise.all([tx.get(deviceRef), tx.get(policyRef)]);
    if (deviceSnap.exists || policySnap.exists) return { kind: 'consumed' };

    const completedAtServerMs = ctx.nowMs;
    const responseBody = {
      deviceId: fresh.deviceId,
      state: 'paired',
      policyEpoch: fresh.policyEpoch,
      androidPolicyKeyId: fresh.androidPolicyKeyId,
      completedAtServerMs,
      serverTimeMs: completedAtServerMs,
      serverTimeProof: timeProofOf(ctx.deps, fresh.deviceId, ctx.requestId, completedAtServerMs),
    };
    tx.set(sessionRef, {
      state: 'completed',
      completedAtServerMs,
      completionRequestId: ctx.requestId,
      completionResult: responseBody,
    }, { merge: true });
    tx.set(deviceRef, {
      deviceId: fresh.deviceId,
      accountUid: fresh.androidUid,
      browserFamily: fresh.browserFamily,
      browserVersion: fresh.browserVersion,
      browserLabel: fresh.browserLabel,
      browserEcdhPublicKey: fresh.browserEcdhPublicKey,
      browserSigningPublicKey: fresh.browserSigningPublicKey,
      policyEpoch: fresh.policyEpoch,
      androidPolicyKeyId: fresh.androidPolicyKeyId,
      androidPolicyPublicKey: fresh.androidPolicyPublicKey,
      deviceStatus: 'paired',
      activePolicyRevision: fresh.initialPolicyRevision,
      acknowledgedPolicyRevision: null,
      activeDatasetVersion: null,
      acknowledgedDatasetVersion: null,
      activeRuleDigest: null,
      activeRuleCount: null,
      lastActivationId: null,
      hostAccess: 'unknown',
      enforcement: 'unknown',
      privateWindowCoverage: 'unsupported',
      createdAtServerMs: completedAtServerMs,
      lastSeenAtServerMs: null,
      lastAckAtServerMs: null,
      pendingUnpairRequest: null,
      uninstallCapability: null,
      revocation: null,
      uninstallSignalReceivedAtServerMs: null,
      pairingSessionId: ctx.params.sessionId,
    });
    tx.set(policyRef, {
      deviceId: fresh.deviceId,
      policyEpoch: fresh.policyEpoch,
      policyRevision: fresh.initialPolicyRevision,
      issuedAtUtc: fresh.initialPolicyEnvelope.header.issuedAtUtc,
      envelope: fresh.initialPolicyEnvelope,
      storedAtServerMs: completedAtServerMs,
    });
    return { kind: 'completed', body: responseBody };
  });

  if (outcome.kind === 'not_found') throw new ApiError('NOT_FOUND');
  if (outcome.kind === 'consumed') throw new ApiError('PAIRING_CONSUMED');
  if (outcome.kind === 'expired') throw new ApiError('PAIRING_EXPIRED');
  if (outcome.kind === 'state') throw new ApiError('PAIRING_STATE_INVALID');
  if (outcome.kind === 'replay') {
    logEvent(ctx.deps, 'info', 'pairing_complete_replay', { device: hashForLog(session.deviceId) });
  } else {
    logEvent(ctx.deps, 'info', 'pairing_completed', { device: hashForLog(session.deviceId) });
  }
  return { status: 201, json: outcome.body };
}

async function getCurrentManifest(ctx) {
  const snap = await ctx.db.doc(`${COL.datasetCurrent}/current`).get();
  if (!snap.exists) throw new ApiError('NOT_FOUND');
  const doc = snap.data();
  if (typeof doc.etag !== 'string' || typeof doc.manifestText !== 'string') {
    throw new ApiError('SERVICE_UNAVAILABLE');
  }
  const headers = { etag: doc.etag, 'cache-control': 'no-cache' };
  if (ctx.headers['if-none-match'] === doc.etag) return { status: 304, headers };
  return {
    status: 200,
    text: doc.manifestText,
    contentType: 'application/json; charset=utf-8',
    headers,
  };
}

async function getDatasetPack(ctx) {
  const version = ctx.params.version;
  const metaSnap = await ctx.db.doc(`${COL.datasetPacks}/${version}`).get();
  if (!metaSnap.exists) throw new ApiError('NOT_FOUND');
  const meta = metaSnap.data();
  if (!isNonNegativeInt(meta.chunks, 200000) || !isNonNegativeInt(meta.compressedBytes) ||
      !isSha256Hex(meta.sha256)) {
    throw new ApiError('SERVICE_UNAVAILABLE');
  }
  const etag = `"${meta.sha256}"`;
  const headers = { etag, 'cache-control': 'public, max-age=31536000, immutable' };
  if (ctx.headers['if-none-match'] === etag) return { status: 304, headers };
  const buffers = [];
  for (let index = 0; index < meta.chunks; index += 1) {
    const chunkSnap = await ctx.db.doc(`${COL.datasetPackChunks}/${version}__${index}`).get();
    if (!chunkSnap.exists || typeof chunkSnap.get('dataBase64') !== 'string') {
      throw new ApiError('SERVICE_UNAVAILABLE');
    }
    buffers.push(Buffer.from(chunkSnap.get('dataBase64'), 'base64'));
  }
  const bytes = Buffer.concat(buffers);
  if (bytes.length !== meta.compressedBytes || sha256Hex(bytes) !== meta.sha256) {
    throw new ApiError('SERVICE_UNAVAILABLE');
  }
  return { status: 200, bytes, contentType: 'application/gzip', headers };
}

async function uninstallSignal(ctx) {
  const result = await consumeUninstallSignal({ db: ctx.db, capability: ctx.params.capability, nowMs: ctx.nowMs });
  logEvent(ctx.deps, 'info', 'uninstall_signal', { outcome: result.outcome });
  return {
    status: 200,
    text: UNINSTALL_LANDING_HTML,
    contentType: 'text/html; charset=utf-8',
    headers: { 'cache-control': 'no-store' },
  };
}

module.exports = {
  createPairingSession,
  pollPairingSession,
  completePairing,
  getCurrentManifest,
  getDatasetPack,
  uninstallSignal,
};
