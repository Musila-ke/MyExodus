'use strict';
// Domain-intel plan §4.10-§4.12 / §8.13-§8.14: pure-logic suite for the category
// accountability inbox. No emulator — runs under plain `npm test`.

const { test } = require('node:test');
const assert = require('node:assert');

const {
  RESULT,
  THRESHOLD,
  SHAREABLE_CATEGORIES,
  eventIdOf,
  digestDocId,
  aggregateDocId,
  validateEvent,
  validateConsentInput,
  sharedCategoriesOf,
  visibleDigestCategories,
  buildCategoryWakeData,
  buildSharingWakeData,
  isUtcDate,
  daysSinceUtcDate,
} = require('../category-inbox-logic');

const NOW = Date.UTC(2026, 9, 20, 12, 0, 0); // 2026-10-20T12:00Z
const INSTALL = 'fid-abcdefgh12';

function goodEvent(overrides = {}) {
  return {
    categoryId: 2,
    taxonomyVersion: 1,
    schemaVersion: 1,
    utcDate: '2026-10-19',
    blockedDnsRequestCount: 5,
    firstObservedAt: Date.UTC(2026, 9, 19, 6, 0, 0),
    lastObservedAt: Date.UTC(2026, 9, 19, 18, 0, 0),
    policyGeneration: 3,
    datasetSequence: 1,
    appVersion: '1.1.55',
    submittedAt: Date.UTC(2026, 9, 20, 1, 0, 0),
    ...overrides,
  };
}

test('eventId is exactly deviceInstallationId + categoryId + utcDate (§4.10)', () => {
  assert.strictEqual(eventIdOf(INSTALL, 2, '2026-10-19'), 'fid-abcdefgh12_2_2026-10-19');
});

test('ids: one aggregate per uid/category/day, one digest per subject/partner/day', () => {
  assert.strictEqual(aggregateDocId('u1', 3, '2026-10-19'), 'u1_3_2026-10-19');
  assert.strictEqual(digestDocId('u1', 'p1', '2026-10-19'), 'u1_p1_2026-10-19');
  assert.notStrictEqual(digestDocId('u1', 'p1', '2026-10-19'), digestDocId('u1', 'p2', '2026-10-19'));
});

test('utcDate helpers reject impossible dates and count whole days', () => {
  assert.strictEqual(isUtcDate('2026-10-19'), true);
  assert.strictEqual(isUtcDate('2026-02-30'), false);
  assert.strictEqual(isUtcDate('2026-1-1'), false);
  assert.strictEqual(isUtcDate('19-10-2026'), false);
  assert.strictEqual(daysSinceUtcDate('2026-10-19', NOW), 1);
  assert.strictEqual(daysSinceUtcDate('2026-10-20', NOW), 0);
});

test('valid closed-day event accepted; plan eventId verified when supplied', () => {
  const result = validateEvent(goodEvent(), INSTALL, NOW);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.event.eventId, 'fid-abcdefgh12_2_2026-10-19');
  assert.strictEqual(result.event.clockSuspicious, false);
  assert.strictEqual(validateEvent(goodEvent({ eventId: result.event.eventId }), INSTALL, NOW).ok, true);
  assert.deepStrictEqual(
    (({ ok, reason }) => ({ ok, reason }))(
      validateEvent(goodEvent({ eventId: 'someone_elses_event' }), INSTALL, NOW),
    ),
    { ok: false, reason: 'EVENT_ID_MISMATCH' },
  );
});

test('only closed UTC days: today and future days are refused', () => {
  assert.strictEqual(validateEvent(goodEvent({ utcDate: '2026-10-20' }), INSTALL, NOW).reason, 'DAY_NOT_CLOSED');
  assert.strictEqual(validateEvent(goodEvent({ utcDate: '2026-10-21' }), INSTALL, NOW).reason, 'DAY_NOT_CLOSED');
});

test('30-day retention window: day 30 accepted, day 31 refused (§8.13)', () => {
  assert.strictEqual(validateEvent(goodEvent({ utcDate: '2026-09-20' }), INSTALL, NOW).ok, true);
  assert.strictEqual(validateEvent(goodEvent({ utcDate: '2026-09-19' }), INSTALL, NOW).reason, 'RETENTION_EXPIRED');
});

