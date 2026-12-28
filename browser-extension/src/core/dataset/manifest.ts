// Signed dataset manifest schema (plan §4.12, §8.8): a faithful TypeScript mirror of the
// publisher validator (scripts/lib/manifest.mjs) with closed failure codes. Shape and
// content rules only — signature and version decisions live in verify.ts.
import type { JsonValue } from '../crypto/json.ts';
import { KEY_ID_RE, SHA256_HEX_RE } from '../crypto/schema.ts';
import { CATEGORY_ORDER, type CategoryId } from '../filtering/priorities.ts';

export const DATASET_MANIFEST_PROTOCOL = 'myexodus-browser-dataset-v1';
export const DATASET_MANIFEST_SCHEMA_VERSION = 1;
export const DATASET_LICENCE_ID = 'CC-BY-SA-4.0';
export const DATASET_LICENCE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/';
export const DATASET_SHRINK_APPROVAL_PERCENT = 10;
export const DATASET_MIN_SHRINK_APPROVERS = 2;
export const DATASET_MAX_SHRINK_APPROVERS = 10;

export const DATASET_HARD_LIMITS = Object.freeze({
  compressedBytes: 64 * 1024 * 1024,
  uncompressedBytes: 256 * 1024 * 1024,
  records: 1_500_000,
  lineBytes: 1024,
  hostnameBytes: 253,
});

export const DATASET_MANIFEST_UNSIGNED_KEYS = Object.freeze([
  'protocol', 'schemaVersion', 'datasetVersion', 'generatedAtUtc', 'sourceRevision',
  'normalizerVersion', 'publicSuffixListVersion', 'categoryCounts', 'previousDatasetVersion',
  'previousCategoryCounts', 'quarantineCounts', 'shrinkReasons', 'shrinkApprovals',
  'compressedBytes', 'uncompressedBytes', 'sha256', 'packPath', 'signingKeyId', 'licence',
]);
export const DATASET_MANIFEST_KEYS = Object.freeze([...DATASET_MANIFEST_UNSIGNED_KEYS, 'signature']);

export interface DatasetCategoryCounts {
  adult: number;
  gambling: number;
  social: number;
}

export interface DatasetShrinkApproval {
  approvers: string[];
  approvedAtUtc: string;
}

export interface DatasetLicence {
  id: string;
  url: string;
  attribution: string;
}

export interface DatasetManifest {
  protocol: string;
  schemaVersion: number;
  datasetVersion: string;
  generatedAtUtc: string;
  sourceRevision: string;
  normalizerVersion: string;
  publicSuffixListVersion: string;
  categoryCounts: DatasetCategoryCounts;
  previousDatasetVersion: string | null;
  previousCategoryCounts: DatasetCategoryCounts | null;
  quarantineCounts: DatasetCategoryCounts;
  shrinkReasons: Partial<Record<CategoryId, string>>;
  shrinkApprovals: Partial<Record<CategoryId, DatasetShrinkApproval>>;
  compressedBytes: number;
  uncompressedBytes: number;
  sha256: string;
  packPath: string;
  signingKeyId: string;
  licence: DatasetLicence;
  signature: string;
}

export type DatasetManifestErrorCode =
  | 'manifest_shape'
  | 'manifest_protocol'
  | 'manifest_schema'
  | 'manifest_version'
  | 'manifest_generated_at'
  | 'manifest_field'
  | 'manifest_category_counts'
  | 'manifest_empty_pack'
  | 'manifest_zero_category'
  | 'manifest_limits'
  | 'manifest_previous'
  | 'manifest_monotonic'
  | 'manifest_quarantine_counts'
  | 'manifest_shrink_reason'
  | 'manifest_shrink_approval'
  | 'manifest_pack_path'
  | 'manifest_licence';

export type DatasetManifestParseResult =
  | { ok: true; manifest: DatasetManifest }
  | { ok: false; code: DatasetManifestErrorCode };

const UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;
const UINT64_MAX = (1n << 64n) - 1n;
const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const APPROVAL_KEYS = ['approvers', 'approvedAtUtc'] as const;
const LICENCE_KEYS = ['id', 'url', 'attribution'] as const;

