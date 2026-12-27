// Step 6 unit coverage (plan §4.10, §8.7, §8.1): the signed request client flow —
// exact challenge bytes and headers, ticket verification, device-signature request,
// error-contract mapping, timeouts and input guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { sendSignedRequest } from '../../src/core/api/client.ts';
import { BrowserApiError } from '../../src/core/api/errors.ts';
import { createDeviceKeyRecord } from '../../src/core/crypto/deviceKeys.ts';
import { base64UrlToBytes } from '../../src/core/crypto/encoding.ts';

const require = createRequire(import.meta.url);
const nodeCrypto = require('node:crypto');
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const { canonicalize, parseStrictJson } = require('../../../functions/browser-extension/json.js');

const API_BASE = 'https://myexodus-53804.web.app';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const NOW = Date.UTC(2026, 11, 28, 9, 0, 0);
const TICKET_KEY_ID = 'ticket-key-1';

const controlKey = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const point = Buffer.from(publicKey.export({ type: 'spki', format: 'der' })).subarray(-65);
  return { keyId: 'control-key-1', privateKey, point };
})();

function errorJson(code, correlationId, retryable, message = 'Request failed.') {
  return { error: { code, message, retryable, correlationId } };
}

function cannedResponse({ status = 200, json, text, contentType = 'application/json; charset=utf-8', retryAfter = null }) {
  return {
    status,
    headers: {
      get(name) {
        const lower = String(name).toLowerCase();
        if (lower === 'content-type') return contentType;
        if (lower === 'retry-after') return retryAfter;
        return null;
      },
    },
    text: async () => (text !== undefined ? text : JSON.stringify(json)),
  };
}

function cannedFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return typeof handler === 'function' ? handler(url, init) : handler;
  };
  fn.calls = calls;
  return fn;
}

