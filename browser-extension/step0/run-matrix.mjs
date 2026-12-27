#!/usr/bin/env node
// Step 0 DNR feasibility matrix runner (plan §7 Step 0, §12.3).
// Usage: node run-matrix.mjs --browsers chrome,edge,brave,opera,firefox --ks 500,750,1000,2000,5000
//        --out build/results/matrix.json [--headless 1]
import { spawn } from 'node:child_process';
import { openSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

import { HarnessServer } from './lib/server.mjs';
import { ChromiumBrowser, freePort, processTreeRssKb, killTree } from './lib/chromium.mjs';
import { FirefoxSession, FIREFOX_PREFS } from './lib/firefox.mjs';
import { buildExtension, buildSecondExtension, zipDir } from './lib/ext.mjs';
import { CANARY_HOST, CATEGORY_ORDER, loadCatalogue, buildFixtures } from './lib/fixtures.mjs';
import { CHROMIUM_TYPES, compileRules, computeBudget } from './compile-rules.mjs';
import {
  expectedForRules,
  buildMatchRequests,
  buildNavCases,
  extractMatched,
} from './lib/expected.mjs';

const STEP0 = dirname(fileURLToPath(import.meta.url));
const GECKODRIVER = '/tmp/mx-browsers/geckodriver';
const RUN_ROOT = '/tmp/mx-step0';

const BROWSERS = {
  chrome: { kind: 'chromium', binary: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  edge: { kind: 'chromium', binary: '/tmp/mx-browsers/apps/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
  brave: { kind: 'chromium', binary: '/tmp/mx-browsers/apps/Brave Browser.app/Contents/MacOS/Brave Browser' },
  opera: { kind: 'chromium', binary: '/tmp/mx-browsers/apps/Opera.app/Contents/MacOS/Opera' },
  firefox: { kind: 'firefox', persistent: true, binary: '/tmp/mx-browsers/apps/FirefoxESR.app/Contents/MacOS/firefox' },
  'firefox-release': { kind: 'firefox', persistent: false, binary: '/tmp/mx-browsers/apps/Firefox.app/Contents/MacOS/firefox' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function argValue(args, name) {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : null;
}

function tcpOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    setTimeout(() => done(false), 800);
  });
}

function waitEvent(server, name, timeoutMs, sinceCount, predicate = () => true) {
  return server.waitForEvent(name, predicate, timeoutMs, sinceCount);
}

function startRss(pid) {
  const st = { maxKb: 0, firstKb: null, lastKb: null, n: 0 };
  const tick = () => {
    const kb = processTreeRssKb(pid);
    if (kb != null) {
      if (st.firstKb == null) st.firstKb = kb;
      st.lastKb = kb;
      if (kb > st.maxKb) st.maxKb = kb;
      st.n++;
    }
  };
  tick();
  const timer = setInterval(tick, 150);
  return {
    stop() {
      clearInterval(timer);
      tick();
      return { maxKb: st.maxKb, firstKb: st.firstKb, lastKb: st.lastKb, samples: st.n };
    },
  };
}

function rank(r) {
  const tie = r.action.type === 'block' ? 3 : r.action.type === 'redirect' ? 2 : 1;
  return r.priority * 10 + tie;
}

function compileStats(rules, rulesText) {
  let maxConditionDomains = 0;
  let duplicatedDomainArrayBytes = 0;
  let maxRuleBytes = 0;
  for (const r of rules) {
    const n = r.condition.requestDomains?.length ?? 0;
    if (n > maxConditionDomains) maxConditionDomains = n;
    duplicatedDomainArrayBytes += Buffer.byteLength(JSON.stringify(r.condition.requestDomains ?? []));
    const b = Buffer.byteLength(JSON.stringify(r));
    if (b > maxRuleBytes) maxRuleBytes = b;
  }
  return { ruleCount: rules.length, ruleJsonBytes: Buffer.byteLength(rulesText), maxConditionDomains, maxRuleBytes, duplicatedDomainArrayBytes };
}

function waitExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (proc._exited) { resolve(true); return; }
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

async function firefoxUp({ binary, profileDir, serverPort, extraPrefs = {} }) {
  mkdirSync(profileDir, { recursive: true });
  const marionettePort = await freePort();
  const prefs = {
    ...FIREFOX_PREFS(serverPort),
    'marionette.port': marionettePort,
    'extensions.dnr.feedback': true,
    'xpinstall.signatures.required': false,
    ...extraPrefs,
  };
  writeFileSync(
    join(profileDir, 'user.js'),
    Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n',
  );
  const logFd = openSync(join(profileDir, 'firefox.log'), 'a');
  const proc = spawn(binary, ['-profile', profileDir, '-marionette', '-no-remote', '-headless'], {
    stdio: ['ignore', logFd, logFd],
  });
  proc._exited = false;
  proc.on('exit', () => { proc._exited = true; });
  const deadline = Date.now() + 45000;
  for (;;) {
    if (proc._exited) throw new Error('firefox exited during launch');
    if (await tcpOpen(marionettePort)) break;
    if (Date.now() > deadline) throw new Error('marionette port never opened');
    await sleep(200);
  }
  const session = new FirefoxSession({ binary, geckodriver: GECKODRIVER, connectExisting: true, marionettePort });
  await session.start();
  return { proc, session, marionettePort };
}

async function firefoxDown(proc, session) {
  try { if (proc?.pid) killTree(proc.pid); } catch {}
  try { if (session?.gdProc?.pid) killTree(session.gdProc.pid); } catch {}
  if (proc) await waitExit(proc, 5000);
  await sleep(500);
  if (proc && !proc._exited) { try { proc.kill('SIGKILL'); } catch {} }
}

function normalizeMatch(ctx, reqs, res) {
  const ruleById = new Map(ctx.rules.map((r) => [r.id, r]));
  const failures = [];
  let passCount = 0;
  for (let i = 0; i < reqs.length; i++) {
    const item = res.results[i];
    const label = item?.label ?? reqs[i].label;
    if (!item || item.error) {
      failures.push({ label, error: item?.error ?? 'missing result' });
      continue;
    }
    const expected = expectedForRules(ctx.rules, reqs[i]);
    const got = extractMatched(item.result);
    const gotRules = [];
    const unknownIds = [];
    for (const id of got.ids) {
      const r = ruleById.get(id);
      if (r) gotRules.push(r); else unknownIds.push(id);
    }
    gotRules.sort((a, b) => rank(b) - rank(a));
    const gotWinner = gotRules[0] ?? null;
    const gotType = gotWinner ? gotWinner.action.type : null;
    const expType = expected.winner ? expected.winner.actionType : null;
    const ok = gotType === expType && unknownIds.length === 0;
    if (ok) passCount++;
    else failures.push({
      label,
      expected: expType,
      got: gotType,
      expectedIds: expected.matchedIds.slice(0, 6),
      gotIds: got.ids.slice(0, 6),
      unknownIds,
    });
  }
  return { total: reqs.length, passCount, failureCount: failures.length, failures: failures.slice(0, 25), pass: failures.length === 0 };
}

async function runSuite(browserId, k, { catalogue, fixtures, headless }) {
  const spec = BROWSERS[browserId];
  const runDir = join(RUN_ROOT, `${browserId}-k${k}`);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const server = new HarnessServer();
  const port = await server.start(0);
  const serverBase = `http://127.0.0.1:${port}`;

  const ctx = {
    browserId, k, spec, server, port, serverBase, runDir,
    kind: spec.kind, persistent: !!spec.persistent, headless,
    catalogue, fixtures,
    pass: true, failures: [], legs: {},
    browser: null, ffProc: null, ffSession: null,
    currentVersion: '0.0.1',
  };

  const fail = (msg) => { ctx.pass = false; ctx.failures.push(msg); };

  const leg = async (name, fn) => {
    const t0 = Date.now();
    try {
      const v = await fn();
      const entry = { ...(v && typeof v === 'object' ? v : { value: v }), _ms: Date.now() - t0 };
      ctx.legs[name] = entry;
      if (entry.pass === false) fail(`${name}: ${String(JSON.stringify(entry.failures ?? entry.error ?? 'assert failed')).slice(0, 400)}`);
    } catch (e) {
      ctx.legs[name] = { error: String(e?.stack ?? e).slice(0, 1200), _ms: Date.now() - t0, pass: false };
      fail(`${name}: threw ${String(e?.message ?? e).slice(0, 300)}`);
    }
  };

  const evalJson = async (expr) => {
    const code = `JSON.stringify(${expr})`;
    if (ctx.kind === 'chromium') return JSON.parse(await ctx.browser.evaluate(code));
    return JSON.parse(await ctx.ffSession.execute(`return ${code};`));
  };

  const navExpect = async (c) => {
    const evBefore = server.events.length;
    const reqBefore = server.requests.length;
    let nav;
    if (ctx.kind === 'chromium') nav = await ctx.browser.navigate(c.url);
    else nav = await ctx.ffSession.navigate(c.url);
    await sleep(400);
    const shown = server.events.slice(evBefore).filter((e) => e.name === 'blocked_page_shown');
    const reqs = server.requests.slice(reqBefore).filter((r) => r.host === c.host);
    let href = null;
    try {
      href = ctx.kind === 'chromium' ? await ctx.browser.evaluate('location.href') : await ctx.ffSession.getUrl();
    } catch {}
    let pass;
    if (c.expect.kind === 'redirect') {
      pass = shown.length === 1 && shown[0].data?.category === c.expect.category
        && typeof href === 'string' && href.includes('/blocked.html?category=' + c.expect.category)
        && reqs.length === 0;
    } else {
      pass = shown.length === 0 && reqs.length >= 1
        && typeof href === 'string' && href.startsWith(`http://${c.host}:${port}/nav`);
    }
    return {
      label: c.label ?? c.host,
      host: c.host,
      expect: c.expect,
      pass,
      navOutcome: nav.outcome,
      navError: nav.errorText ?? nav.error?.error ?? null,
      href,
      blockedEvents: shown.map((s) => s.data?.category),
      serverRequests: reqs.length,
    };
  };

  const dpReload = async (browser, extId) => {
    const { targetId } = await browser.cdp.send('Target.createTarget', { url: 'chrome://extensions/' });
    const { sessionId } = await browser.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await browser.cdp.send('Runtime.enable', {}, sessionId);
    await sleep(1500);
    const res = await browser.evaluateIn(sessionId, `(async () => {
      const dp = globalThis.chrome && chrome.developerPrivate;
      if (!dp) return { err: 'no developerPrivate' };
      try { await dp.reload(${JSON.stringify(extId)}, { failQuietly: false }); return { ok: true }; }
      catch (e) { return { err: String((e && e.message) || e) }; }
    })()`).catch((e) => ({ err: String(e?.message ?? e) }));
    await browser.closeTarget(targetId);
    return res;
  };

  const wakeExt = async (browser, extId) => {
    const { targetId } = await browser.cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
    const { sessionId } = await browser.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await browser.cdp.send('Runtime.enable', {}, sessionId);
    await sleep(700);
    const res = await browser.evaluateIn(sessionId, `(async () => {
      try {
        if (!globalThis.chrome || !chrome.runtime || !chrome.runtime.id) return { ok: false, err: 'no-runtime' };
        const r = await chrome.runtime.sendMessage({ type: 'wake' });
        return { ok: true, id: chrome.runtime.id, reply: r ?? null };
      } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
    })()`).catch((e) => ({ ok: false, err: String(e?.message ?? e) }));
    await browser.closeTarget(targetId);
    return res;
  };

  // Firefox requires a user gesture for permissions.request(), and WebDriver refuses to
  // navigate to the moz-extension origin, so open the options page in a popup window via
  // windows.create, switch to that WebDriver handle and click #grant.
  // extensions.webextOptionalPermissionPrompts=false makes the prompt auto-resolve.
  const firefoxGrant = async () => {
    const evBefore = server.events.length;
    let origHandle = null;
    try { origHandle = await ctx.ffSession.currentHandle(); } catch {}
    await server.sendCommand('openOptionsWindow', {}, 15000);
    let clicked = false;
    let pageUrl = null;
    for (let attempt = 0; attempt < 12 && !clicked; attempt++) {
      await sleep(500);
      let handles = [];
      try { handles = await ctx.ffSession.handles(); } catch {}
      for (const h of handles) {
        if (h === origHandle) continue;
        try {
          await ctx.ffSession.switchTo(h);
          const u = await ctx.ffSession.getUrl();
          if (String(u).includes('options.html')) {
            pageUrl = u;
            const el = await ctx.ffSession.findElement('#grant');
            await ctx.ffSession.elementClick(el);
            clicked = true;
            break;
          }
        } catch {}
      }
    }
    if (origHandle) await ctx.ffSession.switchTo(origHandle).catch(() => {});
    const ev = await waitEvent(server, 'permission_request_result', 10000, evBefore).catch((e) => ({ name: 'timeout', data: { error: String(e) } }));
    await sleep(400);
    const info = await server.sendCommand('info', {}, 30000);
    return { clicked, pageUrl, event: ev.data ?? null, allUrlsGranted: info.allUrlsGranted };
  };

  try {
    const extDir = join(runDir, 'ext');
    const extVarDir = join(runDir, 'ext-var');
    const secondDir = join(runDir, 'second');
    const profileDir = join(runDir, 'profile');
    ctx.extDir = extDir;

    // ---------- prep: build + launch + install ----------
    if (spec.kind === 'chromium') {
      buildExtension({ family: 'chromium', destDir: extDir, serverPort: port, version: '0.0.1', requireAllUrls: true });
      const types = [...CHROMIUM_TYPES];
      const budget = computeBudget(catalogue, fixtures, k);
      const { rules, digest } = compileRules(catalogue, fixtures, k, types);
      const text = JSON.stringify({ k, family: 'chromium', budget, digest, types, rules });
      server.addRuleset(`main-${browserId}-${k}`, text);
      ctx.types = types; ctx.rules = rules; ctx.digest = digest; ctx.rulesText = text; ctx.budget = budget;
      ctx.baseUrl = null; ctx.redirectBase = null;
      ctx.browser = new ChromiumBrowser({
        id: browserId, binary: spec.binary, profileDir,
        extraArgs: headless ? ['--headless=new'] : [],
      });
      await ctx.browser.launch();
      await ctx.browser.openTab();
      // Unpacked extensions reloaded/restarted with developer mode off are disabled
      // (unsupportedDeveloperExtension); turn developer mode on before load.
      {
        const { targetId } = await ctx.browser.cdp.send('Target.createTarget', { url: 'chrome://extensions/' });
        const { sessionId } = await ctx.browser.cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await ctx.browser.cdp.send('Runtime.enable', {}, sessionId);
        await sleep(1500);
        ctx.devModeRes = await ctx.browser.evaluateIn(sessionId, `(async () => {
          try { await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }); return { ok: true }; }
          catch (e) { return { err: String((e && e.message) || e) }; }
        })()`).catch((e) => ({ err: String(e?.message ?? e) }));
        await ctx.browser.closeTarget(targetId);
      }
      const since = server.events.length;
      ctx.extId = await ctx.browser.loadExtension(extDir);
      await waitEvent(server, 'background_started', 25000, since);
      ctx.pid = ctx.browser.proc.pid;
    } else {
      buildExtension({ family: 'firefox', destDir: extDir, serverPort: port, version: '0.0.1', requireAllUrls: false });
      const ff = await firefoxUp({ binary: spec.binary, profileDir, serverPort: port });
      ctx.ffProc = ff.proc; ctx.ffSession = ff.session; ctx.marionettePort = ff.marionettePort;
      const since = server.events.length;
      let installPath = extDir;
      if (ctx.persistent) {
        ctx.xpiPath = join(runDir, 'step0-probe.xpi');
        zipDir(extDir, ctx.xpiPath);
        installPath = ctx.xpiPath;
      }
      ctx.addonInstallResult = await ctx.ffSession.addonInstall(installPath, { temporary: !ctx.persistent });
      await waitEvent(server, 'background_started', 25000, since);
      ctx.pid = ctx.ffProc.pid;
    }

    // ---------- info ----------
    await leg('info', async () => {
      const info = await server.sendCommand('info', {}, 30000);
      ctx.info0 = info;
      ctx.extId = info.id;
      ctx.baseUrl = info.baseUrl;
      ctx.redirectBase = info.baseUrl.replace(/\/$/, '');
      return {
        info: {
          id: info.id, baseUrl: info.baseUrl, version: info.version, userAgent: info.userAgent,
          allUrlsGranted: info.allUrlsGranted, hasTestMatchOutcome: info.hasTestMatchOutcome,
          hasGetMatchedRules: info.hasGetMatchedRules, dnrConstants: info.dnrConstants, family: info.family,
          permissionOrigins: info.permissions?.origins ?? null, permissions: info.permissions?.permissions ?? null,
        },
        pass: true,
      };
    });

    // ---------- Firefox: resource type probe + compile ----------
    if (spec.kind === 'firefox') {
      await leg('firefoxTypes', async () => {
        const accepted = [];
        const results = {};
        for (const t of CHROMIUM_TYPES) {
          const add = await server.sendCommand('addRules', {
            addRules: [{ id: 1999990, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['type-probe.mxprobe.test'], resourceTypes: [t] } }],
          }, 30000);
          results[t] = add.ok === true ? true : (add.error ?? true);
          if (add.ok === true) {
            accepted.push(t);
            await server.sendCommand('addRules', { removeRuleIds: [1999990] }, 30000).catch(() => {});
          }
        }
        ctx.types = accepted;
        const budget = computeBudget(catalogue, fixtures, k);
        const { rules, digest } = compileRules(catalogue, fixtures, k, accepted, { redirectBase: ctx.redirectBase });
        const text = JSON.stringify({ k, family: 'firefox', budget, digest, types: accepted, rules });
        server.addRuleset(`main-${browserId}-${k}`, text);
        ctx.rules = rules; ctx.digest = digest; ctx.rulesText = text; ctx.budget = budget;
        return { accepted, rejected: Object.fromEntries(Object.entries(results).filter(([, v]) => v !== true)), pass: accepted.length > 0 };
      });
    }

    await leg('compileInfo', async () => ({
      ...compileStats(ctx.rules, ctx.rulesText),
      budget: ctx.budget,
      digest: ctx.digest,
      pass: ctx.budget.withinAllBudgets === true && ctx.rules.length === ctx.budget.totalDynamicRules,
    }));

    // ---------- canary before rules (control: probe reachable) ----------
    await leg('canaryUnarmed', async () => {
      const c = await server.sendCommand('canary', {}, 60000);
      return {
        ...c,
        pass: c.health1?.status === 200 && c.health1?.body === c.challenge
          && c.probe?.resolved === true && c.probe?.status === 204
          && c.passed === false,
      };
    });

    // ---------- apply full rules ----------
    await leg('apply', async () => {
      const rss = startRss(ctx.pid);
      const t0 = Date.now();
      const applied = await server.sendCommand('applyRules', { url: `${serverBase}/ruleset/main-${browserId}-${k}`, mode: 'replace' }, 300000);
      const wallMs = Date.now() - t0;
      const mem = rss.stop();
      const pass = applied.ok === true && applied.ruleCount === ctx.rules.length && applied.expectedDigest === ctx.digest;
      return { applied, wallMs, rss: mem, expectedCount: ctx.rules.length, expectedDigest: ctx.digest, pass };
    });

    // ---------- full readback digest compare ----------
    await leg('readback', async () => {
      const rb = await server.sendCommand('readback', { includeIds: true }, 180000);
      const expectedIds = ctx.rules.map((r) => r.id);
      const idSet = new Set(rb.ids ?? []);
      const missingIds = expectedIds.filter((id) => !idSet.has(id)).slice(0, 10);
      const extraIds = (rb.ids ?? []).filter((id) => !expectedIds.includes(id)).slice(0, 10);
      const sorted = Array.isArray(rb.ids) && rb.ids.every((v, i, a) => i === 0 || a[i - 1] < v);
      const { ids, ...rest } = rb;
      const pass = rb.count === ctx.rules.length && rb.digest === ctx.digest && missingIds.length === 0 && extraIds.length === 0;
      return { ...rest, expectedDigest: ctx.digest, expectedCount: ctx.rules.length, sorted, missingIds, extraIds, pass };
    });

    // ---------- readback timing samples ----------
    await leg('readbackTimings', async () => {
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const r = await server.sendCommand('readback', {}, 120000);
        samples.push({ getMs: r.getMs, digestMs: r.digestMs, heapUsed: r.heapUsed ?? null, digestOk: r.digest === ctx.digest });
      }
      const stat = (key) => {
        const a = samples.map((s) => s[key]).filter((v) => typeof v === 'number').sort((x, y) => x - y);
        if (!a.length) return null;
        return { min: a[0], p50: a[Math.floor(a.length * 0.5)], p95: a[Math.min(a.length - 1, Math.floor(a.length * 0.95))], max: a[a.length - 1] };
      };
      return { samples, getMs: stat('getMs'), digestMs: stat('digestMs'), pass: samples.every((s) => s.digestOk) };
    });

    // ---------- Firefox: degraded (no host permission) native block before granting ----------
    if (spec.kind === 'firefox') {
      await leg('firefoxInitialDegrade', async () => {
        const host = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
        const url = `http://${host}:${port}/nav`;
        const evBefore = server.events.length;
        const reqBefore = server.requests.length;
        const nav = await ctx.ffSession.navigate(url);
        await sleep(500);
        let href = null;
        try { href = await ctx.ffSession.getUrl(); } catch {}
        const shown = server.events.slice(evBefore).filter((e) => e.name === 'blocked_page_shown');
        const reqs = server.requests.slice(reqBefore).filter((r) => r.host === host);
        const info = await server.sendCommand('info', {}, 30000);
        const blockedSignal = nav.outcome === 'error' || String(href ?? '').includes('neterror') || String(href ?? '').startsWith('about:neterror');
        const pass = info.allUrlsGranted === false && shown.length === 0 && reqs.length === 0 && blockedSignal;
        return {
          pass, allUrlsGranted: info.allUrlsGranted, navOutcome: nav.outcome,
          navError: nav.error?.error ?? nav.errorText ?? null, navErrorMessage: String(nav.error?.message ?? '').slice(0, 200),
          href, blockedEvents: shown.length, serverRequests: reqs.length,
        };
      });
      await leg('grant', async () => {
        const g = await firefoxGrant();
        return { ...g, pass: g.allUrlsGranted === true && g.event?.granted === true };
      });
    }

    // ---------- testMatchOutcome match matrix ----------
    await leg('match', async () => {
      const reqs = buildMatchRequests(catalogue, fixtures, k, ctx.types);
      const res = await server.sendCommand('match', { requests: reqs }, 300000);
      if (res.unsupported) return { unsupported: true, pass: false, reason: 'testMatchOutcome unavailable in this browser' };
      const norm = normalizeMatch(ctx, reqs, res);
      return { ...norm, ms: res.ms, resultCount: res.results?.length ?? 0 };
    });

    // ---------- main_frame navigation matrix ----------
    await leg('nav', async () => {
      const cases = buildNavCases(catalogue, fixtures, k, port);
      const out = [];
      let ok = true;
      for (const c of cases) {
        const r = await navExpect(c);
        out.push(r);
        if (!r.pass) ok = false;
      }
      return { pass: ok, cases: out };
    });

    // ---------- resource-type battery (server log is ground truth) ----------
    await leg('battery', async () => {
      const midAdult = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
      const allowHost = fixtures.allow.find((d) => d.startsWith('a0001')) ?? 'a0001.allow.mxprobe.test';
      const pairs = [
        { label: 'personal-synth', host: fixtures.personal[0], expectBlocked: true },
        { label: 'adult-mid', host: midAdult, expectBlocked: true },
        { label: 'allow-control', host: allowHost, expectBlocked: false },
      ];
      const out = [];
      let ok = true;
      for (const pair of pairs) {
        server.clearRequests();
        const url = `http://batterypage.mxprobe.test:${port}/battery/page.html?b=${pair.host}&p=${port}`;
        if (ctx.kind === 'chromium') await ctx.browser.navigate(url);
        else await ctx.ffSession.navigate(url);
        await sleep(3300);
        let state = null;
        try {
          state = await evalJson('({ b: window.__battery, done: window.__batteryDone, ran: window.__batteryScriptRan })');
        } catch (e) { state = { error: String(e) }; }
        const reqs = server.requests.filter((r) => r.host === pair.host);
        const paths = [...new Set(reqs.map((r) => r.path.split('?')[0]))];
        let pass;
        if (pair.expectBlocked) pass = reqs.length === 0 && state?.done === true;
        else pass = reqs.length > 0 && state?.ran === true && state?.b?.script === 'loaded';
        if (!pass) ok = false;
        out.push({
          label: pair.label, host: pair.host, expectBlocked: pair.expectBlocked, pass,
          serverRequests: reqs.length, paths, flags: state?.b ?? null, done: state?.done ?? null, scriptRan: state?.ran ?? null,
        });
      }
      return { pass: ok, pairs: out };
    });

    // ---------- cached-resource invalidation ----------
    await leg('cache', async () => {
      server.clearRequests();
      const read = () => evalJson('(window.__cachePage ? window.__cachePage() : null)');
      const url = `http://cachepage.mxprobe.test:${port}/cache/page.html?a=cacheassets.mxprobe.test&p=${port}`;
      if (ctx.kind === 'chromium') await ctx.browser.navigate(url);
      else await ctx.ffSession.navigate(url);
      await sleep(1000);
      const first = await read();
      const firstReqs = server.requests.filter((r) => r.host === 'cacheassets.mxprobe.test').length;
      const add = await server.sendCommand('addRules', {
        addRules: [{ id: 1900001, priority: 400, action: { type: 'block' }, condition: { requestDomains: ['cacheassets.mxprobe.test'], resourceTypes: ctx.types } }],
      }, 60000);
      await sleep(250);
      if (ctx.kind === 'chromium') await ctx.browser.reload();
      else await ctx.ffSession.refresh();
      await sleep(800);
      const second = await read();
      const secondReqs = server.requests.filter((r) => r.host === 'cacheassets.mxprobe.test').length - firstReqs;
      await server.sendCommand('addRules', { removeRuleIds: [1900001] }, 60000);
      await sleep(250);
      if (ctx.kind === 'chromium') await ctx.browser.reload();
      else await ctx.ffSession.refresh();
      await sleep(800);
      const third = await read();
      const pass = first?.scriptRan === true && first?.imgLoaded === true && first?.cssApplied === true
        && second?.scriptRan === false && second?.cssApplied === false && second?.imgLoaded === false
        && third?.scriptRan === true;
      return { pass, first, second, third, add: { ok: add.ok, ms: add.ms, error: add.error ?? null }, firstReqs, secondReqs };
    });

    // ---------- canary with rules armed ----------
    await leg('canaryArmed', async () => {
      const c = await server.sendCommand('canary', {}, 60000);
      return { ...c, pass: c.passed === true };
    });

    // ---------- dataset replacement in one DNR delta + restore ----------
    await leg('datasetReplace', async () => {
      const catalogueB = {
        adult: [...catalogue.adult.slice(0, 500), 'new-adult-domain.step0.mxprobe.test', ...catalogue.adult.slice(501)],
        gambling: catalogue.gambling,
        social: catalogue.social,
      };
      const budgetB = computeBudget(catalogueB, fixtures, k);
      const { rules: rulesB, digest: digestB } = compileRules(catalogueB, fixtures, k, ctx.types, ctx.redirectBase ? { redirectBase: ctx.redirectBase } : {});
      const textB = JSON.stringify({ k, budget: budgetB, digest: digestB, types: ctx.types, rules: rulesB });
      server.addRuleset(`dsb-${browserId}-${k}`, textB);
      const oldIds = ctx.rules.map((r) => r.id);
      const rss = startRss(ctx.pid);
      const t0 = Date.now();
      const delta = await server.sendCommand('addRules', { removeRuleIds: oldIds, addRules: rulesB }, 600000);
      const deltaWallMs = Date.now() - t0;
      const mem = rss.stop();
      const rbB = await server.sendCommand('readback', {}, 180000);
      const removedHost = catalogue.adult[500];
      const checks = [
        { label: 'removed-adult-500', host: removedHost, expect: { kind: 'navigated' } },
        { label: 'new-adult-domain', host: 'new-adult-domain.step0.mxprobe.test', expect: { kind: 'redirect', category: 'adult' } },
        { label: 'neighbor-499', host: catalogue.adult[499], expect: { kind: 'redirect', category: 'adult' } },
        { label: 'neighbor-501', host: catalogue.adult[501], expect: { kind: 'redirect', category: 'adult' } },
      ];
      for (const c of checks) c.url = `http://${c.host}:${port}/nav`;
      const navResults = [];
      let navOk = true;
      for (const c of checks) {
        const r = await navExpect(c);
        navResults.push(r);
        if (!r.pass) navOk = false;
      }
      const restore = await server.sendCommand('applyRules', { url: `${serverBase}/ruleset/main-${browserId}-${k}`, mode: 'replace' }, 600000);
      const rbA = await server.sendCommand('readback', {}, 180000);
      const pass = delta.ok === true && rbB.digest === digestB && rbB.count === rulesB.length && navOk
        && restore.ok === true && rbA.digest === ctx.digest;
      return {
        pass, delta: { ok: delta.ok, ms: delta.ms, wallMs: deltaWallMs, error: delta.error ?? null, removedRules: oldIds.length, addedRules: rulesB.length },
        rss: mem, readbackB: { count: rbB.count, digestOk: rbB.digest === digestB, getMs: rbB.getMs },
        nav: navResults, restore: { ok: restore.ok, dnrMs: restore.dnrMs, totalMs: restore.totalMs },
        readbackA: { count: rbA.count, digestOk: rbA.digest === ctx.digest },
      };
    });

    // ---------- permission degradation while active ----------
    if (spec.kind === 'chromium') {
      await leg('permissionDegrade', async () => {
        const midHost = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
        const url = `http://${midHost}:${port}/nav`;
        const infoBefore = await server.sendCommand('info', {}, 30000);
        const permTab = {
          targetId: (await ctx.browser.cdp.send('Target.createTarget', { url: 'chrome://extensions/' })).targetId,
        };
        permTab.sessionId = (await ctx.browser.cdp.send('Target.attachToTarget', { targetId: permTab.targetId, flatten: true })).sessionId;
        await ctx.browser.cdp.send('Runtime.enable', {}, permTab.sessionId);
        await sleep(1500);
        const setSiteAccess = (mode) => ctx.browser.evaluateIn(permTab.sessionId, `(async () => {
          const dp = globalThis.chrome && chrome.developerPrivate;
          if (!dp) return { err: 'no developerPrivate' };
          try {
            await dp.updateExtensionConfiguration({ extensionId: ${JSON.stringify(ctx.extId)}, hostAccess: ${JSON.stringify(mode)} });
            const info = await dp.getExtensionInfo(${JSON.stringify(ctx.extId)});
            return { ok: true, siteAccess: info.siteAccess, hostAccess: info.hostAccess ?? null };
          } catch (e) { return { err: String((e && e.message) || e) }; }
        })()`);
        let setRes, restoreRes, infoDeg, infoRestored, degraded;
        try {
          setRes = await setSiteAccess('ON_CLICK').catch((e) => ({ err: String(e) }));
          await sleep(600);
          infoDeg = await server.sendCommand('info', {}, 30000);
          const evBefore = server.events.length;
          const reqBefore = server.requests.length;
          const nav = await ctx.browser.navigate(url);
          await sleep(500);
          let href = null;
          try { href = await ctx.browser.evaluate('location.href'); } catch {}
          const shown = server.events.slice(evBefore).filter((e) => e.name === 'blocked_page_shown');
          const reqs = server.requests.slice(reqBefore).filter((r) => r.host === midHost);
          const degradedBlocked = nav.outcome === 'error' && shown.length === 0 && reqs.length === 0;
          degraded = { outcome: nav.outcome, errorText: nav.errorText ?? null, href, blockedEvents: shown.length, serverRequests: reqs.length, pass: degradedBlocked };
        } finally {
          restoreRes = await setSiteAccess('ON_ALL_SITES').catch((e) => ({ err: String(e) }));
          await sleep(700);
          try { infoRestored = await server.sendCommand('info', {}, 30000); } catch (e) { infoRestored = { error: String(e.message ?? e) }; }
        }
        const nav2 = await navExpect({ host: midHost, url, expect: { kind: 'redirect', category: 'adult' }, label: 'after-restore' });
        const pass = infoBefore.allUrlsGranted === true && infoDeg?.allUrlsGranted === false && degraded?.pass === true
          && infoRestored.allUrlsGranted === true && nav2.pass;
        await ctx.browser.closeTarget(permTab.targetId);
        return {
          pass, setRes, restoreRes,
          allUrls: { before: infoBefore.allUrlsGranted, degraded: infoDeg?.allUrlsGranted ?? null, restored: infoRestored?.allUrlsGranted ?? null },
          degradedNav: degraded,
          afterRestore: nav2,
        };
      });
    } else {
      await leg('permissionDegrade', async () => {
        const midHost = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
        const url = `http://${midHost}:${port}/nav`;
        const rm = await server.sendCommand('permissionsRemove', { origins: ['<all_urls>'] }, 30000);
        await sleep(500);
        const infoDeg = await server.sendCommand('info', {}, 30000);
        const evBefore = server.events.length;
        const reqBefore = server.requests.length;
        const nav = await ctx.ffSession.navigate(url);
        await sleep(500);
        let href = null;
        try { href = await ctx.ffSession.getUrl(); } catch {}
        const shown = server.events.slice(evBefore).filter((e) => e.name === 'blocked_page_shown');
        const reqs = server.requests.slice(reqBefore).filter((r) => r.host === midHost);
        const blockedSignal = nav.outcome === 'error' || String(href ?? '').includes('neterror');
        const degradedBlocked = blockedSignal && shown.length === 0 && reqs.length === 0;
        const g = await firefoxGrant();
        const nav2 = await navExpect({ host: midHost, url, expect: { kind: 'redirect', category: 'adult' }, label: 'after-restore' });
        const pass = rm.removed === true && infoDeg.allUrlsGranted === false && degradedBlocked
          && g.allUrlsGranted === true && nav2.pass;
        return {
          pass, remove: rm,
          allUrls: { degraded: infoDeg.allUrlsGranted, regranted: g.allUrlsGranted },
          degradedNav: {
            outcome: nav.outcome, error: nav.error?.error ?? null,
            errorMessage: String(nav.error?.message ?? '').slice(0, 200),
            href, blockedEvents: shown.length, serverRequests: reqs.length, pass: degradedBlocked,
          },
          regrant: g, afterRestore: nav2,
        };
      });
    }

    // ---------- second DNR extension (interference + precedence) ----------
    await leg('secondExtension', async () => {
      const marks = {}; const m0 = Date.now(); const mk = (n) => { marks[n] = Date.now() - m0; };
      buildSecondExtension({ family: spec.kind === 'chromium' ? 'chromium' : 'firefox', destDir: secondDir });
      let installRes;
      if (ctx.kind === 'chromium') {
        installRes = await ctx.browser.loadExtension(secondDir);
      } else {
        if (ctx.persistent) {
          const xpi2 = join(runDir, 'second.xpi');
          zipDir(secondDir, xpi2);
          installRes = await ctx.ffSession.addonInstall(xpi2, { temporary: false }).catch((e) => ({ error: String(e.message ?? e) }));
        } else {
          installRes = await ctx.ffSession.addonInstall(secondDir, { temporary: true }).catch((e) => ({ error: String(e.message ?? e) }));
        }
      }
      await sleep(1800);
      mk('installed');
      const navBlock = await (async () => {
        const host = 'second-ext-block.mxprobe.test';
        const evBefore = server.events.length;
        const reqBefore = server.requests.length;
        let nav;
        if (ctx.kind === 'chromium') nav = await ctx.browser.navigate(`http://${host}:${port}/nav`);
        else nav = await ctx.ffSession.navigate(`http://${host}:${port}/nav`);
        await sleep(400);
        let href = null;
        try { href = ctx.kind === 'chromium' ? await ctx.browser.evaluate('location.href') : await ctx.ffSession.getUrl(); } catch {}
        const reqs = server.requests.slice(reqBefore).filter((r) => r.host === host);
        const shown = server.events.slice(evBefore).filter((e) => e.name === 'blocked_page_shown');
        const blocked = reqs.length === 0 && shown.length === 0 && (nav.outcome === 'error' || String(nav.errorText ?? '').includes('ERR_BLOCKED') || String(nav.error?.error ?? '').length > 0);
        return { pass: blocked, navOutcome: nav.outcome, navError: nav.errorText ?? nav.error?.error ?? null, errorMessage: String(nav.error?.message ?? '').slice(0, 160), href, serverRequests: reqs.length };
      })();
      // precedence: main-ext allow (priority 1000) vs second-ext block (priority 3000)
      const addAllow = await server.sendCommand('addRules', {
        addRules: [{ id: 1900002, priority: 1000, action: { type: 'allow' }, condition: { requestDomains: ['second-ext-override.mxprobe.test'], resourceTypes: ctx.types } }],
      }, 60000);
      await sleep(300);
      const navOverride = await (async () => {
        const host = 'second-ext-override.mxprobe.test';
        const reqBefore = server.requests.length;
        let nav;
        if (ctx.kind === 'chromium') nav = await ctx.browser.navigate(`http://${host}:${port}/nav`);
        else nav = await ctx.ffSession.navigate(`http://${host}:${port}/nav`);
        await sleep(400);
        let href = null;
        try { href = ctx.kind === 'chromium' ? await ctx.browser.evaluate('location.href') : await ctx.ffSession.getUrl(); } catch {}
        const reqs = server.requests.slice(reqBefore).filter((r) => r.host === host);
        const blocked = reqs.length === 0 && (nav.outcome === 'error' || String(nav.errorText ?? '').includes('ERR_BLOCKED'));
        return { blocked, navOutcome: nav.outcome, navError: nav.errorText ?? nav.error?.error ?? null, href, serverRequests: reqs.length };
      })();
      await server.sendCommand('addRules', { removeRuleIds: [1900002] }, 60000);
      mk('override-nav');
      const midHost = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
      const navMain = await navExpect({ host: midHost, url: `http://${midHost}:${port}/nav`, expect: { kind: 'redirect', category: 'adult' }, label: 'main-still-enforced' });
      mk('main-nav');
      const rb = await server.sendCommand('readback', {}, 180000);
      mk('readback');
      const pass = navBlock.pass && navMain.pass && rb.digest === ctx.digest && addAllow.ok === true;
      return {
        pass, marks, secondExt: installRes, blockedBySecond: navBlock,
        precedenceOverride: { ...navOverride, expected: 'blocked (second-ext priority 3000 > main allow 1000)' },
        mainStillEnforced: navMain, digestOk: rb.digest === ctx.digest,
      };
    });

    // ---------- extension update 0.0.1 -> 0.0.2 ----------
    await leg('extensionUpdate', async () => {
      const manifestPath = join(extDir, 'manifest.json');
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      m.version = '0.0.2';
      writeFileSync(manifestPath, JSON.stringify(m, null, 2));
      const since = server.events.length;
      let updateInstall = null;
      let reloadRes = null;
      if (ctx.kind === 'chromium') {
        reloadRes = await dpReload(ctx.browser, ctx.extId);
      } else if (!ctx.persistent) {
        await server.sendCommand('reload', {}, 10000).catch((e) => ({ error: String(e.message ?? e) }));
      } else {
        const xpiV2 = join(runDir, 'step0-probe-v002.xpi');
        zipDir(extDir, xpiV2);
        updateInstall = await ctx.ffSession.addonInstall(xpiV2, { temporary: false }).catch((e) => ({ error: String(e.message ?? e) }));
      }
      const started = await waitEvent(server, 'background_started', 20000, since, (e) => String(e.data?.version) === '0.0.2').catch((e) => ({ error: String(e) }));
      await sleep(400);
      let info;
      try { info = await server.sendCommand('info', {}, 20000); } catch (e) { info = { error: String(e.message ?? e) }; }
      const onInstalled = server.events.slice(since).filter((e) => e.name === 'onInstalled').map((e) => e.data);
      let rb;
      if (info.error) rb = { error: 'skipped', count: null, digest: null };
      else rb = await server.sendCommand('readback', {}, 60000);
      ctx.currentVersion = info.version ?? ctx.currentVersion;
      const pass = info.version === '0.0.2' && rb.digest === ctx.digest && rb.count === ctx.rules.length;
      return {
        pass, updateInstall, reloadRes, version: info.version ?? null, infoError: info.error ?? null,
        digestOk: rb.digest === ctx.digest, count: rb.count,
        onInstalled, backgroundStarted: started?.data ?? started?.error ?? null,
        recentEvents: server.events.slice(since).map((e) => e.name).slice(-12),
      };
    });

    // ---------- cold restart x2 ----------
    await leg('restart', async () => {
      if (ctx.kind === 'firefox' && !ctx.persistent) {
        return { skipped: 'release Firefox refuses unsigned persistent add-ons; restart legs run on Firefox ESR 153.9.0esr', pass: true };
      }
      const attempts = [];
      let ok = true;
      for (let i = 1; i <= 2; i++) {
        let res = null;
        if (ctx.kind === 'chromium') {
          try { await ctx.browser.close(); } catch {}
          await sleep(800);
          const since = server.events.length;
          const t0 = Date.now();
          ctx.browser = new ChromiumBrowser({
            id: browserId, binary: spec.binary, profileDir, keepProfile: true,
            extraArgs: headless ? ['--headless=new'] : [],
          });
          await ctx.browser.launch();
          await ctx.browser.openTab();
          await sleep(1200);
          const autoLoaded = server.events.slice(since).some((e) => e.name === 'background_started');
          let loadErr = null;
          let id = null;
          let loadPath = 'auto';
          let wake = await wakeExt(ctx.browser, ctx.extId);
          if (!autoLoaded && !wake?.ok) {
            // Profile did not persist the extension (CDP-only load): re-add it via CDP. Chrome
            // treats that as a fresh install whose persisted dynamic rules are not applied to
            // the matcher until the next rule update, so kick with a no-op allow rule.
            loadPath = 'cdp';
            try { id = await ctx.browser.loadExtension(extDir); } catch (e) { loadErr = String(e?.message ?? e); }
            wake = await wakeExt(ctx.browser, ctx.extId);
            await server.sendCommand('addRules', { addRules: [{ id: 1999998, priority: 1, action: { type: 'allow' }, condition: { requestDomains: ['noop.mxprobe.test'], resourceTypes: ctx.types } }] }, 30000).catch(() => {});
            await server.sendCommand('addRules', { removeRuleIds: [1999998] }, 30000).catch(() => {});
          }
          const started = await waitEvent(server, 'background_started', 25000, since).catch((e) => ({ error: String(e) }));
          const coldStartMs = Date.now() - t0;
          ctx.pid = ctx.browser.proc.pid;
          let info;
          try { info = await server.sendCommand('info', {}, 30000); } catch (e) { info = { error: String(e.message ?? e) }; }
          let rb = { count: null, digest: null };
          let matchNorm = { total: 0, passCount: 0, pass: false, failures: [{ error: 'skipped: info failed' }] };
          let nav = { pass: false, href: null, blockedEvents: [] };
          let can = { passed: false };
          if (!info.error) {
            rb = await server.sendCommand('readback', {}, 180000);
            const sampleReqs = buildMatchRequests(catalogue, fixtures, k, ctx.types).filter((_, idx) => idx % 7 === 0);
            const m = await server.sendCommand('match', { requests: sampleReqs }, 120000);
            matchNorm = m.unsupported ? { pass: false, unsupported: true } : normalizeMatch(ctx, sampleReqs, m);
            const midHost = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
            nav = await navExpect({ host: midHost, url: `http://${midHost}:${port}/nav`, expect: { kind: 'redirect', category: 'adult' }, label: `restart-${i}` });
            can = await server.sendCommand('canary', {}, 60000);
          }
          const digestOk = rb.digest === ctx.digest && rb.count === ctx.rules.length;
          const idResolved = id ?? (wake?.ok ? wake.id : null);
          const pass = idResolved === ctx.extId && !info.error && info.version === ctx.currentVersion && digestOk && matchNorm.pass && nav.pass && can.passed === true;
          res = {
            attempt: i, pass, coldStartMs, extIdSame: idResolved === ctx.extId, loadPath, loadErr, wake, version: info.version ?? null,
            infoError: info.error ?? null, digestOk, ruleCount: rb.count,
            match: { total: matchNorm.total, passCount: matchNorm.passCount, pass: matchNorm.pass, failures: matchNorm.failures?.slice(0, 5) ?? null },
            nav: { pass: nav.pass, href: nav.href, blockedEvents: nav.blockedEvents }, canaryPass: can.passed === true,
            started: started?.data ?? started?.error ?? null,
            recentEvents: server.events.slice(since).map((e) => e.name).slice(-12),
          };
        } else {
          await firefoxDown(ctx.ffProc, ctx.ffSession);
          const since = server.events.length;
          const t0 = Date.now();
          const marks = {}; const mk = (n) => { marks[n] = Date.now() - t0; };
          const ff = await firefoxUp({ binary: spec.binary, profileDir, serverPort: port });
          mk('up');
          ctx.ffProc = ff.proc; ctx.ffSession = ff.session; ctx.marionettePort = ff.marionettePort;
          const started = await waitEvent(server, 'background_started', 25000, since).catch((e) => ({ error: String(e) }));
          mk('started');
          const coldStartMs = Date.now() - t0;
          ctx.pid = ctx.ffProc.pid;
          const info = await server.sendCommand('info', {}, 30000);
          mk('info');
          const rb = await server.sendCommand('readback', {}, 180000);
          mk('readback');
          const digestOk = rb.digest === ctx.digest && rb.count === ctx.rules.length;
          const baseUrlSame = info.baseUrl === ctx.baseUrl;
          const sampleReqs = buildMatchRequests(catalogue, fixtures, k, ctx.types).filter((_, idx) => idx % 7 === 0);
          const m = await server.sendCommand('match', { requests: sampleReqs }, 120000);
          mk('match');
          const matchNorm = m.unsupported ? { pass: false, unsupported: true } : normalizeMatch(ctx, sampleReqs, m);
          const midHost = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
          const nav = await navExpect({ host: midHost, url: `http://${midHost}:${port}/nav`, expect: { kind: 'redirect', category: 'adult' }, label: `restart-${i}` });
          mk('nav');
          const can = await server.sendCommand('canary', {}, 60000);
          mk('canary');
          // second ext must still be present and blocking after restart
          const host2 = 'second-ext-block.mxprobe.test';
          const reqBefore = server.requests.length;
          let nav2;
          nav2 = await ctx.ffSession.navigate(`http://${host2}:${port}/nav`);
          await sleep(350);
          mk('second');
          const reqs2 = server.requests.slice(reqBefore).filter((r) => r.host === host2);
          const secondStillBlocks = reqs2.length === 0 && nav2.outcome === 'error';
          const pass = info.version === ctx.currentVersion && digestOk && baseUrlSame && matchNorm.pass && nav.pass && can.passed === true && secondStillBlocks;
          res = {
            attempt: i, pass, coldStartMs, marks, version: info.version, digestOk, ruleCount: rb.count, baseUrlSame,
            match: { total: matchNorm.total, passCount: matchNorm.passCount, pass: matchNorm.pass, failures: matchNorm.failures?.slice(0, 5) ?? null },
            nav: { pass: nav.pass, href: nav.href, blockedEvents: nav.blockedEvents }, canaryPass: can.passed === true,
            secondExtStillBlocks: secondStillBlocks, started: started?.data ?? started?.error ?? null,
          };
        }
        attempts.push(res);
        if (!res.pass) ok = false;
      }
      return { pass: ok, attempts };
    });
  } catch (e) {
    ctx.pass = false;
    ctx.fatal = String(e?.stack ?? e).slice(0, 2000);
  } finally {
    try { if (ctx.browser) await ctx.browser.close(); } catch {}
    try { if (ctx.ffSession) await ctx.ffSession.quit(); } catch {}
    try { if (ctx.ffProc && !ctx.ffProc._exited) { killTree(ctx.ffProc.pid); ctx.ffProc.kill('SIGKILL'); } } catch {}
    try { await server.stop(); } catch {}
    await sleep(300);
    let logTail = null;
    try {
      const lp = join(runDir, 'profile', 'firefox.log');
      if (existsSync(lp)) logTail = readFileSync(lp, 'utf8').slice(-3000);
    } catch {}
    try { rmSync(runDir, { recursive: true, force: true }); } catch {}
    const out = {
      browser: browserId,
      k,
      finishedAt: new Date().toISOString(),
      pass: ctx.pass,
      failures: ctx.failures,
      legs: ctx.legs,
    };
    if (ctx.fatal) out.fatal = ctx.fatal;
    if (!ctx.pass && logTail) out.firefoxLogTail = logTail;
    return out;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const browserIds = (argValue(args, '--browsers') ?? 'chrome,edge,brave,opera,firefox').split(',').filter(Boolean);
  const ks = (argValue(args, '--ks') ?? '500,750,1000,2000,5000').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const outPath = argValue(args, '--out') ?? join(STEP0, 'build/results/matrix.json');
  const headless = (argValue(args, '--headless') ?? '1') !== '0';

  mkdirSync(RUN_ROOT, { recursive: true });
  mkdirSync(dirname(outPath), { recursive: true });

  const catalogue = loadCatalogue(join(STEP0, 'build/catalogue.ndjson'));
  const fixtures = buildFixtures(catalogue);
  const catalogueCounts = {
    adult: catalogue.adult.length,
    gambling: catalogue.gambling.length,
    social: catalogue.social.length,
    total: catalogue.adult.length + catalogue.gambling.length + catalogue.social.length,
  };

  let store = { meta: {}, results: {} };
  if (existsSync(outPath)) {
    try { store = JSON.parse(readFileSync(outPath, 'utf8')); } catch { store = { meta: {}, results: {} }; }
  }
  store.meta = {
    startedAt: store.meta?.startedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    catalogueCounts,
    fixtures: { personal: fixtures.personal.length, allow: fixtures.allow.length },
    acquisition: JSON.parse(readFileSync(join(STEP0, 'acquisition.json'), 'utf8')),
    budgetCandidates: Object.fromEntries([100, 250, 500, 750, 1000, 2000, 5000].map((kk) => [kk, computeBudget(catalogue, fixtures, kk)])),
  };
  const writeStore = () => writeFileSync(outPath, JSON.stringify(store));

  for (const browserId of browserIds) {
    if (!BROWSERS[browserId]) { console.error(`unknown browser ${browserId}`); process.exit(2); }
    for (const k of ks) {
      const key = `${browserId}:${k}`;
      const budget = computeBudget(catalogue, fixtures, k);
      if (!budget.withinAllBudgets) {
        store.results[key] = { browser: browserId, k, pass: false, budgetRejected: true, budget };
        writeStore();
        console.log(`[${browserId} K=${k}] BUDGET-REJECTED ${budget.budgetFailures.join('; ')}`);
        continue;
      }
      const started = Date.now();
      console.log(`[${browserId} K=${k}] running...`);
      const res = await runSuite(browserId, k, { catalogue, fixtures, headless });
      res.wallMs = Date.now() - started;
      store.results[key] = res;
      writeStore();
      const failedLegs = Object.entries(res.legs).filter(([, v]) => v.pass === false).map(([n]) => n);
      console.log(`[${browserId} K=${k}] ${res.pass ? 'PASS' : 'FAIL'} in ${Math.round(res.wallMs / 1000)}s${failedLegs.length ? ' failedLegs=' + failedLegs.join(',') : ''}${res.fatal ? ' fatal=' + res.fatal.slice(0, 200) : ''}`);
    }
  }
  store.meta.updatedAt = new Date().toISOString();
  writeStore();
  console.log(`wrote ${outPath}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
