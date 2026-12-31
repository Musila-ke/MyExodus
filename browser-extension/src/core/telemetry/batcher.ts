// Telemetry batch sender (plan §4.13, §8.12): freezes immutable canonical batch bytes
// before first transmission, retries the exact body/batchId/requestId until accepted or
// expired, enforces consent and maps server outcomes. Telemetry never blocks filtering.
import { BrowserApiError } from '../api/errors.ts';
import {
  sendEventsRequest,
  type EventsRequestBody,
  type EventsCountRow,
  type EventsSiteRow,
  type FetchLike,
} from '../api/client.ts';
import { utf8Encode } from '../crypto/encoding.ts';
import { canonicalize } from '../crypto/jcs.ts';
import { parseStrictJson, type JsonValue } from '../crypto/json.ts';
import { sha256HexOf } from '../crypto/requestSigner.ts';
import { loadActiveDeviceKeys } from '../crypto/deviceKeys.ts';
import { isTelemetryCategory, isTelemetryHost, TELEMETRY_CATEGORIES } from './blockPageMessage.ts';
import {
  BATCH_MAX_COUNT_DELTA,
  OUTBOX_MAX_RETENTION_MS,
  deletePendingBatch,
  dropRejectedBatch,
  freezeNextBatch,
  markTelemetryDegraded,
  readTelemetryOutbox,
  type TelemetryPendingBatchRecord,
} from './outbox.ts';

export type TelemetryFlushStatus =
  | 'sent'
  | 'idle'
  | 'not_paired'
  | 'recovery_required'
  | 'consent_disabled'
  | 'revoked'
  | 'retryable'
  | 'daily_cap'
  | 'storage_unavailable';

export interface TelemetryFlushResult {
  status: TelemetryFlushStatus;
  batchesSent: number;
}

export interface TelemetryBatcher {
  flush(): Promise<TelemetryFlushResult>;
}

export interface TelemetryBatcherDeps {
  openDb: () => Promise<IDBDatabase>;
  apiBaseUrl: string;
  consentGranted: () => Promise<boolean> | boolean;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  maxBatchesPerFlush?: number;
}

const MAX_BATCHES_PER_FLUSH = 16;

const BATCH_MAX_SITE_ROWS = 50;

function parsePendingBody(pending: TelemetryPendingBatchRecord): EventsRequestBody | null {
  let parsed: JsonValue;
  try {
    parsed = parseStrictJson(pending.body);
  } catch {
    return null;
  }
  if (canonicalize(parsed) !== pending.body) return null;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as { [key: string]: JsonValue };
  const keys = Object.keys(record);
  const hasSites = keys.length === 4 && 'sites' in record;
  if (!hasSites && keys.length !== 3) return null;
  if (!('batchId' in record) || !('policyRevision' in record) || !('counts' in record)) return null;
  if (record.batchId !== pending.batchId || record.policyRevision !== pending.policyRevision) return null;
  const rawCounts = record.counts;
  if (!Array.isArray(rawCounts) || rawCounts.length < 1 || rawCounts.length > TELEMETRY_CATEGORIES.length) {
    return null;
  }
  const seen = new Set<string>();
  const counts: EventsCountRow[] = [];
  for (const rawRow of rawCounts) {
    if (rawRow === null || typeof rawRow !== 'object' || Array.isArray(rawRow)) return null;
    const row = rawRow as { [key: string]: JsonValue };
    const rowKeys = Object.keys(row);
    if (rowKeys.length !== 2 || !('categoryId' in row) || !('countDelta' in row)) return null;
    if (!isTelemetryCategory(row.categoryId) || seen.has(row.categoryId)) return null;
    const countDelta = row.countDelta;
    if (
      typeof countDelta !== 'number' ||
      !Number.isSafeInteger(countDelta) ||
      countDelta < 1 ||
      countDelta > BATCH_MAX_COUNT_DELTA
    ) {
      return null;
    }
    seen.add(row.categoryId);
    counts.push({ categoryId: row.categoryId, countDelta });
  }
  if (!hasSites) return { batchId: pending.batchId, policyRevision: pending.policyRevision, counts };
  if (!seen.has('personal_rule')) return null;
  const rawSites = record.sites;
  if (!Array.isArray(rawSites) || rawSites.length < 1 || rawSites.length > BATCH_MAX_SITE_ROWS) return null;
  const seenHosts = new Set<string>();
  const sites: EventsSiteRow[] = [];
  for (const rawRow of rawSites) {
    if (rawRow === null || typeof rawRow !== 'object' || Array.isArray(rawRow)) return null;
    const row = rawRow as { [key: string]: JsonValue };
    const rowKeys = Object.keys(row);
    if (rowKeys.length !== 2 || !('host' in row) || !('countDelta' in row)) return null;
    const host = row.host;
    if (!isTelemetryHost(host) || seenHosts.has(host)) return null;
    const countDelta = row.countDelta;
    if (
      typeof countDelta !== 'number' ||
      !Number.isSafeInteger(countDelta) ||
      countDelta < 1 ||
      countDelta > BATCH_MAX_COUNT_DELTA
    ) {
      return null;
    }
    seenHosts.add(host);
    sites.push({ host, countDelta });
  }
  return { batchId: pending.batchId, policyRevision: pending.policyRevision, counts, sites };
}

