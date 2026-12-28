// Step 15c: macOS AX auto-allow helper — must degrade safely when the host is untrusted
// (no dialog, no pid) and never throw from the no-op path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { autoAllowMode, startAutoAllow } from '../../step15/auto-allow.mjs';

test('autoAllowMode reports one of the closed modes', () => {
  const mode = autoAllowMode();
  assert.ok(['off', 'untrusted', 'ax'].includes(mode), `unexpected mode: ${mode}`);
});

test('startAutoAllow with no pid degrades to off with a no-op stop', () => {
  const handle = startAutoAllow(0);
  assert.equal(handle.mode, 'off');
  assert.equal(typeof handle.stop, 'function');
  handle.stop();
});
