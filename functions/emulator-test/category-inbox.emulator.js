'use strict';
// Category accountability inbox — real handlers against the Firestore emulator (domain-intel
// plan §4.10-§4.12 / §6.4 / §8.13-§8.14). Named without `.test.js` on purpose: plain
// `npm test` stays emulator-free; run with `npm run test:category-inbox`.
//
// Covers: consent mirror + audit + 18+ gate, idempotent device events, account aggregation,
// the ≥3 threshold, one digest per user/partner pair/day, live-consent and pairing
// revalidation at read and dispatch, the revocation scrub, consent-change sharing events and
// their partner wakes (owner directive 2026-12-11), safe-exit deletion, retention, and the
// generic-wake payload (no category data).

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
const { NO_RECENT_CHECK_IN } = require('../protection-heartbeat-logic');
const { createSubmitProtectionHeartbeatHandler } = require('../protection-heartbeat');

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
    'partnerSharingEvents', 'pairings', 'users', 'rate-limits', 'deletionJobs',
    'protectionStatus', 'dms_install_state', 'partnerDeviceLiveness',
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

const setConsent = (
  categories,
  { uid = ALICE, ageVerified = true, protectionSharing, categoryRecipients, protectionPairIds } = {},
) =>
  createSetCategoryConsentHandler({ db, now: () => clockMs })({
    auth: { uid },
    data: {
      categories,
      ageVerified,
      consentVersion: 1,
      ...(protectionSharing === undefined ? {} : { protectionSharing }),
      ...(categoryRecipients === undefined ? {} : { categoryRecipients }),
      ...(protectionPairIds === undefined ? {} : { protectionPairIds }),
    },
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

const eventV2 = (overrides = {}) => ({
  categoryId: 2,
  taxonomyVersion: 1,
  schemaVersion: 2,
  utcDate: DAY,
  blockedWebsiteCount: 3,
  firstObservedAt: Date.UTC(2026, 9, 19, 6, 0, 0),
  lastObservedAt: Date.UTC(2026, 9, 19, 18, 0, 0),
  policyGeneration: 2,
  datasetSequence: 1,
  appVersion: '1.1.69',
  submittedAt: Date.UTC(2026, 9, 20, 1, 0, 0),
  ...overrides,
});

const upload = (events, { uid = ALICE, installationId = ALICE_INSTALL } = {}) =>
  createSubmitCategoryEventsHandler({ db, now: () => clockMs })({
    auth: { uid },
    data: { installationId, events },
  });

const inbox = (uid = BOB, data = {}) =>
  createGetCategoryInboxHandler({ db })({ auth: { uid }, data });

const beat = (state, { uid = ALICE, installationId = ALICE_INSTALL, challenge, cause } = {}) =>
  createSubmitProtectionHeartbeatHandler({ db, now: () => clockMs })({
    auth: { uid },
    data: {
      installationId,
      state,
      ...(cause ? { cause } : {}),
      freshness: 'FRESH',
      datasetSequence: 1,
      policyGeneration: 1,
      appVersion: '1.1.86',
      pairingVersion: '',
      ...(challenge ? { challenge } : {}),
    },
  });

const protectionOutboxRows = async () =>
  (await db.collection('categoryNotifyOutbox').where('kind', '==', 'protection').get()).docs;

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
  const digestWakes = (await db.collection('categoryNotifyOutbox').get()).docs
    .filter((doc) => doc.get('kind') !== 'sharing');
  assert.strictEqual(digestWakes.length, 1);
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
  const digestWakes = (await db.collection('categoryNotifyOutbox').get()).docs
    .filter((doc) => doc.get('kind') !== 'sharing');
  assert.strictEqual(digestWakes.length, 0);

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
  assert.strictEqual(
    (await db.doc(`categoryNotifyOutbox/${digestDocId(ALICE, BOB, DAY)}`).get()).exists,
    false,
  );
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
  assert.deepStrictEqual(Object.keys(sends[0].data).sort(), ['id', 'pairId', 'type', 'v']);
  assert.strictEqual(sends[0].data.type, 'PARTNER_CATEGORY_DIGEST');
  assert.strictEqual(sends[0].data.pairId, PAIR_ID);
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

test('consent change notifies the active partner: CATEGORY_ON then CATEGORY_OFF', async () => {
  await share(2);
  let events = (await db.collection('partnerSharingEvents').get()).docs;
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].get('partnerUid'), BOB);
  assert.strictEqual(events[0].get('subjectUid'), ALICE);
  assert.strictEqual(events[0].get('pairId'), PAIR_ID);
  assert.strictEqual(events[0].get('kind'), 'CATEGORY_ON');
  assert.deepStrictEqual(events[0].get('categoryIds'), [2]);

  const onSends = [];
  const onOutcome = await dispatchOutboxEntry({
    db,
    digestId: events[0].id,
    send: async (installation, data) => onSends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(onOutcome.status, 'SENT');
  assert.strictEqual(onSends.length, 1);
  assert.strictEqual(onSends[0].installation.token, 'bob-token');
  assert.deepStrictEqual(
    Object.keys(onSends[0].data).sort(),
    ['categoryIds', 'change', 'id', 'pairId', 'scope', 'type', 'v'],
  );
  assert.strictEqual(onSends[0].data.type, 'PARTNER_SHARING_UPDATE');
  assert.strictEqual(onSends[0].data.pairId, PAIR_ID);
  assert.strictEqual(onSends[0].data.change, 'ON');
  assert.strictEqual(onSends[0].data.scope, 'CATEGORY');
  assert.strictEqual(onSends[0].data.categoryIds, '2');

  clockMs += 60_000;
  await setConsent([{ categoryId: 2, shareWithPartner: false }]);
  const pending = (await db.collection('categoryNotifyOutbox')
    .where('status', '==', 'PENDING').get()).docs;
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].get('change'), 'OFF');
  const offSends = [];
  const offOutcome = await dispatchOutboxEntry({
    db,
    digestId: pending[0].id,
    send: async (installation, data) => offSends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(offOutcome.status, 'SENT');
  assert.strictEqual(offSends[0].data.change, 'OFF');
  const kinds = (await db.collection('partnerSharingEvents').get()).docs.map((doc) => doc.get('kind'));
  assert.deepStrictEqual(kinds.sort(), ['CATEGORY_OFF', 'CATEGORY_ON']);
});

test('protection sharing toggle wakes the partner: PROTECTION_ON then PROTECTION_OFF', async () => {
  await setConsent([], { protectionSharing: true });
  let row = (await db.collection('categoryNotifyOutbox').get()).docs[0];
  assert.strictEqual(row.get('kind'), 'sharing');
  assert.strictEqual(row.get('change'), 'ON');
  const onSends = [];
  await dispatchOutboxEntry({
    db,
    digestId: row.id,
    send: async (installation, data) => onSends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(onSends[0].data.change, 'ON');
  assert.strictEqual(
    (await db.doc(`partnerSharingEvents/${row.id}`).get()).get('kind'),
    'PROTECTION_ON',
  );

  clockMs += 60_000;
  await setConsent([], { protectionSharing: false });
  row = (await db.collection('categoryNotifyOutbox')
    .where('status', '==', 'PENDING').get()).docs[0];
  assert.strictEqual(row.get('change'), 'OFF');
  const offSends = [];
  await dispatchOutboxEntry({
    db,
    digestId: row.id,
    send: async (installation, data) => offSends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(offSends[0].data.change, 'OFF');
  const eventDoc = await db.doc(`partnerSharingEvents/${row.id}`).get();
  assert.strictEqual(eventDoc.get('kind'), 'PROTECTION_OFF');
  assert.deepStrictEqual(eventDoc.get('categoryIds'), []);
});

test('sharing events target only active pairings and cancel when the pair ends', async () => {
  await db.doc('pairings/pair-alice-carol').set({ members: [ALICE, CAROL], status: 'terminated' });
  await share(2);
  const events = (await db.collection('partnerSharingEvents').get()).docs;
  assert.deepStrictEqual(events.map((doc) => doc.get('partnerUid')), [BOB]);

  const row = (await db.collection('categoryNotifyOutbox').get()).docs[0];
  await db.doc(`pairings/${PAIR_ID}`).set({ members: [ALICE, BOB], status: 'terminated' });
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: row.id,
    send: async (...args) => sends.push(args),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'CANCELLED');
  assert.strictEqual(sends.length, 0);
  const outbox = await db.doc(`categoryNotifyOutbox/${row.id}`).get();
  assert.strictEqual(outbox.get('cancelReason'), 'RELATION_REVOKED');
});

test('a no-op consent sync emits no sharing event', async () => {
  await share(2);
  clockMs += 60_000;
  await share(2);
  const kinds = (await db.collection('partnerSharingEvents').get()).docs.map((doc) => doc.get('kind'));
  assert.deepStrictEqual(kinds, ['CATEGORY_ON']);
});

test('partner inbox: live sharing state plus recent toggle changes, live pairs only', async () => {
  await setConsent([
    { categoryId: 4, shareWithPartner: true },
    { categoryId: 2, shareWithPartner: true },
  ], { protectionSharing: true });
  let result = await inbox(BOB);
  assert.deepStrictEqual(result.sharing, [
    { subjectUid: ALICE, categories: [2, 4], protectionSharing: true },
  ]);
  // First sync changes both the category set and the protection flag: one event per direction.
  assert.deepStrictEqual(
    result.sharingEvents.map((e) => e.kind).sort(),
    ['CATEGORY_ON', 'PROTECTION_ON'],
  );
  const categoryOn = result.sharingEvents.find((e) => e.kind === 'CATEGORY_ON');
  assert.deepStrictEqual(categoryOn.categoryIds, [2, 4]);

  clockMs += 60_000;
  await setConsent([{ categoryId: 4, shareWithPartner: true }], { protectionSharing: true });
  result = await inbox(BOB);
  assert.deepStrictEqual(result.sharing, [
    { subjectUid: ALICE, categories: [4], protectionSharing: true },
  ]);
  const kinds = result.sharingEvents.map((e) => e.kind);
  assert.strictEqual(kinds[0], 'CATEGORY_OFF');
  assert.deepStrictEqual(kinds.slice(1).sort(), ['CATEGORY_ON', 'PROTECTION_ON']);
  assert.deepStrictEqual(result.sharingEvents[0].categoryIds, [2]);

  await db.doc(`pairings/${PAIR_ID}`).set({ members: [ALICE, BOB], status: 'terminated' });
  result = await inbox(BOB);
  assert.deepStrictEqual(result.sharing, []);
  assert.deepStrictEqual(result.sharingEvents, []);
});

test('partner inbox scoped to the selected pairing reads only that pair', async () => {
  await db.doc('pairings/pair-carol-bob').set({ members: [CAROL, BOB], status: 'active' });
  await setConsent([{ categoryId: 2, shareWithPartner: true }], { protectionSharing: true });
  await setConsent(
    [{ categoryId: 3, shareWithPartner: true }],
    { uid: CAROL, protectionSharing: false },
  );

  let result = await inbox(BOB, { pairId: PAIR_ID });
  assert.deepStrictEqual(result.sharing, [
    { subjectUid: ALICE, categories: [2], protectionSharing: true },
  ]);
  // Alice's first sync records one event per changed toggle (category + protection).
  assert.ok(result.sharingEvents.length > 0);
  assert.deepStrictEqual([...new Set(result.sharingEvents.map((e) => e.subjectUid))], [ALICE]);

  result = await inbox(BOB, { pairId: 'pair-carol-bob' });
  assert.deepStrictEqual(result.sharing, [
    { subjectUid: CAROL, categories: [3], protectionSharing: false },
  ]);
  assert.deepStrictEqual([...new Set(result.sharingEvents.map((e) => e.subjectUid))], [CAROL]);

  // Legacy callers (no pairId) still read every active pairing.
  result = await inbox(BOB);
  assert.deepStrictEqual(result.sharing.map((state) => state.subjectUid).sort(), [ALICE, CAROL]);

  await db.doc('pairings/pair-carol-bob').set({ members: [CAROL, BOB], status: 'terminated' });
  await expectRejection(
    inbox(BOB, { pairId: 'pair-carol-bob' }), 'permission-denied', 'PAIRING_INACTIVE',
  );
});

test('protection entry carries the latest device check-in without faking a report', async () => {
  // Owner incident 2026-12-13: the partner was told the phone checked in again while the
  // reports card claimed "no recent device check-in" — the entry only knew protection
  // beats. The check-in must surface; the state must stay unknown until a real report.
  await setConsent([], { protectionSharing: true });
  const dmsCheckInMs = NOW - 5 * 60 * 1000;
  const contactCheckInMs = NOW - 60 * 1000;
  await db.doc(`dms_install_state/${ALICE}_${ALICE_INSTALL}`).set({
    uid: ALICE, install_id: ALICE_INSTALL, last_received_at_ms: dmsCheckInMs,
  });
  await db.doc(`partnerDeviceLiveness/${ALICE}:${BOB_INSTALL}`).set({
    ownerUid: ALICE, lastAcceptedContactAtMs: contactCheckInMs,
  });
  const readInbox = () =>
    createGetCategoryInboxHandler({ db, now: () => clockMs })({ auth: { uid: BOB }, data: {} });

  let result = await readInbox();
  let entry = result.protectionStatus.find((status) => status.subjectUid === ALICE);
  assert.ok(entry, 'protection entry missing');
  assert.strictEqual(entry.state, NO_RECENT_CHECK_IN);
  assert.strictEqual(entry.lastCheckInAtMs, contactCheckInMs); // newest across channels
  assert.strictEqual(entry.lastReceivedAtMs, null);

  // Only a protection heartbeat is a protection report (§4.12) — it decides the state.
  await db.doc(`protectionStatus/${ALICE}`).set({
    state: 'ACTIVE', freshness: 'FRESH', datasetSequence: 2, lastReceivedAtMs: NOW,
  });
  result = await readInbox();
  entry = result.protectionStatus.find((status) => status.subjectUid === ALICE);
  assert.strictEqual(entry.state, 'ACTIVE');
  assert.strictEqual(entry.lastCheckInAtMs, contactCheckInMs);

  // Consent off hides the whole entry, so no check-in timestamp leaks.
  await setConsent([], { protectionSharing: false });
  result = await readInbox();
  assert.strictEqual(result.protectionStatus.length, 0);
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
    'partnerSharingEvents',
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
    ['partnerSharingEvents', 'old'],
  ]) {
    await db.doc(`${collection}/old-${id}`).set({ expireAt: expired, uid: ALICE });
    await db.doc(`${collection}/fresh-${id}`).set({ expireAt: fresh, uid: ALICE });
  }
  const result = await runCategoryRetentionSweep({ db, now: () => NOW });
  assert.strictEqual(result.deleted, 6);
  for (const collection of [
    'categoryDeviceEvents', 'categoryDailyAggregates', 'partnerCategoryDigests',
    'categoryNotifyOutbox', 'categoryConsentAudit', 'partnerSharingEvents',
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
  await upload([eventV2({ blockedWebsiteCount: 5 })]);
  const snap = await db.doc(`categoryDeviceEvents/${eventDocId(ALICE, eventIdOf(ALICE_INSTALL, 2, DAY))}`).get();
  assert.strictEqual(snap.get('eventId'), eventIdOf(ALICE_INSTALL, 2, DAY));
  assert.strictEqual(snap.get('utcDate'), DAY);
  assert.ok(Number.isInteger(snap.get('receivedAtMs')));
  assert.strictEqual(snap.get('schemaVersion'), 2);
  assert.strictEqual(snap.get('blockedWebsiteCount'), 5);
  assert.strictEqual(snap.get('countBasis'), 'websites');
  const serialized = JSON.stringify(snap.data());
  assert.ok(!/host|domain|url/i.test(serialized), 'event row must not carry host-shaped fields');
});

test('schema 2: digest, aggregate and inbox carry the website basis (owner 2026-12-15)', async () => {
  await share(2);
  const first = await upload([eventV2({ blockedWebsiteCount: 5 })]);
  assert.strictEqual(first.results[0].code, 'ACCEPTED');
  assert.strictEqual(first.digestsCreated, 1);
  const aggregate = await db.doc(`categoryDailyAggregates/${aggregateDocId(ALICE, 2, DAY)}`).get();
  assert.strictEqual(aggregate.get('count'), 5);
  assert.strictEqual(aggregate.get('websiteCount'), 5);
  assert.strictEqual(aggregate.get('requestCount'), 0);
  assert.strictEqual(aggregate.get('countBasis'), 'websites');
  const digest = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(digest.get('categories')['2'], 5);
  assert.strictEqual(digest.get('categoryBasis')['2'], 'websites');
  const result = await inbox(BOB);
  assert.strictEqual(result.digests[0].countBasis, 'websites');
  assert.deepStrictEqual(result.digests[0].categories, [{ categoryId: 2, count: 5 }]);
});

test('legacy schema 1 days keep the request basis in digest and inbox', async () => {
  await share(2);
  await upload([event({ blockedDnsRequestCount: 4 })]);
  const result = await inbox(BOB);
  assert.strictEqual(result.digests[0].countBasis, 'requests');
  const digest = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(digest.get('categoryBasis')['2'], 'requests');
});

test('mixed-basis day stays conservatively labelled requests, never mislabelled websites', async () => {
  await share(2);
  await upload([event({ blockedDnsRequestCount: 3 })]);
  await upload([eventV2({ blockedWebsiteCount: 2 })], { installationId: ALICE_INSTALL_2 });
  const aggregate = await db.doc(`categoryDailyAggregates/${aggregateDocId(ALICE, 2, DAY)}`).get();
  assert.strictEqual(aggregate.get('count'), 5);
  assert.strictEqual(aggregate.get('websiteCount'), 2);
  assert.strictEqual(aggregate.get('requestCount'), 3);
  assert.strictEqual(aggregate.get('countBasis'), 'requests');
  const result = await inbox(BOB);
  assert.strictEqual(result.digests[0].countBasis, 'requests');
  assert.deepStrictEqual(result.digests[0].categories, [{ categoryId: 2, count: 5 }]);
});

test('consent recipients stored per pairing; omitted fields preserve the stored mapping', async () => {
  await share(2);
  await setConsent([{ categoryId: 2, shareWithPartner: true }], {
    categoryRecipients: [{ categoryId: 2, pairIds: [PAIR_ID] }],
    protectionPairIds: [PAIR_ID],
  });
  let consent = await db.doc(`categorySharingConsent/${ALICE}`).get();
  assert.deepStrictEqual(consent.get('categoryRecipients'), { 2: [PAIR_ID] });
  assert.deepStrictEqual(consent.get('protectionPairIds'), [PAIR_ID]);

  // A legacy client sync (no recipient fields) keeps the stored mapping while flags sync.
  clockMs += 60_000;
  await setConsent([
    { categoryId: 2, shareWithPartner: true },
    { categoryId: 4, shareWithPartner: true },
  ]);
  consent = await db.doc(`categorySharingConsent/${ALICE}`).get();
  assert.deepStrictEqual(consent.get('categoryRecipients'), { 2: [PAIR_ID] });
  assert.deepStrictEqual(consent.get('protectionPairIds'), [PAIR_ID]);
  assert.deepStrictEqual(consent.get('shared'), [2, 4]);
});

test('recipient scoping: digests, sharing state, events and protection reach only assigned partners', async () => {
  const CAROL_PAIR = 'pair-alice-carol';
  await db.doc(`pairings/${CAROL_PAIR}`).set({ members: [ALICE, CAROL], status: 'active' });
  await setConsent([
    { categoryId: 2, shareWithPartner: true },
    { categoryId: 4, shareWithPartner: true },
  ], {
    protectionSharing: true,
    categoryRecipients: [
      { categoryId: 2, pairIds: [PAIR_ID] },
      { categoryId: 4, pairIds: [CAROL_PAIR] },
    ],
    protectionPairIds: [PAIR_ID],
  });
  await upload([eventV2({ categoryId: 2, blockedWebsiteCount: 3 })]);
  await upload([eventV2({ categoryId: 4, blockedWebsiteCount: 4 })]);

  const bobInbox = await inbox(BOB);
  assert.strictEqual(bobInbox.digests.length, 1);
  assert.deepStrictEqual(bobInbox.digests[0].categories, [{ categoryId: 2, count: 3 }]);
  assert.deepStrictEqual(bobInbox.sharing, [
    { subjectUid: ALICE, categories: [2], protectionSharing: true },
  ]);

  const carolInbox = await inbox(CAROL);
  assert.strictEqual(carolInbox.digests.length, 1);
  assert.deepStrictEqual(carolInbox.digests[0].categories, [{ categoryId: 4, count: 4 }]);
  assert.deepStrictEqual(carolInbox.sharing, [
    { subjectUid: ALICE, categories: [4], protectionSharing: false },
  ]);

  // Protection status: only Bob's pairing is assigned any website rule.
  await db.doc(`protectionStatus/${ALICE}`).set({
    state: 'ACTIVE', freshness: 'FRESH', datasetSequence: 2, lastReceivedAtMs: clockMs,
  });
  assert.strictEqual((await inbox(BOB)).protectionStatus.length, 1);
  assert.strictEqual((await inbox(CAROL)).protectionStatus.length, 0);

  // Sharing events: Adult ON and PROTECTION_ON only to Bob; the other category only to Carol.
  const eventRows = (await db.collection('partnerSharingEvents').get()).docs.map((doc) => ({
    partnerUid: doc.get('partnerUid'),
    label: `${doc.get('kind')}:${(doc.get('categoryIds') || []).join(',')}`,
  }));
  assert.deepStrictEqual(
    eventRows.filter((e) => e.partnerUid === BOB).map((e) => e.label).sort(),
    ['CATEGORY_ON:2', 'PROTECTION_ON:'],
  );
  assert.deepStrictEqual(
    eventRows.filter((e) => e.partnerUid === CAROL).map((e) => e.label).sort(),
    ['CATEGORY_ON:4'],
  );
});

test('rule reassignment silently scrubs the losing partner digest, with no CATEGORY_OFF leak', async () => {
  const CAROL_PAIR = 'pair-alice-carol';
  await db.doc(`pairings/${CAROL_PAIR}`).set({ members: [ALICE, CAROL], status: 'active' });
  await setConsent([{ categoryId: 2, shareWithPartner: true }], {
    protectionSharing: true,
    categoryRecipients: [{ categoryId: 2, pairIds: [PAIR_ID, CAROL_PAIR] }],
    protectionPairIds: [PAIR_ID, CAROL_PAIR],
  });
  await upload([eventV2({ blockedWebsiteCount: 4 })]);
  assert.strictEqual((await inbox(CAROL)).digests.length, 1);

  // Adult reassigned to Bob only (Carol removed from every Adult rule); consent still shared.
  clockMs += 60_000;
  await setConsent([{ categoryId: 2, shareWithPartner: true }], {
    protectionSharing: true,
    categoryRecipients: [{ categoryId: 2, pairIds: [PAIR_ID] }],
    protectionPairIds: [PAIR_ID],
  });
  assert.deepStrictEqual((await inbox(CAROL)).digests, []);
  assert.strictEqual(
    (await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, CAROL, DAY)}`).get()).exists,
    false,
  );
  assert.strictEqual(
    (await db.doc(`categoryNotifyOutbox/${digestDocId(ALICE, CAROL, DAY)}`).get()).exists,
    false,
  );
  assert.strictEqual((await inbox(BOB)).digests.length, 1);
  // Carol's protection visibility flipped too, but a rule reassignment is silent for both
  // scopes: no PROTECTION_OFF wake, and her earlier CATEGORY_ON/PROTECTION_ON events are
  // scrubbed with the digest so her history stops naming the categories she lost.
  const carolEvents = (await db.collection('partnerSharingEvents').get()).docs
    .filter((doc) => doc.get('partnerUid') === CAROL);
  assert.strictEqual(carolEvents.length, 0);
  const carolInbox = await inbox(CAROL);
  assert.deepStrictEqual(carolInbox.sharingEvents, []);
  assert.strictEqual(carolInbox.sharing[0].protectionSharing, false);
  assert.deepStrictEqual(carolInbox.sharing[0].categories, []);
  // Bob's events survive: he still sees the category and protection.
  const bobKinds = (await db.collection('partnerSharingEvents').get()).docs
    .filter((doc) => doc.get('partnerUid') === BOB)
    .map((doc) => doc.get('kind'))
    .sort();
  assert.deepStrictEqual(bobKinds, ['CATEGORY_ON', 'PROTECTION_ON']);
});

test('explicit protection toggle with a recipient map wakes only assigned pairs', async () => {
  const CAROL_PAIR = 'pair-alice-carol';
  await db.doc(`pairings/${CAROL_PAIR}`).set({ members: [ALICE, CAROL], status: 'active' });
  const consentArgs = {
    protectionSharing: true,
    categoryRecipients: [{ categoryId: 2, pairIds: [PAIR_ID] }],
    protectionPairIds: [PAIR_ID],
  };
  await setConsent([{ categoryId: 2, shareWithPartner: true }], consentArgs);
  const kindsOf = async (uid) => (await db.collection('partnerSharingEvents').get()).docs
    .filter((doc) => doc.get('partnerUid') === uid)
    .map((doc) => doc.get('kind'))
    .sort();
  assert.deepStrictEqual(await kindsOf(BOB), ['CATEGORY_ON', 'PROTECTION_ON']);
  assert.deepStrictEqual(await kindsOf(CAROL), []);

  // The owner flips the protection-sharing flag off: only the assigned pair hears it, and
  // the OFF event stays readable as revocation feedback.
  clockMs += 60_000;
  await setConsent([{ categoryId: 2, shareWithPartner: true }], {
    ...consentArgs, protectionSharing: false,
  });
  assert.deepStrictEqual(await kindsOf(BOB), ['CATEGORY_ON', 'PROTECTION_OFF', 'PROTECTION_ON']);
  assert.deepStrictEqual(await kindsOf(CAROL), []);
  const bobInbox = await inbox(BOB);
  assert.ok(bobInbox.sharingEvents.some((e) => e.kind === 'PROTECTION_OFF'));
});

test('partial re-scoping keeps visible categories, drops the basis key and cancels the pending wake', async () => {
  await setConsent([
    { categoryId: 2, shareWithPartner: true },
    { categoryId: 4, shareWithPartner: true },
  ], {
    categoryRecipients: [
      { categoryId: 2, pairIds: [PAIR_ID] },
      { categoryId: 4, pairIds: [PAIR_ID] },
    ],
  });
  await upload([eventV2({ categoryId: 2, blockedWebsiteCount: 3 })]);
  await upload([eventV2({ categoryId: 4, blockedWebsiteCount: 4 })]);
  assert.strictEqual((await inbox(BOB)).digests[0].categories.length, 2);

  clockMs += 60_000;
  await setConsent([
    { categoryId: 2, shareWithPartner: true },
    { categoryId: 4, shareWithPartner: true },
  ], {
    categoryRecipients: [{ categoryId: 4, pairIds: [PAIR_ID] }],
  });
  const result = await inbox(BOB);
  assert.deepStrictEqual(result.digests[0].categories, [{ categoryId: 4, count: 4 }]);
  assert.strictEqual(result.digests[0].countBasis, 'websites');
  const digestDoc = await db.doc(`partnerCategoryDigests/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(digestDoc.get('categoryBasis')['2'], undefined);
  assert.strictEqual(digestDoc.get('categoryBasis')['4'], 'websites');
  const outbox = await db.doc(`categoryNotifyOutbox/${digestDocId(ALICE, BOB, DAY)}`).get();
  assert.strictEqual(outbox.get('status'), 'CANCELLED');
});

test('dispatch: per-pair scoping revalidated — a reassigned partner is never woken', async () => {
  await setConsent([{ categoryId: 2, shareWithPartner: true }], {
    categoryRecipients: [{ categoryId: 2, pairIds: [PAIR_ID] }],
  });
  await upload([eventV2({ blockedWebsiteCount: 3 })]);
  // Stored consent without the pairing (e.g., a crash between consent write and scrub).
  await db.doc(`categorySharingConsent/${ALICE}`).set({
    uid: ALICE, shared: [2], ageVerified: true, protectionSharing: false,
    consentVersion: 1, categoryRecipients: {}, protectionPairIds: [],
    updatedAtMs: clockMs, expireAt: Timestamp.fromMillis(clockMs + 90 * 24 * 60 * 60 * 1000),
  });
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: digestDocId(ALICE, BOB, DAY),
    send: async (installation, data) => sends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'CANCELLED');
  assert.strictEqual(sends.length, 0);
});

// ---------------------------------------------------------------------------------------
// ADR #350: protection-state partner wake — STOPPED on transition, DEGRADED after a sustained
// episode, both riding the shared outbox pipeline.

test('protection heartbeat: STOPPED transition writes one partner wake and dispatches it', async () => {
  await setConsent([], { protectionSharing: true });
  const baseline = await beat('ACTIVE');
  assert.strictEqual(baseline.accepted, true);
  clockMs += 60_000;
  const stopped = await beat('STOPPED', { challenge: baseline.challenge });
  assert.strictEqual(stopped.accepted, true);

  const rows = await protectionOutboxRows();
  assert.strictEqual(rows.length, 1);
  const row = rows[0];
  assert.strictEqual(row.get('subjectUid'), ALICE);
  assert.strictEqual(row.get('partnerUid'), BOB);
  assert.strictEqual(row.get('pairId'), PAIR_ID);
  assert.strictEqual(row.get('state'), 'STOPPED');
  assert.strictEqual(row.get('status'), 'PENDING');
  assert.strictEqual(row.get('notificationId'), row.id);
  assert.ok(row.get('expireAt'));

  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: row.id,
    send: async (installation, data) => sends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'SENT');
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].installation.token, 'bob-token');
  assert.deepStrictEqual(
    Object.keys(sends[0].data).sort(), ['id', 'pairId', 'state', 'type', 'v'],
  );
  assert.strictEqual(sends[0].data.type, 'PARTNER_PROTECTION_UPDATE');
  assert.strictEqual(sends[0].data.state, 'STOPPED');
  assert.strictEqual(sends[0].data.pairId, PAIR_ID);

  // A repeated STOPPED beat stays silent.
  clockMs += 30 * 60_000;
  await beat('STOPPED', { challenge: baseline.challenge });
  assert.strictEqual((await protectionOutboxRows()).length, 1);
});

test('protection heartbeat: DEGRADED notifies once only after a continuous 15-minute episode', async () => {
  await setConsent([], { protectionSharing: true });
  const baseline = await beat('ACTIVE');
  clockMs += 60_000;

  const degradedAt = clockMs;
  await beat('DEGRADED', { challenge: baseline.challenge });
  assert.strictEqual((await protectionOutboxRows()).length, 0);

  clockMs = degradedAt + 10 * 60_000;
  await beat('DEGRADED', { challenge: baseline.challenge });
  assert.strictEqual((await protectionOutboxRows()).length, 0);

  clockMs = degradedAt + 16 * 60_000;
  await beat('DEGRADED', { challenge: baseline.challenge, cause: 'DNS_UPSTREAM_UNREACHABLE' });
  const rows = await protectionOutboxRows();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].get('state'), 'DEGRADED');
  // ADR #355: the closed cause rides the outbox row, the status row and the wake payload.
  assert.strictEqual(rows[0].get('cause'), 'DNS_UPSTREAM_UNREACHABLE');
  assert.strictEqual(
    (await db.doc(`protectionStatus/${ALICE}`).get()).get('cause'), 'DNS_UPSTREAM_UNREACHABLE',
  );
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: rows[0].id,
    send: async (installation, data) => sends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'SENT');
  assert.strictEqual(sends[0].data.state, 'DEGRADED');
  assert.strictEqual(sends[0].data.cause, 'DNS_UPSTREAM_UNREACHABLE');

  // Same episode: no second wake on later beats.
  clockMs += 30 * 60_000;
  await beat('DEGRADED', { challenge: baseline.challenge });
  assert.strictEqual((await protectionOutboxRows()).length, 1);
});

