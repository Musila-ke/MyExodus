// Dataset staging persistence (plan §4.12, §8.14): staged pack bytes, batch chunks and the
// monotonic import cursor live in `datasetStaging`; verified active/previous dataset records
// live in `datasets`. The active pointer is committed only inside ruleManager's commit tx
// through commitActiveDatasetInTransaction (commitExtra) after DNR readback verification.
import { bytesToHex, sha256, type Bytes } from '../crypto/encoding.ts';
import type { JsonValue } from '../crypto/json.ts';
import { SHA256_HEX_RE } from '../crypto/schema.ts';
import { CATEGORY_ORDER } from '../filtering/priorities.ts';
import {
  META_KEYS,
  readMeta,
  readStoreRecord,
  requestToPromise,
  transactionDone,
  writeStoreRecord,
} from '../persistence/repositories.ts';
import {
  isDatasetUint64Decimal,
  parseDatasetManifest,
  type DatasetCategoryCounts,
  type DatasetManifest,
} from './manifest.ts';
import type { DatasetRecord } from './streamImport.ts';
import type { ActiveDatasetSummary } from './verify.ts';

export const DATASET_STORE = 'datasetStaging';
export const DATASETS_STORE = 'datasets';
export const DATASET_STAGING_STATE_ID = 'state';
export const DATASET_STAGING_PACK_ID = 'pack';
export const DATASET_STAGING_CHUNK_PREFIX = 'chunk:';
export const DATASET_ACTIVE_RECORD_ID = 'active';
export const DATASET_PREVIOUS_RECORD_ID = 'previous';

export type StagingStage = 'downloaded' | 'importing' | 'imported';

export interface StagingCursor {
  recordCount: number;
  chunkCount: number;
  counts: DatasetCategoryCounts;
}

export interface DatasetStagingState {
  id: typeof DATASET_STAGING_STATE_ID;
  stagingVersion: string;
  manifestDigestHex: string;
  compressedSha256: string;
  compressedBytes: number;
  stage: StagingStage;
  cursor: StagingCursor;
}

export interface DatasetStagingPackRecord {
  id: typeof DATASET_STAGING_PACK_ID;
  stagingVersion: string;
  bytes: Bytes;
}

export interface DatasetStagingChunkRecord {
  id: string;
  stagingVersion: string;
  records: DatasetRecord[];
}

export interface DatasetDomains {
  adult: string[];
  gambling: string[];
  social: string[];
}

export interface StoredDatasetRecord {
  id: 'active' | 'previous';
  manifest: DatasetManifest;
  manifestDigestHex: string;
  datasetVersion: string;
  sha256: string;
  categoryCounts: DatasetCategoryCounts;
  packBytes: Bytes;
  verifiedAtMs: number;
}

function isPlainRecord(value: unknown): value is { [key: string]: unknown } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCountsObject(value: unknown): DatasetCategoryCounts | null {
  if (!isPlainRecord(value)) return null;
  if (Object.keys(value).length !== CATEGORY_ORDER.length) return null;
  for (const category of CATEGORY_ORDER) {
    const count = value[category];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
  }
  return { adult: value.adult as number, gambling: value.gambling as number, social: value.social as number };
}

export function countsSum(counts: DatasetCategoryCounts): number {
  return counts.adult + counts.gambling + counts.social;
}

export function stagingChunkId(index: number): string {
  return `${DATASET_STAGING_CHUNK_PREFIX}${String(index).padStart(6, '0')}`;
}

