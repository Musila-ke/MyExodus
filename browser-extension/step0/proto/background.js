// Step 0 disposable DNR feasibility probe. Talks only to the local harness server
// (MX_CONFIG.server) and, for the §4.8.1 canary, to myexodus-53804.web.app.
/* global MX_CONFIG */
if (typeof importScripts === 'function' && typeof MX_CONFIG === 'undefined') importScripts('config.js');
const X = typeof browser !== 'undefined' ? browser : chrome;
const cfg = globalThis.MX_CONFIG;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function errText(e) {
  return { name: e?.name ?? 'Error', message: e?.message ?? String(e), string: String(e) };
}

// ---------- canonical digest (must match compile-rules.mjs canonicalRules/canonicalDigest) ----------
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
function canonicalRules(rules) {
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
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- event POST queue ----------
const eventQueue = [];
let eventSending = false;
async function postEvent(name, data = {}) {
  eventQueue.push({ name, data, t: Date.now() });
  if (eventQueue.length > 500) eventQueue.shift();
  await flushEvents();
}
async function flushEvents() {
  if (eventSending) return;
  eventSending = true;
  while (eventQueue.length) {
    const e = eventQueue.shift();
    try {
      await fetch(cfg.server + '/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(e),
      });
    } catch {
      if (eventQueue.length < 200) eventQueue.unshift(e);
      break;
    }
  }
  eventSending = false;
}
setInterval(() => { flushEvents(); }, 1000);

X.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'blocked_page_shown') {
    postEvent('blocked_page_shown', { category: msg.category });
  }
  sendResponse({ ok: true });
  return true;
});

X.runtime.onInstalled.addListener((d) => postEvent('onInstalled', { reason: d.reason, previousVersion: d.previousVersion ?? null }));
X.runtime.onStartup.addListener(() => postEvent('onStartup', {}));
if (X.permissions?.onAdded) X.permissions.onAdded.addListener((p) => postEvent('permissions.onAdded', p));
if (X.permissions?.onRemoved) X.permissions.onRemoved.addListener((p) => postEvent('permissions.onRemoved', p));

// ---------- commands ----------
const DNR = X.declarativeNetRequest;

async function dnrConstants() {
  const out = {};
  for (const k of [
    'MAX_NUMBER_OF_DYNAMIC_RULES',
    'MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES',
    'MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES',
    'MAX_NUMBER_OF_SESSION_RULES',
    'MAX_NUMBER_OF_UNSAFE_SESSION_RULES',
  ]) {
    out[k] = DNR[k] ?? null;
  }
  return out;
}

async function cmdInfo() {
  const perms = await X.permissions.getAll();
  let allUrls = false;
  try { allUrls = await X.permissions.contains({ origins: ['<all_urls>'] }); } catch (e) { allUrls = 'error:' + e.message; }
  return {
    id: X.runtime.id,
    baseUrl: X.runtime.getURL(''),
    redirectBase: X.runtime.getURL('').replace(/\/$/, ''),
    version: X.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    permissions: perms,
    allUrlsGranted: allUrls,
    dnrConstants: await dnrConstants(),
    hasTestMatchOutcome: typeof DNR.testMatchOutcome === 'function',
    hasGetMatchedRules: typeof DNR.getMatchedRules === 'function',
    family: cfg.family,
    t: Date.now(),
  };
}

async function cmdApplyRules(args) {
  const out = { url: args.url, mode: args.mode ?? 'replace' };
  const t0 = performance.now();
  const res = await fetch(args.url, { cache: 'no-store' });
  const text = await res.text();
  out.fetchMs = +(performance.now() - t0).toFixed(1);
  out.status = res.status;
  out.jsonBytes = text.length;
  const t1 = performance.now();
  const parsed = JSON.parse(text);
  out.parseMs = +(performance.now() - t1).toFixed(1);
  const rules = parsed.rules;
  out.ruleCount = rules.length;
  out.expectedDigest = parsed.digest;
  out.budget = parsed.budget;
  let removeRuleIds;
  if ((args.mode ?? 'replace') === 'replace') {
    const existing = await DNR.getDynamicRules();
    removeRuleIds = existing.map((r) => r.id);
  }
  out.removedCount = removeRuleIds ? removeRuleIds.length : 0;
  const heapBefore = performance.memory ? performance.memory.usedJSHeapSize : null;
  const t2 = performance.now();
  try {
    await DNR.updateDynamicRules({ removeRuleIds, addRules: rules });
    out.dnrMs = +(performance.now() - t2).toFixed(1);
    out.ok = true;
  } catch (e) {
    out.dnrMs = +(performance.now() - t2).toFixed(1);
    out.ok = false;
    out.error = errText(e);
  }
  out.heapBefore = heapBefore;
  out.heapAfter = performance.memory ? performance.memory.usedJSHeapSize : null;
  out.totalMs = +(performance.now() - t0).toFixed(1);
  return out;
}