function queryObjectOf(parsed) {
  const out = {};
  for (const [key, value] of parsed.searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

// In-process protocol peer using the VPS protocol helpers: verifies the extension's
// challenge/request signatures and serialization exactly as the server does.
function makeProtocolFetch({ signingPublicKey, mutateTicketPayload = null, responseBody = { accepted: true } }) {
  const ticketSecret = nodeCrypto.randomBytes(32);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const parsed = new URL(url);
    const rawBody = init.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body);
    const jsonResponse = (status, obj, headers = {}) => ({
      status,
      headers: {
        get(name) {
          const lower = String(name).toLowerCase();
          if (lower === 'content-type') return 'application/json; charset=utf-8';
          return Object.prototype.hasOwnProperty.call(headers, lower) ? String(headers[lower]) : null;
        },
      },
      text: async () => JSON.stringify(obj),
    });
    if (parsed.pathname === `/api/v1/browser/devices/${DEVICE_ID}/challenge`) {
      const bodyText = rawBody.toString('utf8');
      const body = parseStrictJson(bodyText);
      assert.equal(canonicalize(body), bodyText);
      assert.deepEqual(Object.keys(body).sort(), ['bodySha256', 'clientNonce', 'method', 'path', 'requestId', 'scope']);
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['content-type'], 'application/json');
      assert.equal(init.headers['x-mx-device-id'], DEVICE_ID);
      assert.equal(init.headers['x-mx-request-id'], body.requestId);
      const bodyHash = serverCrypto.sha256Hex(rawBody);
      const message = serverProtocol.challengeSigningMessage(DEVICE_ID, bodyHash, body.requestId);
      const verified = serverCrypto.verifyP256P1363(
        Buffer.from(base64UrlToBytes(signingPublicKey)),
        Buffer.from(message, 'utf8'),
        Buffer.from(base64UrlToBytes(init.headers['x-mx-challenge-signature'])),
      );
      if (!verified) {
        return jsonResponse(401, errorJson('DEVICE_PROOF_INVALID', body.requestId, false));
      }
      const expiresAtServerMs = NOW + serverProtocol.TICKET_LIFETIME_MS;
      const payload = {
        protocol: 'myexodus-browser-request-v1',
        keyId: TICKET_KEY_ID,
        deviceId: DEVICE_ID,
        method: body.method,
        path: body.path,
        bodySha256: body.bodySha256,
        requestId: body.requestId,
        clientNonce: body.clientNonce,
        challengeNonce: serverCrypto.base64urlEncode(Buffer.alloc(32, 5)),
        expiresAtServerMs,
        scope: body.scope,
        ...(mutateTicketPayload ? mutateTicketPayload() : {}),
      };
      return jsonResponse(200, {
        ticket: serverProtocol.issueTicket({ keyId: TICKET_KEY_ID, secret: ticketSecret, payload }),
        expiresAtServerMs,
        serverTimeMs: NOW,
        serverTimeProof: serverProtocol.buildTimeProof({
          controlKey, deviceId: DEVICE_ID, requestId: body.requestId, serverTimeMs: NOW,
        }),
      });
    }
    const ticketText = init.headers['x-mx-request-ticket'];
    const [keyId, payloadSegment, macSegment] = String(ticketText).split('.');
    assert.equal(keyId, TICKET_KEY_ID);
    const ticket = parseStrictJson(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
    assert.equal(macSegment.length, 43);
    const cp = serverProtocol.canonicalPath(parsed.pathname, queryObjectOf(parsed));
    const bodySha = serverCrypto.sha256Hex(rawBody);
    assert.equal(ticket.method, init.method);
    assert.equal(ticket.path, cp);
    assert.equal(ticket.bodySha256, bodySha);
    assert.equal(init.headers['x-mx-device-id'], DEVICE_ID);
    assert.equal(init.headers['x-mx-request-id'], ticket.requestId);
    const message = serverProtocol.requestSigningMessage(
      init.method, cp, bodySha, DEVICE_ID, ticket.requestId, ticketText,
    );
    const verified = serverCrypto.verifyP256P1363(
      Buffer.from(base64UrlToBytes(signingPublicKey)),
      Buffer.from(message, 'utf8'),
      Buffer.from(base64UrlToBytes(init.headers['x-mx-device-signature'])),
    );
    if (!verified) return jsonResponse(401, errorJson('DEVICE_PROOF_INVALID', ticket.requestId, false));
    return jsonResponse(200, responseBody);
  };
  return { fetchImpl, calls };
}

const deviceRecord = await createDeviceKeyRecord({
  deviceId: DEVICE_ID,
  androidPolicyKeyId: 'android-policy-key-1',
  policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  createdAtMs: 1,
});

const signer = { deviceId: DEVICE_ID, signingPrivateKey: deviceRecord.signingPrivateKey };

async function rejectsWith(promise, code, check = () => {}) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof BrowserApiError, `expected BrowserApiError, got ${error}`);
    assert.equal(error.code, code);
    check(error);
    return true;
  });
}

