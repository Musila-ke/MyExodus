// Step 4 publisher unit coverage (plan §4.12, §8.8): Firestore value encoding, write
// ordering (pack chunks/meta before the signed current manifest), idempotent resume,
// monotonic versioning, conflict propagation and pack conflicts against a fake client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  publishDataset, parseCurrentDoc, PublishError, CURRENT_DOC_PATH,
  encodeFirestoreFields, decodeFirestoreFields, encodeValue,
} from '../../scripts/lib/publisher.mjs';
import {
  buildManifest, signManifest, buildRollbackManifest, zeroCounts,
} from '../../scripts/lib/manifest.mjs';
import { sha256Hex } from '../../scripts/lib/catalogue.mjs';
import {
  FIXTURE_ATTRIBUTION, TEST_GENERATED_AT, TEST_KEY_ID, makeTempDir, makeTestKey,
} from './helpers.mjs';

const require = createRequire(import.meta.url);
const { canonicalize } = require('../../../functions/browser-extension/json.js');
const key = makeTestKey(makeTempDir());
const packBytes = Buffer.from('0123456789abcdef');
const packSha = sha256Hex(packBytes);
const CHUNK_BYTES = 5; // 16 bytes -> 4 chunks (5,5,5,1)
const CHUNKS = 4;

class FakeClient {
  constructor() {
    this.docs = new Map();
    this.log = [];
    this.clock = 0;
  }

  async getDocument(path) {
    const doc = this.docs.get(path);
    return doc
      ? { exists: true, data: structuredClone(doc.data), updateTime: doc.updateTime }
      : { exists: false };
  }

  async createDocument(path, data) {
    if (this.docs.has(path)) return { created: false };
    this.clock += 1;
    const updateTime = `t${String(this.clock).padStart(4, '0')}`;
    this.docs.set(path, { data: structuredClone(data), updateTime });
    this.log.push({ op: 'create', path });
    return { created: true, updateTime };
  }

  async replaceDocument(path, data, { updateTime }) {
    const doc = this.docs.get(path);
    if (!doc || doc.updateTime !== updateTime) throw new PublishError('CURRENT_CONFLICT');
    this.clock += 1;
    const next = `t${String(this.clock).padStart(4, '0')}`;
    this.docs.set(path, { data: structuredClone(data), updateTime: next });
    this.log.push({ op: 'replace', path });
    return { updateTime: next };
  }
}

function assertCode(fn, code) {
  return assert.throws(fn, (e) => {
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return true;
  });
}

async function assertRejectsCode(promise, code) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return true;
  });
}

function makeSigned(overrides = {}) {
  const unsigned = buildManifest({
    datasetVersion: '1',
    generatedAtUtc: TEST_GENERATED_AT,
    sourceRevision: 'fixture.db@sha256:abc',
    normalizerVersion: 'norm-v1',
    publicSuffixListVersion: 'psl-v1',
    categoryCounts: { adult: 10, gambling: 20, social: 30 },
    quarantineCounts: zeroCounts(),
    previousManifest: null,
    shrinkReasons: {},
    shrinkApprovals: {},
    compressedBytes: packBytes.length,
    uncompressedBytes: 100,
    sha256: packSha,
    attribution: FIXTURE_ATTRIBUTION,
    signingKeyId: TEST_KEY_ID,
    ...overrides,
  });
  return signManifest(unsigned, { keyId: TEST_KEY_ID, privateKey: key.privateKey });
}

function publishArgs(signed, extra = {}) {
  return {
    manifest: signed.manifest,
    manifestText: signed.manifestText,
    packBytes,
    publicKey: key.publicKey,
    keyId: TEST_KEY_ID,
    chunkBytes: CHUNK_BYTES,
    ...extra,
  };
}

function reassemble(client, version) {
  const parts = [];
  for (let i = 0; i < CHUNKS; i += 1) {
    parts.push(Buffer.from(client.docs.get(`browserDatasetPackChunks/${version}__${i}`).data.dataBase64, 'base64'));
  }
  return Buffer.concat(parts);
}

