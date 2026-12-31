#!/usr/bin/env node
// Step 15 packed-build validation (plan §7 Step 15, §12.4, §12.7; D7; Rev 2.2 §2.10).
// Loads the packaged ZIP output (never the dev source tree) into a real browser and
// checks the build claims: manifest contract, every page rendering, honest unpaired
// status, canary host reachability from the extension background, no dev-only
// permissions, and the private-window coverage toggle + normal/incognito blocking.
// Writes one JSON result file; exits 1 if any check fails.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { ChromiumBrowser } from '../step0/lib/chromium.mjs';
import { FirefoxSession } from '../step0/lib/firefox.mjs';
import { sleep } from '../step0/lib/cdp.mjs';
import { startAutoAllow } from './auto-allow.mjs';

const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FIREFOX_BIN = '/tmp/mx-browsers/apps/Firefox.app/Contents/MacOS/firefox';
const GECKODRIVER = '/tmp/mx-browsers/bin/geckodriver';
const GECKO_ID = 'myexodus-browser-extension@myexodus-53804.web.app';
const CANARY_BASE = 'https://myexodus-53804.web.app';
const PROBE_URL = 'http://step15-block-probe.mxprobe.test/nav';

const FIREFOX_PREFS = {
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'browser.aboutwelcome.enabled': false,
  'browser.newtabpage.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'app.update.enabled': false,
  'app.update.auto': false,
  'extensions.update.enabled': false,
  'extensions.webextOptionalPermissionPrompts': false,
  'browser.sessionstore.resume_from_crash': false,
  'browser.tabs.warnOnClose': false,
  'browser.startup.page': 0,
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1];
  return out;
}

function assertChecks(checks, name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) });
}

function expectText(checks, page, text, needles) {
  const lower = text.toLowerCase();
  for (const n of needles) assertChecks(checks, `${page} contains ${JSON.stringify(n)}`, lower.includes(n.toLowerCase()));
}

function extractZip(zipPath, dir) {
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', dir], { stdio: 'pipe' });
  execFileSync('unzip', ['-t', zipPath], { stdio: 'pipe' });
}

function manifestChecks(checks, manifest, zipBase) {
  assertChecks(checks, 'manifest_version is 3', manifest.manifest_version === 3);
  assertChecks(checks, 'manifest name MyExodus', manifest.name === 'MyExodus');
  const perms = [...(manifest.permissions ?? [])].sort();
  assertChecks(checks, 'permissions are the exact V1 set', JSON.stringify(perms) === JSON.stringify(['alarms', 'declarativeNetRequest', 'storage', 'unlimitedStorage']), perms);
  assertChecks(checks, 'optional_host_permissions has <all_urls> only', JSON.stringify(manifest.optional_host_permissions) === JSON.stringify(['<all_urls>']));
  assertChecks(checks, 'required host_permissions has no <all_urls>', Array.isArray(manifest.host_permissions) && !manifest.host_permissions.includes('<all_urls>'));
  assertChecks(checks, 'required host_permissions includes the canary host', (manifest.host_permissions ?? []).includes('https://myexodus-53804.web.app/*'));
  assertChecks(checks, 'no content_scripts', manifest.content_scripts === undefined);
  const zipVersion = zipBase.match(/-(\d+\.\d+\.\d+)\.zip$/)?.[1];
  assertChecks(checks, 'manifest version matches zip filename', manifest.version === zipVersion, { manifest: manifest.version, zip: zipVersion });
}

const INCOGNITO_ALLOW_PROBE = `new Promise((success) => { try { if (!globalThis.chrome || !chrome.extension || !chrome.extension.isAllowedIncognitoAccess) return success('NO_API'); chrome.extension.isAllowedIncognitoAccess((v) => success(v)); } catch (e) { success('ERR:' + e.message); } })`;

