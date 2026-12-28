'use strict';
// Browser extension plan §4.10/§4.11/§8.7 (Step 3): unit coverage for the pure backend
// pieces — validators, error contract, ticket/canonical-path helpers, the transport-neutral
// HTTP handler (routing, CORS, strict JCS body parsing, request-ID rules, error mapping)
// and the deployment environment parser. No emulator; the route suites live in
// emulator-test/browser-extension.emulator.js.

const { test } = require('node:test');
const assert = require('node:assert');
const nodeCrypto = require('node:crypto');

const { base64urlEncode, sha256Hex } = require('../browser-extension/crypto');
const { ERRORS, ApiError, errorBody } = require('../browser-extension/errors');
const {
  isUuid, isKeyId, isSessionId, isPairingCapability, isUninstallCapability, isSha256Hex,
  isUint64Decimal, isRfc3339Utc, isNonNegativeInt, isSafeString, isB64uOfBytes,
  isP256PointB64u, hasExactKeys, envelopeHeaderIssue,
} = require('../browser-extension/validators');
const {
  TICKET_PROTOCOL, TICKET_LIFETIME_MS, TICKET_PAYLOAD_KEYS, issueTicket, verifyTicket,
  canonicalPath, sasFromTranscript, sasTranscriptOf,
} = require('../browser-extension/protocol');
const { createBrowserApiHandler } = require('../browser-extension/http');
const { canonicalize } = require('../browser-extension/json');
const { depsFromEnv } = require('../browser-extension/index');

const UUID = '6f9619ff-8b86-4011-b007-d04e5f9b9b01';
const UUID_B = '6f9619ff-8b86-4011-b007-d04e5f9b9b02';

function newKeyPair() {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));
  return { privateKey, point: spki.subarray(-65), pointB64u: base64urlEncode(spki.subarray(-65)) };
}

function ticketPayload(overrides = {}) {
  return {
    protocol: TICKET_PROTOCOL,
    keyId: 'ticket-key-1',
    deviceId: UUID,
    method: 'POST',
    path: `/api/v1/browser/devices/${UUID}/sync`,
    bodySha256: sha256Hex(Buffer.alloc(0)),
    requestId: UUID_B,
    clientNonce: base64urlEncode(nodeCrypto.randomBytes(32)),
    challengeNonce: base64urlEncode(nodeCrypto.randomBytes(32)),
    expiresAtServerMs: 1000 + TICKET_LIFETIME_MS,
    scope: 'normal',
    ...overrides,
  };
}

function handlerDeps(overrides = {}) {
  return {
    db: null,
    authAdmin: null,
    controlKey: { keyId: 'control-key-1', privateKey: newKeyPair().privateKey },
    ticketKeys: [{ keyId: 'ticket-key-1', secret: nodeCrypto.randomBytes(32) }],
    chromiumExtensionIds: new Set(['abcdefghijklmnopabcdefghijklmnop']),
    publicBaseUrl: 'https://myexodus-53804.web.app',
    now: () => 5000,
    ...overrides,
  };
}

function req(method, path, { headers = {}, rawBody, query = {}, sourceIp = '203.0.113.5' } = {}) {
  return {
    method,
    path,
    query,
    headers,
    rawBody: rawBody === undefined ? Buffer.alloc(0) : rawBody,
    sourceIp,
  };
}

function jsonOf(response) {
  return JSON.parse(response.body.toString('utf8'));
}

// --- validators ---------------------------------------------------------------------------

test('uuid: lowercase hyphenated only', () => {
  assert.strictEqual(isUuid(UUID), true);
  assert.strictEqual(isUuid(UUID.toUpperCase()), false);
  assert.strictEqual(isUuid(`${UUID}x`), false);
  assert.strictEqual(isUuid(null), false);
});

test('key id / session id / capability lengths', () => {
  assert.strictEqual(isKeyId('vps-hmac-key-id'), true);
  assert.strictEqual(isKeyId('short'), false);
  assert.strictEqual(isKeyId('a'.repeat(65)), false);
  assert.strictEqual(isKeyId('bad key!'), false);
  assert.strictEqual(isSessionId(base64urlEncode(nodeCrypto.randomBytes(24))), true);
  assert.strictEqual(isSessionId(base64urlEncode(nodeCrypto.randomBytes(23))), false);
  assert.strictEqual(isPairingCapability(base64urlEncode(nodeCrypto.randomBytes(32))), true);
  assert.strictEqual(isPairingCapability(base64urlEncode(nodeCrypto.randomBytes(31))), false);
  assert.strictEqual(isUninstallCapability(base64urlEncode(nodeCrypto.randomBytes(24))), true);
  assert.strictEqual(isUninstallCapability(base64urlEncode(nodeCrypto.randomBytes(25))), false);
});

