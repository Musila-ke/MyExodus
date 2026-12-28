// DNR rule budget enforcement (plan §4.3): exact counts, app cap, personal/allow limits,
// per-browser limits and reported runtime quotas; never truncates.
import type { BrowserFamily } from '../config.ts';
import type { CategoryId } from './priorities.ts';
import { CHUNK_SIZE_K } from './ruleIds.ts';
import { SAFESEARCH_MAX_RULE_COUNT } from './safeSearchRules.ts';

export const DNR_BUDGET_LIMITS = Object.freeze({
  appTotal: 4500,
  maxPersonal: 500,
  maxAllow: 1000,
  chromiumTotal: 30000,
  chromiumUnsafe: 5000,
  firefoxTotal: 5000,
});

export interface RuntimeRuleQuotas {
  maxDynamicRules: number | null;
  maxUnsafeDynamicRules: number | null;
}

export const FAMILY_RULE_QUOTAS: Readonly<Record<BrowserFamily, RuntimeRuleQuotas>> = Object.freeze({
  chromium: Object.freeze({ maxDynamicRules: 30000, maxUnsafeDynamicRules: 5000 }),
  firefox: Object.freeze({ maxDynamicRules: 5000, maxUnsafeDynamicRules: null }),
});

export type RuleBudgetFailureCode =
  | 'total_rules_exceed_app_cap'
  | 'personal_rules_exceed_limit'
  | 'allow_rules_exceed_limit'
  | 'total_rules_exceed_browser_limit'
  | 'unsafe_rules_exceed_browser_limit'
  | 'total_rules_exceed_runtime_quota'
  | 'unsafe_rules_exceed_runtime_quota';

export interface RuleBudgetInput {
  k: number;
  chunksPerCategory: Record<CategoryId, number>;
  personalCount: number;
  allowCount: number;
  safeSearchRuleCount: number;
  family: BrowserFamily;
  quotas?: RuntimeRuleQuotas | null;
}

export interface RuleBudgetReport {
  k: number;
  chunksPerCategory: Record<CategoryId, number>;
  categoryChunks: number;
  personalActiveCount: number;
  allowCount: number;
  allowRules: number;
  categoryRedirectRules: number;
  categoryFallbackRules: number;
  personalRedirectRules: number;
  personalFallbackRules: number;
  safeSearchRuleCount: number;
  safeDynamicRules: number;
  unsafeDynamicRules: number;
  totalDynamicRules: number;
  familyQuotas: RuntimeRuleQuotas;
  runtimeQuotas: RuntimeRuleQuotas | null;
  effectiveMaxDynamicRules: number;
  effectiveMaxUnsafeDynamicRules: number | null;
  headroomToAppCap: number;
  headroomToRuntimeTotal: number;
  headroomToRuntimeUnsafe: number | null;
  withinAllBudgets: boolean;
  failures: RuleBudgetFailureCode[];
}

