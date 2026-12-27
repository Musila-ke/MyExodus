#!/usr/bin/env node
// Focused probe: with the V1 manifest shape (<all_urls> optional, NOT granted), does a
// DNR `block` rule apply in Chrome? Step 0 permissionDegrade tested ON_CLICK on a manifest
// that declared <all_urls> as a REQUIRED host permission after it was already granted.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { HarnessServer } from './lib/server.mjs';
import { ChromiumBrowser } from './lib/chromium.mjs';
import { buildExtension } from './lib/ext.mjs';
import { loadFixtures } from './lib/fixtures.mjs';
import { CHROMIUM_TYPES, compileRules, computeBudget } from './compile-rules.mjs';

const ROOT = '/tmp/mx-quick';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const out = { startedAt: new Date().toISOString() };
try {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });

  const { catalogue, ...fixtures } = loadFixtures(process.cwd());
  const server = new HarnessServer();
  const port = await server.start();
  out.port = port;

  const k = 500;
  const budget = computeBudget(catalogue, fixtures, k);
  const { rules, digest } = compileRules(catalogue, fixtures, k, [...CHROMIUM_TYPES]);
  const text = JSON.stringify({ k, family: 'chromium', budget, digest, types: [...CHROMIUM_TYPES], rules });
  server.addRuleset('main-chrome-500', text);
  out.digest = digest;
  out.ruleCount = rules.length;

  const extDir = join(ROOT, 'ext');
  buildExtension({ family: 'chromium', destDir: extDir, serverPort: port, version: '0.0.1', requireAllUrls: false });
  out.manifest = JSON.parse((await import('node:fs')).readFileSync(join(extDir, 'manifest.json'), 'utf8'));

  const browser = new ChromiumBrowser({ id: 'chrome', binary: CHROME, profileDir: join(ROOT, 'profile') });
  await browser.launch();
  await browser.openTab();
  {
    const { targetId } = await browser.cdp.send('Target.createTarget', { url: 'chrome://extensions/' });
    const { sessionId } = await browser.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await browser.cdp.send('Runtime.enable', {}, sessionId);
    await sleep(1500);
    await browser.evaluateIn(sessionId, `(async () => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
    })()`);
    await browser.closeTarget(targetId);
  }
  const since = server.events.length;
  const extId = await browser.loadExtension(extDir);
  out.extId = extId;
  await server.waitForEvent('background_started', () => true, 25000, since);

  out.infoBefore = await server.sendCommand('info', {}, 30000);
  delete out.infoBefore.permissions;
  out.apply = await server.sendCommand('applyRules', { url: `http://127.0.0.1:${port}/ruleset/main-chrome-500`, mode: 'replace' }, 60000);
  out.readback = await server.sendCommand('readback', {}, 30000);

  const host = catalogue.adult[Math.floor(catalogue.adult.length / 2)];
  const url = `http://${host}:${port}/nav`;
  out.navHost = host;
  out.navUrl = url;

  const evBefore = server.events.length;
  const reqBefore = server.requests.length;
  const nav = await browser.navigate(url);
  await sleep(600);
  let href = null;
  try { href = await browser.evaluate('location.href'); } catch (e) { href = 'eval-error: ' + e.message; }
  const shown = server.events.slice(evBefore).filter((e) => e.name === 'blocked_page_shown');
  const reqs = server.requests.slice(reqBefore).filter((r) => r.host === host);
  out.ungrantedNav = {
    outcome: nav.outcome, errorText: nav.errorText ?? null, href,
    blockedEvents: shown.map((s) => s.data?.category), serverRequests: reqs.length,
  };

  // Now grant <all_urls> via permissions.request from an options page (user gesture not
  // available headless via CDP; use the options page button click like the matrix does).
  out.afterGrant = await (async () => {
    const evBeforeGrant = server.events.length;
    const optSid = await browser.openExtensionPage(extId, 'options.html');
    await sleep(800);
    const rect = await browser.evaluateIn(optSid, `(() => {
      const r = document.getElementById('grant').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await browser.clickInPage(optSid, rect.x, rect.y);
    const ev = await server
      .waitForEvent('permission_request_result', () => true, 15000, evBeforeGrant)
      .catch((e) => ({ name: 'timeout', data: { error: String(e) } }));
    await sleep(500);
    const info = await server.sendCommand('info', {}, 30000);
    return { rect, event: ev.data ?? null, allUrlsGranted: info.allUrlsGranted };
  })();

  const evBefore2 = server.events.length;
  const reqBefore2 = server.requests.length;
  const nav2 = await browser.navigate(url);
  await sleep(600);
  let href2 = null;
  try { href2 = await browser.evaluate('location.href'); } catch (e) { href2 = 'eval-error: ' + e.message; }
  const shown2 = server.events.slice(evBefore2).filter((e) => e.name === 'blocked_page_shown');
  const reqs2 = server.requests.slice(reqBefore2).filter((r) => r.host === host);
  out.grantedNav = {
    outcome: nav2.outcome, errorText: nav2.errorText ?? null, href: href2,
    blockedEvents: shown2.map((s) => s.data?.category), serverRequests: reqs2.length,
  };

  await browser.close();
  await server.stop();
  out.ok = true;
} catch (e) {
  out.ok = false;
  out.error = String(e?.stack ?? e);
}
writeFileSync(join(ROOT, 'result.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
