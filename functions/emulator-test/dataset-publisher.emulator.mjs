// Step 4 end-to-end proof (plan §4.12, §8.8, §13.4): the real dataset CLIs against the
// Firestore emulator. Build -> sign -> publish through the REST publisher -> manifest and
// pack served by the Step 3 API routes -> idempotent republish -> v2 + rollback with the
// shrink-approval gate -> the real authoritative catalogue served byte-identical.
// Named without `.test.mjs` on purpose: plain `npm test` stays emulator-free.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import nodeCrypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import {
  verifySignedManifest, publicKeySpkiBase64,
} from '../../browser-extension/scripts/lib/manifest.mjs';
import {
  makeFixtureDb, makeTempDir, makeTestKey, FIXTURE_ATTRIBUTION,
} from '../../browser-extension/tests/dataset/helpers.mjs';

const require = createRequire(import.meta.url);
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createBrowserApiHandler } = require('../browser-extension/http.js');
const { canonicalize } = require('../browser-extension/json.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const BUILD_SCRIPT = resolve(REPO, 'browser-extension/scripts/build-dataset.mjs');
const PUBLISH_SCRIPT = resolve(REPO, 'browser-extension/scripts/publish-dataset.mjs');
const REAL_DB = resolve(REPO, 'tools/domain-dataset/out/domain_dataset_5.db');
const REAL_ATTRIBUTION = resolve(REPO, 'tools/domain-dataset/.cache/out/ATTRIBUTION.txt');

const PROJECT_ID = 'demo-myexodus-dataset-publisher';
const KEY_ID = 'test-dataset-key-1';
const GENERATED_AT = '2026-12-27T10:00:00Z';
const GENERATED_AT_LATER = '2026-12-27T10:30:00Z';

let app;
let db;
let handle;
let work;

function newControlKey() {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));
  return { keyId: 'control-key-1', privateKey, point: spki.subarray(-65) };
}

before(() => {
  app = initializeApp({ projectId: PROJECT_ID }, 'dataset-publisher-emulator-suite');
  db = getFirestore(app);
  work = createWorkdir();
  handle = createBrowserApiHandler({
    db,
    authAdmin: { async verifyIdToken() { throw new Error('invalid token'); } },
    controlKey: newControlKey(),
    ticketKeys: [{ keyId: 'ticket-key-1', secret: nodeCrypto.randomBytes(32) }],
    chromiumExtensionIds: new Set(['abcdefghijklmnopabcdefghijklmnop']),
    publicBaseUrl: 'https://myexodus-53804.web.app',
    now: () => Date.parse(GENERATED_AT),
    log: { info() {}, warn() {}, error() {} },
  });
});

after(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  for (const collection of ['browserDatasetCurrent', 'browserDatasetPacks', 'browserDatasetPackChunks']) {
    await db.recursiveDelete(db.collection(collection));
  }
});

function createWorkdir() {
  const dir = makeTempDir('mx-dataset-emulator-');
  const key = makeTestKey(dir);
  const attributionPath = join(dir, 'attribution.txt');
  writeFileSync(attributionPath, FIXTURE_ATTRIBUTION);
  return { dir, key, attributionPath };
}

