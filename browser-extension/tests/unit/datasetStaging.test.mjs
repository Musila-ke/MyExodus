// Step 10 unit coverage (plan §4.12, §8.8, §9, §8.14): dataset staging and activation —
// bounded download, staged import cursor resume, active/previous dataset commit inside the
// rule activation transaction, coalescing, freshness marks and closed result mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { IDBFactory } from 'fake-indexeddb';
import { openDatabase } from '../../src/core/persistence/database.ts';
import {
  META_KEYS,
  readAllStoreRecords,
  readMeta,
  readStoreRecord,
  readStoredStatus,
  writeStoreRecord,
  writeStoredStatus,
} from '../../src/core/persistence/repositories.ts';
import { sanitizeStoredStatus } from '../../src/core/status/snapshot.ts';
import {
  buildManifest,
  signManifest,
  zeroCounts,
} from '../../scripts/lib/manifest.mjs';
import { FIXTURE_ATTRIBUTION, TEST_GENERATED_AT, TEST_KEY_ID } from '../dataset/helpers.mjs';
import { createRuleManager } from '../../src/core/filtering/ruleManager.ts';
import { createDatasetUpdater } from '../../src/core/dataset/updater.ts';
import {
  DATASET_ACTIVE_RECORD_ID,
  DATASET_PREVIOUS_RECORD_ID,
  DATASET_STAGING_PACK_ID,
  DATASET_STAGING_STATE_ID,
  DATASET_STORE,
  DATASETS_STORE,
  readActiveDatasetSummary,
  readStagingState,
} from '../../src/core/dataset/staging.ts';

const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pinnedKey = {
  keyId: TEST_KEY_ID,
  spkiBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
};

const RECORDS_V1 = [
  { categoryId: 'adult', domain: 'alpha.example.com' },
  { categoryId: 'gambling', domain: 'bet.example.com' },
  { categoryId: 'social', domain: 'chat.example.com' },
];
const RECORDS_V2 = [
  { categoryId: 'adult', domain: 'alpha.example.com' },
  { categoryId: 'adult', domain: 'beta.example.com' },
  { categoryId: 'gambling', domain: 'bet.example.com' },
  { categoryId: 'social', domain: 'chat.example.com' },
];

function sha256Hex(bytes) {
  return nodeCrypto.createHash('sha256').update(bytes).digest('hex');
}

function packFor(records) {
  const text = `${records.map((r) => JSON.stringify({ categoryId: r.categoryId, domain: r.domain })).join('\n')}\n`;
  const uncompressed = Buffer.from(text, 'utf8');
  const bytes = new Uint8Array(gzipSync(uncompressed, { level: 9 }));
  const counts = { adult: 0, gambling: 0, social: 0 };
  for (const record of records) counts[record.categoryId] += 1;
  return { bytes, uncompressedBytes: uncompressed.length, counts, sha: sha256Hex(bytes) };
}

function buildVersion(version, records, previousManifest = null, extra = {}) {
  const pack = packFor(records);
  const unsigned = buildManifest({
    datasetVersion: String(version),
    generatedAtUtc: TEST_GENERATED_AT,
    sourceRevision: `domain_dataset_5.db@sha256:${'a'.repeat(64)}`,
    normalizerVersion: `ut46-nt-std3-v1@sha256:${'b'.repeat(64)}`,
    publicSuffixListVersion: '2026-09-18_18-42-54_UTC',
    categoryCounts: pack.counts,
    quarantineCounts: zeroCounts(),
    previousManifest,
    shrinkReasons: {},
    shrinkApprovals: {},
    compressedBytes: pack.bytes.length,
    uncompressedBytes: pack.uncompressedBytes,
    sha256: pack.sha,
    attribution: FIXTURE_ATTRIBUTION,
    signingKeyId: TEST_KEY_ID,
    ...extra,
  });
  const signed = signManifest(unsigned, { keyId: TEST_KEY_ID, privateKey });
  return { ...signed, unsignedManifest: unsigned, pack, digestHex: signed.etag.slice(1, -1) };
}

