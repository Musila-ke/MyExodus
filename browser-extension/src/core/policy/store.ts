// Durable policy records (plan §8.14): the SAS-pinned enrollment trust anchor and the current
// and previous verified policy snapshots with envelope metadata. Written by the pairing flow
// (enrollment) and by the sync coordinator inside the activation commit transaction.
import type { EnvelopeHeader } from '../crypto/envelope.ts';
import { envelopeHeaderToJson, parseEnvelopeHeader } from '../crypto/envelope.ts';
import type { JsonValue } from '../crypto/json.ts';
import { parsePolicySnapshot, policySnapshotToJson, type PolicySnapshot } from '../crypto/policy.ts';
import { KEY_ID_RE, SHA256_HEX_RE, UUID_RE } from '../crypto/schema.ts';
import { deleteStoreRecord, readStoreRecord, writeStoreRecord } from '../persistence/repositories.ts';
import type { PolicyEnrollment } from './verify.ts';

export const POLICY_STORE = 'policy';
export const POLICY_ENROLLMENT_ID = 'enrollment';
export const POLICY_CURRENT_ID = 'current';
export const POLICY_PREVIOUS_ID = 'previous';

// The enrollment is the trust anchor the pairing flow pins after the SAS match: the Android
// policy public key, key ID and epoch, plus the initial revision/digest bound into the SAS
// transcript (plan §4.9 step 11).
export interface PolicyEnrollmentRecord extends PolicyEnrollment {
  id: typeof POLICY_ENROLLMENT_ID;
  initialRevision: string;
  initialPolicyDigestHex: string;
  pinnedAtMs: number;
}

const UINT64_DECIMAL_RE = /^[0-9]{1,20}$/;

export function parsePolicyEnrollmentRecord(raw: unknown): PolicyEnrollmentRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.id !== POLICY_ENROLLMENT_ID) return null;
  if (typeof value.accountUid !== 'string' || value.accountUid.length === 0) return null;
  if (typeof value.deviceId !== 'string' || !UUID_RE.test(value.deviceId)) return null;
  if (typeof value.policyEpoch !== 'string' || !UUID_RE.test(value.policyEpoch)) return null;
  if (typeof value.androidPolicyKeyId !== 'string' || !KEY_ID_RE.test(value.androidPolicyKeyId)) return null;
  if (typeof value.androidPolicyPublicKey !== 'string' || value.androidPolicyPublicKey.length === 0) return null;
  if (typeof value.initialRevision !== 'string' || !UINT64_DECIMAL_RE.test(value.initialRevision)) return null;
  if (typeof value.initialPolicyDigestHex !== 'string' || !SHA256_HEX_RE.test(value.initialPolicyDigestHex)) {
    return null;
  }
  if (typeof value.pinnedAtMs !== 'number' || !Number.isSafeInteger(value.pinnedAtMs) || value.pinnedAtMs < 0) {
    return null;
  }
  return {
    id: POLICY_ENROLLMENT_ID,
    accountUid: value.accountUid,
    deviceId: value.deviceId,
    policyEpoch: value.policyEpoch,
    androidPolicyKeyId: value.androidPolicyKeyId,
    androidPolicyPublicKey: value.androidPolicyPublicKey,
    initialRevision: value.initialRevision,
    initialPolicyDigestHex: value.initialPolicyDigestHex,
    pinnedAtMs: value.pinnedAtMs,
  };
}

export async function readPolicyEnrollment(db: IDBDatabase): Promise<PolicyEnrollmentRecord | null> {
  return parsePolicyEnrollmentRecord(await readStoreRecord<unknown>(db, POLICY_STORE, POLICY_ENROLLMENT_ID));
}

export async function writePolicyEnrollment(db: IDBDatabase, record: PolicyEnrollmentRecord): Promise<void> {
  await writeStoreRecord(db, POLICY_STORE, record);
}

export interface VerifiedPolicyRecord {
  id: typeof POLICY_CURRENT_ID | typeof POLICY_PREVIOUS_ID;
  policy: PolicySnapshot;
  policyEpoch: string;
  revision: string;
  policyDigestHex: string;
  header: EnvelopeHeader;
  verifiedAtMs: number;
}

