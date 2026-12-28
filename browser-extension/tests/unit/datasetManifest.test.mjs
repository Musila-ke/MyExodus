// Step 10 unit coverage (plan §4.12, §8.8, §9): dataset manifest schema mirror,
// pinned-key signature verification, monotonic/previous-chain version decisions and
// the real staged manifest against the pinned production key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import nodeCrypto from 'node:crypto';
import {
  buildManifest,
  signManifest,
  publicKeySpkiBase64,
  etagFor,
  zeroCounts,
} from '../../scripts/lib/manifest.mjs';
import { DEFAULT_PUBLIC_CONFIG } from '../../scripts/lib/public-config.mjs';
import { TEST_KEY_ID, TEST_GENERATED_AT, FIXTURE_ATTRIBUTION } from '../dataset/helpers.mjs';
import {
  parseDatasetManifest,
  DATASET_HARD_LIMITS,
  isDatasetUint64Decimal,
} from '../../src/core/dataset/manifest.ts';
import {
  verifyDatasetManifestValue,
  verifyDatasetManifestText,
  compareDatasetManifestToActive,
  datasetManifestDigestHex,
} from '../../src/core/dataset/verify.ts';

const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pinnedKey = { keyId: TEST_KEY_ID, spkiBase64: publicKeySpkiBase64(publicKey) };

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
    compressedBytes: 100,
    uncompressedBytes: 1000,
    sha256: 'c'.repeat(64),
    attribution: FIXTURE_ATTRIBUTION,
    signingKeyId: TEST_KEY_ID,
    ...overrides,
  });
}

function signed(overrides = {}) {
  return signManifest(baseManifest(overrides), { keyId: TEST_KEY_ID, privateKey });
}

test('parseDatasetManifest accepts a signed manifest and mirrors the publisher failure codes', () => {
  const valid = signed();
  const parsed = parseDatasetManifest(valid.manifest);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.manifest.datasetVersion, '1');
  assert.deepEqual(parsed.manifest.categoryCounts, { adult: 10, gambling: 20, social: 30 });
  assert.equal(parsed.manifest.licence.id, 'CC-BY-SA-4.0');
  assert.deepEqual(parsed.manifest.shrinkReasons, {});
  assert.deepEqual(parsed.manifest.shrinkApprovals, {});

  function codeFor(mutate, source = valid.manifest) {
    const clone = structuredClone(source);
    const returned = mutate(clone);
    const candidate = returned === undefined ? clone : returned;
    const result = parseDatasetManifest(candidate);
    assert.equal(result.ok, false, 'expected parse failure');
    return result.code;
  }

  assert.equal(codeFor((m) => { delete m.signature; }), 'manifest_shape');
  assert.equal(codeFor((m) => { m.extra = true; }), 'manifest_shape');
  assert.equal(codeFor((m) => { m.signature = 7; }), 'manifest_shape');
  assert.equal(codeFor((m) => { m.protocol = 'other-protocol'; }), 'manifest_protocol');
  assert.equal(codeFor((m) => { m.schemaVersion = 2; }), 'manifest_schema');
  assert.equal(codeFor((m) => { m.datasetVersion = '0'; }), 'manifest_version');
  assert.equal(codeFor((m) => { m.datasetVersion = '01'; }), 'manifest_version');
  assert.equal(codeFor((m) => { m.datasetVersion = '1'.padEnd(21, '0'); }), 'manifest_version');
  assert.equal(codeFor((m) => { m.packPath = '/wrong'; }), 'manifest_pack_path');
  assert.equal(codeFor((m) => { m.generatedAtUtc = '2026-12-27 10:00:00'; }), 'manifest_generated_at');
  assert.equal(codeFor((m) => { m.sourceRevision = ''; }), 'manifest_field');
  assert.equal(codeFor((m) => { m.signingKeyId = 'bad key!'; }), 'manifest_field');
  assert.equal(codeFor((m) => { m.sha256 = 'nothex'; }), 'manifest_field');
  assert.equal(codeFor((m) => { m.categoryCounts.adult = -1; }), 'manifest_category_counts');
  assert.equal(codeFor((m) => { m.categoryCounts = { adult: 10, gambling: 20 }; }), 'manifest_category_counts');
  assert.equal(
    codeFor((m) => { m.categoryCounts = { adult: 0, gambling: 0, social: 0 }; }),
    'manifest_empty_pack',
  );
  assert.equal(codeFor((m) => { m.categoryCounts.social = 0; }), 'manifest_zero_category');
  assert.equal(codeFor((m) => { m.categoryCounts.adult = DATASET_HARD_LIMITS.records; }), 'manifest_limits');
  assert.equal(
    codeFor((m) => { m.previousCategoryCounts = { adult: 10, gambling: 20, social: 30 }; }),
    'manifest_previous',
  );
  assert.equal(codeFor((m) => { m.quarantineCounts.adult = -1; }), 'manifest_quarantine_counts');
  assert.equal(codeFor((m) => { m.compressedBytes = 0; }), 'manifest_limits');
  assert.equal(
    codeFor((m) => { m.uncompressedBytes = DATASET_HARD_LIMITS.uncompressedBytes + 1; }),
    'manifest_limits',
  );
  assert.equal(codeFor((m) => { m.licence.id = 'MIT'; }), 'manifest_licence');
  assert.equal(codeFor((m) => { m.licence.attribution = 'no attribution'; }), 'manifest_licence');
  assert.equal(codeFor((m) => { m.licence.url = 'https://example.com'; }), 'manifest_licence');

  const previous = baseManifest();
  const v2 = signed({ datasetVersion: '2', previousManifest: previous });
  assert.equal(parseDatasetManifest(v2.manifest).ok, true);
  assert.equal(
    codeFor((m) => { m.previousDatasetVersion = '2'; }, v2.manifest),
    'manifest_monotonic',
  );
  assert.equal(
    codeFor((m) => { m.previousDatasetVersion = 'x'; }, v2.manifest),
    'manifest_previous',
  );

  // Shrink gates: exactly 10% needs a reason only; above 10% needs a reason and approval.
  const exactTen = signed({
    datasetVersion: '2',
    previousManifest: baseManifest(),
    categoryCounts: { adult: 9, gambling: 20, social: 30 },
    shrinkReasons: { adult: 'retired domains' },
  });
  assert.equal(parseDatasetManifest(exactTen.manifest).ok, true);
  assert.equal(
    codeFor((m) => { delete m.shrinkReasons.adult; }, exactTen.manifest),
    'manifest_shrink_reason',
  );
  assert.equal(
    codeFor((m) => { m.categoryCounts.adult = 8; }, exactTen.manifest),
    'manifest_shrink_approval',
  );
  assert.equal(
    codeFor((m) => {
      m.shrinkApprovals.adult = { approvers: ['only-one'], approvedAtUtc: TEST_GENERATED_AT };
    }, exactTen.manifest),
    'manifest_shrink_approval',
  );
  assert.equal(
    codeFor((m) => {
      m.shrinkApprovals.adult = {
        approvers: ['reviewer-a', 'reviewer-a'],
        approvedAtUtc: TEST_GENERATED_AT,
      };
    }, exactTen.manifest),
    'manifest_shrink_approval',
  );
  assert.equal(
    codeFor((m) => { m.shrinkReasons.gambling = 'unexpected'; }, valid.manifest),
    'manifest_shrink_reason',
  );
  const approvedShrink = signed({
    datasetVersion: '2',
    previousManifest: baseManifest(),
    categoryCounts: { adult: 8, gambling: 20, social: 30 },
    shrinkReasons: { adult: 'retired domains' },
    shrinkApprovals: {
      adult: { approvers: ['reviewer-a', 'reviewer-b'], approvedAtUtc: TEST_GENERATED_AT },
    },
  });
  assert.equal(parseDatasetManifest(approvedShrink.manifest).ok, true);
});