async function isPendingBodyIntact(pending: TelemetryPendingBatchRecord): Promise<boolean> {
  if ((await sha256HexOf(utf8Encode(pending.body))) !== pending.bodyDigest) return false;
  return parsePendingBody(pending) !== null;
}

export function createTelemetryBatcher(deps: TelemetryBatcherDeps): TelemetryBatcher {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const maxBatches = deps.maxBatchesPerFlush ?? MAX_BATCHES_PER_FLUSH;
  let inFlight: Promise<TelemetryFlushResult> | null = null;

  async function runFlush(): Promise<TelemetryFlushResult> {
    let db: IDBDatabase;
    try {
      db = await deps.openDb();
    } catch {
      return { status: 'storage_unavailable', batchesSent: 0 };
    }
    let consent: boolean;
    try {
      consent = await deps.consentGranted();
    } catch {
      consent = false;
    }
    if (!consent) return { status: 'consent_disabled', batchesSent: 0 };
    let keys;
    try {
      keys = await loadActiveDeviceKeys(db);
    } catch {
      return { status: 'storage_unavailable', batchesSent: 0 };
    }
    if (keys.state === 'unpaired') return { status: 'not_paired', batchesSent: 0 };
    if (keys.state === 'recovery_required') return { status: 'recovery_required', batchesSent: 0 };
    const deviceKey = { deviceId: keys.record.deviceId, signingPrivateKey: keys.record.signingPrivateKey };

    let batchesSent = 0;
    for (let iteration = 0; iteration < maxBatches; iteration += 1) {
      const localNow = nowMs();
      let pending: TelemetryPendingBatchRecord | null;
      try {
        pending = (await readTelemetryOutbox(db)).pending;
        if (pending !== null && localNow - pending.createdAtLocalMs > OUTBOX_MAX_RETENTION_MS) {
          await markTelemetryDegraded(db, 'retention_expired', localNow);
          await deletePendingBatch(db, pending.batchId);
          pending = null;
        }
        if (pending === null) pending = await freezeNextBatch(db, localNow);
      } catch {
        return { status: 'storage_unavailable', batchesSent };
      }
      if (pending === null) break;

      let intact: boolean;
      try {
        intact = await isPendingBodyIntact(pending);
      } catch {
        intact = false;
      }
      if (!intact) {
        try {
          await markTelemetryDegraded(db, 'outbox_corrupt', localNow);
          await deletePendingBatch(db, pending.batchId);
        } catch {
          return { status: 'storage_unavailable', batchesSent };
        }
        continue;
      }
      const body = parsePendingBody(pending);
      if (body === null) continue;

      try {
        await sendEventsRequest({
          apiBaseUrl: deps.apiBaseUrl,
          deviceKey,
          requestId: pending.requestId,
          body,
          ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
        });
      } catch (error) {
        if (error instanceof BrowserApiError) {
          if (error.code === 'DEVICE_REVOKED') return { status: 'revoked', batchesSent };
          if (
            error.code === 'TICKET_INVALID' ||
            error.code === 'TICKET_MISMATCH' ||
            error.code === 'DEVICE_STATE_CONFLICT'
          ) {
            return { status: 'recovery_required', batchesSent };
          }
          if (error.code === 'TELEMETRY_DAILY_CAP') return { status: 'daily_cap', batchesSent };
          if (
            error.code === 'VALIDATION_FAILED' ||
            error.code === 'TELEMETRY_BATCH_TOO_LARGE' ||
            error.code === 'IDEMPOTENCY_CONFLICT'
          ) {
            try {
              await dropRejectedBatch(db, pending, localNow);
            } catch {
              return { status: 'storage_unavailable', batchesSent };
            }
            continue;
          }
        }
        return { status: 'retryable', batchesSent };
      }
      try {
        await deletePendingBatch(db, pending.batchId);
      } catch {
        return { status: 'storage_unavailable', batchesSent };
      }
      batchesSent += 1;
    }
    return { status: batchesSent > 0 ? 'sent' : 'idle', batchesSent };
  }

  return {
    flush(): Promise<TelemetryFlushResult> {
      if (inFlight !== null) return inFlight;
      const run = runFlush().finally(() => {
        inFlight = null;
      });
      inFlight = run;
      return run;
    },
  };
}
