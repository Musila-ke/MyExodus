// Auto-accepts the browser's native extension-permission dialog ("Allow") via macOS AX.
// Chromium has no programmatic accept path (permissions_api.cc only accepts on a real dialog
// click), so the harness spawns this Swift AX presser while it clicks #grant-access.
// Without macOS Accessibility trust it degrades to a no-op and the operator clicks Allow.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, 'auto-allow.swift');
const BIN = join(here, '.bin', 'auto-allow');

function ensureBinary() {
  if (existsSync(BIN) && statSync(BIN).mtimeMs >= statSync(SRC).mtimeMs) return true;
  if (!existsSync(SRC)) return false;
  mkdirSync(dirname(BIN), { recursive: true });
  const r = spawnSync('swiftc', ['-O', '-o', BIN, SRC], { stdio: 'ignore', timeout: 120000 });
  return r.status === 0;
}

export function autoAllowMode() {
  if (process.platform !== 'darwin' || !ensureBinary()) return 'off';
  const r = spawnSync(BIN, ['--check'], { encoding: 'utf8', timeout: 10000 });
  return r.status === 0 ? 'ax' : 'untrusted';
}

export function startAutoAllow(chromePid, { timeoutSec = 42 } = {}) {
  const mode = chromePid ? autoAllowMode() : 'off';
  if (mode !== 'ax') return { mode, stop() {} };
  const child = spawn(BIN, ['--pid', String(chromePid), '--timeout', String(timeoutSec)], { stdio: 'ignore' });
  return {
    mode,
    stop() {
      try { child.kill(); } catch {}
    },
  };
}
