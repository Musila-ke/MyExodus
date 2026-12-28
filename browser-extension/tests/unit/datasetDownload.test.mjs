// Step 10 unit coverage (plan §4.12, §9): dataset manifest and pack fetch contracts
// over injected fetch implementations plus the closed download failure mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchDatasetCurrentManifest,
  fetchDatasetPack,
} from '../../src/core/api/client.ts';
import { BrowserApiError } from '../../src/core/api/errors.ts';
import {
  downloadCurrentManifest,
  downloadDatasetPack,
} from '../../src/core/dataset/download.ts';

const BASE = 'https://dataset.example.test';
const CORRELATION = '11111111-2222-4333-8444-555555555555';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function headersOf(entries = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(entries)) lower[key.toLowerCase()] = value;
  return { get: (name) => lower[String(name).toLowerCase()] ?? null };
}

function streamBodyOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function jsonResponse({ status = 200, text = '', contentType = 'application/json; charset=utf-8', retryAfter = null, headers = {} } = {}) {
  return {
    status,
    headers: headersOf({ 'content-type': contentType, ...(retryAfter !== null ? { 'retry-after': retryAfter } : {}), ...headers }),
    text: async () => text,
  };
}

function errorResponse(status, code, retryable, retryAfter = null) {
  const body = { error: { code, message: 'Request failed.', retryable, correlationId: CORRELATION } };
  return jsonResponse({ status, text: JSON.stringify(body), retryAfter });
}

function streamResponse({ status = 200, headers = {}, chunks = null, text = '' } = {}) {
  return {
    status,
    headers: headersOf(headers),
    text: async () => text,
    arrayBuffer: async () => new ArrayBuffer(0),
    body: chunks === null ? null : streamBodyOf(chunks),
  };
}

function recordingFetch(response, options = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (options.throwError) throw options.throwError;
    return response;
  };
  fn.calls = calls;
  return fn;
}

test('fetchDatasetCurrentManifest sends conditional headers and returns manifest text', async () => {
  const manifestText = '{"a":1}';
  const fetchImpl = recordingFetch(jsonResponse({ text: manifestText }));
  const result = await fetchDatasetCurrentManifest({ datasetBaseUrl: `${BASE}/`, fetchImpl });
  assert.deepEqual(result, { status: 'ok', manifestText });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `${BASE}/api/v1/browser/datasets/current/manifest`);
  assert.equal(fetchImpl.calls[0].init.method, 'GET');
  assert.equal(fetchImpl.calls[0].init.credentials, 'omit');
  assert.equal(fetchImpl.calls[0].init.redirect, 'error');
  assert.deepEqual(Object.keys(fetchImpl.calls[0].init.headers), ['x-mx-request-id']);
  assert.match(fetchImpl.calls[0].init.headers['x-mx-request-id'], UUID_RE);

  const withEtag = recordingFetch(jsonResponse({ status: 304, text: '' }));
  const notModified = await fetchDatasetCurrentManifest({ datasetBaseUrl: BASE, etag: '"abc"', fetchImpl: withEtag });
  assert.deepEqual(notModified, { status: 'not_modified' });
  assert.equal(withEtag.calls[0].init.headers['if-none-match'], '"abc"');
  assert.match(withEtag.calls[0].init.headers['x-mx-request-id'], UUID_RE);
});

