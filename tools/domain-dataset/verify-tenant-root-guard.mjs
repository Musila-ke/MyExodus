// Runs a synthetic compile through compile.mjs and fails unless the tenant-root guard drops
// bare shared-platform roots and only those. Usage: node tools/domain-dataset/verify-tenant-root-guard.mjs
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'tenant-root-guard-'));
const input = join(dir, 'sources.json');
const out = join(dir, 'out.db');
const reportPath = join(dir, 'report.json');

const entries = [];
const add = (domain, category) => entries.push({ domain, category });
add('bigcdn.net', 'adult'); // 50 tenant hosts -> bare root dropped
for (let i = 0; i < 50; i++) add(`tenant${i}.bigcdn.net`, 'adult');
add('mixedcdn.org', 'adult'); // 10 tenant hosts across 2 categories -> bare root dropped
for (let i = 0; i < 5; i++) add(`mix${i}.mixedcdn.org`, 'adult');
for (let i = 0; i < 5; i++) add(`bet${i}.mixedcdn.org`, 'betting');
add('singlecat.org', 'adult'); // 10 tenant hosts, one category -> root kept
for (let i = 0; i < 10; i++) add(`sub${i}.singlecat.org`, 'adult');
add('tube.com', 'adult'); // 28 sub-hosts, one category -> root kept
for (let i = 0; i < 28; i++) add(`cdn${i}.tube.com`, 'adult');
add('normal.com', 'adult');

writeFileSync(input, JSON.stringify({
  sources: [{ id: 'selftest', licence: 'CC-BY-SA-4.0', fetchedAtUtc: 1, entries }],
}));

let failures = 0;
const check = (ok, message) => {
  if (!ok) {
    failures++;
    console.error(`FAIL: ${message}`);
  }
};

try {
  execFileSync(process.execPath, [
    resolve(HERE, 'compile.mjs'),
    '--input', input, '--out', out, '--sequence', '999', '--report', reportPath,
  ], { stdio: 'pipe' });
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  check(report.tenantRootExcluded === 2, `tenantRootExcluded=${report.tenantRootExcluded} (want 2)`);
  check(
    JSON.stringify(report.tenantRoots) === JSON.stringify(['net.bigcdn', 'org.mixedcdn']),
    `tenantRoots=${JSON.stringify(report.tenantRoots)}`,
  );
  check(report.rows === 101, `rows=${report.rows} (want 101)`);

  const db = new DatabaseSync(out);
  const has = (rev) => db.prepare('SELECT 1 FROM domain_category WHERE reversed_domain = ?').get(rev) !== undefined;
  check(!has('net.bigcdn'), 'bare bigcdn root must be dropped');
  check(has('net.bigcdn.tenant0'), 'bigcdn tenant hosts must stay');
  check(!has('org.mixedcdn'), 'bare mixedcdn root must be dropped');
  check(has('org.mixedcdn.mix0') && has('org.mixedcdn.bet0'), 'mixedcdn tenant hosts must stay');
  check(has('org.singlecat'), 'single-category root under threshold must stay');
  check(has('com.tube'), 'brand root with 28 sub-hosts must stay');
  check(has('com.normal'), 'normal root must stay');
  db.close();
} catch (e) {
  failures++;
  console.error(`FAIL: ${e.message}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`FAIL: ${failures} mismatch(es)`);
  process.exit(1);
}
console.log('PASS: tenant-root guard');
