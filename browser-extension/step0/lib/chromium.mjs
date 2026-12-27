// Chromium-family browser session wrapper (Chrome / Edge / Brave / Opera) over CDP.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { Cdp, httpJson, sleep } from './cdp.mjs';

export function freePort() {
  return new Promise((resolve, reject) => {
    import('node:net').then(({ default: net }) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
      s.on('error', reject);
    });
  });
}

export function processTreeRssKb(rootPid) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' });
    const rows = out.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const childMap = new Map();
    const rssMap = new Map();
    for (const [pid, ppid, rss] of rows) {
      rssMap.set(pid, rss);
      if (!childMap.has(ppid)) childMap.set(ppid, []);
      childMap.get(ppid).push(pid);
    }
    let total = 0;
    const stack = [rootPid];
    while (stack.length) {
      const pid = stack.pop();
      total += rssMap.get(pid) ?? 0;
      for (const c of childMap.get(pid) ?? []) stack.push(c);
    }
    return total;
  } catch {
    return null;
  }
}

export function killTree(rootPid) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' });
    const rows = out.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const childMap = new Map();
    for (const [pid, ppid] of rows) {
      if (!childMap.has(ppid)) childMap.set(ppid, []);
      childMap.get(ppid).push(pid);
    }
    const pids = [];
    const stack = [rootPid];
    while (stack.length) {
      const pid = stack.pop();
      pids.push(pid);
      for (const c of childMap.get(pid) ?? []) stack.push(c);
    }
    for (const pid of pids.reverse()) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  } catch {}
}

export class ChromiumBrowser {
  constructor({ id, binary, profileDir, extraArgs = [], keepProfile = false }) {
    this.id = id;
    this.binary = binary;
    this.profileDir = profileDir;
    this.extraArgs = extraArgs;
    this.keepProfile = keepProfile;
    this.proc = null;
    this.cdp = null;
    this.tabSessionId = null;
  }

  async launch() {
    if (!this.keepProfile && existsSync(this.profileDir)) rmSync(this.profileDir, { recursive: true, force: true });
    mkdirSync(this.profileDir, { recursive: true });
    this.debugPort = await freePort();
    const args = [
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-component-update',
      '--disable-background-networking',
      '--password-store=basic',
      '--use-mock-keychain',
      '--enable-unsafe-extension-debugging',
      `--remote-debugging-port=${this.debugPort}`,
      '--window-size=1100,800',
      '--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE myexodus-53804.web.app',
      ...this.extraArgs,
      'about:blank',
    ];
    this.startedAt = Date.now();
    this.proc = spawn(this.binary, args, { stdio: 'ignore', detached: false });
    this.proc.on('exit', () => { this.exited = true; });
    const deadline = Date.now() + 40000;
    let version = null;
    while (Date.now() < deadline) {
      if (this.exited) throw new Error(`${this.id}: browser exited during launch`);
      try {
        const r = await httpJson(`http://127.0.0.1:${this.debugPort}/json/version`, { timeoutMs: 2000 });
        if (r.status === 200 && r.json?.webSocketDebuggerUrl) { version = r.json; break; }
      } catch {}
      await sleep(200);
    }
    if (!version) throw new Error(`${this.id}: CDP endpoint never came up on ${this.debugPort}`);
    this.launchMs = Date.now() - this.startedAt;
    this.version = version;
    this.cdp = await new Cdp(version.webSocketDebuggerUrl, { name: this.id }).connect();
    return this;
  }

  async openTab() {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.tabTargetId = targetId;
    this.tabSessionId = sessionId;
    await this.cdp.send('Page.enable', {}, sessionId);
    await this.cdp.send('Runtime.enable', {}, sessionId);
    return sessionId;
  }

  async loadExtension(extPath) {
    const r = await this.cdp.send('Extensions.loadUnpacked', { path: extPath });
    return r.id;
  }

  async navigate(url, { timeoutMs = 10000 } = {}) {
    const session = this.tabSessionId;
    const loadP = this.cdp
      .waitEvent((m) => m.method === 'Page.loadEventFired' && m.sessionId === session, timeoutMs, 'loadEventFired')
      .then(() => true)
      .catch(() => false);
    // Clear any previous document marker so evaluation cannot read a stale page.
    const res = await this.cdp.send('Page.navigate', { url }, session);
    if (res.errorText) {
      return { outcome: 'error', errorText: res.errorText, url };
    }
    const loaded = await loadP;
    let href = null;
    try {
      href = await this.evaluate('location.href');
    } catch (e) {
      return { outcome: 'evaluate_failed', error: String(e), loaded, url };
    }
    return { outcome: 'navigated', href, loaded, url };
  }

  async reload({ timeoutMs = 15000 } = {}) {
    const session = this.tabSessionId;
    const loadP = this.cdp
      .waitEvent((m) => m.method === 'Page.loadEventFired' && m.sessionId === session, timeoutMs, 'loadEventFired')
      .then(() => true)
      .catch(() => false);
    await this.cdp.send('Page.reload', {}, session);
    return { loaded: await loadP };
  }

  async openUrl(url) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await this.cdp.send('Runtime.enable', {}, sessionId);
    return sessionId;
  }

  async evaluateIn(sessionId, expression) {
    const r = await this.cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'eval failed');
    }
    return r.result.value;
  }

  async closeTarget(targetId) {
    try { await this.cdp.send('Target.closeTarget', { targetId }); } catch {}
  }

  async evaluate(expression) {
    const r = await this.cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      this.tabSessionId,
    );
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'eval failed');
    }
    return r.result.value;
  }

  async openExtensionPage(extId, page = 'options.html') {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/${page}` });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.optTab = { targetId, sessionId };
    await this.cdp.send('Runtime.enable', {}, sessionId);
    await sleep(500);
    return sessionId;
  }

  async clickInPage(sessionId, x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
  }

  async rssKb() {
    return this.proc?.pid ? processTreeRssKb(this.proc.pid) : null;
  }

  async close() {
    try {
      await Promise.race([this.cdp?.send('Browser.close'), sleep(2000)]);
    } catch {}
    try { this.cdp?.close(); } catch {}
    await sleep(500);
    if (this.proc?.pid && !this.exited) {
      killTree(this.proc.pid);
      try { process.kill(this.proc.pid, 'SIGKILL'); } catch {}
    }
    await sleep(300);
  }
}