async function freshDb() {
  globalThis.indexedDB = new IDBFactory();
  return openDatabase();
}

function policy(overrides = {}) {
  return {
    schemaVersion: 1,
    accountUid: 'uid-1',
    deviceId: 'device-1',
    policyEpoch: 'epoch-1',
    revision: '1',
    issuedAtUtc: '2026-12-28T10:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: false },
    personalRestrictions: [],
    allowList: [],
    ...overrides,
  };
}

function headersOf(entries = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(entries)) lower[key.toLowerCase()] = value;
  return { get: (name) => lower[String(name).toLowerCase()] ?? null };
}

function gzipResponse(bytes) {
  return {
    status: 200,
    headers: headersOf({ 'content-type': 'application/gzip', 'content-length': String(bytes.length) }),
    text: async () => '',
    arrayBuffer: async () => bytes.slice().buffer,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

function manifestResponse(text) {
  return {
    status: 200,
    headers: headersOf({ 'content-type': 'application/json; charset=utf-8' }),
    text: async () => text,
  };
}

function statusResponse(status) {
  return {
    status,
    headers: headersOf({}),
    text: async () => '',
  };
}

function packFetchRouter(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    for (const [suffix, response] of routes) {
      if (url.endsWith(suffix)) return typeof response === 'function' ? response(url, init) : response;
    }
    throw new Error(`unexpected pack url ${url}`);
  };
  fn.calls = calls;
  return fn;
}

// Browser getDynamicRules() shape: unset optionals come back as null and extra fields appear.
function browserShape(rule) {
  const redirect = rule.action.redirect;
  let action;
  if (rule.action.type === 'redirect') {
    if (redirect.transform !== undefined) {
      action = { type: 'redirect', redirect: { transform: structuredClone(redirect.transform) } };
    } else if (redirect.extensionPath !== undefined) {
      action = { type: 'redirect', redirect: { extensionPath: redirect.extensionPath, url: null } };
    } else {
      action = { type: 'redirect', redirect: { extensionPath: null, url: redirect.url } };
    }
  } else if (rule.action.type === 'modifyHeaders') {
    action = {
      type: 'modifyHeaders',
      redirect: null,
      requestHeaders: structuredClone(rule.action.requestHeaders),
    };
  } else {
    action = { type: rule.action.type, redirect: null };
  }
  const condition = {
    requestDomains: [...rule.condition.requestDomains],
    resourceTypes: [...rule.condition.resourceTypes],
    urlFilter: rule.condition.urlFilter ?? null,
  };
  return { id: rule.id, priority: rule.priority, action, condition, extraBrowserField: 'ignored' };
}

function fakeDnr() {
  const store = new Map();
  const calls = [];
  const api = {
    maxDynamicRules: null,
    maxUnsafeDynamicRules: null,
    async updateDynamicRules(opts) {
      calls.push({
        removeRuleIds: [...(opts.removeRuleIds ?? [])],
        addRules: (opts.addRules ?? []).map((rule) => structuredClone(rule)),
      });
      for (const id of opts.removeRuleIds ?? []) store.delete(id);
      for (const rule of opts.addRules ?? []) {
        if (store.has(rule.id)) throw new Error(`duplicate dynamic rule id ${rule.id}`);
        store.set(rule.id, structuredClone(rule));
      }
    },
    async getDynamicRules() {
      return [...store.values()].sort((a, b) => a.id - b.id).map(browserShape);
    },
  };
  return { api, store, calls };
}

function updaterFor(db, options = {}) {
  const family = options.family ?? 'chromium';
  const dnr = options.dnr ?? fakeDnr();
  const ruleManager =
    options.ruleManager ?? createRuleManager({ openDb: async () => db, dnr: dnr.api, family });
  const updater = createDatasetUpdater({
    openDb: async () => db,
    ruleManager,
    family,
    manifestKey: pinnedKey,
    datasetBaseUrl: 'https://dataset.example.test',
    ...(options.manifestFetchImpl !== undefined ? { manifestFetchImpl: options.manifestFetchImpl } : {}),
    ...(options.packFetchImpl !== undefined ? { packFetchImpl: options.packFetchImpl } : {}),
    nowMs: () => 1_700_000_000_000,
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
  });
  return { updater, dnr, ruleManager };
}

function failDatasetStagingWrites(db, failCalls) {
  const original = db.transaction.bind(db);
  const failSet = new Set(failCalls);
  const state = { count: 0 };
  db.transaction = (stores, mode, options) => {
    if (stores === DATASET_STORE && mode === 'readwrite') {
      state.count += 1;
      if (failSet.has(state.count)) throw new Error(`injected datasetStaging write #${state.count}`);
    }
    return original(stores, mode, options);
  };
  return {
    state,
    restore: () => {
      delete db.transaction;
    },
  };
}

const V1 = buildVersion(1, RECORDS_V1);

test('fresh v1 manifest imports, compiles and commits the active dataset with the rules', async () => {
  const db = await freshDb();
  const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });

  const result = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.equal(result.status, 'activated');
  assert.equal(result.datasetVersion, '1');
  assert.equal(result.manifestDigestHex, V1.digestHex);
  assert.equal(result.dnrMutations, 1);
  assert.equal(result.acknowledgement, 'not_required');
  assert.ok(result.changedGroups.includes('category:adult'));
  assert.ok(result.ruleCount > 0);
  assert.equal(packFetch.calls.length, 1);
  assert.equal(
    packFetch.calls[0].url,
    'https://dataset.example.test/api/v1/browser/datasets/1/pack.ndjson.gz',
  );
  assert.equal(dnr.calls.length, 1);
  assert.ok(dnr.store.size > 0);

  const summary = await readActiveDatasetSummary(db);
  assert.deepEqual(summary, {
    datasetVersion: '1',
    manifestDigestHex: V1.digestHex,
    sha256: V1.pack.sha,
    categoryCounts: V1.pack.counts,
  });
  const activeRecord = await readStoreRecord(db, DATASETS_STORE, DATASET_ACTIVE_RECORD_ID);
  assert.equal(activeRecord.datasetVersion, '1');
  assert.equal(activeRecord.packBytes.length, V1.pack.bytes.length);
  assert.equal(await readStoreRecord(db, DATASETS_STORE, DATASET_PREVIOUS_RECORD_ID), undefined);
  assert.equal(await readStagingState(db), null);
  assert.equal((await readAllStoreRecords(db, DATASET_STORE)).length, 0);

  const pointer = await readMeta(db, META_KEYS.activeDataset);
  assert.equal(pointer.datasetVersion, '1');
  const status = await readStoredStatus(db);
  assert.equal(status.datasetFreshness, 'current');
  assert.equal(status.enforcement, 'active');
  assert.equal(status.datasetVersion, '1');
  assert.equal(status.categoryToggles.adult, true);
  assert.ok(await readMeta(db, META_KEYS.activeRuleState));
});

