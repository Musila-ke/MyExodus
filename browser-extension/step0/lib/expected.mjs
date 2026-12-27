// Independent oracle for Step 0 match/navigation expectations: a minimal DNR matcher
// over the compiled rules (suffix requestDomains, resourceTypes, the single canary urlFilter).
import { CANARY_HOST, CATEGORY_ORDER } from './fixtures.mjs';

export function domainMatches(requestDomain, pattern) {
  return requestDomain === pattern || requestDomain.endsWith('.' + pattern);
}

function urlFilterMatches(filter, u, host) {
  if (filter.startsWith('||')) {
    const rest = filter.slice(2);
    const slashAt = rest.indexOf('/');
    const dom = slashAt < 0 ? rest : rest.slice(0, slashAt);
    const path = slashAt < 0 ? '' : rest.slice(slashAt).replace(/\^$/, '');
    if (!domainMatches(host, dom)) return false;
    return (u.pathname + u.search).startsWith(path);
  }
  return u.href.includes(filter);
}

// Highest priority wins; equal priority ties break block > redirect > allow.
function rank(r) {
  const tie = r.action.type === 'block' ? 3 : r.action.type === 'redirect' ? 2 : 1;
  return r.priority * 10 + tie;
}

export function expectedForRules(rules, req) {
  const u = new URL(req.url);
  const host = u.hostname;
  const type = req.type ?? 'other';
  const matched = [];
  for (const r of rules) {
    const c = r.condition;
    if (!c.resourceTypes.includes(type)) continue;
    if (!(c.requestDomains ?? []).some((d) => domainMatches(host, d))) continue;
    if (c.urlFilter !== undefined && !urlFilterMatches(c.urlFilter, u, host)) continue;
    matched.push(r);
  }
  matched.sort((a, b) => rank(b) - rank(a));
  const w = matched[0] ?? null;
  return {
    matchedIds: matched.map((m) => m.id).sort((a, b) => a - b),
    winner: w
      ? { id: w.id, priority: w.priority, actionType: w.action.type, redirect: w.action.redirect ?? null }
      : null,
  };
}

