// Step 13 unit coverage (plan §4.13, §8.12, §9, §12.6): block-page message contract,
// sender/frame validation, dedupe and hourly cap, bounded outbox, immutable frozen
// batches, retry/idempotency, consent gating and the events response schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { IDBFactory } from 'fake-indexeddb';

globalThis.__MX_PUBLIC_CONFIG__ = {
  browserFamily: 'chromium',
  apiBaseUrl: 'https://myexodus-53804.web.app',
  datasetBaseUrl: 'https://dataset.example.test',
  canaryBaseUrl: 'https://myexodus-53804.web.app',
  datasetManifestKey: { keyId: 'test-dataset-key-1', spkiBase64: 'AA' },
  controlKey: { keyId: 'control-key-1', spkiBase64: 'AA' },
};

const { openDatabase } = await import('../../src/core/persistence/database.ts');
const {
  META_KEYS,
  readMeta,
  writeMeta,
  readStoreRecord,
  writeStoreRecord,
  deleteStoreRecord,
} = await import('../../src/core/persistence/repositories.ts');
const {
  BLOCK_PAGE_CONTEXT_MESSAGE,
  BLOCK_PAGE_VIEW_MESSAGE,
  TELEMETRY_CATEGORIES,
  blockPageDedupeKey,
  isBlockPageMessageEnvelope,
  isBlockPageSender,
  isCategoryActiveInPolicy,
  isTelemetryCategory,
  isTelemetryHost,
  parseBlockPageMessage,
} = await import('../../src/core/telemetry/blockPageMessage.ts');
const {
  OUTBOX_STORE,
  OUTBOX_MAX_RETENTION_MS,
  TELEMETRY_DIAGNOSTIC_MAX,
  TELEMETRY_PENDING_ID,
  bumpTelemetryDiagnostic,
  clearTelemetryInTransaction,
  deletePendingBatch,
  dropRejectedBatch,
  freezeNextBatch,
  markTelemetryDegraded,
  parseOutboxRecord,
  parseTelemetryDegradedMarker,
  parseTelemetryDiagnostics,
  readTelemetryOutbox,
  readTelemetryOutboxState,
  recordBlockPageView,
  telemetryAggregateId,
} = await import('../../src/core/telemetry/outbox.ts');
const { createTelemetryBatcher } = await import('../../src/core/telemetry/batcher.ts');
const { handleBlockPageMessage } = await import('../../src/core/telemetry/blockPageHandler.ts');
const { deriveTelemetryDimension, readTelemetryConsent } = await import('../../src/core/telemetry/consent.ts');
const { parseEventsResponse, ResponseSchemaError } = await import('../../src/core/api/schemas.ts');
const { estimateServerTimeMs } = await import('../../src/core/sync/state.ts');
const { writeVerifiedPolicyRecord, POLICY_CURRENT_ID } = await import('../../src/core/policy/store.ts');
const { createDeviceKeyRecord, saveDeviceKeyRecord } = await import('../../src/core/crypto/deviceKeys.ts');
const { bytesToBase64Url, utf8Encode } = await import('../../src/core/crypto/encoding.ts');
const { canonicalize } = await import('../../src/core/crypto/jcs.ts');
const { sha256HexOf } = await import('../../src/core/crypto/requestSigner.ts');
const { base64UrlToBytes } = await import('../../src/core/crypto/encoding.ts');

const require = createRequire(import.meta.url);
const nodeCrypto = require('node:crypto');
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const { parseStrictJson } = require('../../../functions/browser-extension/json.js');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const API_BASE = 'https://myexodus-53804.web.app';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NOW = Date.UTC(2026, 11, 28, 9, 0, 0);
const HOUR = 3_600_000;

async function freshDb() {
  globalThis.indexedDB = new IDBFactory();
  return openDatabase();
}

const controlKey = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const point = Buffer.from(publicKey.export({ type: 'spki', format: 'der' })).subarray(-65);
  return { keyId: 'control-key-1', privateKey, point };
})();

function aggregateRecord({ policyRevision = '1', categoryId = 'adult', count = 1, first = 1000, last = 1000 } = {}) {
  return {
    id: telemetryAggregateId(policyRevision, categoryId),
    kind: 'aggregate',
    policyRevision,
    categoryId,
    count,
    firstRecordedLocalMs: first,
    lastRecordedLocalMs: last,
  };
}

async function pendingRecord({ policyRevision = '1', counts = [{ categoryId: 'adult', countDelta: 1 }], createdAtLocalMs = 1000, corruptBody = false } = {}) {
  const batchId = nodeCrypto.randomUUID();
  const requestId = nodeCrypto.randomUUID();
  const body = canonicalize({ batchId, policyRevision, counts });
  const bodyDigest = await sha256HexOf(utf8Encode(body));
  return {
    id: TELEMETRY_PENDING_ID,
    kind: 'pending',
    batchId,
    requestId,
    policyRevision,
    body: corruptBody ? body.replace('countDelta', 'countDelta ') : body,
    bodyDigest,
    createdAtLocalMs,
  };
}

// ---- block page message contract ----

test('parseBlockPageMessage validates category enum, event id and envelope shape', () => {
  assert.deepEqual(parseBlockPageMessage({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' }), {
    type: BLOCK_PAGE_CONTEXT_MESSAGE,
    category: 'adult',
  });
  const clientEventId = nodeCrypto.randomUUID();
  assert.deepEqual(parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId }), {
    type: BLOCK_PAGE_VIEW_MESSAGE,
    category: 'personal_rule',
    clientEventId,
  });
  assert.equal(parseBlockPageMessage({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'news' }), null);
  assert.equal(parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: 'abc' }), null);
  assert.equal(parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult' }), null);
  assert.equal(parseBlockPageMessage(null), null);
  assert.equal(parseBlockPageMessage([]), null);
  assert.deepEqual([...TELEMETRY_CATEGORIES], ['adult', 'gambling', 'social', 'personal_rule']);
  assert.equal(isTelemetryCategory('adult'), true);
  assert.equal(isTelemetryCategory('news'), false);

  assert.equal(isBlockPageMessageEnvelope({ type: BLOCK_PAGE_VIEW_MESSAGE }), true);
  assert.equal(isBlockPageMessageEnvelope({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'bogus' }), true);
  assert.equal(isBlockPageMessageEnvelope({ type: 'MX_GET_STATUS' }), false);
  assert.equal(isBlockPageMessageEnvelope(null), false);
  assert.equal(isBlockPageMessageEnvelope([]), false);
});

test('parseBlockPageMessage carries a personal-rule host and rejects hosts elsewhere or malformed', () => {
  assert.equal(isTelemetryHost('instagram.com'), true);
  assert.equal(isTelemetryHost('sub.domain.example.com'), true);
  assert.equal(isTelemetryHost('a-b.example'), true);
  assert.equal(isTelemetryHost('localhost'), false);
  assert.equal(isTelemetryHost('1.2.3.4'), false);
  assert.equal(isTelemetryHost('Instagram.com'), false);
  assert.equal(isTelemetryHost('-bad.example'), false);
  assert.equal(isTelemetryHost('bad-.example'), false);
  assert.equal(isTelemetryHost('bad_label.example'), false);
  assert.equal(isTelemetryHost('a..example'), false);
  assert.equal(isTelemetryHost('a.example.'), false);
  assert.equal(isTelemetryHost(`${'a'.repeat(64)}.example`), false);
  assert.equal(
    isTelemetryHost(`${'a'.repeat(63)}.${'a'.repeat(63)}.${'a'.repeat(63)}.${'a'.repeat(63)}.example`),
    false,
  );
  assert.equal(isTelemetryHost(''), false);
  assert.equal(isTelemetryHost(null), false);

  const clientEventId = nodeCrypto.randomUUID();
  assert.deepEqual(
    parseBlockPageMessage({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'personal_rule', host: 'instagram.com' }),
    { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'personal_rule', host: 'instagram.com' },
  );
  assert.deepEqual(
    parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId, host: 'instagram.com' }),
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId, host: 'instagram.com' },
  );
  assert.equal(
    parseBlockPageMessage({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult', host: 'instagram.com' }),
    null,
  );
  assert.equal(
    parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId, host: 'Instagram.com' }),
    null,
  );
  assert.equal(
    parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId, host: 'localhost' }),
    null,
  );
  assert.equal(
    parseBlockPageMessage({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId, host: '' }),
    null,
  );
});