test('second version activation keeps the previous verified pack as rollback state', async () => {
  const db = await freshDb();
  const v2 = buildVersion(2, RECORDS_V2, V1.unsignedManifest);
  const packFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)],
    ['/datasets/2/pack.ndjson.gz', gzipResponse(v2.pack.bytes)],
  ]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });

  assert.equal((await updater.updateFromManifestText(V1.manifestText, { policy: policy() })).status, 'activated');
  const second = await updater.updateFromManifestText(v2.manifestText, { policy: policy() });
  assert.equal(second.status, 'activated');
  assert.equal(second.dnrMutations, 1);
  assert.deepEqual(second.changedGroups, ['category:adult']);
  assert.equal(dnr.calls.length, 2);

  const summary = await readActiveDatasetSummary(db);
  assert.equal(summary.datasetVersion, '2');
  assert.equal(summary.manifestDigestHex, v2.digestHex);
  const activeRecord = await readStoreRecord(db, DATASETS_STORE, DATASET_ACTIVE_RECORD_ID);
  assert.equal(activeRecord.datasetVersion, '2');
  assert.equal(activeRecord.packBytes.length, v2.pack.bytes.length);
  const previous = await readStoreRecord(db, DATASETS_STORE, DATASET_PREVIOUS_RECORD_ID);
  assert.equal(previous.id, 'previous');
  assert.equal(previous.datasetVersion, '1');
  assert.equal(previous.sha256, V1.pack.sha);
  assert.equal(previous.manifestDigestHex, V1.digestHex);
  assert.deepEqual([...previous.packBytes], [...V1.pack.bytes]);
  assert.equal(await readStagingState(db), null);
});

