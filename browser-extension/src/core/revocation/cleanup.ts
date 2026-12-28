// Revocation cleanup tombstone and local wipe (plan §4.14, §8.10): if owned-rule removal
// succeeds but acknowledgement fails, a minimal cleanup-pending tombstone survives and is
// retried; the destructive wipe removes device keys, pairing/policy data, datasets, the
// journal, rule snapshots and the telemetry outbox in one transaction and resets status.
import { UUID_RE } from '../crypto/schema.ts';
import { V1_STORES } from '../persistence/migrations.ts';
import {
  deleteStoreRecord,
  META_KEYS,
  readStoreRecord,
  readStoredStatus,
  transactionDone,
  writeStoreRecord,
} from '../persistence/repositories.ts';
import { INITIAL_STORED_STATUS } from '../status/snapshot.ts';
import { REVOCATION_RECEIPT_REASON_CODES, type RevocationReceiptReasonCode } from './receipt.ts';

export const CLEANUP_PENDING_STORE = 'cleanupPending';
export const CLEANUP_PENDING_ID = 'revocation';

export interface CleanupPendingRecord {
  id: typeof CLEANUP_PENDING_ID;
  receiptId: string;
  deviceId: string;
  accountUid: string;
  policyEpoch: string;
  revokedAtServerMs: number;
  reasonCode: RevocationReceiptReasonCode;
  ackRequestId: string;
  recordedAtLocalMs: number;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseCleanupPending(raw: unknown): CleanupPendingRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.id !== CLEANUP_PENDING_ID) return null;
  if (typeof value.receiptId !== 'string' || !UUID_RE.test(value.receiptId)) return null;
  if (typeof value.deviceId !== 'string' || !UUID_RE.test(value.deviceId)) return null;
  if (typeof value.accountUid !== 'string' || value.accountUid.length === 0) return null;
  if (typeof value.policyEpoch !== 'string' || !UUID_RE.test(value.policyEpoch)) return null;
  if (!isNonNegativeSafeInt(value.revokedAtServerMs)) return null;
  if (
    typeof value.reasonCode !== 'string' ||
    !(REVOCATION_RECEIPT_REASON_CODES as readonly string[]).includes(value.reasonCode)
  ) {
    return null;
  }
  if (typeof value.ackRequestId !== 'string' || !UUID_RE.test(value.ackRequestId)) return null;
  if (!isNonNegativeSafeInt(value.recordedAtLocalMs)) return null;
  return {
    id: CLEANUP_PENDING_ID,
    receiptId: value.receiptId,
    deviceId: value.deviceId,
    accountUid: value.accountUid,
    policyEpoch: value.policyEpoch,
    revokedAtServerMs: value.revokedAtServerMs,
    reasonCode: value.reasonCode as RevocationReceiptReasonCode,
    ackRequestId: value.ackRequestId,
    recordedAtLocalMs: value.recordedAtLocalMs,
  };
}

export async function readCleanupPending(db: IDBDatabase): Promise<CleanupPendingRecord | null> {
  return parseCleanupPending(await readStoreRecord<unknown>(db, CLEANUP_PENDING_STORE, CLEANUP_PENDING_ID));
}

export async function writeCleanupPending(db: IDBDatabase, record: CleanupPendingRecord): Promise<void> {
  await writeStoreRecord(db, CLEANUP_PENDING_STORE, record);
}

export async function deleteCleanupPending(db: IDBDatabase): Promise<void> {
  await deleteStoreRecord(db, CLEANUP_PENDING_STORE, CLEANUP_PENDING_ID);
}

// Revocation work is pending while a cleanup tombstone exists or the stored status says
// revoked; startup must not run rule recovery in either state.
export async function isRevocationPending(db: IDBDatabase): Promise<boolean> {
  try {
    if ((await readCleanupPending(db)) !== null) return true;
  } catch {
    // Fall through to the stored status check.
  }
  try {
    return (await readStoredStatus(db)).deviceAuthorization === 'revoked';
  } catch {
    return false;
  }
}

// Destructive cleanup that only runs after revocation-ack succeeded: clear every local
// store (device keys, policy/enrollment, datasets, journal, snapshots, outbox, tombstone)
// and reset the stored status so the extension reads unpaired/not_protecting.
export async function wipeRevokedLocalState(db: IDBDatabase): Promise<void> {
  const tx = db.transaction(
    V1_STORES.map((store) => store.name),
    'readwrite',
  );
  const done = transactionDone(tx);
  for (const store of V1_STORES) tx.objectStore(store.name).clear();
  tx.objectStore('meta').put({ key: META_KEYS.status, value: { ...INITIAL_STORED_STATUS } });
  await done;
}