test('verifyDatasetManifestText verifies the pinned signature, digest and pinned key binding', async () => {
  const { manifestText, etag } = signed();
  const result = await verifyDatasetManifestText({ manifestText, pinnedKey, active: null });
  assert.equal(result.ok, true);
  assert.equal(result.decision, 'new');
  assert.equal(`"${result.manifestDigestHex}"`, etag);

  const tampered = manifestText.replace('"adult":10', '"adult":11');
  assert.notEqual(tampered, manifestText);
  const badSig = await verifyDatasetManifestText({ manifestText: tampered, pinnedKey, active: null });
  assert.deepEqual(badSig, { ok: false, code: 'manifest_signature_invalid' });

  const wrongKeyId = await verifyDatasetManifestText({
    manifestText,
    pinnedKey: { keyId: 'other-key-id', spkiBase64: pinnedKey.spkiBase64 },
    active: null,
  });
  assert.deepEqual(wrongKeyId, { ok: false, code: 'manifest_key_mismatch' });

  const otherKey = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const wrongKey = await verifyDatasetManifestText({
    manifestText,
    pinnedKey: { keyId: TEST_KEY_ID, spkiBase64: publicKeySpkiBase64(otherKey.publicKey) },
    active: null,
  });
  assert.deepEqual(wrongKey, { ok: false, code: 'manifest_signature_invalid' });

  const malformedSpki = await verifyDatasetManifestText({
    manifestText,
    pinnedKey: { keyId: TEST_KEY_ID, spkiBase64: '!!!!not-base64!!!!' },
    active: null,
  });
  assert.deepEqual(malformedSpki, { ok: false, code: 'manifest_key_invalid' });

  const notADerKey = await verifyDatasetManifestText({
    manifestText,
    pinnedKey: { keyId: TEST_KEY_ID, spkiBase64: Buffer.from('garbage').toString('base64') },
    active: null,
  });
  assert.deepEqual(notADerKey, { ok: false, code: 'manifest_key_invalid' });

  const badJson = await verifyDatasetManifestText({ manifestText: '{"broken":', pinnedKey, active: null });
  assert.deepEqual(badJson, { ok: false, code: 'manifest_json_invalid' });

  const parsed = await verifyDatasetManifestText({ manifestText, pinnedKey, active: null });
  assert.equal(parsed.ok, true);
  const badSignatureShape = structuredClone(parsed.manifest);
  badSignatureShape.signature = 'short';
  const shapeResult = await verifyDatasetManifestValue({
    manifestJson: badSignatureShape,
    pinnedKey,
    active: null,
  });
  assert.deepEqual(shapeResult, { ok: false, code: 'manifest_signature_invalid' });
});

