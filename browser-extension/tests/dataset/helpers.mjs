// Shared fixtures for the Step 4 dataset tests: temp dirs, a synthetic source SQLite
// database with the Android catalogue schema, a local test signing key and the D9
// attribution text.
import { DatabaseSync } from 'node:sqlite';
import nodeCrypto from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEST_KEY_ID = 'test-dataset-key-1';
export const TEST_GENERATED_AT = '2026-12-27T10:00:00Z';

export const FIXTURE_ATTRIBUTION = [
  'MyExodus domain-category dataset fixture attribution and licence notice.',
  'Sources: IPFire DBL (https://www.ipfire.org/dbl) CC-BY-SA-4.0;',
  'Bon-Appetit/porn-domains is licensed under CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/).',
  'This derivative work is distributed under CC BY-SA 4.0.',
  '',
].join('\n');

export function makeTempDir(prefix = 'mx-dataset-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function reverseDomain(host) {
  return host.split('.').reverse().join('.');
}

export function makeFixtureDb(dir, { hostname = 'fixture.db', social = [], adult = [], betting = [] } = {}) {
  const dbPath = join(dir, hostname);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE category (category_id INTEGER PRIMARY KEY, stable_key TEXT NOT NULL UNIQUE);
    CREATE TABLE domain_category (
      reversed_domain TEXT NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (reversed_domain, category_id)
    );
  `);
  const insertCategory = db.prepare('INSERT INTO category (category_id, stable_key) VALUES (?, ?)');
  const insertDomain = db.prepare('INSERT INTO domain_category (reversed_domain, category_id) VALUES (?, ?)');
  insertCategory.run(1, 'social');
  insertCategory.run(2, 'adult');
  insertCategory.run(3, 'betting');
  const byCategory = { 1: social, 2: adult, 3: betting };
  for (const [categoryId, hosts] of Object.entries(byCategory)) {
    for (const host of hosts) insertDomain.run(reverseDomain(host), Number(categoryId));
  }
  db.close();
  return dbPath;
}

export function makeTestKey(dir) {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyFile = join(dir, 'dataset-manifest-key.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return { keyId: TEST_KEY_ID, keyFile, publicKey, privateKey };
}
