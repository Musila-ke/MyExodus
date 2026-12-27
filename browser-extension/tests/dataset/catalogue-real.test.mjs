// Step 4 real-source check (plan §4.12, §8.2): the authoritative Android catalogue
// (tools/domain-dataset/out/domain_dataset_5.db) exports deterministically to the recorded
// pack. Local-only: skips when the database is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  exportCatalogue, DEFAULT_DB_PATH, sha256Hex,
} from '../../scripts/lib/catalogue.mjs';

const skip = !existsSync(DEFAULT_DB_PATH);

test('authoritative catalogue exports to the recorded pack', { skip }, () => {
  assert.equal(
    sha256Hex(readFileSync(DEFAULT_DB_PATH)),
    'df62be5c9bb7700068bf0b1d01efd807e99d5fd22cbb58da07978c866a579abf',
  );
  const out = exportCatalogue();
  const report = out.report;
  assert.equal(report.step, undefined);
  assert.deepEqual(report.source.sourceCounts, {
    social: 817, adult: 508204, betting: 131782, video: 2785, news: 0, shopping: 30102,
  });
  assert.deepEqual(report.source.outOfScopeSourceCounts, { video: 2785, news: 0, shopping: 30102 });
  assert.equal(report.source.sha256,
    'df62be5c9bb7700068bf0b1d01efd807e99d5fd22cbb58da07978c866a579abf');
  assert.equal(report.source.sizeBytes, 35999744);
  assert.deepEqual(report.acceptedCounts, { adult: 508204, gambling: 131782, social: 817 });
  assert.equal(report.totalAccepted, 640803);
  assert.deepEqual(report.duplicatesWithinCategory, { adult: 0, gambling: 0, social: 0 });
  assert.deepEqual(report.rejectedCounts, {});
  assert.equal(report.quarantineCount, 0);
  assert.equal(out.quarantine.length, 0);
  assert.equal(report.crossCategory.domainsInMultipleCategories, 307);
  assert.deepEqual(report.crossCategory.pairCounts, { 'adult+social': 22, 'adult+gambling': 285 });
  assert.deepEqual(report.crossCategory.tripleCount, { adult_gambling_social: 0 });
  assert.deepEqual(report.pack, {
    records: 640803,
    uncompressedBytes: 31972213,
    compressedBytes: 3165998,
    ndjsonSha256: 'b1ef0e3361b9486c94b2096cf72032b4c6d5d72afb34a519b5e3308f2d664d81',
    gzipSha256: '42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed',
    maxLineBytes: 108,
  });
  assert.equal(report.normalizer.sha256,
    '29a5b163cf6dfd90db3f2368d0c8f04c01589898e71915cbc361124fd4eff38d');
  assert.equal(report.publicSuffixList.version, '2026-09-18_18-42-54_UTC');
  assert.equal(report.publicSuffixList.sha256,
    '330c1c710ba29ecb125107b96d16b63878eaefd7afc0de6b4649d2d7e261d261');
  assert.equal(report.hardLimits.withinLimits, true);
  assert.equal(out.gzBytes.length, 3165998);
  assert.equal(out.ndjsonBytes.length, 31972213);
  assert.equal(sha256Hex(out.gzBytes), report.pack.gzipSha256);
  assert.equal(sha256Hex(out.ndjsonBytes), report.pack.ndjsonSha256);
  assert.equal(report.reservedHosts.excludedFromCategories, true);
  assert.equal(report.reservedHosts.canaryHost, 'myexodus-53804.web.app');
});