export function parseStagingState(value: unknown): DatasetStagingState | null {
  if (!isPlainRecord(value) || value.id !== DATASET_STAGING_STATE_ID) return null;
  const stagingVersion = value.stagingVersion;
  const manifestDigestHex = value.manifestDigestHex;
  const compressedSha256 = value.compressedSha256;
  const compressedBytes = value.compressedBytes;
  const stage = value.stage;
  if (!isDatasetUint64Decimal(stagingVersion)) return null;
  if (typeof manifestDigestHex !== 'string' || !SHA256_HEX_RE.test(manifestDigestHex)) return null;
  if (typeof compressedSha256 !== 'string' || !SHA256_HEX_RE.test(compressedSha256)) return null;
  if (typeof compressedBytes !== 'number' || !Number.isSafeInteger(compressedBytes) || compressedBytes < 1) {
    return null;
  }
  if (stage !== 'downloaded' && stage !== 'importing' && stage !== 'imported') return null;
  const cursorRaw = value.cursor;
  if (!isPlainRecord(cursorRaw)) return null;
  const recordCount = cursorRaw.recordCount;
  const chunkCount = cursorRaw.chunkCount;
  const counts = parseCountsObject(cursorRaw.counts);
  if (typeof recordCount !== 'number' || !Number.isSafeInteger(recordCount) || recordCount < 0) return null;
  if (typeof chunkCount !== 'number' || !Number.isSafeInteger(chunkCount) || chunkCount < 0) return null;
  if (counts === null || countsSum(counts) !== recordCount) return null;
  if (recordCount === 0 ? chunkCount !== 0 : chunkCount < 1 || chunkCount > recordCount) return null;
  if (stage === 'downloaded' && recordCount !== 0) return null;
  if (stage === 'imported' && recordCount === 0) return null;
  return {
    id: DATASET_STAGING_STATE_ID,
    stagingVersion,
    manifestDigestHex,
    compressedSha256,
    compressedBytes,
    stage,
    cursor: { recordCount, chunkCount, counts },
  };
}

export async function readStagingState(db: IDBDatabase): Promise<DatasetStagingState | null> {
  const record = await readStoreRecord<unknown>(db, DATASET_STORE, DATASET_STAGING_STATE_ID);
  return parseStagingState(record);
}

export async function writeStagingDownload(
  db: IDBDatabase,
  state: DatasetStagingState,
  packBytes: Bytes,
): Promise<void> {
  const packRecord: DatasetStagingPackRecord = {
    id: DATASET_STAGING_PACK_ID,
    stagingVersion: state.stagingVersion,
    bytes: packBytes,
  };
  const tx = db.transaction(DATASET_STORE, 'readwrite');
  const done = transactionDone(tx);
  const store = tx.objectStore(DATASET_STORE);
  const requests = [requestToPromise(store.put(state)), requestToPromise(store.put(packRecord))];
  try {
    await Promise.all([...requests, done]);
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // Transaction already aborted.
    }
    await Promise.allSettled([...requests, done]);
    throw error;
  }
}

export async function markStagingStage(
  db: IDBDatabase,
  stagingVersion: string,
  stage: StagingStage,
): Promise<DatasetStagingState | null> {
  const state = await readStagingState(db);
  if (state === null || state.stagingVersion !== stagingVersion) return null;
  if (stage === 'imported' && state.cursor.recordCount === 0) return null;
  const next: DatasetStagingState = { ...state, stage };
  await writeStoreRecord(db, DATASET_STORE, next);
  return next;
}

export async function appendStagingBatch(
  db: IDBDatabase,
  stagingVersion: string,
  records: DatasetRecord[],
): Promise<StagingCursor | null> {
  if (records.length === 0) return null;
  const state = await readStagingState(db);
  if (state === null || state.stagingVersion !== stagingVersion || state.stage !== 'importing') return null;
  const counts: DatasetCategoryCounts = { ...state.cursor.counts };
  const copied: DatasetRecord[] = [];
  for (const record of records) {
    if (record.categoryId !== 'adult' && record.categoryId !== 'gambling' && record.categoryId !== 'social') {
      return null;
    }
    if (typeof record.domain !== 'string' || record.domain.length === 0) return null;
    counts[record.categoryId] += 1;
    copied.push({ categoryId: record.categoryId, domain: record.domain });
  }
  const cursor: StagingCursor = {
    recordCount: state.cursor.recordCount + records.length,
    chunkCount: state.cursor.chunkCount + 1,
    counts,
  };
  const nextState: DatasetStagingState = { ...state, cursor };
  const chunk: DatasetStagingChunkRecord = {
    id: stagingChunkId(state.cursor.chunkCount),
    stagingVersion,
    records: copied,
  };
  const tx = db.transaction(DATASET_STORE, 'readwrite');
  const done = transactionDone(tx);
  const store = tx.objectStore(DATASET_STORE);
  const requests = [requestToPromise(store.put(chunk)), requestToPromise(store.put(nextState))];
  try {
    await Promise.all([...requests, done]);
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // Transaction already aborted.
    }
    await Promise.allSettled([...requests, done]);
    throw error;
  }
  return cursor;
}

