'use strict';
// Category accountability inbox — real handlers against the Firestore emulator (domain-intel
// plan §4.10-§4.12 / §6.4 / §8.13-§8.14). Named without `.test.js` on purpose: plain
// `npm test` stays emulator-free; run with `npm run test:category-inbox`.
//
// Covers: consent mirror + audit + 18+ gate, idempotent device events, account aggregation,
// the ≥3 threshold, one digest per user/partner pair/day, live-consent and pairing
// revalidation at read and dispatch, the revocation scrub, safe-exit deletion, retention,
// and the generic-wake payload (no category data).

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');

const {
  createSetCategoryConsentHandler,
  createSubmitCategoryEventsHandler,
  createGetCategoryInboxHandler,
  createDeleteMyCategoryDataHandler,
  dispatchOutboxEntry,
  runCategoryRetentionSweep,
} = require('../category-inbox');
const { THRESHOLD, eventIdOf, digestDocId, aggregateDocId, eventDocId } = require('../category-inbox-logic');

const PROJECT_ID = 'demo-myexodus-category-inbox';
const ALICE = 'alice-uid';
const BOB = 'bob-uid';
const CAROL = 'carol-uid';
const ALICE_INSTALL = 'fid-alice-0001';
const ALICE_INSTALL_2 = 'fid-alice-0002';
const BOB_INSTALL = 'fid-bob-00001';
const PAIR_ID = 'pair-alice-bob';
const DAY = '2026-10-19';
const NOW = Date.UTC(2026, 9, 20, 12, 0, 0);

let app;
let db;
let clockMs;

before(() => {
  app = initializeApp({ projectId: PROJECT_ID }, 'category-inbox-emulator-suite');
  db = getFirestore(app);
});

after(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  clockMs = NOW;
  for (const collection of [
    'categoryDeviceEvents', 'categoryDailyAggregates', 'categorySharingConsent',
    'categoryConsentAudit', 'partnerCategoryDigests', 'categoryNotifyOutbox',
    'pairings', 'users', 'rate-limits', 'deletionJobs',
  ]) {
    await db.recursiveDelete(db.collection(collection));
  }
  await db.doc(`users/${ALICE}/push_installations/${ALICE_INSTALL}`).set({
    installId: ALICE_INSTALL, platform: 'android', provider: 'fcm',
    token: 'alice-token', pushEligible: true, updatedAt: Timestamp.fromMillis(NOW),
  });
  await db.doc(`users/${ALICE}/push_installations/${ALICE_INSTALL_2}`).set({
    installId: ALICE_INSTALL_2, platform: 'android', provider: 'fcm',
    token: 'alice-token-2', pushEligible: true, updatedAt: Timestamp.fromMillis(NOW),
  });
  await db.doc(`users/${BOB}/push_installations/${BOB_INSTALL}`).set({
    installId: BOB_INSTALL, platform: 'android', provider: 'fcm',
    token: 'bob-token', pushEligible: true, updatedAt: Timestamp.fromMillis(NOW),
  });
  await db.doc(`pairings/${PAIR_ID}`).set({ members: [ALICE, BOB], status: 'active' });
});

const setConsent = (categories, { uid = ALICE, ageVerified = true } = {}) =>
  createSetCategoryConsentHandler({ db, now: () => clockMs })({
    auth: { uid },
    data: { categories, ageVerified, consentVersion: 1 },
  });

const share = (categoryId, uid = ALICE) =>
  setConsent([{ categoryId, shareWithPartner: true }], { uid });

const event = (overrides = {}) => ({
  categoryId: 2,
  taxonomyVersion: 1,
  schemaVersion: 1,
  utcDate: DAY,
  blockedDnsRequestCount: 3,
  firstObservedAt: Date.UTC(2026, 9, 19, 6, 0, 0),
  lastObservedAt: Date.UTC(2026, 9, 19, 18, 0, 0),
  policyGeneration: 2,
  datasetSequence: 1,
  appVersion: '1.1.55',
  submittedAt: Date.UTC(2026, 9, 20, 1, 0, 0),
  ...overrides,
});

const upload = (events, { uid = ALICE, installationId = ALICE_INSTALL } = {}) =>
  createSubmitCategoryEventsHandler({ db, now: () => clockMs })({
    auth: { uid },
    data: { installationId, events },
  });

const inbox = (uid = BOB) =>
  createGetCategoryInboxHandler({ db })({ auth: { uid }, data: {} });

async function expectRejection(promise, code, message) {
  try {
    await promise;
    assert.fail(`expected HttpsError(${code})`);
  } catch (e) {
    assert.ok(e instanceof HttpsError, `expected HttpsError, got ${e && e.constructor && e.constructor.name}`);
    assert.strictEqual(e.code, code);
    if (message) assert.strictEqual(e.message, message);
  }
}

