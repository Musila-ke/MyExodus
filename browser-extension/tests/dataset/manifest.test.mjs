// Step 4 unit coverage (plan §4.12, §8.2, §8.8): catalogue export on a synthetic source
// database, manifest content rules, signature, shrink/approval gates, quarantine review
// gate, pack digest checks, key loading and the rollback manifest builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import {
  exportCatalogue, DEFAULT_PSL_PATH, HARD_LIMITS, sha256Hex,
} from '../../scripts/lib/catalogue.mjs';
import {
  DatasetError, buildManifest, signManifest, verifySignedManifest, validateManifestContent,
  verifyPackAgainstManifest, quarantineReviewGate, loadSigningKey, buildRollbackManifest,
  publicKeySpkiBase64, publicKeyFromSpkiBase64, etagFor, packPathFor, zeroCounts,
  MANIFEST_KEYS, DATASET_MANIFEST_PROTOCOL, DATASET_SCHEMA_VERSION, LICENCE_ID, LICENCE_URL,
} from '../../scripts/lib/manifest.mjs';
import {
  FIXTURE_ATTRIBUTION, TEST_GENERATED_AT, TEST_KEY_ID, makeFixtureDb, makeTempDir, makeTestKey,
} from './helpers.mjs';

const require = createRequire(import.meta.url);
const { canonicalize } = require('../../../functions/browser-extension/json.js');

const key = makeTestKey(makeTempDir());
const packBytes = Buffer.from('fixture-gzip-pack-bytes-0123456789');
const packSha = sha256Hex(packBytes);

function assertCode(fn, code) {
  assert.throws(fn, (e) => {
    assert.ok(e instanceof DatasetError || e.code, `expected DatasetError, got ${e}`);
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return true;
  });
}

function baseManifest(overrides = {}) {
  return buildManifest({
    datasetVersion: '1',
    generatedAtUtc: TEST_GENERATED_AT,
    sourceRevision: `domain_dataset_5.db@sha256:${'a'.repeat(64)}`,
    normalizerVersion: `ut46-nt-std3-v1@sha256:${'b'.repeat(64)}`,
    publicSuffixListVersion: '2026-09-18_18-42-54_UTC',
    categoryCounts: { adult: 10, gambling: 20, social: 30 },
    quarantineCounts: zeroCounts(),
    previousManifest: null,
    shrinkReasons: {},
    shrinkApprovals: {},
    compressedBytes: packBytes.length,
    uncompressedBytes: 1000,
    sha256: packSha,
    attribution: FIXTURE_ATTRIBUTION,
    signingKeyId: TEST_KEY_ID,
    ...overrides,
  });
}

function sign(unsigned) {
  return signManifest(unsigned, { keyId: key.keyId, privateKey: key.privateKey });
}

test('exportCatalogue normalizes, dedupes, preserves cross-category and quarantines with reasons', () => {
  const dir = makeTempDir();
  const dbPath = makeFixtureDb(dir, {
    social: ['shared.example.test', 'Social-One.TEST.', 'bad host', '127.0.0.1'],
    adult: ['shared.example.test', 'bücher.example.test', 'localhost', 'co.uk',
      'myexodus-53804.web.app', 'dup.example.test', 'DUP.EXAMPLE.TEST'],
    betting: ['bet.example.test'],
  });
  const out = exportCatalogue({ dbPath, pslPath: DEFAULT_PSL_PATH, generatedAtUtc: TEST_GENERATED_AT });

  assert.deepEqual(out.report.acceptedCounts, { adult: 3, gambling: 1, social: 2 });
  assert.equal(out.report.totalAccepted, 6);
  assert.deepEqual(out.report.duplicatesWithinCategory, { adult: 1, gambling: 0, social: 0 });
  assert.deepEqual(out.report.rejectedCounts, {
    url_or_scheme_syntax: 1, ip_literal: 1, normalization_rejected: 1, public_suffix: 1,
    reserved_canary_host: 1,
  });
  assert.equal(out.report.quarantineCount, 5);
  assert.equal(out.quarantine.length, 5);
  assert.ok(out.quarantine.every((q) => typeof q.reason === 'string' && q.reason.length > 0));

  assert.deepEqual(out.records.map((r) => `${r.categoryId} ${r.domain}`), [
    'adult dup.example.test',
    'adult shared.example.test',
    'adult xn--bcher-kva.example.test',
    'gambling bet.example.test',
    'social shared.example.test',
    'social social-one.test',
  ]);
  assert.equal(out.report.crossCategory.domainsInMultipleCategories, 1);
  assert.deepEqual(out.report.crossCategory.pairCounts, { 'adult+social': 1 });

  const ndjson = out.ndjsonBytes.toString('utf8');
  assert.equal(ndjson.split('\n').length, 7);
  assert.deepEqual(JSON.parse(ndjson.split('\n')[0]), {
    categoryId: 'adult', domain: 'dup.example.test',
  });
  assert.equal(out.report.pack.records, 6);
  assert.equal(out.report.pack.uncompressedBytes, out.ndjsonBytes.length);
  assert.equal(out.report.pack.compressedBytes, out.gzBytes.length);
  assert.equal(out.report.pack.ndjsonSha256, sha256Hex(out.ndjsonBytes));
  assert.equal(out.report.pack.gzipSha256, sha256Hex(out.gzBytes));
  assert.equal(out.report.hardLimits.withinLimits, true);
  assert.equal(out.report.step, undefined);
  assert.equal(out.report.publicSuffixList.version, '2026-09-18_18-42-54_UTC');
  assert.equal(out.report.normalizer.sha256, sha256Hex(readFileSync(
    join(import.meta.dirname, '../../../tools/domain-dataset/normalize.mjs'))));
  for (const category of ['adult', 'gambling', 'social']) {
    assert.ok(out.report.source.sourceCounts[category === 'gambling' ? 'betting' : category] >= 0);
  }
  assert.equal(packPathFor('1'), '/api/v1/browser/datasets/1/pack.ndjson.gz');
});

