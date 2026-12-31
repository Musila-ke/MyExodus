// Bounded telemetry outbox (plan §4.13, §8.12): aggregates grouped by (policyRevision,
// categoryId), immutable frozen batch bytes, client hourly cap, 60-second dedupe, 500-entry /
// 1 MiB / 30-day bounds and the degraded marker written before any aggregate is dropped.
// All mutations run through one module-level queue so read-check-write steps never interleave.
import { createRequestId } from '../api/requestTicket.ts';
import { utf8Encode } from '../crypto/encoding.ts';
import { canonicalize } from '../crypto/jcs.ts';
import { sha256HexOf } from '../crypto/requestSigner.ts';
import { SHA256_HEX_RE, UUID_RE } from '../crypto/schema.ts';
import {
  META_KEYS,
  readAllStoreRecords,
  readMeta,
  readStoreRecord,
  requestToPromise,
  transactionDone,
  writeMeta,
} from '../persistence/repositories.ts';
import {
  TELEMETRY_CATEGORIES,
  isTelemetryCategory,
  isTelemetryHost,
  type TelemetryCategory,
} from './blockPageMessage.ts';

export const OUTBOX_STORE = 'telemetryOutbox';
export const TELEMETRY_PENDING_ID = 'pending';

export const OUTBOX_MAX_ENTRIES = 500;
export const OUTBOX_MAX_BYTES = 1_048_576;
export const OUTBOX_MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const BATCH_MAX_COUNT_DELTA = 500;
export const CLIENT_HOURLY_REPORT_CAP = 20;
export const DEDUPE_WINDOW_MS = 60_000;
export const TELEMETRY_DIAGNOSTIC_MAX = 9999;

const HOUR_MS = 3_600_000;
const MAX_DEDUPE_KEYS = 256;
const POLICY_REVISION_RE = /^[0-9]{1,20}$/;

export type TelemetryDegradedReason =
  | 'retention_expired'
  | 'outbox_overflow'
  | 'outbox_corrupt'
  | 'batch_rejected';

export interface TelemetryAggregateRecord {
  id: string;
  kind: 'aggregate';
  policyRevision: string;
  categoryId: TelemetryCategory;
  /** Present only on a personal-rule per-site aggregate (`agg:<rev>:site:<host>`); the paired
   *  hostless `personal_rule` aggregate still carries the category total. */
  host?: string;
  count: number;
  firstRecordedLocalMs: number;
  lastRecordedLocalMs: number;
}

export interface TelemetryPendingBatchRecord {
  id: typeof TELEMETRY_PENDING_ID;
  kind: 'pending';
  batchId: string;
  requestId: string;
  policyRevision: string;
  body: string;
  bodyDigest: string;
  createdAtLocalMs: number;
}

export type TelemetryOutboxRecord = TelemetryAggregateRecord | TelemetryPendingBatchRecord;

export interface TelemetryOutboxSnapshot {
  aggregates: TelemetryAggregateRecord[];
  pending: TelemetryPendingBatchRecord | null;
}

export interface TelemetryOutboxState {
  aggregateCount: number;
  pending: boolean;
  degraded: boolean;
}

export interface TelemetryDegradedMarker {
  degraded: true;
  reason: TelemetryDegradedReason;
  atLocalMs: number;
}

export interface TelemetryHourlyEntry {
  hourStartMs: number;
  count: number;
}

export interface TelemetryDiagnostics {
  invalidMessage: number;
  unsupportedAttribution: number;
}