test('uint64 decimal, rfc3339, sha256 hex, safe strings', () => {
  assert.strictEqual(isUint64Decimal('0'), true);
  assert.strictEqual(isUint64Decimal('18446744073709551615'), true);
  assert.strictEqual(isUint64Decimal('18446744073709551616'), false);
  assert.strictEqual(isUint64Decimal('01'), false);
  assert.strictEqual(isUint64Decimal(1), false);
  assert.strictEqual(isRfc3339Utc('2026-12-27T09:00:00Z'), true);
  assert.strictEqual(isRfc3339Utc('2026-12-27T09:00:00.123Z'), true);
  assert.strictEqual(isRfc3339Utc('2026-12-27T09:00:00+03:00'), false);
  assert.strictEqual(isSha256Hex('a'.repeat(64)), true);
  assert.strictEqual(isSha256Hex('A'.repeat(64)), false);
  assert.strictEqual(isNonNegativeInt(0), true);
  assert.strictEqual(isNonNegativeInt(-1), false);
  assert.strictEqual(isNonNegativeInt(1.5), false);
  assert.strictEqual(isSafeString('Chrome 150', 64), true);
  assert.strictEqual(isSafeString('line\nbreak', 64), false);
  assert.strictEqual(isSafeString('', 64), false);
});

test('exact key allowlists and envelope header validation', () => {
  assert.strictEqual(hasExactKeys({ a: 1, b: 2 }, ['b', 'a']), true);
  assert.strictEqual(hasExactKeys({ a: 1 }, ['a', 'b']), false);
  assert.strictEqual(hasExactKeys({ a: 1, b: 2 }, ['a']), false);
  assert.strictEqual(hasExactKeys([], []), false);

  const eph = newKeyPair();
  const header = {
    protocol: 'myexodus-browser-v1',
    accountUid: 'uid-1',
    deviceId: UUID,
    policyEpoch: UUID_B,
    revision: '3',
    schemaVersion: 1,
    issuedAtUtc: '2026-12-27T09:00:00Z',
    androidPolicyKeyId: 'android-key-1',
    ephemeralEcdhPublicKey: eph.pointB64u,
    nonce: base64urlEncode(nodeCrypto.randomBytes(12)),
  };
  assert.strictEqual(envelopeHeaderIssue(header), null);
  assert.strictEqual(envelopeHeaderIssue({ ...header, extra: 1 }), 'HEADER_FIELDS');
  assert.strictEqual(envelopeHeaderIssue({ ...header, protocol: 'v0' }), 'HEADER_PROTOCOL');
  assert.strictEqual(envelopeHeaderIssue({ ...header, revision: '03' }), 'HEADER_REVISION');
  assert.strictEqual(envelopeHeaderIssue({ ...header, nonce: base64urlEncode(nodeCrypto.randomBytes(11)) }), 'HEADER_NONCE');
  assert.strictEqual(envelopeHeaderIssue({ ...header, ephemeralEcdhPublicKey: base64urlEncode(Buffer.alloc(65, 4)) }), 'HEADER_EPHEMERAL_KEY');
  assert.strictEqual(isP256PointB64u(eph.pointB64u), true);
  assert.strictEqual(isB64uOfBytes(base64urlEncode(Buffer.alloc(64)), 64), true);
});

// --- error contract ------------------------------------------------------------------------

test('error contract: shape, retryable only on 429/503, no server time', () => {
  const body = errorBody('POLICY_ENVELOPE_INVALID', UUID);
  assert.deepStrictEqual(body, {
    status: 422,
    body: { error: { code: 'POLICY_ENVELOPE_INVALID', message: ERRORS.POLICY_ENVELOPE_INVALID[1], retryable: false, correlationId: UUID } },
  });
  assert.deepStrictEqual(Object.keys(body.body.error).sort(), ['code', 'correlationId', 'message', 'retryable']);
  assert.strictEqual(errorBody('RATE_LIMITED', UUID).body.error.retryable, true);
  assert.strictEqual(errorBody('SERVICE_UNAVAILABLE', UUID).body.error.retryable, true);
  assert.strictEqual(errorBody('VALIDATION_FAILED', UUID).body.error.retryable, false);
  assert.strictEqual(errorBody('DEVICE_REVOKED', UUID).status, 410);
  assert.strictEqual(errorBody('POLICY_REVISION_INTEGRITY_CONFLICT', UUID).status, 409);
  assert.strictEqual(errorBody('TELEMETRY_DAILY_CAP', UUID).status, 422);
  const err = new ApiError('RATE_LIMITED', { retryAfterSeconds: 42 });
  assert.strictEqual(err.status, 429);
  assert.strictEqual(err.retryAfterSeconds, 42);
  assert.throws(() => new ApiError('NOT_A_CODE'), /unknown API error code/);
});

