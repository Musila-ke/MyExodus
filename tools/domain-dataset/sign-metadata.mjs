#!/usr/bin/env node
// Plan §8.9/DR-07: produce the signed TUF-style dataset metadata the app verifies.
//
//   node tools/domain-dataset/sign-metadata.mjs root
//   node tools/domain-dataset/sign-metadata.mjs publish <db> --sequence N [--rows R]
//        [--taxonomy V] [--min-app CODE] [--expires-days D] [--disabled]
//        [--revoke 1,2] [--reason TEXT]
//   node tools/domain-dataset/sign-metadata.mjs check <dir>
//
// Keys live offline at $DATASET_KEY_DIR (default ~/.myexodus-dataset-key):
// root1.pem + root2.pem (root role, 2-of-2) and release.pem (delegated role keys).
// The private halves never enter the repo. Output defaults to tools/domain-dataset/out;
// publish also emits the dataset-v<sequence> assets to upload. `check` re-verifies a
// directory of downloaded envelopes (used as post-publication live proof).

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const FORMAT = 'myexodus-dataset-metadata-v1';
const KEY_DIR = process.env.DATASET_KEY_DIR ?? path.join(process.env.HOME, '.myexodus-dataset-key');
const OUT = process.env.OUT ?? path.join('tools', 'domain-dataset', 'out');
const REPO = process.env.RELEASE_REPOSITORY ?? 'Musila-ke/MyExodus-Releases';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function loadKey(name) {
  const priv = createPrivateKey(readFileSync(path.join(KEY_DIR, `${name}.pem`)));
  const spki = createPublicKey(priv).export({ type: 'spki', format: 'der' });
  return { name, priv, spki, id: sha256(spki) };
}

function makeEnvelope(payload, signers) {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const envelopeJson = JSON.stringify({
    format: FORMAT,
    payloadBase64: bytes.toString('base64'),
    signatures: signers.map((k) => ({
      keyId: k.id,
      signatureBase64: sign('sha256', bytes, k.priv).toString('base64'),
    })),
  }, null, 2);
  return { envelopeJson, payloadBytes: bytes };
}

function rootPayload(keys, rootVersion) {
  const [root1, root2, release] = keys;
  const role = (ids) => ({ keyIds: ids, threshold: 1 });
  return {
    schemaVersion: 1,
    role: 'root',
    version: rootVersion,
    expiresAtUtc: Date.now() + 3650 * 24 * 3600 * 1000,
    keys: [root1, root2, release].map((k) => ({
      keyId: k.id,
      publicKeyBase64: k.spki.toString('base64'),
    })),
    roles: {
      root: { keyIds: [root1.id, root2.id], threshold: 2 },
      timestamp: role([release.id]),
      snapshot: role([release.id]),
      targets: role([release.id]),
    },
  };
}

function writeOut(name, contents) {
  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, name);
  writeFileSync(file, contents);
  return file;
}

function cmdRoot(args) {
  const version = Number(args['root-version'] ?? 1);
  const keys = [loadKey('root1'), loadKey('root2'), loadKey('release')];
  const env = makeEnvelope(rootPayload(keys, version), keys.slice(0, 2));
  const file = writeOut('dataset-root.json', env.envelopeJson);
  console.log(JSON.stringify({
    file,
    rootVersion: version,
    rootKeyIds: keys.slice(0, 2).map((k) => k.id),
    releaseKeyId: keys[2].id,
    payloadSha256: sha256(env.payloadBytes),
  }, null, 2));
}