test('re-feeding the active manifest is idempotent and marks freshness current', async () => {
  const db = await freshDb();
  const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });
  assert.equal((await updater.updateFromManifestText(V1.manifestText, { policy: policy() })).status, 'activated');
  await writeStoredStatus(
    db,
    sanitizeStoredStatus({ ...(await readStoredStatus(db)), datasetFreshness: 'stale' }),
  );

  const again = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.deepEqual(again, { status: 'up_to_date', datasetVersion: '1', manifestDigestHex: V1.digestHex });
  assert.equal(packFetch.calls.length, 1);
  assert.equal(dnr.calls.length, 1);
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'current');
});

test('downgrade, same-version conflict and previous mismatch are rejected without invalidating', async () => {
  const db = await freshDb();
  const v2 = buildVersion(2, RECORDS_V2, V1.unsignedManifest);
  const packFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)],
    ['/datasets/2/pack.ndjson.gz', gzipResponse(v2.pack.bytes)],
  ]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });
  assert.equal((await updater.updateFromManifestText(V1.manifestText, { policy: policy() })).status, 'activated');
  assert.equal((await updater.updateFromManifestText(v2.manifestText, { policy: policy() })).status, 'activated');

  const downgrade = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.deepEqual(downgrade, { status: 'rejected', code: 'manifest_downgrade_rejected' });

  const conflict = buildVersion(2, RECORDS_V2, V1.unsignedManifest, {
    sourceRevision: `different-source@sha256:${'d'.repeat(64)}`,
  });
  assert.notEqual(conflict.digestHex, v2.digestHex);
  const conflictResult = await updater.updateFromManifestText(conflict.manifestText, { policy: policy() });
  assert.deepEqual(conflictResult, { status: 'rejected', code: 'manifest_version_conflict' });

  const stalePrevious = buildVersion(3, RECORDS_V1, V1.unsignedManifest);
  const previousResult = await updater.updateFromManifestText(stalePrevious.manifestText, { policy: policy() });
  assert.deepEqual(previousResult, { status: 'rejected', code: 'manifest_previous_mismatch' });

  const noPrevious = buildVersion(3, RECORDS_V1);
  const noPreviousResult = await updater.updateFromManifestText(noPrevious.manifestText, { policy: policy() });
  assert.deepEqual(noPreviousResult, { status: 'rejected', code: 'manifest_previous_mismatch' });

  assert.equal((await readActiveDatasetSummary(db)).datasetVersion, '2');
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'current');
  assert.equal(dnr.calls.length, 2);
});

test('invalid signature and malformed manifest JSON mark dataset freshness invalid', async () => {
  const db = await freshDb();
  const packFetch = packFetchRouter([]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });

  const tampered = JSON.parse(V1.manifestText);
  tampered.categoryCounts.adult = 5;
  const badSignature = await updater.updateFromManifestText(JSON.stringify(tampered), { policy: policy() });
  assert.deepEqual(badSignature, { status: 'rejected', code: 'manifest_signature_invalid' });
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'invalid');

  const malformed = await updater.updateFromManifestText('{"not":', { policy: policy() });
  assert.deepEqual(malformed, { status: 'rejected', code: 'manifest_json_invalid' });
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'invalid');
  assert.equal(await readActiveDatasetSummary(db), null);
  assert.equal(packFetch.calls.length, 0);
  assert.equal(dnr.calls.length, 0);
});