async function chromiumRun({ zipPath, extractDir, browserBin, checks }) {
  const browser = new ChromiumBrowser({ id: 'chrome', binary: browserBin, profileDir: join(extractDir, '..', 'chrome-profile') });
  const result = { family: 'chromium', binary: browserBin };
  try {
    await browser.launch();
    await browser.openTab();
    const extId = await browser.loadExtension(extractDir);
    result.extId = extId;
    result.ua = browser.version?.Browser ?? null;
    assertChecks(checks, 'chromium extension loaded from extracted zip', typeof extId === 'string' && extId.length > 0);

    // Opening a page engages the runtime message path, which wakes the service worker.
    const popupSid = await browser.openExtensionPage(extId, 'popup.html');
    await sleep(1800);
    const popupText = await browser.evaluateIn(popupSid, 'document.body.innerText');
    result.popupText = popupText;
    expectText(checks, 'popup', popupText, [
      'Not protecting',
      'Site access is not granted for all sites',
      'Not covered',
      'Pair browser',
      'Sync now',
      'Open settings',
      'Adult content',
      'Betting',
      'Social media',
    ]);
    assertChecks(checks, 'popup did not fall back to background-unreachable', !popupText.includes('did not respond'));

    let swSession = null;
    for (let i = 0; i < 40 && !swSession; i++) {
      const targets = await browser.cdp.send('Target.getTargets');
      const sw = targets.targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
      if (sw) {
        const { sessionId } = await browser.cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
        await browser.cdp.send('Runtime.enable', {}, sessionId);
        swSession = sessionId;
      } else await sleep(250);
    }
    assertChecks(checks, 'service worker target present', Boolean(swSession));
    if (swSession) {
      const sw = await browser.evaluateIn(swSession, `(async () => {
        const m = chrome.runtime.getManifest();
        const contains = await chrome.permissions.contains({ origins: ['<all_urls>'] });
        const all = await chrome.permissions.getAll();
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        const challenge = 'step15-packed-' + Date.now() + '-a1b2';
        let healthStatus = null, healthText = null, healthError = null;
        let probeStatus = null, probeError = null;
        try {
          const r = await fetch(${JSON.stringify(CANARY_BASE)} + '/_mx/health?challenge=' + challenge, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
          healthStatus = r.status; healthText = await r.text();
        } catch (e) { healthError = String((e && e.message) || e); }
        try {
          const r = await fetch(${JSON.stringify(CANARY_BASE)} + '/_mx/dnr-probe?challenge=' + challenge, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
          probeStatus = r.status;
        } catch (e) { probeError = String((e && e.message) || e); }
        return {
          runtimeId: chrome.runtime.id, version: m.version,
          permissions: m.permissions, hostPermissions: m.host_permissions,
          optionalHostPermissions: m.optional_host_permissions,
          allUrlsGranted: contains, grantedOrigins: all.origins ?? [],
          dynamicRuleCount: rules.length, challenge, healthStatus, healthText, healthError, probeStatus, probeError,
        };
      })()`);
      result.serviceWorker = sw;
      assertChecks(checks, 'extension background runtime id matches', sw.runtimeId === extId);
      assertChecks(checks, 'extension background reports manifest version', sw.version === JSON.parse(readFileSync(join(extractDir, 'manifest.json'), 'utf8')).version);
      assertChecks(checks, 'all-sites host access is NOT granted on fresh install', sw.allUrlsGranted === false);
      assertChecks(checks, 'no optional origin granted on fresh install', !(sw.grantedOrigins ?? []).includes('<all_urls>'));
      assertChecks(checks, 'zero dynamic rules before pairing', sw.dynamicRuleCount === 0, sw.dynamicRuleCount);
      assertChecks(checks, 'canary /_mx/health is 200 from the background', sw.healthStatus === 200 && sw.healthError === null, sw.healthError);
      assertChecks(checks, 'canary /_mx/health echoes the challenge', sw.healthText === sw.challenge);
      assertChecks(checks, 'canary /_mx/dnr-probe is 204 while unarmed', sw.probeStatus === 204 && sw.probeError === null, sw.probeError);
    }

    const optionsSid = await browser.openExtensionPage(extId, 'options.html');
    await sleep(1800);
    const optionsText = await browser.evaluateIn(optionsSid, 'document.body.innerText');
    result.optionsText = optionsText;
    expectText(checks, 'options', optionsText, [
      'Device and settings',
      'Grant site access',
      'Setup guide',
      'Coverage limits',
      'Privacy scope',
      'Pending unpair',
      'Pair browser',
      'Request unpair',
      'Not paired',
      'Not covered',
      'Allow in Incognito',
    ]);
    assertChecks(checks, 'options status resolved (no Checking)', !optionsText.includes('Checking'));

    const onbSid = await browser.openExtensionPage(extId, 'onboarding.html');
    await sleep(1200);
    const onbText = await browser.evaluateIn(onbSid, 'document.body.innerText');
    result.onboardingText = onbText;
    expectText(checks, 'onboarding', onbText, ['Set up this browser', 'Site access', 'Private windows', 'Current coverage', 'Not covered', 'Coverage limits', 'Pair this browser', 'Open settings']);

    const blockedAdultSid = await browser.openExtensionPage(extId, 'blocked.html?category=adult');
    await sleep(900);
    const blockedAdultText = await browser.evaluateIn(blockedAdultSid, 'document.body.innerText');
    const blockedAdultVisible = await browser.evaluateIn(blockedAdultSid, "getComputedStyle(document.body).display !== 'none'");
    result.blockedAdultText = blockedAdultText;
    assertChecks(checks, 'blocked adult page renders', blockedAdultText.includes('Adult content is blocked') && blockedAdultVisible === true);

    const blockedGenericSid = await browser.openExtensionPage(extId, 'blocked.html');
    await sleep(900);
    const blockedGenericText = await browser.evaluateIn(blockedGenericSid, 'document.body.innerText');
    result.blockedGenericText = blockedGenericText;
    assertChecks(checks, 'blocked generic page renders without echoing category', blockedGenericText.includes('Site blocked') && !blockedGenericText.includes('Adult content is blocked'));

    const pairingSid = await browser.openExtensionPage(extId, 'pairing.html');
    await sleep(900);
    const pairingText = await browser.evaluateIn(pairingSid, 'document.body.innerText');
    result.pairingText = pairingText;
    const pairingDomText = await browser.evaluateIn(pairingSid, 'document.body.textContent');
    expectText(checks, 'pairing', pairingText, ['Pair this browser', 'Start pairing', 'Pairing starts in the exact browser profile']);
    // #188 hides inactive phases (display:none !important); the approved-phase copy stays in the
    // packaged page but must not show in idle visible text.
    const pairingHides = String(pairingDomText).includes('Eight-digit confirmation code') && !pairingText.includes('Eight-digit confirmation code');
    assertChecks(checks, 'pairing hides the approved-phase code copy until approved', pairingHides, { domHasCopy: String(pairingDomText).includes('Eight-digit confirmation code'), hidden: !pairingText.includes('Eight-digit confirmation code') });

    // Revision 2.2 §2.10/§2.11: private-window coverage flips not_covered -> covered -> not_covered
    // through the browser's own permission; with the permission on, an armed rule redirects a
    // normal-window navigation to the block page and intercepts an incognito-window navigation
    // before the matched domain loads; with it off, the extension cannot open an incognito window.
    const priv = {};
    result.privateWindow = priv;
    priv.isAllowedBefore = await browser.evaluateIn(pairingSid, INCOGNITO_ALLOW_PROBE);
    assertChecks(checks, 'chromium fresh install reports incognito access not allowed', priv.isAllowedBefore === false, priv.isAllowedBefore);

    const permTab = { targetId: (await browser.cdp.send('Target.createTarget', { url: 'chrome://extensions/' })).targetId };
    permTab.sessionId = (await browser.cdp.send('Target.attachToTarget', { targetId: permTab.targetId, flatten: true })).sessionId;
    await browser.cdp.send('Runtime.enable', {}, permTab.sessionId);
    await sleep(1500);
    priv.developerMode = await browser.evaluateIn(permTab.sessionId, `(async () => { try { await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }); return { ok: true }; } catch (e) { return { err: String((e && e.message) || e) }; } })()`).catch((e) => ({ err: String(e) }));
    const toggleIncognito = (on) => browser.evaluateIn(permTab.sessionId, `(async () => { try { await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extId)}, incognitoAccess: ${on ? 'true' : 'false'} }); const i = await chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extId)}); return { ok: true, incognitoAccess: i.incognitoAccess }; } catch (e) { return { err: String((e && e.message) || e) }; } })()`).catch((e) => ({ err: String(e) }));

    const waitOptions = async (predicate, timeoutMs = 25000) => {
      const t0 = Date.now();
      let last = { text: '', url: null, sid: null, targetId: null };
      while (Date.now() - t0 < timeoutMs) {
        const prevTarget = browser.optTab?.targetId ?? null;
        let sid;
        try {
          sid = await browser.openExtensionPage(extId, 'options.html');
        } catch {
          // Opera can refuse a new tab for a moment while the toggle reloads the extension.
          await sleep(500);
          continue;
        }
        if (prevTarget && prevTarget !== browser.optTab?.targetId) await browser.closeTarget(prevTarget);
        await sleep(1300);
        const url = await browser.evaluateIn(sid, 'location.href').catch(() => null);
        const text = await browser.evaluateIn(sid, 'document.body.innerText').catch(() => '');
        last = { text, url, sid, targetId: browser.optTab?.targetId ?? null };
        if (predicate(String(text))) return last;
        await sleep(500);
      }
      return last;
    };

    priv.toggleOn = await toggleIncognito(true);
    const onPage = await waitOptions((t) => t.includes('Private windows are covered') && !t.includes('Not covered'));
    priv.afterOn = {
      url: onPage.url,
      coveredLine: onPage.text.includes('Private windows are covered'),
      notCovered: onPage.text.includes('Not covered'),
      allowed: onPage.sid ? await browser.evaluateIn(onPage.sid, INCOGNITO_ALLOW_PROBE).catch(() => null) : null,
    };
    assertChecks(checks, 'chromium incognito toggle ON flips coverage to Covered', priv.afterOn.coveredLine && !priv.afterOn.notCovered);
    assertChecks(checks, 'chromium isAllowedIncognitoAccess is true after the toggle', priv.afterOn.allowed === true, priv.afterOn.allowed);

    if (onPage.sid && String(onPage.url).startsWith('chrome-extension://')) {
      // Same user path as production: click #grant-access on the options page (permissions.request).
      // Chrome's native host-permission dialog only resolves on a real click (permissions_api.cc
      // has no auto-accept path outside test-only ScopedTestDialogAutoConfirm). Observed human
      // allow times ran 2.5-19.5 s; auto-allow.mjs presses Allow via macOS AX when the host is
      // Accessibility-trusted, otherwise the operator clicks Allow — poll up to 45 s.
      const grantPoint = await browser.evaluateIn(onPage.sid, `(() => { const el = document.getElementById('grant-access'); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; const top = document.elementFromPoint(x, y); return { x, y, disabled: el.disabled, label: el.textContent, topEl: top ? (top.id || top.tagName) : null }; })()`).catch(() => null);
      priv.grantClick = grantPoint;
      if (grantPoint) {
        const allowStop = startAutoAllow(browser.proc?.pid);
        priv.autoAllow = allowStop.mode;
        await browser.clickInPage(onPage.sid, grantPoint.x, grantPoint.y);
        const tGrant = Date.now();
        priv.grantPollMs = null;
        while (Date.now() - tGrant < 45000) {
          await sleep(500);
          priv.grantStatus = await browser.evaluateIn(onPage.sid, `(document.getElementById('site-access-status') || {}).textContent || ''`).catch(() => null);
          priv.allUrlsAfterGrant = await browser.evaluateIn(onPage.sid, `chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false)`).catch((e) => ({ err: String(e) }));
          if (priv.allUrlsAfterGrant === true) { priv.grantPollMs = Date.now() - tGrant; break; }
        }
        allowStop.stop();
      }
      assertChecks(checks, 'chromium site access granted through the options button', priv.allUrlsAfterGrant === true, priv.allUrlsAfterGrant);

      // Arm one redirect rule from the service worker (same shape the compiler emits).
      let swSid2 = null;
      for (let i = 0; i < 40 && !swSid2; i++) {
        const targets = await browser.cdp.send('Target.getTargets');
        const sw = targets.targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
        if (sw) {
          swSid2 = (await browser.cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;
          await browser.cdp.send('Runtime.enable', {}, swSid2);
        } else await sleep(250);
      }
      priv.armed = swSid2
        ? await browser.evaluateIn(swSid2, `(async () => { try { await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [{ id: 990001, priority: 100, action: { type: 'redirect', redirect: { extensionPath: '/blocked.html?category=adult' } }, condition: { requestDomains: ['step15-block-probe.mxprobe.test'], resourceTypes: ['main_frame'] } }] }); const r = await chrome.declarativeNetRequest.getDynamicRules(); return { ok: true, count: r.length }; } catch (e) { return { err: String((e && e.message) || e) }; } })()`).catch((e) => ({ err: String(e) }))
        : { err: 'no service worker target' };
      assertChecks(checks, 'chromium probe rule armed from the service worker', priv.armed?.ok === true && priv.armed.count >= 1, priv.armed);

      // Fresh tab per navigation: the long-lived about:blank session can go stale across the
      // extension reload that the incognitoAccess toggle triggers.
      const navFor = async (label) => {
        const sid = await browser.openUrl(PROBE_URL);
        let href = null;
        let text = '';
        for (let i = 0; i < 20; i++) {
          await sleep(400);
          href = await browser.evaluateIn(sid, 'location.href').catch((e) => 'ERR ' + e.message);
          text = await browser.evaluateIn(sid, 'document.body ? document.body.innerText : ""').catch(() => '');
          if (String(text).includes('Adult content is blocked')) break;
          if (String(href).startsWith('chrome-error://') && String(text).length > 0) break;
        }
        const out = { label, href, blocked: String(text).includes('Adult content is blocked') };
        priv[label] = out;
        return out;
      };
      const normal = await navFor('normalNav');
      assertChecks(checks, 'chromium normal-window navigation is redirected to the block page', String(normal.href).includes('/blocked.html?category=adult') && normal.blocked, normal);

      // Real user path: the options page opens an incognito window; it only works after Allow in
      // Incognito (before that the API resolves null). CDP browser contexts are not equivalent —
      // they get no extension handling and disposing one SIGSEGVs Chrome 150 on the next
      // incognitoAccess toggle. Under the default spanning mode a Chromium extension cannot load
      // its own pages into an incognito main frame, so the DNR redirect fires (target URL is
      // blocked.html) but the tab shows Chrome's blocked-error page and the domain never loads.
      const openIncognitoWindow = async (pageSid, label) => {
        const beforeIds = new Set((await browser.cdp.send('Target.getTargets')).targetInfos.map((t) => t.targetId));
        const created = await browser.evaluateIn(pageSid, `chrome.windows.create({ incognito: true, url: ${JSON.stringify(PROBE_URL)} }).then((w) => (w ? { id: w.id, incognito: w.incognito } : { refused: 'null-window' })).catch((e) => ({ refused: String((e && e.message) || e) }))`).catch((e) => ({ refused: String(e) }));
        const out = { label, created };
        priv[label] = out;
        if (typeof created.id !== 'number') return out;
        let pages = [];
        for (let i = 0; i < 12 && pages.length === 0; i++) {
          await sleep(500);
          const targets = await browser.cdp.send('Target.getTargets');
          pages = targets.targetInfos.filter((t) => !beforeIds.has(t.targetId) && t.type === 'page');
        }
        out.newTargets = pages.map((t) => String(t.url).slice(0, 120));
        const t = pages[0];
        if (t) {
          const s = (await browser.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
          await browser.cdp.send('Runtime.enable', {}, s);
          // The target appears before the redirect settles (Opera reports the requested URL
          // first), so re-read the live target URL until it reaches the block page or an error.
          let targetUrl = String(t.url);
          let href = '';
          let text = '';
          for (let i = 0; i < 12; i++) {
            await sleep(400);
            const live = (await browser.cdp.send('Target.getTargets')).targetInfos.find((x) => x.targetId === t.targetId);
            if (live) targetUrl = String(live.url);
            href = await browser.evaluateIn(s, 'location.href').catch((e) => 'ERR ' + e.message);
            text = await browser.evaluateIn(s, 'document.body ? document.body.innerText : ""').catch(() => '');
            if (targetUrl.includes('/blocked.html') || String(href).startsWith('chrome-error://')) break;
          }
          out.targetUrl = targetUrl;
          out.href = href;
          out.blockPageRendered = String(text).includes('Adult content is blocked');
          out.chromeBlockedErrorPage = String(href).startsWith('chrome-error://') && /blocked/i.test(String(text));
        }
        await browser.evaluateIn(pageSid, `chrome.windows.remove(${created.id}).catch(() => {})`).catch(() => {});
        await sleep(500);
        return out;
      };
      const incog = await openIncognitoWindow(onPage.sid, 'incognitoNav');
      assertChecks(checks, 'chromium incognito window opens after Allow in Incognito', typeof incog.created?.id === 'number' && incog.created.incognito === true, incog.created);
      assertChecks(checks, 'chromium incognito-window navigation is redirected to the block page URL', String(incog.targetUrl).includes('/blocked.html?category=adult'), incog.targetUrl);
      assertChecks(checks, 'chromium incognito-window navigation never loads the matched domain', typeof incog.href === 'string' && !incog.href.startsWith('http://step15-block-probe.mxprobe.test'), incog.href);
      assertChecks(checks, 'chromium incognito-window redirect landing is the blocked-error page or the block page', incog.blockPageRendered === true || incog.chromeBlockedErrorPage === true, { blockPageRendered: incog.blockPageRendered, chromeBlockedErrorPage: incog.chromeBlockedErrorPage });

      priv.toggleOff = await toggleIncognito(false);
      const offPage = await waitOptions((t) => t.includes('Not covered') && !t.includes('Private windows are covered'));
      priv.afterOff = {
        url: offPage.url,
        notCovered: offPage.text.includes('Not covered'),
        allowed: offPage.sid ? await browser.evaluateIn(offPage.sid, INCOGNITO_ALLOW_PROBE).catch(() => null) : null,
      };
      assertChecks(checks, 'chromium incognito toggle OFF returns coverage to Not covered', priv.afterOff.notCovered);
      assertChecks(checks, 'chromium isAllowedIncognitoAccess is false after toggling back', priv.afterOff.allowed === false, priv.afterOff.allowed);

      const incogOff = await openIncognitoWindow(offPage.sid, 'incognitoAfterOff');
      assertChecks(checks, 'chromium incognito window is refused after the toggle is off', typeof incogOff.created?.refused === 'string', incogOff.created);

      const normalOff = await navFor('normalAfterOff');
      assertChecks(checks, 'chromium normal-window blocking remains after the incognito toggle is off', String(normalOff.href).includes('/blocked.html?category=adult') && normalOff.blocked, normalOff);
    }
  } catch (e) {
    result.error = String(e?.message ?? e);
    assertChecks(checks, 'chromium run completed without exception', false, result.error);
  } finally {
    await browser.close().catch(() => {});
  }
  return result;
}

async function firefoxRun({ zipPath, checks, firefoxBin, geckodriver }) {
  // Firefox 162 refuses WebDriver commands in privileged (moz-extension) browsing contexts unless this is set.
  process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = '1';
  const ff = new FirefoxSession({ binary: firefoxBin, geckodriver, prefs: FIREFOX_PREFS });
  const asyncExec = (script, args = []) => ff.req('POST', '/execute/async', { script, args });
  const result = { family: 'firefox', binary: firefoxBin };
  try {
    await ff.start();
    result.sessionCapabilities = ff.caps?.['moz:buildID'] ? { buildId: ff.caps['moz:buildID'] } : null;
    const addonId = await ff.addonInstall(zipPath, { temporary: true });
    result.addonId = addonId;
    assertChecks(checks, 'firefox temporary addon install returns the stable gecko id', addonId === GECKO_ID, addonId);

    // runtime.onInstalled(reason=install) opens onboarding.html in a tab.
    let onbHandle = null;
    let onbUrl = null;
    for (let i = 0; i < 60 && !onbHandle; i++) {
      const handles = await ff.handles().catch(() => []);
      for (const h of handles) {
        try {
          await ff.switchTo(h);
          const u = String(await ff.getUrl());
          if (u.startsWith('moz-extension://') && u.includes('onboarding.html')) { onbHandle = h; onbUrl = u; break; }
        } catch {}
      }
      if (!onbHandle) await sleep(300);
    }
    result.onboardingUrl = onbUrl;
    assertChecks(checks, 'firefox onboarding tab opened on install', Boolean(onbHandle));
    if (onbHandle) {
      await ff.switchTo(onbHandle);
      // Permission reads are async: the coverage row starts as "—". Poll instead of a fixed
      // sleep (400 ms flaked under load; 1.0.1 passed, 1.0.2 run sampled mid-read).
      let onbText = '';
      for (let i = 0; i < 40; i++) {
        await sleep(300);
        onbText = await ff.execute('return document.body.innerText');
        if (onbText.includes('Not covered')) break;
      }
      result.onboardingText = onbText;
      expectText(checks, 'firefox onboarding', onbText, ['Set up this browser', 'Site access', 'Private windows', 'Current coverage', 'Not covered', 'Coverage limits']);
      const extBase = onbUrl.slice(0, onbUrl.indexOf('onboarding.html'));

      // Navigate onboarding -> options through the page's own link (same moz-extension origin).
      const link = await ff.findElement('a[href="options.html"]');
      await ff.elementClick(link);
      let optUrl = '';
      for (let i = 0; i < 30; i++) {
        await sleep(300);
        optUrl = String(await ff.getUrl());
        if (optUrl.includes('options.html')) break;
      }
      result.optionsUrl = optUrl;
      assertChecks(checks, 'firefox options page opened via the onboarding link', optUrl.includes('options.html'));
      if (optUrl.includes('options.html')) {
        await sleep(1700);
        const optText = await ff.execute('return document.body.innerText');
        result.optionsText = optText;
        expectText(checks, 'firefox options', optText, ['Device and settings', 'Grant site access', 'Coverage limits', 'Not paired', 'Not covered', 'Run in Private Windows']);
        assertChecks(checks, 'firefox options status resolved (no Checking)', !optText.includes('Checking'));

        const blockedUrl = extBase + 'blocked.html?category=adult';
        await ff.execute(`window.location.href = arguments[0]; return true;`, [blockedUrl]).catch(async () => {
          await ff.req('POST', '/url', { url: blockedUrl }, 15000).catch(() => {});
        });
        let blkUrl = '';
        for (let i = 0; i < 30; i++) {
          await sleep(300);
          blkUrl = String(await ff.getUrl()).replace(/[?#].*$/, '');
          if (blkUrl.includes('blocked.html')) break;
        }
        result.blockedUrl = blkUrl;
        await sleep(700);
        const blkText = await ff.execute('return document.body.innerText');
        result.blockedAdultText = blkText;
        assertChecks(checks, 'firefox blocked adult page renders', blkText.includes('Adult content is blocked'));

        // Revision 2.2 §2.10/§2.11: fresh profile reads not_covered; enabling "Run in Private
        // Windows" via about:addons flips coverage to covered; a matched rule redirects in a
        // normal window and, once allowed, inside a private window.
        const priv = {};
        result.privateWindow = priv;
        await ff.execute(`window.location.href = arguments[0]; return true;`, [optUrl]).catch(() => {});
        for (let i = 0; i < 30; i++) {
          await sleep(300);
          if (String(await ff.getUrl()).includes('options.html')) break;
        }
        await sleep(1000);
        assertChecks(checks, 'firefox returned to the options page', String(await ff.getUrl()).includes('options.html'));

        priv.allowedBefore = await asyncExec(`const done = arguments[arguments.length - 1]; browser.extension.isAllowedIncognitoAccess().then((v) => done({ v })).catch((e) => done({ err: String(e) }));`).catch((e) => ({ err: String(e) }));
        assertChecks(checks, 'firefox fresh profile reports private-window access not allowed', priv.allowedBefore?.v === false, priv.allowedBefore);

        const grantEl = await ff.findElement('#grant-access');
        await ff.elementClick(grantEl);
        await sleep(1200);
        priv.permissionsAfterGrant = await asyncExec(`const done = arguments[arguments.length - 1]; browser.permissions.contains({ origins: ['<all_urls>'] }).then((v) => done({ v })).catch((e) => done({ err: String(e) }));`).catch((e) => ({ err: String(e) }));
        assertChecks(checks, 'firefox site access granted through the options button', priv.permissionsAfterGrant?.v === true, priv.permissionsAfterGrant);

        priv.armed = await asyncExec(`const done = arguments[arguments.length - 1]; (async () => { try { await browser.declarativeNetRequest.updateDynamicRules({ addRules: [{ id: 990001, priority: 100, action: { type: 'redirect', redirect: { url: ${JSON.stringify(extBase + 'blocked.html?category=adult')} } }, condition: { requestDomains: ['step15-block-probe.mxprobe.test'], resourceTypes: ['main_frame'] } }] }); const r = await browser.declarativeNetRequest.getDynamicRules(); done({ ok: true, count: r.length }); } catch (e) { done({ err: String(e) }); } })();`).catch((e) => ({ err: String(e) }));
        assertChecks(checks, 'firefox probe rule armed from the extension page', priv.armed?.ok === true && priv.armed.count >= 1, priv.armed);

        await ff.req('POST', '/url', { url: PROBE_URL }).catch(() => {});
        await sleep(800);
        const nHref = await ff.getUrl().catch((e) => 'ERR ' + e.message);
        const nText = await ff.execute('return document.body.innerText').catch(() => '');
        priv.normalNav = { href: String(nHref), blocked: String(nText).includes('Adult content is blocked') };
        assertChecks(checks, 'firefox normal-window navigation is redirected to the block page', String(nHref).includes('/blocked.html?category=adult') && priv.normalNav.blocked, priv.normalNav);

        await ff.execute(`window.location.href = arguments[0]; return true;`, [optUrl]).catch(() => {});
        for (let i = 0; i < 30; i++) {
          await sleep(300);
          if (String(await ff.getUrl()).includes('options.html')) break;
        }
        await sleep(800);

        priv.privateBeforeEnable = await asyncExec(`const done = arguments[arguments.length - 1]; browser.windows.create({ incognito: true, url: ${JSON.stringify(PROBE_URL)} }).then((w) => done({ id: w.id })).catch((e) => done({ err: String(e) }));`).catch((e) => ({ err: String(e) }));
        assertChecks(checks, 'firefox private window refused before Allow in Private Windows', typeof priv.privateBeforeEnable?.err === 'string', priv.privateBeforeEnable);

        await ff.navigate('about:addons').catch(() => {});
        await sleep(1200);
        const lv = await ff.execute(`try { gViewController.loadView('addons://detail/' + arguments[0] + '/'); return 'ok'; } catch (e) { return 'ERR ' + e.message; }`, [addonId]).catch((e) => 'ERR ' + e.message);
        assertChecks(checks, 'firefox about:addons addon detail view loaded', lv === 'ok', lv);
        await sleep(1500);
        const toggleClick = await ff.execute(`
          let done = false;
          function walk(root, depth) {
            if (!root || done || depth > 16) return;
            for (const el of (root.querySelectorAll ? root.querySelectorAll('*') : [])) {
              if (el.localName === 'input' && el.name === 'private-browsing' && el.value === '1' && !el.checked) { el.click(); done = true; return; }
              if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
              if (done) return;
            }
          }
          walk(document, 0);
          return done;
        `).catch(() => false);
        priv.addonsAllowClicked = toggleClick === true;
        assertChecks(checks, 'firefox about:addons Run in Private Windows switched to Allow', priv.addonsAllowClicked);
        await sleep(1200);

        await ff.navigate(optUrl).catch(() => {});
        await sleep(600);
        if (!String(await ff.getUrl()).includes('options.html')) {
          await ff.execute(`window.location.href = arguments[0]; return true;`, [optUrl]).catch(() => {});
          await sleep(1200);
        }
        await ff.refresh().catch(() => {});
        await sleep(1800);
        const optAfter = await ff.execute('return document.body.innerText').catch(() => '');
        priv.afterAllow = { covered: /\bCovered\b/.test(String(optAfter).replace(/Not covered/g, '')), notCovered: String(optAfter).includes('Not covered') };
        assertChecks(checks, 'firefox coverage reads Covered after enabling Run in Private Windows', priv.afterAllow.covered && !priv.afterAllow.notCovered, priv.afterAllow);
        priv.allowedAfter = await asyncExec(`const done = arguments[arguments.length - 1]; browser.extension.isAllowedIncognitoAccess().then((v) => done({ v })).catch((e) => done({ err: String(e) }));`).catch((e) => ({ err: String(e) }));
        assertChecks(checks, 'firefox isAllowedIncognitoAccess is true after Allow', priv.allowedAfter?.v === true, priv.allowedAfter);

        const beforeHandles = await ff.handles().catch(() => []);
        priv.privateCreate = await asyncExec(`const done = arguments[arguments.length - 1]; browser.windows.create({ incognito: true, url: ${JSON.stringify(PROBE_URL)} }).then((w) => done({ id: w.id, incognito: w.incognito })).catch((e) => done({ err: String(e) }));`).catch((e) => ({ err: String(e) }));
        await sleep(2000);
        let privateNav = null;
        for (const h of await ff.handles().catch(() => [])) {
          if (beforeHandles.includes(h)) continue;
          try {
            await ff.switchTo(h);
            const u = String(await ff.getUrl());
            const t = await ff.execute('return (document.title || "") + " ||| " + (document.body ? document.body.innerText.slice(0, 220) : "")').catch(() => '');
            privateNav = { url: u, blocked: String(t).includes('Adult content is blocked') };
          } catch {}
        }
        priv.privateNav = privateNav;
        assertChecks(checks, 'firefox private-window navigation is redirected to the block page', Boolean(privateNav && String(privateNav.url).includes('/blocked.html?category=adult') && privateNav.blocked), privateNav);
      }
    }
  } catch (e) {
    result.error = String(e?.message ?? e);
    assertChecks(checks, 'firefox run completed without exception', false, result.error);
  } finally {
    await ff.quit().catch(() => {});
  }
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const family = args.family;
  const zipPath = args.zip ? resolve(args.zip) : null;
  if (!family || !zipPath) {
    process.stderr.write('usage: run-packed-validation.mjs --family chromium|firefox --zip <path> --out <json> [--browser <bin>] [--geckodriver <bin>]\n');
    process.exit(2);
  }
  const extractRoot = mkdtempSync(join(tmpdir(), 'mx-step15-'));
  const extractDir = join(extractRoot, 'ext');
  mkdirSync(extractDir, { recursive: true });
  const checks = [];
  const result = { family, zipPath, zipSha256: execFileSync('shasum', ['-a', '256', zipPath], { encoding: 'utf8' }).split(' ')[0], startedAtLocalMs: Date.now() };
  try {
    extractZip(zipPath, extractDir);
    const manifest = JSON.parse(readFileSync(join(extractDir, 'manifest.json'), 'utf8'));
    result.manifest = { version: manifest.version, permissions: manifest.permissions, host_permissions: manifest.host_permissions, optional_host_permissions: manifest.optional_host_permissions, incognito: manifest.incognito ?? null };
    manifestChecks(checks, manifest, zipPath);
    if (family === 'chromium') {
      result.browser = await chromiumRun({ zipPath, extractDir, browserBin: args.browser ?? CHROME_BIN, checks });
    } else if (family === 'firefox') {
      const gecko = manifest.browser_specific_settings?.gecko;
      assertChecks(checks, 'firefox gecko id is the stable id', gecko?.id === GECKO_ID, gecko?.id);
      assertChecks(checks, 'firefox strict_min_version is 149.0', gecko?.strict_min_version === '149.0', gecko?.strict_min_version);
      assertChecks(checks, 'firefox data_collection_permissions required none', JSON.stringify(gecko?.data_collection_permissions?.required) === JSON.stringify(['none']));
      assertChecks(checks, 'firefox manifest has no service_worker', manifest.background?.service_worker === undefined);
      assertChecks(checks, 'firefox manifest is incognito spanning', manifest.incognito === 'spanning', manifest.incognito ?? null);
      result.browser = await firefoxRun({ zipPath, checks, firefoxBin: args.browser ?? FIREFOX_BIN, geckodriver: args.geckodriver ?? GECKODRIVER });
    } else {
      throw new Error(`unknown family ${family}`);
    }
  } catch (e) {
    assertChecks(checks, 'harness completed without exception', false, String(e?.message ?? e));
  } finally {
    rmSync(extractRoot, { recursive: true, force: true });
  }
  const failed = checks.filter((c) => !c.pass);
  result.checks = checks;
  result.summary = { total: checks.length, passed: checks.length - failed.length, failed: failed.length };
  result.passed = failed.length === 0;
  result.finishedAtLocalMs = Date.now();
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, JSON.stringify(result, null, 2));
  }
  process.stdout.write(`${family}: ${result.summary.passed}/${result.summary.total} checks passed\n`);
  for (const f of failed) process.stdout.write(`  FAIL ${f.name}${f.detail !== undefined ? ' — ' + JSON.stringify(f.detail) : ''}\n`);
  process.exit(result.passed ? 0 : 1);
}

main();
