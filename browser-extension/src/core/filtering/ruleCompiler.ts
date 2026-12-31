// DNR compiler (plan §4.3, §8.3): categories, personal rules, allow-list, canary, exact budgets.
// Never silently discards a domain: invalid input, reserved canary hosts and over-budget policy
// fail the whole compile with a closed error code.
import type { BrowserFamily } from '../config.ts';
import {
  parsePolicySnapshot,
  policySnapshotToJson,
  type CategoryToggles,
  type PolicySnapshot,
} from '../crypto/policy.ts';
import { DnrCompileError } from './ruleErrors.ts';
import {
  BLOCK_PAGE_CATEGORIES,
  CATEGORY_ORDER,
  PRIORITIES,
  categoryPriorities,
  type BlockPageCategory,
  type CategoryId,
} from './priorities.ts';
import {
  CANARY_HOST,
  CANARY_RESOURCE_TYPES,
  CANARY_RULE_ID,
  CANARY_URL_FILTER,
  CHUNK_SIZE_K,
  DNR_COMPILER_VERSION,
  RULE_GROUP_IDS,
  allowRuleId,
  categoryFallbackRuleId,
  categoryRedirectRuleId,
  groupIdForRuleId,
  personalFallbackRuleId,
  personalRedirectRuleId,
  safeSearchRuleId,
  type RuleGroupId,
} from './ruleIds.ts';
import {
  SAFESEARCH_RULE_COUNT,
  SAFESEARCH_RULE_TEMPLATES,
  SAFESEARCH_YOUTUBE_HEADER,
  SAFESEARCH_YOUTUBE_HEADER_VALUE,
  SAFESEARCH_YOUTUBE_HOSTS,
  SAFESEARCH_YOUTUBE_RULE_COUNT,
} from './safeSearchRules.ts';
import { computeRuleBudget, type RuleBudgetReport, type RuntimeRuleQuotas } from './ruleBudget.ts';
import {
  canonicalRuleDigestHex,
  canonicalizeDnrRule,
  resourceTypesForFamily,
  type DnrRedirect,
  type DnrRule,
} from './ruleModel.ts';

export interface CompileDnrInput {
  policy: PolicySnapshot;
  categoryDomains: Record<CategoryId, readonly string[]>;
  family: BrowserFamily;
  extensionBaseUrl?: string | null;
  nowServerMs?: number | null;
  quotas?: RuntimeRuleQuotas | null;
}

export interface CompiledGroup {
  groupId: RuleGroupId;
  kind: 'category' | 'personal' | 'safesearch' | 'allow' | 'canary';
  category: CategoryId | null;
  rules: DnrRule[];
  ruleCount: number;
  digestHex: string;
}

export interface CompileDnrReport {
  compilerVersion: number;
  k: number;
  family: BrowserFamily;
  policyEpoch: string;
  revision: string;
  digestHex: string;
  ruleCount: number;
  categoryDomainCounts: Record<CategoryId, number>;
  categoryChunks: Record<CategoryId, number>;
  categoryToggles: CategoryToggles;
  personalActiveCount: number;
  personalExpiredCount: number;
  allowCount: number;
  budget: RuleBudgetReport;
  groupCounts: Record<RuleGroupId, number>;
  groups: CompiledGroup[];
  rules: DnrRule[];
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_LABEL_RE = /^[0-9]+$/;
const FIREFOX_BASE_RE =
  /^moz-extension:\/\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PRIORITY_VALUES = new Set<number>(Object.values(PRIORITIES));

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isValidDomain(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 253) return false;
  const labels = raw.split('.');
  if (labels.length < 2) return false;
  let allNumeric = true;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
    if (!NUMERIC_LABEL_RE.test(label)) allNumeric = false;
  }
  return !allNumeric;
}

function validateDomain(raw: unknown, failure: 'dataset_invalid' | 'policy_invalid'): string {
  if (!isValidDomain(raw)) throw new DnrCompileError(failure);
  return raw;
}

function assertNotReservedCanary(domain: string): void {
  if (domain === CANARY_HOST || domain.endsWith(`.${CANARY_HOST}`)) throw new DnrCompileError('canary_host_reserved');
}

function resolveFirefoxBase(raw: unknown): string {
  if (typeof raw !== 'string') throw new DnrCompileError('redirect_base_missing');
  const base = raw.replace(/\/+$/, '');
  if (!FIREFOX_BASE_RE.test(base)) throw new DnrCompileError('redirect_base_missing');
  return base;
}