test('pack digest, length, too-large and network failures reject without touching state', async () => {
  const db = await freshDb();

  const shortFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes.slice(0, 10))],
  ]);
  const shortResult = await updaterFor(db, { packFetchImpl: shortFetch }).updater.updateFromManifestText(
    V1.manifestText,
    { policy: policy(), },
  );
  assert.deepEqual(shortResult, { status: 'rejected', code: 'pack_length_mismatch' });
  assert.equal((await readAllStoreRecords(db, DATASET_STORE)).length, 0);
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'update_available');

  const corrupted = V1.pack.bytes.slice();
  corrupted[10] ^= 0xff;
  const digestFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(corrupted)],
  ]);
  const digestResult = await updaterFor(db, { packFetchImpl: digestFetch }).updater.updateFromManifestText(
    V1.manifestText,
    { policy: policy() },
  );
  assert.deepEqual(digestResult, { status: 'rejected', code: 'pack_digest_mismatch' });
  assert.equal((await readAllStoreRecords(db, DATASET_STORE)).length, 0);
  assert.equal(await readActiveDatasetSummary(db), null);

  const oversized = new Uint8Array(V1.pack.bytes.length + 1);
  const tooLargeFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(oversized)]]);
  const tooLargeResult = await updaterFor(db, { packFetchImpl: tooLargeFetch }).updater.updateFromManifestText(
    V1.manifestText,
    { policy: policy() },
  );
  assert.equal(tooLargeResult.status, 'download_failed');
  assert.equal(tooLargeResult.failure.code, 'dataset_pack_too_large');
  assert.equal(tooLargeResult.failure.retryable, false);

  const offlineFetch = packFetchRouter([]);
  const offlineUpdater = createDatasetUpdater({
    openDb: async () => db,
    ruleManager: { activate: async () => ({ status: 'no_change', digestHex: 'd', revision: '1' }) },
    family: 'chromium',
    manifestKey: pinnedKey,
    datasetBaseUrl: 'https://dataset.example.test',
    packFetchImpl: async () => {
      throw new Error('offline');
    },
  });
  const offlineResult = await offlineUpdater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.equal(offlineResult.status, 'download_failed');
  assert.equal(offlineResult.failure.code, 'dataset_network_failure');
  assert.equal(offlineResult.failure.retryable, true);
  assert.equal(offlineFetch.calls.length, 0);
  assert.equal(await readActiveDatasetSummary(db), null);
  assert.equal((await readAllStoreRecords(db, DATASET_STORE)).length, 0);
});

test('import rejection clears staging and leaves the active dataset untouched', async () => {
  const db = await freshDb();
  const brokenRecords = [
    { categoryId: 'adult', domain: 'beta.example.com' },
    { categoryId: 'adult', domain: 'alpha.example.com' },
    { categoryId: 'gambling', domain: 'bet.example.com' },
    { categoryId: 'social', domain: 'chat.example.com' },
  ];
  const broken = buildVersion(1, brokenRecords);
  const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(broken.pack.bytes)]]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });

  const result = await updater.updateFromManifestText(broken.manifestText, { policy: policy() });
  assert.deepEqual(result, { status: 'rejected', code: 'record_order_invalid' });
  assert.equal((await readAllStoreRecords(db, DATASET_STORE)).length, 0);
  assert.equal(await readStagingState(db), null);
  assert.equal(await readActiveDatasetSummary(db), null);
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'update_available');
  assert.equal(dnr.calls.length, 0);
});

async function primePartialStaging() {
  const db = await freshDb();
  const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
  const { updater } = updaterFor(db, { packFetchImpl: packFetch, batchSize: 2 });
  const fail = failDatasetStagingWrites(db, [5]);
  const first = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  fail.restore();
  assert.deepEqual(first, { status: 'storage_failed', stage: 'staging_write' });
  const state = await readStagingState(db);
  assert.equal(state.stage, 'importing');
  assert.equal(state.cursor.recordCount, 2);
  assert.equal(state.cursor.chunkCount, 1);
  assert.deepEqual(state.cursor.counts, { adult: 1, gambling: 1, social: 0 });
  const packRecord = await readStoreRecord(db, DATASET_STORE, DATASET_STAGING_PACK_ID);
  assert.equal(packRecord.id, 'pack');
  assert.equal(packRecord.stagingVersion, '1');
  assert.equal(packRecord.bytes.length, V1.pack.bytes.length);
  return { db, packFetchCalls: packFetch.calls.length };
}

