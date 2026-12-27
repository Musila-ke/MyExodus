// Local Step 0 harness server. Hosts the extension control channel (127.0.0.1),
// serves rulesets, logs every test-domain request, and serves the battery/cache test pages.
// Doubles as the HTTP proxy for Firefox (absolute-form request URLs).
import http from 'node:http';

const BATTERY_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>battery</title>
<style>
  @font-face { font-family: BFont; src: url("http://__B__:__P__/battery/f.woff2") format("woff2"); }
  #f { font-family: BFont; }
</style>
</head><body>
<span id="f">font sample</span>
<img id="i" src="http://__B__:__P__/battery/i.png">
<link rel="stylesheet" href="http://__B__:__P__/battery/s.css">
<video id="v" src="http://__B__:__P__/battery/m.mp4" preload="auto" muted></video>
<object id="o" data="http://__B__:__P__/battery/o.svg" type="image/svg+xml"></object>
<iframe id="fr" src="http://__B__:__P__/battery/frame.html"></iframe>
<script>
window.__battery = { script: 'pending', stylesheet: 'pending', img: 'pending', font: 'pending', xhr: 'pending', media: 'pending', subframe: 'pending', websocket: 'pending', beacon: 'pending', object: 'pending' };
(function () {
  const B = 'http://__B__:__P__';
  const s = document.createElement('script'); s.src = B + '/battery/s.js';
  s.onload = () => { window.__battery.script = 'loaded'; window.__batteryScriptRan = true; };
  s.onerror = () => { window.__battery.script = 'error'; };
  document.head.appendChild(s);
  const l = document.querySelector('link[rel=stylesheet]');
  l.addEventListener('load', () => { window.__battery.stylesheet = 'loaded'; });
  l.addEventListener('error', () => { window.__battery.stylesheet = 'error'; });
  const img = document.getElementById('i');
  img.addEventListener('load', () => { window.__battery.img = 'loaded'; });
  img.addEventListener('error', () => { window.__battery.img = 'error'; });
  document.fonts.load('16px BFont').then(() => { window.__battery.font = 'loaded'; }).catch(() => { window.__battery.font = 'error'; });
  fetch(B + '/battery/x.json').then(r => r.text()).then(() => { window.__battery.xhr = 'loaded'; }).catch(() => { window.__battery.xhr = 'error'; });
  const v = document.getElementById('v');
  v.addEventListener('loadeddata', () => { window.__battery.media = 'loaded'; });
  v.addEventListener('error', () => { window.__battery.media = 'error'; });
  const fr = document.getElementById('fr');
  fr.addEventListener('load', () => { window.__battery.subframe = 'loaded'; });
  try { const ws = new WebSocket('ws://__B__:__P__/battery/ws'); ws.onopen = () => { window.__battery.websocket = 'open'; }; ws.onerror = () => { window.__battery.websocket = 'error'; }; } catch (e) { window.__battery.websocket = 'error'; }
  try { const ok = navigator.sendBeacon(B + '/battery/beacon', 'x'); window.__battery.beacon = ok ? 'sent' : 'error'; } catch (e) { window.__battery.beacon = 'error'; }
  const o = document.getElementById('o');
  o.addEventListener('error', () => { window.__battery.object = 'error'; });
  o.addEventListener('load', () => { window.__battery.object = 'loaded'; });
  setTimeout(() => { window.__batteryDone = true; }, 2500);
})();
</script>
</body></html>`;

const CACHE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>cache test</title>
<link rel="stylesheet" href="http://__A__:__P__/cache/a.css">
<script src="http://__A__:__P__/cache/a.js"></script>
</head><body>
<img id="ci" src="http://__A__:__P__/cache/a.png" onload="window.__imgLoaded=true" onerror="window.__imgError=true">
<script>
window.__cachePage = function () {
  return {
    scriptRan: !!window.__assetRan,
    cssApplied: getComputedStyle(document.body).marginTop === '0px',
    imgLoaded: !!window.__imgLoaded,
    imgError: !!window.__imgError,
  };
};
</script>
</body></html>`;

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export class HarnessServer {
  constructor() {
    this.rulesets = new Map();
    this.commands = [];
    this.pending = new Map();
    this.nextId = 1;
    this.events = [];
    this.eventWaiters = [];
    this.requests = [];
    this.requestWaiters = [];
    this.lastPollAt = 0;
    this.server = http.createServer((req, res) => this.#onRequest(req, res));
    this.server.on('upgrade', (req, socket) => this.#onUpgrade(req, socket));
    this.server.keepAliveTimeout = 1000;
  }

  addRuleset(name, text) {
    this.rulesets.set(name, text);
  }

  start(port = 0) {
    return new Promise((resolve) => {
      this.server.listen(port, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  stop() {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  clearRequests() {
    this.requests.length = 0;
  }

  requestsFor(hostSuffix) {
    return this.requests.filter((r) => r.host === hostSuffix || (typeof hostSuffix === 'string' && r.host.endsWith(hostSuffix)));
  }

  sendCommand(name, args = {}, timeoutMs = 180000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`command ${name} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, (payload) => {
        clearTimeout(timer);
        if (payload.ok) resolve(payload.value);
        else reject(Object.assign(new Error(payload.error?.message ?? 'remote command failed'), { remote: payload.error }));
      });
      this.commands.push({ id, name, args });
    });
  }

  waitForEvent(name, predicate = () => true, timeoutMs = 30000, sinceCount = 0) {
    for (let i = sinceCount; i < this.events.length; i++) {
      if (this.events[i].name === name && predicate(this.events[i])) return Promise.resolve(this.events[i]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((w) => w !== waiter);
        reject(new Error(`event ${name} timed out`));
      }, timeoutMs);
      const waiter = { name, predicate, resolve: (e) => { clearTimeout(timer); resolve(e); } };
      this.eventWaiters.push(waiter);
    });
  }

  waitForRequest(predicate, timeoutMs = 10000) {
    for (const r of this.requests) if (predicate(r)) return Promise.resolve(r);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requestWaiters = this.requestWaiters.filter((w) => w !== waiter);
        reject(new Error('request timed out'));
      }, timeoutMs);
      const waiter = (r) => { if (predicate(r)) { clearTimeout(timer); resolve(r); return true; } return false; };
      this.requestWaiters.push(waiter);
    });
  }

  #event(e) {
    this.events.push(e);
    for (const w of [...this.eventWaiters]) {
      if (w.name === e.name && w.predicate(e)) {
        this.eventWaiters = this.eventWaiters.filter((x) => x !== w);
        w.resolve(e);
      }
    }
  }

  #onUpgrade(req, socket) {
    const host = (req.headers.host || '').split(':')[0];
    this.requests.push({ t: Date.now(), method: 'WS', host, port: '', path: req.url, ua: req.headers['user-agent'] ?? '' });
    this.#notifyRequests();
    socket.destroy();
  }

  #notifyRequests() {
    const r = this.requests[this.requests.length - 1];
    for (const w of [...this.requestWaiters]) {
      if (w(r)) this.requestWaiters = this.requestWaiters.filter((x) => x !== w);
    }
  }

  #onRequest(req, res) {
    const raw = req.url;
    let u;
    if (raw.startsWith('http://')) {
      u = new URL(raw);
    } else {
      u = new URL(`http://${req.headers.host || '127.0.0.1'}${raw.startsWith('/') ? raw : '/' + raw}`);
    }
    const host = u.hostname;
    if (host === '127.0.0.1' || host === 'localhost') {
      this.#control(req, res, u);
      return;
    }
    const entry = { t: Date.now(), method: req.method, host, port: u.port, path: u.pathname + u.search, ua: req.headers['user-agent'] ?? '' };
    this.requests.push(entry);
    this.#notifyRequests();
    this.#content(req, res, u, entry);
  }

  #control(req, res, u) {
    // CORS-open so the extension control channel survives host-permission degradation
    // (redirect rules go inactive, but the background can still reach the harness).
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-private-network', 'true');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-private-network': 'true',
      });
      res.end();
      return;
    }
    const path = u.pathname;
    if (path === '/commands' && req.method === 'GET') {
      this.lastPollAt = Date.now();
      const cmd = this.commands.shift();
      if (!cmd) { res.writeHead(204); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(cmd));
      return;
    }
    if (path === '/result' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const payload = JSON.parse(body);
          const cb = this.pending.get(payload.id);
          if (cb) { this.pending.delete(payload.id); cb(payload); }
        } catch {}
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (path === '/event' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try { this.#event(JSON.parse(body)); } catch {}
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (path.startsWith('/ruleset/') && req.method === 'GET') {
      const name = path.slice('/ruleset/'.length);
      const text = this.rulesets.get(name);
      if (!text) { res.writeHead(404); res.end('no such ruleset'); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(text);
      return;
    }
    if (path === '/__requests') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(this.requests));
      return;
    }
    res.writeHead(404);
    res.end();
  }

  #content(req, res, u, entry) {
    const p = u.pathname;
    if (p === '/battery/page.html') {
      const b = u.searchParams.get('b') ?? 'invalid.invalid';
      const port = u.searchParams.get('p') ?? String(this.port);
      const html = BATTERY_PAGE.replaceAll('__B__', b).replaceAll('__P__', port);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (p === '/cache/page.html') {
      const a = u.searchParams.get('a') ?? 'invalid.invalid';
      const port = u.searchParams.get('p') ?? String(this.port);
      const html = CACHE_PAGE.replaceAll('__A__', a).replaceAll('__P__', port);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (p.startsWith('/battery/')) {
      if (p.endsWith('s.js')) {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('window.__batteryScriptRan = true;');
        return;
      }
      if (p.endsWith('s.css')) {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end('body { color: rgb(1, 2, 3); }');
        return;
      }
      if (p.endsWith('f.woff2')) {
        res.writeHead(200, { 'content-type': 'font/woff2' });
        res.end(Buffer.alloc(16));
        return;
      }
      if (p.endsWith('i.png')) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.alloc(68));
        return;
      }
      if (p.endsWith('m.mp4')) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(Buffer.alloc(64));
        return;
      }
      if (p.endsWith('x.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (p.endsWith('frame.html')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><p>frame</p>');
        return;
      }
      if (p.endsWith('o.svg')) {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
        return;
      }
      res.writeHead(200);
      res.end('ok');
      return;
    }
    if (p.startsWith('/cache/')) {
      if (p.endsWith('a.js')) {
        res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=3600', etag: '"cache-a-js-1"' });
        res.end('window.__assetRan = true;');
        return;
      }
      if (p.endsWith('a.css')) {
        res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'public, max-age=3600', etag: '"cache-a-css-1"' });
        res.end('html, body { margin: 0 !important; }');
        return;
      }
      if (p.endsWith('a.png')) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600', etag: '"cache-a-png-1"' });
        res.end(PNG_1X1);
        return;
      }
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok');
  }
}