test('isBlockPageSender requires current extension id, top frame and exact blocked.html URL', () => {
  const base = {
    id: 'ext-1',
    frameId: 0,
    url: 'chrome-extension://ext-1/blocked.html?category=adult',
    tab: { id: 7 },
  };
  assert.equal(isBlockPageSender(base, 'ext-1', 'chrome-extension://ext-1/blocked.html'), true);
  assert.equal(isBlockPageSender({ ...base, url: 'chrome-extension://ext-1/blocked.html' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), true);
  assert.equal(isBlockPageSender({ ...base, url: 'chrome-extension://ext-1/blocked.html#frag' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), true);
  assert.equal(isBlockPageSender({ ...base, frameId: 1 }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender({ ...base, frameId: undefined }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender({ ...base, id: 'other-ext' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender({ ...base, url: 'chrome-extension://other-ext/blocked.html' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender({ ...base, url: 'chrome-extension://ext-1/blocked.html.evil' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender({ ...base, url: 'https://evil.test/blocked.html' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender({ ...base, url: 'chrome-extension://ext-1/options.html' }, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
  assert.equal(isBlockPageSender(undefined, 'ext-1', 'chrome-extension://ext-1/blocked.html'), false);
});

test('blockPageDedupeKey prefers tab id and falls back to the document id', () => {
  assert.equal(blockPageDedupeKey({ id: 'ext-1', tab: { id: 7 } }, 'adult', '5'), 'tab:7:adult:5');
  assert.equal(blockPageDedupeKey({ id: 'ext-1', documentId: 'doc-1' }, 'adult', '5'), 'doc:doc-1:adult:5');
  assert.equal(blockPageDedupeKey({ id: 'ext-1', tab: { id: 7 }, documentId: 'doc-1' }, 'adult', '5'), 'tab:7:adult:5');
  assert.equal(blockPageDedupeKey({ id: 'ext-1', tab: { id: -1 }, documentId: 'doc-1' }, 'adult', '5'), 'doc:doc-1:adult:5');
  assert.equal(blockPageDedupeKey({ id: 'ext-1', tab: { id: 1.5 }, documentId: 'doc-1' }, 'adult', '5'), 'doc:doc-1:adult:5');
  assert.equal(blockPageDedupeKey({ id: 'ext-1' }, 'adult', '5'), null);
  assert.equal(blockPageDedupeKey({ id: 'ext-1', documentId: '' }, 'adult', '5'), null);
  // A personal-rule host scopes the dedupe key so two sites in one tab both count.
  assert.equal(
    blockPageDedupeKey({ id: 'ext-1', tab: { id: 7 } }, 'personal_rule', '5', 'instagram.com'),
    'tab:7:personal_rule:5:instagram.com',
  );
  assert.equal(
    blockPageDedupeKey({ id: 'ext-1', documentId: 'doc-1' }, 'personal_rule', '5', 'instagram.com'),
    'doc:doc-1:personal_rule:5:instagram.com',
  );
});

test('isCategoryActiveInPolicy honors toggles and trusted-time personal-rule expiry', () => {
  const policy = {
    schemaVersion: 1,
    accountUid: 'uid-1',
    deviceId: DEVICE_ID,
    policyEpoch: EPOCH,
    revision: '5',
    issuedAtUtc: '2026-12-28T09:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: true },
    personalRestrictions: [
      { ruleId: 'r-expired', domain: 'expired.example', expiresAtUtc: '2026-12-28T09:30:00Z' },
      { ruleId: 'r-forever', domain: 'forever.example', expiresAtUtc: null },
    ],
    allowList: [],
  };
  assert.equal(isCategoryActiveInPolicy(policy, 'adult', null), true);
  assert.equal(isCategoryActiveInPolicy(policy, 'gambling', null), false);
  // personal_rule is active while any restriction is unexpired under the trusted anchor
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', Date.parse('2026-12-28T09:45:00Z')), true);
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', null), true);
  const expiringOnly = {
    ...policy,
    personalRestrictions: [{ ruleId: 'r-1', domain: 'x.example', expiresAtUtc: '2026-12-28T09:30:00Z' }],
  };
  assert.equal(isCategoryActiveInPolicy(expiringOnly, 'personal_rule', Date.parse('2026-12-28T09:30:00Z')), false);
  assert.equal(isCategoryActiveInPolicy(expiringOnly, 'personal_rule', Date.parse('2026-12-28T09:29:59Z')), true);
  assert.equal(isCategoryActiveInPolicy(expiringOnly, 'personal_rule', null), true);
  assert.equal(isCategoryActiveInPolicy({ ...policy, personalRestrictions: [] }, 'personal_rule', null), false);
  // Host-scoped checks match the restriction for that domain, including its own expiry.
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', null, 'forever.example'), true);
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', null, 'unknown.example'), false);
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', Date.parse('2026-12-28T09:45:00Z'), 'expired.example'), false);
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', Date.parse('2026-12-28T09:45:00Z'), 'forever.example'), true);
  assert.equal(isCategoryActiveInPolicy(policy, 'personal_rule', Date.parse('2026-12-28T09:29:59Z'), 'expired.example'), true);
  assert.equal(isCategoryActiveInPolicy(policy, 'adult', null, 'instagram.com'), true);
});

// ---- outbox ----

test('recordBlockPageView aggregates by revision+category and dedupes within 60 seconds', async () => {
  const db = await freshDb();
  const input = (overrides = {}) => ({
    policyRevision: '5',
    categoryId: 'adult',
    dedupeKey: 'tab:7:adult:5',
    nowLocalMs: 5_000,
    trustedServerNowMs: null,
    ...overrides,
  });
  assert.equal(await recordBlockPageView(db, input()), 'counted');
  assert.equal(await recordBlockPageView(db, input({ nowLocalMs: 30_000 })), 'duplicate');
  assert.equal(await recordBlockPageView(db, input({ dedupeKey: 'tab:8:adult:5', nowLocalMs: 30_000 })), 'counted');
  // At the 60-second boundary the same tab counts again.
  assert.equal(await recordBlockPageView(db, input({ nowLocalMs: 65_001 })), 'counted');
  const snapshot = await readTelemetryOutbox(db);
  assert.equal(snapshot.aggregates.length, 1);
  assert.deepEqual(snapshot.aggregates[0], {
    id: 'agg:5:adult',
    kind: 'aggregate',
    policyRevision: '5',
    categoryId: 'adult',
    count: 3,
    firstRecordedLocalMs: 5_000,
    lastRecordedLocalMs: 65_001,
  });
  assert.equal(snapshot.pending, null);
});

test('recordBlockPageView with a personal-rule host also increments the per-site aggregate', async () => {
  const db = await freshDb();
  const input = (overrides = {}) => ({
    policyRevision: '5',
    categoryId: 'personal_rule',
    dedupeKey: 'tab:7:personal_rule:5:instagram.com',
    nowLocalMs: 5_000,
    trustedServerNowMs: null,
    host: 'instagram.com',
    ...overrides,
  });
  assert.equal(await recordBlockPageView(db, input()), 'counted');
  assert.equal(await recordBlockPageView(db, input({ nowLocalMs: 30_000 })), 'duplicate');
  assert.equal(
    await recordBlockPageView(db, input({ dedupeKey: 'tab:8:personal_rule:5:tiktok.com', host: 'tiktok.com', nowLocalMs: 30_000 })),
    'counted',
  );
  // A host only rides personal_rule rows; other categories ignore it.
  assert.equal(
    await recordBlockPageView(db, {
      policyRevision: '5',
      categoryId: 'adult',
      dedupeKey: 'tab:9:adult:5',
      nowLocalMs: 31_000,
      trustedServerNowMs: null,
      host: 'instagram.com',
    }),
    'counted',
  );
  const snapshot = await readTelemetryOutbox(db);
  const byId = Object.fromEntries(snapshot.aggregates.map((a) => [a.id, a]));
  assert.deepEqual(Object.keys(byId).sort(), [
    'agg:5:adult',
    'agg:5:personal_rule',
    'agg:5:site:instagram.com',
    'agg:5:site:tiktok.com',
  ]);
  assert.deepEqual(byId['agg:5:personal_rule'], {
    id: 'agg:5:personal_rule',
    kind: 'aggregate',
    policyRevision: '5',
    categoryId: 'personal_rule',
    count: 2,
    firstRecordedLocalMs: 5_000,
    lastRecordedLocalMs: 30_000,
  });
  assert.deepEqual(byId['agg:5:site:instagram.com'], {
    id: 'agg:5:site:instagram.com',
    kind: 'aggregate',
    policyRevision: '5',
    categoryId: 'personal_rule',
    host: 'instagram.com',
    count: 1,
    firstRecordedLocalMs: 5_000,
    lastRecordedLocalMs: 5_000,
  });
  assert.equal(byId['agg:5:site:tiktok.com'].count, 1);
  assert.equal(byId['agg:5:adult'].count, 1);
});

test('recordBlockPageView enforces the 20/hour client cap using the trusted anchor', async () => {
  const db = await freshDb();
  for (let i = 0; i < 20; i += 1) {
    const result = await recordBlockPageView(db, {
      policyRevision: '1',
      categoryId: 'adult',
      dedupeKey: `tab:${100 + i}:adult:1`,
      nowLocalMs: 10_000 + i,
      trustedServerNowMs: NOW,
    });
    assert.equal(result, 'counted', `record ${i}`);
  }
  assert.equal(
    await recordBlockPageView(db, {
      policyRevision: '1',
      categoryId: 'adult',
      dedupeKey: 'tab:999:adult:1',
      nowLocalMs: 20_000,
      trustedServerNowMs: NOW + 60_000,
    }),
    'rate_limited',
  );
  assert.equal((await readTelemetryOutbox(db)).aggregates[0].count, 20);
  // Next hour bucket counts again.
  assert.equal(
    await recordBlockPageView(db, {
      policyRevision: '1',
      categoryId: 'adult',
      dedupeKey: 'tab:999:adult:1',
      nowLocalMs: 20_001,
      trustedServerNowMs: NOW + HOUR,
    }),
    'counted',
  );
  assert.equal((await readTelemetryOutbox(db)).aggregates[0].count, 21);
});

test('recordBlockPageView drops the oldest aggregate past 500 entries only after marking degraded', async () => {
  const db = await freshDb();
  for (let i = 1; i <= 500; i += 1) {
    await writeStoreRecord(
      db,
      OUTBOX_STORE,
      aggregateRecord({ policyRevision: String(i), categoryId: 'adult', count: 1, first: 1000 + i, last: 1000 + i }),
    );
  }
  const result = await recordBlockPageView(db, {
    policyRevision: '501',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:501',
    nowLocalMs: 100_000,
    trustedServerNowMs: null,
  });
  assert.equal(result, 'counted');
  const snapshot = await readTelemetryOutbox(db);
  assert.equal(snapshot.aggregates.length, 500);
  assert.equal(snapshot.aggregates.find((a) => a.id === 'agg:1:adult'), undefined);
  assert.ok(snapshot.aggregates.find((a) => a.id === 'agg:501:adult'));
  const marker = parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded));
  assert.deepEqual(marker, { degraded: true, reason: 'outbox_overflow', atLocalMs: 100_000 });
  assert.deepEqual(await readTelemetryOutboxState(db), { aggregateCount: 500, pending: false, degraded: true });
});

test('recordBlockPageView enforces the 1 MiB serialized-data bound', async () => {
  const db = await freshDb();
  const bigBody = 'x'.repeat(1_048_600);
  await writeStoreRecord(db, OUTBOX_STORE, {
    id: TELEMETRY_PENDING_ID,
    kind: 'pending',
    batchId: nodeCrypto.randomUUID(),
    requestId: nodeCrypto.randomUUID(),
    policyRevision: '1',
    body: bigBody,
    bodyDigest: 'ab'.repeat(32),
    createdAtLocalMs: 1,
  });
  const result = await recordBlockPageView(db, {
    policyRevision: '2',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:2',
    nowLocalMs: 5000,
    trustedServerNowMs: null,
  });
  assert.equal(result, 'counted');
  const snapshot = await readTelemetryOutbox(db);
  assert.equal(snapshot.aggregates.length, 0);
  assert.ok(snapshot.pending);
  const marker = parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded));
  assert.equal(marker?.reason, 'outbox_overflow');
});

test('recordBlockPageView expires aggregates and pending past 30 days and marks degraded', async () => {
  const db = await freshDb();
  const nowLocal = 2_000_000_000_000;
  await writeStoreRecord(
    db,
    OUTBOX_STORE,
    aggregateRecord({
      policyRevision: '1',
      categoryId: 'gambling',
      count: 4,
      first: nowLocal - OUTBOX_MAX_RETENTION_MS - 10,
      last: nowLocal - OUTBOX_MAX_RETENTION_MS - 10,
    }),
  );
  const stalePending = await pendingRecord({ policyRevision: '1', createdAtLocalMs: nowLocal - OUTBOX_MAX_RETENTION_MS - 10 });
  await writeStoreRecord(db, OUTBOX_STORE, stalePending);
  const result = await recordBlockPageView(db, {
    policyRevision: '2',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:2',
    nowLocalMs: nowLocal,
    trustedServerNowMs: null,
  });
  assert.equal(result, 'counted');
  const snapshot = await readTelemetryOutbox(db);
  assert.equal(snapshot.pending, null);
  assert.deepEqual(snapshot.aggregates.map((a) => a.id), ['agg:2:adult']);
  const marker = parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded));
  assert.deepEqual(marker, { degraded: true, reason: 'retention_expired', atLocalMs: nowLocal });
});

test('freezeNextBatch freezes immutable canonical bytes, caps deltas at 500 and never mixes revisions', async () => {
  const db = await freshDb();
  await writeStoreRecord(db, OUTBOX_STORE, aggregateRecord({ policyRevision: '7', categoryId: 'adult', count: 700, first: 2000, last: 2000 }));
  await writeStoreRecord(db, OUTBOX_STORE, aggregateRecord({ policyRevision: '7', categoryId: 'gambling', count: 2, first: 2000, last: 2000 }));
  await writeStoreRecord(db, OUTBOX_STORE, aggregateRecord({ policyRevision: '8', categoryId: 'social', count: 3, first: 1000, last: 1000 }));

  const first = await freezeNextBatch(db, 5000);
  assert.ok(first);
  assert.equal(first.policyRevision, '8');
  assert.match(first.batchId, UUID_RE);
  assert.match(first.requestId, UUID_RE);
  const firstBody = JSON.parse(first.body);
  assert.deepEqual(Object.keys(firstBody).sort(), ['batchId', 'counts', 'policyRevision']);
  assert.deepEqual(firstBody, {
    batchId: first.batchId,
    policyRevision: '8',
    counts: [{ categoryId: 'social', countDelta: 3 }],
  });
  assert.equal(canonicalize(firstBody), first.body);
  assert.equal(await sha256HexOf(utf8Encode(first.body)), first.bodyDigest);
  const afterFirst = await readTelemetryOutbox(db);
  assert.deepEqual(afterFirst.aggregates.map((a) => a.id), ['agg:7:adult', 'agg:7:gambling']);

  // While a batch is pending it is never modified or extended by new events.
  await recordBlockPageView(db, {
    policyRevision: '7',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:7',
    nowLocalMs: 6000,
    trustedServerNowMs: null,
  });
  const stillPending = await freezeNextBatch(db, 6001);
  assert.deepEqual(stillPending, first);

  assert.equal(await deletePendingBatch(db, first.batchId), undefined);
  const second = await freezeNextBatch(db, 7000);
  assert.ok(second);
  assert.equal(second.policyRevision, '7');
  assert.notEqual(second.batchId, first.batchId);
  assert.notEqual(second.requestId, first.requestId);
  const secondCounts = JSON.parse(second.body).counts;
  assert.deepEqual(secondCounts, [
    { categoryId: 'adult', countDelta: 500 },
    { categoryId: 'gambling', countDelta: 2 },
  ]);
  const afterSecond = await readTelemetryOutbox(db);
  assert.deepEqual(afterSecond.aggregates, [
    {
      id: 'agg:7:adult',
      kind: 'aggregate',
      policyRevision: '7',
      categoryId: 'adult',
      count: 201,
      firstRecordedLocalMs: 2000,
      lastRecordedLocalMs: 6000,
    },
  ]);

  await deletePendingBatch(db, second.batchId);
  const third = await freezeNextBatch(db, 8000);
  assert.ok(third);
  assert.deepEqual(JSON.parse(third.body).counts, [{ categoryId: 'adult', countDelta: 201 }]);
  assert.equal((await readTelemetryOutbox(db)).aggregates.length, 0);
  assert.deepEqual(await freezeNextBatch(db, 9000), third);
  await deletePendingBatch(db, third.batchId);
  assert.equal(await freezeNextBatch(db, 9001), null);
});

test('freezeNextBatch carries personal-rule site aggregates as a sites row beside the hostless count', async () => {
  const db = await freshDb();
  const siteAggregate = (host, count) => ({
    id: telemetryAggregateId('5', 'personal_rule', host),
    kind: 'aggregate',
    policyRevision: '5',
    categoryId: 'personal_rule',
    host,
    count,
    firstRecordedLocalMs: 2000,
    lastRecordedLocalMs: 2000,
  });
  await writeStoreRecord(db, OUTBOX_STORE, aggregateRecord({ policyRevision: '5', categoryId: 'personal_rule', count: 3, first: 2000, last: 2000 }));
  await writeStoreRecord(db, OUTBOX_STORE, siteAggregate('b.example.com', 1));
  await writeStoreRecord(db, OUTBOX_STORE, siteAggregate('a.example.com', 2));
  const batch = await freezeNextBatch(db, 5000);
  assert.ok(batch);
  const body = JSON.parse(batch.body);
  assert.deepEqual(Object.keys(body).sort(), ['batchId', 'counts', 'policyRevision', 'sites']);
  assert.deepEqual(body, {
    batchId: batch.batchId,
    policyRevision: '5',
    counts: [{ categoryId: 'personal_rule', countDelta: 3 }],
    sites: [
      { host: 'a.example.com', countDelta: 2 },
      { host: 'b.example.com', countDelta: 1 },
    ],
  });
  assert.equal(canonicalize(body), batch.body);
  assert.equal(await sha256HexOf(utf8Encode(batch.body)), batch.bodyDigest);
  assert.deepEqual((await readTelemetryOutbox(db)).aggregates, []);
});

test('freezeNextBatch synthesizes a personal_rule count row when only site aggregates survive', async () => {
  const db = await freshDb();
  await writeStoreRecord(db, OUTBOX_STORE, {
    id: telemetryAggregateId('5', 'personal_rule', 'a.example.com'),
    kind: 'aggregate',
    policyRevision: '5',
    categoryId: 'personal_rule',
    host: 'a.example.com',
    count: 700,
    firstRecordedLocalMs: 2000,
    lastRecordedLocalMs: 2000,
  });
  const batch = await freezeNextBatch(db, 5000);
  assert.ok(batch);
  const body = JSON.parse(batch.body);
  assert.deepEqual(body.counts, [{ categoryId: 'personal_rule', countDelta: 500 }]);
  assert.deepEqual(body.sites, [{ host: 'a.example.com', countDelta: 500 }]);
  const remaining = await readTelemetryOutbox(db);
  assert.equal(remaining.aggregates.length, 1);
  assert.equal(remaining.aggregates[0].count, 200);

  await deletePendingBatch(db, batch.batchId);
  const next = await freezeNextBatch(db, 6000);
  assert.ok(next);
  assert.deepEqual(JSON.parse(next.body).counts, [{ categoryId: 'personal_rule', countDelta: 200 }]);
  assert.deepEqual(JSON.parse(next.body).sites, [{ host: 'a.example.com', countDelta: 200 }]);
  assert.deepEqual((await readTelemetryOutbox(db)).aggregates, []);
});

test('dropRejectedBatch drops the pending batch and same-revision aggregates after marking degraded', async () => {
  const db = await freshDb();
  await writeStoreRecord(db, OUTBOX_STORE, aggregateRecord({ policyRevision: '7', categoryId: 'adult', count: 5, first: 2000, last: 2000 }));
  await writeStoreRecord(db, OUTBOX_STORE, aggregateRecord({ policyRevision: '8', categoryId: 'adult', count: 6, first: 1000, last: 1000 }));
  const pending = await freezeNextBatch(db, 5000);
  assert.equal(pending.policyRevision, '8');
  await dropRejectedBatch(db, pending, 7000);
  const snapshot = await readTelemetryOutbox(db);
  assert.equal(snapshot.pending, null);
  assert.deepEqual(snapshot.aggregates.map((a) => a.id), ['agg:7:adult']);
  assert.deepEqual(parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded)), {
    degraded: true,
    reason: 'batch_rejected',
    atLocalMs: 7000,
  });
});

test('parseOutboxRecord rejects malformed aggregates and pending records', () => {
  assert.deepEqual(parseOutboxRecord(aggregateRecord()), aggregateRecord());
  assert.equal(parseOutboxRecord({ ...aggregateRecord(), id: 'agg:9:adult' }), null);
  assert.equal(parseOutboxRecord({ ...aggregateRecord(), categoryId: 'news' }), null);
  assert.equal(parseOutboxRecord({ ...aggregateRecord(), policyRevision: 'abc' }), null);
  assert.deepEqual(parseOutboxRecord({ ...aggregateRecord(), count: 1 }), aggregateRecord());
  assert.equal(
    parseOutboxRecord({
      id: TELEMETRY_PENDING_ID,
      kind: 'pending',
      batchId: 'nope',
      requestId: nodeCrypto.randomUUID(),
      policyRevision: '1',
      body: '{}',
      bodyDigest: 'ab'.repeat(32),
      createdAtLocalMs: 1,
    }),
    null,
  );
  assert.equal(
    parseOutboxRecord({
      id: TELEMETRY_PENDING_ID,
      kind: 'pending',
      batchId: nodeCrypto.randomUUID(),
      requestId: nodeCrypto.randomUUID(),
      policyRevision: '1',
      body: '',
      bodyDigest: 'ab'.repeat(32),
      createdAtLocalMs: 1,
    }),
    null,
  );
});

test('parseOutboxRecord validates personal-rule site aggregates', () => {
  assert.equal(telemetryAggregateId('5', 'personal_rule', 'instagram.com'), 'agg:5:site:instagram.com');
  const siteRecord = (overrides = {}) => ({
    id: 'agg:5:site:instagram.com',
    kind: 'aggregate',
    policyRevision: '5',
    categoryId: 'personal_rule',
    host: 'instagram.com',
    count: 1,
    firstRecordedLocalMs: 1000,
    lastRecordedLocalMs: 1000,
    ...overrides,
  });
  assert.deepEqual(parseOutboxRecord(siteRecord()), siteRecord());
  assert.equal(parseOutboxRecord(siteRecord({ categoryId: 'adult' })), null);
  assert.equal(parseOutboxRecord(siteRecord({ host: 'Instagram.com', id: 'agg:5:site:Instagram.com' })), null);
  assert.equal(parseOutboxRecord(siteRecord({ id: 'agg:5:site:other.com' })), null);
  assert.equal(parseOutboxRecord(siteRecord({ id: 'agg:5:personal_rule' })), null);
  assert.equal(parseOutboxRecord(siteRecord({ count: 0 })), null);
});

test('bumpTelemetryDiagnostic stays bounded and telemetry clearing wipes the outbox', async () => {
  const db = await freshDb();
  await writeMeta(db, META_KEYS.telemetryDiagnostics, { invalidMessage: TELEMETRY_DIAGNOSTIC_MAX, unsupportedAttribution: 0 });
  await bumpTelemetryDiagnostic(db, 'invalidMessage');
  await bumpTelemetryDiagnostic(db, 'unsupportedAttribution');
  assert.deepEqual(parseTelemetryDiagnostics(await readMeta(db, META_KEYS.telemetryDiagnostics)), {
    invalidMessage: TELEMETRY_DIAGNOSTIC_MAX,
    unsupportedAttribution: 1,
  });

  await recordBlockPageView(db, {
    policyRevision: '1',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:1',
    nowLocalMs: 1000,
    trustedServerNowMs: null,
  });
  await markTelemetryDegraded(db, 'outbox_corrupt', 1000);
  const tx = db.transaction([OUTBOX_STORE, 'meta'], 'readwrite');
  clearTelemetryInTransaction(tx);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  assert.deepEqual((await readTelemetryOutbox(db)).aggregates, []);
  assert.equal(await readMeta(db, META_KEYS.telemetryDegraded), undefined);
  assert.equal(await readMeta(db, META_KEYS.telemetryDiagnostics), undefined);
});

// ---- consent and dimension ----

test('readTelemetryConsent gates Firefox on the websiteActivity data-collection permission', async () => {
  const permissionsWith = (getAll) => ({ contains: async () => true, request: async () => true, getAll });
  assert.equal(
    await readTelemetryConsent(permissionsWith(async () => ({ origins: ['<all_urls>'] })), 'chromium'),
    true,
  );
  assert.equal(
    await readTelemetryConsent(permissionsWith(async () => { throw new Error('boom'); }), 'chromium'),
    true,
  );
  assert.equal(
    await readTelemetryConsent(permissionsWith(async () => ({ data_collection: ['websiteActivity'] })), 'firefox'),
    true,
  );
  assert.equal(
    await readTelemetryConsent(permissionsWith(async () => ({ data_collection: ['technicalAndInteraction'] })), 'firefox'),
    false,
  );
  assert.equal(await readTelemetryConsent(permissionsWith(async () => ({})), 'firefox'), false);
  assert.equal(
    await readTelemetryConsent(permissionsWith(async () => { throw new Error('boom'); }), 'firefox'),
    false,
  );
});

test('deriveTelemetryDimension maps consent, authorization, degraded and queued states', () => {
  const base = { consentGranted: true, deviceAuthorization: 'paired', degraded: false, pendingOrQueued: false };
  assert.equal(deriveTelemetryDimension(base), 'enabled_healthy');
  assert.equal(deriveTelemetryDimension({ ...base, consentGranted: false }), 'consent_disabled');
  assert.equal(deriveTelemetryDimension({ ...base, deviceAuthorization: 'unpaired' }), 'consent_disabled');
  assert.equal(deriveTelemetryDimension({ ...base, deviceAuthorization: 'revoked' }), 'consent_disabled');
  assert.equal(deriveTelemetryDimension({ ...base, deviceAuthorization: 'recovery_required' }), 'consent_disabled');
  assert.equal(deriveTelemetryDimension({ ...base, degraded: true }), 'degraded');
  assert.equal(deriveTelemetryDimension({ ...base, deviceAuthorization: 'disconnected' }), 'delayed');
  assert.equal(deriveTelemetryDimension({ ...base, pendingOrQueued: true }), 'delayed');
});

test('estimateServerTimeMs advances the last verified anchor by local elapsed time only', () => {
  const state = (lastServerTimeMs, lastSyncLocalMs) => ({
    lastServerTimeMs,
    lastSyncLocalMs,
    lastManifestCheckLocalMs: null,
    retry: null,
    driftDetected: false,
  });
  assert.equal(estimateServerTimeMs(state(null, null), 5000), null);
  assert.equal(estimateServerTimeMs(state(1_000_000, null), 5000), null);
  assert.equal(estimateServerTimeMs(state(1_000_000, 4000), 5000), 1_001_000);
  assert.equal(estimateServerTimeMs(state(1_000_000, 4000), 3000), 1_000_000);
});

// ---- events response schema ----

test('parseEventsResponse enforces exact keys and echoed counts', () => {
  const batchId = nodeCrypto.randomUUID();
  const expected = { batchId, counts: [{ categoryId: 'adult', countDelta: 2 }] };
  const valid = {
    batchId,
    accepted: true,
    duplicate: false,
    receivedDay: '2026-12-28',
    acceptedCounts: [{ categoryId: 'adult', countDelta: 2 }],
  };
  assert.deepEqual(parseEventsResponse(valid, expected), valid);
  assert.deepEqual(parseEventsResponse({ ...valid, duplicate: true }, expected), { ...valid, duplicate: true });
  assert.throws(() => parseEventsResponse({ ...valid, extra: 1 }, expected), ResponseSchemaError);
  assert.throws(() => parseEventsResponse({ ...valid, batchId: nodeCrypto.randomUUID() }, expected), ResponseSchemaError);
  assert.throws(() => parseEventsResponse({ ...valid, accepted: false }, expected), ResponseSchemaError);
  assert.throws(() => parseEventsResponse({ ...valid, receivedDay: '28-12-2026' }, expected), ResponseSchemaError);
  assert.throws(
    () => parseEventsResponse({ ...valid, acceptedCounts: [{ categoryId: 'adult', countDelta: 3 }] }, expected),
    ResponseSchemaError,
  );
  assert.throws(
    () => parseEventsResponse({ ...valid, acceptedCounts: [{ categoryId: 'gambling', countDelta: 2 }] }, expected),
    ResponseSchemaError,
  );
  assert.throws(() => parseEventsResponse({ ...valid, acceptedCounts: [] }, expected), ResponseSchemaError);
});

// ---- block page handler ----

function makeApi(dataCollection) {
  return {
    runtime: {
      id: 'ext-1',
      getURL: (path) => `chrome-extension://ext-1/${path}`,
      getManifest: () => ({ version: '0.1.0', host_permissions: ['<all_urls>'] }),
      onMessage: { addListener() {} },
      openOptionsPage: () => undefined,
      sendMessage: async () => undefined,
    },
    permissions: {
      contains: async () => true,
      request: async () => true,
      getAll: async () =>
        dataCollection === undefined
          ? { origins: ['<all_urls>'] }
          : { origins: ['<all_urls>'], data_collection: dataCollection },
    },
  };
}

async function seedPolicy(db, { revision = '5', adult = true, gambling = false, social = false, personalRestrictions = [] } = {}) {
  const point = new Uint8Array(65);
  point[0] = 0x04;
  point[1] = 0x11;
  await writeVerifiedPolicyRecord(db, {
    id: POLICY_CURRENT_ID,
    policy: {
      schemaVersion: 1,
      accountUid: 'uid-1',
      deviceId: DEVICE_ID,
      policyEpoch: EPOCH,
      revision,
      issuedAtUtc: '2026-12-28T09:00:00Z',
      categoryToggles: { adult, gambling, social },
      personalRestrictions,
      allowList: [],
    },
    policyEpoch: EPOCH,
    revision,
    policyDigestHex: 'ab'.repeat(32),
    header: {
      protocol: 'myexodus-browser-v1',
      accountUid: 'uid-1',
      deviceId: DEVICE_ID,
      policyEpoch: EPOCH,
      revision,
      schemaVersion: 1,
      issuedAtUtc: '2026-12-28T09:00:00Z',
      androidPolicyKeyId: 'android-policy-key-1',
      ephemeralEcdhPublicKey: bytesToBase64Url(point),
      nonce: bytesToBase64Url(new Uint8Array(12).fill(7)),
    },
    verifiedAtMs: 1_800_000_000_000,
  });
}

const validSender = {
  id: 'ext-1',
  frameId: 0,
  url: 'chrome-extension://ext-1/blocked.html?category=adult',
  tab: { id: 3 },
};

test('handleBlockPageMessage returns the committed revision only to the top-frame extension page', async () => {
  const db = await freshDb();
  const api = makeApi();
  const opts = (overrides = {}) => ({ openDb: async () => db, nowMs: () => 10_000, sender: validSender, ...overrides });

  const noPolicy = await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' }, opts());
  assert.deepEqual(noPolicy, { ok: false, error: 'policy_not_committed' });

  await seedPolicy(db);
  const context = await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' }, opts());
  assert.deepEqual(context, { ok: true, policyRevision: '5' });

  const framed = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' },
    opts({ sender: { ...validSender, frameId: 1 } }),
  );
  assert.deepEqual(framed, { ok: false, error: 'invalid_sender' });
  const foreignUrl = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' },
    opts({ sender: { ...validSender, url: 'chrome-extension://ext-1/options.html' } }),
  );
  assert.deepEqual(foreignUrl, { ok: false, error: 'invalid_sender' });
  const unknownCategory = await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'news' }, opts());
  assert.deepEqual(unknownCategory, { ok: false, error: 'invalid_message' });
  assert.deepEqual(parseTelemetryDiagnostics(await readMeta(db, META_KEYS.telemetryDiagnostics)), {
    invalidMessage: 3,
    unsupportedAttribution: 0,
  });

  const inactive = await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'gambling' }, opts());
  assert.deepEqual(inactive, { ok: false, error: 'category_inactive' });

  const clientEventId = nodeCrypto.randomUUID();
  const counted = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId },
    opts(),
  );
  assert.deepEqual(counted, { ok: true, counted: true });
  const duplicate = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: nodeCrypto.randomUUID() },
    opts({ nowMs: () => 30_000 }),
  );
  assert.deepEqual(duplicate, { ok: true, counted: false, reason: 'duplicate' });
  const snapshot = await readTelemetryOutbox(db);
  assert.equal(snapshot.aggregates.length, 1);
  assert.equal(snapshot.aggregates[0].count, 1);
  assert.equal(snapshot.aggregates[0].policyRevision, '5');

  // No tab id and no document id: discarded with a bounded diagnostic counter, never queued.
  const noAttribution = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: nodeCrypto.randomUUID() },
    opts({ sender: { id: 'ext-1', frameId: 0, url: 'chrome-extension://ext-1/blocked.html' } }),
  );
  assert.deepEqual(noAttribution, { ok: false, error: 'attribution_unavailable' });
  assert.equal(parseTelemetryDiagnostics(await readMeta(db, META_KEYS.telemetryDiagnostics)).unsupportedAttribution, 1);
  assert.equal((await readTelemetryOutbox(db)).aggregates.length, 1);
});