test('partial staging resumes after a crash without re-downloading', async () => {
  const { db, packFetchCalls } = await primePartialStaging();
  assert.equal(packFetchCalls, 1);

  const resumeFetch = packFetchRouter([]);
  const { updater } = updaterFor(db, { packFetchImpl: resumeFetch, batchSize: 2 });
  const resumed = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.equal(resumed.status, 'activated');
  assert.equal(resumed.datasetVersion, '1');
  assert.equal(resumeFetch.calls.length, 0);
  const summary = await readActiveDatasetSummary(db);
  assert.equal(summary.datasetVersion, '1');
  assert.equal(await readStagingState(db), null);
});

test('a corrupted staged pack forces a fresh bounded download', async () => {
  const { db } = await primePartialStaging();
  const packRecord = await readStoreRecord(db, DATASET_STORE, DATASET_STAGING_PACK_ID);
  const corrupted = new Uint8Array(packRecord.bytes);
  corrupted[0] ^= 0xff;
  await writeStoreRecord(db, DATASET_STORE, { ...packRecord, bytes: corrupted });

  const freshFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
  const { updater } = updaterFor(db, { packFetchImpl: freshFetch, batchSize: 2 });
  const result = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.equal(result.status, 'activated');
  assert.equal(freshFetch.calls.length, 1);
  assert.equal(await readStagingState(db), null);
});

test('compile failure keeps the imported staging and activates on retry without re-download', async () => {
  const db = await freshDb();
  const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
  const { updater, dnr } = updaterFor(db, { family: 'firefox', packFetchImpl: packFetch });

  const failed = await updater.updateFromManifestText(V1.manifestText, { policy: policy() });
  assert.deepEqual(failed, { status: 'compile_failed', code: 'redirect_base_missing' });
  assert.equal((await readStagingState(db)).stage, 'imported');
  assert.equal(packFetch.calls.length, 1);
  assert.equal(dnr.calls.length, 0);

  const retryFetch = packFetchRouter([]);
  const { updater: retryUpdater } = updaterFor(db, { family: 'firefox', packFetchImpl: retryFetch });
  const retried = await retryUpdater.updateFromManifestText(V1.manifestText, {
    policy: policy(),
    extensionBaseUrl: 'moz-extension://11111111-2222-4333-8444-555555555555/',
  });
  assert.equal(retried.status, 'activated');
  assert.equal(retried.datasetVersion, '1');
  assert.equal(retryFetch.calls.length, 0);
  assert.equal(await readStagingState(db), null);
});

test('no policy returns no_policy and leaves staging untouched', async () => {
  const db = await freshDb();
  const packFetch = packFetchRouter([]);
  const { updater } = updaterFor(db, { packFetchImpl: packFetch });
  const result = await updater.updateFromManifestText(V1.manifestText, { policy: null });
  assert.deepEqual(result, { status: 'no_policy', datasetVersion: '1', manifestDigestHex: V1.digestHex });
  assert.equal(packFetch.calls.length, 0);
  assert.equal((await readAllStoreRecords(db, DATASET_STORE)).length, 0);
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'update_available');
});

test('concurrent requests for the same manifest coalesce into one download', async () => {
  const db = await freshDb();
  const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
  const { updater } = updaterFor(db, { packFetchImpl: packFetch });
  const [first, second] = await Promise.all([
    updater.updateFromManifestText(V1.manifestText, { policy: policy() }),
    updater.updateFromManifestText(V1.manifestText, { policy: policy() }),
  ]);
  assert.equal(first.status, 'activated');
  assert.equal(second.status, 'activated');
  assert.equal(packFetch.calls.length, 1);
  assert.equal(await readStagedStateCount(db), 0);
});

async function readStagedStateCount(db) {
  return (await readAllStoreRecords(db, DATASET_STORE)).length;
}