export function telemetryAggregateId(policyRevision: string, categoryId: TelemetryCategory, host?: string): string {
  if (host !== undefined) return `agg:${policyRevision}:site:${host}`;
  return `agg:${policyRevision}:${categoryId}`;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function recordBytes(record: unknown): number {
  return utf8Encode(JSON.stringify(record)).length;
}

export function parseOutboxRecord(raw: unknown): TelemetryOutboxRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === 'aggregate') {
    if (typeof value.policyRevision !== 'string' || !POLICY_REVISION_RE.test(value.policyRevision)) return null;
    if (!isTelemetryCategory(value.categoryId)) return null;
    let host: string | undefined;
    if (value.host !== undefined) {
      if (value.categoryId !== 'personal_rule' || !isTelemetryHost(value.host)) return null;
      host = value.host;
    }
    if (value.id !== telemetryAggregateId(value.policyRevision, value.categoryId, host)) return null;
    if (!isNonNegativeSafeInt(value.count) || value.count < 1) return null;
    if (!isNonNegativeSafeInt(value.firstRecordedLocalMs)) return null;
    if (!isNonNegativeSafeInt(value.lastRecordedLocalMs)) return null;
    return {
      id: value.id,
      kind: 'aggregate',
      policyRevision: value.policyRevision,
      categoryId: value.categoryId,
      ...(host !== undefined ? { host } : {}),
      count: value.count,
      firstRecordedLocalMs: value.firstRecordedLocalMs,
      lastRecordedLocalMs: value.lastRecordedLocalMs,
    };
  }
  if (value.kind === 'pending') {
    if (value.id !== TELEMETRY_PENDING_ID) return null;
    if (typeof value.batchId !== 'string' || !UUID_RE.test(value.batchId)) return null;
    if (typeof value.requestId !== 'string' || !UUID_RE.test(value.requestId)) return null;
    if (typeof value.policyRevision !== 'string' || !POLICY_REVISION_RE.test(value.policyRevision)) return null;
    if (typeof value.body !== 'string' || value.body.length === 0) return null;
    if (typeof value.bodyDigest !== 'string' || !SHA256_HEX_RE.test(value.bodyDigest)) return null;
    if (!isNonNegativeSafeInt(value.createdAtLocalMs)) return null;
    return {
      id: TELEMETRY_PENDING_ID,
      kind: 'pending',
      batchId: value.batchId,
      requestId: value.requestId,
      policyRevision: value.policyRevision,
      body: value.body,
      bodyDigest: value.bodyDigest,
      createdAtLocalMs: value.createdAtLocalMs,
    };
  }
  return null;
}

export function parseTelemetryDegradedMarker(raw: unknown): TelemetryDegradedMarker | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.degraded !== true) return null;
  if (
    value.reason !== 'retention_expired' &&
    value.reason !== 'outbox_overflow' &&
    value.reason !== 'outbox_corrupt' &&
    value.reason !== 'batch_rejected'
  ) {
    return null;
  }
  if (!isNonNegativeSafeInt(value.atLocalMs)) return null;
  return { degraded: true, reason: value.reason, atLocalMs: value.atLocalMs };
}

function parseDedupeMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isNonNegativeSafeInt(value)) out[key] = value;
  }
  return out;
}

function parseHourlyMap(raw: unknown): Partial<Record<TelemetryCategory, TelemetryHourlyEntry>> {
  const out: Partial<Record<TelemetryCategory, TelemetryHourlyEntry>> = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isTelemetryCategory(key)) continue;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const value = entry as Record<string, unknown>;
    if (!isNonNegativeSafeInt(value.hourStartMs) || !isNonNegativeSafeInt(value.count)) continue;
    out[key] = { hourStartMs: value.hourStartMs, count: value.count };
  }
  return out;
}

function boundedCounter(value: unknown): number {
  return isNonNegativeSafeInt(value) ? Math.min(value, TELEMETRY_DIAGNOSTIC_MAX) : 0;
}

export function parseTelemetryDiagnostics(raw: unknown): TelemetryDiagnostics {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { invalidMessage: 0, unsupportedAttribution: 0 };
  }
  const value = raw as Record<string, unknown>;
  return {
    invalidMessage: boundedCounter(value.invalidMessage),
    unsupportedAttribution: boundedCounter(value.unsupportedAttribution),
  };
}

let outboxQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = outboxQueue.then(task, task);
  outboxQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function readTelemetryOutbox(db: IDBDatabase): Promise<TelemetryOutboxSnapshot> {
  const raw = await readAllStoreRecords<unknown>(db, OUTBOX_STORE);
  const aggregates: TelemetryAggregateRecord[] = [];
  let pending: TelemetryPendingBatchRecord | null = null;
  for (const item of raw) {
    const parsed = parseOutboxRecord(item);
    if (parsed === null) continue;
    if (parsed.kind === 'pending') pending = parsed;
    else aggregates.push(parsed);
  }
  return { aggregates, pending };
}