// --- request tickets and canonical path ----------------------------------------------------

test('stateless ticket: HMAC round trip, tamper, expiry, retired key', () => {
  const secret = nodeCrypto.randomBytes(32);
  const keys = [{ keyId: 'ticket-key-1', secret }];
  const payload = ticketPayload();
  const ticket = issueTicket({ keyId: 'ticket-key-1', secret, payload });
  assert.strictEqual(ticket.split('.').length, 3);
  assert.deepStrictEqual({ ...verifyTicket(ticket, keys, 1000) }, payload);
  assert.throws(() => verifyTicket(ticket, keys, payload.expiresAtServerMs), { code: 'TICKET_EXPIRED' });

  const [keyId, payloadSeg, macSeg] = ticket.split('.');
  const tamperedPayload = base64urlEncode(Buffer.from(JSON.stringify({ ...payload, scope: 'revocation' })));
  assert.throws(() => verifyTicket(`${keyId}.${tamperedPayload}.${macSeg}`, keys, 1000), { code: 'TICKET_INVALID' });
  assert.throws(() => verifyTicket(`${keyId}.${payloadSeg}.${macSeg.slice(0, -2)}AA`, keys, 1000), { code: 'TICKET_INVALID' });
  assert.throws(() => verifyTicket('unknown-key.x.y', keys, 1000), { code: 'TICKET_INVALID' });
  assert.throws(() => verifyTicket(ticket, [{ keyId: 'ticket-key-1', secret, retireAtServerMs: 1000 }], 1000), { code: 'TICKET_INVALID' });
  assert.doesNotThrow(() => verifyTicket(ticket, [{ keyId: 'ticket-key-1', secret, retireAtServerMs: 1001 }], 1000));

  const missingField = { ...payload };
  delete missingField.scope;
  const badPayloadTicket = issueTicket({ keyId: 'ticket-key-1', secret, payload: missingField });
  assert.throws(() => verifyTicket(badPayloadTicket, keys, 1000), { code: 'TICKET_INVALID' });
  assert.strictEqual(TICKET_PAYLOAD_KEYS.length, 11);
});

test('canonical path: sorted query keys, RFC 3986 encoding, arrays', () => {
  assert.strictEqual(canonicalPath('/api/v1/x', {}), '/api/v1/x');
  assert.strictEqual(canonicalPath('/api/v1/x', { b: '2', a: '1' }), '/api/v1/x?a=1&b=2');
  assert.strictEqual(canonicalPath('/api/v1/x', { q: "a b!'()*" }), '/api/v1/x?q=a%20b%21%27%28%29%2A');
  assert.strictEqual(canonicalPath('/api/v1/x', { k: ['2', '1'] }), '/api/v1/x?k=2&k=1');
});

test('SAS derivation is deterministic and 8 digits', () => {
  const transcript = sasTranscriptOf({
    sessionId: 's'.repeat(32),
    serverNonce: 'n'.repeat(43),
    androidUid: 'uid-1',
    deviceId: UUID,
    browserFamily: 'chromium',
    browserEcdhPublicKey: 'e',
    browserSigningPublicKey: 'k',
    androidPolicyKeyId: 'android-key-1',
    androidPolicyPublicKey: 'p',
    policyEpoch: UUID_B,
    initialPolicyRevision: '1',
    initialPolicyDigest: 'd'.repeat(64),
  });
  const first = sasFromTranscript(transcript);
  const second = sasFromTranscript(transcript);
  assert.strictEqual(first.code, second.code);
  assert.match(first.code, /^[0-9]{8}$/);
  assert.strictEqual(first.code, String(Number(first.code)).padStart(8, '0'));
});

// --- transport-neutral HTTP handler --------------------------------------------------------