test('handleBlockPageMessage uses documentId dedupe when no tab id is supplied', async () => {
  const db = await freshDb();
  await seedPolicy(db);
  const api = makeApi();
  const sender = { id: 'ext-1', frameId: 0, url: 'chrome-extension://ext-1/blocked.html?category=adult', documentId: 'doc-1' };
  const opts = { openDb: async () => db, nowMs: () => 10_000, sender };
  assert.deepEqual(
    await handleBlockPageMessage(api, { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: nodeCrypto.randomUUID() }, opts),
    { ok: true, counted: true },
  );
  assert.deepEqual(
    await handleBlockPageMessage(api, { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: nodeCrypto.randomUUID() }, opts),
    { ok: true, counted: false, reason: 'duplicate' },
  );
  assert.equal((await readTelemetryOutbox(db)).aggregates[0].count, 1);
});

test('handleBlockPageMessage counts private-window block-page views like normal windows', async () => {
  const db = await freshDb();
  await seedPolicy(db);
  const api = makeApi();
  const incognitoSender = { ...validSender, tab: { id: 3, incognito: true } };
  const opts = { openDb: async () => db, nowMs: () => 10_000, sender: incognitoSender };

  const context = await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' }, opts);
  assert.deepEqual(context, { ok: true, policyRevision: '5' });

  const viewed = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: nodeCrypto.randomUUID() },
    opts,
  );
  assert.deepEqual(viewed, { ok: true, counted: true });
  const outbox = await readTelemetryOutbox(db);
  assert.equal(outbox.aggregates.length, 1);
  assert.equal(outbox.aggregates[0].categoryId, 'adult');
  assert.equal(outbox.aggregates[0].count, 1);
});