test('schema, taxonomy, category and count bounds are enforced', () => {
  assert.strictEqual(validateEvent(goodEvent({ schemaVersion: 2 }), INSTALL, NOW).reason, 'SCHEMA_MISMATCH');
  assert.strictEqual(validateEvent(goodEvent({ taxonomyVersion: 2 }), INSTALL, NOW).reason, 'TAXONOMY_MISMATCH');
  assert.strictEqual(validateEvent(goodEvent({ categoryId: 99 }), INSTALL, NOW).reason, 'INVALID_CATEGORY');
  assert.strictEqual(validateEvent(goodEvent({ blockedDnsRequestCount: 0 }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({ blockedDnsRequestCount: 5_000_001 }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({ blockedDnsRequestCount: 1.5 }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({ lastObservedAt: 1 }), INSTALL, NOW).reason, 'INVALID_TIMES');
  assert.strictEqual(validateEvent(null, INSTALL, NOW).reason, 'INVALID_EVENT');
});

test('clock anomalies are flagged, never used to rewrite the event date', () => {
  const futureSubmit = validateEvent(
    goodEvent({ submittedAt: NOW + 60 * 60 * 1000 }), INSTALL, NOW,
  );
  assert.strictEqual(futureSubmit.ok, true);
  assert.strictEqual(futureSubmit.event.clockSuspicious, true);
  assert.strictEqual(futureSubmit.event.utcDate, '2026-10-19');

  // Observed blocks ending more than 10 minutes AFTER submission means one of the two
  // client clocks lied — flag it, keep the date.
  const observedAfterSubmit = validateEvent(
    goodEvent({ submittedAt: Date.UTC(2026, 9, 19, 17, 0, 0) }), INSTALL, NOW,
  );
  assert.strictEqual(observedAfterSubmit.event.clockSuspicious, true);
});

test('consent sync: explicit booleans, no duplicates, sorted shared set', () => {
  const ok = validateConsentInput({
    categories: [
      { categoryId: 4, shareWithPartner: true },
      { categoryId: 1, shareWithPartner: false },
      { categoryId: 2, shareWithPartner: true },
    ],
    ageVerified: true,
    consentVersion: 1,
  });
  assert.deepStrictEqual(ok, {
    ok: true, shared: [2, 4], ageVerified: true, consentVersion: 1,
    protectionSharing: false, protectionSharingProvided: false,
  });

  assert.strictEqual(validateConsentInput({
    categories: [{ categoryId: 1, shareWithPartner: 'yes' }], ageVerified: true, consentVersion: 1,
  }).reason, 'INVALID_CATEGORIES');
  assert.strictEqual(validateConsentInput({
    categories: [{ categoryId: 1, shareWithPartner: true }, { categoryId: 1, shareWithPartner: false }],
    ageVerified: true, consentVersion: 1,
  }).reason, 'DUPLICATE_CATEGORY');
  assert.strictEqual(validateConsentInput({
    categories: [{ categoryId: 7, shareWithPartner: true }], ageVerified: true, consentVersion: 1,
  }).reason, 'INVALID_CATEGORIES');
  assert.strictEqual(validateConsentInput({
    categories: [], ageVerified: true, consentVersion: 0,
  }).reason, 'INVALID_CONSENT_VERSION');
});

test('18+ gate: sharing ADULT or BETTING requires the age attestation (FR-01)', () => {
  for (const categoryId of [2, 3]) {
    assert.strictEqual(validateConsentInput({
      categories: [{ categoryId, shareWithPartner: true }], ageVerified: false, consentVersion: 1,
    }).reason, 'AGE_VERIFICATION_REQUIRED');
    assert.strictEqual(validateConsentInput({
      categories: [{ categoryId, shareWithPartner: true }], ageVerified: true, consentVersion: 1,
    }).ok, true);
  }
  // Non-gated categories never need the attestation.
  assert.strictEqual(validateConsentInput({
    categories: [{ categoryId: 4, shareWithPartner: true }], ageVerified: false, consentVersion: 1,
  }).ok, true);
});

test('FR-17: optional protectionSharing flag; omitted means "not provided", not false', () => {
  const base = { categories: [], ageVerified: false, consentVersion: 1 };
  const omitted = validateConsentInput({ ...base });
  assert.strictEqual(omitted.ok, true);
  assert.strictEqual(omitted.protectionSharing, false);
  assert.strictEqual(omitted.protectionSharingProvided, false);

  const enabled = validateConsentInput({ ...base, protectionSharing: true });
  assert.strictEqual(enabled.protectionSharing, true);
  assert.strictEqual(enabled.protectionSharingProvided, true);

  const revoked = validateConsentInput({ ...base, protectionSharing: false });
  assert.strictEqual(revoked.protectionSharing, false);
  assert.strictEqual(revoked.protectionSharingProvided, true);

  assert.strictEqual(validateConsentInput({
    ...base, protectionSharing: 'yes',
  }).reason, 'INVALID_PROTECTION_FLAG');
});

test('sharedCategoriesOf drops non-shareable values from stored consent', () => {
  assert.deepStrictEqual([...sharedCategoriesOf({ shared: [1, 2, 99, 'x', null] })], [1, 2]);
  assert.deepStrictEqual([...sharedCategoriesOf(null)], []);
  assert.deepStrictEqual([...sharedCategoriesOf({})], []);
});

test('partner-visible categories: shared AND at/above the threshold (§8.14)', () => {
  const shared = new Set([2, 3]);
  assert.deepStrictEqual(
    visibleDigestCategories({ 2: 7, 3: 2, 4: 9 }, shared),
    { 2: 7 },
  );
  assert.deepStrictEqual(visibleDigestCategories({ 2: THRESHOLD }, shared), { 2: THRESHOLD });
  assert.deepStrictEqual(visibleDigestCategories({ 2: THRESHOLD - 1 }, shared), {});
  assert.deepStrictEqual(visibleDigestCategories({}, shared), {});
});

test('wake payload is only the generic marker plus an opaque id (§8.14/AR-07)', () => {
  const data = buildCategoryWakeData('8b1d0a52-4a1c-4d0e-9a3e-12d34f56a789');
  assert.deepStrictEqual(Object.keys(data).sort(), ['id', 'type', 'v']);
  assert.strictEqual(data.type, 'PARTNER_CATEGORY_DIGEST');
  assert.strictEqual(data.v, '1');
  assert.ok(!('categoryId' in data) && !('count' in data) && !('subjectUid' in data));
});

test('sharing wake payload names the scope and ids, never names or uid (owner 2026-12-12)', () => {
  const on = buildSharingWakeData('8b1d0a52-4a1c-4d0e-9a3e-12d34f56a789', true, 'CATEGORY', [2]);
  assert.deepStrictEqual(Object.keys(on).sort(), ['categoryIds', 'change', 'id', 'scope', 'type', 'v']);
  assert.strictEqual(on.type, 'PARTNER_SHARING_UPDATE');
  assert.strictEqual(on.v, '1');
  assert.strictEqual(on.change, 'ON');
  assert.strictEqual(on.scope, 'CATEGORY');
  assert.strictEqual(on.categoryIds, '2');
  assert.strictEqual(buildSharingWakeData('id-b', false, 'CATEGORY', [1, 3]).categoryIds, '1,3');
  assert.ok(!('subjectUid' in on) && !('categoryNames' in on) && !('count' in on));

  const protection = buildSharingWakeData('id-c', false, 'PROTECTION', ['ignored']);
  assert.deepStrictEqual(Object.keys(protection).sort(), ['change', 'id', 'scope', 'type', 'v']);
  assert.strictEqual(protection.scope, 'PROTECTION');
  assert.strictEqual(protection.change, 'OFF');

  // Old two-argument calls stay interpretable: category scope, no ids, generic copy.
  const legacy = buildSharingWakeData('id-19', true);
  assert.strictEqual(legacy.scope, 'CATEGORY');
  assert.ok(!('categoryIds' in legacy));
});

test('all six shareable categories are exactly the taxonomy non-verification set', () => {
  assert.deepStrictEqual(SHAREABLE_CATEGORIES, [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(RESULT.DUPLICATE, 'DUPLICATE');
});
