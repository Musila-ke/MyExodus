// Dataset manifest verification (plan §4.12, §8.8, §9): pinned P-256 signature over the
// manifest's JCS bytes plus monotonic version decisions against the active dataset.
// Downgrades and same-version digest conflicts are rejected without invalidating the active pack.
import type { JsonValue } from '../crypto/json.ts';
import { parseStrictJson, StrictJsonError } from '../crypto/json.ts';
import { canonicalize } from '../crypto/jcs.ts';
import { base64UrlToBytes, bytesToHex, sha256, utf8Encode, type Bytes } from '../crypto/encoding.ts';
import { P1363_SIGNATURE_LENGTH } from '../crypto/p1363.ts';
import type { PinnedKey } from '../config.ts';
import { CATEGORY_ORDER } from '../filtering/priorities.ts';
import {
  DATASET_MANIFEST_UNSIGNED_KEYS,
  parseDatasetManifest,
  type DatasetCategoryCounts,
  type DatasetManifest,
  type DatasetManifestErrorCode,
} from './manifest.ts';

export const DATASET_SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;

export type DatasetSignatureFailureCode =
  | 'manifest_key_mismatch'
  | 'manifest_key_invalid'
  | 'manifest_signature_invalid';

export type DatasetVersionFailureCode =
  | 'manifest_downgrade_rejected'
  | 'manifest_version_conflict'
  | 'manifest_previous_mismatch';

export type DatasetVerifyFailureCode =
  | DatasetManifestErrorCode
  | DatasetSignatureFailureCode
  | DatasetVersionFailureCode
  | 'manifest_json_invalid';

export interface ActiveDatasetSummary {
  datasetVersion: string;
  manifestDigestHex: string;
  sha256: string;
  categoryCounts: DatasetCategoryCounts;
}

export type DatasetVersionDecision =
  | 'new'
  | 'up_to_date'
  | DatasetVersionFailureCode;

export type DatasetVerifyResult =
  | { ok: true; decision: 'new' | 'up_to_date'; manifest: DatasetManifest; manifestDigestHex: string }
  | { ok: false; code: DatasetVerifyFailureCode };

export interface VerifyDatasetManifestInput {
  manifestJson: JsonValue;
  pinnedKey: PinnedKey;
  active: ActiveDatasetSummary | null;
}

export interface VerifyDatasetManifestTextInput {
  manifestText: string;
  pinnedKey: PinnedKey;
  active: ActiveDatasetSummary | null;
}

function decodeSpkiBase64(spkiBase64: string): Bytes {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(spkiBase64)) throw new Error('invalid base64');
  const binary = atob(spkiBase64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function importPinnedKey(pinnedKey: PinnedKey): Promise<CryptoKey> {
  const der = decodeSpkiBase64(pinnedKey.spkiBase64);
  return crypto.subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

function unsignedManifestJson(manifestJson: JsonValue): { [key: string]: JsonValue } {
  const source = manifestJson as { [key: string]: JsonValue };
  const unsigned: { [key: string]: JsonValue } = {};
  for (const key of DATASET_MANIFEST_UNSIGNED_KEYS) unsigned[key] = source[key];
  return unsigned;
}

export async function verifyDatasetManifestSignature(input: {
  manifest: DatasetManifest;
  manifestJson: JsonValue;
  pinnedKey: PinnedKey;
}): Promise<{ ok: true } | { ok: false; code: DatasetSignatureFailureCode }> {
  const { manifest, pinnedKey } = input;
  if (manifest.signingKeyId !== pinnedKey.keyId) return { ok: false, code: 'manifest_key_mismatch' };
  if (!DATASET_SIGNATURE_RE.test(manifest.signature)) return { ok: false, code: 'manifest_signature_invalid' };
  let signature: Bytes;
  try {
    signature = base64UrlToBytes(manifest.signature);
  } catch {
    return { ok: false, code: 'manifest_signature_invalid' };
  }
  if (signature.length !== P1363_SIGNATURE_LENGTH) return { ok: false, code: 'manifest_signature_invalid' };
  let key: CryptoKey;
  try {
    key = await importPinnedKey(pinnedKey);
  } catch {
    return { ok: false, code: 'manifest_key_invalid' };
  }
  let message: Bytes;
  try {
    message = utf8Encode(canonicalize(unsignedManifestJson(input.manifestJson)));
  } catch {
    return { ok: false, code: 'manifest_signature_invalid' };
  }
  let valid: boolean;
  try {
    valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, message);
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, code: 'manifest_signature_invalid' };
}

export async function datasetManifestDigestHex(manifestJson: JsonValue): Promise<string> {
  return bytesToHex(await sha256(utf8Encode(canonicalize(manifestJson))));
}

// Equal versions with the same digest are idempotent; a different digest at the same
// version is a conflict. A higher version must chain its previous pointer back to the
// active version (rollback manifests point at the previously validated pack bytes).
export function compareDatasetManifestToActive(
  manifest: DatasetManifest,
  manifestDigestHex: string,
  active: ActiveDatasetSummary | null,
): DatasetVersionDecision {
  if (active === null) return 'new';
  const version = BigInt(manifest.datasetVersion);
  const activeVersion = BigInt(active.datasetVersion);
  if (version < activeVersion) return 'manifest_downgrade_rejected';
  if (version === activeVersion) {
    return manifestDigestHex === active.manifestDigestHex ? 'up_to_date' : 'manifest_version_conflict';
  }
  if (manifest.previousDatasetVersion === null || manifest.previousCategoryCounts === null) {
    return 'manifest_previous_mismatch';
  }
  const previousVersion = BigInt(manifest.previousDatasetVersion);
  if (previousVersion < activeVersion) return 'manifest_previous_mismatch';
  if (previousVersion === activeVersion) {
    for (const category of CATEGORY_ORDER) {
      if (manifest.previousCategoryCounts[category] !== active.categoryCounts[category]) {
        return 'manifest_previous_mismatch';
      }
    }
  }
  return 'new';
}

export async function verifyDatasetManifestValue(input: VerifyDatasetManifestInput): Promise<DatasetVerifyResult> {
  const parsed = parseDatasetManifest(input.manifestJson);
  if (!parsed.ok) return parsed;
  const signature = await verifyDatasetManifestSignature({
    manifest: parsed.manifest,
    manifestJson: input.manifestJson,
    pinnedKey: input.pinnedKey,
  });
  if (!signature.ok) return signature;
  const manifestDigestHex = await datasetManifestDigestHex(input.manifestJson);
  const decision = compareDatasetManifestToActive(parsed.manifest, manifestDigestHex, input.active);
  if (decision === 'manifest_downgrade_rejected' || decision === 'manifest_version_conflict' ||
      decision === 'manifest_previous_mismatch') {
    return { ok: false, code: decision };
  }
  return { ok: true, decision, manifest: parsed.manifest, manifestDigestHex };
}

export async function verifyDatasetManifestText(input: VerifyDatasetManifestTextInput): Promise<DatasetVerifyResult> {
  let manifestJson: JsonValue;
  try {
    manifestJson = parseStrictJson(input.manifestText);
  } catch (error) {
    if (error instanceof StrictJsonError) return { ok: false, code: 'manifest_json_invalid' };
    throw error;
  }
  return verifyDatasetManifestValue({
    manifestJson,
    pinnedKey: input.pinnedKey,
    active: input.active,
  });
}