test('consent mirror: 18+ gate enforced, row + audit written, sorted set returned', async () => {
  await expectRejection(
    setConsent([{ categoryId: 2, shareWithPartner: true }], { ageVerified: false }),
    'invalid-argument', 'AGE_VERIFICATION_REQUIRED',
  );
  const result = await setConsent([
    { categoryId: 3, shareWithPartner: true },
    { categoryId: 1, shareWithPartner: false },
    { categoryId: 2, shareWithPartner: true },
  ]);
  assert.deepStrictEqual(result.shared, [2, 3]);
  const consent = await db.doc(`categorySharingConsent/${ALICE}`).get();
  assert.deepStrictEqual(consent.get('shared'), [2, 3]);
  assert.strictEqual(consent.get('ageVerified'), true);
  const audit = await db.collection('categoryConsentAudit').get();
  assert.strictEqual(audit.size, 1);
  assert.deepStrictEqual(audit.docs[0].get('added'), [2, 3]);
});

test('upload: unregistered installation is refused', async () => {
  await share(2);
  await expectRejection(
    upload([event()], { installationId: 'fid-unregistered-9' }),
    'permission-denied', 'INSTALL_NOT_REGISTERED',
  );
});

test('upload: non-shared category is refused and stores nothing (AR-01)', async () => {
  await share(2);
  const result = await upload([event({ categoryId: 3 })]);
  assert.strictEqual(result.results[0].code, 'NOT_SHARED');
  assert.strictEqual((await db.collection('categoryDeviceEvents').get()).size, 0);
  assert.strictEqual((await db.collection('categoryDailyAggregates').get()).size, 0);
});

test('idempotency: a duplicate upload is acknowledged without double counting (§4.11)', async () => {
  await share(2);
  const first = await upload([event()]);
  assert.strictEqual(first.results[0].code, 'ACCEPTED');
  assert.strictEqual(first.digestsCreated, 1);
  const aggregate = await db.doc(`categoryDailyAggregates/${aggregateDocId(ALICE, 2, DAY)}`).get();
  assert.strictEqual(aggregate.get('count'), 3);

  const second = await upload([event()]);
  assert.strictEqual(second.results[0].code, 'DUPLICATE');
  assert.strictEqual(second.digestsCreated, 0);
  const after = await db.doc(`categoryDailyAggregates/${aggregateDocId(ALICE, 2, DAY)}`).get();
  assert.strictEqual(after.get('count'), 3);
  assert.strictEqual((await db.collection('partnerCategoryDigests').get()).size, 1);
});

test('threshold + multi-device aggregation: 2 blocks alone are silent; a second device tips it', async () => {
  await share(2);
  const low = await upload([event({ blockedDnsRequestCount: 2 })]);
  assert.strictEqual(low.results[0].code, 'ACCEPTED');
  assert.strictEqual(low.digestsCreated, 0);
  assert.strictEqual((await db.collection('partnerCategoryDigests').get()).size, 0);

  const second = await upload([event({ blockedDnsRequestCount: 1 })], { installationId: ALICE_INSTALL_2 });
  assert.strictEqual(second.digestsCreated, 1);
  const aggregate = await db.doc(`categoryDailyAggregates/${aggregateDocId(ALICE, 2, DAY)}`).get();
  assert.strictEqual(aggregate.get('count'), 3);
  const digest = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(digest.get('categories')['2'], 3);
});

test('invalid events are refused with reasons; valid ones in the same batch still land', async () => {
  await share(2);
  const result = await upload([
    event({ utcDate: '2026-10-20' }), // server day not closed yet
    event({ blockedDnsRequestCount: 0 }),
    event(),
  ]);
  assert.strictEqual(result.results[0].code, 'INVALID');
  assert.strictEqual(result.results[0].reason, 'DAY_NOT_CLOSED');
  assert.strictEqual(result.results[1].code, 'INVALID');
  assert.strictEqual(result.results[2].code, 'ACCEPTED');
});

test('digest: one per pair/day, stable opaque notification id, second category merges in', async () => {
  await share(2);
  await upload([event()]);
  const first = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  const notificationId = first.get('notificationId');
  assert.ok(notificationId && notificationId.length >= 32);

  await setConsent([
    { categoryId: 2, shareWithPartner: true },
    { categoryId: 4, shareWithPartner: true },
  ]);
  const merged = await upload([event({ categoryId: 4, blockedDnsRequestCount: 4 })]);
  assert.strictEqual(merged.digestsCreated, 0);
  const digest = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(digest.get('categories')['2'], 3);
  assert.strictEqual(digest.get('categories')['4'], 4);
  assert.strictEqual(digest.get('notificationId'), notificationId);
  assert.strictEqual((await db.collection('partnerCategoryDigests').get()).size, 1);
  assert.strictEqual((await db.collection('categoryNotifyOutbox').get()).size, 1);
});

