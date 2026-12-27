#!/usr/bin/env node
// Step 0 DNR rule compiler (plan §4.3, §8.3). Builds the worst-case ruleset for one candidate
// chunk size K: every category enabled, B=500 personal restrictions, A=1000 allow-list entries,
// permanent canary rule. Enforces budgets before emitting; never truncates.
//
// Usage: node compile-rules.mjs --k <K> --out <ruleset.json> [--family chromium|firefox]
//        [--types <comma-list>]
import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANARY_HOST,
  CATEGORY_ORDER,
  CATEGORY_SLOT,
  ID_RANGES,
  PRIORITY,
  loadCatalogue,
  buildFixtures,
} from './lib/fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// Chromium 121+ ResourceType enum; Firefox enum is validated empirically by the prototype probe.
export const CHROMIUM_TYPES = Object.freeze([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport',
  'webbundle', 'other',
]);

export const BUDGETS = Object.freeze({
  appTotal: 4500,
  maxPersonal: 500,
  maxAllow: 1000,
  chromiumTotal: 30000,
  chromiumUnsafe: 5000,
  firefoxTotal: 5000,
});

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

const CATEGORY_PRIORITY = Object.freeze({
  adult: [PRIORITY.adultRedirect, PRIORITY.adultFallback],
  gambling: [PRIORITY.gamblingRedirect, PRIORITY.gamblingFallback],
  social: [PRIORITY.socialRedirect, PRIORITY.socialFallback],
});

export function computeBudget(catalogue, fixtures, k) {
  const chunksPerCategory = {};
  let C = 0;
  for (const cat of CATEGORY_ORDER) {
    const n = Math.ceil(catalogue[cat].length / k);
    chunksPerCategory[cat] = n;
    C += n;
  }
  const B = fixtures.personal.length;
  const A = fixtures.allow.length;
  const allowRules = Math.ceil(A / k);
  const total = 2 * C + 2 * B + allowRules + 1;
  const unsafe = C + B;
  const safe = total - unsafe;
  const headroom = BUDGETS.appTotal - total;
  const failures = [];
  if (total > BUDGETS.appTotal) failures.push(`total ${total} > app cap ${BUDGETS.appTotal}`);
  if (B > BUDGETS.maxPersonal) failures.push(`B ${B} > ${BUDGETS.maxPersonal}`);
  if (A > BUDGETS.maxAllow) failures.push(`A ${A} > ${BUDGETS.maxAllow}`);
  if (total > BUDGETS.chromiumTotal) failures.push(`total ${total} > chromium ${BUDGETS.chromiumTotal}`);
  if (unsafe > BUDGETS.chromiumUnsafe) failures.push(`unsafe ${unsafe} > chromium ${BUDGETS.chromiumUnsafe}`);
  if (total > BUDGETS.firefoxTotal) failures.push(`total ${total} > firefox ${BUDGETS.firefoxTotal}`);
  return {
    k,
    chunksPerCategory,
    C,
    B,
    A,
    allowRules,
    categoryRedirectRules: C,
    categoryFallbackRules: C,
    personalRedirectRules: B,
    personalFallbackRules: B,
    totalDynamicRules: total,
    unsafeDynamicRules: unsafe,
    safeDynamicRules: safe,
    headroomToAppCap: headroom,
    withinAllBudgets: failures.length === 0,
    budgetFailures: failures,
  };
}

// Canonical form used by BOTH the Node compiler digest and the browser readback digest.
// Key order is fixed by stableStringify; domain/type arrays are sorted so readback order
// cannot mask a content difference and vice versa.
export function canonicalRules(rules) {
  return rules
    .map((r) => {
      const c = r.condition;
      const cond = {
        requestDomains: [...(c.requestDomains ?? [])].sort(),
        resourceTypes: [...(c.resourceTypes ?? [])].sort(),
      };
      // Firefox's getDynamicRules() returns unset optional fields as null, not absent.
      if (c.urlFilter != null) cond.urlFilter = c.urlFilter;
      const action = { type: r.action.type };
      if (r.action.redirect) {
        action.redirect = r.action.redirect.extensionPath != null
          ? { extensionPath: r.action.redirect.extensionPath }
          : { url: r.action.redirect.url };
      }
      return { id: r.id, priority: r.priority, action, condition: cond };
    })
    .sort((a, b) => a.id - b.id);
}

export function canonicalDigest(rules) {
  return createHash('sha256').update(stableStringify(canonicalRules(rules))).digest('hex');
}