test('Firestore value encoding round-trips the document shapes and rejects floats', () => {
  const sample = {
    datasetVersion: '12',
    chunks: 3,
    flag: true,
    nested: { a: null, b: 'text', c: { d: [], e: [1, 'two', null, { f: false }] } },
    etag: '"abc"',
  };
  assert.deepEqual(decodeFirestoreFields(encodeFirestoreFields(sample)), sample);
  assert.deepEqual(encodeFirestoreFields({ n: 5 }).n, { integerValue: '5' });
  assert.deepEqual(encodeFirestoreFields({ z: null }).z, { nullValue: null });
  assert.deepEqual(encodeFirestoreFields({ list: [] }).list, { arrayValue: {} });
  assertCode(() => encodeValue(1.5), 'FIRESTORE_ENCODE');
  assertCode(() => encodeFirestoreFields({ skipped: undefined }), 'FIRESTORE_ENCODE');
  assertCode(() => decodeFirestoreFields({ bad: { timestampValue: '2026-12-27T00:00:00Z' } }), 'FIRESTORE_DECODE');
});

test('publish writes pack chunks then meta then the current manifest and is idempotent', async () => {
  const client = new FakeClient();
  const events = [];
  const v1 = makeSigned();
  const result = await publishDataset({
    client, ...publishArgs(v1), log: (event) => events.push(event),
  });
  assert.equal(result.status, 'published');
  assert.equal(result.datasetVersion, '1');
  assert.equal(result.etag, v1.etag);
  assert.equal(result.chunks, CHUNKS);
  assert.equal(result.compressedBytes, packBytes.length);
  assert.equal(result.sha256, packSha);
  assert.equal(result.packPath, '/api/v1/browser/datasets/1/pack.ndjson.gz');
  assert.equal(result.writes, CHUNKS + 1 + 1);
  assert.deepEqual(client.log.map((e) => e.path), [
    'browserDatasetPackChunks/1__0', 'browserDatasetPackChunks/1__1',
    'browserDatasetPackChunks/1__2', 'browserDatasetPackChunks/1__3',
    'browserDatasetPacks/1', CURRENT_DOC_PATH,
  ]);
  assert.deepEqual(events, ['dataset_published']);
  assert.ok(reassemble(client, '1').equals(packBytes));
  assert.deepEqual(client.docs.get('browserDatasetPacks/1').data, {
    chunks: CHUNKS, compressedBytes: packBytes.length, sha256: packSha,
  });
  const current = client.docs.get(CURRENT_DOC_PATH).data;
  assert.equal(current.datasetVersion, '1');
  assert.equal(current.manifestText, v1.manifestText);
  assert.equal(current.etag, v1.etag);
  assert.deepEqual(current.manifest, v1.manifest);
  assert.deepEqual(parseCurrentDoc(current), current);

  const writesBefore = client.log.length;
  const eventsAgain = [];
  const again = await publishDataset({
    client, ...publishArgs(v1), log: (event) => eventsAgain.push(event),
  });
  assert.equal(again.status, 'already_current');
  assert.equal(again.writes, 0);
  assert.equal(client.log.length, writesBefore);
  assert.deepEqual(eventsAgain, ['dataset_publish_noop']);
  assert.deepEqual(client.docs.get(CURRENT_DOC_PATH).data, current);
});

test('publish rejects a same-version manifest with different signed text', async () => {
  const client = new FakeClient();
  const v1 = makeSigned();
  await publishDataset({ client, ...publishArgs(v1) });
  const v1Other = makeSigned({ generatedAtUtc: '2026-12-27T11:00:00Z' });
  await assertRejectsCode(publishDataset({ client, ...publishArgs(v1Other) }), 'VERSION_CONFLICT');
  assert.equal(client.docs.get(CURRENT_DOC_PATH).data.manifestText, v1.manifestText);
});