function runCli(script, args, { expectFail = false } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  if (expectFail) {
    assert.notEqual(result.status, 0, `expected CLI failure, got stdout: ${result.stdout}`);
    const lines = result.stderr.trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  }
  assert.equal(result.status, 0, `CLI failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function buildFixture(version, { social, adult, betting, previousManifest, out }) {
  const dir = makeTempDir('mx-dataset-fixture-');
  const dbPath = makeFixtureDb(dir, { social, adult, betting });
  const args = [
    '--version', version, '--key-id', KEY_ID, '--key-file', work.key.keyFile,
    '--db', dbPath, '--attribution', work.attributionPath,
    '--out', out, '--generated-at', GENERATED_AT,
  ];
  if (previousManifest) args.push('--previous-manifest', previousManifest);
  return runCli(BUILD_SCRIPT, args);
}

function publishBuild(buildDir, extra = []) {
  return runCli(PUBLISH_SCRIPT, [
    '--build-dir', buildDir, '--key-id', KEY_ID, '--key-file', work.key.keyFile,
    '--project', PROJECT_ID, ...extra,
  ]);
}

function send(method, path, { headers = {}, query = {} } = {}) {
  return handle({
    method, path, query, headers, rawBody: Buffer.alloc(0), sourceIp: '203.0.113.5',
  });
}

function getManifest(extraHeaders = {}) {
  return send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), ...extraHeaders },
  });
}

function getPack(version, extraHeaders = {}) {
  return send('GET', `/api/v1/browser/datasets/${version}/pack.ndjson.gz`, {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), ...extraHeaders },
  });
}

function jsonOf(res) {
  return JSON.parse(res.body.toString('utf8'));
}

test('fixture v1: build CLI, publish CLI, served manifest and pack, idempotent republish', async () => {
  const buildDir = join(work.dir, 'fixture-v1');
  const built = buildFixture('1', {
    social: ['social-a.example.test', 'social-b.example.test'],
    adult: ['adult-a.example.test', 'adult-b.example.test', 'adult-c.example.test'],
    betting: ['bet-a.example.test', 'bet-b.example.test'],
    out: buildDir,
  });
  assert.equal(built.ok, true);
  assert.deepEqual(built.categoryCounts, { adult: 3, gambling: 2, social: 2 });
  assert.equal(built.records, 7);
  assert.equal(built.previousDatasetVersion, null);
  assert.equal(built.signingKeyId, KEY_ID);
  assert.equal(built.publicKeySpkiBase64, publicKeySpkiBase64(work.key.publicKey));
  assert.equal(built.etag, `"${nodeCrypto.createHash('sha256')
    .update(readFileSync(join(buildDir, 'manifest.jcs.txt')))
    .digest('hex')}"`);

  const manifest = JSON.parse(readFileSync(join(buildDir, 'manifest.json'), 'utf8'));
  const manifestText = readFileSync(join(buildDir, 'manifest.jcs.txt'), 'utf8');
  const packBytes = readFileSync(join(buildDir, 'pack.ndjson.gz'));
  assert.equal(verifySignedManifest(manifest, work.key.publicKey), true);
  assert.equal(canonicalize(manifest), manifestText);
  assert.equal(manifest.protocol, 'myexodus-browser-dataset-v1');
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.packPath, '/api/v1/browser/datasets/1/pack.ndjson.gz');
  assert.equal(manifest.licence.id, 'CC-BY-SA-4.0');
  assert.equal(manifest.licence.attribution, FIXTURE_ATTRIBUTION);
  assert.match(manifest.sourceRevision, /^fixture\.db@sha256:[0-9a-f]{64}$/);
  assert.match(manifest.normalizerVersion, /^ut46-nt-std3-v1@sha256:[0-9a-f]{64}$/);
  assert.equal(manifest.publicSuffixListVersion, '2026-09-18_18-42-54_UTC');
  assert.deepEqual(manifest.quarantineCounts, { adult: 0, gambling: 0, social: 0 });

  const published = publishBuild(buildDir);
  assert.equal(published.ok, true);
  assert.equal(published.mode, 'publish');
  assert.equal(published.emulator, true);
  assert.equal(published.status, 'published');
  assert.equal(published.datasetVersion, '1');
  assert.equal(published.etag, built.etag);
  assert.equal(published.chunks, 1);
  assert.equal(published.compressedBytes, packBytes.length);
  assert.equal(published.sha256, built.sha256);

  const current = await db.doc('browserDatasetCurrent/current').get();
  assert.equal(current.exists, true);
  const currentData = current.data();
  assert.deepEqual(Object.keys(currentData).sort(), ['datasetVersion', 'etag', 'manifest', 'manifestText']);
  assert.equal(currentData.datasetVersion, '1');
  assert.equal(currentData.manifestText, manifestText);
  assert.equal(currentData.etag, built.etag);
  assert.deepEqual(currentData.manifest, manifest);

  const manifestRes = await getManifest();
  assert.equal(manifestRes.status, 200, manifestRes.body.toString());
  assert.equal(manifestRes.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(manifestRes.headers.etag, built.etag);
  assert.equal(manifestRes.headers['cache-control'], 'no-cache');
  assert.equal(manifestRes.body.toString('utf8'), manifestText);
  assert.equal(verifySignedManifest(jsonOf(manifestRes), work.key.publicKey), true);
  const notModified = await getManifest({ 'if-none-match': built.etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);

  const packRes = await getPack('1');
  assert.equal(packRes.status, 200, packRes.body.toString());
  assert.equal(packRes.headers['content-type'], 'application/gzip');
  assert.equal(packRes.headers.etag, `"${built.sha256}"`);
  assert.equal(packRes.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(packRes.body.equals(packBytes));
  const lines = gunzipSync(packRes.body).toString('utf8').trimEnd().split('\n');
  assert.equal(lines.length, 7);
  assert.deepEqual(JSON.parse(lines[0]), { categoryId: 'adult', domain: 'adult-a.example.test' });
  assert.deepEqual(JSON.parse(lines[6]), { categoryId: 'social', domain: 'social-b.example.test' });
  assert.equal((await getPack('1', { 'if-none-match': `"${built.sha256}"` })).status, 304);
  assert.equal((await getPack('2')).status, 404);

  const again = publishBuild(buildDir);
  assert.equal(again.status, 'already_current');
  assert.equal(again.writes, 0);
  assert.equal((await db.doc('browserDatasetCurrent/current').get()).data().etag, built.etag);
});

test('v2 then rollback: shrink gate needs reasons and two approvers, history stays served', async () => {
  const v1Dir = join(work.dir, 'rollback-v1');
  const v1 = buildFixture('1', {
    social: ['s1.example.test', 's2.example.test'],
    adult: ['a1.example.test', 'a2.example.test', 'a3.example.test'],
    betting: ['b1.example.test', 'b2.example.test'],
    out: v1Dir,
  });
  assert.equal(publishBuild(v1Dir).status, 'published');

  const v2Dir = join(work.dir, 'rollback-v2');
  const v2 = buildFixture('2', {
    social: ['s1.example.test', 's2.example.test', 's3.example.test', 's4.example.test'],
    adult: ['a1.example.test', 'a2.example.test', 'a3.example.test', 'a4.example.test', 'a5.example.test'],
    betting: ['b1.example.test', 'b2.example.test', 'b3.example.test', 'b4.example.test'],
    previousManifest: join(v1Dir, 'manifest.json'),
    out: v2Dir,
  });
  assert.deepEqual(v2.categoryCounts, { adult: 5, gambling: 4, social: 4 });
  assert.equal(v2.previousDatasetVersion, '1');
  const publishedV2 = publishBuild(v2Dir);
  assert.equal(publishedV2.status, 'published');
  assert.equal(publishedV2.datasetVersion, '2');
  assert.equal(jsonOf(await getManifest()).datasetVersion, '2');

  const rollbackBase = [
    '--rollback-from', v1Dir, '--key-id', KEY_ID, '--key-file', work.key.keyFile,
    '--project', PROJECT_ID,
  ];
  const noReview = runCli(PUBLISH_SCRIPT, rollbackBase, { expectFail: true });
  assert.equal(noReview.ok, false);
  assert.equal(noReview.code, 'MANIFEST_SHRINK_REASON');

  const reasonsOnly = join(work.dir, 'review-reasons.json');
  writeFileSync(reasonsOnly, JSON.stringify({
    shrinkReasons: { adult: 'rollback to v1', gambling: 'rollback to v1', social: 'rollback to v1' },
  }));
  const noApproval = runCli(PUBLISH_SCRIPT, [...rollbackBase, '--review', reasonsOnly], { expectFail: true });
  assert.equal(noApproval.code, 'MANIFEST_SHRINK_APPROVAL');

  const oneApprover = join(work.dir, 'review-one-approver.json');
  writeFileSync(oneApprover, JSON.stringify({
    shrinkReasons: { adult: 'rollback to v1', gambling: 'rollback to v1', social: 'rollback to v1' },
    shrinkApprovals: {
      adult: { approvers: ['alice'], approvedAtUtc: GENERATED_AT_LATER },
      gambling: { approvers: ['alice'], approvedAtUtc: GENERATED_AT_LATER },
      social: { approvers: ['alice'], approvedAtUtc: GENERATED_AT_LATER },
    },
  }));
  const tooFew = runCli(PUBLISH_SCRIPT, [...rollbackBase, '--review', oneApprover], { expectFail: true });
  assert.equal(tooFew.code, 'MANIFEST_SHRINK_APPROVAL');
  assert.equal(jsonOf(await getManifest()).datasetVersion, '2', 'failed rollbacks leave current untouched');

  const approvedReview = join(work.dir, 'review-approved.json');
  const approval = { approvers: ['alice', 'bob'], approvedAtUtc: GENERATED_AT_LATER };
  writeFileSync(approvedReview, JSON.stringify({
    shrinkReasons: { adult: 'rollback to v1', gambling: 'rollback to v1', social: 'rollback to v1' },
    shrinkApprovals: { adult: approval, gambling: approval, social: approval },
  }));
  const rolledBack = runCli(PUBLISH_SCRIPT, [
    ...rollbackBase, '--review', approvedReview, '--generated-at', GENERATED_AT_LATER,
  ]);
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.mode, 'rollback');
  assert.equal(rolledBack.status, 'published');
  assert.equal(rolledBack.datasetVersion, '3');
  assert.equal(rolledBack.rollbackFrom, '1');
  assert.equal(rolledBack.replacedDatasetVersion, '2');
  assert.equal(rolledBack.sha256, v1.sha256);

  const manifestRes = await getManifest();
  const rollbackManifest = jsonOf(manifestRes);
  assert.equal(verifySignedManifest(rollbackManifest, work.key.publicKey), true);
  assert.equal(rollbackManifest.datasetVersion, '3');
  assert.equal(rollbackManifest.previousDatasetVersion, '2');
  assert.deepEqual(rollbackManifest.previousCategoryCounts, { adult: 5, gambling: 4, social: 4 });
  assert.deepEqual(rollbackManifest.categoryCounts, { adult: 3, gambling: 2, social: 2 });
  assert.equal(rollbackManifest.sha256, v1.sha256);
  assert.equal(rollbackManifest.packPath, '/api/v1/browser/datasets/3/pack.ndjson.gz');
  assert.equal(rollbackManifest.generatedAtUtc, GENERATED_AT_LATER);
  assert.deepEqual(rollbackManifest.shrinkReasons, {
    adult: 'rollback to v1', gambling: 'rollback to v1', social: 'rollback to v1',
  });
  assert.deepEqual(rollbackManifest.shrinkApprovals.adult, approval);

  const v1Pack = readFileSync(join(v1Dir, 'pack.ndjson.gz'));
  const v2Pack = readFileSync(join(v2Dir, 'pack.ndjson.gz'));
  const pack3 = await getPack('3');
  assert.ok(pack3.body.equals(v1Pack), 'rollback version serves the v1 bytes');
  assert.ok((await getPack('1')).body.equals(v1Pack), 'v1 pack remains served');
  assert.ok((await getPack('2')).body.equals(v2Pack), 'v2 pack remains served');
  assert.equal(pack3.headers.etag, `"${v1.sha256}"`);
  const packDoc = (await db.doc('browserDatasetPacks/3').get()).data();
  assert.deepEqual(packDoc, { chunks: 1, compressedBytes: v1Pack.length, sha256: v1.sha256 });

  const staleV1 = runCli(PUBLISH_SCRIPT, [
    '--build-dir', v1Dir, '--key-id', KEY_ID, '--key-file', work.key.keyFile, '--project', PROJECT_ID,
  ], { expectFail: true });
  assert.equal(staleV1.code, 'VERSION_NOT_MONOTONIC');
  const staleV2 = runCli(PUBLISH_SCRIPT, [
    '--build-dir', v2Dir, '--key-id', KEY_ID, '--key-file', work.key.keyFile, '--project', PROJECT_ID,
  ], { expectFail: true });
  assert.equal(staleV2.code, 'VERSION_NOT_MONOTONIC');
  assert.equal(jsonOf(await getManifest()).datasetVersion, '3');
});