test('exportCatalogue is deterministic across runs', () => {
  const dir = makeTempDir();
  const dbPath = makeFixtureDb(dir, {
    social: ['a.example.test', 'b.example.test'],
    adult: ['c.example.test'],
    betting: ['d.example.test'],
  });
  const first = exportCatalogue({ dbPath, pslPath: DEFAULT_PSL_PATH, generatedAtUtc: TEST_GENERATED_AT });
  const second = exportCatalogue({ dbPath, pslPath: DEFAULT_PSL_PATH, generatedAtUtc: TEST_GENERATED_AT });
  assert.equal(first.report.pack.gzipSha256, second.report.pack.gzipSha256);
  assert.equal(first.report.pack.ndjsonSha256, second.report.pack.ndjsonSha256);
  assert.ok(first.gzBytes.equals(second.gzBytes));
});

test('signed manifest: exact shape, canonical text, etag and verification', () => {
  const unsigned = baseManifest();
  const { manifest, manifestText, etag } = sign(unsigned);
  assert.deepEqual(Object.keys(manifest).sort(), [...MANIFEST_KEYS, 'signature'].sort());
  assert.equal(manifest.protocol, DATASET_MANIFEST_PROTOCOL);
  assert.equal(manifest.schemaVersion, DATASET_SCHEMA_VERSION);
  assert.equal(manifest.previousDatasetVersion, null);
  assert.equal(manifest.previousCategoryCounts, null);
  assert.equal(manifest.packPath, '/api/v1/browser/datasets/1/pack.ndjson.gz');
  assert.equal(manifest.licence.id, LICENCE_ID);
  assert.equal(manifest.licence.url, LICENCE_URL);
  assert.equal(manifest.licence.attribution, FIXTURE_ATTRIBUTION);
  assert.equal(manifestText, canonicalize(manifest));
  assert.equal(etag, etagFor(manifestText));
  assert.equal(etag, `"${sha256Hex(Buffer.from(manifestText, 'utf8'))}"`);
  assert.match(manifest.signature, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(Buffer.from(manifest.signature, 'base64url').length, 64);

  assert.equal(verifySignedManifest(manifest, key.publicKey), true);
  const other = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal(verifySignedManifest(manifest, other.publicKey), false);
  const tampered = { ...manifest, categoryCounts: { ...manifest.categoryCounts, adult: 11 } };
  assert.equal(verifySignedManifest(tampered, key.publicKey), false);
  assert.equal(verifySignedManifest({ ...manifest, extra: 1 }, key.publicKey), false);
  const { licence, ...noLicence } = manifest;
  assert.equal(verifySignedManifest(noLicence, key.publicKey), false);
});

test('validateManifestContent rejects each malformed field with a closed code', () => {
  const base = baseManifest();
  const mutate = (fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return copy;
  };
  assertCode(() => validateManifestContent(mutate((m) => { m.extra = true; })), 'MANIFEST_SHAPE');
  assertCode(() => validateManifestContent(mutate((m) => { delete m.sha256; })), 'MANIFEST_SHAPE');
  assertCode(() => validateManifestContent(mutate((m) => { m.protocol = 'other'; })), 'MANIFEST_PROTOCOL');
  assertCode(() => validateManifestContent(mutate((m) => { m.schemaVersion = 2; })), 'MANIFEST_SCHEMA');
  for (const version of ['0', '01', 'abc', 1, '18446744073709551616']) {
    assertCode(() => validateManifestContent(mutate((m) => { m.datasetVersion = version; })), 'MANIFEST_VERSION');
  }
  assertCode(() => validateManifestContent(mutate((m) => { m.generatedAtUtc = '2026-12-27 10:00:00'; })),
    'MANIFEST_GENERATED_AT');
  assertCode(() => validateManifestContent(mutate((m) => { m.sourceRevision = ''; })), 'MANIFEST_FIELD');
  assertCode(() => validateManifestContent(mutate((m) => { m.normalizerVersion = 'x'.repeat(257); })), 'MANIFEST_FIELD');
  assertCode(() => validateManifestContent(mutate((m) => { m.signingKeyId = 'bad key'; })), 'MANIFEST_FIELD');
  assertCode(() => validateManifestContent(mutate((m) => { m.categoryCounts = { adult: 1, gambling: 1 }; })),
    'MANIFEST_CATEGORY_COUNTS');
  assertCode(() => validateManifestContent(mutate((m) => { m.categoryCounts.adult = -1; })),
    'MANIFEST_CATEGORY_COUNTS');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.categoryCounts = { adult: 0, gambling: 0, social: 0 };
  })), 'MANIFEST_EMPTY_PACK');
  assertCode(() => validateManifestContent(mutate((m) => { m.categoryCounts.social = 0; })),
    'MANIFEST_ZERO_CATEGORY');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.categoryCounts = { adult: 1_500_000, gambling: 10, social: 10 };
  })), 'MANIFEST_LIMITS');
  assertCode(() => validateManifestContent(mutate((m) => { m.compressedBytes = 0; })), 'MANIFEST_LIMITS');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.compressedBytes = HARD_LIMITS.compressedBytes + 1;
  })), 'MANIFEST_LIMITS');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.uncompressedBytes = HARD_LIMITS.uncompressedBytes + 1;
  })), 'MANIFEST_LIMITS');
  assertCode(() => validateManifestContent(mutate((m) => { m.sha256 = 'A'.repeat(64); })), 'MANIFEST_FIELD');
  assertCode(() => validateManifestContent(mutate((m) => { m.packPath = '/api/v1/browser/datasets/2/pack.ndjson.gz'; })),
    'MANIFEST_PACK_PATH');
  assertCode(() => validateManifestContent(mutate((m) => { m.quarantineCounts = { adult: 0, gambling: 0 }; })),
    'MANIFEST_QUARANTINE_COUNTS');
  assertCode(() => validateManifestContent(mutate((m) => { m.quarantineCounts.social = -1; })),
    'MANIFEST_QUARANTINE_COUNTS');
  assertCode(() => validateManifestContent(mutate((m) => { m.quarantineCounts.social = HARD_LIMITS.records + 1; })),
    'MANIFEST_QUARANTINE_COUNTS');
  assertCode(() => validateManifestContent(mutate((m) => { m.licence.attribution = 'no sources listed'; })),
    'MANIFEST_LICENCE');
  assertCode(() => validateManifestContent(mutate((m) => { m.licence.id = 'MIT'; })), 'MANIFEST_LICENCE');
  assertCode(() => validateManifestContent(mutate((m) => { m.licence.extra = 'x'; })), 'MANIFEST_LICENCE');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.previousDatasetVersion = '0';
  })), 'MANIFEST_PREVIOUS');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.previousCategoryCounts = zeroCounts();
  })), 'MANIFEST_PREVIOUS');
  assertCode(() => validateManifestContent(mutate((m) => {
    m.previousDatasetVersion = '1';
    m.previousCategoryCounts = { adult: 10, gambling: 20, social: 30 };
  })), 'MANIFEST_MONOTONIC');
  const v2 = structuredClone(base);
  v2.datasetVersion = '2';
  v2.packPath = '/api/v1/browser/datasets/2/pack.ndjson.gz';
  v2.previousDatasetVersion = '1';
  v2.previousCategoryCounts = { adult: 1, gambling: 20, social: 30 };
  assertCode(() => validateManifestContent(v2, {
    previousManifest: { datasetVersion: '1', categoryCounts: { adult: 10, gambling: 20, social: 30 } },
  }), 'MANIFEST_PREVIOUS');
  const v2Linked = structuredClone(v2);
  v2Linked.previousCategoryCounts = { adult: 10, gambling: 20, social: 30 };
  assertCode(() => validateManifestContent(structuredClone(v2Linked), {
    previousManifest: { datasetVersion: '2', categoryCounts: { adult: 10, gambling: 20, social: 30 } },
  }), 'MANIFEST_MONOTONIC');
  assertCode(() => validateManifestContent(structuredClone(v2Linked), { previousManifest: null }),
    'MANIFEST_PREVIOUS');
  validateManifestContent(structuredClone(v2Linked), {
    previousManifest: { datasetVersion: '1', categoryCounts: { adult: 10, gambling: 20, social: 30 } },
  });
});

