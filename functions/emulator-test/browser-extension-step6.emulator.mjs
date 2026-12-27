// Browser extension plan §7 Step 6 (plan §4.10, §8.5, §8.7, §8.14): the extension's real
// device key + signed request client against the real VPS handler on the Firestore
// emulator — key generation, signed challenge, ticket verification, signed sync,
// error contract, revocation scope receipt/ack and client-side tamper rejection.
// Named without `.test.mjs` on purpose: plain `npm test` stays emulator-free;
// run with `npm run test:browser-extension-step6`.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { createDeviceKeyRecord } from '../../browser-extension/src/core/crypto/deviceKeys.ts';
import { sendSignedRequest } from '../../browser-extension/src/core/api/client.ts';
import { BrowserApiError } from '../../browser-extension/src/core/api/errors.ts';

const require = createRequire(import.meta.url);
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const serverCrypto = require('../browser-extension/crypto.js');
const { canonicalize } = require('../browser-extension/json.js');
const { TIME_PROOF_PROTOCOL, RECEIPT_PROTOCOL } = require('../browser-extension/protocol.js');
const { createBrowserApiHandler } = require('../browser-extension/http.js');
const { COL, revocationOf } = require('../browser-extension/store.js');

const PROJECT_ID = 'demo-myexodus-browser-extension-step6';
const UID_OWNER = 'uid-owner-1';
const NOW = Date.UTC(2026, 11, 28, 9, 0, 0);
const IP = '203.0.113.5';
const CHROMIUM_ID = 'abcdefghijklmnopabcdefghijklmnop';
const CHROMIUM_ORIGIN = `chrome-extension://${CHROMIUM_ID}`;
const PUBLIC_BASE_URL = 'https://myexodus-53804.web.app';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const POLICY_EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ANDROID_KEY_ID = 'android-policy-key-1';
const TICKET_LIFETIME_MS = 120 * 1000;
const UNINSTALL_CAPABILITY_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

function newKeyPair() {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));
  return { privateKey, point: spki.subarray(-65), pointB64u: serverCrypto.base64urlEncode(spki.subarray(-65)) };
}

const controlKey = (() => {
  const { privateKey, point } = newKeyPair();
  return { keyId: 'control-key-1', privateKey, point };
})();
const ticketKeys = [{ keyId: 'ticket-key-1', secret: nodeCrypto.randomBytes(32) }];

let app;
let db;
let clockMs;
let handle;

before(() => {
  app = initializeApp({ projectId: PROJECT_ID }, 'browser-extension-step6-emulator-suite');
  db = getFirestore(app);
});

after(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  clockMs = NOW;
  for (const collection of Object.values(COL)) {
    await db.recursiveDelete(db.collection(collection));
  }
  const collectLog = { info: () => {}, warn: () => {}, error: () => {} };
  handle = createBrowserApiHandler({
    db,
    authAdmin: { async verifyIdToken() { throw new Error('invalid token'); } },
    controlKey,
    ticketKeys,
    chromiumExtensionIds: new Set([CHROMIUM_ID]),
    publicBaseUrl: PUBLIC_BASE_URL,
    now: () => clockMs,
    log: collectLog,
  });
});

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

// FetchLike bridge onto the real handler: the extension's client speaks HTTP, the VPS
// handler takes a transport-neutral request object.
function bridgeFetch() {
  const fetchImpl = async (url, init) => {
    fetchImpl.calls.push({ url, init });
    const parsed = new URL(url);
    const response = await handle({
      method: init.method,
      path: parsed.pathname,
      query: queryObjectOf(parsed),
      headers: { ...init.headers, origin: CHROMIUM_ORIGIN },
      rawBody: init.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body),
      sourceIp: IP,
    });
    return {
      status: response.status,
      headers: {
        get(name) {
          const value = response.headers[String(name).toLowerCase()];
          return value === undefined ? null : value;
        },
      },
      text: async () => response.body.toString('utf8'),
    };
  };
  fetchImpl.calls = [];
  return fetchImpl;
}

function devicePath(deviceId = DEVICE_ID) {
  return `/api/v1/browser/devices/${deviceId}`;
}