export async function readTelemetryOutboxState(db: IDBDatabase): Promise<TelemetryOutboxState> {
  let aggregateCount = 0;
  let pending = false;
  try {
    const snapshot = await readTelemetryOutbox(db);
    aggregateCount = snapshot.aggregates.length;
    pending = snapshot.pending !== null;
  } catch {
    aggregateCount = 0;
    pending = false;
  }
  let degraded = false;
  try {
    degraded = parseTelemetryDegradedMarker(await readMeta<unknown>(db, META_KEYS.telemetryDegraded)) !== null;
  } catch {
    degraded = false;
  }
  return { aggregateCount, pending, degraded };
}

export type RecordBlockPageViewResult = 'counted' | 'duplicate' | 'rate_limited' | 'storage_failed';

export interface RecordBlockPageViewInput {
  policyRevision: string;
  categoryId: TelemetryCategory;
  dedupeKey: string;
  nowLocalMs: number;
  trustedServerNowMs: number | null;
  /** Personal-rule site host: also increments a per-host aggregate carried in the batch `sites` rows. */
  host?: string | null;
}

function boundDedupe(map: Record<string, number>): Record<string, number> {
  const entries = Object.entries(map);
  if (entries.length <= MAX_DEDUPE_KEYS) return map;
  const ordered = entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_DEDUPE_KEYS);
  const out: Record<string, number> = {};
  for (const [key, value] of ordered) out[key] = value;
  return out;
}

export function recordBlockPageView(
  db: IDBDatabase,
  input: RecordBlockPageViewInput,
): Promise<RecordBlockPageViewResult> {
  return serialized(async () => {
    try {
      return await recordBlockPageViewSerialized(db, input);
    } catch {
      return 'storage_failed';
    }
  });
}

