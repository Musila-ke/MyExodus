'use strict';
// Observability directive §3D (owner directive 2026-12-22): ingestTelemetry against the
// Firestore emulator. Named without `.test.js` on purpose: plain `npm test` stays
// emulator-free; run with `npm run test:telemetry`.
//
// Covers: authenticated write of the labeled closed-vocabulary batch, deterministic
// idempotent doc ids (re-upload overwrites), auth/validation/tombstone/rate-limit rejections.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');

const { createIngestTelemetryHandler } = require('../telemetry-ingest');

const PROJECT_ID = 'demo-myexodus-telemetry';
const UID = 'telemetry-uid-1';
const INSTALL = 'fid-telemetry-0001';
const NOW = Date.UTC(2026, 11, 22, 9, 0, 0);

let app;
let db;
let clockMs;

before(() => {
  app = initializeApp({ projectId: PROJECT_ID }, 'telemetry-ingest-emulator-suite');
  db = getFirestore(app);
});

after(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  clockMs = NOW;
  for (const collection of ['telemetryEvents', 'rate-limits', 'deletionJobs']) {
    await db.recursiveDelete(db.collection(collection));
  }
});

function handler() {
  return createIngestTelemetryHandler({ db, now: () => clockMs });
}

function request(data, uid = UID) {
  return { auth: uid === null ? null : { uid }, data };
}

function batch(overrides = {}) {
  return {
    installId: INSTALL,
    app: { versionCode: 85, versionName: '1.1.83', api: 35, oem: 'TECNO' },
    events: [
      { id: 'event000000001', area: 'vpn', code: 'start', detail: 'mode:always_on', atMs: NOW - 1000 },
      { id: 'event000000002', area: 'backup', code: 'upload_ok', atMs: NOW - 2000 },
    ],
    ...overrides,
  };
}

test('authenticated batch lands under deterministic doc ids with the caller uid', async () => {
  const result = await handler()(request(batch()));
  assert.deepStrictEqual(result, { accepted: 2, rejected: 0 });
  const snap = await db.collection('telemetryEvents').get();
  assert.strictEqual(snap.size, 2);
  const first = snap.docs.find((d) => d.id === `${INSTALL}__event000000001`);
  assert.ok(first, 'deterministic doc id');
  assert.deepStrictEqual(first.data(), {
    uid: UID,
    installId: INSTALL,
    area: 'vpn',
    code: 'start',
    detail: 'mode:always_on',
    atMs: NOW - 1000,
    receivedAtMs: NOW,
    expiresAtMs: NOW + 30 * 24 * 60 * 60 * 1000,
    appVersionCode: 85,
    appVersionName: '1.1.83',
    api: 35,
    oem: 'TECNO',
  });
  const second = snap.docs.find((d) => d.id === `${INSTALL}__event000000002`);
  assert.strictEqual(second.get('detail'), null);
});

test('re-uploading the same batch is idempotent (same docs, no duplicates)', async () => {
  await handler()(request(batch()));
  clockMs += 5_000;
  const again = await handler()(request(batch()));
  assert.deepStrictEqual(again, { accepted: 2, rejected: 0 });
  const snap = await db.collection('telemetryEvents').get();
  assert.strictEqual(snap.size, 2);
  const doc = snap.docs.find((d) => d.id === `${INSTALL}__event000000001`);
  assert.strictEqual(doc.get('receivedAtMs'), NOW + 5_000);
});

test('one invalid event does not sink the valid rows in its batch', async () => {
  const result = await handler()(request(batch({
    events: [
      { id: 'event000000001', area: 'vpn', code: 'start', atMs: NOW - 1000 },
      { id: 'event000000002', area: 'unknown', code: 'start', atMs: NOW - 2000 },
      { id: 'event000000003', area: 'backup', code: 'upload_ok', atMs: NOW - 3000 },
    ],
  })));
  assert.deepStrictEqual(result, { accepted: 2, rejected: 1 });
  const snap = await db.collection('telemetryEvents').get();
  assert.deepStrictEqual(
    snap.docs.map((d) => d.id).sort(),
    [`${INSTALL}__event000000001`, `${INSTALL}__event000000003`],
  );
});

test('missing auth is unauthenticated and writes nothing', async () => {
  await assert.rejects(
    () => handler()(request(batch(), null)),
    (e) => e instanceof HttpsError && e.code === 'unauthenticated',
  );
  assert.strictEqual((await db.collection('telemetryEvents').get()).size, 0);
});

test('invalid payloads are rejected with invalid-argument and write nothing', async () => {
  const badInputs = [
    batch({ installId: 'bad id' }),
    batch({ events: [] }),
    batch({ events: [{ id: 'event000000001', area: 'privacy_leak', code: 'x', atMs: NOW }] }),
    batch({ events: [{ id: 'event000000001', area: 'vpn', code: 'has free text', atMs: NOW }] }),
  ];
  for (const data of badInputs) {
    await assert.rejects(
      () => handler()(request(data)),
      (e) => e instanceof HttpsError && e.code === 'invalid-argument',
    );
  }
  assert.strictEqual((await db.collection('telemetryEvents').get()).size, 0);
});

test('an account with a deletion tombstone is refused', async () => {
  await db.doc(`deletionJobs/${UID}`).set({ state: 'PENDING' });
  await assert.rejects(
    () => handler()(request(batch())),
    (e) => e instanceof HttpsError && e.code === 'permission-denied' && e.message === 'ACCOUNT_DELETING',
  );
  assert.strictEqual((await db.collection('telemetryEvents').get()).size, 0);
});

test('the per-uid rate window rejects once exhausted and recovers after the window', async () => {
  const h = handler();
  for (let i = 0; i < 30; i += 1) {
    const ok = await h(request(batch({ events: [{ id: `event${String(i).padStart(9, '0')}`, area: 'vpn', code: 'start', atMs: NOW }] })));
    assert.strictEqual(ok.accepted, 1);
  }
  await assert.rejects(
    () => h(request(batch({ events: [{ id: 'event000000999', area: 'vpn', code: 'start', atMs: NOW }] }))),
    (e) => e instanceof HttpsError && e.code === 'resource-exhausted' && e.message === 'RATE_LIMITED',
  );
  assert.strictEqual((await db.collection('telemetryEvents').get()).size, 30);
  clockMs += 10 * 60 * 1000;
  const after = await h(request(batch({ events: [{ id: 'event000000999', area: 'vpn', code: 'start', atMs: NOW }] })));
  assert.strictEqual(after.accepted, 1);
});