function validateCanaryRule(rule: DnrRule): void {
  if (rule.priority !== PRIORITIES.canary) throw new DnrCompileError('rule_invalid');
  if (rule.action.type !== 'block' || rule.action.redirect !== undefined) throw new DnrCompileError('rule_invalid');
  if (rule.condition.requestDomains.length !== 1 || rule.condition.requestDomains[0] !== CANARY_HOST) {
    throw new DnrCompileError('rule_invalid');
  }
  if (rule.condition.resourceTypes.length !== 1 || rule.condition.resourceTypes[0] !== 'xmlhttprequest') {
    throw new DnrCompileError('rule_invalid');
  }
  if (rule.condition.urlFilter !== CANARY_URL_FILTER) throw new DnrCompileError('rule_invalid');
}

function validateSafeSearchRule(rule: DnrRule): void {
  if (rule.priority !== PRIORITIES.safeSearchRedirect) throw new DnrCompileError('rule_invalid');
  if (rule.action.type === 'modifyHeaders') {
    const headers = rule.action.requestHeaders;
    if (headers === undefined || headers.length !== 1) throw new DnrCompileError('rule_invalid');
    const operation = headers[0];
    if (
      operation.header !== SAFESEARCH_YOUTUBE_HEADER ||
      operation.operation !== 'set' ||
      operation.value !== SAFESEARCH_YOUTUBE_HEADER_VALUE
    ) {
      throw new DnrCompileError('rule_invalid');
    }
    if (rule.condition.urlFilter !== undefined) throw new DnrCompileError('rule_invalid');
    const expectedDomains = [...SAFESEARCH_YOUTUBE_HOSTS].sort(compareText);
    if (
      rule.condition.requestDomains.length !== expectedDomains.length ||
      rule.condition.requestDomains.some((domain, index) => domain !== expectedDomains[index])
    ) {
      throw new DnrCompileError('rule_invalid');
    }
    if (!rule.condition.resourceTypes.includes('main_frame')) throw new DnrCompileError('rule_invalid');
    return;
  }
  const redirect = rule.action.redirect;
  if (rule.action.type !== 'redirect' || redirect === undefined) throw new DnrCompileError('rule_invalid');
  if (redirect.transform === undefined || redirect.url !== undefined || redirect.extensionPath !== undefined) {
    throw new DnrCompileError('rule_invalid');
  }
  if (rule.condition.resourceTypes.length !== 1 || rule.condition.resourceTypes[0] !== 'main_frame') {
    throw new DnrCompileError('rule_invalid');
  }
}

function validateRedirectRule(rule: DnrRule, groupId: RuleGroupId, redirectBase: string | null): void {
  if (rule.condition.resourceTypes.length !== 1 || rule.condition.resourceTypes[0] !== 'main_frame') {
    throw new DnrCompileError('rule_invalid');
  }
  const redirect = rule.action.redirect;
  if (redirect === undefined) throw new DnrCompileError('rule_invalid');
  let suffix: string;
  if (redirectBase !== null) {
    if (redirect.extensionPath !== undefined || redirect.url === undefined) throw new DnrCompileError('rule_invalid');
    const prefix = `${redirectBase}/blocked.html?category=`;
    if (!redirect.url.startsWith(prefix)) throw new DnrCompileError('rule_invalid');
    suffix = redirect.url.slice(prefix.length);
  } else {
    if (redirect.url !== undefined || redirect.extensionPath === undefined) throw new DnrCompileError('rule_invalid');
    const prefix = '/blocked.html?category=';
    if (!redirect.extensionPath.startsWith(prefix)) throw new DnrCompileError('rule_invalid');
    suffix = redirect.extensionPath.slice(prefix.length);
  }
  if (groupId === 'personal') {
    if (rule.priority !== PRIORITIES.personalRedirect) {
      throw new DnrCompileError('rule_invalid');
    }
    // v2 compiler: personal redirects carry `&host=<domain>` (block-page site reporting);
    // the bare v1 suffix stays accepted so a stored v1 activation still validates.
    if (suffix === 'personal_rule') return;
    const hostPrefix = 'personal_rule&host=';
    if (!suffix.startsWith(hostPrefix) || !isValidDomain(suffix.slice(hostPrefix.length))) {
      throw new DnrCompileError('rule_invalid');
    }
    return;
  }
  if (!(BLOCK_PAGE_CATEGORIES as readonly string[]).includes(suffix)) throw new DnrCompileError('rule_invalid');
  if (!groupId.startsWith('category:')) throw new DnrCompileError('rule_invalid');
  const category = groupId.slice('category:'.length) as CategoryId;
  if (suffix !== category || rule.priority !== categoryPriorities(category).redirect) {
    throw new DnrCompileError('rule_invalid');
  }
}