async function recordBlockPageViewSerialized(
  db: IDBDatabase,
  input: RecordBlockPageViewInput,
): Promise<RecordBlockPageViewResult> {
  if (!POLICY_REVISION_RE.test(input.policyRevision)) return 'storage_failed';
  const dedupeRaw = await readMeta<unknown>(db, META_KEYS.telemetryDedupe);
  const hourlyRaw = await readMeta<unknown>(db, META_KEYS.telemetryHourly);
  const degradedRaw = await readMeta<unknown>(db, META_KEYS.telemetryDegraded);
  const allRaw = await readAllStoreRecords<unknown>(db, OUTBOX_STORE);

  const dedupe = parseDedupeMap(dedupeRaw);
  const priorSeen = dedupe[input.dedupeKey];
  if (priorSeen !== undefined && Math.abs(input.nowLocalMs - priorSeen) < DEDUPE_WINDOW_MS) {
    return 'duplicate';
  }
  const hourly = parseHourlyMap(hourlyRaw);
  const hourStartMs = Math.floor((input.trustedServerNowMs ?? input.nowLocalMs) / HOUR_MS) * HOUR_MS;
  const priorHour = hourly[input.categoryId];
  const currentHourCount = priorHour !== undefined && priorHour.hourStartMs === hourStartMs ? priorHour.count : 0;
  if (currentHourCount >= CLIENT_HOURLY_REPORT_CAP) return 'rate_limited';

  const aggregateKey = telemetryAggregateId(input.policyRevision, input.categoryId);
  const siteHost =
    input.categoryId === 'personal_rule' && typeof input.host === 'string' && isTelemetryHost(input.host)
      ? input.host
      : null;
  const siteAggregateKey =
    siteHost === null ? null : telemetryAggregateId(input.policyRevision, input.categoryId, siteHost);
  const records = new Map<string, TelemetryOutboxRecord>();
  const corruptIds: string[] = [];
  for (const raw of allRaw) {
    const parsed = parseOutboxRecord(raw);
    if (parsed === null) {
      const id =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as { id?: unknown }).id
          : undefined;
      if (typeof id === 'string' && id !== aggregateKey && id !== siteAggregateKey) corruptIds.push(id);
      continue;
    }
    records.set(parsed.id, parsed);
  }
  const priorAggregateRecord = records.get(aggregateKey);
  const priorAggregate =
    priorAggregateRecord !== undefined && priorAggregateRecord.kind === 'aggregate'
      ? priorAggregateRecord
      : null;
  const nextAggregate: TelemetryAggregateRecord = {
    id: aggregateKey,
    kind: 'aggregate',
    policyRevision: input.policyRevision,
    categoryId: input.categoryId,
    count: (priorAggregate?.count ?? 0) + 1,
    firstRecordedLocalMs: priorAggregate?.firstRecordedLocalMs ?? input.nowLocalMs,
    lastRecordedLocalMs: input.nowLocalMs,
  };
  records.set(aggregateKey, nextAggregate);
  let nextSiteAggregate: TelemetryAggregateRecord | null = null;
  if (siteAggregateKey !== null && siteHost !== null) {
    const priorSiteRecord = records.get(siteAggregateKey);
    const priorSite =
      priorSiteRecord !== undefined && priorSiteRecord.kind === 'aggregate' ? priorSiteRecord : null;
    nextSiteAggregate = {
      id: siteAggregateKey,
      kind: 'aggregate',
      policyRevision: input.policyRevision,
      categoryId: input.categoryId,
      host: siteHost,
      count: (priorSite?.count ?? 0) + 1,
      firstRecordedLocalMs: priorSite?.firstRecordedLocalMs ?? input.nowLocalMs,
      lastRecordedLocalMs: input.nowLocalMs,
    };
    records.set(siteAggregateKey, nextSiteAggregate);
  }

  let pending: TelemetryPendingBatchRecord | null = null;
  const aggregates: TelemetryAggregateRecord[] = [];
  for (const record of records.values()) {
    if (record.kind === 'pending') pending = record;
    else aggregates.push(record);
  }

  let degradedReason: TelemetryDegradedReason | null = null;
  if (corruptIds.length > 0) degradedReason = 'outbox_corrupt';
  const droppedIds = new Set<string>();
  const kept: TelemetryAggregateRecord[] = [];
  for (const aggregate of aggregates) {
    if (input.nowLocalMs - aggregate.lastRecordedLocalMs > OUTBOX_MAX_RETENTION_MS) {
      droppedIds.add(aggregate.id);
      degradedReason ??= 'retention_expired';
    } else {
      kept.push(aggregate);
    }
  }
  if (pending !== null && input.nowLocalMs - pending.createdAtLocalMs > OUTBOX_MAX_RETENTION_MS) {
    droppedIds.add(pending.id);
    pending = null;
    degradedReason ??= 'retention_expired';
  }
  kept.sort(
    (a, b) => a.lastRecordedLocalMs - b.lastRecordedLocalMs || compareText(a.id, b.id),
  );
  while (kept.length > OUTBOX_MAX_ENTRIES) {
    const dropped = kept.shift();
    if (dropped === undefined) break;
    droppedIds.add(dropped.id);
    degradedReason ??= 'outbox_overflow';
  }
  let totalBytes = pending === null ? 0 : recordBytes(pending);
  for (const aggregate of kept) totalBytes += recordBytes(aggregate);
  while (totalBytes > OUTBOX_MAX_BYTES && kept.length > 0) {
    const dropped = kept.shift();
    if (dropped === undefined) break;
    droppedIds.add(dropped.id);
    totalBytes -= recordBytes(dropped);
    degradedReason ??= 'outbox_overflow';
  }
  const keptAggregateIds = new Set(kept.map((aggregate) => aggregate.id));

  const nextDedupe: Record<string, number> = {};
  for (const [key, seenAt] of Object.entries(dedupe)) {
    if (Math.abs(input.nowLocalMs - seenAt) < DEDUPE_WINDOW_MS) nextDedupe[key] = seenAt;
  }
  nextDedupe[input.dedupeKey] = input.nowLocalMs;
  const boundedDedupe = boundDedupe(nextDedupe);
  hourly[input.categoryId] = { hourStartMs, count: currentHourCount + 1 };

  const tx = db.transaction(['meta', OUTBOX_STORE], 'readwrite');
  const done = transactionDone(tx);
  const metaStore = tx.objectStore('meta');
  const outboxStore = tx.objectStore(OUTBOX_STORE);
  const requests: Promise<unknown>[] = [];
  if (degradedReason !== null && parseTelemetryDegradedMarker(degradedRaw) === null) {
    requests.push(
      requestToPromise(
        metaStore.put({
          key: META_KEYS.telemetryDegraded,
          value: { degraded: true, reason: degradedReason, atLocalMs: input.nowLocalMs } satisfies TelemetryDegradedMarker,
        }),
      ),
    );
  }
  requests.push(requestToPromise(metaStore.put({ key: META_KEYS.telemetryDedupe, value: boundedDedupe })));
  requests.push(requestToPromise(metaStore.put({ key: META_KEYS.telemetryHourly, value: hourly })));
  if (keptAggregateIds.has(aggregateKey)) {
    requests.push(requestToPromise(outboxStore.put(nextAggregate)));
  }
  if (nextSiteAggregate !== null && keptAggregateIds.has(nextSiteAggregate.id)) {
    requests.push(requestToPromise(outboxStore.put(nextSiteAggregate)));
  }
  for (const id of droppedIds) {
    if (!keptAggregateIds.has(id)) requests.push(requestToPromise(outboxStore.delete(id)));
  }
  for (const id of corruptIds) requests.push(requestToPromise(outboxStore.delete(id)));
  await Promise.all([...requests, done]);
  return 'counted';
}