test('sendSignedRequest runs the full signed challenge + request flow', async () => {
  const { fetchImpl, calls } = makeProtocolFetch({ signingPublicKey: deviceRecord.signingPublicKey });
  const syncPath = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const body = { lastPolicyEpoch: null, activeRuleCount: 0 };
  const result = await sendSignedRequest({
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path: syncPath,
    body,
    fetchImpl,
  });
  assert.equal(result.status, 200);
  assert.deepEqual({ ...result.json }, { accepted: true });
  assert.equal(result.serverTimeMs, NOW);
  assert.equal(result.serverTimeProof.requestId, result.requestId);
  assert.equal(result.serverTimeProof.deviceId, DEVICE_ID);
  assert.equal(result.serverTimeProof.serverTimeMs, NOW);
  assert.equal(result.serverTimeProof.controlKeyId, 'control-key-1');
  assert.equal(result.ticket.deviceId, DEVICE_ID);
  assert.equal(result.ticket.path, syncPath);
  assert.equal(result.ticket.requestId, result.requestId);
  assert.equal(result.ticket.scope, 'normal');
  assert.equal(calls.length, 2);

  const [challengeCall, deviceCall] = calls;
  assert.equal(challengeCall.url, `${API_BASE}/api/v1/browser/devices/${DEVICE_ID}/challenge`);
  assert.equal(challengeCall.init.method, 'POST');
  assert.equal(deviceCall.url, `${API_BASE}${syncPath}`);
  assert.equal(deviceCall.init.method, 'POST');
  assert.equal(deviceCall.init.headers['content-type'], 'application/json');
  const challengeBody = JSON.parse(Buffer.from(challengeCall.init.body).toString('utf8'));
  assert.equal(result.ticket.clientNonce, challengeBody.clientNonce);
  assert.equal(challengeBody.path, syncPath);
  assert.equal(challengeBody.bodySha256, serverCrypto.sha256Hex(Buffer.from(canonicalize(body), 'utf8')));
  const sentBody = Buffer.from(deviceCall.init.body).toString('utf8');
  assert.equal(sentBody, canonicalize(body));
  assert.equal(result.ticket.bodySha256, serverCrypto.sha256Hex(Buffer.from(sentBody, 'utf8')));
  assert.equal(result.retryAfterSeconds, null);
});

test('GET requests carry no body, no content-type and hash the empty body', async () => {
  const { fetchImpl, calls } = makeProtocolFetch({ signingPublicKey: deviceRecord.signingPublicKey });
  const path = `/api/v1/browser/devices/${DEVICE_ID}/revocation-receipt`;
  const result = await sendSignedRequest({
    apiBaseUrl: `${API_BASE}/`,
    deviceKey: signer,
    method: 'GET',
    path,
    scope: 'revocation',
    fetchImpl,
  });
  assert.equal(result.status, 200);
  assert.equal(result.ticket.bodySha256, serverCrypto.sha256Hex(Buffer.alloc(0)));
  const deviceCall = calls[1];
  assert.equal('body' in deviceCall.init, false);
  assert.equal(deviceCall.init.headers['content-type'], undefined);
  assert.equal(deviceCall.init.headers['x-mx-request-ticket'].split('.').length, 3);
});

test('query parameters are signed in sorted RFC 3986 canonical path form', async () => {
  const { fetchImpl, calls } = makeProtocolFetch({ signingPublicKey: deviceRecord.signingPublicKey });
  const path = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const result = await sendSignedRequest({
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path,
    query: { b: '2', a: 'x y' },
    body: { ok: true },
    fetchImpl,
  });
  assert.equal(result.ticket.path, `${path}?a=x%20y&b=2`);
  assert.equal(calls[1].url, `${API_BASE}${path}?a=x%20y&b=2`);
});

test('explicit requestId is used for the header, challenge body and signature', async () => {
  const { fetchImpl, calls } = makeProtocolFetch({ signingPublicKey: deviceRecord.signingPublicKey });
  const requestId = '99999999-8888-4777-8666-555555555555';
  const result = await sendSignedRequest({
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path: `/api/v1/browser/devices/${DEVICE_ID}/sync`,
    body: { ok: true },
    requestId,
    fetchImpl,
  });
  assert.equal(result.requestId, requestId);
  assert.equal(calls[0].init.headers['x-mx-request-id'], requestId);
  assert.equal(calls[1].init.headers['x-mx-request-id'], requestId);
  assert.equal(JSON.parse(Buffer.from(calls[0].init.body).toString('utf8')).requestId, requestId);
});