test('routing: unknown path 404, wrong method 405 + allow, known OPTIONS 204', async () => {
  const handle = createBrowserApiHandler(handlerDeps());
  const notFound = await handle(req('GET', '/api/v1/nope', { headers: { 'x-mx-request-id': UUID } }));
  assert.strictEqual(notFound.status, 404);
  assert.deepStrictEqual(jsonOf(notFound), {
    error: { code: 'NOT_FOUND', message: ERRORS.NOT_FOUND[1], retryable: false, correlationId: UUID },
  });
  assert.strictEqual(notFound.headers['cache-control'], 'no-store');
  assert.strictEqual(notFound.headers['content-type'], 'application/json; charset=utf-8');

  const wrongMethod = await handle(req('DELETE', '/api/v1/browser/pairing-sessions', { headers: { 'x-mx-request-id': UUID } }));
  assert.strictEqual(wrongMethod.status, 405);
  assert.strictEqual(wrongMethod.headers.allow, 'POST, OPTIONS');
  assert.strictEqual(jsonOf(wrongMethod).error.code, 'METHOD_NOT_ALLOWED');

  const options = await handle(req('OPTIONS', '/api/v1/browser/pairing-sessions'));
  assert.strictEqual(options.status, 204);
  const optionsUnknown = await handle(req('OPTIONS', '/api/v1/nope'));
  assert.strictEqual(optionsUnknown.status, 404);
});

test('CORS: Firefox uuid origin and registered Chromium id echoed, Vary always set', async () => {
  const handle = createBrowserApiHandler(handlerDeps());
  const firefox = 'moz-extension://0b6f7c1e-2a5d-4d1f-9a55-0e6e0a3f5c11';
  const chromium = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const foreignChromium = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';

  for (const origin of [firefox, chromium]) {
    const res = await handle(req('OPTIONS', '/api/v1/browser/pairing-sessions', { headers: { origin } }));
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers['access-control-allow-origin'], origin);
    assert.strictEqual(res.headers.vary, 'Origin');
    assert.strictEqual(res.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
    assert.strictEqual(res.headers['access-control-allow-headers'],
      'content-type, authorization, x-mx-device-id, x-mx-request-id, x-mx-challenge-signature, x-mx-request-ticket, x-mx-device-signature, x-mx-pairing-capability');
    assert.strictEqual(res.headers['access-control-max-age'], '600');
  }

  for (const origin of [foreignChromium, 'https://evil.example', 'moz-extension://not-a-uuid']) {
    const preflight = await handle(req('OPTIONS', '/api/v1/browser/pairing-sessions', { headers: { origin } }));
    assert.strictEqual(preflight.status, 204);
    assert.strictEqual(preflight.headers['access-control-allow-origin'], undefined);
    assert.strictEqual(preflight.headers['access-control-allow-methods'], undefined);
    assert.strictEqual(preflight.headers.vary, 'Origin');
    const actual = await handle(req('GET', '/api/v1/nope', { headers: { origin, 'x-mx-request-id': UUID } }));
    assert.strictEqual(actual.headers['access-control-allow-origin'], undefined);
  }
});

