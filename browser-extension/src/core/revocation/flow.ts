// Revocation cleanup state machine (plan §4.14, §6.6, §8.10): only a valid pinned-control
// receipt bound to the enrolled device/epoch/account starts destructive cleanup — remove all
// owned DNR rules, read back to verify none remain, persist a cleanup-pending tombstone,
// send revocation-ack, then wipe local device state. A failed ack keeps the tombstone and
// retries with the same request ID; rules are never re-enabled.
import type { FetchLike } from '../api/client.ts';
import { sendRevocationAckRequest, sendRevocationReceiptRequest } from '../api/client.ts';
import { BrowserApiError } from '../api/errors.ts';
import { createRequestId } from '../api/requestTicket.ts';
import type { PinnedKey } from '../config.ts';
import { loadActiveDeviceKeys, type DeviceKeyLoadResult, type DeviceKeyRecord } from '../crypto/deviceKeys.ts';
import type { JsonValue } from '../crypto/json.ts';
import type { RuleManager } from '../filtering/ruleManager.ts';
import { readPolicyEnrollment, type PolicyEnrollmentRecord } from '../policy/store.ts';
import {
  CLEANUP_PENDING_ID,
  deleteCleanupPending,
  readCleanupPending,
  wipeRevokedLocalState,
  writeCleanupPending,
  type CleanupPendingRecord,
} from './cleanup.ts';
import {
  parseRevocationReceipt,
  verifyRevocationReceipt,
  type RevocationReceipt,
  type RevocationReceiptExpectation,
} from './receipt.ts';

export type RevocationCleanupCode =
  | 'completed'
  | 'ack_pending'
  | 'receipt_unavailable'
  | 'receipt_invalid'
  | 'rule_removal_failed'
  | 'keys_unusable'
  | 'not_paired'
  | 'not_revoked'
  | 'storage_unavailable'
  | 'unexpected';

export interface RevocationCleanupDeps {
  openDb: () => Promise<IDBDatabase>;
  ruleManager: Pick<RuleManager, 'removeAllOwnedRules'>;
  apiBaseUrl: string;
  controlKey: PinnedKey;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
}

export interface RevocationCleanup {
  attempt(): Promise<RevocationCleanupCode>;
  pending(): Promise<boolean>;
}