test('publish accepts v2 linked to v1, then rejects lower and unlinked versions', async () => {
  const client = new FakeClient();
  const v1 = makeSigned();
  await publishDataset({ client, ...publishArgs(v1) });
  const v2 = makeSigned({ datasetVersion: '2', previousManifest: v1.manifest });
  const second = await publishDataset({ client, ...publishArgs(v2) });
  assert.equal(second.status, 'published');
  assert.equal(client.docs.get(CURRENT_DOC_PATH).data.datasetVersion, '2');
  assert.equal(client.docs.get(CURRENT_DOC_PATH).data.manifestText, v2.manifestText);
  assert.ok(client.docs.has('browserDatasetPacks/1'));
  assert.ok(reassemble(client, '1').equals(packBytes));
  assert.ok(reassemble(client, '2').equals(packBytes));

  await assertRejectsCode(publishDataset({ client, ...publishArgs(v1) }), 'VERSION_NOT_MONOTONIC');
  const unlinked = makeSigned({ datasetVersion: '3' });
  await assertRejectsCode(publishDataset({ client, ...publishArgs(unlinked) }), 'MANIFEST_PREVIOUS');
});

test('publish prechecks: canonical text, signature, key id and pack digest', async () => {
  const client = new FakeClient();
  const v1 = makeSigned();
  await assertRejectsCode(
    publishDataset({ client, ...publishArgs(v1), manifestText: `${v1.manifestText}\n` }),
    'MANIFEST_TEXT_MISMATCH',
  );

  const otherKey = makeTestKey(makeTempDir());
  const unsigned = Object.fromEntries(Object.entries(v1.manifest).filter(([k]) => k !== 'signature'));
  const foreign = signManifest(unsigned, { keyId: TEST_KEY_ID, privateKey: otherKey.privateKey });
  await assertRejectsCode(publishDataset({ client, ...publishArgs(foreign) }), 'MANIFEST_SIGNATURE_INVALID');

  const tampered = structuredClone(v1.manifest);
  tampered.categoryCounts.adult += 1;
  await assertRejectsCode(publishDataset({
    client, ...publishArgs(v1), manifest: tampered, manifestText: canonicalize(tampered),
  }), 'MANIFEST_SIGNATURE_INVALID');

  await assertRejectsCode(
    publishDataset({ client, ...publishArgs(v1), keyId: 'other-key-id' }),
    'SIGNING_KEY_MISMATCH',
  );

  const badPack = Buffer.from(packBytes);
  badPack[0] ^= 0xff;
  await assertRejectsCode(publishDataset({ client, ...publishArgs(v1), packBytes: badPack }), 'PACK_MISMATCH');
  await assertRejectsCode(
    publishDataset({ client, ...publishArgs(v1), packBytes: packBytes.subarray(1) }),
    'PACK_MISMATCH',
  );
  assert.equal(client.docs.size, 0);
});

test('publish resumes identical partial assets and rejects conflicting ones', async () => {
  const client = new FakeClient();
  const v1 = makeSigned();
  const firstChunk = packBytes.subarray(0, CHUNK_BYTES).toString('base64');
  await client.createDocument('browserDatasetPackChunks/1__0', { dataBase64: firstChunk });
  const resumed = await publishDataset({ client, ...publishArgs(v1) });
  assert.equal(resumed.status, 'published');
  assert.equal(resumed.writes, CHUNKS + 1); // pre-existing identical chunk not rewritten
  assert.ok(reassemble(client, '1').equals(packBytes));

  const conflictClient = new FakeClient();
  await conflictClient.createDocument('browserDatasetPackChunks/1__1', { dataBase64: 'AAAA' });
  await assertRejectsCode(publishDataset({ client: conflictClient, ...publishArgs(v1) }), 'PACK_CONFLICT');
  assert.equal(conflictClient.docs.has(CURRENT_DOC_PATH), false);

  const metaConflict = new FakeClient();
  await metaConflict.createDocument('browserDatasetPacks/1', {
    chunks: CHUNKS, compressedBytes: packBytes.length, sha256: '0'.repeat(64),
  });
  await assertRejectsCode(publishDataset({ client: metaConflict, ...publishArgs(v1) }), 'PACK_CONFLICT');
  assert.equal(metaConflict.docs.has(CURRENT_DOC_PATH), false);
});