test('request id: required UUID header, correlation id echoes it or generates one', async () => {
  const handle = createBrowserApiHandler(handlerDeps());
  const missing = await handle(req('POST', '/api/v1/browser/pairing-sessions', { headers: { 'content-type': 'application/json' } }));
  assert.strictEqual(missing.status, 400);
  const body = jsonOf(missing);
  assert.strictEqual(body.error.code, 'VALIDATION_FAILED');
  assert.match(body.error.correlationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const bad = await handle(req('POST', '/api/v1/browser/pairing-sessions', { headers: { 'x-mx-request-id': 'not-a-uuid' } }));
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(jsonOf(bad).error.code, 'VALIDATION_FAILED');
});

test('strict JCS body: content-type, canonical text, duplicate keys, size cap, body requestId match', async () => {
  const handle = createBrowserApiHandler(handlerDeps());
  const base = {
    'content-type': 'application/json',
    'x-mx-request-id': UUID,
  };

  const wrongType = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: { ...base, 'content-type': 'text/plain' }, rawBody: Buffer.from('{}'),
  }));
  assert.strictEqual(wrongType.status, 400);
  assert.strictEqual(jsonOf(wrongType).error.code, 'MALFORMED_REQUEST');

  const nonCanonical = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: base, rawBody: Buffer.from('{"b":1,"a":2}'),
  }));
  assert.strictEqual(jsonOf(nonCanonical).error.code, 'MALFORMED_REQUEST');

  const duplicateKey = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: base, rawBody: Buffer.from('{"a":1,"a":2}'),
  }));
  assert.strictEqual(jsonOf(duplicateKey).error.code, 'MALFORMED_REQUEST');

  const arrayBody = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: base, rawBody: Buffer.from('[]'),
  }));
  assert.strictEqual(jsonOf(arrayBody).error.code, 'MALFORMED_REQUEST');

  const binary = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: base, rawBody: Buffer.from([0xff, 0xfe]),
  }));
  assert.strictEqual(jsonOf(binary).error.code, 'MALFORMED_REQUEST');

  const oversized = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: base, rawBody: Buffer.alloc(64 * 1024 + 1, 0x20),
  }));
  assert.strictEqual(jsonOf(oversized).error.code, 'MALFORMED_REQUEST');

  const bodyOnGet = await handle(req('GET', `/api/v1/browser/pairing-sessions/${'a'.repeat(32)}`, {
    headers: { 'x-mx-request-id': UUID }, rawBody: Buffer.from('{}'),
  }));
  assert.strictEqual(jsonOf(bodyOnGet).error.code, 'MALFORMED_REQUEST');

  const mismatch = await handle(req('POST', `/api/v1/android/browser-devices/${UUID}/revoke`, {
    headers: base,
    rawBody: Buffer.from(`{"reasonCode":"android_revoked","requestId":"${UUID_B}"}`),
  }));
  assert.strictEqual(mismatch.status, 400);
  assert.strictEqual(jsonOf(mismatch).error.code, 'VALIDATION_FAILED');
});

test('uninstall signal route skips the request-id header and returns HTML text', async () => {
  const handle = createBrowserApiHandler(handlerDeps());
  const res = await handle(req('GET', '/api/v1/browser/uninstall-signal/short'));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers['content-type'], 'text/html; charset=utf-8');
  assert.strictEqual(res.headers['cache-control'], 'no-store');
  assert.match(res.body.toString('utf8'), /no longer active in this browser/);
});

test('unexpected handler failure maps to 503 SERVICE_UNAVAILABLE with the error contract', async () => {
  const handle = createBrowserApiHandler(handlerDeps());
  const eph = newKeyPair();
  const signing = newKeyPair();
  const body = {
    browserEcdhPublicKey: eph.pointB64u,
    browserFamily: 'chromium',
    browserLabel: 'Chrome',
    browserSigningPublicKey: signing.pointB64u,
    browserVersion: '150.0',
    protocolVersion: 'myexodus-browser-v1',
  };
  const text = canonicalize(body);
  const res = await handle(req('POST', '/api/v1/browser/pairing-sessions', {
    headers: { 'content-type': 'application/json', 'x-mx-request-id': UUID },
    rawBody: Buffer.from(text),
  }));
  assert.strictEqual(res.status, 503);
  const parsed = jsonOf(res);
  assert.strictEqual(parsed.error.code, 'SERVICE_UNAVAILABLE');
  assert.strictEqual(parsed.error.retryable, true);
  assert.strictEqual(parsed.error.correlationId, UUID);
  assert.strictEqual(res.headers['retry-after'], undefined);
});

// --- deployment environment ----------------------------------------------------------------