test('fetchDatasetCurrentManifest maps contract violations and transport failures', async () => {
  const rejectsWith = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.ok(error instanceof BrowserApiError);
      assert.equal(error.code, code);
      return true;
    });

  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      fetchImpl: recordingFetch(jsonResponse({ status: 304, text: '' })),
    }),
    'INVALID_RESPONSE',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      fetchImpl: recordingFetch(jsonResponse({ status: 200, text: 'not json' })),
    }),
    'INVALID_RESPONSE',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      fetchImpl: recordingFetch(jsonResponse({ status: 200, text: '{}', contentType: 'text/html' })),
    }),
    'INVALID_RESPONSE',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      fetchImpl: recordingFetch(errorResponse(404, 'NOT_FOUND', false)),
    }),
    'NOT_FOUND',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      fetchImpl: recordingFetch(errorResponse(503, 'SERVICE_UNAVAILABLE', true, '30')),
    }),
    'SERVICE_UNAVAILABLE',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      fetchImpl: recordingFetch(null, { throwError: new Error('offline') }),
    }),
    'NETWORK_FAILURE',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({
      datasetBaseUrl: BASE,
      timeoutMs: 5,
      fetchImpl: (url, init) =>
        new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    }),
    'TIMEOUT',
  );
  await rejectsWith(
    fetchDatasetCurrentManifest({ datasetBaseUrl: 'http://insecure.example' }),
    'INVALID_REQUEST',
  );
});

test('fetchDatasetPack streams bounded bytes and enforces the cap and content type', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const fetchImpl = recordingFetch(streamResponse({
    headers: { 'content-type': 'application/gzip' },
    chunks: [bytes.subarray(0, 2), bytes.subarray(2)],
  }));
  const result = await fetchDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 10,
    fetchImpl,
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual([...result.bytes], [1, 2, 3, 4, 5]);
  assert.equal(fetchImpl.calls[0].url, `${BASE}/api/v1/browser/datasets/1/pack.ndjson.gz`);
  assert.match(fetchImpl.calls[0].init.headers['x-mx-request-id'], UUID_RE);

  let cancelled = false;
  const tooLargeLength = await fetchDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 4,
    fetchImpl: recordingFetch({
      status: 200,
      headers: headersOf({ 'content-type': 'application/gzip', 'content-length': '5' }),
      text: async () => '',
      arrayBuffer: async () => new ArrayBuffer(0),
      body: { cancel: async () => { cancelled = true; } },
    }),
  });
  assert.deepEqual(tooLargeLength, { status: 'too_large' });
  assert.equal(cancelled, true);

  const tooLargeStream = await fetchDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 4,
    fetchImpl: recordingFetch(streamResponse({
      headers: { 'content-type': 'application/gzip' },
      chunks: [bytes.subarray(0, 3), bytes.subarray(3)],
    })),
  });
  assert.deepEqual(tooLargeStream, { status: 'too_large' });

  const fallback = await fetchDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 10,
    fetchImpl: recordingFetch({
      status: 200,
      headers: headersOf({ 'content-type': 'application/gzip' }),
      text: async () => '',
      arrayBuffer: async () => bytes.slice().buffer,
      body: null,
    }),
  });
  assert.equal(fallback.status, 'ok');
  assert.deepEqual([...fallback.bytes], [1, 2, 3, 4, 5]);

  const rejectsWith = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.ok(error instanceof BrowserApiError);
      assert.equal(error.code, code);
      return true;
    });

  await rejectsWith(
    fetchDatasetPack({
      datasetBaseUrl: BASE,
      packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
      maxBytes: 10,
      fetchImpl: recordingFetch(streamResponse({ headers: { 'content-type': 'application/json' }, chunks: [bytes] })),
    }),
    'INVALID_RESPONSE',
  );
  await rejectsWith(
    fetchDatasetPack({
      datasetBaseUrl: BASE,
      packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
      maxBytes: 10,
      fetchImpl: recordingFetch(errorResponse(404, 'NOT_FOUND', false)),
    }),
    'NOT_FOUND',
  );
  await rejectsWith(
    fetchDatasetPack({
      datasetBaseUrl: BASE,
      packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
      maxBytes: 10,
      fetchImpl: recordingFetch(null, { throwError: new Error('offline') }),
    }),
    'NETWORK_FAILURE',
  );
  await rejectsWith(
    fetchDatasetPack({
      datasetBaseUrl: BASE,
      packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
      maxBytes: 10,
      timeoutMs: 5,
      fetchImpl: (url, init) =>
        new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    }),
    'TIMEOUT',
  );

  for (const packPath of [
    '/other/path',
    '/api/v1/browser/datasets/1/pack.ndjson.gz?x=1',
    '/api/v1/browser/datasets/1/pack.ndjson.gz#frag',
    '/api/v1/browser/datasets/../pack.ndjson.gz',
  ]) {
    await rejectsWith(
      fetchDatasetPack({ datasetBaseUrl: BASE, packPath, maxBytes: 10, fetchImpl: recordingFetch(streamResponse()) }),
      'INVALID_REQUEST',
    );
  }
  await rejectsWith(
    fetchDatasetPack({
      datasetBaseUrl: BASE,
      packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
      maxBytes: 0,
      fetchImpl: recordingFetch(streamResponse()),
    }),
    'INVALID_REQUEST',
  );
});

