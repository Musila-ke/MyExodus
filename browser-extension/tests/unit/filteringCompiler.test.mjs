// Step 9 unit coverage (plan §4.3, §4.4; Revision 2.1 §3):
// priority table, deterministic IDs, resource types, exact budgets, compiler behaviour,
// canonical rule model, snapshots and group deltas.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRIORITIES,
  CATEGORY_ORDER,
  BLOCK_PAGE_CATEGORIES,
  categoryPriorities,
} from '../../src/core/filtering/priorities.ts';
import {
  DNR_COMPILER_VERSION,
  CHUNK_SIZE_K,
  CANARY_RULE_ID,
  CANARY_HOST,
  CANARY_URL_FILTER,
  CANARY_RESOURCE_TYPES,
  CATEGORY_SLOT,
  CATEGORY_SLOT_SIZE,
  CATEGORY_REDIRECT_BASE,
  CATEGORY_FALLBACK_BASE,
  PERSONAL_REDIRECT_BASE,
  PERSONAL_FALLBACK_BASE,
  SAFESEARCH_REDIRECT_BASE,
  SAFESEARCH_REDIRECT_LAST,
  ALLOW_BASE,
  RULE_GROUP_IDS,
  isOwnedRuleId,
  categoryRedirectRuleId,
  categoryFallbackRuleId,
  personalRedirectRuleId,
  personalFallbackRuleId,
  safeSearchRuleId,
  allowRuleId,
  groupIdForRuleId,
} from '../../src/core/filtering/ruleIds.ts';
import {
  SAFESEARCH_RULE_TEMPLATES,
  SAFESEARCH_RULE_COUNT,
  SAFESEARCH_MAX_RULE_COUNT,
} from '../../src/core/filtering/safeSearchRules.ts';
import {
  DNR_BUDGET_LIMITS,
  FAMILY_RULE_QUOTAS,
  computeRuleBudget,
  worstCaseBudget,
} from '../../src/core/filtering/ruleBudget.ts';
import { DnrCompileError } from '../../src/core/filtering/ruleErrors.ts';
import {
  CHROMIUM_RESOURCE_TYPES,
  FIREFOX_RESOURCE_TYPES,
  resourceTypesForFamily,
  canonicalizeDnrRule,
  canonicalRulesText,
  canonicalRuleDigestHex,
  normalizeReturnedDnrRule,
  snapshotFromCompile,
  snapshotFromObserved,
  parseRuleSnapshot,
  snapshotRulesSorted,
  snapshotRuleIds,
  ruleSnapshotDigestHex,
  computeSnapshotDelta,
} from '../../src/core/filtering/ruleModel.ts';
import { compileDnrRules } from '../../src/core/filtering/ruleCompiler.ts';
import { compileRules, CHROMIUM_TYPES, canonicalDigest } from '../../step0/compile-rules.mjs';

function basePolicy(overrides = {}) {
  return {
    schemaVersion: 1,
    accountUid: 'uid-test',
    deviceId: 'device-test',
    policyEpoch: 'epoch-1',
    revision: '7',
    issuedAtUtc: '2026-12-28T00:00:00Z',
    categoryToggles: { adult: true, gambling: true, social: true },
    personalRestrictions: [],
    allowList: [],
    ...overrides,
  };
}

function baseDomains(overrides = {}) {
  return { adult: [], gambling: [], social: [], ...overrides };
}

function compile(policy, domains, extra = {}) {
  return compileDnrRules({ policy, categoryDomains: domains, family: 'chromium', ...extra });
}