test('depsFromEnv: parses a complete environment and rejects malformed pieces', () => {
  const { privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pkcs8B64 = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' })).toString('base64');
  const secret = base64urlEncode(nodeCrypto.randomBytes(32));
  const good = {
    MX_BROWSER_CONTROL_KEY_ID: 'control-key-1',
    MX_BROWSER_CONTROL_KEY_PKCS8_B64: pkcs8B64,
    MX_BROWSER_TICKET_KEYS: JSON.stringify([{ keyId: 'ticket-key-2', secret }, { keyId: 'ticket-key-1', secret, retireAtServerMs: 2000 }]),
    MX_BROWSER_CHROMIUM_EXTENSION_IDS: 'abcdefghijklmnopabcdefghijklmnop',
  };
  const deps = depsFromEnv(good);
  assert.ok(deps);
  assert.strictEqual(deps.controlKey.keyId, 'control-key-1');
  assert.strictEqual(deps.controlKey.privateKey.asymmetricKeyType, 'ec');
  assert.strictEqual(deps.ticketKeys.length, 2);
  assert.strictEqual(deps.ticketKeys[0].keyId, 'ticket-key-2');
  assert.strictEqual(deps.ticketKeys[0].secret.length, 32);
  assert.strictEqual(deps.ticketKeys[1].retireAtServerMs, 2000);
  assert.strictEqual(deps.chromiumExtensionIds.has('abcdefghijklmnopabcdefghijklmnop'), true);
  assert.strictEqual(deps.publicBaseUrl, 'https://myexodus-53804.web.app');

  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_CONTROL_KEY_ID: 'x' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_CONTROL_KEY_PKCS8_B64: 'not-base64!' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_TICKET_KEYS: 'not-json' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_TICKET_KEYS: JSON.stringify([{ keyId: 'ticket-key-2', secret: base64urlEncode(nodeCrypto.randomBytes(16)) }]) }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_TICKET_KEYS: JSON.stringify([{ keyId: 'ticket-key-2', secret, extra: 1 }]) }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_TICKET_KEYS: JSON.stringify([{ keyId: 'ticket-key-2', secret }, { keyId: 'ticket-key-2', secret }]) }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_TICKET_KEYS: JSON.stringify([{ keyId: 'ticket-key-2', secret, retireAtServerMs: -1 }]) }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_CHROMIUM_EXTENSION_IDS: 'not-an-extension-id' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_PUBLIC_BASE_URL: 'http://myexodus-53804.web.app' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_PUBLIC_BASE_URL: 'https://user:pass@myexodus-53804.web.app' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_PUBLIC_BASE_URL: 'https://myexodus-53804.web.app/?x=1' }), null);
  assert.strictEqual(depsFromEnv({ ...good, MX_PUBLIC_BASE_URL: 'https://example.test/base/' }).publicBaseUrl, 'https://example.test/base');
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_CHROMIUM_EXTENSION_IDS: '' }).chromiumExtensionIds.size, 0);

  const p384 = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const wrongCurve = Buffer.from(p384.privateKey.export({ type: 'pkcs8', format: 'der' })).toString('base64');
  assert.strictEqual(depsFromEnv({ ...good, MX_BROWSER_CONTROL_KEY_PKCS8_B64: wrongCurve }), null);
});

// --- permission-loss transitions (#187, ADR #378) ------------------------------------------

test('permissionLossKinds: closed loss-transition matrix — unknown sides and non-loss moves never fire', () => {
  const { permissionLossKinds, KIND_HOST_ACCESS_LOST, KIND_PRIVATE_WINDOW_LOST } =
    require('../browser-extension/browser-alerts');
  assert.deepStrictEqual(
    permissionLossKinds(
      { hostAccess: 'all_sites', privateWindowCoverage: 'covered' },
      { hostAccess: 'restricted', privateWindowCoverage: 'not_covered' },
    ),
    [KIND_HOST_ACCESS_LOST, KIND_PRIVATE_WINDOW_LOST],
  );
  assert.deepStrictEqual(
    permissionLossKinds({ hostAccess: 'all_sites' }, { hostAccess: 'missing' }),
    [KIND_HOST_ACCESS_LOST],
  );
  const noFire = [
    // paired 'unknown' baseline and unknown on either side
    [{ hostAccess: 'unknown', privateWindowCoverage: 'unknown' },
      { hostAccess: 'restricted', privateWindowCoverage: 'not_covered' }],
    [{ hostAccess: 'all_sites', privateWindowCoverage: 'covered' },
      { hostAccess: 'unknown', privateWindowCoverage: 'unknown' }],
    // regain and unchanged
    [{ hostAccess: 'restricted', privateWindowCoverage: 'not_covered' },
      { hostAccess: 'all_sites', privateWindowCoverage: 'covered' }],
    [{ hostAccess: 'missing', privateWindowCoverage: 'covered' },
      { hostAccess: 'all_sites', privateWindowCoverage: 'covered' }],
    [{ hostAccess: 'all_sites', privateWindowCoverage: 'covered' },
      { hostAccess: 'all_sites', privateWindowCoverage: 'covered' }],
    // restricted → missing is not a further loss transition (already alerted)
    [{ hostAccess: 'restricted' }, { hostAccess: 'missing' }],
    // enforcement changes never alert (plan §14.3)
    [{ hostAccess: 'all_sites', enforcement: 'active' },
      { hostAccess: 'all_sites', enforcement: 'unavailable' }],
  ];
  for (const [previous, next] of noFire) {
    assert.deepStrictEqual(
      permissionLossKinds(previous, next), [],
      `${JSON.stringify(previous)} → ${JSON.stringify(next)}`,
    );
  }
});