test('handleBlockPageMessage rejects expired personal rules only when a trusted time anchor exists', async () => {
  const db = await freshDb();
  await seedPolicy(db, {
    personalRestrictions: [{ ruleId: 'r-1', domain: 'x.example', expiresAtUtc: '2026-12-28T09:30:00Z' }],
  });
  const api = makeApi();
  const localNow = Date.parse('2026-12-28T10:00:00Z');
  const opts = { openDb: async () => db, nowMs: () => localNow, sender: validSender };
  assert.deepEqual(
    await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'personal_rule' }, opts),
    { ok: true, policyRevision: '5' },
  );
  await writeMeta(db, META_KEYS.syncState, {
    lastServerTimeMs: localNow,
    lastSyncLocalMs: localNow,
    lastManifestCheckLocalMs: null,
    retry: null,
    driftDetected: false,
  });
  assert.deepEqual(
    await handleBlockPageMessage(api, { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'personal_rule' }, opts),
    { ok: false, error: 'category_inactive' },
  );
});

test('handleBlockPageMessage reports a personal-rule host only for restrictions in the committed policy', async () => {
  const db = await freshDb();
  await seedPolicy(db, {
    personalRestrictions: [{ ruleId: 'r-1', domain: 'instagram.com', expiresAtUtc: null }],
  });
  const api = makeApi();
  const opts = { openDb: async () => db, nowMs: () => 10_000, sender: validSender };

  const context = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'personal_rule', host: 'instagram.com' },
    opts,
  );
  assert.deepEqual(context, { ok: true, policyRevision: '5' });
  const unknownHost = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'personal_rule', host: 'other.example' },
    opts,
  );
  assert.deepEqual(unknownHost, { ok: false, error: 'category_inactive' });
  const hostOnCategory = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: nodeCrypto.randomUUID(), host: 'instagram.com' },
    opts,
  );
  assert.deepEqual(hostOnCategory, { ok: false, error: 'invalid_message' });

  const viewed = await handleBlockPageMessage(
    api,
    { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'personal_rule', clientEventId: nodeCrypto.randomUUID(), host: 'instagram.com' },
    opts,
  );
  assert.deepEqual(viewed, { ok: true, counted: true });
  const snapshot = await readTelemetryOutbox(db);
  assert.deepEqual(snapshot.aggregates.map((a) => a.id).sort(), ['agg:5:personal_rule', 'agg:5:site:instagram.com']);
  assert.equal(snapshot.aggregates.find((a) => a.id === 'agg:5:site:instagram.com').host, 'instagram.com');
});