test('AR-09: a partner linked after the event day never receives queued history', async () => {
  await share(2);
  await db.doc(`pairings/${PAIR_ID}`).set({
    members: [ALICE, BOB],
    status: 'active',
    createdAt: Timestamp.fromDate(new Date(Date.UTC(2026, 8, 1))),
    activatedAt: Timestamp.fromDate(new Date(Date.UTC(2026, 9, 20, 8, 0, 0))),
  });
  const late = await upload([event()]);
  assert.strictEqual(late.results[0].code, 'ACCEPTED');
  assert.strictEqual(late.digestsCreated, 0);
  assert.strictEqual((await db.collection('partnerCategoryDigests').get()).size, 0);
  assert.strictEqual((await db.collection('categoryNotifyOutbox').get()).size, 0);

  // A pair activated ON the event day counts as present for that day.
  await db.doc(`pairings/${PAIR_ID}`).set({
    members: [ALICE, BOB],
    status: 'active',
    activatedAt: Timestamp.fromDate(new Date(Date.UTC(2026, 9, 19, 21, 0, 0))),
  });
  const sameDay = await upload([event({ blockedDnsRequestCount: 1 })], { installationId: ALICE_INSTALL_2 });
  assert.strictEqual(sameDay.digestsCreated, 1);
  const digest = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(digest.get('categories')['2'], 4);
});

test('partner inbox: categories and counts visible to the partner only', async () => {
  await share(2);
  await upload([event({ blockedDnsRequestCount: 7 })]);
  const result = await inbox(BOB);
  assert.strictEqual(result.digests.length, 1);
  const digest = result.digests[0];
  assert.strictEqual(digest.utcDate, DAY);
  assert.strictEqual(digest.subjectUid, ALICE);
  assert.deepStrictEqual(digest.categories, [{ categoryId: 2, count: 7 }]);
  assert.strictEqual(digest.source, 'device_reported'); // AR-08 label

  const outsider = await inbox(CAROL);
  assert.deepStrictEqual(outsider.digests, []);
  const subject = await inbox(ALICE);
  assert.deepStrictEqual(subject.digests, []);
});

test('consent revocation scrubs the category out of existing digests immediately', async () => {
  await share(2);
  await upload([event()]);
  assert.strictEqual((await inbox(BOB)).digests.length, 1);

  await setConsent([{ categoryId: 2, shareWithPartner: false }]);
  assert.deepStrictEqual((await inbox(BOB)).digests, []);
  assert.strictEqual((await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get()).exists, false);
  assert.strictEqual((await db.collection('categoryNotifyOutbox').get()).size, 0);
});

test('consent revocation keeps other shared categories, cancels only emptied wakes', async () => {
  await setConsent([
    { categoryId: 2, shareWithPartner: true },
    { categoryId: 4, shareWithPartner: true },
  ]);
  await upload([event()]);
  await upload([event({ categoryId: 4, blockedDnsRequestCount: 5 })]);
  const both = await inbox(BOB);
  assert.deepStrictEqual(both.digests[0].categories, [
    { categoryId: 2, count: 3 },
    { categoryId: 4, count: 5 },
  ]);

  await setConsent([
    { categoryId: 4, shareWithPartner: true },
    { categoryId: 2, shareWithPartner: false },
  ]);
  const result = await inbox(BOB);
  assert.strictEqual(result.digests.length, 1);
  assert.deepStrictEqual(result.digests[0].categories, [{ categoryId: 4, count: 5 }]);
});

test('pair termination hides the digest at read and cancels a pending wake at dispatch', async () => {
  await share(2);
  await upload([event()]);
  await db.doc(`pairings/${PAIR_ID}`).set({ members: [ALICE, BOB], status: 'terminated' });
  assert.deepStrictEqual((await inbox(BOB)).digests, []);

  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: digestDocId(ALICE, BOB, DAY),
    send: async (installation, data) => sends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'CANCELLED');
  assert.strictEqual(sends.length, 0);
  const outbox = await db.doc(`categoryNotifyOutbox/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(outbox.get('cancelReason'), 'RELATION_REVOKED');
});

test('dispatch: generic wake only, to the partner installations, mark SENT', async () => {
  await share(2);
  await upload([event()]);
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: digestDocId(ALICE, BOB, DAY),
    send: async (installation, data) => sends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'SENT');
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].installation.token, 'bob-token');
  assert.deepStrictEqual(Object.keys(sends[0].data).sort(), ['id', 'type', 'v']);
  assert.strictEqual(sends[0].data.type, 'PARTNER_CATEGORY_DIGEST');
  const outbox = await db.doc(`categoryNotifyOutbox/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(outbox.get('status'), 'SENT');
  assert.strictEqual(outbox.get('attempts'), 1);
});

