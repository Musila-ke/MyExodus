// Signed dataset manifest (plan §4.12, §8.8, §13.4): JCS-canonical manifest signed with the
// dataset release P-256 key (raw 64-byte P1363, base64url; `signature` is the only field
// excluded from the signed object), count-shrink approval gates, the quarantine review gate
// and the rollback manifest builder.
import nodeCrypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { CATEGORY_MAP, CATEGORY_ORDER, HARD_LIMITS, sha256Hex } from './catalogue.mjs';

const require = createRequire(import.meta.url);
// RFC 8785 JCS + strict JSON: the single implementation shared with the API backend (Step 2/3).
const { canonicalize } = require('../../../functions/browser-extension/json.js');

export const DATASET_MANIFEST_PROTOCOL = 'myexodus-browser-dataset-v1';
export const DATASET_SCHEMA_VERSION = 1;
export const LICENCE_ID = 'CC-BY-SA-4.0';
export const LICENCE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/';
export const MAX_QUARANTINE_ROWS = 50;
export const QUARANTINE_FRACTION_DENOMINATOR = 10000; // 0.01% of a category's source rows
export const SHRINK_APPROVAL_PERCENT = 10;
export const MIN_SHRINK_APPROVERS = 2;
export const PACK_CHUNK_BYTES = 512 * 1024;
export const QUARANTINE_DISPOSITIONS = Object.freeze(['excluded_invalid']);

const UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;
const UINT64_MAX = (1n << 64n) - 1n;
const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const KEY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;

// Exact key set of the signed manifest (the unsigned object plus `signature`).
export const MANIFEST_KEYS = Object.freeze([
  'protocol', 'schemaVersion', 'datasetVersion', 'generatedAtUtc', 'sourceRevision',
  'normalizerVersion', 'publicSuffixListVersion', 'categoryCounts', 'previousDatasetVersion',
  'previousCategoryCounts', 'quarantineCounts', 'shrinkReasons', 'shrinkApprovals',
  'compressedBytes', 'uncompressedBytes', 'sha256', 'packPath', 'signingKeyId', 'licence',
]);

export class DatasetError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DatasetError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new DatasetError(code, detail);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(obj, keys) {
  if (!isPlainObject(obj)) return false;
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(obj, key));
}