test('protection heartbeat: an announced DEGRADED episode sends one RECOVERED wake on ACTIVE', async () => {
  await setConsent([], { protectionSharing: true });
  const baseline = await beat('ACTIVE');
  clockMs += 60_000;
  await beat('DEGRADED', { challenge: baseline.challenge, cause: 'PRIVATE_DNS_ACTIVE' });
  clockMs += 16 * 60_000;
  await beat('DEGRADED', { challenge: baseline.challenge, cause: 'PRIVATE_DNS_ACTIVE' });
  const degradedRows = await protectionOutboxRows();
  assert.strictEqual(degradedRows.length, 1);
  assert.strictEqual(degradedRows[0].get('state'), 'DEGRADED');

  // Recovery: the next beat reports ACTIVE and writes exactly one RECOVERED wake, no cause.
  clockMs += 60_000;
  await beat('ACTIVE', { challenge: baseline.challenge });
  const rows = await protectionOutboxRows();
  assert.strictEqual(rows.length, 2);
  const recovered = rows.find((row) => row.get('state') === 'RECOVERED');
  assert.ok(recovered, 'RECOVERED outbox row missing');
  assert.strictEqual(recovered.get('cause'), null);
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: recovered.id,
    send: async (installation, data) => sends.push({ installation, data }),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'SENT');
  assert.strictEqual(sends[0].data.state, 'RECOVERED');
  assert.strictEqual('cause' in sends[0].data, false);

  // Subsequent ACTIVE beats stay silent.
  clockMs += 60_000;
  await beat('ACTIVE', { challenge: baseline.challenge });
  assert.strictEqual((await protectionOutboxRows()).length, 2);
});