test('dispatch: a revoked consent cancels instead of waking', async () => {
  await share(2);
  await upload([event()]);
  await setConsent([{ categoryId: 2, shareWithPartner: false }]); // also deletes the digest
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: digestDocId(ALICE, BOB, DAY),
    send: async (...args) => sends.push(args),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'MISSING');
  assert.strictEqual(sends.length, 0);
});

test('safe exit: deleteMyCategoryData removes every server-side trace of the caller', async () => {
  await share(2);
  await upload([event()]);
  await upload([event({ categoryId: 2, blockedDnsRequestCount: 1 })], { installationId: ALICE_INSTALL_2 });
  await setConsent([{ categoryId: 2, shareWithPartner: false }]); // seeds audit rows
  await share(2);
  assert.ok((await db.collection('categoryDeviceEvents').get()).size >= 2);

  const result = await createDeleteMyCategoryDataHandler({ db })({ auth: { uid: ALICE }, data: {} });
  assert.strictEqual(result.ok, true);
  for (const collection of [
    'categoryDeviceEvents', 'categoryDailyAggregates', 'categorySharingConsent',
    'categoryConsentAudit', 'partnerCategoryDigests', 'categoryNotifyOutbox',
  ]) {
    assert.strictEqual((await db.collection(collection).get()).size, 0, `${collection} not empty`);
  }
  assert.deepStrictEqual((await inbox(BOB)).digests, []);
});

test('retention: expired rows are swept, fresh rows survive (AR-09)', async () => {
  const expired = Timestamp.fromMillis(NOW - 1000);
  const fresh = Timestamp.fromMillis(NOW + 30 * 24 * 60 * 60 * 1000);
  for (const [collection, id] of [
    ['categoryDeviceEvents', 'old'],
    ['categoryDailyAggregates', 'old'],
    ['partnerCategoryDigests', 'old'],
    ['categoryNotifyOutbox', 'old'],
    ['categoryConsentAudit', 'old'],
  ]) {
    await db.doc(`${collection}/old-${id}`).set({ expireAt: expired, uid: ALICE });
    await db.doc(`${collection}/fresh-${id}`).set({ expireAt: fresh, uid: ALICE });
  }
  const result = await runCategoryRetentionSweep({ db, now: () => NOW });
  assert.strictEqual(result.deleted, 5);
  for (const collection of [
    'categoryDeviceEvents', 'categoryDailyAggregates', 'partnerCategoryDigests',
    'categoryNotifyOutbox', 'categoryConsentAudit',
  ]) {
    const snap = await db.collection(collection).get();
    assert.strictEqual(snap.size, 1, collection);
    assert.ok(snap.docs[0].id.startsWith('fresh-'), collection);
  }
});

test('an account marked deleting cannot upload or be read', async () => {
  await share(2);
  await db.doc(`deletionJobs/${ALICE}`).set({ status: 'PENDING' });
  await expectRejection(upload([event()]), 'permission-denied', 'ACCOUNT_DELETING');
  await expectRejection(
    createSetCategoryConsentHandler({ db, now: () => clockMs })({
      auth: { uid: ALICE },
      data: { categories: [], ageVerified: true, consentVersion: 1 },
    }),
    'permission-denied', 'ACCOUNT_DELETING',
  );
  await db.doc(`deletionJobs/${BOB}`).set({ status: 'PENDING' });
  await expectRejection(inbox(BOB), 'permission-denied', 'ACCOUNT_DELETING');
});

test('event doc carries the plan formula and no hostname-shaped field (AR-07)', async () => {
  await share(2);
  await upload([event()]);
  const snap = await db.doc(`categoryDeviceEvents/${eventDocId(ALICE, eventIdOf(ALICE_INSTALL, 2, DAY))}`).get();
  assert.strictEqual(snap.get('eventId'), eventIdOf(ALICE_INSTALL, 2, DAY));
  assert.strictEqual(snap.get('utcDate'), DAY);
  assert.ok(Number.isInteger(snap.get('receivedAtMs')));
  assert.strictEqual(snap.get('schemaVersion'), 1);
  const serialized = JSON.stringify(snap.data());
  assert.ok(!/host|domain|url/i.test(serialized), 'event row must not carry host-shaped fields');
});
