#!/usr/bin/env node
// Step 4 dataset publisher (plan §4.12, §8.8): upload a staged build directory (or a
// rollback manifest pointing at an older approved pack) to the Firestore-backed dataset
// store. Pack chunks/meta are written before the signed current manifest; the current doc
// is only replaced under its updateTime precondition. Emulator via FIRESTORE_EMULATOR_HOST,
// production via --access-token (minted per command, never persisted).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  loadSigningKey, verifySignedManifest, validateManifestContent, buildRollbackManifest,
  signManifest, DatasetError,
} from './lib/manifest.mjs';
import {
  createFirestoreClient, publishDataset, parseCurrentDoc, CURRENT_DOC_PATH, PublishError,
} from './lib/publisher.mjs';
import { parseFlags, writeCliFailure } from './lib/cli.mjs';

const DEFAULT_PROJECT = 'myexodus-53804';
const ROLLBACK_REVIEW_KEYS = ['shrinkReasons', 'shrinkApprovals'];

function readJsonFile(path, code) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new PublishError(code, `${path} unreadable or not JSON`);
  }
}

function logEvent(event, fields) {
  process.stderr.write(JSON.stringify({ event, ...fields }) + '\n');
}

async function main() {
  const flags = parseFlags(process.argv.slice(2), [
    'build-dir', 'rollback-from', 'key-id', 'key-file', 'project', 'access-token',
    'review', 'generated-at', 'chunk-bytes', 'version',
  ]);
  for (const required of ['key-id', 'key-file']) {
    if (!flags[required]) throw new PublishError('USAGE', `--${required} is required`);
  }
  if (Boolean(flags['build-dir']) === Boolean(flags['rollback-from'])) {
    throw new PublishError('USAGE', 'exactly one of --build-dir or --rollback-from is required');
  }
  const keyId = flags['key-id'];
  const chunkBytes = flags['chunk-bytes'] === undefined ? undefined : Number(flags['chunk-bytes']);
  if (chunkBytes !== undefined && (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1)) {
    throw new PublishError('USAGE', '--chunk-bytes must be a positive integer');
  }
  const projectId = flags.project ?? DEFAULT_PROJECT;
  const { privateKey, publicKey } = loadSigningKey({ keyId, keyFile: resolve(flags['key-file']) });
  const client = createFirestoreClient({ projectId, accessToken: flags['access-token'] });
  const base = {
    ok: true,
    project: projectId,
    emulator: Boolean(process.env.FIRESTORE_EMULATOR_HOST),
  };

  if (flags['build-dir']) {
    if (flags.review) throw new PublishError('USAGE', '--review is only valid with --rollback-from');
    if (flags['generated-at'] || flags.version) {
      throw new PublishError('USAGE', '--generated-at/--version are only valid with --rollback-from');
    }
    const buildDir = resolve(flags['build-dir']);
    const manifestText = readFileSync(resolve(buildDir, 'manifest.jcs.txt'), 'utf8');
    const manifest = readJsonFile(resolve(buildDir, 'manifest.json'), 'BUILD_DIR_INVALID');
    const packBytes = readFileSync(resolve(buildDir, 'pack.ndjson.gz'));
    if (manifest.signingKeyId !== keyId) throw new PublishError('SIGNING_KEY_MISMATCH', keyId);
    const result = await publishDataset({
      client, manifest, manifestText, packBytes, publicKey, keyId,
      ...(chunkBytes === undefined ? {} : { chunkBytes }),
      log: logEvent,
    });
    process.stdout.write(JSON.stringify({ ...base, mode: 'publish', ...result }, null, 2) + '\n');
    return;
  }

  const sourceDir = resolve(flags['rollback-from']);
  const sourceManifest = readJsonFile(resolve(sourceDir, 'manifest.json'), 'ROLLBACK_SOURCE_INVALID');
  const packBytes = readFileSync(resolve(sourceDir, 'pack.ndjson.gz'));
  validateManifestContent(sourceManifest);
  if (sourceManifest.signingKeyId === keyId && !verifySignedManifest(sourceManifest, publicKey)) {
    throw new PublishError('ROLLBACK_SOURCE_INVALID', 'signature');
  }
  const currentSnap = await client.getDocument(CURRENT_DOC_PATH);
  if (!currentSnap.exists) throw new PublishError('NO_CURRENT_MANIFEST');
  const current = parseCurrentDoc(currentSnap.data);
  const newDatasetVersion = flags.version ?? String(BigInt(current.datasetVersion) + 1n);
  let review = {};
  if (flags.review) {
    review = readJsonFile(resolve(flags.review), 'REVIEW_INVALID');
    if (review === null || typeof review !== 'object' || Array.isArray(review) ||
        Object.keys(review).some((key) => !ROLLBACK_REVIEW_KEYS.includes(key))) {
      throw new PublishError('REVIEW_INVALID', 'shape');
    }
  }
  const unsigned = buildRollbackManifest({
    sourceManifest,
    currentManifest: current.manifest,
    newDatasetVersion,
    generatedAtUtc: flags['generated-at'] ?? new Date().toISOString(),
    signingKeyId: keyId,
    shrinkReasons: review.shrinkReasons ?? {},
    shrinkApprovals: review.shrinkApprovals ?? {},
  });
  const { manifest, manifestText } = signManifest(unsigned, { keyId, privateKey });
  if (!verifySignedManifest(manifest, publicKey)) throw new PublishError('SIGNATURE_SELF_CHECK');
  const result = await publishDataset({
    client, manifest, manifestText, packBytes, publicKey, keyId,
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
    log: logEvent,
  });
  process.stdout.write(JSON.stringify({
    ...base,
    mode: 'rollback',
    rollbackFrom: sourceManifest.datasetVersion,
    replacedDatasetVersion: current.datasetVersion,
    ...result,
  }, null, 2) + '\n');
}

main().catch(writeCliFailure);