test('shrink rules: reason required for any decrease, two-person approval above 10 percent', () => {
  const previousManifest = { datasetVersion: '1', categoryCounts: { adult: 100, gambling: 20, social: 30 } };
  const build = (overrides) => buildManifest({
    datasetVersion: '2',
    generatedAtUtc: TEST_GENERATED_AT,
    sourceRevision: 'src@sha256:abc',
    normalizerVersion: 'norm',
    publicSuffixListVersion: 'psl',
    categoryCounts: { adult: 90, gambling: 20, social: 30 },
    quarantineCounts: zeroCounts(),
    previousManifest,
    shrinkReasons: {},
    shrinkApprovals: {},
    compressedBytes: packBytes.length,
    uncompressedBytes: 1000,
    sha256: packSha,
    attribution: FIXTURE_ATTRIBUTION,
    signingKeyId: TEST_KEY_ID,
    ...overrides,
  });

  assertCode(() => build({}), 'MANIFEST_SHRINK_REASON');
  // exactly 10 percent: reason is enough, no approval record
  const exactlyTen = build({ shrinkReasons: { adult: 'source list corrected' } });
  assert.equal(exactlyTen.categoryCounts.adult, 90);
  const signedTen = sign(exactlyTen);
  assert.equal(verifySignedManifest(signedTen.manifest, key.publicKey), true);

  // 11 percent: approval required
  const elevenCounts = { adult: 89, gambling: 20, social: 30 };
  assertCode(() => build({
    categoryCounts: elevenCounts, shrinkReasons: { adult: 'source list corrected' },
  }), 'MANIFEST_SHRINK_APPROVAL');
  const approval = { approvers: ['alice', 'bob'], approvedAtUtc: TEST_GENERATED_AT };
  assertCode(() => build({
    categoryCounts: elevenCounts,
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { adult: { ...approval, approvers: ['alice'] } },
  }), 'MANIFEST_SHRINK_APPROVAL');
  assertCode(() => build({
    categoryCounts: elevenCounts,
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { adult: { ...approval, approvers: ['alice', 'alice'] } },
  }), 'MANIFEST_SHRINK_APPROVAL');
  assertCode(() => build({
    categoryCounts: elevenCounts,
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { adult: { ...approval, approvedAtUtc: 'yesterday' } },
  }), 'MANIFEST_SHRINK_APPROVAL');
  assertCode(() => build({
    categoryCounts: elevenCounts,
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { adult: { ...approval, extra: true } },
  }), 'MANIFEST_SHRINK_APPROVAL');
  assertCode(() => build({
    categoryCounts: elevenCounts,
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { adult: { approvers: ['alice', ''], approvedAtUtc: TEST_GENERATED_AT } },
  }), 'MANIFEST_SHRINK_APPROVAL');

  const approved = build({
    categoryCounts: elevenCounts,
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { adult: approval },
  });
  assert.equal(verifySignedManifest(sign(approved).manifest, key.publicKey), true);

  // reason/approval on a category that did not shrink
  assertCode(() => build({
    shrinkReasons: { adult: 'source list corrected', gambling: 'not actually shrunk' },
  }), 'MANIFEST_SHRINK_REASON');
  assertCode(() => build({
    shrinkReasons: { adult: 'source list corrected' },
    shrinkApprovals: { gambling: approval },
  }), 'MANIFEST_SHRINK_APPROVAL');
  assertCode(() => build({ shrinkReasons: { adult: '' } }), 'MANIFEST_SHRINK_REASON');
  assertCode(() => build({ shrinkReasons: { adult: 'x'.repeat(501) } }), 'MANIFEST_SHRINK_REASON');
  assertCode(() => build({ shrinkReasons: { video: 'unknown category' } }), 'MANIFEST_SHRINK_REASON');
});

