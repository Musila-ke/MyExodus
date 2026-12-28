// Step 10 unit coverage (plan §4.12, §8.8, §9): the real staged v1 dataset produced by
// the Step 4 publisher — signed manifest against the pinned production key, pack digest
// and the full streaming import of the real 640k-record pack.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import nodeCrypto from 'node:crypto';
import { DEFAULT_PUBLIC_CONFIG } from '../../scripts/lib/public-config.mjs';
import { verifyDatasetManifestText } from '../../src/core/dataset/verify.ts';
import { parseDatasetManifest } from '../../src/core/dataset/manifest.ts';
import { streamImportDatasetPack } from '../../src/core/dataset/streamImport.ts';

const REAL_DIR = new URL('../../build/dataset/v1/', import.meta.url);
const skipReal = !existsSync(new URL('manifest.jcs.txt', REAL_DIR)) ||
  !existsSync(new URL('pack.ndjson.gz', REAL_DIR));

const EXPECTED_COUNTS = { adult: 508204, gambling: 131782, social: 817 };
const EXPECTED_UNCOMPRESSED = 31972213;
const EXPECTED_COMPRESSED = 3165998;
const EXPECTED_PACK_SHA = '42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed';
const EXPECTED_DIGEST = '68d795c76120280c6b731be790d4c272c332c3102d72e080f043381b26c85aa0';

test('real staged v1 manifest and pack satisfy the pinned production contract', { skip: skipReal }, async () => {
  const manifestText = readFileSync(new URL('manifest.jcs.txt', REAL_DIR), 'utf8');
  const verified = await verifyDatasetManifestText({
    manifestText,
    pinnedKey: DEFAULT_PUBLIC_CONFIG.datasetManifestKey,
    active: null,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.decision, 'new');
  assert.equal(verified.manifestDigestHex, EXPECTED_DIGEST);
  const manifest = verified.manifest;
  assert.equal(manifest.datasetVersion, '1');
  assert.deepEqual(manifest.categoryCounts, EXPECTED_COUNTS);
  assert.equal(manifest.sha256, EXPECTED_PACK_SHA);
  assert.equal(manifest.compressedBytes, EXPECTED_COMPRESSED);
  assert.equal(manifest.uncompressedBytes, EXPECTED_UNCOMPRESSED);
  assert.equal(manifest.packPath, '/api/v1/browser/datasets/1/pack.ndjson.gz');
  assert.equal(parseDatasetManifest(JSON.parse(manifestText)).ok, true);

  const packBytes = new Uint8Array(readFileSync(new URL('pack.ndjson.gz', REAL_DIR)));
  assert.equal(packBytes.length, EXPECTED_COMPRESSED);
  assert.equal(nodeCrypto.createHash('sha256').update(packBytes).digest('hex'), EXPECTED_PACK_SHA);

  const counts = { adult: 0, gambling: 0, social: 0 };
  let batched = 0;
  const result = await streamImportDatasetPack({
    packBytes,
    categoryCounts: manifest.categoryCounts,
    uncompressedBytes: manifest.uncompressedBytes,
    onBatch: async (records) => {
      batched += records.length;
      for (const record of records) counts[record.categoryId] += 1;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.recordCount, 640803);
  assert.deepEqual(result.categoryCounts, EXPECTED_COUNTS);
  assert.equal(result.uncompressedBytes, EXPECTED_UNCOMPRESSED);
  assert.equal(batched, 640803);
  assert.deepEqual(counts, EXPECTED_COUNTS);
});
