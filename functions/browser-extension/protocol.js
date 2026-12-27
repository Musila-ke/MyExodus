'use strict';
// Normative wire protocol helpers (plan §4.9, §4.10, §8.5, §8.7). Pure functions only:
// message layouts, ticket serialization/verification, SAS derivation, and the one place
// where the control key signs (time proofs, revocation receipts).

const {
  sha256Hex,
  base64urlEncode,
  base64urlDecode,
  hmacSha256,
  timingSafeEqual,
  signP256P1363,
  randomBytes,
} = require('./crypto');
const { canonicalize, parseStrictJson, isPlainObject } = require('./json');
const { ApiError } = require('./errors');

const ENVELOPE_PROTOCOL = 'myexodus-browser-v1';
const TICKET_PROTOCOL = 'myexodus-browser-request-v1';
const TIME_PROOF_PROTOCOL = 'myexodus-browser-time-v1';
const RECEIPT_PROTOCOL = 'myexodus-revocation-v1';

const SAS_LABEL = 'MYEXODUS-PAIR-SAS-V1\n';
const TICKET_LABEL = 'MYEXODUS-REQUEST-TICKET-V1\n';
const CHALLENGE_LABEL = 'MYEXODUS-BROWSER-CHALLENGE-V1';
const REQUEST_LABEL = 'MYEXODUS-BROWSER-REQUEST-V1';
const PAIR_COMPLETE_LABEL = 'MYEXODUS-PAIR-COMPLETE-V1';
const KEY_REGISTER_LABEL = 'MYEXODUS-ANDROID-POLICY-KEY-REGISTER-V1';

const TICKET_LIFETIME_MS = 120 * 1000;
const TICKET_PAYLOAD_KEYS = [
  'protocol', 'keyId', 'deviceId', 'method', 'path', 'bodySha256', 'requestId',
  'clientNonce', 'challengeNonce', 'expiresAtServerMs', 'scope',
];

/** Ticket body hash from the exact JCS bytes sent. */
function bodySha256Of(rawBody) {
  return sha256Hex(rawBody);
}

function challengeSigningMessage(deviceId, challengeBodyJcsHashHex, requestId) {
  return [
    CHALLENGE_LABEL,
    'POST',
    `/api/v1/browser/devices/${deviceId}/challenge`,
    challengeBodyJcsHashHex,
    deviceId,
    requestId,
  ].join('\n');
}

function requestSigningMessage(method, canonicalPath, bodySha256, deviceId, requestId, ticket) {
  return [
    REQUEST_LABEL,
    method,
    canonicalPath,
    bodySha256,
    deviceId,
    requestId,
    sha256Hex(Buffer.from(ticket, 'ascii')),
  ].join('\n');
}

function pairCompleteSigningMessage(sessionId, deviceId, sasTranscriptJcsHashHex, requestId, serverNonce) {
  return [
    PAIR_COMPLETE_LABEL,
    sessionId,
    deviceId,
    sasTranscriptJcsHashHex,
    requestId,
    serverNonce,
  ].join('\n');
}

function keyRegisterSigningMessage(fields) {
  return Buffer.from(`${KEY_REGISTER_LABEL}\n${canonicalize(fields)}`, 'utf8');
}

/** SAS: SHA-256(label || JCS(transcript)), first 4 bytes big-endian mod 1e8, 8 digits. */
function sasFromTranscript(transcript) {
  const jcs = canonicalize(transcript);
  const digestHex = sha256Hex(Buffer.concat([Buffer.from(SAS_LABEL, 'utf8'), Buffer.from(jcs, 'utf8')]));
  const first4 = Buffer.from(digestHex.slice(0, 8), 'hex');
  const n = first4.readUInt32BE(0);
  return { jcs, digestHex, code: String(n % 100000000).padStart(8, '0') };
}

function sasTranscriptOf(session) {
  return {
    protocol: ENVELOPE_PROTOCOL,
    sessionId: session.sessionId,
    serverNonce: session.serverNonce,
    accountUid: session.androidUid,
    deviceId: session.deviceId,
    browserFamily: session.browserFamily,
    browserEcdhPublicKey: session.browserEcdhPublicKey,
    browserSigningPublicKey: session.browserSigningPublicKey,
    androidPolicyKeyId: session.androidPolicyKeyId,
    androidPolicyPublicKey: session.androidPolicyPublicKey,
    policyEpoch: session.policyEpoch,
    initialPolicyRevision: session.initialPolicyRevision,
    initialPolicyDigest: session.initialPolicyDigest,
  };
}

function issueTicket({ keyId, secret, payload }) {
  const payloadSegment = base64urlEncode(Buffer.from(canonicalize(payload), 'utf8'));
  const mac = hmacSha256(
    secret,
    Buffer.concat([
      Buffer.from(TICKET_LABEL, 'utf8'),
      Buffer.from(keyId, 'utf8'),
      Buffer.from('.', 'utf8'),
      Buffer.from(payloadSegment, 'utf8'),
    ]),
  );
  return `${keyId}.${payloadSegment}.${base64urlEncode(mac)}`;
}