function parseFlags(argv, start) {
  const flags = {};
  const positional = [];
  for (let i = start; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (['disabled'].includes(key)) {
        flags[key] = true;
      } else {
        flags[key] = argv[++i];
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function cmdPublish(argv) {
  const { flags, positional } = parseFlags(argv, 0);
  const dbPath = positional[0];
  if (!dbPath) throw new Error('usage: publish <db> --sequence N');
  const sequence = Number(flags.sequence);
  if (!Number.isInteger(sequence) || sequence < 1) throw new Error('--sequence must be a positive integer');
  const fileName = `domain_dataset_${sequence}.db`;
  const fixtureManifest = path.join('app', 'src', 'main', 'assets', 'domain_intelligence', 'fixture_manifest.json');
  let rows = flags.rows !== undefined ? Number(flags.rows) : NaN;
  if (!Number.isInteger(rows)) {
    const manifest = JSON.parse(readFileSync(fixtureManifest, 'utf8'));
    if (manifest.sequence !== sequence || !Number.isInteger(manifest.rows)) {
      throw new Error('--rows is required when the bundled manifest does not describe this sequence');
    }
    rows = manifest.rows;
  }
  const taxonomyVersion = Number(flags.taxonomy ?? 1);
  const minimumAppVersionCode = Number(flags['min-app'] ?? 0);
  const expiresDays = Number(flags['expires-days'] ?? 30);
  const revoked = (flags.revoke ?? '').split(',').filter(Boolean).map(Number);
  const reason = flags.reason ?? null;

  const db = readFileSync(dbPath);
  const gz = gzipSync(db, { level: 9 });
  const version = sequence;
  const expiresAtUtc = Date.now() + expiresDays * 24 * 3600 * 1000;
  const keys = [loadKey('root1'), loadKey('root2'), loadKey('release')];
  const release = keys[2];

  const targetsPayload = {
    schemaVersion: 1,
    role: 'targets',
    version,
    expiresAtUtc,
    dataset: {
      sequence,
      fileName,
      url: `https://github.com/${REPO}/releases/download/dataset-v${sequence}/${fileName}.gz`,
      compressedSha256: sha256(gz),
      compressedSizeBytes: gz.length,
      sha256: sha256(db),
      sizeBytes: db.length,
      rows,
      schemaVersion: 1,
      taxonomyVersion,
      minimumAppVersionCode,
    },
    killSwitch: { disabled: flags.disabled === true, revokedSequences: revoked, reason },
  };
  const targets = makeEnvelope(targetsPayload, [release]);

  const snapshotPayload = {
    schemaVersion: 1,
    role: 'snapshot',
    version,
    expiresAtUtc,
    targetsSha256: sha256(targets.payloadBytes),
    targetsVersion: version,
  };
  const snapshot = makeEnvelope(snapshotPayload, [release]);

  const timestampPayload = {
    schemaVersion: 1,
    role: 'timestamp',
    version,
    expiresAtUtc,
    snapshotSha256: sha256(snapshot.payloadBytes),
    snapshotVersion: version,
  };
  const timestamp = makeEnvelope(timestampPayload, [release]);

  writeOut(fileName + '.gz', gz);
  const files = {
    targets: writeOut('dataset-targets.json', targets.envelopeJson),
    snapshot: writeOut('dataset-snapshot.json', snapshot.envelopeJson),
    timestamp: writeOut('dataset-timestamp.json', timestamp.envelopeJson),
  };
  console.log(JSON.stringify({
    sequence,
    version,
    rows,
    expiresAtUtc,
    ...files,
    gzFile: path.join(OUT, fileName + '.gz'),
    compressedSha256: sha256(gz),
    compressedSizeBytes: gz.length,
    sha256: sha256(db),
    sizeBytes: db.length,
    killSwitch: targetsPayload.killSwitch,
  }, null, 2));
}

function cmdCheck(dir) {
  const read = (name) => JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
  const keys = [loadKey('root1'), loadKey('root2'), loadKey('release')];
  const byId = new Map(keys.map((k) => [k.id, k]));
  const verifyEnvelope = (name, expectRole, authorized) => {
    const env = read(name);
    if (env.format !== FORMAT) throw new Error(`${name}: format mismatch`);
    const bytes = Buffer.from(env.payloadBase64, 'base64');
    for (const entry of env.signatures) {
      const key = byId.get(entry.keyId);
      if (!key || !authorized.includes(entry.keyId)) throw new Error(`${name}: unauthorized key ${entry.keyId}`);
      if (!verify('sha256', bytes, createPublicKey(key.priv), Buffer.from(entry.signatureBase64, 'base64'))) {
        throw new Error(`${name}: bad signature by ${entry.keyId}`);
      }
    }
    const payload = JSON.parse(bytes.toString('utf8'));
    if (payload.role !== expectRole) throw new Error(`${name}: role ${payload.role}`);
    return { bytes, payload };
  };
  const root = read('dataset-root.json');
  const rootBytes = Buffer.from(root.payloadBase64, 'base64');
  const rootSigners = new Set(root.signatures.map((s) => s.keyId));
  if (rootSigners.size !== 2) throw new Error('root must carry two distinct signatures');
  for (const id of rootSigners) {
    const key = byId.get(id);
    if (!key || !verify('sha256', rootBytes, createPublicKey(key.priv), Buffer.from(root.signatures.find((s) => s.keyId === id).signatureBase64, 'base64'))) {
      throw new Error(`root: bad signature by ${id}`);
    }
  }
  const releaseId = keys[2].id;
  const timestamp = verifyEnvelope('dataset-timestamp.json', 'timestamp', [releaseId]);
  const snapshot = verifyEnvelope('dataset-snapshot.json', 'snapshot', [releaseId]);
  const targets = verifyEnvelope('dataset-targets.json', 'targets', [releaseId]);
  if (timestamp.payload.snapshotVersion !== snapshot.payload.version ||
      timestamp.payload.snapshotSha256 !== sha256(snapshot.bytes)) {
    throw new Error('timestamp does not bind snapshot');
  }
  if (snapshot.payload.targetsVersion !== targets.payload.version ||
      snapshot.payload.targetsSha256 !== sha256(targets.bytes)) {
    throw new Error('snapshot does not bind targets');
  }
  const gz = path.join(dir, `domain_dataset_${targets.payload.dataset.sequence}.db.gz`);
  if (existsSync(gz)) {
    const bytes = readFileSync(gz);
    if (bytes.length !== targets.payload.dataset.compressedSizeBytes ||
        sha256(bytes) !== targets.payload.dataset.compressedSha256) {
      throw new Error('compressed artifact does not match targets');
    }
  }
  console.log(JSON.stringify({
    ok: true,
    sequence: targets.payload.dataset.sequence,
    versions: {
      root: JSON.parse(rootBytes.toString('utf8')).version,
      timestamp: timestamp.payload.version,
      snapshot: snapshot.payload.version,
      targets: targets.payload.version,
    },
    expiresAtUtc: targets.payload.expiresAtUtc,
  }, null, 2));
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'root') cmdRoot(parseFlags(rest, 0).flags);
  else if (command === 'publish') cmdPublish(rest);
  else if (command === 'check') cmdCheck(rest[0] ?? OUT);
  else {
    console.error('usage: sign-metadata.mjs root | publish <db> --sequence N [flags] | check <dir>');
    process.exit(2);
  }
} catch (error) {
  console.error(`sign-metadata: ${error.message}`);
  process.exit(1);
}
