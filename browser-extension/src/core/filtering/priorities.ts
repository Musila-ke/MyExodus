// Shared DNR priority table (plan §4.3) — the only source of rule priorities.
export const PRIORITIES = Object.freeze({
  allow: 1000,
  personalRedirect: 500,
  personalFallback: 499,
  adultRedirect: 130,
  adultFallback: 129,
  gamblingRedirect: 120,
  gamblingFallback: 119,
  socialRedirect: 110,
  socialFallback: 109,
  // D5 SafeSearch rewrite band: below every block/allow decision so a user block still wins.
  safeSearchRedirect: 100,
  canary: 2000,
});

export const CATEGORY_ORDER = Object.freeze(['adult', 'gambling', 'social'] as const);
export type CategoryId = (typeof CATEGORY_ORDER)[number];

// Fixed category enum accepted by blocked.html (src/ui/blocked/blocked.ts).
export const BLOCK_PAGE_CATEGORIES = Object.freeze(['adult', 'gambling', 'social', 'personal_rule'] as const);
export type BlockPageCategory = (typeof BLOCK_PAGE_CATEGORIES)[number];

export interface CategoryPriorities {
  redirect: number;
  fallback: number;
}

export function categoryPriorities(category: CategoryId): CategoryPriorities {
  if (category === 'adult') return { redirect: PRIORITIES.adultRedirect, fallback: PRIORITIES.adultFallback };
  if (category === 'gambling') {
    return { redirect: PRIORITIES.gamblingRedirect, fallback: PRIORITIES.gamblingFallback };
  }
  if (category === 'social') return { redirect: PRIORITIES.socialRedirect, fallback: PRIORITIES.socialFallback };
  throw new Error(`unknown category: ${String(category)}`);
}