// ---- events signing peer ----

function jsonResponse(status, obj, headers = {}) {
  return {
    status,
    headers: {
      get(name) {
        const lower = String(name).toLowerCase();
        if (lower === 'content-type') return 'application/json; charset=utf-8';
        if (lower === 'retry-after') {
          return Object.prototype.hasOwnProperty.call(headers, 'retry-after') ? String(headers['retry-after']) : null;
        }
        return null;
      },
    },
    text: async () => JSON.stringify(obj),
  };
}

function errorBody(code, correlationId, retryable) {
  return { error: { code, message: 'Request failed.', retryable, correlationId } };
}

function makeTelemetryPeer({ signingPublicKey, onEvents }) {
  const ticketSecret = nodeCrypto.randomBytes(32);
  const state = { challengeCalls: 0, eventsCalls: [], batches: new Map(), acceptedCounts: new Map() };
  const fetchImpl = async (url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    const parsed = new URL(url);
    const rawBody = init.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body);
    if (parsed.pathname === `/api/v1/browser/devices/${DEVICE_ID}/challenge`) {
      state.challengeCalls += 1;
      const bodyText = rawBody.toString('utf8');
      const body = parseStrictJson(bodyText);
      assert.equal(canonicalize(body), bodyText);
      const bodyHash = serverCrypto.sha256Hex(rawBody);
      const message = serverProtocol.challengeSigningMessage(DEVICE_ID, bodyHash, body.requestId);
      const verified = serverCrypto.verifyP256P1363(
        Buffer.from(base64UrlToBytes(signingPublicKey)),
        Buffer.from(message, 'utf8'),
        Buffer.from(base64UrlToBytes(init.headers['x-mx-challenge-signature'])),
      );
      if (!verified) return jsonResponse(401, errorBody('DEVICE_PROOF_INVALID', body.requestId, false));
      const expiresAtServerMs = NOW + serverProtocol.TICKET_LIFETIME_MS;
      const payload = {
        protocol: 'myexodus-browser-request-v1',
        keyId: 'ticket-key-1',
        deviceId: DEVICE_ID,
        method: body.method,
        path: body.path,
        bodySha256: body.bodySha256,
        requestId: body.requestId,
        clientNonce: body.clientNonce,
        challengeNonce: serverCrypto.base64urlEncode(Buffer.alloc(32, 5)),
        expiresAtServerMs,
        scope: body.scope,
      };
      return jsonResponse(200, {
        ticket: serverProtocol.issueTicket({ keyId: 'ticket-key-1', secret: ticketSecret, payload }),
        expiresAtServerMs,
        serverTimeMs: NOW,
        serverTimeProof: serverProtocol.buildTimeProof({
          controlKey,
          deviceId: DEVICE_ID,
          requestId: body.requestId,
          serverTimeMs: NOW,
        }),
      });
    }
    if (parsed.pathname === `/api/v1/browser/devices/${DEVICE_ID}/events`) {
      const bodyText = rawBody.toString('utf8');
      const body = JSON.parse(bodyText);
      const record = { body, bodyText, requestId: init.headers['x-mx-request-id'] };
      state.eventsCalls.push(record);
      const outcome = await onEvents(record, state);
      if (outcome === 'throw') throw new Error('simulated network reset');
      return jsonResponse(outcome.status, outcome.json, outcome.headers ?? {});
    }
    throw new Error(`unexpected peer path ${parsed.pathname}`);
  };
  return { fetchImpl, state };
}