test('a signature from a different key surfaces DEVICE_PROOF_INVALID', async () => {
  const other = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: 'android-policy-key-1',
    policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  });
  const { fetchImpl, calls } = makeProtocolFetch({ signingPublicKey: deviceRecord.signingPublicKey });
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: API_BASE,
      deviceKey: { deviceId: DEVICE_ID, signingPrivateKey: other.signingPrivateKey },
      method: 'POST',
      path: `/api/v1/browser/devices/${DEVICE_ID}/sync`,
      body: { ok: true },
      fetchImpl,
    }),
    'DEVICE_PROOF_INVALID',
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.retryable, false);
      assert.equal(error.correlationId, calls[0].init.headers['x-mx-request-id']);
    },
  );
  assert.equal(calls.length, 1);
});

test('a ticket whose clientNonce was altered is rejected before the device request', async () => {
  const otherNonce = serverCrypto.base64urlEncode(Buffer.alloc(32, 6));
  const { fetchImpl, calls } = makeProtocolFetch({
    signingPublicKey: deviceRecord.signingPublicKey,
    mutateTicketPayload: () => ({ clientNonce: otherNonce }),
  });
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: API_BASE,
      deviceKey: signer,
      method: 'POST',
      path: `/api/v1/browser/devices/${DEVICE_ID}/sync`,
      body: { ok: true },
      fetchImpl,
    }),
    'TICKET_MISMATCH',
    (error) => {
      assert.equal(error.status, 200);
    },
  );
  assert.equal(calls.length, 1);
});

test('challenge responses with wrong bindings fail as INVALID_RESPONSE', async () => {
  const requestId = '12345678-1234-4567-8123-123456789012';
  const makeChallengeFetch = (payload) => cannedFetch(cannedResponse({
    status: 200,
    json: {
      ticket: 'x', expiresAtServerMs: NOW, serverTimeMs: NOW, serverTimeProof: payload,
    },
  }));
  const goodProof = serverProtocol.buildTimeProof({
    controlKey, deviceId: DEVICE_ID, requestId, serverTimeMs: NOW,
  });
  const cases = [
    { ...goodProof, requestId: '99999999-8888-4777-8666-555555555555' },
    { ...goodProof, deviceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    { ...goodProof, serverTimeMs: NOW + 1 },
    { ...goodProof, protocol: 'myexodus-browser-v1' },
    { ...goodProof, signature: 'abc' },
    { ...goodProof, extra: true },
  ];
  for (const proof of cases) {
    await rejectsWith(
      sendSignedRequest({
        apiBaseUrl: API_BASE,
        deviceKey: signer,
        method: 'POST',
        path: `/api/v1/browser/devices/${DEVICE_ID}/sync`,
        body: { ok: true },
        requestId,
        fetchImpl: makeChallengeFetch(proof),
      }),
      'INVALID_RESPONSE',
    );
  }
});

test('server error contract maps onto BrowserApiError', async () => {
  const correlationId = '44444444-3333-4222-8111-000000000000';
  const path = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const request = (fetchImpl) => sendSignedRequest({
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path,
    body: { ok: true },
    fetchImpl,
  });

  await rejectsWith(
    request(cannedFetch(cannedResponse({
      status: 429,
      json: errorJson('RATE_LIMITED', correlationId, true, 'Too many requests. Try again later.'),
      retryAfter: '7',
    }))),
    'RATE_LIMITED',
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.retryable, true);
      assert.equal(error.retryAfterSeconds, 7);
      assert.equal(error.correlationId, correlationId);
    },
  );
  await rejectsWith(
    request(cannedFetch(cannedResponse({
      status: 410,
      json: errorJson('DEVICE_REVOKED', correlationId, false, 'This browser device has been revoked.'),
    }))),
    'DEVICE_REVOKED',
    (error) => {
      assert.equal(error.status, 410);
      assert.equal(error.retryable, false);
      assert.equal(error.retryAfterSeconds, null);
    },
  );
  await rejectsWith(
    request(cannedFetch(cannedResponse({
      status: 503,
      json: errorJson('SERVICE_UNAVAILABLE', correlationId, true, 'The service is temporarily unavailable.'),
    }))),
    'SERVICE_UNAVAILABLE',
    (error) => {
      assert.equal(error.retryable, true);
    },
  );
});