function validateCompiledRule(rule: DnrRule, allowedTypes: ReadonlySet<string>, redirectBase: string | null): void {
  if (!PRIORITY_VALUES.has(rule.priority)) throw new DnrCompileError('rule_invalid');
  for (const resourceType of rule.condition.resourceTypes) {
    if (!allowedTypes.has(resourceType)) throw new DnrCompileError('unsupported_resource_type');
  }
  const groupId = groupIdForRuleId(rule.id);
  if (groupId === null) throw new DnrCompileError('rule_invalid');
  if (rule.id === CANARY_RULE_ID) {
    validateCanaryRule(rule);
    return;
  }
  if (groupId === 'safesearch') {
    validateSafeSearchRule(rule);
    return;
  }
  if (rule.condition.urlFilter !== undefined) throw new DnrCompileError('rule_invalid');
  if (rule.action.type === 'redirect') {
    validateRedirectRule(rule, groupId, redirectBase);
    return;
  }
  if (rule.action.redirect !== undefined) throw new DnrCompileError('rule_invalid');
  if (!rule.condition.resourceTypes.includes('main_frame')) throw new DnrCompileError('rule_invalid');
  if (groupId === 'allow') {
    if (rule.action.type !== 'allow' || rule.priority !== PRIORITIES.allow) throw new DnrCompileError('rule_invalid');
    return;
  }
  if (groupId === 'canary' || rule.action.type !== 'block') throw new DnrCompileError('rule_invalid');
  if (groupId === 'personal') {
    if (rule.priority !== PRIORITIES.personalFallback) throw new DnrCompileError('rule_invalid');
    return;
  }
  if (!groupId.startsWith('category:')) throw new DnrCompileError('rule_invalid');
  const category = groupId.slice('category:'.length) as CategoryId;
  if (rule.priority !== categoryPriorities(category).fallback) throw new DnrCompileError('rule_invalid');
}

function groupKind(groupId: RuleGroupId): CompiledGroup['kind'] {
  if (groupId === 'personal') return 'personal';
  if (groupId === 'safesearch') return 'safesearch';
  if (groupId === 'allow') return 'allow';
  if (groupId === 'canary') return 'canary';
  return 'category';
}

