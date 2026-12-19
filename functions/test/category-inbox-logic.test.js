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
  visibleCategoriesForPair,
  protectionVisibleForPair,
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
  assert.strictEqual(validateEvent(goodEvent({ schemaVersion: 3 }), INSTALL, NOW).reason, 'SCHEMA_MISMATCH');
  assert.strictEqual(validateEvent(goodEvent({ taxonomyVersion: 2 }), INSTALL, NOW).reason, 'TAXONOMY_MISMATCH');
  assert.strictEqual(validateEvent(goodEvent({ categoryId: 99 }), INSTALL, NOW).reason, 'INVALID_CATEGORY');
  assert.strictEqual(validateEvent(goodEvent({ blockedDnsRequestCount: 0 }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({ blockedDnsRequestCount: 5_000_001 }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({ blockedDnsRequestCount: 1.5 }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({ lastObservedAt: 1 }), INSTALL, NOW).reason, 'INVALID_TIMES');
  assert.strictEqual(validateEvent(null, INSTALL, NOW).reason, 'INVALID_EVENT');
});

test('schema 2 events count distinct blocked websites; schema 1 stays request-basis (owner 2026-12-15)', () => {
  const v2 = validateEvent(goodEvent({
    schemaVersion: 2, blockedDnsRequestCount: undefined, blockedWebsiteCount: 5,
  }), INSTALL, NOW);
  assert.strictEqual(v2.ok, true);
  assert.strictEqual(v2.event.countBasis, 'websites');
  assert.strictEqual(v2.event.blockedWebsiteCount, 5);
  assert.strictEqual(v2.event.blockedDnsRequestCount, undefined);

  const v1 = validateEvent(goodEvent(), INSTALL, NOW);
  assert.strictEqual(v1.ok, true);
  assert.strictEqual(v1.event.countBasis, 'requests');
  assert.strictEqual(v1.event.blockedDnsRequestCount, 5);
});

test('one event, one basis: a wrong-basis count field is refused, never mixed', () => {
  // Schema 2 still carrying the legacy request field (the base fixture supplies it).
  assert.strictEqual(validateEvent(goodEvent({ schemaVersion: 2 }), INSTALL, NOW).reason, 'SCHEMA_MISMATCH');
  // Schema 1 smuggling a website count.
  assert.strictEqual(validateEvent(goodEvent({ blockedWebsiteCount: 5 }), INSTALL, NOW).reason, 'SCHEMA_MISMATCH');
  // Schema 2 without a website count.
  assert.strictEqual(validateEvent(goodEvent({
    schemaVersion: 2, blockedDnsRequestCount: undefined,
  }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
  assert.strictEqual(validateEvent(goodEvent({
    schemaVersion: 2, blockedDnsRequestCount: undefined, blockedWebsiteCount: 0,
  }), INSTALL, NOW).reason, 'COUNT_OUT_OF_BOUNDS');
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
    categoryRecipientsProvided: false, categoryRecipients: {},
    protectionPairIdsProvided: false, protectionPairIds: [],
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

test('consent recipients: pair lists normalized; malformed or duplicate entries refused', () => {
  const ok = validateConsentInput({
    categories: [{ categoryId: 2, shareWithPartner: true }],
    ageVerified: true,
    consentVersion: 1,
    categoryRecipients: [
      { categoryId: 2, pairIds: ['pair-b', 'pair-a', 'pair-a'] },
      { categoryId: 4, pairIds: [] },
    ],
    protectionPairIds: ['pair-b', 'pair-a'],
  });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.categoryRecipientsProvided, true);
  assert.deepStrictEqual(ok.categoryRecipients, { 2: ['pair-a', 'pair-b'] });
  assert.strictEqual(ok.protectionPairIdsProvided, true);
  assert.deepStrictEqual(ok.protectionPairIds, ['pair-a', 'pair-b']);

  // Explicit empty lists mean "nobody assigned" and are preserved as provided.
  const nobody = validateConsentInput({
    categories: [{ categoryId: 2, shareWithPartner: true }],
    ageVerified: true, consentVersion: 1, categoryRecipients: [], protectionPairIds: [],
  });
  assert.strictEqual(nobody.categoryRecipientsProvided, true);
  assert.deepStrictEqual(nobody.categoryRecipients, {});
  assert.strictEqual(nobody.protectionPairIdsProvided, true);
  assert.deepStrictEqual(nobody.protectionPairIds, []);

  const base = { categories: [], ageVerified: false, consentVersion: 1 };
  assert.strictEqual(validateConsentInput({ ...base, categoryRecipients: 'all' }).reason, 'INVALID_RECIPIENTS');
  assert.strictEqual(validateConsentInput({
    ...base, categoryRecipients: [{ categoryId: 2, pairIds: [''] }],
  }).reason, 'INVALID_RECIPIENTS');
  assert.strictEqual(validateConsentInput({
    ...base, categoryRecipients: [{ categoryId: 2, pairIds: 'pair-a' }],
  }).reason, 'INVALID_RECIPIENTS');
  assert.strictEqual(validateConsentInput({
    ...base, categoryRecipients: [{ categoryId: 99, pairIds: ['pair-a'] }],
  }).reason, 'INVALID_RECIPIENTS');
  assert.strictEqual(validateConsentInput({
    ...base,
    categoryRecipients: [
      { categoryId: 2, pairIds: ['pair-a'] }, { categoryId: 2, pairIds: ['pair-b'] },
    ],
  }).reason, 'INVALID_RECIPIENTS');
  assert.strictEqual(validateConsentInput({ ...base, protectionPairIds: [7] }).reason, 'INVALID_RECIPIENTS');
});

test('partner visibility: legacy consent reaches every partner; recipient map scopes per pair', () => {
  const legacy = { shared: [2, 4], protectionSharing: true };
  assert.deepStrictEqual([...visibleCategoriesForPair(legacy, 'pair-x')].sort((a, b) => a - b), [2, 4]);
  assert.strictEqual(protectionVisibleForPair(legacy, 'pair-x'), true);

  const scoped = {
    shared: [2, 4],
    protectionSharing: true,
    categoryRecipients: { 2: ['pair-arsene'], 4: [] },
    protectionPairIds: ['pair-arsene'],
  };
  assert.deepStrictEqual([...visibleCategoriesForPair(scoped, 'pair-arsene')], [2]);
  assert.deepStrictEqual([...visibleCategoriesForPair(scoped, 'pair-alpha')], []);
  assert.strictEqual(protectionVisibleForPair(scoped, 'pair-arsene'), true);
  assert.strictEqual(protectionVisibleForPair(scoped, 'pair-alpha'), false);

  // Shared category with no recipient entry reaches nobody; revocation beats the map.
  assert.strictEqual(visibleCategoriesForPair({ shared: [2], categoryRecipients: {} }, 'pair-arsene').has(2), false);
  assert.deepStrictEqual(
    [...visibleCategoriesForPair({ shared: [], categoryRecipients: { 2: ['pair-arsene'] } }, 'pair-arsene')],
    [],
  );
  assert.strictEqual(
    protectionVisibleForPair({ protectionSharing: false, protectionPairIds: ['pair-arsene'] }, 'pair-arsene'),
    false,
  );
  assert.strictEqual(
    protectionVisibleForPair({ protectionSharing: true, protectionPairIds: [] }, 'pair-arsene'),
    false,
  );
  assert.strictEqual(protectionVisibleForPair(null, 'pair-arsene'), false);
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

  // Owner report 2026-12-19: routing pairId rides along, still no content.
  const routed = buildCategoryWakeData('8b1d0a52-4a1c-4d0e-9a3e-12d34f56a789', 'pair-alice-bob');
  assert.deepStrictEqual(Object.keys(routed).sort(), ['id', 'pairId', 'type', 'v']);
  assert.strictEqual(routed.pairId, 'pair-alice-bob');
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

  // Owner report 2026-12-19: routing pairId rides along on sharing wakes too.
  const routed = buildSharingWakeData('id-d', true, 'CATEGORY', [2], 'pair-alice-bob');
  assert.strictEqual(routed.pairId, 'pair-alice-bob');

  // Old two-argument calls stay interpretable: category scope, no ids, generic copy.
  const legacy = buildSharingWakeData('id-19', true);
  assert.strictEqual(legacy.scope, 'CATEGORY');
  assert.ok(!('categoryIds' in legacy));
  assert.ok(!('pairId' in legacy));
});

test('all six shareable categories are exactly the taxonomy non-verification set', () => {
  assert.deepStrictEqual(SHAREABLE_CATEGORIES, [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(RESULT.DUPLICATE, 'DUPLICATE');
});