export function freezeNextBatch(db: IDBDatabase, nowLocalMs: number): Promise<TelemetryPendingBatchRecord | null> {
  return serialized(async () => {
    const snapshot = await readTelemetryOutbox(db);
    if (snapshot.pending !== null) return snapshot.pending;
    if (snapshot.aggregates.length === 0) return null;
    const ordered = snapshot.aggregates
      .slice()
      .sort(
        (a, b) => a.firstRecordedLocalMs - b.firstRecordedLocalMs || compareText(a.id, b.id),
      );
    const policyRevision = ordered[0].policyRevision;
    const categoryOrder = new Map(TELEMETRY_CATEGORIES.map((category, index) => [category, index]));
    const sameRevisionAll = ordered.filter((aggregate) => aggregate.policyRevision === policyRevision);
    const sameRevision = sameRevisionAll
      .filter((aggregate) => aggregate.host === undefined)
      .sort(
        (a, b) =>
          (categoryOrder.get(a.categoryId) ?? 0) - (categoryOrder.get(b.categoryId) ?? 0),
      );
    const siteAggregates = sameRevisionAll
      .filter((aggregate) => aggregate.host !== undefined)
      .sort((a, b) => compareText(a.host ?? '', b.host ?? ''));
    const counts = sameRevision.map((aggregate) => ({
      categoryId: aggregate.categoryId,
      countDelta: Math.min(aggregate.count, BATCH_MAX_COUNT_DELTA),
    }));
    const sites = siteAggregates.map((aggregate) => ({
      host: aggregate.host as string,
      countDelta: Math.min(aggregate.count, BATCH_MAX_COUNT_DELTA),
    }));
    if (counts.length === 0 && sites.length > 0) {
      // Outbox overflow can drop the hostless personal_rule aggregate while site rows
      // survive; carry their total as the category row so the batch stays valid.
      const siteTotal = sites.reduce((sum, site) => sum + site.countDelta, 0);
      counts.push({
        categoryId: 'personal_rule' as TelemetryCategory,
        countDelta: Math.min(siteTotal, BATCH_MAX_COUNT_DELTA),
      });
    }
    const batchId = createRequestId();
    const requestId = createRequestId();
    const body = canonicalize(
      sites.length === 0
        ? { batchId, policyRevision, counts }
        : { batchId, policyRevision, counts, sites },
    );
    const bodyDigest = await sha256HexOf(utf8Encode(body));
    const record: TelemetryPendingBatchRecord = {
      id: TELEMETRY_PENDING_ID,
      kind: 'pending',
      batchId,
      requestId,
      policyRevision,
      body,
      bodyDigest,
      createdAtLocalMs: nowLocalMs,
    };
    const tx = db.transaction(OUTBOX_STORE, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(OUTBOX_STORE);
    const requests: Promise<unknown>[] = [requestToPromise(store.put(record))];
    for (const aggregate of [...sameRevision, ...siteAggregates]) {
      const delta = Math.min(aggregate.count, BATCH_MAX_COUNT_DELTA);
      const remaining = aggregate.count - delta;
      if (remaining === 0) {
        requests.push(requestToPromise(store.delete(aggregate.id)));
      } else {
        requests.push(requestToPromise(store.put({ ...aggregate, count: remaining })));
      }
    }
    await Promise.all([...requests, done]);
    return record;
  });
}

export function deletePendingBatch(db: IDBDatabase, expectedBatchId: string): Promise<void> {
  return serialized(async () => {
    const raw = await readStoreRecord<unknown>(db, OUTBOX_STORE, TELEMETRY_PENDING_ID);
    const parsed = parseOutboxRecord(raw);
    if (parsed === null || parsed.kind !== 'pending' || parsed.batchId !== expectedBatchId) return;
    const tx = db.transaction(OUTBOX_STORE, 'readwrite');
    const done = transactionDone(tx);
    await Promise.all([requestToPromise(tx.objectStore(OUTBOX_STORE).delete(TELEMETRY_PENDING_ID)), done]);
  });
}

export function markTelemetryDegraded(
  db: IDBDatabase,
  reason: TelemetryDegradedReason,
  nowLocalMs: number,
): Promise<void> {
  return serialized(async () => {
    const existing = parseTelemetryDegradedMarker(await readMeta<unknown>(db, META_KEYS.telemetryDegraded));
    if (existing !== null) return;
    await writeMeta<TelemetryDegradedMarker>(db, META_KEYS.telemetryDegraded, {
      degraded: true,
      reason,
      atLocalMs: nowLocalMs,
    });
  });
}

export function dropRejectedBatch(
  db: IDBDatabase,
  pending: TelemetryPendingBatchRecord,
  nowLocalMs: number,
): Promise<void> {
  return serialized(async () => {
    const degradedRaw = await readMeta<unknown>(db, META_KEYS.telemetryDegraded);
    const snapshot = await readTelemetryOutbox(db);
    const tx = db.transaction(['meta', OUTBOX_STORE], 'readwrite');
    const done = transactionDone(tx);
    const requests: Promise<unknown>[] = [];
    if (parseTelemetryDegradedMarker(degradedRaw) === null) {
      requests.push(
        requestToPromise(
          tx.objectStore('meta').put({
            key: META_KEYS.telemetryDegraded,
            value: { degraded: true, reason: 'batch_rejected', atLocalMs: nowLocalMs } satisfies TelemetryDegradedMarker,
          }),
        ),
      );
    }
    const outboxStore = tx.objectStore(OUTBOX_STORE);
    requests.push(requestToPromise(outboxStore.delete(TELEMETRY_PENDING_ID)));
    for (const aggregate of snapshot.aggregates) {
      if (aggregate.policyRevision === pending.policyRevision) {
        requests.push(requestToPromise(outboxStore.delete(aggregate.id)));
      }
    }
    await Promise.all([...requests, done]);
  });
}

export const TELEMETRY_META_KEYS = [
  META_KEYS.telemetryDedupe,
  META_KEYS.telemetryHourly,
  META_KEYS.telemetryDegraded,
  META_KEYS.telemetryDiagnostics,
] as const;

// Clears the telemetry outbox and its meta keys inside an existing readwrite transaction
// that includes the telemetryOutbox + meta stores (pairing pin, revocation wipe).
export function clearTelemetryInTransaction(tx: IDBTransaction): void {
  tx.objectStore(OUTBOX_STORE).clear();
  const metaStore = tx.objectStore('meta');
  for (const key of TELEMETRY_META_KEYS) metaStore.delete(key);
}

export type TelemetryDiagnosticKind = 'invalidMessage' | 'unsupportedAttribution';

export function bumpTelemetryDiagnostic(db: IDBDatabase, kind: TelemetryDiagnosticKind): Promise<void> {
  return serialized(async () => {
    try {
      const current = parseTelemetryDiagnostics(await readMeta<unknown>(db, META_KEYS.telemetryDiagnostics));
      if (current[kind] >= TELEMETRY_DIAGNOSTIC_MAX) return;
      await writeMeta<TelemetryDiagnostics>(db, META_KEYS.telemetryDiagnostics, {
        ...current,
        [kind]: current[kind] + 1,
      });
    } catch {
      // Bounded local diagnostic counter is best effort.
    }
  });
}