export async function compileDnrRules(input: CompileDnrInput): Promise<CompileDnrReport> {
  if (input === null || typeof input !== 'object') throw new DnrCompileError('rule_invalid');

  let policy: PolicySnapshot;
  try {
    policy = parsePolicySnapshot(policySnapshotToJson(input.policy));
  } catch {
    throw new DnrCompileError('policy_invalid');
  }

  const family = input.family;
  if (family !== 'chromium' && family !== 'firefox') throw new DnrCompileError('rule_invalid');

  let nowServerMs: number | null = null;
  if (input.nowServerMs !== undefined && input.nowServerMs !== null) {
    if (typeof input.nowServerMs !== 'number' || !Number.isSafeInteger(input.nowServerMs) || input.nowServerMs < 0) {
      throw new DnrCompileError('rule_invalid');
    }
    nowServerMs = input.nowServerMs;
  }

  const redirectBase = family === 'firefox' ? resolveFirefoxBase(input.extensionBaseUrl) : null;
  const familyTypes = resourceTypesForFamily(family);
  const typesSorted = [...familyTypes].sort(compareText);
  const allowedTypes = new Set(familyTypes);

  if (input.categoryDomains === null || typeof input.categoryDomains !== 'object') {
    throw new DnrCompileError('dataset_invalid');
  }
  const categoryLists: Record<CategoryId, string[]> = { adult: [], gambling: [], social: [] };
  const categoryDomainCounts: Record<CategoryId, number> = { adult: 0, gambling: 0, social: 0 };
  for (const category of CATEGORY_ORDER) {
    const rawList = input.categoryDomains[category];
    if (!Array.isArray(rawList)) throw new DnrCompileError('dataset_invalid');
    const unique = new Set<string>();
    for (const item of rawList) {
      const domain = validateDomain(item, 'dataset_invalid');
      assertNotReservedCanary(domain);
      unique.add(domain);
    }
    const sorted = [...unique].sort(compareText);
    categoryLists[category] = sorted;
    categoryDomainCounts[category] = sorted.length;
  }

  const activePersonal: { ruleId: string; domain: string }[] = [];
  let personalExpiredCount = 0;
  for (const restriction of policy.personalRestrictions) {
    const domain = validateDomain(restriction.domain, 'policy_invalid');
    assertNotReservedCanary(domain);
    if (restriction.expiresAtUtc !== null) {
      const expiresMs = Date.parse(restriction.expiresAtUtc);
      if (Number.isNaN(expiresMs)) throw new DnrCompileError('policy_invalid');
      // Expiry is decided only against verified server time (plan §4.6); no server time keeps the rule.
      if (nowServerMs !== null && expiresMs <= nowServerMs) {
        personalExpiredCount += 1;
        continue;
      }
    }
    activePersonal.push({ ruleId: restriction.ruleId, domain });
  }
  activePersonal.sort((a, b) => compareText(a.domain, b.domain) || compareText(a.ruleId, b.ruleId));

  const allowUnique = new Set<string>();
  for (const item of policy.allowList) {
    const domain = validateDomain(item, 'policy_invalid');
    assertNotReservedCanary(domain);
    allowUnique.add(domain);
  }
  const allowDomains = [...allowUnique].sort(compareText);

  // §4.3: C counts enabled category chunks only; a disabled category's domains compile to nothing.
  const chunkCount = (category: CategoryId): number =>
    !policy.categoryToggles[category] || categoryLists[category].length === 0
      ? 0
      : Math.ceil(categoryLists[category].length / CHUNK_SIZE_K);
  // Legacy records predate youtubeRestricted (ADR #377); absent means the phone default (on).
  const youtubeRestricted = policy.categoryToggles.adult && policy.youtubeRestricted !== false;
  const budget = computeRuleBudget({
    k: CHUNK_SIZE_K,
    chunksPerCategory: {
      adult: chunkCount('adult'),
      gambling: chunkCount('gambling'),
      social: chunkCount('social'),
    },
    personalCount: activePersonal.length,
    allowCount: allowDomains.length,
    safeSearchRuleCount:
      (policy.categoryToggles.adult ? SAFESEARCH_RULE_COUNT : 0) + (youtubeRestricted ? SAFESEARCH_YOUTUBE_RULE_COUNT : 0),
    family,
    quotas: input.quotas ?? null,
  });
  if (!budget.withinAllBudgets) throw new DnrCompileError('dnr_capacity_exceeded');

  const rules: DnrRule[] = [];
  const seenIds = new Set<number>();
  const addRule = (rule: DnrRule): void => {
    if (seenIds.has(rule.id)) throw new DnrCompileError('rule_id_conflict');
    seenIds.add(rule.id);
    rules.push(rule);
  };
  const redirectTarget = (category: BlockPageCategory, host?: string): DnrRedirect => {
    const query = host === undefined ? `category=${category}` : `category=${category}&host=${host}`;
    return redirectBase !== null
      ? { url: `${redirectBase}/blocked.html?${query}` }
      : { extensionPath: `/blocked.html?${query}` };
  };

  for (const category of CATEGORY_ORDER) {
    if (!policy.categoryToggles[category]) continue;
    const domains = categoryLists[category];
    const priorities = categoryPriorities(category);
    const chunks = chunkCount(category);
    for (let chunkIndex = 0; chunkIndex < chunks; chunkIndex += 1) {
      const requestDomains = domains.slice(chunkIndex * CHUNK_SIZE_K, (chunkIndex + 1) * CHUNK_SIZE_K);
      addRule({
        id: categoryRedirectRuleId(category, chunkIndex),
        priority: priorities.redirect,
        action: { type: 'redirect', redirect: redirectTarget(category) },
        condition: { requestDomains, resourceTypes: ['main_frame'] },
      });
      addRule({
        id: categoryFallbackRuleId(category, chunkIndex),
        priority: priorities.fallback,
        action: { type: 'block' },
        condition: { requestDomains: [...requestDomains], resourceTypes: [...typesSorted] },
      });
    }
  }

  for (let index = 0; index < activePersonal.length; index += 1) {
    const entry = activePersonal[index];
    addRule({
      id: personalRedirectRuleId(index),
      priority: PRIORITIES.personalRedirect,
      action: { type: 'redirect', redirect: redirectTarget('personal_rule', entry.domain) },
      condition: { requestDomains: [entry.domain], resourceTypes: ['main_frame'] },
    });
    addRule({
      id: personalFallbackRuleId(index),
      priority: PRIORITIES.personalFallback,
      action: { type: 'block' },
      condition: { requestDomains: [entry.domain], resourceTypes: [...typesSorted] },
    });
  }

  const allowChunks = allowDomains.length === 0 ? 0 : Math.ceil(allowDomains.length / CHUNK_SIZE_K);
  for (let index = 0; index < allowChunks; index += 1) {
    addRule({
      id: allowRuleId(index),
      priority: PRIORITIES.allow,
      action: { type: 'allow' },
      condition: {
        requestDomains: allowDomains.slice(index * CHUNK_SIZE_K, (index + 1) * CHUNK_SIZE_K),
        resourceTypes: [...typesSorted],
      },
    });
  }

  if (policy.categoryToggles.adult) {
    for (let index = 0; index < SAFESEARCH_RULE_TEMPLATES.length; index += 1) {
      const template = SAFESEARCH_RULE_TEMPLATES[index];
      const condition: DnrRule['condition'] = {
        requestDomains: [...template.requestDomains],
        resourceTypes: ['main_frame'],
      };
      if (template.urlFilter !== null) condition.urlFilter = template.urlFilter;
      addRule({
        id: safeSearchRuleId(index),
        priority: PRIORITIES.safeSearchRedirect,
        action: { type: 'redirect', redirect: { transform: template.transform } },
        condition,
      });
    }
    if (youtubeRestricted) {
      addRule({
        id: safeSearchRuleId(SAFESEARCH_RULE_COUNT),
        priority: PRIORITIES.safeSearchRedirect,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: SAFESEARCH_YOUTUBE_HEADER, operation: 'set', value: SAFESEARCH_YOUTUBE_HEADER_VALUE },
          ],
        },
        condition: {
          requestDomains: [...SAFESEARCH_YOUTUBE_HOSTS],
          resourceTypes: [...typesSorted],
        },
      });
    }
  }

  addRule({
    id: CANARY_RULE_ID,
    priority: PRIORITIES.canary,
    action: { type: 'block' },
    condition: {
      requestDomains: [CANARY_HOST],
      urlFilter: CANARY_URL_FILTER,
      resourceTypes: [...CANARY_RESOURCE_TYPES],
    },
  });

  const canonical = rules.map((rule) => canonicalizeDnrRule(rule)).sort((a, b) => a.id - b.id);
  for (const rule of canonical) validateCompiledRule(rule, allowedTypes, redirectBase);
  if (canonical.length !== budget.totalDynamicRules) throw new DnrCompileError('rule_invalid');

  const groupRuleSets = {} as Record<RuleGroupId, DnrRule[]>;
  const groupCounts = {} as Record<RuleGroupId, number>;
  for (const groupId of RULE_GROUP_IDS) {
    groupRuleSets[groupId] = [];
    groupCounts[groupId] = 0;
  }
  for (const rule of canonical) {
    const groupId = groupIdForRuleId(rule.id);
    if (groupId === null) throw new DnrCompileError('rule_invalid');
    groupRuleSets[groupId].push(rule);
    groupCounts[groupId] += 1;
  }
  const groups: CompiledGroup[] = [];
  for (const groupId of RULE_GROUP_IDS) {
    const rulesInGroup = groupRuleSets[groupId];
    const kind = groupKind(groupId);
    groups.push({
      groupId,
      kind,
      category: kind === 'category' ? (groupId.slice('category:'.length) as CategoryId) : null,
      rules: rulesInGroup,
      ruleCount: rulesInGroup.length,
      digestHex: await canonicalRuleDigestHex(rulesInGroup),
    });
  }
  const digestHex = await canonicalRuleDigestHex(canonical);

  return {
    compilerVersion: DNR_COMPILER_VERSION,
    k: CHUNK_SIZE_K,
    family,
    policyEpoch: policy.policyEpoch,
    revision: policy.revision,
    digestHex,
    ruleCount: canonical.length,
    categoryDomainCounts,
    categoryChunks: {
      adult: budget.chunksPerCategory.adult,
      gambling: budget.chunksPerCategory.gambling,
      social: budget.chunksPerCategory.social,
    },
    categoryToggles: { ...policy.categoryToggles },
    personalActiveCount: activePersonal.length,
    personalExpiredCount,
    allowCount: allowDomains.length,
    budget,
    groupCounts,
    groups,
    rules: canonical,
  };
}