function pairedDeviceDoc(record, overrides = {}) {
  return {
    deviceId: record.deviceId,
    accountUid: UID_OWNER,
    browserFamily: 'chromium',
    browserVersion: '150.0.0.0',
    browserLabel: 'Chrome on Mac',
    browserEcdhPublicKey: record.ecdhPublicKey,
    browserSigningPublicKey: record.signingPublicKey,
    policyEpoch: POLICY_EPOCH,
    androidPolicyKeyId: ANDROID_KEY_ID,
    androidPolicyPublicKey: newKeyPair().pointB64u,
    deviceStatus: 'paired',
    activePolicyRevision: '1',
    acknowledgedPolicyRevision: null,
    activeDatasetVersion: null,
    acknowledgedDatasetVersion: null,
    activeRuleDigest: null,
    activeRuleCount: null,
    lastActivationId: null,
    hostAccess: 'unknown',
    enforcement: 'unknown',
    privateWindowCoverage: 'unsupported',
    createdAtServerMs: NOW - 60_000,
    lastSeenAtServerMs: null,
    lastAckAtServerMs: null,
    pendingUnpairRequest: null,
    uninstallCapability: null,
    revocation: null,
    uninstallSignalReceivedAtServerMs: null,
    pairingSessionId: 'abcdefghijklmnopqrstuvwxyz012345',
    ...overrides,
  };
}

const SYNC_BODY = {
  lastPolicyEpoch: null,
  lastPolicyRevision: null,
  activeDatasetVersion: null,
  activeRuleDigest: null,
  activeRuleCount: 0,
  browserVersion: '150.0.0.0',
  extensionVersion: '0.1.0',
  hostAccess: 'all_sites',
  privateWindowCoverage: 'unsupported',
  enforcement: 'active',
};

async function seedDevice(overrides = {}, keyInput = {}) {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: ANDROID_KEY_ID,
    policyEpoch: POLICY_EPOCH,
    createdAtMs: NOW,
    ...keyInput,
  });
  await db.doc(`${COL.devices}/${DEVICE_ID}`).set(pairedDeviceDoc(record, overrides));
  return record;
}

function deviceKeyOf(record) {
  return { deviceId: record.deviceId, signingPrivateKey: record.signingPrivateKey };
}

async function rejectsWith(promise, code, check = () => {}) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof BrowserApiError, `expected BrowserApiError, got ${error}`);
    assert.equal(error.code, code);
    check(error);
    return true;
  });
}

function verifyControlSignature(unsigned, signatureB64u, protocol) {
  assert.equal(unsigned.protocol, protocol);
  assert.equal(unsigned.controlKeyId, controlKey.keyId);
  return serverCrypto.verifyP256P1363(
    controlKey.point,
    Buffer.from(canonicalize(unsigned), 'utf8'),
    serverCrypto.base64urlDecode(signatureB64u),
  );
}