type JsonObject = { [key: string]: JsonValue };

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is JsonObject {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isNonNegativeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isSafeText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export function isDatasetUint64Decimal(value: unknown): value is string {
  return typeof value === 'string' && UINT64_DECIMAL_RE.test(value) && BigInt(value) <= UINT64_MAX;
}

function isRfc3339Utc(value: unknown): value is string {
  return typeof value === 'string' && RFC3339_UTC_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isCategoryCounts(value: unknown, positive: boolean): value is DatasetCategoryCounts {
  if (!hasExactKeys(value, CATEGORY_ORDER)) return false;
  return CATEGORY_ORDER.every((category) => {
    const count = value[category];
    return typeof count === 'number' && Number.isSafeInteger(count) && (positive ? count >= 1 : count >= 0);
  });
}

function copyCounts(value: unknown): DatasetCategoryCounts {
  const obj = value as JsonObject;
  return {
    adult: obj.adult as number,
    gambling: obj.gambling as number,
    social: obj.social as number,
  };
}

export function parseDatasetManifest(value: JsonValue): DatasetManifestParseResult {
  const fail = (code: DatasetManifestErrorCode): DatasetManifestParseResult => ({ ok: false, code });

  if (!hasExactKeys(value, DATASET_MANIFEST_KEYS)) return fail('manifest_shape');
  if (typeof value.signature !== 'string') return fail('manifest_shape');
  if (value.protocol !== DATASET_MANIFEST_PROTOCOL) return fail('manifest_protocol');
  if (value.schemaVersion !== DATASET_MANIFEST_SCHEMA_VERSION) return fail('manifest_schema');
  if (!isDatasetUint64Decimal(value.datasetVersion) || BigInt(value.datasetVersion) < 1n) {
    return fail('manifest_version');
  }
  if (!isRfc3339Utc(value.generatedAtUtc)) return fail('manifest_generated_at');
  if (
    !isSafeText(value.sourceRevision, 256) ||
    !isSafeText(value.normalizerVersion, 256) ||
    !isSafeText(value.publicSuffixListVersion, 256) ||
    typeof value.signingKeyId !== 'string' ||
    !KEY_ID_RE.test(value.signingKeyId)
  ) {
    return fail('manifest_field');
  }

  if (!isCategoryCounts(value.categoryCounts, false)) return fail('manifest_category_counts');
  const counts = value.categoryCounts;
  const total = counts.adult + counts.gambling + counts.social;
  if (total === 0) return fail('manifest_empty_pack');
  for (const category of CATEGORY_ORDER) {
    if (counts[category] === 0) return fail('manifest_zero_category');
  }
  if (total > DATASET_HARD_LIMITS.records) return fail('manifest_limits');

  const prevVersion = value.previousDatasetVersion;
  const prevCounts = value.previousCategoryCounts;
  if ((prevVersion === null) !== (prevCounts === null)) return fail('manifest_previous');
  if (prevVersion !== null) {
    if (!isDatasetUint64Decimal(prevVersion)) return fail('manifest_previous');
    if (BigInt(prevVersion) >= BigInt(value.datasetVersion)) return fail('manifest_monotonic');
    if (!isCategoryCounts(prevCounts, false)) return fail('manifest_previous');
  }

  if (!isCategoryCounts(value.quarantineCounts, false)) return fail('manifest_quarantine_counts');
  for (const category of CATEGORY_ORDER) {
    if (value.quarantineCounts[category] > DATASET_HARD_LIMITS.records) return fail('manifest_quarantine_counts');
  }

  if (!isPlainObject(value.shrinkReasons)) return fail('manifest_shrink_reason');
  if (!isPlainObject(value.shrinkApprovals)) return fail('manifest_shrink_approval');
  for (const category of Object.keys(value.shrinkReasons)) {
    if (!(CATEGORY_ORDER as readonly string[]).includes(category) ||
        !isSafeText(value.shrinkReasons[category], 500)) {
      return fail('manifest_shrink_reason');
    }
  }
  for (const category of Object.keys(value.shrinkApprovals)) {
    if (!(CATEGORY_ORDER as readonly string[]).includes(category)) return fail('manifest_shrink_approval');
    const approval = value.shrinkApprovals[category];
    if (
      !hasExactKeys(approval, APPROVAL_KEYS) ||
      !Array.isArray(approval.approvers) ||
      approval.approvers.length < DATASET_MIN_SHRINK_APPROVERS ||
      approval.approvers.length > DATASET_MAX_SHRINK_APPROVERS ||
      approval.approvers.some((name) => !isSafeText(name, 80)) ||
      new Set(approval.approvers).size !== approval.approvers.length ||
      !isRfc3339Utc(approval.approvedAtUtc)
    ) {
      return fail('manifest_shrink_approval');
    }
  }
  for (const category of CATEGORY_ORDER) {
    const previous = prevCounts === null ? null : (prevCounts as unknown as DatasetCategoryCounts)[category];
    const current = counts[category];
    const decreased = previous !== null && current < previous;
    const reason = value.shrinkReasons[category];
    const approval = value.shrinkApprovals[category];
    if (!decreased) {
      if (reason !== undefined) return fail('manifest_shrink_reason');
      if (approval !== undefined) return fail('manifest_shrink_approval');
      continue;
    }
    if (reason === undefined) return fail('manifest_shrink_reason');
    if ((previous - current) * 100 > previous * DATASET_SHRINK_APPROVAL_PERCENT && approval === undefined) {
      return fail('manifest_shrink_approval');
    }
  }

  if (!isNonNegativeInt(value.compressedBytes) || value.compressedBytes < 1 ||
      value.compressedBytes > DATASET_HARD_LIMITS.compressedBytes) {
    return fail('manifest_limits');
  }
  if (!isNonNegativeInt(value.uncompressedBytes) || value.uncompressedBytes < 1 ||
      value.uncompressedBytes > DATASET_HARD_LIMITS.uncompressedBytes) {
    return fail('manifest_limits');
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX_RE.test(value.sha256)) return fail('manifest_field');
  if (value.packPath !== `/api/v1/browser/datasets/${value.datasetVersion}/pack.ndjson.gz`) {
    return fail('manifest_pack_path');
  }

  const licence = value.licence;
  if (
    !hasExactKeys(licence, LICENCE_KEYS) ||
    licence.id !== DATASET_LICENCE_ID ||
    licence.url !== DATASET_LICENCE_URL ||
    !isSafeText(licence.attribution, 4096) ||
    !licence.attribution.includes('IPFire') ||
    !licence.attribution.includes('Bon-Appetit') ||
    !licence.attribution.includes('CC BY-SA 4.0')
  ) {
    return fail('manifest_licence');
  }

  const shrinkReasons: Partial<Record<CategoryId, string>> = {};
  const shrinkApprovals: Partial<Record<CategoryId, DatasetShrinkApproval>> = {};
  for (const category of CATEGORY_ORDER) {
    const reason = value.shrinkReasons[category];
    if (typeof reason === 'string') shrinkReasons[category] = reason;
    const approval = value.shrinkApprovals[category];
    if (isPlainObject(approval)) {
      shrinkApprovals[category] = {
        approvers: (approval.approvers as string[]).slice(),
        approvedAtUtc: approval.approvedAtUtc as string,
      };
    }
  }

  const manifest: DatasetManifest = {
    protocol: value.protocol,
    schemaVersion: value.schemaVersion,
    datasetVersion: value.datasetVersion,
    generatedAtUtc: value.generatedAtUtc,
    sourceRevision: value.sourceRevision as string,
    normalizerVersion: value.normalizerVersion as string,
    publicSuffixListVersion: value.publicSuffixListVersion as string,
    categoryCounts: copyCounts(value.categoryCounts),
    previousDatasetVersion: prevVersion as string | null,
    previousCategoryCounts: prevCounts === null ? null : copyCounts(prevCounts),
    quarantineCounts: copyCounts(value.quarantineCounts),
    shrinkReasons,
    shrinkApprovals,
    compressedBytes: value.compressedBytes as number,
    uncompressedBytes: value.uncompressedBytes as number,
    sha256: value.sha256 as string,
    packPath: value.packPath as string,
    signingKeyId: value.signingKeyId as string,
    licence: {
      id: licence.id as string,
      url: licence.url as string,
      attribution: licence.attribution as string,
    },
    signature: value.signature as string,
  };
  return { ok: true, manifest };
}
