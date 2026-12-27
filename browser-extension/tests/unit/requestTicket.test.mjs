// Step 6 unit coverage (plan §4.10, §8.7): stateless ticket verification against tickets
// issued by the VPS implementation — structure, canonical JCS payload, exact field set,
// every binding, and expiry never compared against the local clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  createClientNonce,
  createRequestId,
  isRevocationScopeRoute,
  TicketVerificationError,
  verifyTicket,
} from '../../src/core/api/requestTicket.ts';
import { base64UrlToBytes, bytesToBase64Url } from '../../src/core/crypto/encoding.ts';

const require = createRequire(import.meta.url);
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const { canonicalize } = require('../../../functions/browser-extension/json.js');

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const REQUEST_ID = '99999999-8888-4777-8666-555555555555';
const PATH = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
const BODY_SHA256 = serverCrypto.sha256Hex(Buffer.from('{"a":1}', 'utf8'));
const CLIENT_NONCE = serverCrypto.base64urlEncode(Buffer.alloc(32, 1));
const CHALLENGE_NONCE = serverCrypto.base64urlEncode(Buffer.alloc(32, 2));
const EXPIRES = 1767225720000;
const SECRET = Buffer.alloc(32, 7);
const KEY_ID = 'ticket-key-1';

function payloadOf(overrides = {}) {
  return {
    protocol: 'myexodus-browser-request-v1',
    keyId: KEY_ID,
    deviceId: DEVICE_ID,
    method: 'POST',
    path: PATH,
    bodySha256: BODY_SHA256,
    requestId: REQUEST_ID,
    clientNonce: CLIENT_NONCE,
    challengeNonce: CHALLENGE_NONCE,
    expiresAtServerMs: EXPIRES,
    scope: 'normal',
    ...overrides,
  };
}

function expectationOf(overrides = {}) {
  return {
    deviceId: DEVICE_ID,
    method: 'POST',
    path: PATH,
    bodySha256: BODY_SHA256,
    requestId: REQUEST_ID,
    clientNonce: CLIENT_NONCE,
    scope: 'normal',
    expiresAtServerMs: EXPIRES,
    ...overrides,
  };
}

function forgedTicket(payload, { keyId = payload.keyId, text = canonicalize(payload) } = {}) {
  const payloadSegment = serverCrypto.base64urlEncode(Buffer.from(text, 'utf8'));
  const macSegment = serverCrypto.base64urlEncode(Buffer.alloc(32, 9));
  return `${keyId}.${payloadSegment}.${macSegment}`;
}

function expectReason(fn, reason) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TicketVerificationError);
    assert.equal(error.reason, reason);
    return true;
  });
}

test('a VPS-issued ticket verifies and yields the bound payload', () => {
  const payload = payloadOf();
  const ticket = serverProtocol.issueTicket({ keyId: KEY_ID, secret: SECRET, payload });
  const verified = verifyTicket(ticket, expectationOf());
  assert.deepEqual(verified, payload);
  assert.equal(verified.clientNonce, CLIENT_NONCE);
  assert.equal(verified.challengeNonce, CHALLENGE_NONCE);

  const revocationPath = `/api/v1/browser/devices/${DEVICE_ID}/revocation-receipt`;
  const revocationPayload = payloadOf({ method: 'GET', path: revocationPath, scope: 'revocation' });
  const revocationTicket = serverProtocol.issueTicket({ keyId: KEY_ID, secret: SECRET, payload: revocationPayload });
  const verifiedRevocation = verifyTicket(revocationTicket, expectationOf({
    method: 'GET', path: revocationPath, scope: 'revocation',
  }));
  assert.equal(verifiedRevocation.scope, 'revocation');
});

test('ticket structure and encoding failures map to closed reasons', () => {
  const ticket = serverProtocol.issueTicket({ keyId: KEY_ID, secret: SECRET, payload: payloadOf() });
  const [keyId, payloadSegment, macSegment] = ticket.split('.');
  expectReason(() => verifyTicket('no-dots', expectationOf()), 'ticket_format');
  expectReason(() => verifyTicket(`${keyId}.${payloadSegment}`, expectationOf()), 'ticket_format');
  expectReason(() => verifyTicket(`short.${payloadSegment}.${macSegment}`, expectationOf()), 'ticket_key_id');
  expectReason(() => verifyTicket(`${keyId}.${payloadSegment}.${macSegment}.x`, expectationOf()), 'ticket_format');
  expectReason(
    () => verifyTicket(`${keyId}.${payloadSegment}.${bytesToBase64Url(new Uint8Array(16))}`, expectationOf()),
    'ticket_mac_encoding',
  );
  expectReason(() => verifyTicket(`${keyId}.${payloadSegment}.${macSegment}=`, expectationOf()), 'ticket_mac_encoding');
  expectReason(() => verifyTicket(`${keyId}.***.${macSegment}`, expectationOf()), 'ticket_payload_encoding');

  const nonCanonical = JSON.stringify(payloadOf());
  assert.notEqual(nonCanonical, canonicalize(payloadOf()));
  expectReason(
    () => verifyTicket(forgedTicket(payloadOf(), { text: nonCanonical }), expectationOf()),
    'ticket_payload_encoding',
  );
  const asArray = serverCrypto.base64urlEncode(Buffer.from('[]', 'utf8'));
  expectReason(() => verifyTicket(`${keyId}.${asArray}.${macSegment}`, expectationOf()), 'ticket_payload_encoding');
  const badUtf8 = serverCrypto.base64urlEncode(Buffer.from([0xff, 0xfe]));
  expectReason(() => verifyTicket(`${keyId}.${badUtf8}.${macSegment}`, expectationOf()), 'ticket_payload_encoding');
});

