'use strict';
// Wire-format validators for the browser extension API (plan §4.9, §4.11, §8.7).
// Every validator is a pure predicate so the request schemas stay exact allowlists.

const { base64urlDecode, isValidP256Point } = require('./crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{32}$/;
const CAPABILITY_43_RE = /^[A-Za-z0-9_-]{43}$/;
const CAPABILITY_32_RE = /^[A-Za-z0-9_-]{32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;
const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UINT64_MAX = (1n << 64n) - 1n;

const BROWSER_FAMILIES = new Set(['chromium', 'firefox']);
const TELEMETRY_CATEGORIES = new Set(['adult', 'gambling', 'social', 'personal_rule']);
const HOST_ACCESS = new Set(['all_sites', 'restricted', 'missing', 'unknown']);
const PRIVATE_WINDOW_COVERAGE = new Set(['covered', 'not_covered', 'unknown']);
const ENFORCEMENT = new Set(['active', 'partial', 'unavailable', 'unknown']);
const SCOPES = new Set(['normal', 'revocation']);
const REVOKE_REASONS = new Set(['android_revoked', 'android_key_epoch_rotated', 'account_recovery']);
const UNPAIR_DECISIONS = new Set(['approve', 'deny']);
const ENVELOPE_HEADER_KEYS = [
  'protocol', 'accountUid', 'deviceId', 'policyEpoch', 'revision', 'schemaVersion',
  'issuedAtUtc', 'androidPolicyKeyId', 'ephemeralEcdhPublicKey', 'nonce',
];

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isKeyId(value) {
  return typeof value === 'string' && KEY_ID_RE.test(value);
}

function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value) &&
    base64urlDecode(value)?.length === 24;
}

function isPairingCapability(value) {
  return typeof value === 'string' && CAPABILITY_43_RE.test(value) &&
    base64urlDecode(value)?.length === 32;
}

function isUninstallCapability(value) {
  return typeof value === 'string' && CAPABILITY_32_RE.test(value) &&
    base64urlDecode(value)?.length === 24;
}

function isSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

function isUint64Decimal(value) {
  return typeof value === 'string' && UINT64_DECIMAL_RE.test(value) && BigInt(value) <= UINT64_MAX;
}

function isRfc3339Utc(value) {
  return typeof value === 'string' && RFC3339_UTC_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isNonNegativeInt(value, max = Number.MAX_SAFE_INTEGER) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isSafeString(value, maxLength) {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength &&
    !CONTROL_CHARS_RE.test(value);
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_LABEL_RE = /^[0-9]+$/;

/** Lowercase domain accepted by the extension compiler (ruleCompiler.ts validateDomain):
 *  the only host shape a personal-rule site report may carry. */
function isSiteHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false;
  const labels = value.split('.');
  if (labels.length < 2) return false;
  let allNumeric = true;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
    if (!NUMERIC_LABEL_RE.test(label)) allNumeric = false;
  }
  return !allNumeric;
}

/** base64url of a fixed byte length, canonical encoding. */
function isB64uOfBytes(value, byteLength) {
  if (typeof value !== 'string') return false;
  const buffer = base64urlDecode(value);
  return buffer !== null && buffer.length === byteLength;
}

function isP256PointB64u(value) {
  if (!isB64uOfBytes(value, 65)) return false;
  return isValidP256Point(base64urlDecode(value));
}

/** Strict object field allowlist: missing or unknown fields are rejected. */
function hasExactKeys(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((k, i) => k === expected[i]);
}

/**
 * Envelope header validation shared by Android pairing approval and policy publication.
 * Returns null when valid, otherwise a stable reason token.
 */
function envelopeHeaderIssue(header) {
  if (!hasExactKeys(header, ENVELOPE_HEADER_KEYS)) return 'HEADER_FIELDS';
  if (header.protocol !== 'myexodus-browser-v1') return 'HEADER_PROTOCOL';
  if (header.schemaVersion !== 1) return 'HEADER_SCHEMA_VERSION';
  if (typeof header.accountUid !== 'string' || header.accountUid.length === 0) return 'HEADER_ACCOUNT_UID';
  if (!isUuid(header.deviceId)) return 'HEADER_DEVICE_ID';
  if (!isUuid(header.policyEpoch)) return 'HEADER_POLICY_EPOCH';
  if (!isUint64Decimal(header.revision)) return 'HEADER_REVISION';
  if (!isRfc3339Utc(header.issuedAtUtc)) return 'HEADER_ISSUED_AT';
  if (!isKeyId(header.androidPolicyKeyId)) return 'HEADER_KEY_ID';
  if (!isP256PointB64u(header.ephemeralEcdhPublicKey)) return 'HEADER_EPHEMERAL_KEY';
  if (!isB64uOfBytes(header.nonce, 12)) return 'HEADER_NONCE';
  return null;
}

module.exports = {
  BROWSER_FAMILIES,
  TELEMETRY_CATEGORIES,
  HOST_ACCESS,
  PRIVATE_WINDOW_COVERAGE,
  ENFORCEMENT,
  SCOPES,
  REVOKE_REASONS,
  UNPAIR_DECISIONS,
  ENVELOPE_HEADER_KEYS,
  isUuid,
  isKeyId,
  isSessionId,
  isPairingCapability,
  isUninstallCapability,
  isSha256Hex,
  isUint64Decimal,
  isRfc3339Utc,
  isNonNegativeInt,
  isSafeString,
  isSiteHost,
  isB64uOfBytes,
  isP256PointB64u,
  hasExactKeys,
  envelopeHeaderIssue,
};