test('download.ts maps failures onto closed dataset download codes', async () => {
  const ok = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    fetchImpl: recordingFetch(jsonResponse({ text: '{"a":1}' })),
  });
  assert.deepEqual(ok, { ok: true, status: 'ok', manifestText: '{"a":1}' });

  const notModified = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    etag: '"e"',
    fetchImpl: recordingFetch(jsonResponse({ status: 304, text: '' })),
  });
  assert.deepEqual(notModified, { ok: true, status: 'not_modified' });

  const timeout = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    timeoutMs: 5,
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.code, 'dataset_timeout');
  assert.equal(timeout.retryable, true);
  assert.equal(timeout.httpStatus, null);

  const network = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    fetchImpl: recordingFetch(null, { throwError: new Error('offline') }),
  });
  assert.equal(network.code, 'dataset_network_failure');
  assert.equal(network.retryable, true);

  const http = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    fetchImpl: recordingFetch(errorResponse(503, 'SERVICE_UNAVAILABLE', true, '30')),
  });
  assert.deepEqual(http, {
    ok: false,
    code: 'dataset_http_error',
    httpStatus: 503,
    retryable: true,
    retryAfterSeconds: 30,
    apiCode: 'SERVICE_UNAVAILABLE',
  });

  const notFound = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    fetchImpl: recordingFetch(errorResponse(404, 'NOT_FOUND', false)),
  });
  assert.equal(notFound.code, 'dataset_http_error');
  assert.equal(notFound.httpStatus, 404);
  assert.equal(notFound.retryable, false);
  assert.equal(notFound.apiCode, 'NOT_FOUND');

  const invalidResponse = await downloadCurrentManifest({
    datasetBaseUrl: BASE,
    fetchImpl: recordingFetch(jsonResponse({ status: 200, text: '<html>', contentType: 'text/html' })),
  });
  assert.equal(invalidResponse.code, 'dataset_invalid_response');
  assert.equal(invalidResponse.httpStatus, 200);

  const invalidRequest = await downloadCurrentManifest({ datasetBaseUrl: 'http://insecure.example' });
  assert.equal(invalidRequest.code, 'dataset_invalid_response');

  const bytes = new Uint8Array([9, 8, 7]);
  const packOk = await downloadDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 10,
    fetchImpl: recordingFetch(streamResponse({ headers: { 'content-type': 'application/gzip' }, chunks: [bytes] })),
  });
  assert.equal(packOk.ok, true);
  assert.deepEqual([...packOk.bytes], [9, 8, 7]);

  const packTooLarge = await downloadDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 2,
    fetchImpl: recordingFetch(streamResponse({ headers: { 'content-type': 'application/gzip' }, chunks: [bytes] })),
  });
  assert.deepEqual(packTooLarge, {
    ok: false,
    code: 'dataset_pack_too_large',
    httpStatus: null,
    retryable: false,
    retryAfterSeconds: null,
    apiCode: null,
  });

  const packHttp = await downloadDatasetPack({
    datasetBaseUrl: BASE,
    packPath: '/api/v1/browser/datasets/1/pack.ndjson.gz',
    maxBytes: 10,
    fetchImpl: recordingFetch(errorResponse(404, 'NOT_FOUND', false)),
  });
  assert.equal(packHttp.code, 'dataset_http_error');
  assert.equal(packHttp.httpStatus, 404);
});
