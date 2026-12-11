#!/usr/bin/env node
// Dataset compiler (plan §4.3, §8.3, DR-04): normalizes every source entry with the shared
// UTS #46 profile, applies quality controls (public suffixes, shared-hosting roots,
// critical-infrastructure allowlist), and emits an immutable read-only SQLite artifact with
// provenance and an integrity report.
//
// Usage:
//   node tools/domain-dataset/compile.mjs --input <sources.json> --out <out.db> --sequence <n>
//        [--psl <public_suffix_list.dat>] [--shared-hosts <roots.txt>]
//        [--allowlist <roots.txt>] [--report <report.json>] [--allow-verification]
//
// The input format is one JSON { "sources": [ { id, licence, fetchedAtUtc, entries: [
// { domain, category } ] } ] }. Source adapters that fetch upstream lists are release-pipeline
// work gated on the licence review (plan §7 step 3, DR-02) — this compiler deliberately only
// consumes already-approved data.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { normalizeHostname } from './normalize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// Must mirror app/src/main/java/com/example/myexodus/domainintel/CategoryTaxonomy.kt.
const CATEGORY_IDS = Object.freeze({
  social: 1,
  adult: 2,
  betting: 3,
  video: 4,
  news: 5,
  shopping: 6,
  verification: 99,
});
const SCHEMA_VERSION = 1;
const MAX_ROWS = 2_000_000;

const args = process.argv.slice(2);
function argValue(name, fallback = null) {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
}
const inputPath = argValue('--input');
const outPath = argValue('--out');
const sequence = Number(argValue('--sequence', 'NaN'));
const pslPath = argValue('--psl', resolve(HERE, '../../app/src/main/assets/public_suffix_list.dat'));
const sharedHostsPath = argValue('--shared-hosts', resolve(HERE, 'shared_hosting_roots.txt'));
const allowlistPath = argValue('--allowlist', resolve(HERE, 'critical_infrastructure.txt'));
const reportPath = argValue('--report');
const allowVerification = args.includes('--allow-verification');

if (!inputPath || !outPath || !Number.isInteger(sequence) || sequence < 0) {
  console.error('usage: compile.mjs --input <sources.json> --out <out.db> --sequence <n> [options]');
  process.exit(2);
}

function loadList(path) {
  if (!existsSync(path)) {
    console.error(`missing list: ${path}`);
    process.exit(2);
  }
  const out = [];
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim().toLowerCase();
    if (!line || line.startsWith('#')) continue;
    out.push(line);
  }
  return out;
}

// Public Suffix List (exact / wildcard / exception rules; the implicit root rule means any
// single label is a public suffix). Only membership of a whole host matters here.
function loadPsl(path) {
  const exact = new Set();
  const wildcard = new Set();
  const exception = new Set();
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    let line = raw.trim().toLowerCase();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('!')) {
      // Exception rules are stored per the PSL spec as !foo.bar → bar.foo in the file.
      exception.add(line.slice(1));
      continue;
    }
    if (line.startsWith('*.')) {
      wildcard.add(line.slice(2));
      continue;
    }
    exact.add(line);
  }
  const isPublicSuffix = (host) => {
    if (exception.has(host)) return false;
    if (exact.has(host)) return true;
    const dot = host.indexOf('.');
    if (dot < 0) return true; // implicit "*" rule
    return wildcard.has(host.slice(dot + 1));
  };
  return { isPublicSuffix };
}

const atOrUnder = (host, roots) => roots.some((root) => host === root || host.endsWith('.' + root));

function reversed(host) {
  return host.split('.').reverse().join('.');
}

const psl = loadPsl(pslPath);
const sharedHosts = loadList(sharedHostsPath);
const allowlist = loadList(allowlistPath);
const sources = JSON.parse(readFileSync(inputPath, 'utf8')).sources ?? [];

mkdirSync(dirname(resolve(outPath)), { recursive: true });
if (existsSync(outPath)) rmSync(outPath);