test('compareDatasetManifestToActive enforces monotonic versions and previous chains', async () => {
  const v1 = signed();
  const v1Digest = await datasetManifestDigestHex(v1.manifest);
  const activeV1 = {
    datasetVersion: '1',
    manifestDigestHex: v1Digest,
    sha256: v1.manifest.sha256,
    categoryCounts: { ...v1.manifest.categoryCounts },
  };

  assert.equal(compareDatasetManifestToActive(v1.manifest, v1Digest, activeV1), 'up_to_date');
  assert.equal(
    compareDatasetManifestToActive(v1.manifest, 'f'.repeat(64), activeV1),
    'manifest_version_conflict',
  );

  const activeV2 = { ...activeV1, datasetVersion: '2' };
  assert.equal(
    compareDatasetManifestToActive(v1.manifest, v1Digest, activeV2),
    'manifest_downgrade_rejected',
  );

  const v3NoPrevious = signed({ datasetVersion: '3' });
  const v3Digest = await datasetManifestDigestHex(v3NoPrevious.manifest);
  assert.equal(
    compareDatasetManifestToActive(v3NoPrevious.manifest, v3Digest, activeV1),
    'manifest_previous_mismatch',
  );

  const wrongCounts = signed({
    datasetVersion: '2',
    previousManifest: { datasetVersion: '1', categoryCounts: { adult: 9, gambling: 20, social: 30 } },
    categoryCounts: { adult: 9, gambling: 20, social: 30 },
  });
  const wrongDigest = await datasetManifestDigestHex(wrongCounts.manifest);
  assert.equal(
    compareDatasetManifestToActive(wrongCounts.manifest, wrongDigest, activeV1),
    'manifest_previous_mismatch',
  );

  const chained = signed({ datasetVersion: '2', previousManifest: baseManifest() });
  const chainedDigest = await datasetManifestDigestHex(chained.manifest);
  assert.equal(compareDatasetManifestToActive(chained.manifest, chainedDigest, activeV1), 'new');

  const skipped = signed({
    datasetVersion: '5',
    previousManifest: { datasetVersion: '3', categoryCounts: { adult: 10, gambling: 20, social: 30 } },
  });
  const skippedDigest = await datasetManifestDigestHex(skipped.manifest);
  assert.equal(compareDatasetManifestToActive(skipped.manifest, skippedDigest, activeV1), 'new');

  const again = await verifyDatasetManifestText({
    manifestText: v1.manifestText,
    pinnedKey,
    active: activeV1,
  });
  assert.equal(again.ok, true);
  assert.equal(again.decision, 'up_to_date');

  const conflicting = signed({ sourceRevision: 'different-source-revision' });
  const conflictResult = await verifyDatasetManifestText({
    manifestText: conflicting.manifestText,
    pinnedKey,
    active: activeV1,
  });
  assert.deepEqual(conflictResult, { ok: false, code: 'manifest_version_conflict' });
});

test('isDatasetUint64Decimal bounds the u64 decimal strings', () => {
  assert.equal(isDatasetUint64Decimal('0'), true);
  assert.equal(isDatasetUint64Decimal('18446744073709551615'), true);
  assert.equal(isDatasetUint64Decimal('18446744073709551616'), false);
  assert.equal(isDatasetUint64Decimal('01'), false);
  assert.equal(isDatasetUint64Decimal(1), false);
  assert.equal(isDatasetUint64Decimal(''), false);
});

const REAL_DIR = new URL('../../build/dataset/v1/', import.meta.url);
const skipReal = !existsSync(new URL('manifest.jcs.txt', REAL_DIR));

test('real staged v1 manifest verifies against the pinned production key', { skip: skipReal }, async () => {
  const manifestText = readFileSync(new URL('manifest.jcs.txt', REAL_DIR), 'utf8');
  const result = await verifyDatasetManifestText({
    manifestText,
    pinnedKey: DEFAULT_PUBLIC_CONFIG.datasetManifestKey,
    active: null,
  });
  assert.equal(result.ok, true);
  assert.equal(result.decision, 'new');
  assert.equal(result.manifest.datasetVersion, '1');
  assert.deepEqual(result.manifest.categoryCounts, { adult: 508204, gambling: 131782, social: 817 });
  assert.equal(result.manifestDigestHex, '68d795c76120280c6b731be790d4c272c332c3102d72e080f043381b26c85aa0');
  assert.equal(result.manifest.sha256, '42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed');
  assert.equal(result.manifest.compressedBytes, 3165998);
  assert.equal(result.manifest.uncompressedBytes, 31972213);
  assert.equal(etagFor(manifestText), `"${result.manifestDigestHex}"`);
});