function isNonNegativeInt(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isSafeText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isUint64DecimalString(value) {
  return typeof value === 'string' && UINT64_DECIMAL_RE.test(value) && BigInt(value) <= UINT64_MAX;
}

function isRfc3339Utc(value) {
  return typeof value === 'string' && RFC3339_UTC_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isCategoryCounts(value, { positive }) {
  if (!hasExactKeys(value, CATEGORY_ORDER)) return false;
  return CATEGORY_ORDER.every((category) => (
    Number.isSafeInteger(value[category]) && (positive ? value[category] >= 1 : value[category] >= 0)
  ));
}

export function zeroCounts() {
  return Object.fromEntries(CATEGORY_ORDER.map((category) => [category, 0]));
}

export function packPathFor(datasetVersion) {
  if (!isUint64DecimalString(datasetVersion)) fail('MANIFEST_VERSION', 'datasetVersion');
  return `/api/v1/browser/datasets/${datasetVersion}/pack.ndjson.gz`;
}

export function etagFor(manifestText) {
  return `"${sha256Hex(Buffer.from(manifestText, 'utf8'))}"`;
}

export function publicKeySpkiBase64(key) {
  const publicKey = key.type === 'private' ? nodeCrypto.createPublicKey(key) : key;
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

export function publicKeyFromSpkiBase64(spkiBase64) {
  let publicKey;
  try {
    publicKey = nodeCrypto.createPublicKey({
      key: Buffer.from(spkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
  } catch (e) {
    fail('KEY_INVALID', 'spki');
  }
  if (publicKey.asymmetricKeyType !== 'ec' ||
      !publicKey.asymmetricKeyDetails || publicKey.asymmetricKeyDetails.namedCurve !== 'prime256v1') {
    fail('KEY_INVALID', 'curve');
  }
  return publicKey;
}

/** Reads the D10 local protected PEM key file and validates key id + curve. */
export function loadSigningKey({ keyId, keyFile }) {
  if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) fail('KEY_INVALID', 'keyId');
  let privateKey;
  try {
    privateKey = nodeCrypto.createPrivateKey(readFileSync(keyFile, 'utf8'));
  } catch (e) {
    fail('KEY_INVALID', 'keyFile');
  }
  if (privateKey.asymmetricKeyType !== 'ec' ||
      !privateKey.asymmetricKeyDetails || privateKey.asymmetricKeyDetails.namedCurve !== 'prime256v1') {
    fail('KEY_INVALID', 'curve');
  }
  return { keyId, privateKey, publicKey: nodeCrypto.createPublicKey(privateKey) };
}

/**
 * Validates manifest rules independent of storage (plan §4.12, §8.8):
 * - protocol/schema, u64 version, category counts non-zero and within hard limits,
 * - previous-count pairing and strict monotonicity against `previousManifest` when given
 *   (`undefined` = previous unknown; `null` = first version),
 * - signed shrinkReason for every decrease and two-person signed shrinkApproval for every
 *   decrease greater than 10 percent,
 * - pack path, digest/length bounds and the D9 licence notice.
 * Throws DatasetError with a closed code.
 */
export function validateManifestContent(manifest, { previousManifest = undefined } = {}) {
  const signed = isPlainObject(manifest) && Object.prototype.hasOwnProperty.call(manifest, 'signature');
  if (!hasExactKeys(manifest, signed ? [...MANIFEST_KEYS, 'signature'] : MANIFEST_KEYS)) {
    fail('MANIFEST_SHAPE');
  }
  if (manifest.protocol !== DATASET_MANIFEST_PROTOCOL) fail('MANIFEST_PROTOCOL');
  if (manifest.schemaVersion !== DATASET_SCHEMA_VERSION) fail('MANIFEST_SCHEMA');
  if (!isUint64DecimalString(manifest.datasetVersion) || BigInt(manifest.datasetVersion) < 1n) {
    fail('MANIFEST_VERSION');
  }
  if (!isRfc3339Utc(manifest.generatedAtUtc)) fail('MANIFEST_GENERATED_AT');
  if (!isSafeText(manifest.sourceRevision, 256) || !isSafeText(manifest.normalizerVersion, 256) ||
      !isSafeText(manifest.publicSuffixListVersion, 256)) fail('MANIFEST_FIELD');
  if (typeof manifest.signingKeyId !== 'string' || !KEY_ID_RE.test(manifest.signingKeyId)) fail('MANIFEST_FIELD');

  if (!hasExactKeys(manifest.categoryCounts, CATEGORY_ORDER)) fail('MANIFEST_CATEGORY_COUNTS');
  for (const category of CATEGORY_ORDER) {
    if (!isNonNegativeInt(manifest.categoryCounts[category])) fail('MANIFEST_CATEGORY_COUNTS');
  }
  const total = CATEGORY_ORDER.reduce((sum, category) => sum + manifest.categoryCounts[category], 0);
  if (total === 0) fail('MANIFEST_EMPTY_PACK');
  for (const category of CATEGORY_ORDER) {
    if (manifest.categoryCounts[category] === 0) fail('MANIFEST_ZERO_CATEGORY', category);
  }
  if (total > HARD_LIMITS.records) fail('MANIFEST_LIMITS', 'records');

  const prevVersion = manifest.previousDatasetVersion;
  const prevCounts = manifest.previousCategoryCounts;
  if ((prevVersion === null) !== (prevCounts === null)) fail('MANIFEST_PREVIOUS');
  if (prevVersion !== null) {
    if (!isUint64DecimalString(prevVersion)) fail('MANIFEST_PREVIOUS');
    if (BigInt(prevVersion) >= BigInt(manifest.datasetVersion)) fail('MANIFEST_MONOTONIC');
    if (!isCategoryCounts(prevCounts, { positive: false })) fail('MANIFEST_PREVIOUS');
  }

  if (previousManifest !== undefined) {
    if (previousManifest === null) {
      if (prevVersion !== null) fail('MANIFEST_PREVIOUS');
    } else {
      if (!isPlainObject(previousManifest) || !isUint64DecimalString(previousManifest.datasetVersion) ||
          !isCategoryCounts(previousManifest.categoryCounts, { positive: false })) {
        fail('MANIFEST_PREVIOUS');
      }
      if (BigInt(manifest.datasetVersion) <= BigInt(previousManifest.datasetVersion)) fail('MANIFEST_MONOTONIC');
      if (prevVersion !== previousManifest.datasetVersion) fail('MANIFEST_PREVIOUS');
      if (!CATEGORY_ORDER.every((c) => prevCounts[c] === previousManifest.categoryCounts[c])) {
        fail('MANIFEST_PREVIOUS');
      }
    }
  }

  if (!isCategoryCounts(manifest.quarantineCounts, { positive: false })) fail('MANIFEST_QUARANTINE_COUNTS');
  if (CATEGORY_ORDER.some((c) => manifest.quarantineCounts[c] > HARD_LIMITS.records)) fail('MANIFEST_QUARANTINE_COUNTS');

  if (!isPlainObject(manifest.shrinkReasons)) fail('MANIFEST_SHRINK_REASON');
  if (!isPlainObject(manifest.shrinkApprovals)) fail('MANIFEST_SHRINK_APPROVAL');
  for (const category of Object.keys(manifest.shrinkReasons)) {
    if (!CATEGORY_ORDER.includes(category) || !isSafeText(manifest.shrinkReasons[category], 500)) {
      fail('MANIFEST_SHRINK_REASON', 'shape');
    }
  }
  for (const category of Object.keys(manifest.shrinkApprovals)) {
    if (!CATEGORY_ORDER.includes(category)) fail('MANIFEST_SHRINK_APPROVAL', 'category');
    const approval = manifest.shrinkApprovals[category];
    if (!hasExactKeys(approval, ['approvers', 'approvedAtUtc']) ||
        !Array.isArray(approval.approvers) || approval.approvers.length < MIN_SHRINK_APPROVERS ||
        approval.approvers.length > 10 ||
        approval.approvers.some((name) => !isSafeText(name, 80)) ||
        new Set(approval.approvers).size !== approval.approvers.length ||
        !isRfc3339Utc(approval.approvedAtUtc)) {
      fail('MANIFEST_SHRINK_APPROVAL', 'shape');
    }
  }
  for (const category of CATEGORY_ORDER) {
    const previous = prevCounts === null ? null : prevCounts[category];
    const current = manifest.categoryCounts[category];
    const decreased = previous !== null && current < previous;
    const reason = manifest.shrinkReasons[category];
    const approval = manifest.shrinkApprovals[category];
    if (!decreased) {
      if (reason !== undefined) fail('MANIFEST_SHRINK_REASON', 'unexpected');
      if (approval !== undefined) fail('MANIFEST_SHRINK_APPROVAL', 'unexpected');
      continue;
    }
    if (reason === undefined) fail('MANIFEST_SHRINK_REASON', category);
    if ((previous - current) * 100 > previous * SHRINK_APPROVAL_PERCENT && approval === undefined) {
      fail('MANIFEST_SHRINK_APPROVAL', category);
    }
  }

  if (!isNonNegativeInt(manifest.compressedBytes) || manifest.compressedBytes < 1 ||
      manifest.compressedBytes > HARD_LIMITS.compressedBytes) fail('MANIFEST_LIMITS', 'compressedBytes');
  if (!isNonNegativeInt(manifest.uncompressedBytes) || manifest.uncompressedBytes < 1 ||
      manifest.uncompressedBytes > HARD_LIMITS.uncompressedBytes) fail('MANIFEST_LIMITS', 'uncompressedBytes');
  if (typeof manifest.sha256 !== 'string' || !SHA256_HEX_RE.test(manifest.sha256)) fail('MANIFEST_FIELD', 'sha256');
  if (manifest.packPath !== `/api/v1/browser/datasets/${manifest.datasetVersion}/pack.ndjson.gz`) {
    fail('MANIFEST_PACK_PATH');
  }

  const licence = manifest.licence;
  if (!hasExactKeys(licence, ['id', 'url', 'attribution']) ||
      licence.id !== LICENCE_ID || licence.url !== LICENCE_URL ||
      !isSafeText(licence.attribution, 4096) ||
      !licence.attribution.includes('IPFire') ||
      !licence.attribution.includes('Bon-Appetit') ||
      !licence.attribution.includes('CC BY-SA 4.0')) {
    fail('MANIFEST_LICENCE');
  }
  return true;
}

/** Builds the unsigned manifest object; validates all content rules. */
export function buildManifest({
  datasetVersion, generatedAtUtc, sourceRevision, normalizerVersion, publicSuffixListVersion,
  categoryCounts, quarantineCounts = zeroCounts(), previousManifest = null,
  shrinkReasons = {}, shrinkApprovals = {}, compressedBytes, uncompressedBytes, sha256,
  attribution, signingKeyId,
}) {
  const manifest = {
    protocol: DATASET_MANIFEST_PROTOCOL,
    schemaVersion: DATASET_SCHEMA_VERSION,
    datasetVersion,
    generatedAtUtc,
    sourceRevision,
    normalizerVersion,
    publicSuffixListVersion,
    categoryCounts: { ...categoryCounts },
    previousDatasetVersion: previousManifest ? previousManifest.datasetVersion : null,
    previousCategoryCounts: previousManifest ? { ...previousManifest.categoryCounts } : null,
    quarantineCounts: { ...quarantineCounts },
    shrinkReasons: { ...shrinkReasons },
    shrinkApprovals: structuredClone(shrinkApprovals),
    compressedBytes,
    uncompressedBytes,
    sha256,
    packPath: isUint64DecimalString(datasetVersion)
      ? `/api/v1/browser/datasets/${datasetVersion}/pack.ndjson.gz` : null,
    signingKeyId,
    licence: { id: LICENCE_ID, url: LICENCE_URL, attribution },
  };
  validateManifestContent(manifest, { previousManifest });
  return manifest;
}

/** Signs JCS(unsigned manifest) with P-256 ECDSA/SHA-256 (raw P1363 base64url). */
export function signManifest(unsigned, { keyId, privateKey }) {
  if (!isPlainObject(unsigned) || Object.prototype.hasOwnProperty.call(unsigned, 'signature')) {
    fail('MANIFEST_SHAPE', 'unsigned');
  }
  if (unsigned.signingKeyId !== keyId) fail('MANIFEST_FIELD', 'signingKeyId');
  const signature = nodeCrypto.sign('sha256', Buffer.from(canonicalize(unsigned), 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  const manifest = { ...unsigned, signature: signature.toString('base64url') };
  const manifestText = canonicalize(manifest);
  return { manifest, manifestText, etag: etagFor(manifestText) };
}

/** Verifies the signature and exact shape (not the content rules). */
export function verifySignedManifest(manifest, publicKey) {
  if (!isPlainObject(manifest)) return false;
  const keys = Object.keys(manifest);
  if (keys.length !== MANIFEST_KEYS.length + 1 || !MANIFEST_KEYS.every((key) => key in manifest)) return false;
  const { signature, ...unsigned } = manifest;
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return false;
  const sig = Buffer.from(signature, 'base64url');
  if (sig.length !== 64 || sig.toString('base64url') !== signature) return false;
  try {
    return nodeCrypto.verify('sha256', Buffer.from(canonicalize(unsigned), 'utf8'), {
      key: publicKey,
      dsaEncoding: 'ieee-p1363',
    }, sig);
  } catch (e) {
    return false;
  }
}

export function verifyPackAgainstManifest(packBytes, manifest) {
  if (!Buffer.isBuffer(packBytes) || packBytes.length !== manifest.compressedBytes) {
    fail('PACK_MISMATCH', 'length');
  }
  if (sha256Hex(packBytes) !== manifest.sha256) fail('PACK_MISMATCH', 'sha256');
  return true;
}

const DISPOSITION_KEYS = ['key', 'disposition', 'reviewedBy', 'reviewedAtUtc'];

/**
 * Quarantine review gate (plan §4.12): every quarantined source row needs a reviewed
 * disposition; publication fails when the reviewed quarantine exceeds 50 rows or 0.01% of
 * a category's source rows, whichever is lower. `sourceCounts` is keyed by source
 * stable_key (social/adult/betting).
 */
export function quarantineReviewGate({ quarantine, sourceCounts, dispositions = [] }) {
  if (!Array.isArray(dispositions)) fail('QUARANTINE_DISPOSITION_INVALID');
  const byKey = new Map();
  for (const entry of dispositions) {
    if (!hasExactKeys(entry, DISPOSITION_KEYS) || !isSafeText(entry.key, 512) ||
        !QUARANTINE_DISPOSITIONS.includes(entry.disposition) ||
        !isSafeText(entry.reviewedBy, 80) || !isRfc3339Utc(entry.reviewedAtUtc) ||
        byKey.has(entry.key)) {
      fail('QUARANTINE_DISPOSITION_INVALID');
    }
    byKey.set(entry.key, entry);
  }
  const expected = new Set(quarantine.map((row) => `${row.sourceCategory}|${row.reversedDomain}`));
  for (const key of expected) {
    if (!byKey.has(key)) fail('QUARANTINE_DISPOSITION_MISSING', key);
  }
  for (const key of byKey.keys()) {
    if (!expected.has(key)) fail('QUARANTINE_DISPOSITION_UNKNOWN', key);
  }
  const perSourceCategory = {};
  for (const row of quarantine) {
    perSourceCategory[row.sourceCategory] = (perSourceCategory[row.sourceCategory] ?? 0) + 1;
  }
  const quarantineCounts = zeroCounts();
  for (const [sourceCategory, count] of Object.entries(perSourceCategory)) {
    const sourceCount = sourceCounts[sourceCategory];
    if (!Number.isSafeInteger(sourceCount)) fail('QUARANTINE_LIMIT_EXCEEDED', sourceCategory);
    if (count > MAX_QUARANTINE_ROWS || count * QUARANTINE_FRACTION_DENOMINATOR > sourceCount) {
      fail('QUARANTINE_LIMIT_EXCEEDED', sourceCategory);
    }
    const mapped = CATEGORY_MAP[sourceCategory];
    if (!mapped || !(mapped in quarantineCounts)) fail('QUARANTINE_LIMIT_EXCEEDED', sourceCategory);
    quarantineCounts[mapped] = count;
  }
  return { reviewedCount: quarantine.length, quarantineCounts };
}

/**
 * Rollback manifest (plan §4.12): a new higher datasetVersion whose content fields point
 * to previously approved pack bytes. Shrink rules are evaluated against `currentManifest`.
 */
export function buildRollbackManifest({
  sourceManifest, currentManifest, newDatasetVersion, generatedAtUtc, signingKeyId,
  shrinkReasons = {}, shrinkApprovals = {},
}) {
  if (!isPlainObject(sourceManifest)) fail('MANIFEST_SHAPE', 'rollback source');
  return buildManifest({
    datasetVersion: newDatasetVersion,
    generatedAtUtc,
    sourceRevision: sourceManifest.sourceRevision,
    normalizerVersion: sourceManifest.normalizerVersion,
    publicSuffixListVersion: sourceManifest.publicSuffixListVersion,
    categoryCounts: sourceManifest.categoryCounts,
    quarantineCounts: sourceManifest.quarantineCounts,
    previousManifest: currentManifest,
    shrinkReasons,
    shrinkApprovals,
    compressedBytes: sourceManifest.compressedBytes,
    uncompressedBytes: sourceManifest.uncompressedBytes,
    sha256: sourceManifest.sha256,
    attribution: sourceManifest.licence && sourceManifest.licence.attribution,
    signingKeyId,
  });
}
