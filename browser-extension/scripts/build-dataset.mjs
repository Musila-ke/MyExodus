#!/usr/bin/env node
// Step 4 dataset builder (plan §4.12, §8.2, §8.8): export the authoritative Android
// catalogue with the shared normalizer + pinned PSL, enforce the quarantine review gate,
// build + sign the JCS manifest and stage an immutable build directory:
//   pack.ndjson.gz, manifest.json, manifest.jcs.txt, attribution.txt,
//   quarantine.ndjson, build-report.json
// Signing is local only (D10): the private key never leaves the operator machine.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  exportCatalogue, DEFAULT_DB_PATH, DEFAULT_PSL_PATH, DEFAULT_ATTRIBUTION_PATH,
  CATEGORY_ORDER, sha256Hex,
} from './lib/catalogue.mjs';
import {
  loadSigningKey, publicKeySpkiBase64, buildManifest, signManifest, verifySignedManifest,
  validateManifestContent, quarantineReviewGate, DatasetError,
} from './lib/manifest.mjs';
import { countsFromReport } from './lib/publisher.mjs';
import { parseFlags, writeCliFailure } from './lib/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REVIEW_KEYS = ['quarantineDispositions', 'shrinkReasons', 'shrinkApprovals'];

function readJsonFile(path, code) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new DatasetError(code, `${path} unreadable`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new DatasetError(code, `${path} is not JSON`);
  }
}

function loadReview(path) {
  if (!path) return {};
  const review = readJsonFile(path, 'REVIEW_INVALID');
  if (review === null || typeof review !== 'object' || Array.isArray(review) ||
      Object.keys(review).some((key) => !REVIEW_KEYS.includes(key))) {
    throw new DatasetError('REVIEW_INVALID', 'shape');
  }
  return review;
}