export function createRevocationCleanup(deps: RevocationCleanupDeps): RevocationCleanup {
  const nowMs = deps.nowMs ?? (() => Date.now());

  async function removeOwnedRules(): Promise<boolean> {
    try {
      return (await deps.ruleManager.removeAllOwnedRules()).status === 'removed';
    } catch {
      return false;
    }
  }

  async function attemptAck(
    db: IDBDatabase,
    deviceKey: DeviceKeyRecord,
    tombstone: CleanupPendingRecord,
  ): Promise<RevocationCleanupCode | 'stale'> {
    try {
      await sendRevocationAckRequest({
        apiBaseUrl: deps.apiBaseUrl,
        deviceKey: { deviceId: deviceKey.deviceId, signingPrivateKey: deviceKey.signingPrivateKey },
        requestId: tombstone.ackRequestId,
        receiptId: tombstone.receiptId,
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      });
    } catch (error) {
      if (error instanceof BrowserApiError && (error.code === 'RECEIPT_MISMATCH' || error.code === 'NOT_FOUND')) {
        return 'stale';
      }
      return 'ack_pending';
    }
    try {
      await wipeRevokedLocalState(db);
    } catch {
      return 'storage_unavailable';
    }
    return 'completed';
  }

  async function attemptWithTombstone(
    db: IDBDatabase,
    tombstone: CleanupPendingRecord,
  ): Promise<RevocationCleanupCode> {
    if (!(await removeOwnedRules())) return 'rule_removal_failed';
    let keys: DeviceKeyLoadResult;
    try {
      keys = await loadActiveDeviceKeys(db);
    } catch {
      return 'storage_unavailable';
    }
    if (keys.state !== 'usable') return keys.state === 'unpaired' ? 'not_paired' : 'keys_unusable';
    if (keys.record.deviceId !== tombstone.deviceId) {
      try {
        await deleteCleanupPending(db);
      } catch {
        return 'storage_unavailable';
      }
      return attemptFresh(db);
    }
    const outcome = await attemptAck(db, keys.record, tombstone);
    if (outcome === 'stale') {
      try {
        await deleteCleanupPending(db);
      } catch {
        return 'storage_unavailable';
      }
      return attemptFresh(db);
    }
    return outcome;
  }

  async function attemptFresh(db: IDBDatabase): Promise<RevocationCleanupCode> {
    let keys: DeviceKeyLoadResult;
    try {
      keys = await loadActiveDeviceKeys(db);
    } catch {
      return 'storage_unavailable';
    }
    if (keys.state !== 'usable') return keys.state === 'unpaired' ? 'not_paired' : 'keys_unusable';
    const deviceKey = keys.record;
    let enrollment: PolicyEnrollmentRecord | null;
    try {
      enrollment = await readPolicyEnrollment(db);
    } catch {
      enrollment = null;
    }
    if (enrollment === null) return 'not_paired';
    if (enrollment.deviceId !== deviceKey.deviceId || enrollment.policyEpoch !== deviceKey.policyEpoch) {
      return 'keys_unusable';
    }
    const expected: RevocationReceiptExpectation = {
      deviceId: deviceKey.deviceId,
      policyEpoch: deviceKey.policyEpoch,
      accountUid: enrollment.accountUid,
    };
    let receiptJson: JsonValue;
    try {
      const result = await sendRevocationReceiptRequest({
        apiBaseUrl: deps.apiBaseUrl,
        deviceKey: { deviceId: deviceKey.deviceId, signingPrivateKey: deviceKey.signingPrivateKey },
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      });
      receiptJson = result.json;
    } catch (error) {
      if (error instanceof BrowserApiError && error.code === 'SCOPE_NOT_PERMITTED') return 'not_revoked';
      return 'receipt_unavailable';
    }
    let receipt: RevocationReceipt;
    try {
      receipt = parseRevocationReceipt(receiptJson, expected);
    } catch {
      return 'receipt_invalid';
    }
    let verified = false;
    try {
      verified = await verifyRevocationReceipt(receipt, deps.controlKey, expected);
    } catch {
      verified = false;
    }
    if (!verified) return 'receipt_invalid';

    if (!(await removeOwnedRules())) return 'rule_removal_failed';

    const record: CleanupPendingRecord = {
      id: CLEANUP_PENDING_ID,
      receiptId: receipt.receiptId,
      deviceId: deviceKey.deviceId,
      accountUid: enrollment.accountUid,
      policyEpoch: deviceKey.policyEpoch,
      revokedAtServerMs: receipt.revokedAtServerMs,
      reasonCode: receipt.reasonCode,
      ackRequestId: createRequestId(),
      recordedAtLocalMs: nowMs(),
    };
    try {
      await writeCleanupPending(db, record);
    } catch {
      return 'storage_unavailable';
    }
    const outcome = await attemptAck(db, deviceKey, record);
    if (outcome === 'stale') {
      // Keep the freshly written tombstone; the next attempt re-fetches the current receipt.
      return 'ack_pending';
    }
    return outcome;
  }

  async function attempt(): Promise<RevocationCleanupCode> {
    let db: IDBDatabase;
    try {
      db = await deps.openDb();
    } catch {
      return 'storage_unavailable';
    }
    let tombstone: CleanupPendingRecord | null = null;
    try {
      tombstone = await readCleanupPending(db);
    } catch {
      tombstone = null;
    }
    try {
      return tombstone !== null ? await attemptWithTombstone(db, tombstone) : await attemptFresh(db);
    } catch {
      return 'unexpected';
    }
  }

  async function pending(): Promise<boolean> {
    try {
      const db = await deps.openDb();
      return (await readCleanupPending(db)) !== null;
    } catch {
      return false;
    }
  }

  return { attempt, pending };
}