async function cmdReadback(args) {
  const t0 = performance.now();
  const rules = await DNR.getDynamicRules();
  const getMs = +(performance.now() - t0).toFixed(1);
  const t1 = performance.now();
  const canon = canonicalRules(rules);
  const s = stableStringify(canon);
  const digest = await sha256Hex(s);
  const digestMs = +(performance.now() - t1).toFixed(1);
  const out = {
    count: rules.length,
    digest,
    canonicalBytes: new TextEncoder().encode(s).length,
    getMs,
    digestMs,
    heapUsed: performance.memory ? performance.memory.usedJSHeapSize : null,
  };
  if (args?.includeIds) out.ids = rules.map((r) => r.id);
  if (args?.includeRules) out.rules = rules;
  return out;
}

async function cmdClearRules() {
  const existing = await DNR.getDynamicRules();
  const t0 = performance.now();
  await DNR.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id) });
  return { removed: existing.length, ms: +(performance.now() - t0).toFixed(1) };
}

async function cmdMatch(args) {
  if (typeof DNR.testMatchOutcome !== 'function') return { unsupported: true };
  const out = [];
  const t0 = performance.now();
  for (const req of args.requests) {
    try {
      const r = await DNR.testMatchOutcome({ url: req.url, type: req.type });
      out.push({ ...req, result: r });
    } catch (e) {
      out.push({ ...req, error: errText(e) });
    }
  }
  return { ms: +(performance.now() - t0).toFixed(1), results: out };
}

async function cmdCanary(args = {}) {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const challenge = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const base = args.base ?? 'https://myexodus-53804.web.app/_mx';
  const opts = { cache: 'no-store', credentials: 'omit', redirect: 'error' };
  const out = { challenge, base };
  try {
    const r = await fetch(`${base}/health?challenge=${challenge}`, opts);
    out.health1 = { status: r.status, body: (await r.text()).slice(0, 200), cacheControl: r.headers.get('cache-control') };
  } catch (e) { out.health1 = { error: errText(e) }; }
  try {
    const r = await fetch(`${base}/dnr-probe?challenge=${challenge}`, opts);
    out.probe = { resolved: true, status: r.status };
    try { await r.text(); } catch {}
  } catch (e) { out.probe = { resolved: false, error: errText(e) }; }
  try {
    const r = await fetch(`${base}/health?challenge=${challenge}`, opts);
    out.health2 = { status: r.status, body: (await r.text()).slice(0, 200) };
  } catch (e) { out.health2 = { error: errText(e) }; }
  out.passed =
    out.health1?.status === 200 && out.health1?.body === challenge &&
    out.health2?.status === 200 && out.health2?.body === challenge &&
    out.probe?.resolved === false;
  return out;
}

async function cmdAddRules(args) {
  const t0 = performance.now();
  try {
    await DNR.updateDynamicRules({ removeRuleIds: args.removeRuleIds ?? [], addRules: args.addRules ?? [] });
    return { ok: true, ms: +(performance.now() - t0).toFixed(1) };
  } catch (e) {
    return { ok: false, ms: +(performance.now() - t0).toFixed(1), error: errText(e) };
  }
}

async function cmdPermissionsRemove(args) {
  try {
    return { removed: await X.permissions.remove({ origins: args.origins }) };
  } catch (e) {
    return { error: errText(e) };
  }
}
async function cmdPermissionsRequest(args) {
  try {
    return { granted: await X.permissions.request({ origins: args.origins }) };
  } catch (e) {
    return { error: errText(e) };
  }
}
async function cmdGetRulesByIds(args) {
  const rules = await DNR.getDynamicRules({ ruleIds: args.ids });
  return { count: rules.length, rules };
}
async function cmdPing() {
  return { t: Date.now(), version: X.runtime.getManifest().version };
}
async function cmdOpenOptionsWindow() {
  const w = await X.windows.create({ url: X.runtime.getURL('options.html'), type: 'popup' });
  return { created: true, id: w?.id ?? null };
}
async function cmdReload() {
  // Delay so the /result POST for this command lands before the worker reloads.
  setTimeout(() => X.runtime.reload(), 600);
  return { reloading: true };
}

const COMMANDS = {
  info: cmdInfo,
  applyRules: cmdApplyRules,
  readback: cmdReadback,
  clearRules: cmdClearRules,
  match: cmdMatch,
  canary: cmdCanary,
  addRules: cmdAddRules,
  permissionsRemove: cmdPermissionsRemove,
  permissionsRequest: cmdPermissionsRequest,
  getRulesByIds: cmdGetRulesByIds,
  ping: cmdPing,
  reload: cmdReload,
  openOptionsWindow: cmdOpenOptionsWindow,
};

async function pollLoop() {
  for (;;) {
    try {
      const res = await fetch(cfg.server + '/commands', { cache: 'no-store' });
      if (res.status === 200) {
        const cmd = await res.json();
        let payload;
        try {
          const value = await COMMANDS[cmd.name](cmd.args ?? {});
          payload = { id: cmd.id, ok: true, value };
        } catch (e) {
          payload = { id: cmd.id, ok: false, error: errText(e) };
        }
        await fetch(cfg.server + '/result', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } else {
        await sleep(150);
      }
    } catch {
      await sleep(300);
    }
  }
}
// Keeps the Chromium MV3 service worker within its idle window (API calls reset the timer).
setInterval(() => { X.runtime.getPlatformInfo().catch(() => {}); }, 15000);

postEvent('background_started', { version: X.runtime.getManifest().version });
pollLoop();
