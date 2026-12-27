// Shared Step 0 fixtures: deterministic worst-case personal restrictions (B=500),
// allow-list entries (A=1000) and overlap picks from the real exported catalogue.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const CANARY_HOST = 'myexodus-53804.web.app';
export const CATEGORY_ORDER = Object.freeze(['adult', 'gambling', 'social']);

// Priority table (plan §4.3) — the only source of priorities.
export const PRIORITY = Object.freeze({
  allow: 1000,
  personalRedirect: 500,
  personalFallback: 499,
  adultRedirect: 130,
  adultFallback: 129,
  gamblingRedirect: 120,
  gamblingFallback: 119,
  socialRedirect: 110,
  socialFallback: 109,
  canary: 2000,
});

export const CATEGORY_SLOT = Object.freeze({ adult: 0, gambling: 1, social: 2 });

export const ID_RANGES = Object.freeze({
  categoryRedirectBase: 100000,
  categoryRedirectSlot: 100000,
  categoryFallbackBase: 500000,
  categoryFallbackSlot: 100000,
  personalRedirect: 1000000,
  personalFallback: 1001000,
  allowBase: 1100000,
  canary: 1200000,
});

export function loadCatalogue(ndjsonPath) {
  const byCategory = { adult: [], gambling: [], social: [] };
  for (const line of readFileSync(ndjsonPath, 'utf8').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line);
    byCategory[r.categoryId].push(r.domain);
  }
  return byCategory;
}

export function buildFixtures(catalogue) {
  const personalOverlap = {
    adult: catalogue.adult[0],
    gambling: catalogue.gambling[0],
    social: catalogue.social[0],
  };
  const allowOverlap = {
    adult: catalogue.adult[1],
    gambling: catalogue.gambling[1],
    social: catalogue.social[1],
  };
  const allowParent = catalogue.adult[2];

  const personal = [];
  for (let i = 1; i <= 497; i++) {
    personal.push(`p${String(i).padStart(4, '0')}.personal.mxprobe.test`);
  }
  personal.push(personalOverlap.adult, personalOverlap.gambling, personalOverlap.social);
  personal.sort();

  const allow = [];
  for (let i = 1; i <= 996; i++) {
    allow.push(`a${String(i).padStart(4, '0')}.allow.mxprobe.test`);
  }
  allow.push(allowOverlap.adult, allowOverlap.gambling, allowOverlap.social, allowParent);
  allow.sort();

  return { personal, allow, personalOverlap, allowOverlap, allowParent };
}

export function loadFixtures(step0Dir) {
  const catalogue = loadCatalogue(resolve(step0Dir, 'build/catalogue.ndjson'));
  return { catalogue, ...buildFixtures(catalogue) };
}