const db = new DatabaseSync(outPath);
db.exec(`
  CREATE TABLE category (
    category_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL UNIQUE
  );
  CREATE TABLE domain_category (
    reversed_domain TEXT NOT NULL,
    category_id INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_domain_category_lookup
    ON domain_category (reversed_domain, category_id);
  CREATE TABLE source_provenance (
    source_id TEXT NOT NULL,
    licence TEXT NOT NULL,
    fetched_at_utc INTEGER NOT NULL,
    accepted_records INTEGER NOT NULL,
    rejected_records INTEGER NOT NULL
  );
`);

const insertCategory = db.prepare('INSERT INTO category(category_id, stable_key) VALUES (?, ?)');
for (const [key, id] of Object.entries(CATEGORY_IDS)) {
  if (key === 'verification' && !allowVerification) continue;
  insertCategory.run(id, key);
}
const insertDomain = db.prepare(
  'INSERT OR IGNORE INTO domain_category(reversed_domain, category_id) VALUES (?, ?)',
);
const insertProvenance = db.prepare(
  'INSERT INTO source_provenance(source_id, licence, fetched_at_utc, accepted_records, rejected_records) VALUES (?, ?, ?, ?, ?)',
);

const report = {
  schemaVersion: SCHEMA_VERSION,
  sequence,
  rows: 0,
  duplicates: 0,
  acceptedPerCategory: {},
  rejected: {},
  allowlistExcluded: 0,
  sources: [],
};

const rowCount = () => db.prepare('SELECT count(*) AS n FROM domain_category').get().n;

db.exec('BEGIN');
for (const source of sources) {
  let accepted = 0;
  let rejected = 0;
  const bump = (reason) => {
    rejected++;
    report.rejected[reason] = (report.rejected[reason] ?? 0) + 1;
  };
  for (const entry of source.entries ?? []) {
    const categoryKey = String(entry.category ?? '').toLowerCase();
    const categoryId = CATEGORY_IDS[categoryKey];
    if (categoryId === undefined) { bump('unknown_category'); continue; }
    if (categoryKey === 'verification' && !allowVerification) { bump('verification_requires_flag'); continue; }
    const host = normalizeHostname(String(entry.domain ?? ''));
    if (!host) { bump('invalid_hostname'); continue; }
    if (psl.isPublicSuffix(host)) { bump('public_suffix'); continue; }
    if (atOrUnder(host, sharedHosts)) { bump('shared_hosting_root'); continue; }
    if (atOrUnder(host, allowlist)) {
      report.allowlistExcluded++;
      continue;
    }
    const before = rowCount();
    insertDomain.run(reversed(host), categoryId);
    if (rowCount() === before) { report.duplicates++; continue; }
    accepted++;
    report.acceptedPerCategory[categoryKey] = (report.acceptedPerCategory[categoryKey] ?? 0) + 1;
  }
  insertProvenance.run(source.id ?? 'unknown', source.licence ?? 'unknown', source.fetchedAtUtc ?? 0, accepted, rejected);
  report.sources.push({ id: source.id, accepted, rejected });
}
db.exec('COMMIT');

report.rows = rowCount();
if (report.rows > MAX_ROWS) {
  db.close();
  rmSync(outPath);
  console.error(`REJECTED: ${report.rows} rows exceeds the ${MAX_ROWS} limit`);
  process.exit(1);
}

// Query-plan proof (§4.3): the runtime's exact lookup shape must be a covering index search.
const plan = db
  .prepare("EXPLAIN QUERY PLAN SELECT DISTINCT category_id FROM domain_category WHERE reversed_domain IN ('com.example', 'com.pornhub')")
  .all()
  .map((r) => r.detail)
  .join(' | ');
if (!plan.includes('COVERING INDEX idx_domain_category_lookup')) {
  console.error(`REJECTED: lookup does not use the covering index: ${plan}`);
  process.exit(1);
}
report.queryPlan = plan;

db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
const integrity = db.prepare('PRAGMA integrity_check').get();
if (integrity.integrity_check !== 'ok') {
  console.error(`REJECTED: integrity_check=${integrity.integrity_check}`);
  process.exit(1);
}
db.close();

const sha256 = createHash('sha256').update(readFileSync(outPath)).digest('hex');
report.sha256 = sha256;
report.file = resolve(outPath);

if (reportPath) {
  mkdirSync(dirname(resolve(reportPath)), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify(report));