export function compileRules(catalogue, fixtures, k, types, { redirectBase = null } = {}) {
  const rules = [];
  const ids = new Set();
  const add = (rule) => {
    if (ids.has(rule.id)) throw new Error(`duplicate rule id ${rule.id}`);
    ids.add(rule.id);
    rules.push(rule);
  };
  // Chromium: extensionPath; Firefox: absolute moz-extension:// URL from runtime.getURL()
  const redirectTo = (category) =>
    redirectBase
      ? { url: `${redirectBase}/blocked.html?category=${category}` }
      : { extensionPath: `/blocked.html?category=${category}` };

  for (const cat of CATEGORY_ORDER) {
    const domains = catalogue[cat];
    const [redirectPriority, fallbackPriority] = CATEGORY_PRIORITY[cat];
    const slot = CATEGORY_SLOT[cat];
    const chunkCount = Math.ceil(domains.length / k);
    if (chunkCount > 9999) throw new Error(`chunk count ${chunkCount} overruns slot ${cat}`);
    for (let c = 0; c < chunkCount; c++) {
      const requestDomains = domains.slice(c * k, (c + 1) * k);
      add({
        id: ID_RANGES.categoryRedirectBase + slot * ID_RANGES.categoryRedirectSlot + c,
        priority: redirectPriority,
        action: { type: 'redirect', redirect: redirectTo(cat) },
        condition: { requestDomains, resourceTypes: ['main_frame'] },
      });
      add({
        id: ID_RANGES.categoryFallbackBase + slot * ID_RANGES.categoryFallbackSlot + c,
        priority: fallbackPriority,
        action: { type: 'block' },
        condition: { requestDomains, resourceTypes: types },
      });
    }
  }

  fixtures.personal.forEach((domain, i) => {
    add({
      id: ID_RANGES.personalRedirect + i,
      priority: PRIORITY.personalRedirect,
      action: { type: 'redirect', redirect: redirectTo('personal_rule') },
      condition: { requestDomains: [domain], resourceTypes: ['main_frame'] },
    });
    add({
      id: ID_RANGES.personalFallback + i,
      priority: PRIORITY.personalFallback,
      action: { type: 'block' },
      condition: { requestDomains: [domain], resourceTypes: types },
    });
  });

  const allowChunks = Math.ceil(fixtures.allow.length / k);
  for (let j = 0; j < allowChunks; j++) {
    add({
      id: ID_RANGES.allowBase + j,
      priority: PRIORITY.allow,
      action: { type: 'allow' },
      condition: { requestDomains: fixtures.allow.slice(j * k, (j + 1) * k), resourceTypes: types },
    });
  }

  add({
    id: ID_RANGES.canary,
    priority: PRIORITY.canary,
    action: { type: 'block' },
    condition: {
      requestDomains: [CANARY_HOST],
      urlFilter: `||${CANARY_HOST}/_mx/dnr-probe^`,
      resourceTypes: ['xmlhttprequest'],
    },
  });

  rules.sort((a, b) => a.id - b.id);
  const digest = canonicalDigest(rules);
  return { rules, digest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const argValue = (name) => {
    const at = args.indexOf(name);
    return at >= 0 && at + 1 < args.length ? args[at + 1] : null;
  };
  const k = Number(argValue('--k'));
  const outPath = argValue('--out');
  const typesArg = argValue('--types');
  const family = argValue('--family') ?? 'chromium';
  const redirectBase = argValue('--redirect-base');
  if (!Number.isInteger(k) || k <= 0) {
    console.error('usage: compile-rules.mjs --k <K> --out <ruleset.json> [--family chromium|firefox] [--redirect-base moz-extension://uuid] [--types a,b,c]');
    process.exit(2);
  }
  if (family === 'firefox' && !redirectBase) {
    console.error('firefox rules require --redirect-base moz-extension://<uuid>');
    process.exit(2);
  }
  const types = typesArg ? typesArg.split(',').filter(Boolean) : [...CHROMIUM_TYPES];

  const catalogue = loadCatalogue(resolve(HERE, 'build/catalogue.ndjson'));
  const fixtures = buildFixtures(catalogue);
  const budget = computeBudget(catalogue, fixtures, k);

  if (!budget.withinAllBudgets) {
    console.error(JSON.stringify({ family, ...budget }, null, 2));
    console.error(`BUDGET REJECTED for K=${k}: ${budget.budgetFailures.join('; ')}`);
    process.exit(1);
  }

  const { rules, digest } = compileRules(catalogue, fixtures, k, types, { redirectBase });
  if (rules.length !== budget.totalDynamicRules) {
    throw new Error(`rule count ${rules.length} != formula ${budget.totalDynamicRules}`);
  }

  let maxConditionDomains = 0;
  let conditionDomainBytes = 0;
  for (const r of rules) {
    const n = r.condition.requestDomains?.length ?? 0;
    if (n > maxConditionDomains) maxConditionDomains = n;
    conditionDomainBytes += Buffer.byteLength(JSON.stringify(r.condition.requestDomains ?? []));
  }
  const json = JSON.stringify({ k, family, budget, digest, types, rules });
  const output = {
    k,
    family,
    digest,
    budget,
    ruleJsonBytes: Buffer.byteLength(json),
    maxConditionDomains,
    duplicatedDomainArrayBytes: conditionDomainBytes,
  };
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(outPath, json);
  }
  console.log(JSON.stringify(output, null, 2));
}