test('real catalogue: builds to the recorded pack, publish chunks past 1 MiB docs, served byte-identical', {
  skip: !existsSync(REAL_DB) || !existsSync(REAL_ATTRIBUTION),
}, async () => {
  const buildDir = join(work.dir, 'real-v1');
  const built = runCli(BUILD_SCRIPT, [
    '--version', '1', '--key-id', KEY_ID, '--key-file', work.key.keyFile,
    '--out', buildDir, '--generated-at', GENERATED_AT,
  ]);
  assert.equal(built.records, 640803);
  assert.deepEqual(built.categoryCounts, { adult: 508204, gambling: 131782, social: 817 });
  assert.equal(built.compressedBytes, 3165998);
  assert.equal(built.uncompressedBytes, 31972213);
  assert.equal(built.sha256, '42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed');
  assert.equal(built.reviewedQuarantine, 0);

  const published = publishBuild(buildDir);
  assert.equal(published.status, 'published');
  assert.equal(published.chunks, 7);
  assert.equal(published.etag, built.etag);
  assert.equal(published.packPath, '/api/v1/browser/datasets/1/pack.ndjson.gz');

  const meta = (await db.doc('browserDatasetPacks/1').get()).data();
  assert.deepEqual(meta, {
    chunks: 7,
    compressedBytes: 3165998,
    sha256: '42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed',
  });
  for (let i = 0; i < 7; i += 1) {
    assert.equal((await db.doc(`browserDatasetPackChunks/1__${i}`).get()).exists, true, `chunk ${i}`);
  }
  assert.equal((await db.doc('browserDatasetPackChunks/1__7').get()).exists, false);

  const manifestRes = await getManifest();
  assert.equal(manifestRes.status, 200);
  const manifest = jsonOf(manifestRes);
  assert.equal(verifySignedManifest(manifest, work.key.publicKey), true);
  assert.equal(manifest.datasetVersion, '1');
  assert.deepEqual(manifest.categoryCounts, { adult: 508204, gambling: 131782, social: 817 });
  assert.deepEqual(manifest.quarantineCounts, { adult: 0, gambling: 0, social: 0 });
  assert.equal(manifest.sha256, built.sha256);
  assert.equal(manifest.compressedBytes, 3165998);
  assert.equal(manifest.uncompressedBytes, 31972213);
  assert.equal(manifest.sourceRevision,
    'domain_dataset_5.db@sha256:df62be5c9bb7700068bf0b1d01efd807e99d5fd22cbb58da07978c866a579abf');
  assert.match(manifest.normalizerVersion, /^ut46-nt-std3-v1@sha256:29a5b163/);
  assert.equal(manifest.publicSuffixListVersion, '2026-09-18_18-42-54_UTC');
  assert.equal(manifest.licence.id, 'CC-BY-SA-4.0');
  assert.equal(manifest.licence.url, 'https://creativecommons.org/licenses/by-sa/4.0/');
  assert.ok(manifest.licence.attribution.includes('IPFire'));
  assert.ok(manifest.licence.attribution.includes('Bon-Appetit'));
  assert.ok(manifest.licence.attribution.includes('CC BY-SA 4.0'));
  assert.equal(canonicalize(manifest), manifestRes.body.toString('utf8'));

  const packRes = await getPack('1');
  assert.equal(packRes.status, 200, packRes.body.toString());
  assert.equal(packRes.body.length, 3165998);
  assert.equal(packRes.headers.etag,
    '"42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed"');
  assert.equal(packRes.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(packRes.body.equals(readFileSync(join(buildDir, 'pack.ndjson.gz'))));
  const text = gunzipSync(packRes.body).toString('utf8');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 640803);
  assert.equal(JSON.parse(lines[0]).categoryId, 'adult');
  assert.equal(JSON.parse(lines[lines.length - 1]).categoryId, 'social');
});