test('verifyPackAgainstManifest enforces length and digest', () => {
  const manifest = baseManifest();
  assert.equal(verifyPackAgainstManifest(packBytes, manifest), true);
  assertCode(() => verifyPackAgainstManifest(packBytes.subarray(1), manifest), 'PACK_MISMATCH');
  const other = Buffer.from(packBytes);
  other[0] ^= 0x01;
  assertCode(() => verifyPackAgainstManifest(other, manifest), 'PACK_MISMATCH');
  assertCode(() => verifyPackAgainstManifest('not a buffer', manifest), 'PACK_MISMATCH');
});

test('loadSigningKey validates key id, curve and key file', () => {
  const loaded = loadSigningKey({ keyId: key.keyId, keyFile: key.keyFile });
  assert.equal(loaded.publicKey.asymmetricKeyType, 'ec');
  const spki = publicKeySpkiBase64(loaded.publicKey);
  assert.equal(publicKeySpkiBase64(loaded.privateKey), spki);
  assert.equal(publicKeySpkiBase64(publicKeyFromSpkiBase64(spki)), spki);
  assertCode(() => publicKeyFromSpkiBase64('bm90LWEta2V5'), 'KEY_INVALID');

  assertCode(() => loadSigningKey({ keyId: 'short', keyFile: key.keyFile }), 'KEY_INVALID');
  assertCode(() => loadSigningKey({ keyId: key.keyId, keyFile: join(makeTempDir(), 'missing.pem') }), 'KEY_INVALID');
  const dir = makeTempDir();
  const rsa = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const rsaFile = join(dir, 'rsa.pem');
  writeFileSync(rsaFile, rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assertCode(() => loadSigningKey({ keyId: key.keyId, keyFile: rsaFile }), 'KEY_INVALID');
});

function quarantineRow(sourceCategory, reversedDomain) {
  return {
    sourceCategory,
    categoryId: sourceCategory === 'betting' ? 'gambling' : sourceCategory,
    reversedDomain,
    host: reversedDomain.split('.').reverse().join('.'),
    reason: 'ip_literal',
  };
}

function dispositionFor(row) {
  return {
    key: `${row.sourceCategory}|${row.reversedDomain}`,
    disposition: 'excluded_invalid',
    reviewedBy: 'reviewer-1',
    reviewedAtUtc: TEST_GENERATED_AT,
  };
}

test('quarantineReviewGate: dispositions, limits and category mapping', () => {
  assert.deepEqual(
    quarantineReviewGate({ quarantine: [], sourceCounts: {}, dispositions: [] }),
    { reviewedCount: 0, quarantineCounts: zeroCounts() },
  );
  const adultRow = quarantineRow('adult', 'test.example');
  const bettingRow = quarantineRow('betting', 'bet.example');
  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow], sourceCounts: { adult: 1_000_000 }, dispositions: [],
  }), 'QUARANTINE_DISPOSITION_MISSING');

  const passed = quarantineReviewGate({
    quarantine: [adultRow, bettingRow],
    sourceCounts: { adult: 1_000_000, betting: 1_000_000 },
    dispositions: [dispositionFor(adultRow), dispositionFor(bettingRow)],
  });
  assert.deepEqual(passed, {
    reviewedCount: 2,
    quarantineCounts: { adult: 1, gambling: 1, social: 0 },
  });

  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow],
    sourceCounts: { adult: 1_000_000 },
    dispositions: [dispositionFor(adultRow), dispositionFor(bettingRow)],
  }), 'QUARANTINE_DISPOSITION_UNKNOWN');
  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow],
    sourceCounts: { adult: 1_000_000 },
    dispositions: [{ ...dispositionFor(adultRow), disposition: 'ignored' }],
  }), 'QUARANTINE_DISPOSITION_INVALID');
  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow],
    sourceCounts: { adult: 1_000_000 },
    dispositions: [dispositionFor(adultRow), dispositionFor(adultRow)],
  }), 'QUARANTINE_DISPOSITION_INVALID');
  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow],
    sourceCounts: { adult: 1_000_000 },
    dispositions: [{ ...dispositionFor(adultRow), extra: 1 }],
  }), 'QUARANTINE_DISPOSITION_INVALID');
  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow],
    sourceCounts: { adult: 1_000_000 },
    dispositions: [{ ...dispositionFor(adultRow), reviewedBy: '' }],
  }), 'QUARANTINE_DISPOSITION_INVALID');
  assertCode(() => quarantineReviewGate({
    quarantine: [adultRow],
    sourceCounts: { adult: 1_000_000 },
    dispositions: [{ ...dispositionFor(adultRow), reviewedAtUtc: '2026-12-27' }],
  }), 'QUARANTINE_DISPOSITION_INVALID');

  const many = Array.from({ length: 51 }, (_, i) => quarantineRow('adult', `row${i}.example`));
  assertCode(() => quarantineReviewGate({
    quarantine: many,
    sourceCounts: { adult: 10_000_000 },
    dispositions: many.map(dispositionFor),
  }), 'QUARANTINE_LIMIT_EXCEEDED');

  // 0.01 percent of a category: 1 row in 10000 sources passes, 2 rows fails
  const one = quarantineRow('adult', 'one.example');
  const two = [one, quarantineRow('adult', 'two.example')];
  assert.equal(quarantineReviewGate({
    quarantine: [one], sourceCounts: { adult: 10000 }, dispositions: [dispositionFor(one)],
  }).reviewedCount, 1);
  assertCode(() => quarantineReviewGate({
    quarantine: two, sourceCounts: { adult: 10000 }, dispositions: two.map(dispositionFor),
  }), 'QUARANTINE_LIMIT_EXCEEDED');
  assertCode(() => quarantineReviewGate({
    quarantine: [one], sourceCounts: {}, dispositions: [dispositionFor(one)],
  }), 'QUARANTINE_LIMIT_EXCEEDED');
});