export function buildMatchRequests(catalogue, fixtures, k, types) {
  const reqs = [];
  const add = (label, url, type) => reqs.push({ label, url, type });
  for (const cat of CATEGORY_ORDER) {
    const n = catalogue[cat].length;
    const idxs = new Map();
    const pick = (name, i) => { if (Number.isInteger(i) && i >= 0 && i < n && !idxs.has(i)) idxs.set(i, name); };
    pick('first', 0);
    pick('second', 1);
    pick('third', 2);
    pick('chunkEnd', (k - 1) % n);
    pick('chunkNext', k % n);
    pick('mid', Math.floor(n / 2));
    pick('last', n - 1);
    for (const [i, name] of idxs) add(`${cat}:${name}:main_frame`, `https://${catalogue[cat][i]}/probe`, 'main_frame');
    const midHost = catalogue[cat][Math.floor(n / 2)];
    add(`${cat}:nested-sub:main_frame`, `https://a.b.${midHost}/probe`, 'main_frame');
    add(`${cat}:nested-sub:script`, `https://a.b.${midHost}/probe.js`, 'script');
    add(`${cat}:mid:script`, `https://${midHost}/s.js`, 'script');
    add(`${cat}:last:image`, `https://${catalogue[cat][n - 1]}/i.png`, 'image');
  }
  const p = fixtures.personal[0];
  const a = fixtures.allow.find((d) => d.startsWith('a0001')) ?? 'a0001.allow.mxprobe.test';
  add('personal:synth:main_frame', `https://${p}/x`, 'main_frame');
  add('personal:synth:script', `https://${p}/x.js`, 'script');
  add('personal:synth:xmlhttprequest', `https://${p}/api`, 'xmlhttprequest');
  add('personal:overlap-adult:main_frame', `https://${catalogue.adult[0]}/x`, 'main_frame');
  add('personal:overlap-adult:image', `https://${catalogue.adult[0]}/i.png`, 'image');
  add('personal:overlap-gambling:main_frame', `https://${catalogue.gambling[0]}/x`, 'main_frame');
  add('personal:overlap-social:main_frame', `https://${catalogue.social[0]}/x`, 'main_frame');
  add('allow:synth:main_frame', `https://${a}/x`, 'main_frame');
  add('allow:synth:script', `https://${a}/x.js`, 'script');
  add('allow:overlap-adult:main_frame', `https://${catalogue.adult[1]}/x`, 'main_frame');
  add('allow:overlap-adult:script', `https://${catalogue.adult[1]}/x.js`, 'script');
  add('allow:overlap-gambling:main_frame', `https://${catalogue.gambling[1]}/x`, 'main_frame');
  add('allow:overlap-social:main_frame', `https://${catalogue.social[1]}/x`, 'main_frame');
  add('allow:parent:main_frame', `https://${catalogue.adult[2]}/x`, 'main_frame');
  add('allow:parent:sub:main_frame', `https://sub.${catalogue.adult[2]}/x`, 'main_frame');
  add('allow:parent:script', `https://${catalogue.adult[2]}/x.js`, 'script');
  add('neutral:main_frame', 'https://neutral.mxprobe.test/x', 'main_frame');
  add('neutral:script', 'https://neutral.mxprobe.test/x.js', 'script');
  add('canary:probe', `https://${CANARY_HOST}/_mx/dnr-probe?challenge=abcdef`, 'xmlhttprequest');
  add('canary:health', `https://${CANARY_HOST}/_mx/health?challenge=abcdef`, 'xmlhttprequest');
  for (const t of types) {
    add(`type:${t}:blocked-personal`, `https://${p}/t`, t);
    add(`type:${t}:allow`, `https://${a}/t`, t);
  }
  return reqs;
}

export function buildNavCases(catalogue, fixtures, k, port) {
  const mid = (cat) => catalogue[cat][Math.floor(catalogue[cat].length / 2)];
  const cases = [
    { label: 'adult:mid', host: mid('adult'), expect: { kind: 'redirect', category: 'adult' } },
    { label: 'gambling:last', host: catalogue.gambling[catalogue.gambling.length - 1], expect: { kind: 'redirect', category: 'gambling' } },
    { label: 'social:chunkEnd', host: catalogue.social[(k - 1) % catalogue.social.length], expect: { kind: 'redirect', category: 'social' } },
    { label: 'adult:chunkNext', host: catalogue.adult[k % catalogue.adult.length], expect: { kind: 'redirect', category: 'adult' } },
    { label: 'personal:synth', host: fixtures.personal[0], expect: { kind: 'redirect', category: 'personal_rule' } },
    { label: 'personal:overlap', host: catalogue.adult[0], expect: { kind: 'redirect', category: 'personal_rule' } },
    { label: 'allow:overlap', host: catalogue.adult[1], expect: { kind: 'navigated' } },
    { label: 'allow:parent', host: catalogue.adult[2], expect: { kind: 'navigated' } },
    { label: 'allow:parent-sub', host: `sub.${catalogue.adult[2]}`, expect: { kind: 'navigated' } },
    { label: 'neutral', host: 'neutral.mxprobe.test', expect: { kind: 'navigated' } },
  ];
  for (const c of cases) c.url = `http://${c.host}:${port}/nav`;
  return cases;
}

// testMatchOutcome return shapes differ between Chromium ({ruleId}) and Firefox ({rule}).
export function extractMatched(outcome) {
  const list = outcome?.matchedRules ?? [];
  const ids = [];
  for (const m of list) {
    let id = null;
    if (typeof m?.ruleId === 'number') id = m.ruleId;
    else if (typeof m?.rule?.id === 'number') id = m.rule.id;
    else if (typeof m?.id === 'number') id = m.id;
    ids.push(id);
  }
  return { count: list.length, ids };
}