/**
 * Verifies a ticket's HMAC, payload schema, protocol and expiry. Returns the payload or
 * throws ApiError (TICKET_INVALID / TICKET_EXPIRED). Nothing is persisted: the ticket is
 * stateless and the only durable state is the device record it names.
 */
function verifyTicket(ticket, ticketKeys, nowMs) {
  const parts = typeof ticket === 'string' ? ticket.split('.') : [];
  if (parts.length !== 3) throw new ApiError('TICKET_INVALID');
  const [keyId, payloadSegment, macSegment] = parts;
  const key = ticketKeys.find((candidate) => candidate.keyId === keyId);
  if (!key || (typeof key.retireAtServerMs === 'number' && nowMs >= key.retireAtServerMs)) {
    throw new ApiError('TICKET_INVALID');
  }
  const expectedMac = hmacSha256(
    key.secret,
    Buffer.concat([
      Buffer.from(TICKET_LABEL, 'utf8'),
      Buffer.from(keyId, 'utf8'),
      Buffer.from('.', 'utf8'),
      Buffer.from(payloadSegment, 'utf8'),
    ]),
  );
  const actualMac = base64urlDecode(macSegment);
  if (!actualMac || !timingSafeEqual(expectedMac, actualMac)) throw new ApiError('TICKET_INVALID');

  const payloadBytes = base64urlDecode(payloadSegment);
  if (!payloadBytes) throw new ApiError('TICKET_INVALID');
  let payload;
  try {
    const text = payloadBytes.toString('utf8');
    payload = parseStrictJson(text);
    if (!isPlainObject(payload) || canonicalize(payload) !== text) throw new Error('non-canonical');
  } catch (e) {
    throw new ApiError('TICKET_INVALID');
  }
  const keys = Object.keys(payload).sort();
  const expectedKeys = [...TICKET_PAYLOAD_KEYS].sort();
  if (keys.length !== expectedKeys.length || !keys.every((k, i) => k === expectedKeys[i])) {
    throw new ApiError('TICKET_INVALID');
  }
  if (payload.protocol !== TICKET_PROTOCOL || payload.keyId !== keyId) throw new ApiError('TICKET_INVALID');
  if (typeof payload.expiresAtServerMs !== 'number' || !Number.isSafeInteger(payload.expiresAtServerMs)) {
    throw new ApiError('TICKET_INVALID');
  }
  if (nowMs >= payload.expiresAtServerMs) throw new ApiError('TICKET_EXPIRED');
  return payload;
}

function buildTimeProof({ controlKey, deviceId, requestId, serverTimeMs }) {
  const unsigned = {
    protocol: TIME_PROOF_PROTOCOL,
    deviceId,
    requestId,
    serverTimeMs,
    controlKeyId: controlKey.keyId,
  };
  const signature = signP256P1363(controlKey.privateKey, Buffer.from(canonicalize(unsigned), 'utf8'));
  return { ...unsigned, signature: base64urlEncode(signature) };
}

function buildRevocationReceipt({
  controlKey, receiptId, deviceId, accountUid, policyEpoch, revokedAtServerMs, reasonCode,
}) {
  const unsigned = {
    protocol: RECEIPT_PROTOCOL,
    receiptId,
    deviceId,
    accountUid,
    policyEpoch,
    revokedAtServerMs,
    reasonCode,
    controlKeyId: controlKey.keyId,
  };
  const signature = signP256P1363(controlKey.privateKey, Buffer.from(canonicalize(unsigned), 'utf8'));
  return { ...unsigned, signature: base64urlEncode(signature) };
}

/**
 * Canonical path (plan §8.7): exact normalized path plus query keys sorted
 * lexicographically, RFC 3986 percent-encoded. Browser routes carry no query today; the
 * helper exists so the signing rule is one implementation.
 */
function canonicalPath(path, query) {
  const keys = Object.keys(query || {}).sort();
  if (keys.length === 0) return path;
  const encode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const pairs = [];
  for (const key of keys) {
    const value = query[key];
    if (Array.isArray(value)) {
      for (const item of value) pairs.push(`${encode(key)}=${encode(String(item))}`);
    } else {
      pairs.push(`${encode(key)}=${encode(String(value))}`);
    }
  }
  return `${path}?${pairs.join('&')}`;
}

/** 32 random bytes as unpadded base64url (43 chars) — nonces, ticket client/challenge nonces. */
function randomNonceB64u() {
  return base64urlEncode(randomBytes(32));
}

module.exports = {
  ENVELOPE_PROTOCOL,
  TICKET_PROTOCOL,
  TIME_PROOF_PROTOCOL,
  RECEIPT_PROTOCOL,
  SAS_LABEL,
  TICKET_LABEL,
  CHALLENGE_LABEL,
  REQUEST_LABEL,
  PAIR_COMPLETE_LABEL,
  KEY_REGISTER_LABEL,
  TICKET_LIFETIME_MS,
  TICKET_PAYLOAD_KEYS,
  bodySha256Of,
  challengeSigningMessage,
  requestSigningMessage,
  pairCompleteSigningMessage,
  keyRegisterSigningMessage,
  sasFromTranscript,
  sasTranscriptOf,
  issueTicket,
  verifyTicket,
  buildTimeProof,
  buildRevocationReceipt,
  canonicalPath,
  randomNonceB64u,
};