export async function clearDatasetStaging(db: IDBDatabase): Promise<void> {
  const tx = db.transaction(DATASET_STORE, 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore(DATASET_STORE).clear();
  await done;
}

export async function revalidateStagingPack(
  db: IDBDatabase,
  state: DatasetStagingState,
): Promise<Bytes | null> {
  const record = await readStoreRecord<unknown>(db, DATASET_STORE, DATASET_STAGING_PACK_ID);
  if (!isPlainRecord(record) || record.id !== DATASET_STAGING_PACK_ID) return null;
  if (record.stagingVersion !== state.stagingVersion) return null;
  const bytes = record.bytes;
  if (!(bytes instanceof Uint8Array) || bytes.length !== state.compressedBytes) return null;
  const packBytes = bytes as Bytes;
  const digest = bytesToHex(await sha256(packBytes));
  return digest === state.compressedSha256 ? packBytes : null;
}

export async function verifyStagingChunksForResume(
  db: IDBDatabase,
  state: DatasetStagingState,
  batchSize: number,
): Promise<boolean> {
  const { chunkCount, recordCount } = state.cursor;
  if (chunkCount === 0) return recordCount === 0;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) return false;
  if (recordCount > chunkCount * batchSize) return false;
  const lastLength = recordCount - (chunkCount - 1) * batchSize;
  if (lastLength < 1 || lastLength > batchSize) return false;
  const tx = db.transaction(DATASET_STORE, 'readonly');
  const store = tx.objectStore(DATASET_STORE);
  const requests: Promise<unknown>[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    requests.push(requestToPromise(store.get(stagingChunkId(index))));
  }
  const results = await Promise.all(requests);
  for (let index = 0; index < results.length; index += 1) {
    const chunk = results[index];
    if (!isPlainRecord(chunk)) return false;
    if (chunk.id !== stagingChunkId(index) || chunk.stagingVersion !== state.stagingVersion) return false;
    if (!Array.isArray(chunk.records)) return false;
    const expected = index === results.length - 1 ? lastLength : batchSize;
    if (chunk.records.length !== expected) return false;
  }
  return true;
}

export async function readStagedDomains(
  db: IDBDatabase,
  state: DatasetStagingState,
): Promise<DatasetDomains | null> {
  if (state.stage !== 'imported') return null;
  const { chunkCount, recordCount, counts } = state.cursor;
  if (chunkCount === 0) return null;
  const tx = db.transaction(DATASET_STORE, 'readonly');
  const store = tx.objectStore(DATASET_STORE);
  const requests: Promise<unknown>[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    requests.push(requestToPromise(store.get(stagingChunkId(index))));
  }
  const results = await Promise.all(requests);
  const domains: DatasetDomains = { adult: [], gambling: [], social: [] };
  const tallied: DatasetCategoryCounts = { adult: 0, gambling: 0, social: 0 };
  let total = 0;
  for (let index = 0; index < results.length; index += 1) {
    const chunk = results[index];
    if (!isPlainRecord(chunk) || chunk.id !== stagingChunkId(index)) return null;
    if (chunk.stagingVersion !== state.stagingVersion || !Array.isArray(chunk.records)) return null;
    for (const rawRecord of chunk.records) {
      if (!isPlainRecord(rawRecord)) return null;
      const categoryId = rawRecord.categoryId;
      const domain = rawRecord.domain;
      if (categoryId !== 'adult' && categoryId !== 'gambling' && categoryId !== 'social') return null;
      if (typeof domain !== 'string' || domain.length === 0) return null;
      domains[categoryId].push(domain);
      tallied[categoryId] += 1;
      total += 1;
    }
  }
  if (total !== recordCount) return null;
  for (const category of CATEGORY_ORDER) {
    if (tallied[category] !== counts[category]) return null;
  }
  return domains;
}

export function parseActiveDatasetPointer(value: unknown): ActiveDatasetSummary | null {
  if (!isPlainRecord(value)) return null;
  if (Object.keys(value).length !== 4) return null;
  const datasetVersion = value.datasetVersion;
  const manifestDigestHex = value.manifestDigestHex;
  const sha256 = value.sha256;
  const categoryCounts = parseCountsObject(value.categoryCounts);
  if (!isDatasetUint64Decimal(datasetVersion)) return null;
  if (typeof manifestDigestHex !== 'string' || !SHA256_HEX_RE.test(manifestDigestHex)) return null;
  if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) return null;
  if (categoryCounts === null) return null;
  return { datasetVersion, manifestDigestHex, sha256, categoryCounts };
}