function assertCount(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid budget input: ${what}`);
}

function positiveQuota(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function computeRuleBudget(input: RuleBudgetInput): RuleBudgetReport {
  if (!Number.isSafeInteger(input.k) || input.k <= 0) throw new Error('invalid budget input: k');
  if (input.family !== 'chromium' && input.family !== 'firefox') throw new Error('invalid budget input: family');
  const chunksPerCategory: Record<CategoryId, number> = {
    adult: input.chunksPerCategory.adult,
    gambling: input.chunksPerCategory.gambling,
    social: input.chunksPerCategory.social,
  };
  assertCount(chunksPerCategory.adult, 'chunksPerCategory.adult');
  assertCount(chunksPerCategory.gambling, 'chunksPerCategory.gambling');
  assertCount(chunksPerCategory.social, 'chunksPerCategory.social');
  assertCount(input.personalCount, 'personalCount');
  assertCount(input.allowCount, 'allowCount');
  assertCount(input.safeSearchRuleCount, 'safeSearchRuleCount');

  const categoryChunks = chunksPerCategory.adult + chunksPerCategory.gambling + chunksPerCategory.social;
  const personalCount = input.personalCount;
  const allowCount = input.allowCount;
  const safeSearchRuleCount = input.safeSearchRuleCount;
  const allowRules = Math.ceil(allowCount / input.k);
  const totalDynamicRules = 2 * categoryChunks + 2 * personalCount + allowRules + safeSearchRuleCount + 1;
  const unsafeDynamicRules = categoryChunks + personalCount + safeSearchRuleCount;
  const safeDynamicRules = totalDynamicRules - unsafeDynamicRules;

  const familyQuotas = FAMILY_RULE_QUOTAS[input.family];
  const runtimeMax = positiveQuota(input.quotas?.maxDynamicRules);
  const runtimeUnsafe = positiveQuota(input.quotas?.maxUnsafeDynamicRules);
  const familyMax = familyQuotas.maxDynamicRules as number;
  const familyUnsafe = familyQuotas.maxUnsafeDynamicRules;
  const effectiveMaxDynamicRules = Math.min(DNR_BUDGET_LIMITS.appTotal, familyMax, runtimeMax ?? familyMax);
  const effectiveMaxUnsafeDynamicRules =
    familyUnsafe === null ? null : Math.min(familyUnsafe, runtimeUnsafe ?? familyUnsafe);

  const failures: RuleBudgetFailureCode[] = [];
  if (totalDynamicRules > DNR_BUDGET_LIMITS.appTotal) failures.push('total_rules_exceed_app_cap');
  if (personalCount > DNR_BUDGET_LIMITS.maxPersonal) failures.push('personal_rules_exceed_limit');
  if (allowCount > DNR_BUDGET_LIMITS.maxAllow) failures.push('allow_rules_exceed_limit');
  if (totalDynamicRules > familyMax) failures.push('total_rules_exceed_browser_limit');
  if (familyUnsafe !== null && unsafeDynamicRules > familyUnsafe) failures.push('unsafe_rules_exceed_browser_limit');
  if (runtimeMax !== null && runtimeMax < familyMax && totalDynamicRules > runtimeMax) {
    failures.push('total_rules_exceed_runtime_quota');
  }
  if (runtimeUnsafe !== null && familyUnsafe !== null && runtimeUnsafe < familyUnsafe && unsafeDynamicRules > runtimeUnsafe) {
    failures.push('unsafe_rules_exceed_runtime_quota');
  }

  return {
    k: input.k,
    chunksPerCategory,
    categoryChunks,
    personalActiveCount: personalCount,
    allowCount,
    allowRules,
    categoryRedirectRules: categoryChunks,
    categoryFallbackRules: categoryChunks,
    personalRedirectRules: personalCount,
    personalFallbackRules: personalCount,
    safeSearchRuleCount,
    safeDynamicRules,
    unsafeDynamicRules,
    totalDynamicRules,
    familyQuotas: { ...familyQuotas },
    runtimeQuotas: input.quotas ? { ...input.quotas } : null,
    effectiveMaxDynamicRules,
    effectiveMaxUnsafeDynamicRules,
    headroomToAppCap: DNR_BUDGET_LIMITS.appTotal - totalDynamicRules,
    headroomToRuntimeTotal: effectiveMaxDynamicRules - totalDynamicRules,
    headroomToRuntimeUnsafe:
      effectiveMaxUnsafeDynamicRules === null ? null : effectiveMaxUnsafeDynamicRules - unsafeDynamicRules,
    withinAllBudgets: failures.length === 0,
    failures,
  };
}

// Release gate (plan §8.3 step 15): every category enabled, maximum personal and allow lists.
export function worstCaseBudget(
  categoryDomainCounts: Record<CategoryId, number>,
  family: BrowserFamily,
  k: number = CHUNK_SIZE_K,
): RuleBudgetReport {
  if (!Number.isSafeInteger(k) || k <= 0) throw new Error('invalid budget input: k');
  const chunkCount = (category: CategoryId): number => {
    const count = categoryDomainCounts[category];
    assertCount(count, `categoryDomainCounts.${category}`);
    return Math.ceil(count / k);
  };
  return computeRuleBudget({
    k,
    chunksPerCategory: { adult: chunkCount('adult'), gambling: chunkCount('gambling'), social: chunkCount('social') },
    personalCount: DNR_BUDGET_LIMITS.maxPersonal,
    allowCount: DNR_BUDGET_LIMITS.maxAllow,
    safeSearchRuleCount: SAFESEARCH_MAX_RULE_COUNT,
    family,
    quotas: null,
  });
}
