// Step 5 unit coverage: the boundary and UI hygiene lint passes on the current tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const EXT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('lint passes on the extension source tree', () => {
  const result = spawnSync(process.execPath, [resolve(EXT_ROOT, 'scripts/lint.mjs')], {
    cwd: EXT_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^lint ok:/);
});
