'use strict';
// Observability directive §3D (owner directive 2026-12-22) + §12.9: pure-logic suite for
// the remote telemetry event store. No emulator — runs under plain `npm test`.

const { test } = require('node:test');
const assert = require('node:assert');

const {
  MAX_EVENTS_PER_CALL,
  RETENTION_MS,
  AREAS,
  validateTelemetryBatch,
  documentFor,
} = require('../telemetry-ingest-logic');

const NOW = Date.UTC(2026, 11, 22, 9, 0, 0);
const INSTALL = 'fid-example-0001';

function goodEvent(overrides = {}) {
  return {
    id: 'abc123def456',
    area: 'vpn',
    code: 'start',
    detail: 'mode:always_on',
    atMs: NOW - 60_000,
    ...overrides,
  };
}

function goodBatch(overrides = {}) {
  return {
    installId: INSTALL,
    app: { versionCode: 85, versionName: '1.1.83', api: 35, oem: 'TECNO' },
    events: [goodEvent()],
    ...overrides,
  };
}

test('valid batch passes with the closed field set (unknown event fields are dropped)', () => {
  const result = validateTelemetryBatch(goodBatch({
    events: [goodEvent({ label: 'Instagram', url: 'https://example.com' })],
  }), NOW);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.batch.rejected, 0);
  assert.deepStrictEqual(Object.keys(result.batch.events[0]).sort(), [
    'area', 'atMs', 'code', 'detail', 'id',
  ]);
  assert.strictEqual(result.batch.events[0].label, undefined);
});

test('area must be one of the fixed DiagnosticArea wire names', () => {
  assert.strictEqual(AREAS.length, 20);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ area: 'unknown' })] }), NOW).ok, false);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ area: 'VPN' })] }), NOW).ok, false);
  for (const area of AREAS) {
    assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ area })] }), NOW).ok, true);
  }
});

test('free-text tokens are refused, not sanitized', () => {
  const bad = [
    goodEvent({ code: 'contains space' }),
    goodEvent({ code: 'x'.repeat(65) }),
    goodEvent({ code: 'ok', detail: 'name: John Doe' }),
    goodEvent({ code: 'ok', detail: 'a/b' }),
    goodEvent({ code: 'ok', detail: 'x'.repeat(65) }),
    goodEvent({ id: 'short' }),
    goodEvent({ id: 'has space here' }),
  ];
  for (const event of bad) {
    const result = validateTelemetryBatch(goodBatch({ events: [event] }), NOW);
    assert.strictEqual(result.ok, false, JSON.stringify(event));
    assert.strictEqual(result.reason, 'INVALID_EVENT');
  }
});

test('an invalid event is dropped without sinking the rest of the batch', () => {
  const result = validateTelemetryBatch(goodBatch({
    events: [
      goodEvent({ id: 'event000000001' }),
      goodEvent({ id: 'event000000002', atMs: NOW + 11 * 60 * 1000 }),
      goodEvent({ id: 'event000000003' }),
    ],
  }), NOW);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.batch.rejected, 1);
  assert.deepStrictEqual(
    result.batch.events.map((e) => e.id),
    ['event000000001', 'event000000003'],
  );
});

test('a batch whose events are all invalid is refused with the first reason', () => {
  const result = validateTelemetryBatch(goodBatch({
    events: [
      goodEvent({ area: 'unknown' }),
      goodEvent({ code: 'has space' }),
    ],
  }), NOW);
  assert.deepStrictEqual(result, { ok: false, reason: 'INVALID_EVENT' });
});

test('detail may be absent or null; only closed-vocabulary tokens pass when present', () => {
  const noDetail = goodEvent();
  delete noDetail.detail;
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [noDetail] }), NOW).ok, true);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ detail: null })] }), NOW).ok, true);
  assert.strictEqual(
    validateTelemetryBatch(goodBatch({ events: [goodEvent({ detail: 'bad_code:reason-with.dots+1' })] }), NOW).ok,
    true,
  );
});

test('installId must satisfy the shared installation-id contract', () => {
  assert.strictEqual(validateTelemetryBatch(goodBatch({ installId: '' }), NOW).reason, 'INVALID_INSTALLATION');
  assert.strictEqual(validateTelemetryBatch(goodBatch({ installId: 'short' }), NOW).reason, 'INVALID_INSTALLATION');
  assert.strictEqual(validateTelemetryBatch(goodBatch({ installId: 'has space!!' }), NOW).reason, 'INVALID_INSTALLATION');
});

test('batch size is bounded 1..MAX_EVENTS_PER_CALL', () => {
  assert.strictEqual(MAX_EVENTS_PER_CALL, 100);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [] }), NOW).reason, 'INVALID_BATCH');
  const events = Array.from({ length: 101 }, (_, i) => goodEvent({ id: `event${String(i).padStart(6, '0')}` }));
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events }), NOW).reason, 'INVALID_BATCH');
  assert.strictEqual(
    validateTelemetryBatch(goodBatch({ events: events.slice(0, 100) }), NOW).ok,
    true,
  );
});

test('timestamps must sit inside the retention window with a bounded future skew', () => {
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ atMs: NOW + 11 * 60 * 1000 })] }), NOW).ok, false);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ atMs: NOW + 60_000 })] }), NOW).ok, true);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ atMs: NOW - RETENTION_MS - 2 * 24 * 60 * 60 * 1000 })] }), NOW).ok, false);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ atMs: '1700000000000' })] }), NOW).ok, false);
  assert.strictEqual(validateTelemetryBatch(goodBatch({ events: [goodEvent({ atMs: 1.5 })] }), NOW).ok, false);
});

test('app metadata is mandatory and validated', () => {
  assert.strictEqual(validateTelemetryBatch(goodBatch({ app: null }), NOW).reason, 'INVALID_APP');
  const badApps = [
    { versionCode: 0, versionName: '1.1.83', api: 35, oem: 'TECNO' },
    { versionCode: 85, versionName: '1.1.83 beta', api: 35, oem: 'TECNO' },
    { versionCode: 85, versionName: '1.1.83', api: 20, oem: 'TECNO' },
    { versionCode: 85, versionName: '1.1.83', api: 35, oem: 'bad oem' },
    { versionCode: '85', versionName: '1.1.83', api: 35, oem: 'TECNO' },
  ];
  for (const app of badApps) {
    assert.strictEqual(validateTelemetryBatch(goodBatch({ app }), NOW).reason, 'INVALID_APP', JSON.stringify(app));
  }
});

test('documentFor yields a deterministic id and the stored field set', () => {
  const batch = validateTelemetryBatch(goodBatch(), NOW).batch;
  const event = batch.events[0];
  const doc = documentFor(batch, event, 'uid-1', NOW);
  assert.strictEqual(doc.id, `${INSTALL}__abc123def456`);
  assert.strictEqual(doc.id, documentFor(batch, event, 'uid-1', NOW).id);
  assert.deepStrictEqual(doc.data, {
    uid: 'uid-1',
    installId: INSTALL,
    area: 'vpn',
    code: 'start',
    detail: 'mode:always_on',
    atMs: NOW - 60_000,
    receivedAtMs: NOW,
    expiresAtMs: NOW + RETENTION_MS,
    appVersionCode: 85,
    appVersionName: '1.1.83',
    api: 35,
    oem: 'TECNO',
  });
  assert.strictEqual(doc.data.expiresAtMs - doc.data.receivedAtMs, 30 * 24 * 60 * 60 * 1000);
});
