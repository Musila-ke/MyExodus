// Durable sync state (verified server-time anchor, local check-in timestamps, retry and
// drift flags) plus the local-elapsed downgrades (plan §4.7, §8.11): the wall clock may
// only ever downgrade current→stale / active_recently_seen→not_recently_connected.
// It is never used to upgrade freshness, expire rules or trust a server time.
import { META_KEYS, readMeta, writeMeta } from '../persistence/repositories.ts';
import { ENFORCEMENT_SELF_TEST_MAX_AGE_MS } from '../status/dimensions.ts';
import { sanitizeStoredStatus, type StoredStatus } from '../status/snapshot.ts';

export const PRESENCE_SILENCE_MS = 90 * 60 * 1000;
export const FRESHNESS_LEASE_MS = 24 * 60 * 60 * 1000;

export interface SyncRetryState {
  attempt: number;
  nextRetryAtMs: number;
}

export interface SyncStateRecord {
  lastServerTimeMs: number | null;
  lastSyncLocalMs: number | null;
  lastManifestCheckLocalMs: number | null;
  retry: SyncRetryState | null;
  driftDetected: boolean;
}

export const INITIAL_SYNC_STATE: SyncStateRecord = Object.freeze({
  lastServerTimeMs: null,
  lastSyncLocalMs: null,
  lastManifestCheckLocalMs: null,
  retry: null,
  driftDetected: false,
});

function nonNegativeIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseRetryState(raw: unknown): SyncRetryState | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const attempt = nonNegativeIntOrNull(value.attempt);
  const nextRetryAtMs = nonNegativeIntOrNull(value.nextRetryAtMs);
  if (attempt === null || attempt < 1 || nextRetryAtMs === null) return null;
  return { attempt, nextRetryAtMs };
}

export function parseSyncState(raw: unknown): SyncStateRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ...INITIAL_SYNC_STATE };
  const value = raw as Record<string, unknown>;
  return {
    lastServerTimeMs: nonNegativeIntOrNull(value.lastServerTimeMs),
    lastSyncLocalMs: nonNegativeIntOrNull(value.lastSyncLocalMs),
    lastManifestCheckLocalMs: nonNegativeIntOrNull(value.lastManifestCheckLocalMs),
    retry: parseRetryState(value.retry),
    driftDetected: value.driftDetected === true,
  };
}

export async function readSyncState(db: IDBDatabase): Promise<SyncStateRecord> {
  try {
    return parseSyncState(await readMeta<unknown>(db, META_KEYS.syncState));
  } catch {
    return { ...INITIAL_SYNC_STATE };
  }
}

export async function writeSyncState(db: IDBDatabase, state: SyncStateRecord): Promise<void> {
  await writeMeta(db, META_KEYS.syncState, state);
}

// Latest trusted server-time anchor advanced only by local elapsed time. Never upgrades
// freshness or expires rules (those use the verified server time from sync).
export function estimateServerTimeMs(state: SyncStateRecord, localNowMs: number): number | null {
  if (state.lastServerTimeMs === null || state.lastSyncLocalMs === null) return null;
  return state.lastServerTimeMs + Math.max(0, localNowMs - state.lastSyncLocalMs);
}

export function applyLocalElapsedDowngrades(
  storedRaw: unknown,
  syncState: SyncStateRecord,
  nowLocalMs: number,
): StoredStatus {
  const stored = sanitizeStoredStatus(storedRaw);
  let presence = stored.presence;
  let policyFreshness = stored.policyFreshness;
  let datasetFreshness = stored.datasetFreshness;
  let enforcementSelfTest = stored.enforcementSelfTest;
  if (
    enforcementSelfTest === 'passed' &&
    (stored.enforcementSelfTestAtMs === null ||
      nowLocalMs - stored.enforcementSelfTestAtMs > ENFORCEMENT_SELF_TEST_MAX_AGE_MS)
  ) {
    enforcementSelfTest = 'unknown';
  }
  if (
    presence === 'active_recently_seen' &&
    syncState.lastSyncLocalMs !== null &&
    nowLocalMs - syncState.lastSyncLocalMs > PRESENCE_SILENCE_MS
  ) {
    presence = 'not_recently_connected';
  }
  if (
    policyFreshness === 'current' &&
    syncState.lastSyncLocalMs !== null &&
    nowLocalMs - syncState.lastSyncLocalMs > FRESHNESS_LEASE_MS
  ) {
    policyFreshness = 'stale';
  }
  if (
    datasetFreshness === 'current' &&
    syncState.lastManifestCheckLocalMs !== null &&
    nowLocalMs - syncState.lastManifestCheckLocalMs > FRESHNESS_LEASE_MS
  ) {
    datasetFreshness = 'stale';
  }
  return { ...stored, presence, policyFreshness, datasetFreshness, enforcementSelfTest };
}