test('protection heartbeat: a flapping DEGRADED/ACTIVE device writes no protection wake', async () => {
  await setConsent([], { protectionSharing: true });
  let reply = await beat('ACTIVE');
  for (let i = 0; i < 4; i++) {
    clockMs += 5 * 60_000;
    reply = await beat('DEGRADED', { challenge: reply.challenge });
    clockMs += 5 * 60_000;
    reply = await beat('ACTIVE', { challenge: reply.challenge });
  }
  assert.strictEqual((await protectionOutboxRows()).length, 0);
});

test('protection wake: unassigned partner hears nothing; revoked consent cancels at dispatch', async () => {
  await setConsent([], { protectionSharing: true, protectionPairIds: [] });
  let reply = await beat('ACTIVE');
  clockMs += 60_000;
  await beat('STOPPED', { challenge: reply.challenge });
  assert.strictEqual((await protectionOutboxRows()).length, 0);

  // Assigned again: the next STOPPED transition writes the row, then consent is revoked.
  clockMs += 60_000;
  await setConsent([], { protectionSharing: true, protectionPairIds: [PAIR_ID] });
  clockMs += 60_000;
  reply = await beat('ACTIVE', { challenge: reply.challenge });
  clockMs += 60_000;
  await beat('STOPPED', { challenge: reply.challenge });
  const rows = await protectionOutboxRows();
  assert.strictEqual(rows.length, 1);

  await setConsent([], { protectionSharing: false });
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: rows[0].id,
    send: async (...args) => sends.push(args),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'CANCELLED');
  assert.strictEqual(sends.length, 0);
  assert.strictEqual(
    (await db.doc(`categoryNotifyOutbox/${rows[0].id}`).get()).get('cancelReason'),
    'CONSENT_REVOKED',
  );
});

test('protection wake: an ended pair cancels the wake at dispatch', async () => {
  await setConsent([], { protectionSharing: true });
  const baseline = await beat('ACTIVE');
  clockMs += 60_000;
  await beat('STOPPED', { challenge: baseline.challenge });
  const rows = await protectionOutboxRows();
  assert.strictEqual(rows.length, 1);
  await db.doc(`pairings/${PAIR_ID}`).set({ members: [ALICE, BOB], status: 'terminated' });
  const sends = [];
  const outcome = await dispatchOutboxEntry({
    db,
    digestId: rows[0].id,
    send: async (...args) => sends.push(args),
    at: clockMs,
  });
  assert.strictEqual(outcome.status, 'CANCELLED');
  assert.strictEqual(sends.length, 0);
  assert.strictEqual(
    (await db.doc(`categoryNotifyOutbox/${rows[0].id}`).get()).get('cancelReason'),
    'RELATION_REVOKED',
  );
});
