// Minimal Chrome DevTools Protocol client over Node's global WebSocket (Node 22+).
export class Cdp {
  constructor(wsUrl, { name = 'cdp' } = {}) {
    this.wsUrl = wsUrl;
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve(this);
      this.ws.onerror = (e) => reject(new Error(`${this.name} ws error ${e?.message ?? ''}`));
      this.ws.onmessage = (ev) => this.#onMessage(ev.data);
      this.ws.onclose = () => {
        this.closed = true;
        for (const [, p] of this.pending) p.reject(new Error(`${this.name} ws closed`));
        this.pending.clear();
      };
    });
  }

  #onMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.id !== undefined && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(`${this.name} ${p.method}: ${JSON.stringify(m.error)}`), { cdpError: m.error }));
      else p.resolve(m.result);
      return;
    }
    if (m.method) for (const fn of [...this.listeners]) fn(m);
  }

  send(method, params = {}, sessionId = undefined) {
    // A send() on a dead socket would leave its promise pending forever and silently drain
    // the event loop (process exits 0 with no output). Reject instead.
    if (this.closed || this.ws?.readyState !== 1) return Promise.reject(new Error(`${this.name} ws closed`));
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.ws.send(JSON.stringify(msg));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  waitEvent(predicate, timeoutMs = 10000, label = 'event') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`timeout waiting ${label}`)); }, timeoutMs);
      const off = this.onEvent((m) => {
        if (predicate(m)) { clearTimeout(timer); off(); resolve(m); }
      });
    });
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}

export async function httpJson(url, { timeoutMs = 30000, method = 'GET', headers = {}, body } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers, body, signal: ctl.signal });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