function acceptBatch(record, state) {
  const prior = state.batches.get(record.body.batchId);
  if (prior !== undefined) return { status: 200, json: { ...prior, duplicate: true } };
  const response = {
    batchId: record.body.batchId,
    accepted: true,
    duplicate: false,
    receivedDay: '2026-12-28',
    acceptedCounts: record.body.counts.map((row) => ({ categoryId: row.categoryId, countDelta: row.countDelta })),
  };
  state.batches.set(record.body.batchId, response);
  for (const row of record.body.counts) {
    const key = `${record.body.policyRevision}:${row.categoryId}`;
    state.acceptedCounts.set(key, (state.acceptedCounts.get(key) ?? 0) + row.countDelta);
  }
  return { status: 200, json: response };
}

async function freshPairedDb() {
  const db = await freshDb();
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: 'android-policy-key-1',
    policyEpoch: EPOCH,
    createdAtMs: 1,
  });
  await saveDeviceKeyRecord(db, record);
  return { db, record };
}

test('batcher freezes, sends one canonical batch and clears it on acceptance', async () => {
  const { db, record } = await freshPairedDb();
  await recordBlockPageView(db, {
    policyRevision: '3',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:3',
    nowLocalMs: 1000,
    trustedServerNowMs: null,
  });
  await recordBlockPageView(db, {
    policyRevision: '3',
    categoryId: 'adult',
    dedupeKey: 'tab:2:adult:3',
    nowLocalMs: 1500,
    trustedServerNowMs: null,
  });
  const pending = await freezeNextBatch(db, 2000);
  assert.ok(pending);
  const peer = makeTelemetryPeer({
    signingPublicKey: record.signingPublicKey,
    onEvents: (eventRecord, state) => acceptBatch(eventRecord, state),
  });
  const batcher = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: peer.fetchImpl,
    nowMs: () => 3000,
  });
  const result = await batcher.flush();
  assert.deepEqual(result, { status: 'sent', batchesSent: 1 });
  assert.equal(peer.state.eventsCalls.length, 1);
  const sent = peer.state.eventsCalls[0];
  assert.deepEqual(Object.keys(sent.body).sort(), ['batchId', 'counts', 'policyRevision']);
  assert.equal(sent.body.batchId, pending.batchId);
  assert.equal(sent.body.policyRevision, '3');
  assert.deepEqual(sent.body.counts, [{ categoryId: 'adult', countDelta: 2 }]);
  assert.equal(sent.bodyText, pending.body);
  assert.equal(sent.requestId, pending.requestId);
  assert.deepEqual(await readTelemetryOutbox(db), { aggregates: [], pending: null });
  assert.equal(peer.state.acceptedCounts.get('3:adult'), 2);
});