test('ticket payload field set and protocol are exact', () => {
  const extra = { ...payloadOf(), extra: 'x' };
  expectReason(() => verifyTicket(forgedTicket(extra), expectationOf()), 'ticket_payload_fields');
  const missing = payloadOf();
  delete missing.scope;
  expectReason(() => verifyTicket(forgedTicket(missing), expectationOf()), 'ticket_payload_fields');
  expectReason(() => verifyTicket(forgedTicket(payloadOf({ protocol: 'myexodus-browser-v1' })), expectationOf()), 'ticket_protocol');
  expectReason(
    () => verifyTicket(forgedTicket(payloadOf({ keyId: 'other-key-1' }), { keyId: KEY_ID }), expectationOf()),
    'ticket_key_id',
  );
});

test('every ticket binding is checked against the expectation', () => {
  const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const otherNonce = serverCrypto.base64urlEncode(Buffer.alloc(32, 3));
  const cases = [
    [{ deviceId: otherId }, 'ticket_device_mismatch'],
    [{ method: 'GET' }, 'ticket_method_mismatch'],
    [{ path: `/api/v1/browser/devices/${DEVICE_ID}/ack` }, 'ticket_path_mismatch'],
    [{ bodySha256: 'b'.repeat(64) }, 'ticket_body_mismatch'],
    [{ bodySha256: 'NOT-HEX' }, 'ticket_body_mismatch'],
    [{ requestId: otherId }, 'ticket_request_mismatch'],
    [{ clientNonce: otherNonce }, 'ticket_client_nonce_mismatch'],
    [{ clientNonce: serverCrypto.base64urlEncode(Buffer.alloc(16, 1)) }, 'ticket_client_nonce_mismatch'],
    [{ challengeNonce: serverCrypto.base64urlEncode(Buffer.alloc(16, 2)) }, 'ticket_challenge_nonce_invalid'],
    [{ challengeNonce: CHALLENGE_NONCE + '=' }, 'ticket_challenge_nonce_invalid'],
    [{ expiresAtServerMs: EXPIRES + 1 }, 'ticket_expiry_mismatch'],
    [{ expiresAtServerMs: -1 }, 'ticket_expiry_mismatch'],
    [{ scope: 'revocation' }, 'ticket_scope_mismatch'],
    [{ scope: 'admin' }, 'ticket_scope_mismatch'],
  ];
  for (const [overrides, reason] of cases) {
    expectReason(() => verifyTicket(forgedTicket(payloadOf(overrides)), expectationOf()), reason);
  }
});

test('expiry is bound to the challenge but never compared with the browser clock', () => {
  // A ticket whose expiry is far in the past still verifies: only VPS time decides expiry.
  const pastExpiry = 1000;
  const ticket = forgedTicket(payloadOf({ expiresAtServerMs: pastExpiry }));
  const verified = verifyTicket(ticket, expectationOf({ expiresAtServerMs: pastExpiry }));
  assert.equal(verified.expiresAtServerMs, pastExpiry);
  // ...but the payload expiry must equal the expiry the challenge response advertised.
  expectReason(
    () => verifyTicket(ticket, expectationOf({ expiresAtServerMs: pastExpiry + 1 })),
    'ticket_expiry_mismatch',
  );
});

test('createClientNonce and createRequestId produce wire-format values', () => {
  const first = createClientNonce();
  const second = createClientNonce();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(base64UrlToBytes(first).length, 32);
  assert.notEqual(first, second);
  const requestId = createRequestId();
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(createRequestId(), requestId);
});

test('isRevocationScopeRoute permits only the receipt GET and ack POST', () => {
  const base = `/api/v1/browser/devices/${DEVICE_ID}`;
  assert.equal(isRevocationScopeRoute(DEVICE_ID, 'GET', `${base}/revocation-receipt`), true);
  assert.equal(isRevocationScopeRoute(DEVICE_ID, 'POST', `${base}/revocation-ack`), true);
  assert.equal(isRevocationScopeRoute(DEVICE_ID, 'POST', `${base}/sync`), false);
  assert.equal(isRevocationScopeRoute(DEVICE_ID, 'POST', `${base}/revocation-receipt`), false);
  assert.equal(isRevocationScopeRoute(DEVICE_ID, 'GET', `${base}/revocation-ack`), false);
  assert.equal(isRevocationScopeRoute(DEVICE_ID, 'GET', `${base}/revocation-receipt?x=1`), false);
  assert.equal(isRevocationScopeRoute('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'GET', `${base}/revocation-receipt`), false);
});