test('a signed sync from extension keys succeeds against the real handler', async () => {
  const record = await seedDevice();
  const fetchImpl = bridgeFetch();
  const result = await sendSignedRequest({
    apiBaseUrl: PUBLIC_BASE_URL,
    deviceKey: deviceKeyOf(record),
    method: 'POST',
    path: `${devicePath()}/sync`,
    body: SYNC_BODY,
    fetchImpl,
  });

  assert.equal(result.status, 200);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].url, `${PUBLIC_BASE_URL}${devicePath()}/challenge`);
  assert.equal(fetchImpl.calls[1].url, `${PUBLIC_BASE_URL}${devicePath()}/sync`);

  const body = result.json;
  assert.equal(body.deviceId, DEVICE_ID);
  assert.equal(body.presence, 'accepted');
  assert.equal(body.policyFreshness, 'current');
  assert.equal(body.policyEnvelope, null);
  assert.equal(body.datasetManifest, null);
  assert.equal(body.lastSuccessfulSyncAtServerMs, NOW);
  assert.equal(body.serverTimeMs, NOW);
  assert.equal(body.correlationId, result.requestId);
  assert.ok(body.uninstallSignalUrl.startsWith(`${PUBLIC_BASE_URL}/api/v1/browser/uninstall-signal/`));
  assert.equal(body.uninstallSignalExpiresAtServerMs, NOW + UNINSTALL_CAPABILITY_LIFETIME_MS);

  // The ticket verified client-side is the exact ticket the VPS bound to this request.
  assert.equal(result.ticket.deviceId, DEVICE_ID);
  assert.equal(result.ticket.method, 'POST');
  assert.equal(result.ticket.path, `${devicePath()}/sync`);
  assert.equal(result.ticket.requestId, result.requestId);
  assert.equal(result.ticket.scope, 'normal');
  assert.equal(result.ticket.expiresAtServerMs, NOW + TICKET_LIFETIME_MS);
  assert.equal(result.ticket.expiresAtServerMs, body.serverTimeMs + TICKET_LIFETIME_MS);

  // The server time proof is bound to this request and signed by the control key. The
  // challenge and the sync response each carry a fresh randomized signature over the
  // same bindings.
  const { signature, ...unsignedProof } = body.serverTimeProof;
  assert.equal(unsignedProof.protocol, TIME_PROOF_PROTOCOL);
  assert.equal(unsignedProof.deviceId, DEVICE_ID);
  assert.equal(unsignedProof.requestId, result.requestId);
  assert.equal(unsignedProof.serverTimeMs, NOW);
  assert.equal(verifyControlSignature(unsignedProof, signature, TIME_PROOF_PROTOCOL), true);
  const { signature: challengeSignature, ...challengeUnsigned } = result.serverTimeProof;
  assert.equal(verifyControlSignature(challengeUnsigned, challengeSignature, TIME_PROOF_PROTOCOL), true);
  assert.deepEqual(challengeUnsigned, unsignedProof);

  const stored = (await db.doc(`${COL.devices}/${DEVICE_ID}`).get()).data();
  assert.equal(stored.browserVersion, '150.0.0.0');
  assert.equal(stored.extensionVersion, '0.1.0');
  assert.equal(stored.hostAccess, 'all_sites');
  assert.equal(stored.enforcement, 'active');
  assert.equal(stored.lastSeenAtServerMs, NOW);
  assert.ok(typeof stored.uninstallCapability.hash === 'string');
  assert.equal(stored.uninstallCapability.expiresAtServerMs, NOW + UNINSTALL_CAPABILITY_LIFETIME_MS);
});

test('a signature from a different key is rejected at the challenge', async () => {
  await seedDevice();
  const other = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: ANDROID_KEY_ID,
    policyEpoch: POLICY_EPOCH,
  });
  const fetchImpl = bridgeFetch();
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: PUBLIC_BASE_URL,
      deviceKey: deviceKeyOf(other),
      method: 'POST',
      path: `${devicePath()}/sync`,
      body: SYNC_BODY,
      fetchImpl,
    }),
    'DEVICE_PROOF_INVALID',
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.retryable, false);
      assert.equal(error.correlationId, fetchImpl.calls[0].init.headers['x-mx-request-id']);
    },
  );
  assert.equal(fetchImpl.calls.length, 1);
});

test('an unknown device id fails with NOT_FOUND', async () => {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: ANDROID_KEY_ID,
    policyEpoch: POLICY_EPOCH,
  });
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: PUBLIC_BASE_URL,
      deviceKey: deviceKeyOf(record),
      method: 'POST',
      path: `${devicePath()}/sync`,
      body: SYNC_BODY,
      fetchImpl: bridgeFetch(),
    }),
    'NOT_FOUND',
    (error) => {
      assert.equal(error.status, 404);
    },
  );
});