test('batcher retries the exact frozen body and request id after a dropped response; new events form a separate batch', async () => {
  const { db, record } = await freshPairedDb();
  await recordBlockPageView(db, {
    policyRevision: '3',
    categoryId: 'adult',
    dedupeKey: 'tab:1:adult:3',
    nowLocalMs: 1000,
    trustedServerNowMs: null,
  });
  let dropFirst = true;
  const peer = makeTelemetryPeer({
    signingPublicKey: record.signingPublicKey,
    onEvents: (eventRecord, state) => {
      if (dropFirst) {
        dropFirst = false;
        acceptBatch(eventRecord, state);
        return 'throw';
      }
      return acceptBatch(eventRecord, state);
    },
  });
  const batcher = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: peer.fetchImpl,
    nowMs: () => 5000,
  });
  const first = await batcher.flush();
  assert.deepEqual(first, { status: 'retryable', batchesSent: 0 });
  const pendingAfterDrop = (await readTelemetryOutbox(db)).pending;
  assert.ok(pendingAfterDrop);
  assert.equal(peer.state.eventsCalls.length, 1);

  // A new event arrives while the retry is pending: it must not change the frozen batch.
  await recordBlockPageView(db, {
    policyRevision: '3',
    categoryId: 'adult',
    dedupeKey: 'tab:2:adult:3',
    nowLocalMs: 4000,
    trustedServerNowMs: null,
  });
  assert.deepEqual((await readTelemetryOutbox(db)).pending, pendingAfterDrop);

  const second = await batcher.flush();
  assert.deepEqual(second, { status: 'sent', batchesSent: 2 });
  assert.equal(peer.state.eventsCalls.length, 3);
  const [retryCall, followUpCall] = peer.state.eventsCalls.slice(1);
  assert.equal(retryCall.bodyText, peer.state.eventsCalls[0].bodyText);
  assert.equal(retryCall.requestId, peer.state.eventsCalls[0].requestId);
  assert.equal(retryCall.body.batchId, peer.state.eventsCalls[0].body.batchId);
  assert.equal(retryCall.body.batchId, pendingAfterDrop.batchId);
  assert.notEqual(followUpCall.body.batchId, pendingAfterDrop.batchId);
  assert.deepEqual(followUpCall.body.counts, [{ categoryId: 'adult', countDelta: 1 }]);
  // Accepted exactly once despite the duplicate replay.
  assert.equal(peer.state.acceptedCounts.get('3:adult'), 2);
  assert.deepEqual(await readTelemetryOutbox(db), { aggregates: [], pending: null });
});

test('batcher gates on consent and pairing before any network call', async () => {
  const db = await freshDb();
  let fetchCalls = 0;
  const noNetwork = async () => {
    fetchCalls += 1;
    throw new Error('network must not be touched');
  };
  const consentOff = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => false,
    fetchImpl: noNetwork,
  });
  assert.deepEqual(await consentOff.flush(), { status: 'consent_disabled', batchesSent: 0 });
  const unpaired = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: noNetwork,
  });
  assert.deepEqual(await unpaired.flush(), { status: 'not_paired', batchesSent: 0 });
  assert.equal(fetchCalls, 0);
});