function parseStoredDatasetRecord(value: unknown, id: 'active' | 'previous'): StoredDatasetRecord | null {
  if (!isPlainRecord(value) || value.id !== id) return null;
  if (value.manifest === null || typeof value.manifest !== 'object' || Array.isArray(value.manifest)) return null;
  const parsed = parseDatasetManifest(value.manifest as JsonValue);
  if (!parsed.ok) return null;
  const manifest = parsed.manifest;
  const manifestDigestHex = value.manifestDigestHex;
  if (typeof manifestDigestHex !== 'string' || !SHA256_HEX_RE.test(manifestDigestHex)) return null;
  if (value.datasetVersion !== manifest.datasetVersion) return null;
  if (value.sha256 !== manifest.sha256) return null;
  const categoryCounts = parseCountsObject(value.categoryCounts);
  if (categoryCounts === null) return null;
  for (const category of CATEGORY_ORDER) {
    if (categoryCounts[category] !== manifest.categoryCounts[category]) return null;
  }
  const packBytes = value.packBytes;
  if (!(packBytes instanceof Uint8Array) || packBytes.length !== manifest.compressedBytes) return null;
  const verifiedAtMs = value.verifiedAtMs;
  if (typeof verifiedAtMs !== 'number' || !Number.isSafeInteger(verifiedAtMs) || verifiedAtMs < 0) return null;
  return {
    id,
    manifest,
    manifestDigestHex,
    datasetVersion: manifest.datasetVersion,
    sha256: manifest.sha256,
    categoryCounts,
    packBytes: packBytes as Bytes,
    verifiedAtMs,
  };
}

export async function readActiveDatasetRecord(db: IDBDatabase): Promise<StoredDatasetRecord | null> {
  const raw = await readStoreRecord<unknown>(db, DATASETS_STORE, DATASET_ACTIVE_RECORD_ID);
  const record = parseStoredDatasetRecord(raw, DATASET_ACTIVE_RECORD_ID);
  if (record === null) return null;
  const digest = bytesToHex(await sha256(record.packBytes));
  return digest === record.sha256 ? record : null;
}

export async function readActiveDatasetSummary(db: IDBDatabase): Promise<ActiveDatasetSummary | null> {
  const record = await readActiveDatasetRecord(db);
  if (record !== null) {
    return {
      datasetVersion: record.datasetVersion,
      manifestDigestHex: record.manifestDigestHex,
      sha256: record.sha256,
      categoryCounts: { ...record.categoryCounts },
    };
  }
  const pointer = await readMeta<unknown>(db, META_KEYS.activeDataset);
  return parseActiveDatasetPointer(pointer);
}

export interface CommitActiveDatasetParams {
  manifest: DatasetManifest;
  manifestDigestHex: string;
  packBytes: Bytes;
  verifiedAtMs: number;
}

// Runs inside ruleManager's activation commit transaction: same tx writes the active record,
// moves the old active record to `previous`, writes the meta pointer and clears staging.
export function commitActiveDatasetInTransaction(tx: IDBTransaction, params: CommitActiveDatasetParams): void {
  const datasetsStore = tx.objectStore(DATASETS_STORE);
  const metaStore = tx.objectStore('meta');
  const stagingStore = tx.objectStore(DATASET_STORE);
  const activeRecord: StoredDatasetRecord = {
    id: DATASET_ACTIVE_RECORD_ID,
    manifest: params.manifest,
    manifestDigestHex: params.manifestDigestHex,
    datasetVersion: params.manifest.datasetVersion,
    sha256: params.manifest.sha256,
    categoryCounts: { ...params.manifest.categoryCounts },
    packBytes: params.packBytes,
    verifiedAtMs: params.verifiedAtMs,
  };
  const pointer: ActiveDatasetSummary = {
    datasetVersion: params.manifest.datasetVersion,
    manifestDigestHex: params.manifestDigestHex,
    sha256: params.manifest.sha256,
    categoryCounts: { ...params.manifest.categoryCounts },
  };
  const abort = (): void => {
    try {
      tx.abort();
    } catch {
      // Transaction already aborted.
    }
  };
  try {
    metaStore.put({ key: META_KEYS.activeDataset, value: pointer });
    const existing = datasetsStore.get(DATASET_ACTIVE_RECORD_ID);
    existing.onerror = abort;
    existing.onsuccess = () => {
      try {
        const previousRaw = existing.result as Record<string, unknown> | undefined;
        if (previousRaw !== undefined) {
          datasetsStore.put({ ...previousRaw, id: DATASET_PREVIOUS_RECORD_ID });
        }
        datasetsStore.put(activeRecord);
        stagingStore.clear();
      } catch {
        abort();
      }
    };
  } catch {
    abort();
  }
}
