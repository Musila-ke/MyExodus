'use strict';
// Authentication pipelines for the browser extension API (plan §4.10, §4.11, §8.7):
// Android Firebase ID token + account status, the stateless ticket + device-signature
// pipeline shared by device routes, fixed-window rate limits and signed server time.

const { ApiError } = require('./errors');
const { base64urlDecode, sha256Hex, verifyP256P1363 } = require('./crypto');
const { verifyTicket, requestSigningMessage, canonicalPath, buildTimeProof } = require('./protocol');
const { consumeLimit } = require('../rate-window');
const { isUuid } = require('./validators');
const { COL } = require('./store');

const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/=-]+)$/;

function bearerTokenOf(headers) {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = BEARER_RE.exec(raw);
  return match ? match[1] : null;
}

/** Android routes: verified Firebase ID token (revocation-checked) + active account. */
async function authenticateAndroid({ db, headers, authAdmin }) {
  const token = bearerTokenOf(headers);
  if (!token) throw new ApiError('UNAUTHENTICATED');
  let decoded;
  try {
    decoded = await authAdmin.verifyIdToken(token, true);
  } catch (e) {
    throw new ApiError('TOKEN_INVALID');
  }
  const uid = decoded && decoded.uid;
  if (typeof uid !== 'string' || uid.length === 0) throw new ApiError('TOKEN_INVALID');
  const [deletionSnap, profileSnap] = await Promise.all([
    db.doc(`deletionJobs/${uid}`).get(),
    db.doc(`users/${uid}`).get(),
  ]);
  if (deletionSnap.exists) throw new ApiError('ACCOUNT_DELETING');
  if (!profileSnap.exists || profileSnap.get('status') !== 'ACTIVE') throw new ApiError('PROFILE_NOT_ACTIVE');
  return { uid, token: decoded };
}

/**
 * Device routes: ticket HMAC + expiry, ticket bindings (device/request ID/method/path/body
 * hash/scope), then the device ECDSA signature over the §4.10 request string. Identity comes
 * from the device record only. Revoked devices pass only on `revocation` scope.
 */
async function verifyDeviceRequest({ db, deps, headers, method, path, query, rawBody, requestId, deviceId, scope, nowMs }) {
  const headerDeviceId = headers['x-mx-device-id'];
  if (typeof headerDeviceId !== 'string' || headerDeviceId !== deviceId) throw new ApiError('DEVICE_PROOF_INVALID');
  const ticketText = headers['x-mx-request-ticket'];
  if (typeof ticketText !== 'string' || ticketText.length === 0) throw new ApiError('TICKET_INVALID');
  const signatureText = headers['x-mx-device-signature'];
  if (typeof signatureText !== 'string') throw new ApiError('DEVICE_PROOF_INVALID');

  const payload = verifyTicket(ticketText, deps.ticketKeys, nowMs);
  if (payload.deviceId !== deviceId || payload.requestId !== requestId) throw new ApiError('TICKET_INVALID');
  const cp = canonicalPath(path, query);
  const bodySha256 = sha256Hex(rawBody);
  if (payload.method !== method || payload.path !== cp || payload.bodySha256 !== bodySha256) {
    throw new ApiError('IDEMPOTENCY_CONFLICT');
  }
  if (payload.scope !== scope) throw new ApiError('SCOPE_NOT_PERMITTED');

  const snap = await db.doc(`${COL.devices}/${deviceId}`).get();
  if (!snap.exists) throw new ApiError('TICKET_INVALID');
  const device = { ...snap.data(), deviceId };
  const signature = base64urlDecode(signatureText);
  const message = requestSigningMessage(method, cp, bodySha256, deviceId, requestId, ticketText);
  const keyPoint = base64urlDecode(device.browserSigningPublicKey);
  if (!signature || !keyPoint || !verifyP256P1363(keyPoint, Buffer.from(message, 'utf8'), signature)) {
    throw new ApiError('DEVICE_PROOF_INVALID');
  }
  if (scope === 'normal') {
    if (device.deviceStatus === 'revoked') throw new ApiError('DEVICE_REVOKED');
    if (device.deviceStatus !== 'paired') throw new ApiError('DEVICE_STATE_CONFLICT');
  }
  return { device, ticket: payload };
}

async function enforceRateLimit(db, docPath, max, windowMs, nowMs) {
  const allowed = await consumeLimit(db, docPath, max, windowMs, nowMs);
  if (allowed) return;
  const snap = await db.doc(docPath).get();
  const window = snap.exists ? snap.get('window') : null;
  const retryAfterSeconds = window && typeof window.start === 'number'
    ? Math.max(1, Math.ceil((window.start + windowMs - nowMs) / 1000))
    : Math.max(1, Math.ceil(windowMs / 1000));
  throw new ApiError('RATE_LIMITED', { retryAfterSeconds });
}

/** Rate-limit doc suffix for a source IP: hashed so the raw address is never stored. */
function ipRateSuffix(sourceIp) {
  return sha256Hex(Buffer.from(String(sourceIp || 'unknown'), 'utf8')).slice(0, 24);
}

function timeProofOf(deps, deviceId, requestId, serverTimeMs) {
  return buildTimeProof({ controlKey: deps.controlKey, deviceId, requestId, serverTimeMs });
}

function isDeviceIdHeader(headers, deviceId) {
  const value = headers['x-mx-device-id'];
  return isUuid(value) && value === deviceId;
}

module.exports = {
  bearerTokenOf,
  authenticateAndroid,
  verifyDeviceRequest,
  enforceRateLimit,
  ipRateSuffix,
  timeProofOf,
  isDeviceIdHeader,
};
