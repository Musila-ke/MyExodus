// Firefox session wrapper over geckodriver/WebDriver HTTP.
import { spawn } from 'node:child_process';
import { httpJson, sleep } from './cdp.mjs';
import { freePort, processTreeRssKb, killTree } from './chromium.mjs';

export class FirefoxSession {
  constructor({ binary, geckodriver, prefs = {}, args = [], connectExisting = false, marionettePort = null }) {
    this.binary = binary;
    this.geckodriver = geckodriver;
    this.prefs = prefs;
    this.args = args;
    this.connectExisting = connectExisting;
    this.marionettePort = marionettePort;
    this.gdProc = null;
    this.sessionId = null;
  }

  async start() {
    this.gdPort = await freePort();
    const gdArgs = ['--port', String(this.gdPort), '--host', '127.0.0.1'];
    if (this.connectExisting) {
      gdArgs.push('--connect-existing', '--marionette-port', String(this.marionettePort));
    }
    this.gdProc = spawn(this.geckodriver, gdArgs, { stdio: 'ignore' });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const r = await httpJson(`http://127.0.0.1:${this.gdPort}/status`, { timeoutMs: 1000 });
        if (r.status === 200) break;
      } catch {}
      await sleep(150);
    }
    const capabilities = {
      alwaysMatch: {
        browserName: 'firefox',
        acceptInsecureCerts: true,
        'moz:firefoxOptions': {
          binary: this.binary,
          prefs: this.prefs,
          args: this.args,
        },
      },
    };
    if (this.connectExisting) {
      // Existing Firefox was launched with -marionette; no binary/args needed.
      capabilities.alwaysMatch['moz:firefoxOptions'] = { prefs: {} };
    }
    const r = await httpJson(`http://127.0.0.1:${this.gdPort}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capabilities }),
      timeoutMs: 120000,
    });
    if (r.status >= 400 || !r.json?.value?.sessionId) {
      throw new Error(`firefox session failed: ${r.status} ${r.text.slice(0, 600)}`);
    }
    this.sessionId = r.json.value.sessionId;
    this.caps = r.json.value.capabilities;
    return this;
  }

  get base() {
    return `http://127.0.0.1:${this.gdPort}/session/${this.sessionId}`;
  }

  async req(method, path, body, timeoutMs = 180000) {
    const r = await httpJson(this.base + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs,
    });
    if (r.status >= 400) {
      const err = r.json?.value ?? { error: 'http-error', message: r.text.slice(0, 400) };
      throw Object.assign(new Error(`webdriver ${method} ${path}: ${err.error ?? ''} ${String(err.message ?? '').slice(0, 400)}`), { wd: err, httpStatus: r.status });
    }
    return r.json?.value;
  }

  async navigate(url, { timeoutMs = 20000 } = {}) {
    try {
      await this.req('POST', '/url', { url }, timeoutMs);
      const current = await this.req('GET', '/url');
      return { outcome: 'navigated', href: current };
    } catch (e) {
      // DNR-blocked navigations surface as WebDriver errors; capture what the browser actually shows.
      let current = null;
      try { current = await this.req('GET', '/url'); } catch {}
      return { outcome: 'error', error: e.wd ?? { message: String(e) }, href: current, url };
    }
  }

  async execute(script, args = []) {
    return this.req('POST', '/execute/sync', { script, args });
  }

  async addonInstall(path, { temporary = true } = {}) {
    return this.req('POST', '/moz/addon/install', { path, temporary });
  }

  async addonUninstall(id) {
    return this.req('POST', '/moz/addon/uninstall', { id });
  }

  async refresh() {
    return this.req('POST', '/refresh', {});
  }

  async getUrl() {
    return this.req('GET', '/url');
  }

  async currentHandle() {
    return this.req('GET', '/window');
  }

  async handles() {
    return this.req('GET', '/window/handles');
  }

  async switchTo(handle) {
    await this.req('POST', '/window', { handle });
  }

  async findElement(css) {
    const el = await this.req('POST', '/element', { using: 'css selector', value: css });
    return el?.['element-6066-11e4-a52e-4f735466cecf'] ?? el?.ELEMENT;
  }

  async elementClick(elementId) {
    await this.req('POST', `/element/${elementId}/click`, {});
  }

  async rssKb() {
    return this.gdProc?.pid ? processTreeRssKb(this.gdProc.pid) : null;
  }

  async quit() {
    try { if (this.sessionId) await this.req('DELETE', '', undefined, 15000); } catch {}
    try { this.gdProc?.kill('SIGTERM'); } catch {}
    await sleep(500);
    if (this.gdProc?.pid) {
      try { killTree(this.gdProc.pid); } catch {}
    }
  }
}

export const FIREFOX_PREFS = (serverPort) => ({
  'network.proxy.type': 1,
  'network.proxy.http': '127.0.0.1',
  'network.proxy.http_port': serverPort,
  'network.proxy.ssl': '127.0.0.1',
  'network.proxy.ssl_port': serverPort,
  'network.proxy.share_proxy_settings': true,
  'network.proxy.no_proxies_on': 'myexodus-53804.web.app,localhost,127.0.0.1',
  'network.proxy.allow_hijacking_localhost': true,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'browser.aboutwelcome.enabled': false,
  'browser.newtabpage.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'app.update.enabled': false,
  'app.update.auto': false,
  'extensions.update.enabled': false,
  'browser.sessionstore.resume_from_crash': false,
  'extensions.webextOptionalPermissionPrompts': false,
  'browser.tabs.warnOnClose': false,
  'browser.download.alwaysOpenPanel': false,
  'browser.startup.page': 0,
});
