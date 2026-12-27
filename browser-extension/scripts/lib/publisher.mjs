// Dataset publisher (plan §4.12, §8.8): Firestore REST client (zero npm dependencies) and
// the publish routine that writes immutable pack chunks/meta first and only then switches
// the signed current manifest. Same code path for the emulator and production.
import { createRequire } from 'node:module';
import {
  etagFor, verifySignedManifest, verifyPackAgainstManifest, validateManifestContent,
  DatasetError, PACK_CHUNK_BYTES, zeroCounts, packPathFor,
} from './manifest.mjs';
import { CATEGORY_ORDER, sha256Hex } from './catalogue.mjs';

const require = createRequire(import.meta.url);
const { canonicalize } = require('../../../functions/browser-extension/json.js');

export const CURRENT_DOC_PATH = 'browserDatasetCurrent/current';
export const PACK_DOC_PREFIX = 'browserDatasetPacks/';
export const PACK_CHUNK_PREFIX = 'browserDatasetPackChunks/';
export const MAX_PACK_CHUNKS = 200000;
export const REQUEST_TIMEOUT_MS = 30_000;

const UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;
const UINT64_MAX = (1n << 64n) - 1n;

export class PublishError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PublishError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new PublishError(code, detail);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUint64DecimalString(value) {
  return typeof value === 'string' && UINT64_DECIMAL_RE.test(value) && BigInt(value) <= UINT64_MAX;
}

function compareVersion(a, b) {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function encodeValue(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('FIRESTORE_ENCODE', String(value));
    return { integerValue: String(value) };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: value.length === 0 ? {} : { values: value.map(encodeValue) } };
  }
  if (isPlainObject(value)) return { mapValue: { fields: encodeFirestoreFields(value) } };
  fail('FIRESTORE_ENCODE', typeof value);
}

export function encodeFirestoreFields(obj) {
  if (!isPlainObject(obj)) fail('FIRESTORE_ENCODE', 'fields');
  const fields = {};
  for (const [key, value] of Object.entries(obj)) fields[key] = encodeValue(value);
  return fields;
}

export function decodeValue(wrapped) {
  if (isPlainObject(wrapped)) {
    if ('nullValue' in wrapped) return null;
    if ('booleanValue' in wrapped) return wrapped.booleanValue === true;
    if ('integerValue' in wrapped) return Number(wrapped.integerValue);
    if ('doubleValue' in wrapped) return Number(wrapped.doubleValue);
    if ('stringValue' in wrapped) return wrapped.stringValue;
    if ('arrayValue' in wrapped) {
      return (wrapped.arrayValue.values ?? []).map(decodeValue);
    }
    if ('mapValue' in wrapped) return decodeFirestoreFields(wrapped.mapValue.fields ?? {});
  }
  fail('FIRESTORE_DECODE', 'value');
}

export function decodeFirestoreFields(fields) {
  const obj = {};
  for (const [key, value] of Object.entries(fields ?? {})) obj[key] = decodeValue(value);
  return obj;
}

function errorStatus(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch (e) {
    return null;
  }
  return parsed && parsed.error && typeof parsed.error.status === 'string' ? parsed.error.status : null;
}

/**
 * Minimal Firestore REST client over global fetch. `emulatorHost` (host:port, e.g. from
 * FIRESTORE_EMULATOR_HOST) switches to the emulator URL + `Bearer owner`; otherwise
 * `accessToken` is required for the production endpoint.
 */