test('malformed responses and error bodies fail as INVALID_RESPONSE', async () => {
  const correlationId = '44444444-3333-4222-8111-000000000000';
  const path = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const request = (fetchImpl) => sendSignedRequest({
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path,
    body: { ok: true },
    fetchImpl,
  });
  const bad = [
    cannedResponse({ status: 200, json: { ok: true }, contentType: 'text/plain' }),
    cannedResponse({ status: 200, text: 'not json' }),
    cannedResponse({ status: 200, text: '{"ok":1.5}' }),
    cannedResponse({ status: 200, text: '{"ok":1,"ok":2}' }),
    cannedResponse({ status: 429, json: errorJson('RATE_LIMITED', correlationId, false) }),
    cannedResponse({ status: 410, json: errorJson('DEVICE_REVOKED', correlationId, true) }),
    cannedResponse({ status: 410, json: errorJson('DEVICE_REVOKED', 'not-a-uuid', false) }),
    cannedResponse({ status: 410, json: { error: { code: 'DEVICE_REVOKED', message: 'x', retryable: false, correlationId, extra: 1 } } }),
    cannedResponse({ status: 410, json: { error: errorJson('DEVICE_REVOKED', correlationId, false).error, wrapper: true } }),
  ];
  for (const response of bad) {
    await rejectsWith(request(cannedFetch(response)), 'INVALID_RESPONSE');
  }
});

test('network failures and timeouts map to retryable client errors', async () => {
  const path = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const request = (fetchImpl, timeoutMs) => sendSignedRequest({
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path,
    body: { ok: true },
    fetchImpl,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  await rejectsWith(
    request(async () => { throw new Error('offline'); }),
    'NETWORK_FAILURE',
    (error) => {
      assert.equal(error.status, null);
      assert.equal(error.retryable, true);
    },
  );
  await rejectsWith(
    request((url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }), 15),
    'TIMEOUT',
    (error) => {
      assert.equal(error.status, null);
      assert.equal(error.retryable, true);
    },
  );
  // Body-read failure after a successful response maps to NETWORK_FAILURE too.
  const bodyFail = {
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => { throw new Error('connection reset'); },
  };
  await rejectsWith(request(cannedFetch(bodyFail)), 'NETWORK_FAILURE');
});

test('input guards reject before any network call', async () => {
  const fetchImpl = cannedFetch(cannedResponse({ json: {} }));
  const path = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const base = {
    apiBaseUrl: API_BASE,
    deviceKey: signer,
    method: 'POST',
    path,
    body: { ok: true },
    fetchImpl,
  };
  await rejectsWith(sendSignedRequest({ ...base, scope: 'revocation' }), 'REVOCATION_SCOPE_NOT_PERMITTED');
  await rejectsWith(sendSignedRequest({ ...base, method: 'GET' }), 'INVALID_REQUEST');
  await rejectsWith(sendSignedRequest({ ...base, apiBaseUrl: 'http://myexodus-53804.web.app' }), 'INVALID_REQUEST');
  await rejectsWith(sendSignedRequest({ ...base, path: 'api/v1/browser/devices/x/sync' }), 'INVALID_REQUEST');
  await rejectsWith(sendSignedRequest({ ...base, path: `${path}?a=1` }), 'INVALID_REQUEST');
  await rejectsWith(sendSignedRequest({ ...base, requestId: 'not-a-uuid' }), 'INVALID_REQUEST');
  await rejectsWith(sendSignedRequest({ ...base, scope: 'admin' }), 'INVALID_REQUEST');
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: API_BASE, deviceKey: signer, method: 'GET',
      path: `/api/v1/browser/devices/${DEVICE_ID}/revocation-receipt`,
      scope: 'revocation', body: { ok: true }, fetchImpl,
    }),
    'INVALID_REQUEST',
  );
  assert.equal(fetchImpl.calls.length, 0);
});