function main() {
  const flags = parseFlags(process.argv.slice(2), [
    'version', 'key-id', 'key-file', 'out', 'db', 'psl', 'attribution',
    'previous-manifest', 'review', 'generated-at',
  ]);
  for (const required of ['version', 'key-id', 'key-file']) {
    if (!flags[required]) throw new DatasetError('USAGE', `--${required} is required`);
  }
  const datasetVersion = flags.version;
  const dbPath = flags.db ? resolve(flags.db) : DEFAULT_DB_PATH;
  const pslPath = flags.psl ? resolve(flags.psl) : DEFAULT_PSL_PATH;
  const attributionPath = flags.attribution ? resolve(flags.attribution) : DEFAULT_ATTRIBUTION_PATH;
  const generatedAtUtc = flags['generated-at'] ?? new Date().toISOString();
  const outDir = flags.out ? resolve(flags.out) : resolve(HERE, '..', 'build', 'dataset', `v${datasetVersion}`);

  let attribution;
  try {
    attribution = readFileSync(attributionPath, 'utf8');
  } catch (e) {
    throw new DatasetError('ATTRIBUTION_MISSING', attributionPath);
  }
  const review = loadReview(flags.review);
  const previousManifest = flags['previous-manifest']
    ? readJsonFile(resolve(flags['previous-manifest']), 'PREVIOUS_MANIFEST_INVALID')
    : null;

  const { report, gzBytes, quarantine } = exportCatalogue({
    dbPath, pslPath, step: 'dataset-build', generatedAtUtc,
  });
  if (!report.hardLimits.withinLimits) throw new DatasetError('HARD_LIMITS', 'export exceeds hard limits');
  const gate = quarantineReviewGate({
    quarantine,
    sourceCounts: report.source.sourceCounts,
    dispositions: review.quarantineDispositions ?? [],
  });

  const { keyId, privateKey, publicKey } = loadSigningKey({
    keyId: flags['key-id'], keyFile: resolve(flags['key-file']),
  });
  const unsigned = buildManifest({
    datasetVersion,
    generatedAtUtc,
    sourceRevision: `${basename(dbPath)}@sha256:${report.source.sha256}`,
    normalizerVersion: `ut46-nt-std3-v1@sha256:${report.normalizer.sha256}`,
    publicSuffixListVersion: report.publicSuffixList.version,
    categoryCounts: countsFromReport(report),
    quarantineCounts: gate.quarantineCounts,
    previousManifest,
    shrinkReasons: review.shrinkReasons ?? {},
    shrinkApprovals: review.shrinkApprovals ?? {},
    compressedBytes: report.pack.compressedBytes,
    uncompressedBytes: report.pack.uncompressedBytes,
    sha256: report.pack.gzipSha256,
    attribution,
    signingKeyId: keyId,
  });
  const { manifest, manifestText, etag } = signManifest(unsigned, { keyId, privateKey });
  if (!verifySignedManifest(manifest, publicKey)) throw new DatasetError('SIGNATURE_SELF_CHECK');
  validateManifestContent(manifest, { previousManifest: previousManifest ?? undefined });

  // Rebuilding the same version must be byte-identical; never clobber a different build.
  const manifestJcsPath = resolve(outDir, 'manifest.jcs.txt');
  const packPath = resolve(outDir, 'pack.ndjson.gz');
  if (existsSync(manifestJcsPath) && readFileSync(manifestJcsPath, 'utf8') !== manifestText) {
    throw new DatasetError('OUTPUT_CONFLICT', manifestJcsPath);
  }
  if (existsSync(packPath) && !readFileSync(packPath).equals(gzBytes)) {
    throw new DatasetError('OUTPUT_CONFLICT', packPath);
  }

  const dispositionByKey = new Map(
    (review.quarantineDispositions ?? []).map((entry) => [entry.key, entry]),
  );
  const quarantineLines = quarantine.map((row) => {
    const entry = dispositionByKey.get(`${row.sourceCategory}|${row.reversedDomain}`);
    return JSON.stringify({
      ...row,
      disposition: entry.disposition,
      reviewedBy: entry.reviewedBy,
      reviewedAtUtc: entry.reviewedAtUtc,
    });
  });

  mkdirSync(outDir, { recursive: true });
  writeFileSync(packPath, gzBytes);
  writeFileSync(manifestJcsPath, manifestText);
  writeFileSync(resolve(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(resolve(outDir, 'attribution.txt'), attribution);
  writeFileSync(resolve(outDir, 'quarantine.ndjson'), quarantineLines.length ? quarantineLines.join('\n') + '\n' : '');
  const publicKeySpki = publicKeySpkiBase64(publicKey);
  writeFileSync(resolve(outDir, 'build-report.json'), JSON.stringify({
    ...report,
    manifest: {
      datasetVersion,
      etag,
      signingKeyId: keyId,
      previousDatasetVersion: manifest.previousDatasetVersion,
      packPath: manifest.packPath,
      compressedBytes: manifest.compressedBytes,
      uncompressedBytes: manifest.uncompressedBytes,
      sha256: manifest.sha256,
      generatedAtUtc,
    },
    quarantineReview: gate,
    publicKeySpkiBase64: publicKeySpki,
  }, null, 2) + '\n');

  const total = CATEGORY_ORDER.reduce((sum, c) => sum + manifest.categoryCounts[c], 0);
  process.stdout.write(JSON.stringify({
    ok: true,
    datasetVersion,
    etag,
    signingKeyId: keyId,
    publicKeySpkiBase64: publicKeySpki,
    categoryCounts: manifest.categoryCounts,
    previousDatasetVersion: manifest.previousDatasetVersion,
    quarantineCounts: manifest.quarantineCounts,
    reviewedQuarantine: gate.reviewedCount,
    records: total,
    compressedBytes: manifest.compressedBytes,
    uncompressedBytes: manifest.uncompressedBytes,
    sha256: manifest.sha256,
    packPath: manifest.packPath,
    packSha256OfFile: sha256Hex(gzBytes),
    outDir,
    manifestPath: resolve(outDir, 'manifest.json'),
    manifestJcsPath,
    packFilePath: packPath,
  }, null, 2) + '\n');
}

try {
  main();
} catch (e) {
  writeCliFailure(e);
}