test('batcher maps retryable, daily-cap, revoked, recovery and permanent rejections', async () => {
  async function runWithOutcome(outcome) {
    const { db, record } = await freshPairedDb();
    await recordBlockPageView(db, {
      policyRevision: '3',
      categoryId: 'adult',
      dedupeKey: 'tab:1:adult:3',
      nowLocalMs: 1000,
      trustedServerNowMs: null,
    });
    const peer = makeTelemetryPeer({
      signingPublicKey: record.signingPublicKey,
      onEvents: () => outcome,
    });
    const batcher = createTelemetryBatcher({
      openDb: async () => db,
      apiBaseUrl: API_BASE,
      consentGranted: () => true,
      fetchImpl: peer.fetchImpl,
      nowMs: () => 5000,
    });
    const result = await batcher.flush();
    return { result, db, peer };
  }
  const correlationId = nodeCrypto.randomUUID;

  const rateLimited = await runWithOutcome({
    status: 429,
    json: errorBody('RATE_LIMITED', correlationId(), true),
    headers: { 'retry-after': '120' },
  });
  assert.deepEqual(rateLimited.result, { status: 'retryable', batchesSent: 0 });
  assert.ok((await readTelemetryOutbox(rateLimited.db)).pending);

  const dailyCap = await runWithOutcome({ status: 422, json: errorBody('TELEMETRY_DAILY_CAP', correlationId(), false) });
  assert.deepEqual(dailyCap.result, { status: 'daily_cap', batchesSent: 0 });
  assert.ok((await readTelemetryOutbox(dailyCap.db)).pending);

  const revoked = await runWithOutcome({ status: 410, json: errorBody('DEVICE_REVOKED', correlationId(), false) });
  assert.deepEqual(revoked.result, { status: 'revoked', batchesSent: 0 });
  assert.ok((await readTelemetryOutbox(revoked.db)).pending);

  const ticketInvalid = await runWithOutcome({ status: 401, json: errorBody('TICKET_INVALID', correlationId(), false) });
  assert.deepEqual(ticketInvalid.result, { status: 'recovery_required', batchesSent: 0 });

  const rejected = await runWithOutcome({ status: 400, json: errorBody('VALIDATION_FAILED', correlationId(), false) });
  assert.deepEqual(rejected.result, { status: 'idle', batchesSent: 0 });
  const rejectedSnapshot = await readTelemetryOutbox(rejected.db);
  assert.equal(rejectedSnapshot.pending, null);
  assert.equal(rejectedSnapshot.aggregates.length, 0);
  assert.equal(
    parseTelemetryDegradedMarker(await readMeta(rejected.db, META_KEYS.telemetryDegraded))?.reason,
    'batch_rejected',
  );
});

test('batcher expires a 30-day-old pending batch and drops a tampered body before sending', async () => {
  const { db, record } = await freshPairedDb();
  const nowLocal = 2_000_000_000_000;
  await writeStoreRecord(db, OUTBOX_STORE, await pendingRecord({ policyRevision: '4', createdAtLocalMs: nowLocal - OUTBOX_MAX_RETENTION_MS - 1 }));
  const peer = makeTelemetryPeer({
    signingPublicKey: record.signingPublicKey,
    onEvents: (eventRecord, state) => acceptBatch(eventRecord, state),
  });
  const batcher = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: peer.fetchImpl,
    nowMs: () => nowLocal,
  });
  assert.deepEqual(await batcher.flush(), { status: 'idle', batchesSent: 0 });
  assert.equal(peer.state.eventsCalls.length, 0);
  assert.equal(peer.state.challengeCalls, 0);
  let outbox = await readTelemetryOutbox(db);
  assert.equal(outbox.pending, null);
  assert.equal(
    parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded))?.reason,
    'retention_expired',
  );

  await writeStoreRecord(db, OUTBOX_STORE, await pendingRecord({ policyRevision: '4', createdAtLocalMs: nowLocal - 1000, corruptBody: true }));
  assert.deepEqual(await batcher.flush(), { status: 'idle', batchesSent: 0 });
  assert.equal(peer.state.eventsCalls.length, 0);
  outbox = await readTelemetryOutbox(db);
  assert.equal(outbox.pending, null);
});

test('pending batches with a valid digest but non-canonical bytes are treated as corrupt', async () => {
  const { db, record } = await freshPairedDb();
  const batchId = nodeCrypto.randomUUID();
  const requestId = nodeCrypto.randomUUID();
  const body = JSON.stringify({ policyRevision: '4', batchId, counts: [{ countDelta: 1, categoryId: 'adult' }] });
  await writeStoreRecord(db, OUTBOX_STORE, {
    id: TELEMETRY_PENDING_ID,
    kind: 'pending',
    batchId,
    requestId,
    policyRevision: '4',
    body,
    bodyDigest: await sha256HexOf(utf8Encode(body)),
    createdAtLocalMs: 1000,
  });
  const peer = makeTelemetryPeer({
    signingPublicKey: record.signingPublicKey,
    onEvents: (eventRecord, state) => acceptBatch(eventRecord, state),
  });
  const batcher = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: peer.fetchImpl,
    nowMs: () => 5000,
  });
  assert.deepEqual(await batcher.flush(), { status: 'idle', batchesSent: 0 });
  assert.equal(peer.state.eventsCalls.length, 0);
  assert.equal((await readTelemetryOutbox(db)).pending, null);
  assert.equal(
    parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded))?.reason,
    'outbox_corrupt',
  );
});

test('batcher sends personal-rule site rows in the frozen four-key body', async () => {
  const { db, record } = await freshPairedDb();
  await recordBlockPageView(db, {
    policyRevision: '3',
    categoryId: 'personal_rule',
    dedupeKey: 'tab:1:personal_rule:3:instagram.com',
    nowLocalMs: 1000,
    trustedServerNowMs: null,
    host: 'instagram.com',
  });
  const pending = await freezeNextBatch(db, 2000);
  assert.ok(pending);
  const peer = makeTelemetryPeer({
    signingPublicKey: record.signingPublicKey,
    onEvents: (eventRecord, state) => acceptBatch(eventRecord, state),
  });
  const batcher = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: peer.fetchImpl,
    nowMs: () => 5000,
  });
  assert.deepEqual(await batcher.flush(), { status: 'sent', batchesSent: 1 });
  assert.equal(peer.state.eventsCalls.length, 1);
  const sent = peer.state.eventsCalls[0];
  assert.deepEqual(Object.keys(sent.body).sort(), ['batchId', 'counts', 'policyRevision', 'sites']);
  assert.deepEqual(sent.body.counts, [{ categoryId: 'personal_rule', countDelta: 1 }]);
  assert.deepEqual(sent.body.sites, [{ host: 'instagram.com', countDelta: 1 }]);
  assert.equal(sent.bodyText, pending.body);
  assert.deepEqual(await readTelemetryOutbox(db), { aggregates: [], pending: null });
});

test('batcher drops a frozen body whose sites rows are invalid before sending', async () => {
  const { db, record } = await freshPairedDb();
  const peer = makeTelemetryPeer({
    signingPublicKey: record.signingPublicKey,
    onEvents: (eventRecord, state) => acceptBatch(eventRecord, state),
  });
  const batcher = createTelemetryBatcher({
    openDb: async () => db,
    apiBaseUrl: API_BASE,
    consentGranted: () => true,
    fetchImpl: peer.fetchImpl,
    nowMs: () => 5000,
  });
  const base = () => ({
    batchId: nodeCrypto.randomUUID(),
    policyRevision: '4',
    counts: [{ categoryId: 'personal_rule', countDelta: 1 }],
    sites: [{ host: 'a.example.com', countDelta: 1 }],
  });
  const invalidBodies = [
    { ...base(), counts: [{ categoryId: 'adult', countDelta: 1 }] },
    { ...base(), sites: [{ host: 'A.example.com', countDelta: 1 }] },
    { ...base(), sites: [{ host: 'a.example.com', countDelta: 1 }, { host: 'a.example.com', countDelta: 1 }] },
    { ...base(), sites: [{ host: 'a.example.com', countDelta: 0 }] },
    { ...base(), sites: [] },
    { ...base(), sites: Array.from({ length: 51 }, (_, i) => ({ host: `h${i}.example.com`, countDelta: 1 })) },
  ];
  for (const body of invalidBodies) {
    await writeStoreRecord(db, OUTBOX_STORE, {
      id: TELEMETRY_PENDING_ID,
      kind: 'pending',
      batchId: body.batchId,
      requestId: nodeCrypto.randomUUID(),
      policyRevision: body.policyRevision,
      body: canonicalize(body),
      bodyDigest: await sha256HexOf(utf8Encode(canonicalize(body))),
      createdAtLocalMs: 1000,
    });
    assert.deepEqual(await batcher.flush(), { status: 'idle', batchesSent: 0 });
    assert.equal((await readTelemetryOutbox(db)).pending, null);
  }
  assert.equal(peer.state.eventsCalls.length, 0);
  assert.equal(peer.state.challengeCalls, 0);
  assert.equal(
    parseTelemetryDegradedMarker(await readMeta(db, META_KEYS.telemetryDegraded))?.reason,
    'outbox_corrupt',
  );
});