test('a revoked device cannot sync but completes the revocation receipt and ack pair', async () => {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: ANDROID_KEY_ID,
    policyEpoch: POLICY_EPOCH,
    createdAtMs: NOW,
  });
  const receiptId = nodeCrypto.randomUUID();
  const baseDoc = pairedDeviceDoc(record, { deviceStatus: 'revoked' });
  const revocation = revocationOf({
    controlKey,
    device: { ...baseDoc },
    reasonCode: 'user_requested',
    receiptId,
    revokedAtServerMs: NOW - 1000,
  });
  await db.doc(`${COL.devices}/${DEVICE_ID}`).set({ ...baseDoc, revocation });

  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: PUBLIC_BASE_URL,
      deviceKey: deviceKeyOf(record),
      method: 'POST',
      path: `${devicePath()}/sync`,
      body: SYNC_BODY,
      fetchImpl: bridgeFetch(),
    }),
    'DEVICE_REVOKED',
    (error) => {
      assert.equal(error.status, 410);
    },
  );

  const receiptResult = await sendSignedRequest({
    apiBaseUrl: PUBLIC_BASE_URL,
    deviceKey: deviceKeyOf(record),
    method: 'GET',
    path: `${devicePath()}/revocation-receipt`,
    scope: 'revocation',
    fetchImpl: bridgeFetch(),
  });
  assert.equal(receiptResult.status, 200);
  const receipt = receiptResult.json;
  assert.equal(receipt.protocol, RECEIPT_PROTOCOL);
  assert.equal(receipt.receiptId, receiptId);
  assert.equal(receipt.deviceId, DEVICE_ID);
  assert.equal(receipt.accountUid, UID_OWNER);
  assert.equal(receipt.policyEpoch, POLICY_EPOCH);
  assert.equal(receipt.revokedAtServerMs, NOW - 1000);
  assert.equal(receipt.reasonCode, 'user_requested');
  const { signature, ...unsignedReceipt } = receipt;
  assert.equal(verifyControlSignature(unsignedReceipt, signature, RECEIPT_PROTOCOL), true);

  const ackRequestId = nodeCrypto.randomUUID();
  const ackResult = await sendSignedRequest({
    apiBaseUrl: PUBLIC_BASE_URL,
    deviceKey: deviceKeyOf(record),
    method: 'POST',
    path: `${devicePath()}/revocation-ack`,
    scope: 'revocation',
    requestId: ackRequestId,
    body: {
      receiptId,
      cleanupVerified: true,
      remainingOwnedDynamicRuleCount: 0,
      requestId: ackRequestId,
    },
    fetchImpl: bridgeFetch(),
  });
  assert.equal(ackResult.status, 200);
  assert.equal(ackResult.json.deviceId, DEVICE_ID);
  assert.equal(ackResult.json.receiptId, receiptId);
  assert.equal(ackResult.json.cleanupAcknowledged, true);
  assert.equal(ackResult.json.remainingOwnedDynamicRuleCount, 0);

  const stored = (await db.doc(`${COL.devices}/${DEVICE_ID}`).get()).data();
  assert.deepEqual(stored.revocation.ack, {
    acknowledgedAtServerMs: NOW,
    remainingOwnedDynamicRuleCount: 0,
  });
});

test('a revocation-scope ticket request for a normal route never leaves the client', async () => {
  const record = await seedDevice();
  const fetchImpl = bridgeFetch();
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: PUBLIC_BASE_URL,
      deviceKey: deviceKeyOf(record),
      method: 'POST',
      path: `${devicePath()}/sync`,
      scope: 'revocation',
      body: SYNC_BODY,
      fetchImpl,
    }),
    'REVOCATION_SCOPE_NOT_PERMITTED',
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test('a ticket whose clientNonce was altered is rejected before the device request', async () => {
  const record = await seedDevice();
  const otherNonce = serverCrypto.base64urlEncode(Buffer.alloc(32, 6));
  const baseFetch = bridgeFetch();
  const fetchImpl = async (url, init) => {
    const response = await baseFetch(url, init);
    if (!url.endsWith('/challenge')) return response;
    const json = JSON.parse(await response.text());
    const [keyId, payloadSegment, macSegment] = json.ticket.split('.');
    const payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
    payload.clientNonce = otherNonce;
    const forgedSegment = serverCrypto.base64urlEncode(Buffer.from(canonicalize(payload), 'utf8'));
    json.ticket = `${keyId}.${forgedSegment}.${macSegment}`;
    return {
      status: response.status,
      headers: response.headers,
      text: async () => JSON.stringify(json),
    };
  };
  fetchImpl.calls = baseFetch.calls;
  await rejectsWith(
    sendSignedRequest({
      apiBaseUrl: PUBLIC_BASE_URL,
      deviceKey: deviceKeyOf(record),
      method: 'POST',
      path: `${devicePath()}/sync`,
      body: SYNC_BODY,
      fetchImpl,
    }),
    'TICKET_MISMATCH',
    (error) => {
      assert.equal(error.status, 200);
    },
  );
  assert.equal(fetchImpl.calls.length, 1);
});
