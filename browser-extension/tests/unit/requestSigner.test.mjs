// Step 6 unit coverage (plan §4.10, §8.7): the extension's signing strings, canonical
// path rule, hashing and P1363 signatures are byte-identical to the VPS implementation
// (functions/browser-extension/protocol.js + crypto.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  canonicalPath,
  challengeSigningMessage,
  challengePathOf,
  requestSigningMessage,
  sha256HexOf,
  signDeviceMessage,
} from '../../src/core/crypto/requestSigner.ts';
import { createDeviceKeyRecord } from '../../src/core/crypto/deviceKeys.ts';
import { base64UrlToBytes, utf8Encode } from '../../src/core/crypto/encoding.ts';

const require = createRequire(import.meta.url);
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const nodeCrypto = require('node:crypto');

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const REQUEST_ID = '99999999-8888-4777-8666-555555555555';
const BODY_HASH = 'a'.repeat(64);
const TICKET = 'ticket-key-1.eyJhIjoxfQ.Zm9vYmFy';

test('challenge signing message matches the VPS byte for byte', () => {
  const message = challengeSigningMessage(DEVICE_ID, BODY_HASH, REQUEST_ID);
  assert.equal(message, serverProtocol.challengeSigningMessage(DEVICE_ID, BODY_HASH, REQUEST_ID));
  assert.equal(message.split('\n').length, 6);
  assert.equal(message.split('\n')[0], 'MYEXODUS-BROWSER-CHALLENGE-V1');
  assert.equal(message.split('\n')[2], `/api/v1/browser/devices/${DEVICE_ID}/challenge`);
  assert.equal(challengePathOf(DEVICE_ID), `/api/v1/browser/devices/${DEVICE_ID}/challenge`);
});

test('request signing message matches the VPS byte for byte', async () => {
  const path = `/api/v1/browser/devices/${DEVICE_ID}/sync`;
  const message = await requestSigningMessage('POST', path, BODY_HASH, DEVICE_ID, REQUEST_ID, TICKET);
  assert.equal(message, serverProtocol.requestSigningMessage('POST', path, BODY_HASH, DEVICE_ID, REQUEST_ID, TICKET));
  assert.equal(message.split('\n').length, 7);
  assert.equal(message.split('\n')[0], 'MYEXODUS-BROWSER-REQUEST-V1');
  assert.equal(message.split('\n')[6], serverCrypto.sha256Hex(Buffer.from(TICKET, 'ascii')));
});

test('canonical path matches the VPS for sorted, encoded and repeated query keys', () => {
  const base = '/api/v1/browser/devices/x';
  const cases = [
    [base, undefined],
    [base, {}],
    [base, { b: '2', a: '1' }],
    [base, { z: ['last', 'first'], a: 'x y' }],
    [base, { "q!'()*": "v!'()* +/?:@&=$,;" }],
    [base, { 'ключ': 'значение' }],
    [base, { a: ['1', '2', '3'], b: [] }],
  ];
  for (const [path, query] of cases) {
    assert.equal(canonicalPath(path, query), serverProtocol.canonicalPath(path, query), JSON.stringify(query));
  }
  assert.equal(
    canonicalPath(base, { b: '2', a: 'x y' }),
    `${base}?a=x%20y&b=2`,
  );
  assert.equal(
    canonicalPath(base, { "q!'()*": "v!'()*" }),
    `${base}?q%21%27%28%29%2A=v%21%27%28%29%2A`,
  );
});

test('sha256HexOf matches the VPS digest helper', async () => {
  const data = utf8Encode('myexodus step 6');
  assert.equal(await sha256HexOf(data), serverCrypto.sha256Hex(Buffer.from('myexodus step 6', 'utf8')));
  assert.equal(await sha256HexOf(new Uint8Array(0)), serverCrypto.sha256Hex(Buffer.alloc(0)));
});

test('device signatures verify with the VPS verifier and fail under another key', async () => {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: 'android-policy-key-1',
    policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  });
  const message = challengeSigningMessage(DEVICE_ID, BODY_HASH, REQUEST_ID);
  const signature = await signDeviceMessage(record.signingPrivateKey, message);
  const signatureBytes = Buffer.from(base64UrlToBytes(signature));
  assert.equal(signatureBytes.length, 64);
  assert.equal(signature, serverCrypto.base64urlEncode(signatureBytes));
  assert.equal(
    serverCrypto.verifyP256P1363(
      Buffer.from(base64UrlToBytes(record.signingPublicKey)),
      Buffer.from(message, 'utf8'),
      signatureBytes,
    ),
    true,
  );

  const other = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: 'android-policy-key-1',
    policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  });
  assert.equal(
    serverCrypto.verifyP256P1363(
      Buffer.from(base64UrlToBytes(other.signingPublicKey)),
      Buffer.from(message, 'utf8'),
      signatureBytes,
    ),
    false,
  );
  const tampered = Buffer.from(message + ' ', 'utf8');
  assert.equal(
    serverCrypto.verifyP256P1363(Buffer.from(base64UrlToBytes(record.signingPublicKey)), tampered, signatureBytes),
    false,
  );
  // P-256 ECDSA signatures are randomized: each call yields a fresh 64-byte P1363 value.
  const second = await signDeviceMessage(record.signingPrivateKey, message);
  assert.equal(base64UrlToBytes(second).length, 64);
  assert.equal(
    serverCrypto.verifyP256P1363(
      Buffer.from(base64UrlToBytes(record.signingPublicKey)),
      Buffer.from(message, 'utf8'),
      Buffer.from(base64UrlToBytes(second)),
    ),
    true,
  );
  // Node-side signature (emulator control key style) fits the same single verifier.
  const nodePair = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const point = Buffer.from(nodePair.publicKey.export({ type: 'spki', format: 'der' })).subarray(-65);
  const nodeSig = nodeCrypto.sign('sha256', Buffer.from(message, 'utf8'), {
    key: nodePair.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  assert.equal(serverCrypto.verifyP256P1363(point, Buffer.from(message, 'utf8'), nodeSig), true);
});