test('different versions serialize so the newest verified manifest wins', async () => {
  const db = await freshDb();
  const v2 = buildVersion(2, RECORDS_V2, V1.unsignedManifest);
  const packFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)],
    ['/datasets/2/pack.ndjson.gz', gzipResponse(v2.pack.bytes)],
  ]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });
  const [first, second] = await Promise.all([
    updater.updateFromManifestText(V1.manifestText, { policy: policy() }),
    updater.updateFromManifestText(v2.manifestText, { policy: policy() }),
  ]);
  assert.equal(first.status, 'activated');
  assert.equal(first.datasetVersion, '1');
  assert.equal(second.status, 'activated');
  assert.equal(second.datasetVersion, '2');
  assert.equal(dnr.calls.length, 2);
  const summary = await readActiveDatasetSummary(db);
  assert.equal(summary.datasetVersion, '2');
  assert.equal(summary.manifestDigestHex, v2.digestHex);
  const previous = await readStoreRecord(db, DATASETS_STORE, DATASET_PREVIOUS_RECORD_ID);
  assert.equal(previous.datasetVersion, '1');
});

test('zero-delta new version commits the dataset pointer with dnrMutations 0', async () => {
  const db = await freshDb();
  const v2 = buildVersion(2, RECORDS_V1, V1.unsignedManifest);
  const packFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)],
    ['/datasets/2/pack.ndjson.gz', gzipResponse(v2.pack.bytes)],
  ]);
  const { updater, dnr } = updaterFor(db, { packFetchImpl: packFetch });
  assert.equal((await updater.updateFromManifestText(V1.manifestText, { policy: policy() })).status, 'activated');
  const result = await updater.updateFromManifestText(v2.manifestText, { policy: policy() });
  assert.equal(result.status, 'activated');
  assert.equal(result.dnrMutations, 0);
  assert.deepEqual(result.changedGroups, []);
  assert.equal(dnr.calls.length, 1);
  const summary = await readActiveDatasetSummary(db);
  assert.equal(summary.datasetVersion, '2');
  const previous = await readStoreRecord(db, DATASETS_STORE, DATASET_PREVIOUS_RECORD_ID);
  assert.equal(previous.datasetVersion, '1');
});