export function createFirestoreClient({
  projectId, emulatorHost = process.env.FIRESTORE_EMULATOR_HOST,
  accessToken = undefined, fetchImpl = globalThis.fetch,
}) {
  if (typeof projectId !== 'string' || !/^[a-z0-9-]+$/.test(projectId)) fail('FIRESTORE_CONFIG', 'projectId');
  const base = emulatorHost
    ? `http://${emulatorHost}/v1/projects/${projectId}/databases/(default)/documents`
    : `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  let token;
  if (emulatorHost) token = 'owner';
  else if (typeof accessToken === 'string' && accessToken.length > 0) token = accessToken;
  else fail('ACCESS_TOKEN_REQUIRED');

  async function request(method, url, body, { conflictCode }) {
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) fail('FIRESTORE_TIMEOUT', `${method} ${url}`);
      fail('FIRESTORE_UNAVAILABLE', e && e.name ? e.name : 'fetch');
    }
    const text = await response.text();
    return { status: response.status, text, statusName: errorStatus(text) };
  }

  async function getDocument(path) {
    const { status, text } = await request('GET', `${base}/${path}`, undefined, {});
    if (status === 404) return { exists: false };
    if (status !== 200) fail('FIRESTORE_REQUEST_FAILED', `GET ${path} ${status}`);
    const doc = JSON.parse(text);
    return { exists: true, data: decodeFirestoreFields(doc.fields), updateTime: doc.updateTime };
  }

  async function createDocument(path, data) {
    const url = `${base}/${path}?currentDocument.exists=false`;
    const result = await request('PATCH', url, { fields: encodeFirestoreFields(data) }, {});
    if (result.status === 200) {
      const doc = JSON.parse(result.text);
      return { created: true, updateTime: doc.updateTime };
    }
    if (result.status === 409 ||
        (result.status === 400 && (result.statusName === 'ALREADY_EXISTS' || result.statusName === 'FAILED_PRECONDITION'))) {
      return { created: false };
    }
    fail('FIRESTORE_REQUEST_FAILED', `PATCH ${path} ${result.status}`);
  }

  async function replaceDocument(path, data, { updateTime }) {
    if (typeof updateTime !== 'string' || !updateTime.length) fail('FIRESTORE_CONFIG', 'updateTime');
    // documents:commit is the only REST write that enforces currentDocument.updateTime on
    // the emulator (PATCH ignores the precondition); production honors it as well.
    const body = {
      writes: [{
        update: {
          name: `projects/${projectId}/databases/(default)/documents/${path}`,
          fields: encodeFirestoreFields(data),
        },
        currentDocument: { updateTime },
      }],
    };
    const result = await request('POST', `${base}:commit`, body, {});
    if (result.status === 200) {
      const parsed = JSON.parse(result.text);
      const writeResult = parsed.writeResults && parsed.writeResults[0];
      return { updateTime: writeResult ? writeResult.updateTime : parsed.commitTime };
    }
    if (result.status === 409 ||
        (result.status === 400 && (result.statusName === 'FAILED_PRECONDITION' || result.statusName === 'ABORTED'))) {
      fail('CURRENT_CONFLICT');
    }
    fail('FIRESTORE_REQUEST_FAILED', `POST ${path} ${result.status}`);
  }

  return { getDocument, createDocument, replaceDocument };
}

/** Decodes and checks the stored current doc; throws CURRENT_DOC_MALFORMED on any gap. */
export function parseCurrentDoc(data) {
  if (!isPlainObject(data) || !isPlainObject(data.manifest) ||
      !isUint64DecimalString(data.datasetVersion) ||
      typeof data.manifestText !== 'string' || typeof data.etag !== 'string') {
    fail('CURRENT_DOC_MALFORMED', 'shape');
  }
  if (data.manifest.datasetVersion !== data.datasetVersion ||
      data.etag !== etagFor(data.manifestText) ||
      canonicalize(data.manifest) !== data.manifestText) {
    fail('CURRENT_DOC_MALFORMED', 'inconsistent');
  }
  return data;
}

function chunksFor(packBytes, chunkBytes) {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) fail('PACK_CHUNKING', 'chunkBytes');
  const chunks = Math.ceil(packBytes.length / chunkBytes);
  if (chunks < 1 || chunks > MAX_PACK_CHUNKS) fail('PACK_CHUNKING', 'chunks');
  return chunks;
}

async function ensurePackAssets(client, manifest, packBytes, chunkBytes, budget) {
  const version = manifest.datasetVersion;
  const chunks = chunksFor(packBytes, chunkBytes);
  for (let index = 0; index < chunks; index += 1) {
    const slice = packBytes.subarray(index * chunkBytes, (index + 1) * chunkBytes);
    const dataBase64 = slice.toString('base64');
    const path = `${PACK_CHUNK_PREFIX}${version}__${index}`;
    const { created } = await client.createDocument(path, { dataBase64 });
    if (created) {
      budget.writes += 1;
      continue;
    }
    const existing = await client.getDocument(path);
    if (!existing.exists || existing.data.dataBase64 !== dataBase64) {
      fail('PACK_CONFLICT', path);
    }
  }
  const meta = { chunks, compressedBytes: packBytes.length, sha256: manifest.sha256 };
  const metaPath = `${PACK_DOC_PREFIX}${version}`;
  const { created } = await client.createDocument(metaPath, meta);
  if (created) budget.writes += 1;
  if (!created) {
    const existing = await client.getDocument(metaPath);
    if (!existing.exists || existing.data.chunks !== meta.chunks ||
        existing.data.compressedBytes !== meta.compressedBytes ||
        existing.data.sha256 !== meta.sha256) {
      fail('PACK_CONFLICT', metaPath);
    }
  }
  return chunks;
}

/**
 * Publishes a signed manifest + its immutable pack bytes (plan §4.12, §8.8):
 * 1. offline prechecks (JCS text, signature, content rules, pack digest);
 * 2. read the current doc and enforce monotonicity / previous-count linkage;
 * 3. idempotently write pack chunks then pack meta (immutable assets BEFORE the manifest);
 * 4. create or precondition-replace the current doc (same version + same text = no-op).
 * Returns { status: 'published'|'already_current', datasetVersion, etag, chunks,
 * compressedBytes, sha256, packPath, writes }.
 */
export async function publishDataset({
  client, manifest, manifestText, packBytes, publicKey, keyId = undefined,
  chunkBytes = PACK_CHUNK_BYTES, log = () => {},
}) {
  if (!isPlainObject(manifest) || typeof manifestText !== 'string' ||
      canonicalize(manifest) !== manifestText) {
    fail('MANIFEST_TEXT_MISMATCH');
  }
  if (!verifySignedManifest(manifest, publicKey)) fail('MANIFEST_SIGNATURE_INVALID');
  if (keyId !== undefined && manifest.signingKeyId !== keyId) fail('SIGNING_KEY_MISMATCH');
  validateManifestContent(manifest);
  verifyPackAgainstManifest(packBytes, manifest);
  const chunks = chunksFor(packBytes, chunkBytes);
  const etag = etagFor(manifestText);
  const budget = { writes: 0 };
  const summary = {
    datasetVersion: manifest.datasetVersion,
    etag,
    chunks,
    compressedBytes: manifest.compressedBytes,
    sha256: manifest.sha256,
    packPath: packPathFor(manifest.datasetVersion),
  };

  const currentSnap = await client.getDocument(CURRENT_DOC_PATH);
  let previousDatasetVersion = null;
  if (!currentSnap.exists) {
    validateManifestContent(manifest, { previousManifest: null });
  } else {
    const current = parseCurrentDoc(currentSnap.data);
    const cmp = compareVersion(manifest.datasetVersion, current.datasetVersion);
    if (cmp === 0) {
      if (current.manifestText !== manifestText) fail('VERSION_CONFLICT', manifest.datasetVersion);
      await ensurePackAssets(client, manifest, packBytes, chunkBytes, budget);
      log('dataset_publish_noop', { datasetVersion: manifest.datasetVersion, etag });
      return { status: 'already_current', ...summary, writes: budget.writes };
    }
    if (cmp < 0) fail('VERSION_NOT_MONOTONIC', `${manifest.datasetVersion} < ${current.datasetVersion}`);
    validateManifestContent(manifest, { previousManifest: current.manifest });
    previousDatasetVersion = current.datasetVersion;
  }

  await ensurePackAssets(client, manifest, packBytes, chunkBytes, budget);
  const currentData = {
    manifest,
    datasetVersion: manifest.datasetVersion,
    manifestText,
    etag,
  };
  if (currentSnap.exists) {
    await client.replaceDocument(CURRENT_DOC_PATH, currentData, { updateTime: currentSnap.updateTime });
  } else {
    const { created } = await client.createDocument(CURRENT_DOC_PATH, currentData);
    if (!created) fail('CURRENT_CONFLICT', 'created concurrently');
  }
  budget.writes += 1;
  log('dataset_published', {
    datasetVersion: manifest.datasetVersion,
    previousDatasetVersion,
    chunks,
    compressedBytes: manifest.compressedBytes,
    sha256: manifest.sha256,
  });
  return { status: 'published', ...summary, writes: budget.writes };
}

/** Counts derived from an export report, keyed by pack category. */
export function countsFromReport(report) {
  const counts = zeroCounts();
  for (const category of CATEGORY_ORDER) counts[category] = report.acceptedCounts[category];
  return counts;
}

export function assertDatasetError(e) {
  if (e instanceof DatasetError || e instanceof PublishError) return e;
  throw e;
}

export { sha256Hex };