export function parseVerifiedPolicyRecord(raw: unknown): VerifiedPolicyRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.id !== POLICY_CURRENT_ID && value.id !== POLICY_PREVIOUS_ID) return null;
  let policy: PolicySnapshot;
  let header: EnvelopeHeader;
  try {
    policy = parsePolicySnapshot(value.policy as JsonValue);
    header = parseEnvelopeHeader(value.header as JsonValue);
  } catch {
    return null;
  }
  if (typeof value.policyEpoch !== 'string' || !UUID_RE.test(value.policyEpoch)) return null;
  if (typeof value.revision !== 'string' || !UINT64_DECIMAL_RE.test(value.revision)) return null;
  if (typeof value.policyDigestHex !== 'string' || !SHA256_HEX_RE.test(value.policyDigestHex)) return null;
  if (typeof value.verifiedAtMs !== 'number' || !Number.isSafeInteger(value.verifiedAtMs) || value.verifiedAtMs < 0) {
    return null;
  }
  if (policy.policyEpoch !== value.policyEpoch || policy.revision !== value.revision) return null;
  if (header.policyEpoch !== value.policyEpoch || header.revision !== value.revision) return null;
  return {
    id: value.id,
    policy,
    policyEpoch: value.policyEpoch,
    revision: value.revision,
    policyDigestHex: value.policyDigestHex,
    header,
    verifiedAtMs: value.verifiedAtMs,
  };
}

export function verifiedPolicyRecordToJson(record: VerifiedPolicyRecord): JsonValue {
  return {
    id: record.id,
    policy: policySnapshotToJson(record.policy),
    policyEpoch: record.policyEpoch,
    revision: record.revision,
    policyDigestHex: record.policyDigestHex,
    header: envelopeHeaderToJson(record.header),
    verifiedAtMs: record.verifiedAtMs,
  };
}

export async function readVerifiedPolicyRecord(
  db: IDBDatabase,
  id: typeof POLICY_CURRENT_ID | typeof POLICY_PREVIOUS_ID,
): Promise<VerifiedPolicyRecord | null> {
  return parseVerifiedPolicyRecord(await readStoreRecord<unknown>(db, POLICY_STORE, id));
}

export async function writeVerifiedPolicyRecord(db: IDBDatabase, record: VerifiedPolicyRecord): Promise<void> {
  await writeStoreRecord(db, POLICY_STORE, record);
}

export function putVerifiedPolicyInTransaction(tx: IDBTransaction, record: VerifiedPolicyRecord): void {
  tx.objectStore(POLICY_STORE).put(verifiedPolicyRecordToJson(record));
}

export async function deleteVerifiedPolicyRecord(
  db: IDBDatabase,
  id: typeof POLICY_CURRENT_ID | typeof POLICY_PREVIOUS_ID,
): Promise<void> {
  await deleteStoreRecord(db, POLICY_STORE, id);
}

// Policy-integrity marker (plan §9 rows: policy_integrity_failed, POLICY_REVISION_INTEGRITY_CONFLICT).
export const POLICY_INTEGRITY_CODES = [
  'policy_integrity_failed',
  'policy_revision_integrity_conflict',
  'policy_decrypt_failed',
  'envelope_malformed',
] as const;
export type PolicyIntegrityCode = (typeof POLICY_INTEGRITY_CODES)[number];

export interface PolicyIntegrityMarker {
  code: PolicyIntegrityCode;
  revision: string | null;
  observedAtMs: number;
}

export function parsePolicyIntegrityMarker(raw: unknown): PolicyIntegrityMarker | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.code !== 'string' || !(POLICY_INTEGRITY_CODES as readonly string[]).includes(value.code)) {
    return null;
  }
  if (value.revision !== null && typeof value.revision !== 'string') return null;
  if (typeof value.observedAtMs !== 'number' || !Number.isSafeInteger(value.observedAtMs)) return null;
  return {
    code: value.code as PolicyIntegrityCode,
    revision: value.revision as string | null,
    observedAtMs: value.observedAtMs,
  };
}