test('refreshFromServer uses the active etag and handles 304 and fresh manifests', async () => {
  const db = await freshDb();
  const v2 = buildVersion(2, RECORDS_V2, V1.unsignedManifest);
  const manifestCalls = [];
  let manifestHandler = () => statusResponse(304);
  const manifestFetchImpl = async (url, init) => {
    manifestCalls.push({ url, init });
    return manifestHandler(url, init);
  };
  const packFetch = packFetchRouter([
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)],
    ['/datasets/2/pack.ndjson.gz', gzipResponse(v2.pack.bytes)],
  ]);
  const { updater } = updaterFor(db, { manifestFetchImpl, packFetchImpl: packFetch });

  // 304 without a request etag is an invalid response, not "not modified".
  const noActive = await updater.refreshFromServer({ policy: policy() });
  assert.equal(noActive.status, 'download_failed');
  assert.equal(noActive.failure.code, 'dataset_invalid_response');
  assert.equal(noActive.failure.httpStatus, 304);
  assert.deepEqual(Object.keys(manifestCalls[0].init.headers), ['x-mx-request-id']);
  assert.match(manifestCalls[0].init.headers['x-mx-request-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(
    manifestCalls[0].url,
    'https://dataset.example.test/api/v1/browser/datasets/current/manifest',
  );

  assert.equal((await updater.updateFromManifestText(V1.manifestText, { policy: policy() })).status, 'activated');

  manifestHandler = (url, init) =>
    init.headers['if-none-match'] === `"${V1.digestHex}"`
      ? statusResponse(304)
      : manifestResponse(v2.manifestText);
  const notModified = await updater.refreshFromServer({ policy: policy() });
  assert.deepEqual(notModified, { status: 'up_to_date', datasetVersion: '1', manifestDigestHex: V1.digestHex });
  assert.equal(manifestCalls.at(-1).init.headers['if-none-match'], `"${V1.digestHex}"`);
  assert.match(manifestCalls.at(-1).init.headers['x-mx-request-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'current');

  manifestHandler = () => manifestResponse(v2.manifestText);
  const updated = await updater.refreshFromServer({ policy: policy() });
  assert.equal(updated.status, 'activated');
  assert.equal(updated.datasetVersion, '2');

  manifestHandler = () => statusResponse(304);
  const mismatchedEtag = await updater.refreshFromServer({ policy: policy(), etag: '"someone-elses-etag"' });
  assert.equal(mismatchedEtag.status, 'download_failed');
  assert.equal(mismatchedEtag.failure.code, 'dataset_invalid_response');
  assert.equal(mismatchedEtag.failure.httpStatus, 304);
});

test('activation outcomes map onto closed updater results', async () => {
  const cases = [
    [{ status: 'no_change', digestHex: 'd', revision: '1' }, { status: 'up_to_date', datasetVersion: '1', manifestDigestHex: V1.digestHex }],
    [{ status: 'blocked', reason: 'ack_pending' }, { status: 'activation_blocked', reason: 'ack_pending' }],
    [{ status: 'rejected', code: 'target_mismatch' }, { status: 'activation_rejected', code: 'target_mismatch' }],
    [{ status: 'apply_failed', code: 'dnr_apply_failed' }, { status: 'apply_failed', code: 'dnr_apply_failed' }],
    [{ status: 'compensated', reason: 'readback_mismatch', restoredPrevious: true }, { status: 'compensated', reason: 'readback_mismatch' }],
    [{ status: 'rollback_failed', reason: 'persist_failed' }, { status: 'rollback_failed', reason: 'persist_failed' }],
    [{ status: 'storage_failed', stage: 'metadata_commit' }, { status: 'storage_failed', stage: 'metadata_commit' }],
  ];
  const acknowledgement = { requestId: 'req-1', bodyDigestHex: 'a'.repeat(64) };
  for (const [canned, expected] of cases) {
    const db = await freshDb();
    const seen = [];
    const stub = {
      activate: async (request) => {
        seen.push(request);
        return canned;
      },
    };
    const packFetch = packFetchRouter([['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)]]);
    const { updater } = updaterFor(db, { packFetchImpl: packFetch, ruleManager: stub });
    const result = await updater.updateFromManifestText(V1.manifestText, {
      policy: policy(),
      acknowledgement,
    });
    assert.deepEqual(result, expected);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].datasetVersion, '1');
    assert.deepEqual(seen[0].acknowledgement, acknowledgement);
    assert.deepEqual(seen[0].statusUpdate, { datasetFreshness: 'current' });
    assert.equal(typeof seen[0].commitExtra, 'function');
    assert.equal(seen[0].report.digestHex.length, 64);
  }
});

test('storage failure stages are reported with closed codes', async () => {
  const stub = { activate: async () => ({ status: 'no_change', digestHex: 'd', revision: '1' }) };
  const updater = createDatasetUpdater({
    openDb: async () => {
      throw new Error('no db');
    },
    ruleManager: stub,
    family: 'chromium',
    manifestKey: pinnedKey,
    datasetBaseUrl: 'https://dataset.example.test',
  });
  assert.deepEqual(
    await updater.updateFromManifestText(V1.manifestText, { policy: policy() }),
    { status: 'storage_failed', stage: 'database_open' },
  );
  assert.deepEqual(
    await updater.updateFromManifestText('{"broken":', { policy: policy() }),
    { status: 'rejected', code: 'manifest_json_invalid' },
  );
  assert.deepEqual(
    await updater.updateFromManifestValue(V1.manifest, { policy: policy() }),
    { status: 'storage_failed', stage: 'database_open' },
  );
  assert.deepEqual(
    await updater.refreshFromServer({ policy: policy() }),
    { status: 'storage_failed', stage: 'database_open' },
  );
  assert.equal(typeof DATASET_STAGING_STATE_ID, 'string');
});