test('buildRollbackManifest points a new higher version at older approved pack bytes', () => {
  const v1 = baseManifest({ categoryCounts: { adult: 5, gambling: 5, social: 5 } });
  const v1Signed = sign(v1);
  const v2 = baseManifest({
    datasetVersion: '2',
    categoryCounts: { adult: 10, gambling: 10, social: 10 },
    previousManifest: v1Signed.manifest,
  });
  const v2Signed = sign(v2);
  const args = {
    sourceManifest: v1Signed.manifest,
    currentManifest: v2Signed.manifest,
    newDatasetVersion: '3',
    generatedAtUtc: TEST_GENERATED_AT,
    signingKeyId: TEST_KEY_ID,
  };
  assertCode(() => buildRollbackManifest(args), 'MANIFEST_SHRINK_REASON');
  const reasons = { adult: 'rollback to v1', gambling: 'rollback to v1', social: 'rollback to v1' };
  assertCode(() => buildRollbackManifest({ ...args, shrinkReasons: reasons }), 'MANIFEST_SHRINK_APPROVAL');
  const approval = { approvers: ['alice', 'bob'], approvedAtUtc: TEST_GENERATED_AT };
  const approvals = { adult: approval, gambling: approval, social: approval };
  const rollback = buildRollbackManifest({ ...args, shrinkReasons: reasons, shrinkApprovals: approvals });
  assert.equal(rollback.datasetVersion, '3');
  assert.equal(rollback.previousDatasetVersion, '2');
  assert.deepEqual(rollback.previousCategoryCounts, { adult: 10, gambling: 10, social: 10 });
  assert.deepEqual(rollback.categoryCounts, { adult: 5, gambling: 5, social: 5 });
  assert.equal(rollback.sha256, v1Signed.manifest.sha256);
  assert.equal(rollback.compressedBytes, v1Signed.manifest.compressedBytes);
  assert.equal(rollback.uncompressedBytes, v1Signed.manifest.uncompressedBytes);
  assert.equal(rollback.sourceRevision, v1Signed.manifest.sourceRevision);
  assert.equal(rollback.licence.attribution, FIXTURE_ATTRIBUTION);
  assert.equal(rollback.packPath, '/api/v1/browser/datasets/3/pack.ndjson.gz');
  const signed = sign(rollback);
  assert.equal(verifySignedManifest(signed.manifest, key.publicKey), true);
  validateManifestContent(signed.manifest, { previousManifest: v2Signed.manifest });

  assertCode(() => buildRollbackManifest({ ...args, newDatasetVersion: '2', shrinkReasons: reasons,
    shrinkApprovals: approvals }), 'MANIFEST_MONOTONIC');
});