test('publish rejects malformed current docs and propagates current conflicts', async () => {
  const v1 = makeSigned();
  const badDocs = [
    { datasetVersion: '1', manifest: v1.manifest, etag: v1.etag },
    { datasetVersion: '1', manifest: v1.manifest, manifestText: v1.manifestText, etag: '"wrong"' },
    { datasetVersion: '2', manifest: v1.manifest, manifestText: v1.manifestText, etag: v1.etag },
    { datasetVersion: '1', manifest: { ...v1.manifest, categoryCounts: { adult: 1, gambling: 1, social: 1 } },
      manifestText: v1.manifestText, etag: v1.etag },
  ];
  for (const bad of badDocs) {
    const client = new FakeClient();
    await client.createDocument(CURRENT_DOC_PATH, bad);
    await assertRejectsCode(publishDataset({ client, ...publishArgs(v1) }), 'CURRENT_DOC_MALFORMED');
  }
  assertCode(() => parseCurrentDoc(null), 'CURRENT_DOC_MALFORMED');

  class RacingClient extends FakeClient {
    async replaceDocument(path, data, { updateTime }) {
      this.docs.get(path).updateTime = 'moved';
      return super.replaceDocument(path, data, { updateTime });
    }
  }
  const racing = new RacingClient();
  const seeded = makeSigned();
  await publishDataset({ client: racing, ...publishArgs(seeded) });
  const v2 = makeSigned({ datasetVersion: '2', previousManifest: seeded.manifest });
  await assertRejectsCode(publishDataset({ client: racing, ...publishArgs(v2) }), 'CURRENT_CONFLICT');
  assert.equal(racing.docs.get(CURRENT_DOC_PATH).data.datasetVersion, '1');

  class CreateRaceClient extends FakeClient {
    async createDocument(path, data) {
      if (path === CURRENT_DOC_PATH) {
        await super.createDocument(path, data);
        return { created: false };
      }
      return super.createDocument(path, data);
    }
  }
  const createRace = new CreateRaceClient();
  await assertRejectsCode(
    publishDataset({ client: createRace, ...publishArgs(makeSigned()) }),
    'CURRENT_CONFLICT',
  );
});

test('rollback publishes old pack bytes under a new linked version with shrink approvals', async () => {
  const client = new FakeClient();
  const v1 = makeSigned({ categoryCounts: { adult: 5, gambling: 5, social: 5 } });
  await publishDataset({ client, ...publishArgs(v1) });
  const v2 = makeSigned({
    datasetVersion: '2',
    categoryCounts: { adult: 10, gambling: 10, social: 10 },
    previousManifest: v1.manifest,
  });
  await publishDataset({ client, ...publishArgs(v2) });
  const approval = { approvers: ['alice', 'bob'], approvedAtUtc: TEST_GENERATED_AT };
  const rollbackUnsigned = buildRollbackManifest({
    sourceManifest: v1.manifest,
    currentManifest: v2.manifest,
    newDatasetVersion: '3',
    generatedAtUtc: TEST_GENERATED_AT,
    signingKeyId: TEST_KEY_ID,
    shrinkReasons: { adult: 'rollback', gambling: 'rollback', social: 'rollback' },
    shrinkApprovals: { adult: approval, gambling: approval, social: approval },
  });
  const v3 = signManifest(rollbackUnsigned, { keyId: TEST_KEY_ID, privateKey: key.privateKey });
  const published = await publishDataset({ client, ...publishArgs(v3) });
  assert.equal(published.status, 'published');
  assert.equal(published.datasetVersion, '3');
  assert.equal(published.sha256, packSha);
  const current = client.docs.get(CURRENT_DOC_PATH).data;
  assert.equal(current.datasetVersion, '3');
  assert.deepEqual(current.manifest.categoryCounts, { adult: 5, gambling: 5, social: 5 });
  assert.equal(current.manifest.previousDatasetVersion, '2');
  assert.ok(reassemble(client, '3').equals(packBytes));
  assert.ok(client.docs.has('browserDatasetPacks/1'));
  assert.ok(client.docs.has('browserDatasetPacks/2'));
});