function isDnrError(code) {
  return (error) => {
    assert.ok(error instanceof DnrCompileError, `expected DnrCompileError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

async function expectDnrError(code, promise) {
  await assert.rejects(promise, isDnrError(code));
}

const FIREFOX_BASE = 'moz-extension://11111111-2222-4333-4444-555555555555';

test('priority table is the single exact source (plan §4.3)', () => {
  assert.deepEqual(PRIORITIES, {
    allow: 1000,
    personalRedirect: 500,
    personalFallback: 499,
    adultRedirect: 130,
    adultFallback: 129,
    gamblingRedirect: 120,
    gamblingFallback: 119,
    socialRedirect: 110,
    socialFallback: 109,
    safeSearchRedirect: 100,
    canary: 2000,
  });
  assert.deepEqual([...CATEGORY_ORDER], ['adult', 'gambling', 'social']);
  assert.deepEqual([...BLOCK_PAGE_CATEGORIES], ['adult', 'gambling', 'social', 'personal_rule']);
  assert.deepEqual(categoryPriorities('adult'), { redirect: 130, fallback: 129 });
  assert.deepEqual(categoryPriorities('gambling'), { redirect: 120, fallback: 119 });
  assert.deepEqual(categoryPriorities('social'), { redirect: 110, fallback: 109 });
  assert.throws(() => categoryPriorities('unknown'));
});

test('rule IDs are deterministic across exact slot boundaries', () => {
  assert.equal(DNR_COMPILER_VERSION, 2);
  assert.equal(CHUNK_SIZE_K, 500);
  assert.equal(CATEGORY_SLOT_SIZE, 100000);
  assert.deepEqual({ ...CATEGORY_SLOT }, { adult: 0, gambling: 1, social: 2 });
  assert.equal(CATEGORY_REDIRECT_BASE, 100000);
  assert.equal(CATEGORY_FALLBACK_BASE, 500000);
  assert.equal(PERSONAL_REDIRECT_BASE, 1000000);
  assert.equal(PERSONAL_FALLBACK_BASE, 1001000);
  assert.equal(SAFESEARCH_REDIRECT_BASE, 1090000);
  assert.equal(SAFESEARCH_REDIRECT_LAST, 1090999);
  assert.equal(ALLOW_BASE, 1100000);

  assert.equal(categoryRedirectRuleId('adult', 0), 100000);
  assert.equal(categoryRedirectRuleId('gambling', 0), 200000);
  assert.equal(categoryRedirectRuleId('social', 0), 300000);
  assert.equal(categoryRedirectRuleId('adult', 1017), 101017);
  assert.equal(categoryRedirectRuleId('adult', 99999), 199999);
  assert.equal(categoryFallbackRuleId('adult', 0), 500000);
  assert.equal(categoryFallbackRuleId('gambling', 0), 600000);
  assert.equal(categoryFallbackRuleId('social', 0), 700000);
  assert.equal(personalRedirectRuleId(0), 1000000);
  assert.equal(personalRedirectRuleId(499), 1000499);
  assert.equal(personalFallbackRuleId(0), 1001000);
  assert.equal(personalFallbackRuleId(499), 1001499);
  assert.equal(safeSearchRuleId(0), 1090000);
  assert.equal(safeSearchRuleId(999), 1090999);
  assert.equal(allowRuleId(0), 1100000);
  assert.equal(allowRuleId(999), 1100999);
  assert.equal(CANARY_RULE_ID, 1200000);
  assert.equal(CANARY_HOST, 'myexodus-53804.web.app');
  assert.equal(CANARY_URL_FILTER, '||myexodus-53804.web.app/_mx/dnr-probe^');
  assert.deepEqual([...CANARY_RESOURCE_TYPES], ['xmlhttprequest']);

  const exhausted = [
    () => categoryRedirectRuleId('adult', 100000),
    () => categoryRedirectRuleId('adult', -1),
    () => categoryFallbackRuleId('social', 100000),
    () => personalRedirectRuleId(500),
    () => personalRedirectRuleId(-1),
    () => personalFallbackRuleId(500),
    () => safeSearchRuleId(1000),
    () => safeSearchRuleId(-1),
    () => allowRuleId(1000),
  ];
  for (const fn of exhausted) assert.throws(fn, isDnrError('rule_id_exhausted'));
  assert.throws(() => categoryRedirectRuleId('nope', 0), isDnrError('rule_invalid'));
  assert.throws(() => categoryFallbackRuleId('nope', 0), isDnrError('rule_invalid'));
});

test('owned ID ranges and group mapping', () => {
  assert.equal(isOwnedRuleId(100000), true);
  assert.equal(isOwnedRuleId(499999), true);
  assert.equal(isOwnedRuleId(500000), true);
  assert.equal(isOwnedRuleId(899999), true);
  assert.equal(isOwnedRuleId(900000), false);
  assert.equal(isOwnedRuleId(999999), false);
  assert.equal(isOwnedRuleId(400000), true);
  assert.equal(isOwnedRuleId(1000000), true);
  assert.equal(isOwnedRuleId(1001499), true);
  assert.equal(isOwnedRuleId(1001500), false);
  assert.equal(isOwnedRuleId(1090000), true);
  assert.equal(isOwnedRuleId(1090999), true);
  assert.equal(isOwnedRuleId(1091000), false);
  assert.equal(isOwnedRuleId(1100999), true);
  assert.equal(isOwnedRuleId(1101000), false);
  assert.equal(isOwnedRuleId(1200000), true);
  assert.equal(isOwnedRuleId(1200001), false);
  assert.equal(isOwnedRuleId(1.5), false);

  assert.equal(groupIdForRuleId(100000), 'category:adult');
  assert.equal(groupIdForRuleId(199999), 'category:adult');
  assert.equal(groupIdForRuleId(200000), 'category:gambling');
  assert.equal(groupIdForRuleId(300000), 'category:social');
  assert.equal(groupIdForRuleId(500000), 'category:adult');
  assert.equal(groupIdForRuleId(700000), 'category:social');
  assert.equal(groupIdForRuleId(1000000), 'personal');
  assert.equal(groupIdForRuleId(1001499), 'personal');
  assert.equal(groupIdForRuleId(1090000), 'safesearch');
  assert.equal(groupIdForRuleId(1090999), 'safesearch');
  assert.equal(groupIdForRuleId(1091000), null);
  assert.equal(groupIdForRuleId(1100000), 'allow');
  assert.equal(groupIdForRuleId(1100999), 'allow');
  assert.equal(groupIdForRuleId(1200000), 'canary');
  assert.equal(groupIdForRuleId(999999), null);
  assert.equal(groupIdForRuleId(400000), null);
  assert.equal(groupIdForRuleId(1200001), null);
  assert.equal(groupIdForRuleId(0), null);
  assert.deepEqual([...RULE_GROUP_IDS], [
    'category:adult',
    'category:gambling',
    'category:social',
    'personal',
    'safesearch',
    'allow',
    'canary',
  ]);
});

test('resource type arrays match plan §4.3 / Rev 2.1 §3 exactly', () => {
  assert.deepEqual([...CHROMIUM_RESOURCE_TYPES], [
    'main_frame',
    'sub_frame',
    'stylesheet',
    'script',
    'image',
    'font',
    'object',
    'xmlhttprequest',
    'ping',
    'csp_report',
    'media',
    'websocket',
    'webtransport',
    'webbundle',
    'other',
  ]);
  assert.equal(CHROMIUM_RESOURCE_TYPES.length, 15);
  assert.equal(FIREFOX_RESOURCE_TYPES.length, 21);
  const firefoxOnly = [
    'beacon',
    'imageset',
    'json',
    'object_subrequest',
    'speculative',
    'web_manifest',
    'xml_dtd',
    'xslt',
  ];
  const shared = CHROMIUM_RESOURCE_TYPES.filter((type) => type !== 'webtransport' && type !== 'webbundle');
  assert.deepEqual([...FIREFOX_RESOURCE_TYPES].sort(), [...shared, ...firefoxOnly].sort());
  assert.ok(Object.isFrozen(CHROMIUM_RESOURCE_TYPES));
  assert.ok(Object.isFrozen(FIREFOX_RESOURCE_TYPES));
  assert.equal(resourceTypesForFamily('chromium'), CHROMIUM_RESOURCE_TYPES);
  assert.equal(resourceTypesForFamily('firefox'), FIREFOX_RESOURCE_TYPES);
  assert.throws(() => resourceTypesForFamily('safari'), isDnrError('rule_invalid'));
});

test('budget arithmetic, exact boundaries and runtime quotas', () => {
  assert.deepEqual({ ...DNR_BUDGET_LIMITS }, {
    appTotal: 4500,
    maxPersonal: 500,
    maxAllow: 1000,
    chromiumTotal: 30000,
    chromiumUnsafe: 5000,
    firefoxTotal: 5000,
  });
  assert.deepEqual({ ...FAMILY_RULE_QUOTAS.chromium }, { maxDynamicRules: 30000, maxUnsafeDynamicRules: 5000 });
  assert.deepEqual({ ...FAMILY_RULE_QUOTAS.firefox }, { maxDynamicRules: 5000, maxUnsafeDynamicRules: null });

  const base = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 2, gambling: 1, social: 0 },
    personalCount: 3,
    allowCount: 2,
    safeSearchRuleCount: 0,
    family: 'chromium',
  });
  assert.equal(base.categoryChunks, 3);
  assert.equal(base.allowRules, 1);
  assert.equal(base.categoryRedirectRules, 3);
  assert.equal(base.categoryFallbackRules, 3);
  assert.equal(base.personalRedirectRules, 3);
  assert.equal(base.personalFallbackRules, 3);
  assert.equal(base.totalDynamicRules, 14);
  assert.equal(base.unsafeDynamicRules, 6);
  assert.equal(base.safeDynamicRules, 8);
  assert.equal(base.headroomToAppCap, 4486);
  assert.equal(base.headroomToRuntimeTotal, 4486);
  assert.equal(base.headroomToRuntimeUnsafe, 4994);
  assert.equal(base.effectiveMaxDynamicRules, 4500);
  assert.equal(base.effectiveMaxUnsafeDynamicRules, 5000);
  assert.equal(base.withinAllBudgets, true);
  assert.deepEqual(base.failures, []);

  const withSafeSearch = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 2, gambling: 1, social: 0 },
    personalCount: 3,
    allowCount: 2,
    safeSearchRuleCount: 4,
    family: 'chromium',
  });
  assert.equal(withSafeSearch.safeSearchRuleCount, 4);
  assert.equal(withSafeSearch.totalDynamicRules, 18);
  assert.equal(withSafeSearch.unsafeDynamicRules, 10);
  assert.equal(withSafeSearch.safeDynamicRules, 8);
  assert.equal(withSafeSearch.withinAllBudgets, true);

  const personalOver = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 0, gambling: 0, social: 0 },
    personalCount: 501,
    allowCount: 0,
    safeSearchRuleCount: 0,
    family: 'chromium',
  });
  assert.equal(personalOver.withinAllBudgets, false);
  assert.deepEqual(personalOver.failures, ['personal_rules_exceed_limit']);

  const allowOver = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 0, gambling: 0, social: 0 },
    personalCount: 0,
    allowCount: 1001,
    safeSearchRuleCount: 0,
    family: 'chromium',
  });
  assert.equal(allowOver.withinAllBudgets, false);
  assert.deepEqual(allowOver.failures, ['allow_rules_exceed_limit']);

  const appCap = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 2250, gambling: 0, social: 0 },
    personalCount: 0,
    allowCount: 0,
    safeSearchRuleCount: 0,
    family: 'chromium',
  });
  assert.equal(appCap.totalDynamicRules, 4501);
  assert.equal(appCap.withinAllBudgets, false);
  assert.deepEqual(appCap.failures, ['total_rules_exceed_app_cap']);

  const runtimeUnsafe = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 2, gambling: 0, social: 0 },
    personalCount: 1,
    allowCount: 0,
    safeSearchRuleCount: 0,
    family: 'chromium',
    quotas: { maxDynamicRules: 10, maxUnsafeDynamicRules: 2 },
  });
  assert.equal(runtimeUnsafe.totalDynamicRules, 7);
  assert.equal(runtimeUnsafe.unsafeDynamicRules, 3);
  assert.equal(runtimeUnsafe.effectiveMaxUnsafeDynamicRules, 2);
  assert.equal(runtimeUnsafe.withinAllBudgets, false);
  assert.deepEqual(runtimeUnsafe.failures, ['unsafe_rules_exceed_runtime_quota']);

  const runtimeTotal = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 2, gambling: 0, social: 0 },
    personalCount: 1,
    allowCount: 0,
    safeSearchRuleCount: 0,
    family: 'chromium',
    quotas: { maxDynamicRules: 5, maxUnsafeDynamicRules: null },
  });
  assert.equal(runtimeTotal.totalDynamicRules, 7);
  assert.equal(runtimeTotal.effectiveMaxDynamicRules, 5);
  assert.equal(runtimeTotal.withinAllBudgets, false);
  assert.deepEqual(runtimeTotal.failures, ['total_rules_exceed_runtime_quota']);

  const firefoxQuota = computeRuleBudget({
    k: 500,
    chunksPerCategory: { adult: 100, gambling: 0, social: 0 },
    personalCount: 0,
    allowCount: 0,
    safeSearchRuleCount: 0,
    family: 'firefox',
    quotas: { maxDynamicRules: null, maxUnsafeDynamicRules: 1 },
  });
  assert.equal(firefoxQuota.effectiveMaxUnsafeDynamicRules, null);
  assert.equal(firefoxQuota.headroomToRuntimeUnsafe, null);
  assert.equal(firefoxQuota.withinAllBudgets, true);
});

test('worst-case budget for the real catalogue stays within every limit', () => {
  const counts = { adult: 508204, gambling: 131782, social: 817 };
  for (const family of ['chromium', 'firefox']) {
    const report = worstCaseBudget(counts, family);
    assert.deepEqual(report.chunksPerCategory, { adult: 1017, gambling: 264, social: 2 });
    assert.equal(report.categoryChunks, 1283);
    assert.equal(report.safeSearchRuleCount, SAFESEARCH_MAX_RULE_COUNT);
    assert.equal(report.totalDynamicRules, 3569 + SAFESEARCH_MAX_RULE_COUNT);
    assert.equal(report.unsafeDynamicRules, 1783 + SAFESEARCH_MAX_RULE_COUNT);
    assert.equal(report.safeDynamicRules, 1786);
    assert.equal(report.headroomToAppCap, 931 - SAFESEARCH_MAX_RULE_COUNT);
    assert.equal(report.withinAllBudgets, true);
    assert.deepEqual(report.failures, []);
  }
  assert.equal(worstCaseBudget(counts, 'chromium').headroomToRuntimeUnsafe, 5000 - (1783 + SAFESEARCH_MAX_RULE_COUNT));
  assert.equal(worstCaseBudget(counts, 'firefox').headroomToRuntimeUnsafe, null);
});

test('disabled categories and empty lists compile to only the permanent canary rule', async () => {
  const report = await compile(
    basePolicy({ categoryToggles: { adult: false, gambling: false, social: false } }),
    baseDomains(),
  );
  assert.equal(report.compilerVersion, 2);
  assert.equal(report.k, 500);
  assert.equal(report.family, 'chromium');
  assert.equal(report.ruleCount, 1);
  assert.equal(report.personalActiveCount, 0);
  assert.equal(report.personalExpiredCount, 0);
  assert.equal(report.allowCount, 0);
  assert.deepEqual(report.rules.map((rule) => rule.id), [1200000]);
  assert.deepEqual(report.rules[0], {
    id: 1200000,
    priority: 2000,
    action: { type: 'block' },
    condition: {
      requestDomains: ['myexodus-53804.web.app'],
      resourceTypes: ['xmlhttprequest'],
      urlFilter: '||myexodus-53804.web.app/_mx/dnr-probe^',
    },
  });
  assert.equal(report.digestHex, await canonicalRuleDigestHex(report.rules));
  assert.deepEqual(report.groupCounts, {
    'category:adult': 0,
    'category:gambling': 0,
    'category:social': 0,
    personal: 0,
    safesearch: 0,
    allow: 0,
    canary: 1,
  });
  assert.equal(report.groups.length, 7);
});

test('disabled category ignores a non-empty dataset list and is not budgeted', async () => {
  const report = await compile(
    basePolicy({ categoryToggles: { adult: false, gambling: true, social: false } }),
    baseDomains({
      adult: ['a.example.com', 'b.example.com'],
      gambling: ['g.example.com'],
      social: ['s.example.com'],
    }),
  );
  assert.deepEqual(report.rules.map((rule) => rule.id), [200000, 600000, 1200000]);
  assert.deepEqual(report.categoryDomainCounts, { adult: 2, gambling: 1, social: 1 });
  assert.deepEqual(report.categoryChunks, { adult: 0, gambling: 1, social: 0 });
  assert.equal(report.budget.totalDynamicRules, 3);
  assert.equal(report.ruleCount, 3);
  assert.equal(report.groupCounts['category:adult'], 0);
});

test('enabled category compiles redirect + fallback with sorted deduped domains', async () => {
  const report = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false } }),
    baseDomains({ adult: ['b.example.com', 'a.example.com', 'b.example.com'] }),
  );
  assert.deepEqual(report.categoryDomainCounts, { adult: 2, gambling: 0, social: 0 });
  assert.deepEqual(report.categoryChunks, { adult: 1, gambling: 0, social: 0 });
  assert.deepEqual(report.rules.map((rule) => rule.id), [
    100000,
    500000,
    1090000,
    1090001,
    1090002,
    1090003,
    1090004,
    1200000,
  ]);
  assert.deepEqual(report.rules[0], {
    id: 100000,
    priority: 130,
    action: { type: 'redirect', redirect: { extensionPath: '/blocked.html?category=adult' } },
    condition: { requestDomains: ['a.example.com', 'b.example.com'], resourceTypes: ['main_frame'] },
  });
  assert.deepEqual(report.rules[1], {
    id: 500000,
    priority: 129,
    action: { type: 'block' },
    condition: {
      requestDomains: ['a.example.com', 'b.example.com'],
      resourceTypes: [...CHROMIUM_RESOURCE_TYPES].sort(),
    },
  });
  assert.deepEqual(report.groupCounts, {
    'category:adult': 2,
    'category:gambling': 0,
    'category:social': 0,
    personal: 0,
    safesearch: 5,
    allow: 0,
    canary: 1,
  });
  const adultGroup = report.groups.find((group) => group.groupId === 'category:adult');
  assert.equal(adultGroup.kind, 'category');
  assert.equal(adultGroup.category, 'adult');
  assert.equal(adultGroup.ruleCount, 2);
  assert.equal(adultGroup.digestHex, await canonicalRuleDigestHex(adultGroup.rules));
  const canaryGroup = report.groups.find((group) => group.groupId === 'canary');
  assert.equal(canaryGroup.kind, 'canary');
  assert.equal(canaryGroup.category, null);
});

test('category lists chunk by K=500 per plan §4.3', async () => {
  const domains = Array.from({ length: 501 }, (_, index) => `d${String(index).padStart(4, '0')}.example.com`);
  const report = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false } }),
    baseDomains({ adult: [...domains].reverse() }),
  );
  assert.deepEqual(report.rules.map((rule) => rule.id), [
    100000,
    100001,
    500000,
    500001,
    1090000,
    1090001,
    1090002,
    1090003,
    1090004,
    1200000,
  ]);
  const redirect0 = report.rules.find((rule) => rule.id === 100000);
  const redirect1 = report.rules.find((rule) => rule.id === 100001);
  const fallback1 = report.rules.find((rule) => rule.id === 500001);
  assert.equal(redirect0.condition.requestDomains.length, 500);
  assert.equal(redirect1.condition.requestDomains.length, 1);
  assert.equal(redirect0.condition.requestDomains[0], 'd0000.example.com');
  assert.equal(redirect0.condition.requestDomains[499], 'd0499.example.com');
  assert.equal(redirect1.condition.requestDomains[0], 'd0500.example.com');
  assert.equal(redirect0.priority, 130);
  assert.equal(redirect1.priority, 130);
  assert.equal(fallback1.priority, 129);
  assert.equal(fallback1.condition.requestDomains[0], 'd0500.example.com');
  assert.equal(report.categoryChunks.adult, 2);

  const exact = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false } }),
    baseDomains({ adult: domains.slice(0, 500) }),
  );
  assert.deepEqual(exact.rules.map((rule) => rule.id), [
    100000,
    500000,
    1090000,
    1090001,
    1090002,
    1090003,
    1090004,
    1200000,
  ]);
});

test('compile output is deterministic under input permutation', async () => {
  const policyA = basePolicy({
    revision: '9',
    personalRestrictions: [
      { ruleId: 'r2', domain: 'two.example.com', expiresAtUtc: null },
      { ruleId: 'r1', domain: 'one.example.com', expiresAtUtc: null },
    ],
    allowList: ['allow.example.com', 'ok.example.com', 'allow.example.com'],
  });
  const domainsA = {
    adult: ['z.example.com', 'm.example.com'],
    gambling: ['g.example.com'],
    social: ['s.example.com'],
  };
  const reportA = await compile(policyA, domainsA);
  const reportB = await compile(policyA, domainsA);
  assert.equal(reportA.digestHex, reportB.digestHex);
  assert.deepEqual(reportA.rules, reportB.rules);

  const policyPermuted = {
    ...policyA,
    personalRestrictions: [...policyA.personalRestrictions].reverse(),
    allowList: [...policyA.allowList].reverse(),
  };
  const domainsPermuted = {
    adult: [...domainsA.adult].reverse(),
    gambling: [...domainsA.gambling],
    social: [...domainsA.social],
  };
  const reportC = await compile(policyPermuted, domainsPermuted);
  assert.equal(reportA.digestHex, reportC.digestHex);
  assert.deepEqual(reportA.rules, reportC.rules);

  const personalRedirects = reportA.rules.filter((rule) => rule.id >= 1000000 && rule.id <= 1000499);
  const personalFallbacks = reportA.rules.filter((rule) => rule.id >= 1001000 && rule.id <= 1001499);
  assert.deepEqual(personalRedirects.map((rule) => rule.id), [1000000, 1000001]);
  assert.deepEqual(personalRedirects.map((rule) => rule.condition.requestDomains[0]), [
    'one.example.com',
    'two.example.com',
  ]);
  assert.deepEqual(personalRedirects[0], {
    id: 1000000,
    priority: 500,
    action: {
      type: 'redirect',
      redirect: { extensionPath: '/blocked.html?category=personal_rule&host=one.example.com' },
    },
    condition: { requestDomains: ['one.example.com'], resourceTypes: ['main_frame'] },
  });
  assert.deepEqual(personalFallbacks.map((rule) => rule.id), [1001000, 1001001]);
  for (const rule of personalFallbacks) {
    assert.equal(rule.priority, 499);
    assert.deepEqual(rule.action, { type: 'block' });
  }

  const allowRule = reportA.rules.find((rule) => rule.id === 1100000);
  assert.equal(allowRule.priority, 1000);
  assert.deepEqual(allowRule.action, { type: 'allow' });
  assert.deepEqual(allowRule.condition.requestDomains, ['allow.example.com', 'ok.example.com']);
  assert.deepEqual(allowRule.condition.resourceTypes, [...CHROMIUM_RESOURCE_TYPES].sort());
  assert.equal(reportA.allowCount, 2);
});

test('a domain in two category lists stays in both groups', async () => {
  const report = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: true, social: false } }),
    baseDomains({ adult: ['shared.example.com', 'a.example.com'], gambling: ['shared.example.com'] }),
  );
  const adultRedirect = report.rules.find((rule) => rule.id === 100000);
  const gamblingRedirect = report.rules.find((rule) => rule.id === 200000);
  assert.deepEqual(adultRedirect.condition.requestDomains, ['a.example.com', 'shared.example.com']);
  assert.deepEqual(gamblingRedirect.condition.requestDomains, ['shared.example.com']);
  assert.equal(gamblingRedirect.priority, 120);
  assert.equal(report.categoryDomainCounts.adult, 2);
  assert.equal(report.categoryDomainCounts.gambling, 1);
});

test('personal rules sort by domain then ruleId and keep duplicates as separate rules', async () => {
  const report = await compile(
    basePolicy({
      categoryToggles: { adult: false, gambling: false, social: false },
      personalRestrictions: [
        { ruleId: 'b', domain: 'same.example.com', expiresAtUtc: null },
        { ruleId: 'a', domain: 'same.example.com', expiresAtUtc: null },
        { ruleId: 'c', domain: 'aaa.example.com', expiresAtUtc: null },
      ],
    }),
    baseDomains(),
  );
  const personalRedirects = report.rules.filter((rule) => rule.id >= 1000000 && rule.id <= 1000499);
  const personalFallbacks = report.rules.filter((rule) => rule.id >= 1001000 && rule.id <= 1001499);
  assert.equal(personalRedirects.length, 3);
  assert.equal(personalFallbacks.length, 3);
  assert.deepEqual(
    personalRedirects.map((rule) => rule.condition.requestDomains),
    [['aaa.example.com'], ['same.example.com'], ['same.example.com']],
  );
  for (const rule of personalRedirects) {
    assert.equal(rule.priority, 500);
    assert.deepEqual(rule.action, {
      type: 'redirect',
      redirect: {
        extensionPath: `/blocked.html?category=personal_rule&host=${rule.condition.requestDomains[0]}`,
      },
    });
    assert.deepEqual(rule.condition.resourceTypes, ['main_frame']);
  }
  for (const rule of personalFallbacks) assert.equal(rule.priority, 499);
  assert.equal(report.personalActiveCount, 3);
  assert.equal(report.personalExpiredCount, 0);
});

test('personal rule expiry is decided only against verified server time', async () => {
  const restrictions = [
    { ruleId: 'expired', domain: 'expired.example.com', expiresAtUtc: '2026-12-28T00:00:00Z' },
    { ruleId: 'future', domain: 'future.example.com', expiresAtUtc: '2026-12-28T00:00:01Z' },
    { ruleId: 'permanent', domain: 'perm.example.com', expiresAtUtc: null },
  ];
  const toggles = { adult: false, gambling: false, social: false };
  const atMs = Date.parse('2026-12-28T00:00:00Z');
  const withTime = await compile(
    basePolicy({ categoryToggles: toggles, personalRestrictions: restrictions }),
    baseDomains(),
    { nowServerMs: atMs },
  );
  assert.equal(withTime.personalActiveCount, 2);
  assert.equal(withTime.personalExpiredCount, 1);
  const activeDomains = withTime.rules
    .filter((rule) => rule.id >= 1000000 && rule.id <= 1000499)
    .map((rule) => rule.condition.requestDomains[0]);
  assert.deepEqual(activeDomains, ['future.example.com', 'perm.example.com']);

  const noTime = await compile(
    basePolicy({ categoryToggles: toggles, personalRestrictions: restrictions }),
    baseDomains(),
    { nowServerMs: null },
  );
  assert.equal(noTime.personalActiveCount, 3);
  assert.equal(noTime.personalExpiredCount, 0);

  await expectDnrError(
    'policy_invalid',
    compile(
      basePolicy({
        categoryToggles: toggles,
        personalRestrictions: [{ ruleId: 'x', domain: 'x.example.com', expiresAtUtc: 'not-a-date' }],
      }),
      baseDomains(),
    ),
  );
  await expectDnrError(
    'rule_invalid',
    compile(basePolicy(), baseDomains(), { nowServerMs: -1 }),
  );
  await expectDnrError(
    'rule_invalid',
    compile(basePolicy(), baseDomains(), { nowServerMs: 1.5 }),
  );
});

test('allow list chunks by K with priority 1000 and full resource types', async () => {
  const domains = Array.from(
    { length: 501 },
    (_, index) => `allow${String(index).padStart(4, '0')}.example.com`,
  );
  const report = await compile(
    basePolicy({ categoryToggles: { adult: false, gambling: false, social: false }, allowList: domains }),
    baseDomains(),
  );
  assert.deepEqual(report.rules.map((rule) => rule.id), [1100000, 1100001, 1200000]);
  const first = report.rules[0];
  assert.equal(first.priority, 1000);
  assert.deepEqual(first.action, { type: 'allow' });
  assert.equal(first.condition.requestDomains.length, 500);
  assert.deepEqual(first.condition.resourceTypes, [...CHROMIUM_RESOURCE_TYPES].sort());
  assert.equal(report.rules[1].condition.requestDomains.length, 1);
  assert.equal(report.allowCount, 501);
});

test('allow list keeps parent and child domains and coexists with blocked categories', async () => {
  const report = await compile(
    basePolicy({
      categoryToggles: { adult: true, gambling: false, social: false },
      allowList: ['blocked.example.com', 'example.com', 'sub.example.com'],
    }),
    baseDomains({ adult: ['blocked.example.com', 'other.example.com'] }),
  );
  const allowRule = report.rules.find((rule) => rule.id === 1100000);
  assert.deepEqual(allowRule.condition.requestDomains, [
    'blocked.example.com',
    'example.com',
    'sub.example.com',
  ]);
  assert.ok(
    report.rules.some(
      (rule) => rule.id === 100000 && rule.condition.requestDomains.includes('blocked.example.com'),
    ),
  );
});

test('canary host and descendants are reserved across every input list', async () => {
  const canary = 'myexodus-53804.web.app';
  await expectDnrError('canary_host_reserved', compile(basePolicy(), baseDomains({ adult: [canary] })));
  await expectDnrError('canary_host_reserved', compile(basePolicy(), baseDomains({ social: [`sub.${canary}`] })));
  await expectDnrError('canary_host_reserved', compile(basePolicy({ allowList: [`x.${canary}`] }), baseDomains()));
  await expectDnrError(
    'canary_host_reserved',
    compile(
      basePolicy({ personalRestrictions: [{ ruleId: 'r', domain: canary, expiresAtUtc: null }] }),
      baseDomains(),
    ),
  );
});

test('invalid domains fail closed with the right error code', async () => {
  const badDomains = [
    'UPPER.example.com',
    '*.example.com',
    'localhost',
    '1.2.3.4',
    'a..b.com',
    '.example.com',
    'example.com.',
    'https://example.com',
    'a_b.example.com',
    '',
    'x'.repeat(254),
    '-bad.example.com',
    'bad-.example.com',
  ];
  for (const domain of badDomains) {
    await expectDnrError('dataset_invalid', compile(basePolicy(), baseDomains({ adult: [domain] })));
    await expectDnrError('policy_invalid', compile(basePolicy({ allowList: [domain] }), baseDomains()));
    await expectDnrError(
      'policy_invalid',
      compile(
        basePolicy({ personalRestrictions: [{ ruleId: 'r', domain, expiresAtUtc: null }] }),
        baseDomains(),
      ),
    );
  }
  const valid = await compile(basePolicy(), baseDomains({ adult: ['123.example.com', 'a.co'] }));
  assert.deepEqual(valid.categoryDomainCounts.adult, 2);
});

test('malformed policies and inputs fail closed', async () => {
  const mutations = [
    (policy) => ({ ...policy, schemaVersion: 2 }),
    (policy) => ({ ...policy, revision: '007' }),
    (policy) => ({ ...policy, revision: 'abc' }),
    (policy) => ({ ...policy, issuedAtUtc: '2026-12-28 00:00:00' }),
    (policy) => ({ ...policy, categoryToggles: { adult: true, gambling: true } }),
    (policy) => ({ ...policy, categoryToggles: { adult: 'yes', gambling: true, social: true } }),
    (policy) => ({ ...policy, allowList: 'not-an-array' }),
    (policy) => ({ ...policy, personalRestrictions: [{ ruleId: 'r', domain: 'x.example.com' }] }),
    (policy) => {
      const { accountUid, ...rest } = policy;
      return rest;
    },
    () => null,
  ];
  for (const mutate of mutations) {
    await expectDnrError('policy_invalid', compile(mutate(basePolicy()), baseDomains()));
  }
  await expectDnrError(
    'dataset_invalid',
    compileDnrRules({ policy: basePolicy(), categoryDomains: null, family: 'chromium' }),
  );
  await expectDnrError(
    'dataset_invalid',
    compileDnrRules({ policy: basePolicy(), categoryDomains: { adult: [], gambling: [] }, family: 'chromium' }),
  );
  await expectDnrError(
    'rule_invalid',
    compileDnrRules({ policy: basePolicy(), categoryDomains: baseDomains(), family: 'safari' }),
  );
  await expectDnrError('rule_invalid', compileDnrRules(null));
});

test('Firefox redirect rules use the absolute moz-extension URL and the 21 Firefox types', async () => {
  const report = await compileDnrRules({
    policy: basePolicy({ categoryToggles: { adult: true, gambling: false, social: false } }),
    categoryDomains: baseDomains({ adult: ['a.example.com'] }),
    family: 'firefox',
    extensionBaseUrl: `${FIREFOX_BASE}/`,
  });
  assert.equal(report.family, 'firefox');
  const redirect = report.rules.find((rule) => rule.id === 100000);
  assert.deepEqual(redirect.action, {
    type: 'redirect',
    redirect: { url: `${FIREFOX_BASE}/blocked.html?category=adult` },
  });
  assert.deepEqual(redirect.condition.resourceTypes, ['main_frame']);
  const fallback = report.rules.find((rule) => rule.id === 500000);
  assert.deepEqual(fallback.condition.resourceTypes, [...FIREFOX_RESOURCE_TYPES].sort());
  assert.ok(fallback.condition.resourceTypes.includes('beacon'));
  assert.ok(!fallback.condition.resourceTypes.includes('webtransport'));
  assert.ok(!fallback.condition.resourceTypes.includes('webbundle'));

  const badBases = [
    undefined,
    null,
    '',
    'https://example.com',
    'moz-extension://not-a-uuid',
    'moz-extension://11111111-2222-4333-4444-55555555555g',
  ];
  for (const badBase of badBases) {
    await expectDnrError(
      'redirect_base_missing',
      compileDnrRules({
        policy: basePolicy(),
        categoryDomains: baseDomains(),
        family: 'firefox',
        extensionBaseUrl: badBase,
      }),
    );
  }
});

test('Chromium ignores extensionBaseUrl and always uses extensionPath', async () => {
  const report = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false } }),
    baseDomains({ adult: ['a.example.com'] }),
    { extensionBaseUrl: 'https://ignored.example' },
  );
  const redirect = report.rules.find((rule) => rule.id === 100000);
  assert.deepEqual(redirect.action.redirect, { extensionPath: '/blocked.html?category=adult' });
  assert.equal(redirect.action.redirect.url, undefined);
});

test('compiler rejects over-budget policy with dnr_capacity_exceeded', async () => {
  const personal500 = Array.from({ length: 500 }, (_, index) => ({
    ruleId: `r${index}`,
    domain: `p${String(index).padStart(4, '0')}.example.com`,
    expiresAtUtc: null,
  }));
  const personal501 = [...personal500, { ruleId: 'r500', domain: 'p0500.example.com', expiresAtUtc: null }];
  const noCategories = { adult: false, gambling: false, social: false };
  await expectDnrError(
    'dnr_capacity_exceeded',
    compile(basePolicy({ categoryToggles: noCategories, personalRestrictions: personal501 }), baseDomains()),
  );
  const personalOk = await compile(
    basePolicy({ categoryToggles: noCategories, personalRestrictions: personal500 }),
    baseDomains(),
  );
  assert.equal(personalOk.personalActiveCount, 500);
  assert.equal(personalOk.ruleCount, 1001);

  const allow1001 = Array.from({ length: 1001 }, (_, index) => `a${String(index).padStart(4, '0')}.example.com`);
  await expectDnrError(
    'dnr_capacity_exceeded',
    compile(basePolicy({ categoryToggles: noCategories, allowList: allow1001 }), baseDomains()),
  );
  const allowOk = await compile(
    basePolicy({ categoryToggles: noCategories, allowList: allow1001.slice(0, 1000) }),
    baseDomains(),
  );
  assert.equal(allowOk.allowCount, 1000);
  assert.equal(allowOk.ruleCount, 2 + 1);

  await expectDnrError(
    'dnr_capacity_exceeded',
    compile(basePolicy(), baseDomains({ adult: ['a.example.com'] }), {
      quotas: { maxDynamicRules: 1, maxUnsafeDynamicRules: null },
    }),
  );
  await expectDnrError(
    'dnr_capacity_exceeded',
    compile(basePolicy(), baseDomains({ adult: ['a.example.com'], gambling: ['g.example.com'] }), {
      quotas: { maxDynamicRules: null, maxUnsafeDynamicRules: 1 },
    }),
  );
});

test('canonicalization is permutation-invariant and normalizes browser readback', () => {
  const rule = {
    id: 1,
    priority: 5,
    action: { type: 'redirect', redirect: { extensionPath: '/x' } },
    condition: { requestDomains: ['b.com', 'a.com'], resourceTypes: ['script', 'main_frame'] },
  };
  const canonical = canonicalizeDnrRule(rule);
  assert.deepEqual(canonical.condition.requestDomains, ['a.com', 'b.com']);
  assert.deepEqual(canonical.condition.resourceTypes, ['main_frame', 'script']);
  assert.equal(canonicalRulesText([rule]), canonicalRulesText([canonical]));
  assert.equal(
    canonicalRulesText([rule, { ...rule, id: 2 }]),
    canonicalRulesText([{ ...rule, id: 2 }, rule]),
  );

  const firefoxShape = {
    id: 100000,
    priority: 130,
    action: {
      type: 'redirect',
      redirect: { extensionPath: null, url: 'moz-extension://x/blocked.html?category=adult' },
    },
    condition: {
      requestDomains: ['a.example.com'],
      resourceTypes: ['main_frame'],
      urlFilter: null,
      extraConditionProp: true,
    },
    extraTopLevel: 'x',
  };
  assert.deepEqual(normalizeReturnedDnrRule(firefoxShape), {
    id: 100000,
    priority: 130,
    action: {
      type: 'redirect',
      redirect: { url: 'moz-extension://x/blocked.html?category=adult' },
    },
    condition: { requestDomains: ['a.example.com'], resourceTypes: ['main_frame'] },
  });

  const chromiumShape = {
    id: 100000,
    priority: 130,
    action: { type: 'redirect', redirect: { extensionPath: '/blocked.html?category=adult', url: null } },
    condition: { requestDomains: ['a.example.com'], resourceTypes: ['main_frame'] },
  };
  assert.deepEqual(normalizeReturnedDnrRule(chromiumShape).action, {
    type: 'redirect',
    redirect: { extensionPath: '/blocked.html?category=adult' },
  });

  const blockShape = {
    id: 500000,
    priority: 129,
    action: { type: 'block', redirect: null },
    condition: { requestDomains: ['a.example.com'], resourceTypes: ['main_frame'] },
  };
  assert.deepEqual(normalizeReturnedDnrRule(blockShape).action, { type: 'block' });

  const invalidShapes = [
    null,
    [],
    { id: 0, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'] } },
    { id: 1, priority: -1, action: { type: 'block' }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'] } },
    { id: 1, priority: 1, action: { type: 'nope' }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'] } },
    { id: 1, priority: 1, action: { type: 'block', redirect: { extensionPath: '/x' } }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'] } },
    { id: 1, priority: 1, action: { type: 'redirect' }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'] } },
    { id: 1, priority: 1, action: { type: 'redirect', redirect: {} }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'] } },
    { id: 1, priority: 1, action: { type: 'block' }, condition: { requestDomains: [], resourceTypes: ['main_frame'] } },
    { id: 1, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['a.com'], resourceTypes: [1] } },
    { id: 1, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'], urlFilter: '' } },
    { id: 1, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['a.com'], resourceTypes: ['main_frame'], urlFilter: 5 } },
  ];
  for (const shape of invalidShapes) {
    assert.throws(() => normalizeReturnedDnrRule(shape), isDnrError('rule_invalid'));
  }
});

test('compiler digest matches the Step 0 compiler for the same rules', async () => {
  const domains = {
    adult: ['adult-a.example.com', 'adult-b.example.com'],
    gambling: ['gamble-a.example.com'],
    social: ['social-a.example.com', 'social-b.example.com', 'social-c.example.com'],
  };
  const personalDomains = ['p1.example.com', 'p2.example.com'];
  const allowDomains = ['allow1.example.com', 'allow2.example.com'];
  const policy = basePolicy({
    revision: '42',
    personalRestrictions: personalDomains.map((domain, index) => ({
      ruleId: `rule-${index}`,
      domain,
      expiresAtUtc: null,
    })),
    allowList: allowDomains,
  });
  const report = await compile(policy, domains);
  const step0 = compileRules(
    {
      adult: [...domains.adult].sort(),
      gambling: [...domains.gambling].sort(),
      social: [...domains.social].sort(),
    },
    { personal: [...personalDomains].sort(), allow: [...allowDomains].sort() },
    500,
    CHROMIUM_TYPES,
  );
  const withoutSafeSearch = report.rules.filter(
    (rule) => groupIdForRuleId(rule.id) !== 'safesearch',
  );
  // v2 compiler: personal redirects add `&host=<domain>`; the frozen Step 0 prototype
  // predates that change, so re-target its personal redirect rules before comparing.
  const step0Rules = step0.rules.map((rule) => {
    if (groupIdForRuleId(rule.id) !== 'personal' || rule.action.type !== 'redirect') return rule;
    const redirect = rule.action.redirect;
    const base = redirect.url ?? redirect.extensionPath;
    const targeted = `${base}&host=${rule.condition.requestDomains[0]}`;
    return {
      ...rule,
      action: {
        type: 'redirect',
        redirect: redirect.url !== undefined ? { url: targeted } : { extensionPath: targeted },
      },
    };
  });
  assert.equal(withoutSafeSearch.length, step0Rules.length);
  assert.equal(canonicalDigest(withoutSafeSearch), canonicalDigest(step0Rules));
  assert.equal(canonicalRulesText(withoutSafeSearch), canonicalRulesText(step0Rules));
});

test('snapshots round-trip through compile, JSON and parse', async () => {
  const policy = basePolicy({
    categoryToggles: { adult: true, gambling: false, social: false },
    personalRestrictions: [{ ruleId: 'r1', domain: 'p.example.com', expiresAtUtc: null }],
    allowList: ['allow.example.com'],
  });
  const report = await compile(policy, baseDomains({ adult: ['a.example.com', 'b.example.com'] }));
  const snapshot = await snapshotFromCompile({
    family: report.family,
    digestHex: report.digestHex,
    rules: report.rules,
    groupCounts: report.groupCounts,
  });
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.compilerVersion, 2);
  assert.equal(snapshot.digestHex, report.digestHex);
  assert.equal(snapshot.ruleCount, report.ruleCount);
  assert.deepEqual(snapshot.groupCounts, report.groupCounts);
  assert.equal(snapshotRulesSorted(snapshot).length, report.ruleCount);
  assert.equal(await ruleSnapshotDigestHex(snapshot), report.digestHex);

  const roundTripped = parseRuleSnapshot(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(roundTripped, snapshot);

  await assert.rejects(
    snapshotFromCompile({
      family: report.family,
      digestHex: '0'.repeat(64),
      rules: report.rules,
      groupCounts: report.groupCounts,
    }),
    isDnrError('rule_invalid'),
  );
  await assert.rejects(
    snapshotFromCompile({
      family: report.family,
      digestHex: report.digestHex,
      rules: report.rules,
      groupCounts: { ...report.groupCounts, 'category:adult': report.groupCounts['category:adult'] + 1 },
    }),
    isDnrError('rule_invalid'),
  );
  await assert.rejects(
    snapshotFromCompile({
      family: report.family,
      digestHex: report.digestHex,
      rules: [...report.rules, report.rules[0]],
      groupCounts: report.groupCounts,
    }),
    isDnrError('rule_id_conflict'),
  );

  // parseRuleSnapshot is synchronous shape validation and does not recompute the digest;
  // fullReadback catches a digest/content mismatch as snapshot_corrupt.
  assert.equal(parseRuleSnapshot({ ...structuredClone(snapshot), digestHex: 'f'.repeat(64) }).digestHex, 'f'.repeat(64));

  const tampers = [
    (value) => ({
      ...value,
      groupCounts: { ...value.groupCounts, 'category:adult': value.groupCounts['category:adult'] + 1 },
    }),
    (value) => ({ ...value, extra: true }),
    (value) => ({ ...value, schemaVersion: 2 }),
    (value) => ({ ...value, family: 'safari' }),
    (value) => ({ ...value, ruleCount: value.ruleCount + 1 }),
    (value) => ({
      ...value,
      groups: {
        ...value.groups,
        canary: [{ ...value.groups.canary[0], id: 100000 }],
      },
    }),
  ];
  for (const tamper of tampers) {
    assert.throws(() => parseRuleSnapshot(tamper(structuredClone(snapshot))));
  }
});

test('snapshotFromObserved filters to owned rule IDs and rejects malformed owned rules', async () => {
  const ownedRule = {
    id: 1000000,
    priority: 500,
    action: { type: 'redirect', redirect: { extensionPath: '/blocked.html?category=personal_rule' } },
    condition: { requestDomains: ['p.example.com'], resourceTypes: ['main_frame'] },
  };
  const foreign = {
    id: 42,
    priority: 1,
    action: { type: 'block' },
    condition: { requestDomains: ['x.example.com'], resourceTypes: ['main_frame'] },
  };
  const snapshot = await snapshotFromObserved('chromium', [foreign, ownedRule]);
  assert.equal(snapshot.ruleCount, 1);
  assert.deepEqual(snapshotRuleIds(snapshot), [1000000]);
  assert.equal(snapshot.groupCounts.personal, 1);
  assert.equal(snapshot.digestHex, await canonicalRuleDigestHex([ownedRule]));

  const v2Rule = {
    ...ownedRule,
    action: {
      type: 'redirect',
      redirect: { extensionPath: '/blocked.html?category=personal_rule&host=p.example.com' },
    },
  };
  assert.equal((await snapshotFromObserved('chromium', [v2Rule])).ruleCount, 1);

  await assert.rejects(
    snapshotFromObserved('chromium', [ownedRule, ownedRule]),
    isDnrError('rule_invalid'),
  );
  await assert.rejects(
    snapshotFromObserved('chromium', [
      { ...ownedRule, condition: { requestDomains: [], resourceTypes: ['main_frame'] } },
    ]),
    isDnrError('rule_invalid'),
  );
});

test('computeSnapshotDelta emits only changed groups and exact add/remove rule IDs', async () => {
  const base = basePolicy({
    categoryToggles: { adult: true, gambling: false, social: false },
    allowList: ['allow.example.com'],
  });
  const snapshotOf = async (policy, domains) => {
    const report = await compile(policy, domains);
    return snapshotFromCompile({
      family: report.family,
      digestHex: report.digestHex,
      rules: report.rules,
      groupCounts: report.groupCounts,
    });
  };
  const snapA = await snapshotOf(base, baseDomains({ adult: ['a.example.com'] }));

  assert.deepEqual(computeSnapshotDelta(null, snapA), {
    changedGroups: ['category:adult', 'safesearch', 'allow', 'canary'],
    removeRuleIds: [],
    addRuleIds: [100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1100000, 1200000],
  });
  assert.deepEqual(computeSnapshotDelta(snapA, snapA), {
    changedGroups: [],
    removeRuleIds: [],
    addRuleIds: [],
  });

  const snapB = await snapshotOf(
    { ...base, categoryToggles: { adult: true, gambling: false, social: true } },
    baseDomains({ adult: ['a.example.com'], social: ['s.example.com'] }),
  );
  assert.deepEqual(computeSnapshotDelta(snapA, snapB), {
    changedGroups: ['category:social'],
    removeRuleIds: [],
    addRuleIds: [300000, 700000],
  });

  const snapC = await snapshotOf(
    { ...base, personalRestrictions: [{ ruleId: 'r', domain: 'p.example.com', expiresAtUtc: null }] },
    baseDomains({ adult: ['a.example.com'] }),
  );
  assert.deepEqual(computeSnapshotDelta(snapA, snapC), {
    changedGroups: ['personal'],
    removeRuleIds: [],
    addRuleIds: [1000000, 1001000],
  });
  assert.deepEqual(computeSnapshotDelta(snapC, snapA), {
    changedGroups: ['personal'],
    removeRuleIds: [1000000, 1001000],
    addRuleIds: [],
  });

  const snapD = await snapshotOf(
    { ...base, allowList: ['allow.example.com', 'second.example.com'] },
    baseDomains({ adult: ['a.example.com'] }),
  );
  assert.deepEqual(computeSnapshotDelta(snapA, snapD), {
    changedGroups: ['allow'],
    removeRuleIds: [1100000],
    addRuleIds: [1100000],
  });

  const snapE = await snapshotOf(base, baseDomains({ adult: ['b.example.com'] }));
  assert.deepEqual(computeSnapshotDelta(snapA, snapE), {
    changedGroups: ['category:adult'],
    removeRuleIds: [100000, 500000],
    addRuleIds: [100000, 500000],
  });

  const empty = await snapshotOf(
    basePolicy({ categoryToggles: { adult: false, gambling: false, social: false } }),
    baseDomains(),
  );
  const deltaToEmpty = computeSnapshotDelta(snapA, empty);
  assert.ok(!deltaToEmpty.changedGroups.includes('canary'));
  assert.deepEqual(deltaToEmpty.changedGroups, ['category:adult', 'safesearch', 'allow']);
});

test('SafeSearch rules compile only while the adult toggle is on', async () => {
  const off = await compile(
    basePolicy({ categoryToggles: { adult: false, gambling: true, social: false } }),
    baseDomains({ adult: ['a.example.com'] }),
  );
  assert.equal(off.budget.safeSearchRuleCount, 0);
  assert.equal(off.groupCounts.safesearch, 0);
  assert.ok(!off.rules.some((rule) => groupIdForRuleId(rule.id) === 'safesearch'));

  const on = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false } }),
    baseDomains({ adult: ['a.example.com'] }),
  );
  assert.equal(on.budget.safeSearchRuleCount, SAFESEARCH_MAX_RULE_COUNT);
  assert.equal(on.groupCounts.safesearch, SAFESEARCH_MAX_RULE_COUNT);
  assert.equal(SAFESEARCH_RULE_COUNT, 4);
  assert.equal(SAFESEARCH_MAX_RULE_COUNT, 5);
  const safeRules = on.rules.filter((rule) => groupIdForRuleId(rule.id) === 'safesearch');
  assert.deepEqual(safeRules, [
    {
      id: 1090000,
      priority: 100,
      action: {
        type: 'redirect',
        redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key: 'safe', value: 'active' }] } } },
      },
      condition: {
        requestDomains: ['www.google.co.ke', 'www.google.com'],
        resourceTypes: ['main_frame'],
        urlFilter: '/search',
      },
    },
    {
      id: 1090001,
      priority: 100,
      action: {
        type: 'redirect',
        redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key: 'adlt', value: 'strict' }] } } },
      },
      condition: {
        requestDomains: ['www.bing.com'],
        resourceTypes: ['main_frame'],
        urlFilter: '/search',
      },
    },
    {
      id: 1090002,
      priority: 100,
      action: {
        type: 'redirect',
        redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key: 'kp', value: '1' }] } } },
      },
      condition: { requestDomains: ['duckduckgo.com'], resourceTypes: ['main_frame'] },
    },
    {
      id: 1090003,
      priority: 100,
      action: { type: 'redirect', redirect: { transform: { host: 'familysearch.yandex.ru' } } },
      condition: {
        requestDomains: ['www.yandex.com', 'www.yandex.ru', 'yandex.com', 'yandex.ru'],
        resourceTypes: ['main_frame'],
      },
    },
    {
      id: 1090004,
      priority: 100,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'YouTube-Restrict', operation: 'set', value: 'Strict' }],
      },
      condition: {
        requestDomains: [
          'm.youtube.com',
          'www.youtube-nocookie.com',
          'www.youtube.com',
          'youtube.googleapis.com',
          'youtubei.googleapis.com',
        ],
        resourceTypes: [...CHROMIUM_RESOURCE_TYPES].sort(),
      },
    },
  ]);
  for (const rule of safeRules) {
    assert.ok(rule.priority < PRIORITIES.adultFallback);
    assert.ok(rule.priority < PRIORITIES.allow);
  }
  const group = on.groups.find((entry) => entry.groupId === 'safesearch');
  assert.equal(group.kind, 'safesearch');
  assert.equal(group.category, null);
  assert.equal(group.ruleCount, 5);
  assert.equal(group.digestHex, await canonicalRuleDigestHex(group.rules));
  assert.deepEqual(SAFESEARCH_RULE_TEMPLATES.map((template) => template.provider), [
    'google_search',
    'bing_search',
    'duckduckgo',
    'yandex_search',
  ]);
});

test('YouTube Restricted Mode header rule follows youtubeRestricted (absent means on)', async () => {
  const explicitOff = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false }, youtubeRestricted: false }),
    baseDomains({ adult: ['a.example.com'] }),
  );
  assert.equal(explicitOff.budget.safeSearchRuleCount, SAFESEARCH_RULE_COUNT);
  assert.equal(explicitOff.groupCounts.safesearch, SAFESEARCH_RULE_COUNT);
  assert.ok(!explicitOff.rules.some((rule) => rule.id === 1090004));

  const explicitOn = await compile(
    basePolicy({ categoryToggles: { adult: true, gambling: false, social: false }, youtubeRestricted: true }),
    baseDomains({ adult: ['a.example.com'] }),
  );
  assert.equal(explicitOn.budget.safeSearchRuleCount, SAFESEARCH_MAX_RULE_COUNT);
  assert.equal(explicitOn.groupCounts.safesearch, SAFESEARCH_MAX_RULE_COUNT);

  const adultOff = await compile(
    basePolicy({ categoryToggles: { adult: false, gambling: true, social: false }, youtubeRestricted: true }),
    baseDomains({ adult: ['a.example.com'], gambling: ['g.example.com'] }),
  );
  assert.equal(adultOff.groupCounts.safesearch, 0);
});

test('redirect transform rules canonicalize and normalize browser readback', () => {
  const chromeShape = {
    id: 1090000,
    priority: 100,
    action: {
      type: 'redirect',
      redirect: {
        transform: { queryTransform: { addOrReplaceParams: [{ key: 'safe', value: 'active' }] } },
      },
    },
    condition: { requestDomains: ['www.google.com'], resourceTypes: ['main_frame'], urlFilter: '/search' },
  };
  const normalized = normalizeReturnedDnrRule(chromeShape);
  assert.deepEqual(normalized, chromeShape);

  const firefoxHost = {
    id: 1090003,
    priority: 100,
    action: {
      type: 'redirect',
      redirect: { extensionPath: null, url: null, transform: { host: 'familysearch.yandex.ru' } },
    },
    condition: {
      requestDomains: ['yandex.com'],
      resourceTypes: ['main_frame'],
      urlFilter: null,
      requestMethods: null,
    },
  };
  assert.deepEqual(normalizeReturnedDnrRule(firefoxHost), {
    id: 1090003,
    priority: 100,
    action: { type: 'redirect', redirect: { transform: { host: 'familysearch.yandex.ru' } } },
    condition: { requestDomains: ['yandex.com'], resourceTypes: ['main_frame'] },
  });

  const replaceOnlyFalse = canonicalizeDnrRule({
    ...chromeShape,
    action: {
      type: 'redirect',
      redirect: {
        transform: {
          queryTransform: { addOrReplaceParams: [{ key: 'safe', value: 'active', replaceOnly: false }] },
        },
      },
    },
  });
  assert.deepEqual(replaceOnlyFalse, chromeShape);

  const badTransforms = [
    {},
    { host: 'familysearch.yandex.ru', queryTransform: { addOrReplaceParams: [{ key: 'a', value: 'b' }] } },
    { host: '' },
    { host: 'bad host' },
    { host: 'a/b' },
    { queryTransform: {} },
    { queryTransform: { addOrReplaceParams: [] } },
    { queryTransform: { removeParams: ['safe'], addOrReplaceParams: [{ key: 'a', value: 'b' }] } },
    { queryTransform: { addOrReplaceParams: [{ key: '', value: 'b' }] } },
    { queryTransform: { addOrReplaceParams: [{ key: 'a', value: '' }] } },
    { queryTransform: { addOrReplaceParams: [{ key: 'a', value: 'b', replaceOnly: true }] } },
    'host.example.com',
  ];
  for (const transform of badTransforms) {
    const rule = {
      ...chromeShape,
      action: { type: 'redirect', redirect: { transform } },
    };
    assert.throws(() => canonicalizeDnrRule(rule), isDnrError('rule_invalid'));
    assert.throws(() => normalizeReturnedDnrRule(rule), isDnrError('rule_invalid'));
  }
  assert.throws(
    () =>
      canonicalizeDnrRule({
        ...chromeShape,
        action: {
          type: 'redirect',
          redirect: {
            extensionPath: '/blocked.html?category=adult',
            transform: { host: 'familysearch.yandex.ru' },
          },
        },
      }),
    isDnrError('rule_invalid'),
  );
});

test('modifyHeaders rules canonicalize and normalize browser readback', () => {
  const headerRule = {
    id: 1090004,
    priority: 100,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'YouTube-Restrict', operation: 'set', value: 'Strict' }],
    },
    condition: {
      requestDomains: [
        'm.youtube.com',
        'www.youtube-nocookie.com',
        'www.youtube.com',
        'youtube.googleapis.com',
        'youtubei.googleapis.com',
      ],
      resourceTypes: ['main_frame', 'xmlhttprequest'],
    },
  };
  assert.deepEqual(canonicalizeDnrRule(headerRule), headerRule);
  const reordered = canonicalizeDnrRule({
    ...headerRule,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ value: 'Strict', operation: 'set', header: 'YouTube-Restrict' }],
    },
    condition: {
      resourceTypes: ['xmlhttprequest', 'main_frame'],
      requestDomains: [...headerRule.condition.requestDomains].reverse(),
    },
  });
  assert.deepEqual(reordered, headerRule);
  assert.equal(canonicalRulesText([reordered]), canonicalRulesText([headerRule]));

  const firefoxShape = {
    id: 1090004,
    priority: 100,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'YouTube-Restrict', operation: 'set', value: 'Strict' }],
      responseHeaders: null,
      redirect: null,
    },
    condition: {
      requestDomains: [...headerRule.condition.requestDomains],
      resourceTypes: ['main_frame', 'xmlhttprequest'],
      urlFilter: null,
    },
  };
  assert.deepEqual(normalizeReturnedDnrRule(firefoxShape), headerRule);

  const badActions = [
    { type: 'modifyHeaders' },
    { type: 'modifyHeaders', requestHeaders: [] },
    { type: 'modifyHeaders', requestHeaders: [{ header: '', operation: 'set', value: 'x' }] },
    { type: 'modifyHeaders', requestHeaders: [{ header: 'X', operation: 'set' }] },
    { type: 'modifyHeaders', requestHeaders: [{ header: 'X', operation: 'append', value: '' }] },
    { type: 'modifyHeaders', requestHeaders: [{ header: 'X', operation: 'remove', value: 'v' }] },
    { type: 'modifyHeaders', requestHeaders: [{ header: 'X', operation: 'delete' }] },
    {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'X', operation: 'set', value: 'v' }],
      redirect: { extensionPath: '/x' },
    },
  ];
  for (const action of badActions) {
    assert.throws(() => canonicalizeDnrRule({ ...headerRule, action }), isDnrError('rule_invalid'));
  }
  assert.deepEqual(
    canonicalizeDnrRule({
      ...headerRule,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'X-Test', operation: 'remove' }] },
    }).action,
    { type: 'modifyHeaders', requestHeaders: [{ header: 'X-Test', operation: 'remove' }] },
  );
  assert.throws(
    () =>
      normalizeReturnedDnrRule({
        ...firefoxShape,
        action: {
          ...firefoxShape.action,
          responseHeaders: [{ header: 'X', operation: 'set', value: 'v' }],
        },
      }),
    isDnrError('rule_invalid'),
  );
});
