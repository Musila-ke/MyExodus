// Deterministic DNR rule ID ranges and compiler constants (plan §4.3, Revision 2.1 §3).
import { DnrCompileError } from './ruleErrors.ts';
import { CATEGORY_ORDER, type CategoryId } from './priorities.ts';

// Version 2: personal-rule redirect URLs carry `&host=<domain>` so the block page can report
// the blocked site (owner directive 2026-12-31). Stored v1 activations recompile on sync.
export const DNR_COMPILER_VERSION = 2;
export const CHUNK_SIZE_K = 500;

// D8 canary host is the fixed Firebase Hosting origin; the rule is permanent and never removed.
export const CANARY_RULE_ID = 1200000;
export const CANARY_HOST = 'myexodus-53804.web.app';
export const CANARY_URL_FILTER = `||${CANARY_HOST}/_mx/dnr-probe^`;
export const CANARY_RESOURCE_TYPES: readonly string[] = Object.freeze(['xmlhttprequest']);

export const CATEGORY_SLOT: Readonly<Record<CategoryId, number>> = Object.freeze({
  adult: 0,
  gambling: 1,
  social: 2,
});
export const CATEGORY_SLOT_SIZE = 100000;
export const CATEGORY_REDIRECT_BASE = 100000;
export const CATEGORY_FALLBACK_BASE = 500000;
export const PERSONAL_REDIRECT_BASE = 1000000;
export const PERSONAL_FALLBACK_BASE = 1001000;
// D5 SafeSearch rewrite band sits below the allow-list band.
export const SAFESEARCH_REDIRECT_BASE = 1090000;
export const SAFESEARCH_REDIRECT_LAST = 1090999;
export const ALLOW_BASE = 1100000;

export const RULE_GROUP_IDS = Object.freeze([
  'category:adult',
  'category:gambling',
  'category:social',
  'personal',
  'safesearch',
  'allow',
  'canary',
] as const);
export type RuleGroupId = (typeof RULE_GROUP_IDS)[number];

export const OWNED_RULE_ID_RANGES: readonly (readonly [number, number])[] = Object.freeze([
  [100000, 499999],
  [500000, 899999],
  [1000000, 1000499],
  [1001000, 1001499],
  [SAFESEARCH_REDIRECT_BASE, SAFESEARCH_REDIRECT_LAST],
  [1100000, 1100999],
  [1200000, 1200000],
]);

export function isOwnedRuleId(id: number): boolean {
  if (!Number.isSafeInteger(id)) return false;
  for (const [low, high] of OWNED_RULE_ID_RANGES) {
    if (id >= low && id <= high) return true;
  }
  return false;
}

function checkedRuleId(id: number, low: number, high: number): number {
  if (!Number.isSafeInteger(id) || id < low || id > high) throw new DnrCompileError('rule_id_exhausted');
  return id;
}

export function categoryRedirectRuleId(category: CategoryId, chunkIndex: number): number {
  const slot = CATEGORY_SLOT[category];
  if (slot === undefined) throw new DnrCompileError('rule_invalid');
  const base = CATEGORY_REDIRECT_BASE + slot * CATEGORY_SLOT_SIZE;
  return checkedRuleId(base + chunkIndex, base, base + CATEGORY_SLOT_SIZE - 1);
}

export function categoryFallbackRuleId(category: CategoryId, chunkIndex: number): number {
  const slot = CATEGORY_SLOT[category];
  if (slot === undefined) throw new DnrCompileError('rule_invalid');
  const base = CATEGORY_FALLBACK_BASE + slot * CATEGORY_SLOT_SIZE;
  return checkedRuleId(base + chunkIndex, base, base + CATEGORY_SLOT_SIZE - 1);
}

export function personalRedirectRuleId(index: number): number {
  return checkedRuleId(PERSONAL_REDIRECT_BASE + index, 1000000, 1000499);
}

export function personalFallbackRuleId(index: number): number {
  return checkedRuleId(PERSONAL_FALLBACK_BASE + index, 1001000, 1001499);
}

export function safeSearchRuleId(index: number): number {
  return checkedRuleId(SAFESEARCH_REDIRECT_BASE + index, SAFESEARCH_REDIRECT_BASE, SAFESEARCH_REDIRECT_LAST);
}

export function allowRuleId(index: number): number {
  return checkedRuleId(ALLOW_BASE + index, 1100000, 1100999);
}

export function groupIdForRuleId(id: number): RuleGroupId | null {
  if (!Number.isSafeInteger(id)) return null;
  for (const category of CATEGORY_ORDER) {
    const slotOffset = CATEGORY_SLOT[category] * CATEGORY_SLOT_SIZE;
    const redirectBase = CATEGORY_REDIRECT_BASE + slotOffset;
    if (id >= redirectBase && id < redirectBase + CATEGORY_SLOT_SIZE) return `category:${category}`;
    const fallbackBase = CATEGORY_FALLBACK_BASE + slotOffset;
    if (id >= fallbackBase && id < fallbackBase + CATEGORY_SLOT_SIZE) return `category:${category}`;
  }
  if (id >= 1000000 && id <= 1000499) return 'personal';
  if (id >= 1001000 && id <= 1001499) return 'personal';
  if (id >= SAFESEARCH_REDIRECT_BASE && id <= SAFESEARCH_REDIRECT_LAST) return 'safesearch';
  if (id >= 1100000 && id <= 1100999) return 'allow';
  if (id === CANARY_RULE_ID) return 'canary';
  return null;
}
