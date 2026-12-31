'use strict';
// Browser extension plan §7 Step 3 (plan §4.9–§4.14, §8.7, §8.12, §8.14): wire-level
// coverage of the browser extension API against the Firestore emulator — pairing,
// policy-key registration, device/policy/dataset/telemetry/revocation routes, stateless
// HMAC request tickets, idempotency storage, strict schemas, route authorization, rate
// limits, CORS echo and the error contract. Named without `.test.js` on purpose: plain
// `npm test` stays emulator-free; run with `npm run test:browser-extension`.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const nodeCrypto = require('node:crypto');
const zlib = require('node:zlib');

const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const { base64urlEncode, base64urlDecode, sha256Hex, verifyP256P1363 } = require('../browser-extension/crypto');
const { canonicalize } = require('../browser-extension/json');
const {
  TICKET_PROTOCOL, TIME_PROOF_PROTOCOL, RECEIPT_PROTOCOL, TICKET_LIFETIME_MS,
  challengeSigningMessage, requestSigningMessage, pairCompleteSigningMessage,
  keyRegisterSigningMessage, canonicalPath, issueTicket,
} = require('../browser-extension/protocol');
const { createBrowserApiHandler } = require('../browser-extension/http');
const { hashForLog } = require('../browser-extension/observe');
const { COL, HOUR_MS, DAY_MS, idempotencyDocId, IDEMPOTENCY_RETENTION_MS } = require('../browser-extension/store');
const { ipRateSuffix } = require('../browser-extension/auth');
const { runUninstallNotify, runUninstallNotifySweep } = require('../browser-extension/uninstall');
const {
  runPermissionNotify, runPermissionNotifySweep,
  KIND_HOST_ACCESS_LOST, KIND_PRIVATE_WINDOW_LOST, KIND_SITE_BLOCKED,
  WAKE_TYPE_BROWSER_ALERT, WAKE_TYPE_UNINSTALL,
} = require('../browser-extension/browser-alerts');

const PROJECT_ID = 'demo-myexodus-browser-extension';
const UID_OWNER = 'uid-owner-1';
const UID_PARTNER = 'uid-partner-1';
const UID_OTHER = 'uid-other-1';
const NOW = Date.UTC(2026, 11, 27, 9, 0, 0); // Africa/Nairobi 2026-12-27 12:00:00
const IP = '203.0.113.5';
const FIREFOX_ORIGIN = 'moz-extension://0f1e2d3c-4b5a-4968-8776-655443322110';
const CHROMIUM_ID = 'abcdefghijklmnopabcdefghijklmnop';
const PUBLIC_BASE_URL = 'https://myexodus-53804.web.app';

function newKeyPair() {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));
  return { privateKey, point: spki.subarray(-65), pointB64u: base64urlEncode(spki.subarray(-65)) };
}

function signP1363(privateKey, message) {
  return nodeCrypto.sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' });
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
let logLines;

before(() => {
  app = initializeApp({ projectId: PROJECT_ID }, 'browser-extension-emulator-suite');
  db = getFirestore(app);
});

after(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  clockMs = NOW;
  logLines = [];
  const collectLog = {
    info: (event, fields) => logLines.push({ level: 'info', event, ...fields }),
    warn: (event, fields) => logLines.push({ level: 'warn', event, ...fields }),
    error: (event, fields) => logLines.push({ level: 'error', event, ...fields }),
  };
  for (const collection of [...Object.values(COL), 'pairings', 'users', 'deletionJobs', 'categorySharingConsent']) {
    await db.recursiveDelete(db.collection(collection));
  }
  for (const uid of [UID_OWNER, UID_PARTNER, UID_OTHER]) {
    await db.doc(`users/${uid}`).set({ status: 'ACTIVE' });
  }
  handle = createBrowserApiHandler({
    db,
    authAdmin: fakeAuthAdmin(),
    controlKey,
    ticketKeys,
    chromiumExtensionIds: new Set([CHROMIUM_ID]),
    publicBaseUrl: PUBLIC_BASE_URL,
    now: () => clockMs,
    log: collectLog,
  });
});

function fakeAuthAdmin() {
  return {
    async verifyIdToken(token) {
      const nowSec = Math.floor(clockMs / 1000);
      if (token === 'owner-token') return { uid: UID_OWNER, auth_time: nowSec - 5 };
      if (token === 'owner-token-stale') return { uid: UID_OWNER, auth_time: nowSec - 3600 };
      if (token === 'partner-token') return { uid: UID_PARTNER, auth_time: nowSec - 5 };
      if (token === 'other-token') return { uid: UID_OTHER, auth_time: nowSec - 5 };
      throw new Error('invalid token');
    },
  };
}

function send(method, path, { headers = {}, body, rawBody, query, sourceIp = IP } = {}) {
  const h = { ...headers };
  let buf;
  if (rawBody !== undefined) {
    buf = rawBody;
    if (buf.length > 0 && h['content-type'] === undefined) h['content-type'] = 'application/json';
  } else if (body !== undefined) {
    buf = Buffer.from(canonicalize(body), 'utf8');
    if (h['content-type'] === undefined) h['content-type'] = 'application/json';
  } else {
    buf = Buffer.alloc(0);
  }
  return handle({ method, path, query: query || {}, headers: h, rawBody: buf, sourceIp });
}

function jsonOf(res) {
  return JSON.parse(res.body.toString('utf8'));
}

function assertError(res, status, code, correlationId) {
  assert.strictEqual(res.status, status, `expected ${status} ${code}, got ${res.status}: ${res.body.toString()}`);
  const parsed = jsonOf(res);
  assert.deepStrictEqual(Object.keys(parsed), ['error']);
  assert.deepStrictEqual(Object.keys(parsed.error).sort(), ['code', 'correlationId', 'message', 'retryable']);
  assert.strictEqual(parsed.error.code, code);
  assert.strictEqual(parsed.error.retryable, status === 429 || status === 503);
  assert.ok(typeof parsed.error.message === 'string' && parsed.error.message.length > 0);
  if (correlationId !== undefined) assert.strictEqual(parsed.error.correlationId, correlationId);
  return parsed.error;
}

function androidHeaders(token, requestId) {
  return { authorization: `Bearer ${token}`, 'x-mx-request-id': requestId };
}

function deviceHeaders(deviceId, requestId, ticket, signature) {
  const headers = {
    'x-mx-device-id': deviceId,
    'x-mx-request-id': requestId,
    'content-type': 'application/json',
  };
  if (ticket !== undefined) headers['x-mx-request-ticket'] = ticket;
  if (signature !== undefined) headers['x-mx-device-signature'] = signature;
  return headers;
}

function verifyTimeProof(proof, deviceId, requestId, serverTimeMs) {
  const { signature, ...unsigned } = proof;
  assert.strictEqual(unsigned.protocol, TIME_PROOF_PROTOCOL);
  assert.strictEqual(unsigned.deviceId, deviceId);
  assert.strictEqual(unsigned.requestId, requestId);
  assert.strictEqual(unsigned.serverTimeMs, serverTimeMs);
  assert.strictEqual(unsigned.controlKeyId, controlKey.keyId);
  assert.strictEqual(
    verifyP256P1363(controlKey.point, Buffer.from(canonicalize(unsigned), 'utf8'), base64urlDecode(signature)),
    true,
  );
}

function verifyReceipt(receipt, expected) {
  const { signature, ...unsigned } = receipt;
  assert.strictEqual(unsigned.protocol, RECEIPT_PROTOCOL);
  assert.strictEqual(unsigned.controlKeyId, controlKey.keyId);
  for (const key of Object.keys(expected)) {
    assert.deepStrictEqual(unsigned[key], expected[key], `receipt field ${key}`);
  }
  assert.strictEqual(
    verifyP256P1363(controlKey.point, Buffer.from(canonicalize(unsigned), 'utf8'), base64urlDecode(signature)),
    true,
  );
}

// --- flow helpers -------------------------------------------------------------------------

async function registerKey({
  token = 'owner-token', accountUid = UID_OWNER, keyId = 'android-policy-key-1',
  policyEpoch = nodeCrypto.randomUUID(), keyPair = newKeyPair(), requestId = nodeCrypto.randomUUID(),
  proofKey = null, proofSignature = null,
} = {}) {
  const signature = proofSignature || base64urlEncode(signP1363(
    (proofKey || keyPair).privateKey,
    keyRegisterSigningMessage({
      accountUid, keyId, policyEpoch, algorithm: 'ES256-P256', publicKey: keyPair.pointB64u, requestId,
    }),
  ));
  const body = {
    keyId, policyEpoch, algorithm: 'ES256-P256', publicKey: keyPair.pointB64u,
    proofSignature: signature, requestId,
  };
  const res = await send('POST', '/api/v1/android/browser-policy-key', {
    headers: androidHeaders(token, requestId),
    body,
  });
  return { keyId, policyEpoch, keyPair, requestId, body, res };
}

function buildEnvelope({
  accountUid = UID_OWNER, deviceId, policyEpoch, androidPolicyKeyId, revision = '1',
  issuedAtUtc = '2026-12-27T09:00:00Z', ciphertext,
} = {}) {
  const header = {
    protocol: 'myexodus-browser-v1',
    accountUid,
    deviceId,
    policyEpoch,
    revision,
    schemaVersion: 1,
    issuedAtUtc,
    androidPolicyKeyId,
    ephemeralEcdhPublicKey: newKeyPair().pointB64u,
    nonce: base64urlEncode(nodeCrypto.randomBytes(12)),
  };
  const envelope = { header, ciphertext: ciphertext || base64urlEncode(nodeCrypto.randomBytes(48)) };
  const digest = sha256Hex(Buffer.from(canonicalize(envelope), 'utf8'));
  return { envelope, digest };
}

async function createSession({ browserSigning = newKeyPair(), browserFamily = 'chromium', bodyOverrides = {} } = {}) {
  const ecdh = newKeyPair();
  const requestId = nodeCrypto.randomUUID();
  const body = {
    protocolVersion: 'myexodus-browser-v1',
    browserFamily,
    browserVersion: '150.0.0.0',
    browserLabel: 'Chrome on Mac',
    browserEcdhPublicKey: ecdh.pointB64u,
    browserSigningPublicKey: browserSigning.pointB64u,
    ...bodyOverrides,
  };
  const res = await send('POST', '/api/v1/browser/pairing-sessions', {
    headers: { 'x-mx-request-id': requestId },
    body,
  });
  return { res, body, requestId, ecdh, browserSigning };
}

function approveBody({ deviceId, registration, envelopePair, requestId, sasConfirmed = true, overrides = {} }) {
  return {
    deviceId,
    androidPolicyKeyId: registration.keyId,
    androidPolicyPublicKey: registration.keyPair.pointB64u,
    policyEpoch: registration.policyEpoch,
    sasConfirmed,
    initialPolicyEnvelope: envelopePair.envelope,
    initialPolicyDigest: envelopePair.digest,
    requestId,
    ...overrides,
  };
}

function completeProof({ signingKey, sessionId, deviceId, sasTranscript, requestId, serverNonce }) {
  const transcriptDigest = sha256Hex(Buffer.from(canonicalize(sasTranscript), 'utf8'));
  const message = pairCompleteSigningMessage(sessionId, deviceId, transcriptDigest, requestId, serverNonce);
  return base64urlEncode(signP1363(signingKey.privateKey, Buffer.from(message, 'utf8')));
}

async function pairDevice(registration, { browserSigning = newKeyPair() } = {}) {
  const session = await createSession({ browserSigning });
  assert.strictEqual(session.res.status, 201, `pairing create failed: ${session.res.body}`);
  const created = jsonOf(session.res);
  const envelopePair = buildEnvelope({
    deviceId: created.deviceId,
    policyEpoch: registration.policyEpoch,
    androidPolicyKeyId: registration.keyId,
  });
  const approveRequestId = nodeCrypto.randomUUID();
  const approveRes = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', approveRequestId),
    body: approveBody({ deviceId: created.deviceId, registration, envelopePair, requestId: approveRequestId }),
  });
  assert.strictEqual(approveRes.status, 200, `pairing approve failed: ${approveRes.body}`);
  const pollRes = await send('GET', `/api/v1/browser/pairing-sessions/${created.sessionId}`, {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), 'x-mx-pairing-capability': created.pairingCapability },
  });
  assert.strictEqual(pollRes.status, 200, `pairing poll failed: ${pollRes.body}`);
  const polled = jsonOf(pollRes);
  const completeRequestId = nodeCrypto.randomUUID();
  const completeRes = await send('POST', `/api/v1/browser/pairing-sessions/${created.sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': created.pairingCapability, 'x-mx-request-id': completeRequestId },
    body: {
      requestId: completeRequestId,
      sasConfirmed: true,
      deviceProof: completeProof({
        signingKey: browserSigning,
        sessionId: created.sessionId,
        deviceId: created.deviceId,
        sasTranscript: polled.sasTranscript,
        requestId: completeRequestId,
        serverNonce: created.serverNonce,
      }),
    },
  });
  assert.strictEqual(completeRes.status, 201, `pairing complete failed: ${completeRes.body}`);
  return {
    registration,
    created,
    sessionId: created.sessionId,
    deviceId: created.deviceId,
    browserSigning,
    ecdh: session.ecdh,
    envelopePair,
    polled,
    completeRequestId,
    completeResponse: jsonOf(completeRes),
  };
}

async function pairedDevice(options = {}) {
  const registration = await registerKey(options.registration || {});
  assert.strictEqual(registration.res.status, 200, `key register failed: ${registration.res.body}`);
  return pairDevice(registration, options);
}

function syncBodyOf(overrides = {}) {
  return {
    lastPolicyEpoch: null,
    lastPolicyRevision: null,
    activeDatasetVersion: null,
    activeRuleDigest: null,
    activeRuleCount: 0,
    browserVersion: '150.0.0.0',
    extensionVersion: '1.0.0',
    hostAccess: 'all_sites',
    privateWindowCoverage: 'covered',
    enforcement: 'active',
    ...overrides,
  };
}

async function challengeFor({
  deviceId, signingKey, method, path, body, scope = 'normal',
  requestId = nodeCrypto.randomUUID(), clientNonce, challengeSignature,
}) {
  const rawBody = body === undefined ? Buffer.alloc(0) : Buffer.from(canonicalize(body), 'utf8');
  const bodySha256 = sha256Hex(rawBody);
  const challengeBody = {
    method, path, requestId, bodySha256, scope,
    clientNonce: clientNonce || base64urlEncode(nodeCrypto.randomBytes(32)),
  };
  const challengePath = `/api/v1/browser/devices/${deviceId}/challenge`;
  const bodyJcsHash = sha256Hex(Buffer.from(canonicalize(challengeBody), 'utf8'));
  const signature = challengeSignature || base64urlEncode(signP1363(
    signingKey.privateKey,
    Buffer.from(challengeSigningMessage(deviceId, bodyJcsHash, requestId), 'utf8'),
  ));
  const res = await send('POST', challengePath, {
    headers: {
      'x-mx-device-id': deviceId,
      'x-mx-request-id': requestId,
      'x-mx-challenge-signature': signature,
    },
    body: challengeBody,
  });
  return { res, requestId, rawBody, bodySha256, challengeBody };
}

async function deviceRequest({
  deviceId, signingKey, method, path, body, query, scope = 'normal',
  requestId = nodeCrypto.randomUUID(),
}) {
  const challenge = await challengeFor({ deviceId, signingKey, method, path, body, scope, requestId });
  if (challenge.res.status !== 200) return { challengeRes: challenge.res, requestId };
  const ticket = jsonOf(challenge.res).ticket;
  const cp = canonicalPath(path, query || {});
  const message = requestSigningMessage(method, cp, challenge.bodySha256, deviceId, requestId, ticket);
  const signature = base64urlEncode(signP1363(signingKey.privateKey, Buffer.from(message, 'utf8')));
  const res = await send(method, path, {
    headers: deviceHeaders(deviceId, requestId, ticket, signature),
    rawBody: challenge.rawBody,
    query,
  });
  return { challengeRes: challenge.res, res, requestId, ticket, challengeBody: challenge.challengeBody };
}

// --- pairing -----------------------------------------------------------------------------

test('pairing: create → poll → approve → complete provisions the device, policy and signed time proof; no nonce collections', async () => {
  const registration = await registerKey();
  assert.strictEqual(registration.res.status, 200);
  const reg = jsonOf(registration.res);
  assert.deepStrictEqual(reg, {
    keyId: registration.keyId,
    policyEpoch: registration.policyEpoch,
    status: 'registered',
    registeredAtServerMs: NOW,
  });
  const accountSnap = await db.doc(`${COL.accounts}/${UID_OWNER}`).get();
  assert.strictEqual(accountSnap.get('policyEpoch'), registration.policyEpoch);
  assert.strictEqual(accountSnap.get('policyPublicKey'), registration.keyPair.pointB64u);
  const idemSnap = await db.doc(`${COL.idempotency}/${idempotencyDocId(UID_OWNER, registration.requestId)}`).get();
  assert.strictEqual(idemSnap.get('method'), 'POST');
  assert.strictEqual(idemSnap.get('path'), '/api/v1/android/browser-policy-key');
  assert.strictEqual(idemSnap.get('status'), 200);
  assert.strictEqual(idemSnap.get('createdAtServerMs'), NOW);
  assert.strictEqual(idemSnap.get('expiresAtServerMs'), NOW + IDEMPOTENCY_RETENTION_MS);

  const ecdh = newKeyPair();
  const browserSigning = newKeyPair();
  const createRequestId = nodeCrypto.randomUUID();
  const createRes = await send('POST', '/api/v1/browser/pairing-sessions', {
    headers: { origin: FIREFOX_ORIGIN, 'x-mx-request-id': createRequestId },
    body: {
      protocolVersion: 'myexodus-browser-v1',
      browserFamily: 'chromium',
      browserVersion: '150.0.0.0',
      browserLabel: 'Chrome on Mac',
      browserEcdhPublicKey: ecdh.pointB64u,
      browserSigningPublicKey: browserSigning.pointB64u,
    },
  });
  assert.strictEqual(createRes.status, 201);
  assert.strictEqual(createRes.headers['access-control-allow-origin'], FIREFOX_ORIGIN);
  assert.strictEqual(createRes.headers['vary'], 'Origin');
  assert.strictEqual(createRes.headers['cache-control'], 'no-store');
  assert.strictEqual(createRes.headers['content-type'], 'application/json; charset=utf-8');
  const created = jsonOf(createRes);
  assert.match(created.sessionId, /^[A-Za-z0-9_-]{32}$/);
  assert.match(created.pairingCapability, /^[A-Za-z0-9_-]{43}$/);
  assert.match(created.deviceId, /^[0-9a-f-]{36}$/);
  assert.strictEqual(created.expiresAtServerMs, NOW + 5 * 60 * 1000);
  assert.strictEqual(created.serverTimeMs, NOW);
  verifyTimeProof(created.serverTimeProof, created.deviceId, createRequestId, NOW);

  const sessionSnap = await db.doc(`${COL.pairingSessions}/${created.sessionId}`).get();
  assert.strictEqual(sessionSnap.get('state'), 'waiting_for_android');
  assert.strictEqual(sessionSnap.get('capabilityHash'), sha256Hex(Buffer.from(created.pairingCapability, 'utf8')));
  assert.strictEqual(sessionSnap.get('deviceId'), created.deviceId);
  assert.strictEqual(sessionSnap.get('serverNonce'), created.serverNonce);

  const pollWaiting = await send('GET', `/api/v1/browser/pairing-sessions/${created.sessionId}`, {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), 'x-mx-pairing-capability': created.pairingCapability },
  });
  assert.strictEqual(pollWaiting.status, 200);
  const waiting = jsonOf(pollWaiting);
  assert.strictEqual(waiting.state, 'waiting_for_android');
  assert.strictEqual(waiting.deviceId, created.deviceId);
  assert.strictEqual(waiting.androidPolicyKeyId, null);
  assert.strictEqual(waiting.androidPolicyPublicKey, null);
  assert.strictEqual(waiting.policyEpoch, null);
  assert.strictEqual(waiting.initialPolicyRevision, null);
  assert.strictEqual(waiting.initialPolicyDigest, null);
  assert.strictEqual(waiting.sasTranscript, null);
  assert.strictEqual(waiting.initialPolicyEnvelope, null);

  const envelopePair = buildEnvelope({
    deviceId: created.deviceId,
    policyEpoch: registration.policyEpoch,
    androidPolicyKeyId: registration.keyId,
  });
  const approveRequestId = nodeCrypto.randomUUID();
  const approveRes = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', approveRequestId),
    body: approveBody({
      deviceId: created.deviceId, registration, envelopePair, requestId: approveRequestId,
    }),
  });
  assert.strictEqual(approveRes.status, 200, approveRes.body.toString());
  assert.deepStrictEqual(jsonOf(approveRes), {
    sessionId: created.sessionId,
    state: 'approved',
    deviceId: created.deviceId,
    approvedAtServerMs: NOW,
  });

  const pollRequestId = nodeCrypto.randomUUID();
  const pollApprovedRes = await send('GET', `/api/v1/browser/pairing-sessions/${created.sessionId}`, {
    headers: { 'x-mx-request-id': pollRequestId, 'x-mx-pairing-capability': created.pairingCapability },
  });
  assert.strictEqual(pollApprovedRes.status, 200);
  const polled = jsonOf(pollApprovedRes);
  assert.strictEqual(polled.state, 'approved');
  assert.strictEqual(polled.androidPolicyKeyId, registration.keyId);
  assert.strictEqual(polled.androidPolicyPublicKey, registration.keyPair.pointB64u);
  assert.strictEqual(polled.policyEpoch, registration.policyEpoch);
  assert.strictEqual(polled.initialPolicyRevision, '1');
  assert.strictEqual(polled.initialPolicyDigest, envelopePair.digest);
  assert.deepStrictEqual(polled.initialPolicyEnvelope, envelopePair.envelope);
  assert.strictEqual(polled.sasTranscript.sessionId, created.sessionId);
  assert.strictEqual(polled.sasTranscript.serverNonce, created.serverNonce);
  assert.strictEqual(polled.sasTranscript.accountUid, UID_OWNER);
  assert.strictEqual(polled.sasTranscript.deviceId, created.deviceId);
  assert.strictEqual(polled.sasTranscript.initialPolicyRevision, '1');
  verifyTimeProof(polled.serverTimeProof, created.deviceId, pollRequestId, NOW);

  const completeRequestId = nodeCrypto.randomUUID();
  const completeRes = await send('POST', `/api/v1/browser/pairing-sessions/${created.sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': created.pairingCapability, 'x-mx-request-id': completeRequestId },
    body: {
      requestId: completeRequestId,
      sasConfirmed: true,
      deviceProof: completeProof({
        signingKey: browserSigning,
        sessionId: created.sessionId,
        deviceId: created.deviceId,
        sasTranscript: polled.sasTranscript,
        requestId: completeRequestId,
        serverNonce: created.serverNonce,
      }),
    },
  });
  assert.strictEqual(completeRes.status, 201, completeRes.body.toString());
  const completed = jsonOf(completeRes);
  assert.strictEqual(completed.deviceId, created.deviceId);
  assert.strictEqual(completed.state, 'paired');
  assert.strictEqual(completed.policyEpoch, registration.policyEpoch);
  assert.strictEqual(completed.androidPolicyKeyId, registration.keyId);
  assert.strictEqual(completed.completedAtServerMs, NOW);
  assert.strictEqual(completed.serverTimeMs, NOW);
  verifyTimeProof(completed.serverTimeProof, created.deviceId, completeRequestId, NOW);

  const deviceSnap = await db.doc(`${COL.devices}/${created.deviceId}`).get();
  assert.strictEqual(deviceSnap.get('deviceStatus'), 'paired');
  assert.strictEqual(deviceSnap.get('accountUid'), UID_OWNER);
  assert.strictEqual(deviceSnap.get('policyEpoch'), registration.policyEpoch);
  assert.strictEqual(deviceSnap.get('androidPolicyKeyId'), registration.keyId);
  assert.strictEqual(deviceSnap.get('androidPolicyPublicKey'), registration.keyPair.pointB64u);
  assert.strictEqual(deviceSnap.get('browserEcdhPublicKey'), ecdh.pointB64u);
  assert.strictEqual(deviceSnap.get('browserSigningPublicKey'), browserSigning.pointB64u);
  assert.strictEqual(deviceSnap.get('activePolicyRevision'), '1');
  assert.strictEqual(deviceSnap.get('acknowledgedPolicyRevision'), null);
  assert.strictEqual(deviceSnap.get('acknowledgedDatasetVersion'), null);
  assert.strictEqual(deviceSnap.get('hostAccess'), 'unknown');
  assert.strictEqual(deviceSnap.get('enforcement'), 'unknown');
  assert.strictEqual(deviceSnap.get('privateWindowCoverage'), 'unknown');
  assert.strictEqual(deviceSnap.get('lastSeenAtServerMs'), null);
  assert.strictEqual(deviceSnap.get('uninstallCapability'), null);
  assert.strictEqual(deviceSnap.get('revocation'), null);
  assert.strictEqual(deviceSnap.get('pairingSessionId'), created.sessionId);
  const policySnap = await db.doc(`${COL.devicePolicies}/${created.deviceId}`).get();
  assert.deepStrictEqual(policySnap.get('envelope'), envelopePair.envelope);
  assert.strictEqual(policySnap.get('policyEpoch'), registration.policyEpoch);
  assert.strictEqual(policySnap.get('policyRevision'), '1');
  assert.strictEqual(policySnap.get('issuedAtUtc'), '2026-12-27T09:00:00Z');

  // §4.11 / Step 3: no challenge-nonce collection and no per-poll durable nonce record.
  const collectionIds = (await db.listCollections()).map((c) => c.id).sort();
  assert.deepStrictEqual(collectionIds, [
    COL.accounts, COL.devicePolicies, COL.devices, COL.idempotency, COL.pairingSessions,
    COL.rateLimits, 'users',
  ].sort());
});

test('pairing: complete before approval is a state conflict; capability and session rules', async () => {
  const session = await createSession();
  const created = jsonOf(session.res);
  const completeRequestId = nodeCrypto.randomUUID();
  const earlyComplete = await send('POST', `/api/v1/browser/pairing-sessions/${created.sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': created.pairingCapability, 'x-mx-request-id': completeRequestId },
    body: {
      requestId: completeRequestId,
      sasConfirmed: true,
      deviceProof: base64urlEncode(nodeCrypto.randomBytes(64)),
    },
  });
  assertError(earlyComplete, 409, 'PAIRING_STATE_INVALID', completeRequestId);

  const noCapability = await send('GET', `/api/v1/browser/pairing-sessions/${created.sessionId}`, {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(noCapability, 401, 'PAIRING_CAPABILITY_INVALID');

  const wrongCapability = await send('GET', `/api/v1/browser/pairing-sessions/${created.sessionId}`, {
    headers: {
      'x-mx-request-id': nodeCrypto.randomUUID(),
      'x-mx-pairing-capability': base64urlEncode(nodeCrypto.randomBytes(32)),
    },
  });
  assertError(wrongCapability, 401, 'PAIRING_CAPABILITY_INVALID');

  const unknownSession = await send('GET', `/api/v1/browser/pairing-sessions/${base64urlEncode(nodeCrypto.randomBytes(24))}`, {
    headers: {
      'x-mx-request-id': nodeCrypto.randomUUID(),
      'x-mx-pairing-capability': base64urlEncode(nodeCrypto.randomBytes(32)),
    },
  });
  assertError(unknownSession, 404, 'NOT_FOUND');

  const malformedSessionId = await send('GET', '/api/v1/browser/pairing-sessions/not-a-session', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(malformedSessionId, 404, 'NOT_FOUND');

  const completeWrongCapability = await send('POST', `/api/v1/browser/pairing-sessions/${created.sessionId}/complete`, {
    headers: {
      'x-mx-pairing-capability': base64urlEncode(nodeCrypto.randomBytes(32)),
      'x-mx-request-id': nodeCrypto.randomUUID(),
    },
    body: {
      requestId: nodeCrypto.randomUUID(), sasConfirmed: true,
      deviceProof: base64urlEncode(nodeCrypto.randomBytes(64)),
    },
  });
  // body.requestId must equal the header requestId (strict global rule) — mismatch is 400.
  assertError(completeWrongCapability, 400, 'VALIDATION_FAILED');
});

test('pairing: create validation rejects protocol, family, unknown fields, bad points and long labels', async () => {
  const good = {
    protocolVersion: 'myexodus-browser-v1',
    browserFamily: 'firefox',
    browserVersion: '150.0.0.0',
    browserLabel: 'Firefox on Mac',
    browserEcdhPublicKey: newKeyPair().pointB64u,
    browserSigningPublicKey: newKeyPair().pointB64u,
  };
  const cases = [
    [{ ...good, protocolVersion: 'myexodus-browser-v2' }, 'VALIDATION_FAILED'],
    [{ ...good, browserFamily: 'safari' }, 'VALIDATION_FAILED'],
    [{ ...good, extra: true }, 'VALIDATION_FAILED'],
    [{ ...good, browserLabel: 'x'.repeat(81) }, 'VALIDATION_FAILED'],
    [{ ...good, browserEcdhPublicKey: base64urlEncode(Buffer.alloc(65, 0)) }, 'VALIDATION_FAILED'],
    [{ ...good, browserSigningPublicKey: base64urlEncode(nodeCrypto.randomBytes(64)) }, 'VALIDATION_FAILED'],
  ];
  for (const [body, code] of cases) {
    const requestId = nodeCrypto.randomUUID();
    const res = await send('POST', '/api/v1/browser/pairing-sessions', {
      headers: { 'x-mx-request-id': requestId },
      body,
    });
    assertError(res, 400, code, requestId);
  }
});

test('approve: SAS confirmation, envelope metadata, key conflicts and state re-entry rules', async () => {
  const registration = await registerKey();
  const session = await createSession();
  const created = jsonOf(session.res);
  const deviceId = created.deviceId;

  const envelopePair = buildEnvelope({
    deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });

  const unconfirmedReq = nodeCrypto.randomUUID();
  const unconfirmed = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', unconfirmedReq),
    body: approveBody({
      deviceId, registration, envelopePair, requestId: unconfirmedReq, sasConfirmed: false,
    }),
  });
  assertError(unconfirmed, 400, 'SAS_NOT_CONFIRMED', unconfirmedReq);

  const wrongKeyReq = nodeCrypto.randomUUID();
  const wrongKey = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', wrongKeyReq),
    body: approveBody({
      deviceId, registration, envelopePair, requestId: wrongKeyReq,
      overrides: { androidPolicyPublicKey: newKeyPair().pointB64u },
    }),
  });
  assertError(wrongKey, 409, 'POLICY_KEY_CONFLICT', wrongKeyReq);

  const wrongDeviceReq = nodeCrypto.randomUUID();
  const otherDeviceId = nodeCrypto.randomUUID();
  const otherDeviceEnvelope = buildEnvelope({
    deviceId: otherDeviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });
  const wrongDevice = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', wrongDeviceReq),
    body: approveBody({
      deviceId: otherDeviceId, registration, envelopePair: otherDeviceEnvelope, requestId: wrongDeviceReq,
    }),
  });
  assertError(wrongDevice, 400, 'VALIDATION_FAILED', wrongDeviceReq);

  const badHeaderReq = nodeCrypto.randomUUID();
  const badHeaderEnvelope = buildEnvelope({
    deviceId: otherDeviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });
  const badHeader = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', badHeaderReq),
    body: approveBody({
      deviceId, registration, envelopePair: badHeaderEnvelope, requestId: badHeaderReq,
    }),
  });
  assertError(badHeader, 422, 'POLICY_ENVELOPE_INVALID', badHeaderReq);

  const shortCipherReq = nodeCrypto.randomUUID();
  const shortEnvelope = buildEnvelope({
    deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
    ciphertext: base64urlEncode(Buffer.alloc(8)),
  });
  const shortCipher = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', shortCipherReq),
    body: approveBody({ deviceId, registration, envelopePair: shortEnvelope, requestId: shortCipherReq }),
  });
  assertError(shortCipher, 422, 'POLICY_ENVELOPE_INVALID', shortCipherReq);

  const extraEnvelopeReq = nodeCrypto.randomUUID();
  const extraEnvelope = {
    envelope: { ...envelopePair.envelope, extra: 'x' },
    digest: envelopePair.digest,
  };
  const extraEnvelopeRes = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', extraEnvelopeReq),
    body: approveBody({ deviceId, registration, envelopePair: extraEnvelope, requestId: extraEnvelopeReq }),
  });
  assertError(extraEnvelopeRes, 422, 'POLICY_ENVELOPE_INVALID', extraEnvelopeReq);

  const unknownSessionReq = nodeCrypto.randomUUID();
  const unknownSession = await send('POST', `/api/v1/android/browser-pairing-sessions/${base64urlEncode(nodeCrypto.randomBytes(24))}/approve`, {
    headers: androidHeaders('owner-token', unknownSessionReq),
    body: approveBody({ deviceId, registration, envelopePair, requestId: unknownSessionReq }),
  });
  assertError(unknownSession, 404, 'NOT_FOUND', unknownSessionReq);

  // Approve succeeds; re-approving identical data (fresh requestId) is idempotent.
  const okReq = nodeCrypto.randomUUID();
  const ok = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', okReq),
    body: approveBody({ deviceId, registration, envelopePair, requestId: okReq }),
  });
  assert.strictEqual(ok.status, 200, ok.body.toString());
  const okAgainReq = nodeCrypto.randomUUID();
  const okAgain = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', okAgainReq),
    body: approveBody({ deviceId, registration, envelopePair, requestId: okAgainReq }),
  });
  assert.strictEqual(okAgain.status, 200);
  assert.deepStrictEqual(jsonOf(okAgain), jsonOf(ok));

  const differentReq = nodeCrypto.randomUUID();
  const different = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', differentReq),
    body: approveBody({
      deviceId, registration, envelopePair, requestId: differentReq,
      overrides: { initialPolicyDigest: sha256Hex(Buffer.from('other-envelope', 'utf8')) },
    }),
  });
  assertError(different, 409, 'PAIRING_STATE_INVALID', differentReq);
});

test('pairing expiry: approve and complete refuse an expired session; poll reports expired', async () => {
  const registration = await registerKey();

  const lateSession = await createSession();
  const lateCreated = jsonOf(lateSession.res);
  const lateEnvelope = buildEnvelope({
    deviceId: lateCreated.deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });
  clockMs = NOW + 5 * 60 * 1000;
  const lateReq = nodeCrypto.randomUUID();
  const lateApprove = await send('POST', `/api/v1/android/browser-pairing-sessions/${lateCreated.sessionId}/approve`, {
    headers: androidHeaders('owner-token', lateReq),
    body: approveBody({
      deviceId: lateCreated.deviceId, registration, envelopePair: lateEnvelope, requestId: lateReq,
    }),
  });
  assertError(lateApprove, 409, 'PAIRING_EXPIRED', lateReq);

  clockMs = NOW;
  const session = await createSession();
  const created = jsonOf(session.res);
  const envelopePair = buildEnvelope({
    deviceId: created.deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });
  const approveReq = nodeCrypto.randomUUID();
  const approve = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', approveReq),
    body: approveBody({ deviceId: created.deviceId, registration, envelopePair, requestId: approveReq }),
  });
  assert.strictEqual(approve.status, 200);

  clockMs = NOW + 5 * 60 * 1000;
  const pollRes = await send('GET', `/api/v1/browser/pairing-sessions/${created.sessionId}`, {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), 'x-mx-pairing-capability': created.pairingCapability },
  });
  assert.strictEqual(pollRes.status, 200);
  const polled = jsonOf(pollRes);
  assert.strictEqual(polled.state, 'expired');
  assert.strictEqual(polled.androidPolicyKeyId, registration.keyId);

  const completeReq = nodeCrypto.randomUUID();
  const complete = await send('POST', `/api/v1/browser/pairing-sessions/${created.sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': created.pairingCapability, 'x-mx-request-id': completeReq },
    body: { requestId: completeReq, sasConfirmed: true, deviceProof: base64urlEncode(nodeCrypto.randomBytes(64)) },
  });
  assertError(complete, 409, 'PAIRING_EXPIRED', completeReq);
  const deviceSnap = await db.doc(`${COL.devices}/${created.deviceId}`).get();
  assert.strictEqual(deviceSnap.exists, false);
});

test('completion: same-requestId replay, second requestId consumed, five bad proofs cancel the session', async () => {
  const device = await pairedDevice();
  const { created, sessionId, deviceId, browserSigning, polled } = device;

  const replay = await send('POST', `/api/v1/browser/pairing-sessions/${sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': created.pairingCapability, 'x-mx-request-id': device.completeRequestId },
    body: {
      requestId: device.completeRequestId,
      sasConfirmed: true,
      deviceProof: completeProof({
        signingKey: browserSigning,
        sessionId,
        deviceId,
        sasTranscript: polled.sasTranscript,
        requestId: device.completeRequestId,
        serverNonce: created.serverNonce,
      }),
    },
  });
  assert.strictEqual(replay.status, 201, replay.body.toString());
  assert.deepStrictEqual(jsonOf(replay), device.completeResponse);

  const secondRequestId = nodeCrypto.randomUUID();
  const second = await send('POST', `/api/v1/browser/pairing-sessions/${sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': created.pairingCapability, 'x-mx-request-id': secondRequestId },
    body: {
      requestId: secondRequestId,
      sasConfirmed: true,
      deviceProof: completeProof({
        signingKey: browserSigning,
        sessionId,
        deviceId,
        sasTranscript: polled.sasTranscript,
        requestId: secondRequestId,
        serverNonce: created.serverNonce,
      }),
    },
  });
  assertError(second, 409, 'PAIRING_CONSUMED', secondRequestId);

  // 5 invalid proofs on a differently approved session cancel it.
  const registration = await registerKey({
    policyEpoch: nodeCrypto.randomUUID(), keyId: 'android-policy-key-2',
  });
  assert.strictEqual(registration.res.status, 200);
  const cancelSession = await createSession();
  const cancelCreated = jsonOf(cancelSession.res);
  const cancelEnvelope = buildEnvelope({
    deviceId: cancelCreated.deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });
  const approveReq = nodeCrypto.randomUUID();
  const approve = await send('POST', `/api/v1/android/browser-pairing-sessions/${cancelCreated.sessionId}/approve`, {
    headers: androidHeaders('owner-token', approveReq),
    body: approveBody({
      deviceId: cancelCreated.deviceId, registration, envelopePair: cancelEnvelope, requestId: approveReq,
    }),
  });
  // The account epoch rotated with the fresh registration; this approval still matches.
  assert.strictEqual(approve.status, 200, approve.body.toString());
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const reqId = nodeCrypto.randomUUID();
    const res = await send('POST', `/api/v1/browser/pairing-sessions/${cancelCreated.sessionId}/complete`, {
      headers: {
        'x-mx-pairing-capability': cancelCreated.pairingCapability, 'x-mx-request-id': reqId,
      },
      body: {
        requestId: reqId, sasConfirmed: true,
        deviceProof: base64urlEncode(nodeCrypto.randomBytes(64)),
      },
    });
    assertError(res, 401, 'DEVICE_PROOF_INVALID', reqId);
    const snap = await db.doc(`${COL.pairingSessions}/${cancelCreated.sessionId}`).get();
    assert.strictEqual(snap.get('invalidAttempts'), attempt);
    assert.strictEqual(snap.get('state'), 'approved');
  }
  const fifth = await send('POST', `/api/v1/browser/pairing-sessions/${cancelCreated.sessionId}/complete`, {
    headers: {
      'x-mx-pairing-capability': cancelCreated.pairingCapability, 'x-mx-request-id': nodeCrypto.randomUUID(),
    },
    body: {
      requestId: nodeCrypto.randomUUID(), sasConfirmed: true,
      deviceProof: base64urlEncode(nodeCrypto.randomBytes(64)),
    },
  });
  // The last body requestId deliberately differs from the header; the global rule rejects it first.
  assertError(fifth, 400, 'VALIDATION_FAILED');
  const fifthReqId = nodeCrypto.randomUUID();
  const fifthRetry = await send('POST', `/api/v1/browser/pairing-sessions/${cancelCreated.sessionId}/complete`, {
    headers: { 'x-mx-pairing-capability': cancelCreated.pairingCapability, 'x-mx-request-id': fifthReqId },
    body: {
      requestId: fifthReqId, sasConfirmed: true,
      deviceProof: base64urlEncode(nodeCrypto.randomBytes(64)),
    },
  });
  assertError(fifthRetry, 401, 'DEVICE_PROOF_INVALID', fifthReqId);
  const cancelled = await db.doc(`${COL.pairingSessions}/${cancelCreated.sessionId}`).get();
  assert.strictEqual(cancelled.get('invalidAttempts'), 5);
  assert.strictEqual(cancelled.get('state'), 'cancelled');
  assert.strictEqual(cancelled.get('cancelReason'), 'too_many_invalid_attempts');
});

// --- policy key registration ---------------------------------------------------------------

test('policy key: idempotent re-register, replay, conflict, bad proof, validation and auth', async () => {
  const registration = await registerKey();
  assert.strictEqual(registration.res.status, 200);

  const again = await registerKey({
    keyId: registration.keyId, policyEpoch: registration.policyEpoch, keyPair: registration.keyPair,
  });
  assert.strictEqual(again.res.status, 200);
  assert.deepStrictEqual(jsonOf(again.res), {
    keyId: registration.keyId,
    policyEpoch: registration.policyEpoch,
    status: 'already_registered',
    registeredAtServerMs: NOW,
  });

  // Idempotent replay is byte-identical: ECDSA proof is randomized, so re-signing the same
  // logical request yields a different raw body and is rejected as a body conflict (plan §12).
  const replay = await registerKey({
    keyId: registration.keyId, policyEpoch: registration.policyEpoch,
    keyPair: registration.keyPair, requestId: registration.requestId,
    proofSignature: registration.body.proofSignature,
  });
  assert.strictEqual(replay.res.status, 200);
  assert.deepStrictEqual(jsonOf(replay.res), jsonOf(registration.res));

  const sameRequestNewBody = await registerKey({
    keyId: 'android-policy-key-2', policyEpoch: registration.policyEpoch,
    keyPair: registration.keyPair, requestId: registration.requestId,
  });
  assertError(sameRequestNewBody.res, 409, 'IDEMPOTENCY_CONFLICT', registration.requestId);

  const conflict = await registerKey({
    keyId: registration.keyId, policyEpoch: registration.policyEpoch, keyPair: newKeyPair(),
  });
  assertError(conflict.res, 409, 'POLICY_KEY_CONFLICT', conflict.requestId);

  const badProof = await registerKey({
    keyId: 'android-policy-key-3', policyEpoch: registration.policyEpoch,
    keyPair: newKeyPair(), proofKey: newKeyPair(),
  });
  assertError(badProof.res, 401, 'KEY_PROOF_INVALID', badProof.requestId);

  const badAlgorithmReq = nodeCrypto.randomUUID();
  const badAlgorithm = await send('POST', '/api/v1/android/browser-policy-key', {
    headers: androidHeaders('owner-token', badAlgorithmReq),
    body: {
      keyId: 'android-policy-key-4',
      policyEpoch: nodeCrypto.randomUUID(),
      algorithm: 'ES384-P256',
      publicKey: newKeyPair().pointB64u,
      proofSignature: base64urlEncode(nodeCrypto.randomBytes(64)),
      requestId: badAlgorithmReq,
    },
  });
  assertError(badAlgorithm, 400, 'VALIDATION_FAILED', badAlgorithmReq);

  const unauthenticatedReq = nodeCrypto.randomUUID();
  const unauthenticated = await send('POST', '/api/v1/android/browser-policy-key', {
    headers: { 'x-mx-request-id': unauthenticatedReq },
    body: {
      keyId: 'android-policy-key-4',
      policyEpoch: nodeCrypto.randomUUID(),
      algorithm: 'ES256-P256',
      publicKey: newKeyPair().pointB64u,
      proofSignature: base64urlEncode(nodeCrypto.randomBytes(64)),
      requestId: unauthenticatedReq,
    },
  });
  assertError(unauthenticated, 401, 'UNAUTHENTICATED', unauthenticatedReq);

  const badToken = await registerKey({ token: 'not-a-real-token' });
  assertError(badToken.res, 401, 'TOKEN_INVALID', badToken.requestId);
});

test('policy key: epoch rotation requires recent authentication and revokes paired devices with a signed receipt', async () => {
  const device = await pairedDevice();
  const { registration, deviceId } = device;
  const newEpoch = nodeCrypto.randomUUID();
  const rotatedKeyPair = newKeyPair();

  const stale = await registerKey({
    token: 'owner-token-stale', keyId: 'android-policy-key-rot', policyEpoch: newEpoch, keyPair: rotatedKeyPair,
  });
  assertError(stale.res, 403, 'REAUTH_REQUIRED', stale.requestId);
  const stillPaired = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(stillPaired.get('deviceStatus'), 'paired');
  assert.strictEqual((await db.doc(`${COL.accounts}/${UID_OWNER}`).get()).get('policyEpoch'), registration.policyEpoch);

  const fresh = await registerKey({
    token: 'owner-token', keyId: 'android-policy-key-rot', policyEpoch: newEpoch, keyPair: rotatedKeyPair,
  });
  assert.strictEqual(fresh.res.status, 200, fresh.res.body.toString());
  assert.strictEqual(jsonOf(fresh.res).status, 'registered');

  const revokedSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(revokedSnap.get('deviceStatus'), 'revoked');
  const revocation = revokedSnap.get('revocation');
  assert.strictEqual(revocation.reasonCode, 'android_key_epoch_rotated');
  assert.strictEqual(revocation.receiptId, revocation.receipt.receiptId);
  verifyReceipt(revocation.receipt, {
    receiptId: revocation.receiptId,
    deviceId,
    accountUid: UID_OWNER,
    policyEpoch: registration.policyEpoch,
    revokedAtServerMs: NOW,
    reasonCode: 'android_key_epoch_rotated',
  });
  assert.strictEqual(revokedSnap.get('pendingUnpairRequest'), null);
  const accountSnap = await db.doc(`${COL.accounts}/${UID_OWNER}`).get();
  assert.strictEqual(accountSnap.get('policyEpoch'), newEpoch);
  assert.strictEqual(accountSnap.get('policyKeyId'), 'android-policy-key-rot');
  assert.strictEqual(accountSnap.get('policyPublicKey'), rotatedKeyPair.pointB64u);
});

// --- Android device management routes ------------------------------------------------------

test('android auth failures: missing token, invalid token, deleting account, inactive profile', async () => {
  const noTokenReq = nodeCrypto.randomUUID();
  const noToken = await send('GET', '/api/v1/android/browser-devices', {
    headers: { 'x-mx-request-id': noTokenReq },
  });
  assertError(noToken, 401, 'UNAUTHENTICATED', noTokenReq);

  const badTokenReq = nodeCrypto.randomUUID();
  const badToken = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('nope', badTokenReq),
  });
  assertError(badToken, 401, 'TOKEN_INVALID', badTokenReq);

  await db.doc(`deletionJobs/${UID_OWNER}`).set({ state: 'PENDING' });
  const deletingReq = nodeCrypto.randomUUID();
  const deleting = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', deletingReq),
  });
  assertError(deleting, 403, 'ACCOUNT_DELETING', deletingReq);
  await db.doc(`deletionJobs/${UID_OWNER}`).delete();

  await db.doc(`users/${UID_OWNER}`).set({ status: 'SUSPENDED' });
  const inactiveReq = nodeCrypto.randomUUID();
  const inactive = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', inactiveReq),
  });
  assertError(inactive, 403, 'PROFILE_NOT_ACTIVE', inactiveReq);
});

test('device list: closed field projection, presence/freshness and opaque cursor pagination', async () => {
  const device = await pairedDevice();
  const { registration, deviceId } = device;

  const listReq = nodeCrypto.randomUUID();
  const listRes = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', listReq),
  });
  assert.strictEqual(listRes.status, 200);
  const listed = jsonOf(listRes);
  assert.strictEqual(listed.nextCursor, null);
  assert.strictEqual(listed.devices.length, 1);
  const item = listed.devices[0];
  assert.deepStrictEqual(Object.keys(item).sort(), [
    'deviceId', 'browserFamily', 'browserLabel', 'browserVersion', 'createdAtServerMs',
    'lastSeenAtServerMs', 'presence', 'policyFreshness', 'deviceStatus', 'policyEpoch',
    'activePolicyRevision', 'acknowledgedPolicyRevision', 'activeDatasetVersion',
    'acknowledgedDatasetVersion', 'hostAccess', 'enforcement', 'pendingUnpairRequestId',
    'uninstallSignalReceivedAtServerMs',
  ].sort());
  assert.strictEqual(item.deviceId, deviceId);
  assert.strictEqual(item.browserFamily, 'chromium');
  assert.strictEqual(item.browserLabel, 'Chrome on Mac');
  assert.strictEqual(item.browserVersion, '150.0.0.0');
  assert.strictEqual(item.createdAtServerMs, NOW);
  assert.strictEqual(item.lastSeenAtServerMs, null);
  assert.strictEqual(item.presence, 'not_recently_connected');
  assert.strictEqual(item.policyFreshness, 'stale');
  assert.strictEqual(item.deviceStatus, 'paired');
  assert.strictEqual(item.policyEpoch, registration.policyEpoch);
  assert.strictEqual(item.activePolicyRevision, '1');
  assert.strictEqual(item.acknowledgedPolicyRevision, null);
  assert.strictEqual(item.activeDatasetVersion, null);
  assert.strictEqual(item.acknowledgedDatasetVersion, null);
  assert.strictEqual(item.hostAccess, 'unknown');
  assert.strictEqual(item.enforcement, 'unknown');
  assert.strictEqual(item.pendingUnpairRequestId, null);
  assert.strictEqual(item.uninstallSignalReceivedAtServerMs, null);

  const sync = await deviceRequest({
    deviceId,
    signingKey: device.browserSigning,
    method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/sync`,
    body: syncBodyOf({ hostAccess: 'restricted', enforcement: 'partial' }),
  });
  assert.strictEqual(sync.res.status, 200, sync.res.body.toString());

  const afterSync = jsonOf(await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', nodeCrypto.randomUUID()),
  }));
  assert.strictEqual(afterSync.devices[0].lastSeenAtServerMs, NOW);
  assert.strictEqual(afterSync.devices[0].presence, 'active_recently_seen');
  assert.strictEqual(afterSync.devices[0].policyFreshness, 'current');
  assert.strictEqual(afterSync.devices[0].hostAccess, 'restricted');
  assert.strictEqual(afterSync.devices[0].enforcement, 'partial');

  const badCoverage = await deviceRequest({
    deviceId,
    signingKey: device.browserSigning,
    method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/sync`,
    body: syncBodyOf({ privateWindowCoverage: 'unsupported' }),
  });
  assertError(badCoverage.res, 400, 'VALIDATION_FAILED', badCoverage.requestId);

  clockMs = NOW + 24 * HOUR_MS + 1000;
  const staleList = jsonOf(await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', nodeCrypto.randomUUID()),
  }));
  assert.strictEqual(staleList.devices[0].presence, 'not_recently_connected');
  assert.strictEqual(staleList.devices[0].policyFreshness, 'stale');
});

test('device list pagination: 50 per page with stable order and cursor validation', async () => {
  const registration = await registerKey();
  const ids = [];
  for (let index = 0; index < 51; index += 1) {
    const deviceId = nodeCrypto.randomUUID();
    ids.push(deviceId);
    await db.doc(`${COL.devices}/${deviceId}`).set({
      deviceId,
      accountUid: UID_OWNER,
      browserFamily: 'firefox',
      browserLabel: `Firefox ${index}`,
      createdAtServerMs: NOW + index,
      deviceStatus: 'paired',
      policyEpoch: registration.policyEpoch,
    });
  }
  const page1 = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', nodeCrypto.randomUUID()),
  });
  assert.strictEqual(page1.status, 200);
  const first = jsonOf(page1);
  assert.strictEqual(first.devices.length, 50);
  assert.ok(typeof first.nextCursor === 'string' && first.nextCursor.length > 0);
  assert.strictEqual(first.devices[0].deviceId, ids[0]);
  assert.strictEqual(first.devices[49].deviceId, ids[49]);

  const page2 = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', nodeCrypto.randomUUID()),
    query: { cursor: first.nextCursor },
  });
  assert.strictEqual(page2.status, 200);
  const second = jsonOf(page2);
  assert.strictEqual(second.devices.length, 1);
  assert.strictEqual(second.devices[0].deviceId, ids[50]);
  assert.strictEqual(second.nextCursor, null);

  const badCursorReq = nodeCrypto.randomUUID();
  const badCursor = await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', badCursorReq),
    query: { cursor: 'not-a-cursor' },
  });
  assertError(badCursor, 400, 'VALIDATION_FAILED', badCursorReq);
});

test('publish policy: stores revisions, replays, rejects stale/conflicting/integrity/capacity', async () => {
  const device = await pairedDevice();
  const { registration, deviceId } = device;
  const epoch = registration.policyEpoch;

  const rev2 = buildEnvelope({
    deviceId, policyEpoch: epoch, androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const publishReq = nodeCrypto.randomUUID();
  const publishBody = {
    requestId: publishReq,
    policyEpoch: epoch,
    policyRevision: '2',
    issuedAtUtc: '2026-12-27T10:00:00Z',
    androidPolicyKeyId: registration.keyId,
    envelope: rev2.envelope,
  };
  const published = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', publishReq),
    body: publishBody,
  });
  assert.strictEqual(published.status, 200, published.body.toString());
  assert.deepStrictEqual(jsonOf(published), {
    deviceId,
    policyEpoch: epoch,
    policyRevision: '2',
    envelopeStored: true,
    requestId: publishReq,
  });
  const policySnap = await db.doc(`${COL.devicePolicies}/${deviceId}`).get();
  assert.strictEqual(policySnap.get('policyRevision'), '2');
  assert.deepStrictEqual(policySnap.get('envelope'), rev2.envelope);
  assert.strictEqual((await db.doc(`${COL.devices}/${deviceId}`).get()).get('activePolicyRevision'), '2');

  const replay = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', publishReq),
    body: publishBody,
  });
  assert.strictEqual(replay.status, 200);
  assert.deepStrictEqual(jsonOf(replay), jsonOf(published));

  const sameRevisionReq = nodeCrypto.randomUUID();
  const sameRevision = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', sameRevisionReq),
    body: { ...publishBody, requestId: sameRevisionReq },
  });
  assert.strictEqual(sameRevision.status, 200);
  assert.strictEqual(jsonOf(sameRevision).envelopeStored, true);

  const tamperedRevisionReq = nodeCrypto.randomUUID();
  const tamperedEnvelope = buildEnvelope({
    deviceId, policyEpoch: epoch, androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const tampered = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', tamperedRevisionReq),
    body: { ...publishBody, requestId: tamperedRevisionReq, envelope: tamperedEnvelope.envelope },
  });
  assertError(tampered, 409, 'POLICY_REVISION_INTEGRITY_CONFLICT', tamperedRevisionReq);

  const lowerReq = nodeCrypto.randomUUID();
  const rev1Envelope = buildEnvelope({
    deviceId, policyEpoch: epoch, androidPolicyKeyId: registration.keyId,
    revision: '1', issuedAtUtc: '2026-12-27T09:00:00Z',
  });
  const lower = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', lowerReq),
    body: {
      requestId: lowerReq,
      policyEpoch: epoch,
      policyRevision: '1',
      issuedAtUtc: '2026-12-27T09:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: rev1Envelope.envelope,
    },
  });
  assertError(lower, 409, 'POLICY_REVISION_CONFLICT', lowerReq);

  const mismatchReq = nodeCrypto.randomUUID();
  const mismatch = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', mismatchReq),
    body: { ...publishBody, requestId: mismatchReq, policyRevision: '3' },
  });
  assertError(mismatch, 422, 'POLICY_ENVELOPE_INVALID', mismatchReq);

  const idemConflictReq = nodeCrypto.randomUUID();
  const rev3 = buildEnvelope({
    deviceId, policyEpoch: epoch, androidPolicyKeyId: registration.keyId,
    revision: '3', issuedAtUtc: '2026-12-27T11:00:00Z',
  });
  const firstRev3 = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', idemConflictReq),
    body: {
      requestId: idemConflictReq,
      policyEpoch: epoch,
      policyRevision: '3',
      issuedAtUtc: '2026-12-27T11:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: rev3.envelope,
    },
  });
  assert.strictEqual(firstRev3.status, 200);
  const rev4 = buildEnvelope({
    deviceId, policyEpoch: epoch, androidPolicyKeyId: registration.keyId,
    revision: '4', issuedAtUtc: '2026-12-27T12:00:00Z',
  });
  const sameIdOtherBody = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', idemConflictReq),
    body: {
      requestId: idemConflictReq,
      policyEpoch: epoch,
      policyRevision: '4',
      issuedAtUtc: '2026-12-27T12:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: rev4.envelope,
    },
  });
  assertError(sameIdOtherBody, 409, 'IDEMPOTENCY_CONFLICT', idemConflictReq);

  const capacityReq = nodeCrypto.randomUUID();
  const bigEnvelope = buildEnvelope({
    deviceId, policyEpoch: epoch, androidPolicyKeyId: registration.keyId,
    revision: '5', issuedAtUtc: '2026-12-27T13:00:00Z',
    ciphertext: base64urlEncode(Buffer.alloc(512 * 1024 + 1, 7)),
  });
  const capacity = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', capacityReq),
    body: {
      requestId: capacityReq,
      policyEpoch: epoch,
      policyRevision: '5',
      issuedAtUtc: '2026-12-27T13:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: bigEnvelope.envelope,
    },
  });
  assertError(capacity, 422, 'POLICY_CAPACITY_EXCEEDED', capacityReq);
  assert.strictEqual((await db.doc(`${COL.devicePolicies}/${deviceId}`).get()).get('policyRevision'), '3');
});

test('publish policy: forbidden, unknown device, revoked device, key and epoch conflicts', async () => {
  const device = await pairedDevice();
  const { registration, deviceId } = device;

  const unknownDeviceId = nodeCrypto.randomUUID();
  const unknownEnvelope = buildEnvelope({
    deviceId: unknownDeviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const unknownReq = nodeCrypto.randomUUID();
  const unknown = await send('POST', `/api/v1/android/browser-devices/${unknownDeviceId}/policy`, {
    headers: androidHeaders('owner-token', unknownReq),
    body: {
      requestId: unknownReq,
      policyEpoch: registration.policyEpoch,
      policyRevision: '2',
      issuedAtUtc: '2026-12-27T10:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: unknownEnvelope.envelope,
    },
  });
  assertError(unknown, 404, 'NOT_FOUND', unknownReq);

  const otherEnvelope = buildEnvelope({
    accountUid: UID_OTHER, deviceId, policyEpoch: registration.policyEpoch,
    androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const otherReq = nodeCrypto.randomUUID();
  const forbidden = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('other-token', otherReq),
    body: {
      requestId: otherReq,
      policyEpoch: registration.policyEpoch,
      policyRevision: '2',
      issuedAtUtc: '2026-12-27T10:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: otherEnvelope.envelope,
    },
  });
  assertError(forbidden, 403, 'FORBIDDEN', otherReq);

  const wrongEpoch = nodeCrypto.randomUUID();
  const wrongEpochEnvelope = buildEnvelope({
    deviceId, policyEpoch: wrongEpoch, androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const keyConflictReq = nodeCrypto.randomUUID();
  const keyConflict = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', keyConflictReq),
    body: {
      requestId: keyConflictReq,
      policyEpoch: wrongEpoch,
      policyRevision: '2',
      issuedAtUtc: '2026-12-27T10:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: wrongEpochEnvelope.envelope,
    },
  });
  assertError(keyConflict, 409, 'POLICY_KEY_CONFLICT', keyConflictReq);

  // Seeded device from an older policy epoch (account epoch matches the request).
  const staleEpochDeviceId = nodeCrypto.randomUUID();
  await db.doc(`${COL.devices}/${staleEpochDeviceId}`).set({
    deviceId: staleEpochDeviceId,
    accountUid: UID_OWNER,
    browserFamily: 'chromium',
    browserLabel: 'old',
    deviceStatus: 'paired',
    policyEpoch: nodeCrypto.randomUUID(),
    createdAtServerMs: NOW,
  });
  const staleEpochEnvelope = buildEnvelope({
    deviceId: staleEpochDeviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const revisionConflictReq = nodeCrypto.randomUUID();
  const revisionConflict = await send('POST', `/api/v1/android/browser-devices/${staleEpochDeviceId}/policy`, {
    headers: androidHeaders('owner-token', revisionConflictReq),
    body: {
      requestId: revisionConflictReq,
      policyEpoch: registration.policyEpoch,
      policyRevision: '2',
      issuedAtUtc: '2026-12-27T10:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: staleEpochEnvelope.envelope,
    },
  });
  assertError(revisionConflict, 409, 'POLICY_REVISION_CONFLICT', revisionConflictReq);

  const revokeReq = nodeCrypto.randomUUID();
  const revoke = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('owner-token', revokeReq),
    body: { requestId: revokeReq, reasonCode: 'android_revoked' },
  });
  assert.strictEqual(revoke.status, 200);
  const revokedEnvelope = buildEnvelope({
    deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
    revision: '2', issuedAtUtc: '2026-12-27T10:00:00Z',
  });
  const revokedReq = nodeCrypto.randomUUID();
  const revoked = await send('POST', `/api/v1/android/browser-devices/${deviceId}/policy`, {
    headers: androidHeaders('owner-token', revokedReq),
    body: {
      requestId: revokedReq,
      policyEpoch: registration.policyEpoch,
      policyRevision: '2',
      issuedAtUtc: '2026-12-27T10:00:00Z',
      androidPolicyKeyId: registration.keyId,
      envelope: revokedEnvelope.envelope,
    },
  });
  assertError(revoked, 409, 'DEVICE_STATE_CONFLICT', revokedReq);
});

test('revoke: signed control receipt, idempotent alreadyRevoked, recovery reason mapping and authorization', async () => {
  const device = await pairedDevice();
  const { registration, deviceId } = device;

  const revokeReq = nodeCrypto.randomUUID();
  const revoke = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('owner-token', revokeReq),
    body: { requestId: revokeReq, reasonCode: 'android_revoked' },
  });
  assert.strictEqual(revoke.status, 200, revoke.body.toString());
  const revoked = jsonOf(revoke);
  assert.match(revoked.receiptId, /^[0-9a-f-]{36}$/);
  assert.deepStrictEqual(revoked, {
    deviceId,
    deviceStatus: 'revoked',
    receiptId: revoked.receiptId,
    revokedAtServerMs: NOW,
    alreadyRevoked: false,
  });
  const deviceSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(deviceSnap.get('deviceStatus'), 'revoked');
  assert.strictEqual(deviceSnap.get('pendingUnpairRequest'), null);
  verifyReceipt(deviceSnap.get('revocation').receipt, {
    receiptId: revoked.receiptId,
    deviceId,
    accountUid: UID_OWNER,
    policyEpoch: registration.policyEpoch,
    revokedAtServerMs: NOW,
    reasonCode: 'android_revoked',
  });

  const againReq = nodeCrypto.randomUUID();
  const again = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('owner-token', againReq),
    body: { requestId: againReq, reasonCode: 'android_revoked' },
  });
  assert.strictEqual(again.status, 200);
  assert.deepStrictEqual(jsonOf(again), {
    deviceId,
    deviceStatus: 'revoked',
    receiptId: revoked.receiptId,
    revokedAtServerMs: NOW,
    alreadyRevoked: true,
  });

  const forbiddenReq = nodeCrypto.randomUUID();
  const forbidden = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('other-token', forbiddenReq),
    body: { requestId: forbiddenReq, reasonCode: 'android_revoked' },
  });
  assertError(forbidden, 403, 'FORBIDDEN', forbiddenReq);

  const badReasonReq = nodeCrypto.randomUUID();
  const badReason = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('owner-token', badReasonReq),
    body: { requestId: badReasonReq, reasonCode: 'because' },
  });
  assertError(badReason, 400, 'VALIDATION_FAILED', badReasonReq);

  const unknownDeviceId = nodeCrypto.randomUUID();
  const unknownReq = nodeCrypto.randomUUID();
  const unknown = await send('POST', `/api/v1/android/browser-devices/${unknownDeviceId}/revoke`, {
    headers: androidHeaders('owner-token', unknownReq),
    body: { requestId: unknownReq, reasonCode: 'android_revoked' },
  });
  assertError(unknown, 404, 'NOT_FOUND', unknownReq);

  const second = await pairedDevice({
    registration: { keyId: registration.keyId, policyEpoch: registration.policyEpoch, keyPair: registration.keyPair },
  });
  const recoveryReq = nodeCrypto.randomUUID();
  const recovery = await send('POST', `/api/v1/android/browser-devices/${second.deviceId}/revoke`, {
    headers: androidHeaders('owner-token', recoveryReq),
    body: { requestId: recoveryReq, reasonCode: 'account_recovery' },
  });
  assert.strictEqual(recovery.status, 200);
  const recoveryBody = jsonOf(recovery);
  assert.strictEqual(recoveryBody.alreadyRevoked, false);
  const recoverySnap = await db.doc(`${COL.devices}/${second.deviceId}`).get();
  verifyReceipt(recoverySnap.get('revocation').receipt, {
    receiptId: recoveryBody.receiptId,
    deviceId: second.deviceId,
    accountUid: UID_OWNER,
    policyEpoch: registration.policyEpoch,
    revokedAtServerMs: NOW,
    reasonCode: 'android_key_epoch_rotated',
  });
});

test('unpair: browser request is pending, android deny clears it, a new request can be approved with a receipt', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const base = `/api/v1/browser/devices/${deviceId}`;

  const firstRequestId = nodeCrypto.randomUUID();
  const unpair = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/unpair-request`,
    requestId: firstRequestId,
    body: { requestId: firstRequestId, reasonCode: 'user_requested' },
  });
  assert.strictEqual(unpair.res.status, 200, unpair.res.body.toString());
  assert.deepStrictEqual(jsonOf(unpair.res), { status: 'pending_android_approval', requestId: firstRequestId });
  const pending = (await db.doc(`${COL.devices}/${deviceId}`).get()).get('pendingUnpairRequest');
  assert.match(pending.unpairRequestId, /^[0-9a-f-]{36}$/);
  assert.strictEqual(pending.requestId, firstRequestId);
  assert.strictEqual(pending.reasonCode, 'user_requested');
  assert.strictEqual(pending.requestedAtServerMs, NOW);

  const secondRequestId = nodeCrypto.randomUUID();
  const unpairAgain = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/unpair-request`,
    requestId: secondRequestId,
    body: { requestId: secondRequestId, reasonCode: 'user_requested' },
  });
  assert.strictEqual(unpairAgain.res.status, 200);
  const stillPending = (await db.doc(`${COL.devices}/${deviceId}`).get()).get('pendingUnpairRequest');
  assert.strictEqual(stillPending.unpairRequestId, pending.unpairRequestId);

  const listBefore = jsonOf(await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', nodeCrypto.randomUUID()),
  }));
  assert.strictEqual(listBefore.devices[0].pendingUnpairRequestId, pending.unpairRequestId);

  const denyReq = nodeCrypto.randomUUID();
  const deny = await send('POST', `/api/v1/android/browser-devices/${deviceId}/unpair-decision`, {
    headers: androidHeaders('owner-token', denyReq),
    body: { requestId: denyReq, unpairRequestId: pending.unpairRequestId, decision: 'deny' },
  });
  assert.strictEqual(deny.status, 200);
  assert.deepStrictEqual(jsonOf(deny), {
    deviceId,
    unpairRequestId: pending.unpairRequestId,
    decision: 'deny',
    deviceStatus: 'paired',
    receiptId: null,
  });
  const deniedSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(deniedSnap.get('pendingUnpairRequest'), null);
  assert.strictEqual(deniedSnap.get('deviceStatus'), 'paired');

  const staleReq = nodeCrypto.randomUUID();
  const staleDecision = await send('POST', `/api/v1/android/browser-devices/${deviceId}/unpair-decision`, {
    headers: androidHeaders('owner-token', staleReq),
    body: { requestId: staleReq, unpairRequestId: pending.unpairRequestId, decision: 'deny' },
  });
  assertError(staleDecision, 409, 'UNPAIR_REQUEST_INVALID', staleReq);

  const thirdRequestId = nodeCrypto.randomUUID();
  const unpairThird = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/unpair-request`,
    requestId: thirdRequestId,
    body: { requestId: thirdRequestId, reasonCode: 'user_requested' },
  });
  assert.strictEqual(unpairThird.res.status, 200);
  const freshPending = (await db.doc(`${COL.devices}/${deviceId}`).get()).get('pendingUnpairRequest');
  assert.notStrictEqual(freshPending.unpairRequestId, pending.unpairRequestId);

  const approveReq = nodeCrypto.randomUUID();
  const approve = await send('POST', `/api/v1/android/browser-devices/${deviceId}/unpair-decision`, {
    headers: androidHeaders('owner-token', approveReq),
    body: { requestId: approveReq, unpairRequestId: freshPending.unpairRequestId, decision: 'approve' },
  });
  assert.strictEqual(approve.status, 200, approve.body.toString());
  const approved = jsonOf(approve);
  assert.strictEqual(approved.decision, 'approve');
  assert.strictEqual(approved.deviceStatus, 'revoked');
  assert.strictEqual(approved.alreadyRevoked, false);
  assert.match(approved.receiptId, /^[0-9a-f-]{36}$/);
  const revokedSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(revokedSnap.get('deviceStatus'), 'revoked');
  assert.strictEqual(revokedSnap.get('pendingUnpairRequest'), null);
  verifyReceipt(revokedSnap.get('revocation').receipt, {
    receiptId: approved.receiptId,
    deviceId,
    accountUid: UID_OWNER,
    policyEpoch: device.registration.policyEpoch,
    revokedAtServerMs: NOW,
    reasonCode: 'approved_unpair',
  });

  const unknownReq = nodeCrypto.randomUUID();
  const unknownDecision = await send('POST', `/api/v1/android/browser-devices/${nodeCrypto.randomUUID()}/unpair-decision`, {
    headers: androidHeaders('owner-token', unknownReq),
    body: { requestId: unknownReq, unpairRequestId: nodeCrypto.randomUUID(), decision: 'approve' },
  });
  assertError(unknownDecision, 404, 'NOT_FOUND', unknownReq);
  const forbiddenReq = nodeCrypto.randomUUID();
  const forbiddenDecision = await send('POST', `/api/v1/android/browser-devices/${deviceId}/unpair-decision`, {
    headers: androidHeaders('other-token', forbiddenReq),
    body: { requestId: forbiddenReq, unpairRequestId: freshPending.unpairRequestId, decision: 'approve' },
  });
  assertError(forbiddenDecision, 403, 'FORBIDDEN', forbiddenReq);
  const badDecisionReq = nodeCrypto.randomUUID();
  const badDecision = await send('POST', `/api/v1/android/browser-devices/${deviceId}/unpair-decision`, {
    headers: androidHeaders('owner-token', badDecisionReq),
    body: { requestId: badDecisionReq, unpairRequestId: freshPending.unpairRequestId, decision: 'maybe' },
  });
  assertError(badDecision, 400, 'VALIDATION_FAILED', badDecisionReq);
});

// --- device routes: challenge, ticket, sync, ack ------------------------------------------

test('sync: challenge ticket, policy envelope, uninstall capability, signed server time; acked revision clears the envelope', async () => {
  const device = await pairedDevice();
  const { registration, deviceId, browserSigning, envelopePair } = device;

  const sync = await deviceRequest({
    deviceId,
    signingKey: browserSigning,
    method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/sync`,
    body: syncBodyOf(),
  });
  assert.strictEqual(sync.res.status, 200, sync.res.body.toString());
  const synced = jsonOf(sync.res);
  assert.strictEqual(synced.deviceId, deviceId);
  assert.deepStrictEqual(synced.policyEnvelope, envelopePair.envelope);
  assert.strictEqual(synced.datasetManifest, null);
  assert.strictEqual(synced.presence, 'accepted');
  assert.strictEqual(synced.policyFreshness, 'current');
  assert.strictEqual(synced.lastSuccessfulSyncAtServerMs, NOW);
  assert.strictEqual(synced.serverTimeMs, NOW);
  assert.strictEqual(synced.correlationId, sync.requestId);
  verifyTimeProof(synced.serverTimeProof, deviceId, sync.requestId, NOW);
  assert.ok(synced.uninstallSignalUrl.startsWith(`${PUBLIC_BASE_URL}/api/v1/browser/uninstall-signal/`));
  assert.strictEqual(synced.uninstallSignalExpiresAtServerMs, NOW + 90 * DAY_MS);
  const capability = synced.uninstallSignalUrl.split('/api/v1/browser/uninstall-signal/')[1];
  assert.strictEqual(base64urlDecode(capability).length, 24);
  const capabilityHash = sha256Hex(Buffer.from(capability, 'utf8'));

  const deviceSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(deviceSnap.get('browserVersion'), '150.0.0.0');
  assert.strictEqual(deviceSnap.get('extensionVersion'), '1.0.0');
  assert.strictEqual(deviceSnap.get('hostAccess'), 'all_sites');
  assert.strictEqual(deviceSnap.get('enforcement'), 'active');
  assert.strictEqual(deviceSnap.get('privateWindowCoverage'), 'covered');
  assert.strictEqual(deviceSnap.get('lastSeenAtServerMs'), NOW);
  assert.deepStrictEqual(deviceSnap.get('uninstallCapability'), {
    hash: capabilityHash,
    issuedAtServerMs: NOW,
    expiresAtServerMs: NOW + 90 * DAY_MS,
  });
  const capSnap = await db.doc(`${COL.uninstallCapabilities}/${capabilityHash}`).get();
  assert.strictEqual(capSnap.get('deviceId'), deviceId);
  assert.strictEqual(capSnap.get('accountUid'), UID_OWNER);
  assert.strictEqual(capSnap.get('createdAtServerMs'), NOW);
  assert.strictEqual(capSnap.get('expiresAtServerMs'), NOW + 90 * DAY_MS);
  assert.strictEqual(capSnap.get('consumedAtServerMs'), null);

  const caughtUp = await deviceRequest({
    deviceId,
    signingKey: browserSigning,
    method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/sync`,
    body: syncBodyOf({
      lastPolicyEpoch: registration.policyEpoch,
      lastPolicyRevision: '1',
      activeDatasetVersion: '1',
      activeRuleDigest: sha256Hex(Buffer.from('rules-v1', 'utf8')),
      activeRuleCount: 9,
    }),
  });
  assert.strictEqual(caughtUp.res.status, 200, caughtUp.res.body.toString());
  const caughtUpBody = jsonOf(caughtUp.res);
  assert.strictEqual(caughtUpBody.policyEnvelope, null);
  assert.strictEqual(caughtUpBody.uninstallSignalUrl, null);
  assert.strictEqual(caughtUpBody.uninstallSignalExpiresAtServerMs, null);
  const caughtUpSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(caughtUpSnap.get('activeDatasetVersion'), '1');
  assert.strictEqual(caughtUpSnap.get('activeRuleCount'), 9);
  assert.strictEqual(caughtUpSnap.get('lastSeenAtServerMs'), NOW);
});

test('sync: last-seen write coalesces hourly while presence cache updates; capability rotates under 14 days', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const syncPath = `/api/v1/browser/devices/${deviceId}/sync`;
  const first = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assert.strictEqual(first.res.status, 200, first.res.body.toString());
  const firstCapabilityHash = (await db.doc(`${COL.devices}/${deviceId}`).get())
    .get('uninstallCapability').hash;

  clockMs = NOW + 10 * 60 * 1000;
  const second = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assert.strictEqual(second.res.status, 200, second.res.body.toString());
  assert.strictEqual(jsonOf(second.res).uninstallSignalUrl, null);
  const snap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(snap.get('lastSeenAtServerMs'), NOW);
  const list = jsonOf(await send('GET', '/api/v1/android/browser-devices', {
    headers: androidHeaders('owner-token', nodeCrypto.randomUUID()),
  }));
  assert.strictEqual(list.devices[0].lastSeenAtServerMs, clockMs);
  assert.strictEqual(list.devices[0].presence, 'active_recently_seen');

  clockMs = NOW + 77 * DAY_MS;
  const rotated = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assert.strictEqual(rotated.res.status, 200, rotated.res.body.toString());
  const rotatedBody = jsonOf(rotated.res);
  assert.ok(rotatedBody.uninstallSignalUrl.startsWith(`${PUBLIC_BASE_URL}/api/v1/browser/uninstall-signal/`));
  const newCapability = rotatedBody.uninstallSignalUrl.split('/api/v1/browser/uninstall-signal/')[1];
  const newHash = sha256Hex(Buffer.from(newCapability, 'utf8'));
  assert.notStrictEqual(newHash, firstCapabilityHash);
  assert.strictEqual(rotatedBody.uninstallSignalExpiresAtServerMs, clockMs + 90 * DAY_MS);
  const rotatedSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(rotatedSnap.get('lastSeenAtServerMs'), clockMs);
  assert.strictEqual(rotatedSnap.get('uninstallCapability').hash, newHash);
});

test('sync: dataset manifest is returned only when the browser is behind the current dataset', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const manifest = { datasetVersion: '2', generatedAtUtc: '2026-12-27T08:00:00Z', packs: [] };
  await db.doc(`${COL.datasetCurrent}/current`).set({
    datasetVersion: '2',
    manifest,
    manifestText: canonicalize(manifest),
    etag: '"ds-2"',
  });
  const syncPath = `/api/v1/browser/devices/${deviceId}/sync`;

  const fresh = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assert.deepStrictEqual(jsonOf(fresh.res).datasetManifest, manifest);

  const current = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath,
    body: syncBodyOf({ activeDatasetVersion: '2', activeRuleDigest: sha256Hex(Buffer.from('x')), activeRuleCount: 1 }),
  });
  assert.strictEqual(jsonOf(current.res).datasetManifest, null);

  const behind = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath,
    body: syncBodyOf({ activeDatasetVersion: '1', activeRuleDigest: sha256Hex(Buffer.from('x')), activeRuleCount: 1 }),
  });
  assert.deepStrictEqual(jsonOf(behind.res).datasetManifest, manifest);
});

test('device proof failures: ticket, signature, binding, expiry, scope and state matrix', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const base = `/api/v1/browser/devices/${deviceId}`;
  const syncPath = `${base}/sync`;

  const noTicketReq = nodeCrypto.randomUUID();
  const noTicket = await send('POST', syncPath, {
    headers: deviceHeaders(deviceId, noTicketReq),
    body: syncBodyOf(),
  });
  assertError(noTicket, 401, 'TICKET_INVALID', noTicketReq);

  const challenge = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assert.strictEqual(challenge.res.status, 200, challenge.res.body.toString());
  const goodTicket = jsonOf(challenge.res).ticket;

  const tamperedTicket = `${goodTicket.slice(0, -1)}${goodTicket.endsWith('A') ? 'B' : 'A'}`;
  const tamperedRes = await send('POST', syncPath, {
    headers: deviceHeaders(deviceId, challenge.requestId, tamperedTicket, base64urlEncode(nodeCrypto.randomBytes(64))),
    rawBody: challenge.rawBody,
  });
  assertError(tamperedRes, 401, 'TICKET_INVALID', challenge.requestId);

  const noSig = await send('POST', syncPath, {
    headers: deviceHeaders(deviceId, challenge.requestId, goodTicket),
    rawBody: challenge.rawBody,
  });
  assertError(noSig, 401, 'DEVICE_PROOF_INVALID', challenge.requestId);

  const wrongKeyMessage = requestSigningMessage(
    'POST', syncPath, challenge.bodySha256, deviceId, challenge.requestId, goodTicket,
  );
  const wrongKeySig = base64urlEncode(signP1363(newKeyPair().privateKey, Buffer.from(wrongKeyMessage, 'utf8')));
  const wrongSig = await send('POST', syncPath, {
    headers: deviceHeaders(deviceId, challenge.requestId, goodTicket, wrongKeySig),
    rawBody: challenge.rawBody,
  });
  assertError(wrongSig, 401, 'DEVICE_PROOF_INVALID', challenge.requestId);

  const validMessage = requestSigningMessage(
    'POST', syncPath, challenge.bodySha256, deviceId, challenge.requestId, goodTicket,
  );
  const validSig = base64urlEncode(signP1363(browserSigning.privateKey, Buffer.from(validMessage, 'utf8')));
  const wrongDeviceHeader = await send('POST', syncPath, {
    headers: deviceHeaders(nodeCrypto.randomUUID(), challenge.requestId, goodTicket, validSig),
    rawBody: challenge.rawBody,
  });
  assertError(wrongDeviceHeader, 401, 'DEVICE_PROOF_INVALID', challenge.requestId);

  const otherBodyRaw = Buffer.from(canonicalize(syncBodyOf({ browserVersion: '151.0.0.0' })), 'utf8');
  const swappedBody = await send('POST', syncPath, {
    headers: deviceHeaders(deviceId, challenge.requestId, goodTicket, validSig),
    rawBody: otherBodyRaw,
  });
  assertError(swappedBody, 409, 'IDEMPOTENCY_CONFLICT', challenge.requestId);

  const ackBody = {
    policyEpoch: device.registration.policyEpoch,
    policyRevision: '1',
    datasetVersion: '1',
    activeRuleDigest: sha256Hex(Buffer.from('rules', 'utf8')),
    activeRuleCount: 1,
    activationId: nodeCrypto.randomUUID(),
  };
  const swappedPath = await send('POST', `${base}/ack`, {
    headers: deviceHeaders(deviceId, challenge.requestId, goodTicket, base64urlEncode(nodeCrypto.randomBytes(64))),
    body: ackBody,
  });
  assertError(swappedPath, 409, 'IDEMPOTENCY_CONFLICT', challenge.requestId);

  const expiring = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assert.strictEqual(expiring.res.status, 200);
  const expiringTicket = jsonOf(expiring.res).ticket;
  clockMs = NOW + TICKET_LIFETIME_MS;
  const expiringMessage = requestSigningMessage(
    'POST', syncPath, expiring.bodySha256, deviceId, expiring.requestId, expiringTicket,
  );
  const expiredRes = await send('POST', syncPath, {
    headers: deviceHeaders(
      deviceId, expiring.requestId, expiringTicket,
      base64urlEncode(signP1363(browserSigning.privateKey, Buffer.from(expiringMessage, 'utf8'))),
    ),
    rawBody: expiring.rawBody,
  });
  assertError(expiredRes, 401, 'TICKET_EXPIRED', expiring.requestId);
  clockMs = NOW;

  // A well-formed ticket whose scope does not match the route.
  const scopeRequestId = nodeCrypto.randomUUID();
  const scopeBodyRaw = Buffer.from(canonicalize(syncBodyOf()), 'utf8');
  const scopePayload = {
    protocol: TICKET_PROTOCOL,
    keyId: ticketKeys[0].keyId,
    deviceId,
    method: 'POST',
    path: syncPath,
    bodySha256: sha256Hex(scopeBodyRaw),
    requestId: scopeRequestId,
    clientNonce: base64urlEncode(nodeCrypto.randomBytes(32)),
    challengeNonce: base64urlEncode(nodeCrypto.randomBytes(32)),
    expiresAtServerMs: NOW + TICKET_LIFETIME_MS,
    scope: 'revocation',
  };
  const scopeTicket = issueTicket({
    keyId: ticketKeys[0].keyId, secret: ticketKeys[0].secret, payload: scopePayload,
  });
  const scopeMessage = requestSigningMessage(
    'POST', syncPath, scopePayload.bodySha256, deviceId, scopeRequestId, scopeTicket,
  );
  const scopeRes = await send('POST', syncPath, {
    headers: deviceHeaders(
      deviceId, scopeRequestId, scopeTicket,
      base64urlEncode(signP1363(browserSigning.privateKey, Buffer.from(scopeMessage, 'utf8'))),
    ),
    rawBody: scopeBodyRaw,
  });
  assertError(scopeRes, 403, 'SCOPE_NOT_PERMITTED', scopeRequestId);

  // Unknown device cannot obtain a challenge.
  const unknownDeviceId = nodeCrypto.randomUUID();
  const unknownChallenge = await deviceRequest({
    deviceId: unknownDeviceId, signingKey: browserSigning, method: 'POST',
    path: `/api/v1/browser/devices/${unknownDeviceId}/sync`, body: syncBodyOf(),
  });
  assertError(unknownChallenge.challengeRes, 404, 'NOT_FOUND');
});

test('challenge: stateless (same requestId twice succeeds), wrong signature, revoked device, per-device rate limit', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning, registration } = device;
  const syncPath = `/api/v1/browser/devices/${deviceId}/sync`;
  const fixedRequestId = nodeCrypto.randomUUID();
  const first = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
    requestId: fixedRequestId,
  });
  assert.strictEqual(first.res.status, 200, first.res.body.toString());
  const firstBody = jsonOf(first.res);
  assert.strictEqual(firstBody.expiresAtServerMs, NOW + TICKET_LIFETIME_MS);
  assert.strictEqual(firstBody.serverTimeMs, NOW);
  verifyTimeProof(firstBody.serverTimeProof, deviceId, fixedRequestId, NOW);
  assert.strictEqual(firstBody.ticket.split('.')[0], ticketKeys[0].keyId);

  // No durable nonce record: reusing the requestId issues another valid ticket.
  const second = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
    requestId: fixedRequestId,
  });
  assert.strictEqual(second.res.status, 200, second.res.body.toString());
  assert.notStrictEqual(jsonOf(second.res).ticket, firstBody.ticket);

  const badSig = await challengeFor({
    deviceId, signingKey: newKeyPair(), method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assertError(badSig.res, 401, 'DEVICE_PROOF_INVALID', badSig.requestId);

  const badNonceReq = nodeCrypto.randomUUID();
  const badNonceBody = {
    method: 'POST',
    path: syncPath,
    requestId: badNonceReq,
    bodySha256: sha256Hex(Buffer.alloc(0)),
    scope: 'normal',
    clientNonce: base64urlEncode(Buffer.alloc(16)),
  };
  const badNonceSig = base64urlEncode(signP1363(browserSigning.privateKey, Buffer.from(
    challengeSigningMessage(
      deviceId, sha256Hex(Buffer.from(canonicalize(badNonceBody), 'utf8')), badNonceReq,
    ), 'utf8',
  )));
  const badNonce = await send('POST', `/api/v1/browser/devices/${deviceId}/challenge`, {
    headers: {
      'x-mx-device-id': deviceId, 'x-mx-request-id': badNonceReq, 'x-mx-challenge-signature': badNonceSig,
    },
    body: badNonceBody,
  });
  assertError(badNonce, 400, 'VALIDATION_FAILED', badNonceReq);

  const wrongScopeChallenge = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'GET',
    path: `/api/v1/browser/devices/${deviceId}/revocation-receipt`, scope: 'revocation',
  });
  assertError(wrongScopeChallenge.res, 403, 'SCOPE_NOT_PERMITTED', wrongScopeChallenge.requestId);

  const normalGetChallenge = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'GET',
    path: `/api/v1/browser/devices/${deviceId}/revocation-receipt`, scope: 'normal',
  });
  assertError(normalGetChallenge.res, 403, 'SCOPE_NOT_PERMITTED', normalGetChallenge.requestId);

  await db.doc(`${COL.rateLimits}/browserChallengeDevice_${deviceId}`).set({
    window: { start: NOW, count: 120 },
  });
  const limited = await challengeFor({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assertError(limited.res, 429, 'RATE_LIMITED', limited.requestId);
  assert.strictEqual(limited.res.headers['retry-after'], '3600');
  await db.doc(`${COL.rateLimits}/browserChallengeDevice_${deviceId}`).delete();

  const revokeReq = nodeCrypto.randomUUID();
  const revoke = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('owner-token', revokeReq),
    body: { requestId: revokeReq, reasonCode: 'android_revoked' },
  });
  assert.strictEqual(revoke.status, 200);
  const normalAfterRevoke = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: syncPath, body: syncBodyOf(),
  });
  assertError(normalAfterRevoke.challengeRes, 410, 'DEVICE_REVOKED');
  assert.strictEqual(registration.policyEpoch, device.registration.policyEpoch);
});

test('device ack: stores activation state, replay by requestId, epoch and regression conflicts', async () => {
  const device = await pairedDevice();
  const { registration, deviceId, browserSigning } = device;
  const ackPath = `/api/v1/browser/devices/${deviceId}/ack`;
  const activationId = nodeCrypto.randomUUID();
  const digest = sha256Hex(Buffer.from('rules-v1', 'utf8'));
  const ackBody = {
    policyEpoch: registration.policyEpoch,
    policyRevision: '1',
    datasetVersion: '1',
    activeRuleDigest: digest,
    activeRuleCount: 12,
    activationId,
  };
  const ackRequestId = nodeCrypto.randomUUID();
  const ack = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath, body: ackBody, requestId: ackRequestId,
  });
  assert.strictEqual(ack.res.status, 200, ack.res.body.toString());
  assert.deepStrictEqual(jsonOf(ack.res), {
    deviceId,
    activationId,
    policyEpoch: registration.policyEpoch,
    policyRevision: '1',
    datasetVersion: '1',
    acknowledged: true,
  });
  const ackSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(ackSnap.get('acknowledgedPolicyRevision'), '1');
  assert.strictEqual(ackSnap.get('acknowledgedDatasetVersion'), '1');
  assert.strictEqual(ackSnap.get('activeRuleDigest'), digest);
  assert.strictEqual(ackSnap.get('activeRuleCount'), 12);
  assert.strictEqual(ackSnap.get('lastActivationId'), activationId);
  assert.strictEqual(ackSnap.get('lastAckAtServerMs'), NOW);

  const replay = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath, body: ackBody, requestId: ackRequestId,
  });
  assert.strictEqual(replay.res.status, 200);
  assert.deepStrictEqual(jsonOf(replay.res), jsonOf(ack.res));

  const conflicted = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath,
    body: { ...ackBody, activeRuleCount: 13 }, requestId: ackRequestId,
  });
  assertError(conflicted.res, 409, 'IDEMPOTENCY_CONFLICT', ackRequestId);

  const wrongEpochAck = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath,
    body: { ...ackBody, policyEpoch: nodeCrypto.randomUUID() },
  });
  assertError(wrongEpochAck.res, 409, 'POLICY_REVISION_CONFLICT', wrongEpochAck.requestId);

  const revisionRegression = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath,
    body: { ...ackBody, policyRevision: '0' },
  });
  assertError(revisionRegression.res, 409, 'POLICY_REVISION_CONFLICT', revisionRegression.requestId);

  const datasetRegression = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath,
    body: { ...ackBody, datasetVersion: '0' },
  });
  assertError(datasetRegression.res, 409, 'POLICY_REVISION_CONFLICT', datasetRegression.requestId);

  const badBody = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: ackPath,
    body: { ...ackBody, extra: true },
  });
  assertError(badBody.res, 400, 'VALIDATION_FAILED', badBody.requestId);
});

// --- telemetry -----------------------------------------------------------------------------

test('events: accepted batch updates hourly/device-day/account-day buckets; duplicate batchId; conflicts; schema checks', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const eventsPath = `/api/v1/browser/devices/${deviceId}/events`;
  const batchId = nodeCrypto.randomUUID();
  const counts = [
    { categoryId: 'adult', countDelta: 3 },
    { categoryId: 'gambling', countDelta: 2 },
  ];
  const eventsBody = { batchId, policyRevision: '1', counts };
  const accepted = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath, body: eventsBody,
  });
  assert.strictEqual(accepted.res.status, 200, accepted.res.body.toString());
  assert.deepStrictEqual(jsonOf(accepted.res), {
    batchId,
    accepted: true,
    duplicate: false,
    receivedDay: '2026-12-27',
    acceptedCounts: counts,
  });
  const day = '2026-12-27';
  const batchSnap = await db.doc(`${COL.telemetryBatches}/${deviceId}__${batchId}`).get();
  assert.strictEqual(batchSnap.get('deviceId'), deviceId);
  assert.strictEqual(batchSnap.get('accountUid'), UID_OWNER);
  assert.strictEqual(batchSnap.get('policyRevision'), '1');
  assert.strictEqual(batchSnap.get('receivedDay'), day);
  assert.strictEqual(batchSnap.get('expiresAtServerMs'), NOW + 35 * DAY_MS);
  const hourSnap = await db.doc(`${COL.telemetryHourly}/${deviceId}__${day}__12`).get();
  assert.deepStrictEqual(hourSnap.get('counts'), { adult: 3, gambling: 2 });
  const deviceDaySnap = await db.doc(`${COL.telemetryDeviceDaily}/${deviceId}__${day}`).get();
  assert.deepStrictEqual(deviceDaySnap.get('counts'), { adult: 3, gambling: 2 });
  assert.strictEqual(deviceDaySnap.get('accountUid'), UID_OWNER);
  const accountDaySnap = await db.doc(`${COL.telemetryAccountDaily}/${UID_OWNER}__${day}`).get();
  assert.deepStrictEqual(accountDaySnap.get('counts'), { adult: 3, gambling: 2 });

  const duplicate = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath, body: eventsBody,
  });
  assert.strictEqual(duplicate.res.status, 200, duplicate.res.body.toString());
  const duplicateBody = jsonOf(duplicate.res);
  assert.strictEqual(duplicateBody.duplicate, true);
  assert.strictEqual(duplicateBody.accepted, true);
  assert.strictEqual(duplicateBody.receivedDay, day);
  assert.deepStrictEqual(duplicateBody.acceptedCounts, counts);
  assert.deepStrictEqual(
    (await db.doc(`${COL.telemetryHourly}/${deviceId}__${day}__12`).get()).get('counts'),
    { adult: 3, gambling: 2 },
  );

  const reusedBatch = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: { batchId, policyRevision: '1', counts: [{ categoryId: 'adult', countDelta: 1 }] },
  });
  assertError(reusedBatch.res, 409, 'IDEMPOTENCY_CONFLICT', reusedBatch.requestId);

  const invalidBodies = [
    [{ batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [] }, 'VALIDATION_FAILED'],
    [{ batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'adult', countDelta: 0 }] }, 'VALIDATION_FAILED'],
    [{ batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'news', countDelta: 1 }] }, 'VALIDATION_FAILED'],
    [{
      batchId: nodeCrypto.randomUUID(),
      policyRevision: '1',
      counts: [{ categoryId: 'adult', countDelta: 1 }, { categoryId: 'adult', countDelta: 2 }],
    }, 'VALIDATION_FAILED'],
    [{ batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'adult', countDelta: 501 }] }, 'TELEMETRY_BATCH_TOO_LARGE'],
  ];
  for (const [body, code] of invalidBodies) {
    const { res, requestId } = await deviceRequest({
      deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath, body,
    });
    assertError(res, code === 'TELEMETRY_BATCH_TOO_LARGE' ? 422 : 400, code, requestId);
  }
  assert.deepStrictEqual(
    (await db.doc(`${COL.telemetryAccountDaily}/${UID_OWNER}__${day}`).get()).get('counts'),
    { adult: 3, gambling: 2 },
  );
});

test('events: hourly cap → 429 with Retry-After, daily cap → 422 + telemetryIncomplete, account timezone bucket', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const eventsPath = `/api/v1/browser/devices/${deviceId}/events`;

  const first = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: { batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'adult', countDelta: 3 }] },
  });
  assert.strictEqual(first.res.status, 200, first.res.body.toString());

  clockMs = NOW + 20 * 60 * 1000;
  const hourly = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: { batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'adult', countDelta: 18 }] },
  });
  assertError(hourly.res, 429, 'RATE_LIMITED', hourly.requestId);
  assert.strictEqual(hourly.res.headers['retry-after'], '2400');
  assert.deepStrictEqual(
    (await db.doc(`${COL.telemetryHourly}/${deviceId}__2026-12-27__12`).get()).get('counts'),
    { adult: 3 },
  );

  clockMs = NOW;
  await db.doc(`${COL.telemetryDeviceDaily}/${deviceId}__2026-12-27`).set({
    deviceId, accountUid: UID_OWNER, day: '2026-12-27', counts: { adult: 2000 }, updatedAtServerMs: NOW,
  });
  const daily = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: { batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'adult', countDelta: 1 }] },
  });
  assertError(daily.res, 422, 'TELEMETRY_DAILY_CAP', daily.requestId);
  assert.strictEqual(
    (await db.doc(`${COL.telemetryAccountDaily}/${UID_OWNER}__2026-12-27`).get()).get('telemetryIncomplete'),
    true,
  );

  const tzDevice = await pairedDevice({
    registration: { keyId: device.registration.keyId, policyEpoch: device.registration.policyEpoch, keyPair: device.registration.keyPair },
  });
  await db.doc(`${COL.accounts}/${UID_OWNER}`).set({ timeZone: 'UTC' }, { merge: true });
  clockMs = Date.UTC(2026, 11, 27, 22, 30, 0); // UTC 22:30; Nairobi is already 2026-12-28 01:30
  const tzEvents = await deviceRequest({
    deviceId: tzDevice.deviceId,
    signingKey: tzDevice.browserSigning,
    method: 'POST',
    path: `/api/v1/browser/devices/${tzDevice.deviceId}/events`,
    body: { batchId: nodeCrypto.randomUUID(), policyRevision: '1', counts: [{ categoryId: 'social', countDelta: 1 }] },
  });
  assert.strictEqual(tzEvents.res.status, 200, tzEvents.res.body.toString());
  assert.strictEqual(jsonOf(tzEvents.res).receivedDay, '2026-12-27');
  assert.strictEqual(
    (await db.doc(`${COL.telemetryHourly}/${tzDevice.deviceId}__2026-12-27__22`).get()).get('counts').social,
    1,
  );
  assert.deepStrictEqual(
    (await db.doc(`${COL.telemetryAccountDaily}/${UID_OWNER}__2026-12-27`).get()).get('counts'),
    { adult: 3, social: 1 },
  );
});

test('events: personal-rule sites rows update browserBlockSites and surface in the partner summary', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const eventsPath = `/api/v1/browser/devices/${deviceId}/events`;
  const day = '2026-12-27';

  const firstBatch = nodeCrypto.randomUUID();
  const first = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: {
      batchId: firstBatch, policyRevision: '1',
      counts: [{ categoryId: 'personal_rule', countDelta: 2 }],
      sites: [{ host: 'instagram.com', countDelta: 2 }],
    },
  });
  assert.strictEqual(first.res.status, 200, first.res.body.toString());
  assert.deepStrictEqual(jsonOf(first.res), {
    batchId: firstBatch,
    accepted: true,
    duplicate: false,
    receivedDay: day,
    acceptedCounts: [{ categoryId: 'personal_rule', countDelta: 2 }],
  });
  const batchSnap = await db.doc(`${COL.telemetryBatches}/${deviceId}__${firstBatch}`).get();
  assert.deepStrictEqual(batchSnap.get('sites'), [{ host: 'instagram.com', countDelta: 2 }]);
  const sitesPath = `${COL.blockSites}/${UID_OWNER}__${day}`;
  let sitesSnap = await db.doc(sitesPath).get();
  assert.strictEqual(sitesSnap.get('accountUid'), UID_OWNER);
  assert.strictEqual(sitesSnap.get('day'), day);
  assert.deepStrictEqual(sitesSnap.get('sites'), {
    'instagram.com': { count: 2, lastReceivedAtServerMs: NOW },
  });
  assert.strictEqual(sitesSnap.get('updatedAtServerMs'), NOW);

  clockMs = NOW + 60_000;
  const second = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: {
      batchId: nodeCrypto.randomUUID(), policyRevision: '1',
      counts: [{ categoryId: 'personal_rule', countDelta: 3 }],
      sites: [
        { host: 'instagram.com', countDelta: 1 },
        { host: 'tiktok.com', countDelta: 2 },
      ],
    },
  });
  assert.strictEqual(second.res.status, 200, second.res.body.toString());
  clockMs = NOW + 120_000;
  const third = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: {
      batchId: nodeCrypto.randomUUID(), policyRevision: '1',
      counts: [{ categoryId: 'personal_rule', countDelta: 1 }],
      sites: [{ host: 'z.example.com', countDelta: 1 }],
    },
  });
  assert.strictEqual(third.res.status, 200, third.res.body.toString());
  sitesSnap = await db.doc(sitesPath).get();
  assert.deepStrictEqual(sitesSnap.get('sites'), {
    'instagram.com': { count: 3, lastReceivedAtServerMs: NOW + 60_000 },
    'tiktok.com': { count: 2, lastReceivedAtServerMs: NOW + 60_000 },
    'z.example.com': { count: 1, lastReceivedAtServerMs: NOW + 120_000 },
  });

  await db.doc('pairings/pair-1').set({ status: 'active', members: [UID_PARTNER, UID_OWNER] });
  const summary = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', nodeCrypto.randomUUID()),
  });
  assert.strictEqual(summary.status, 200, summary.body.toString());
  const summaryBody = jsonOf(summary);
  assert.deepStrictEqual(summaryBody.sites, [
    { host: 'z.example.com', count: 1, lastReceivedAtMs: NOW + 120_000 },
    { host: 'instagram.com', count: 3, lastReceivedAtMs: NOW + 60_000 },
    { host: 'tiktok.com', count: 2, lastReceivedAtMs: NOW + 60_000 },
  ]);
  assert.deepStrictEqual(summaryBody.categories, [
    { categoryId: 'adult', count: 0 },
    { categoryId: 'gambling', count: 0 },
    { categoryId: 'social', count: 0 },
    { categoryId: 'personal_rule', count: 6 },
  ]);
});

test('events: sites rows reject invalid shapes and honor the 50-host daily cap', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const eventsPath = `/api/v1/browser/devices/${deviceId}/events`;
  const withSites = (sites) => ({
    batchId: nodeCrypto.randomUUID(),
    policyRevision: '1',
    counts: [{ categoryId: 'personal_rule', countDelta: 1 }],
    sites,
  });
  const invalidBodies = [
    [{
      batchId: nodeCrypto.randomUUID(), policyRevision: '1',
      counts: [{ categoryId: 'adult', countDelta: 1 }],
      sites: [{ host: 'instagram.com', countDelta: 1 }],
    }, 'VALIDATION_FAILED'],
    [withSites([]), 'VALIDATION_FAILED'],
    [withSites([{ host: 'Instagram.com', countDelta: 1 }]), 'VALIDATION_FAILED'],
    [withSites([{ host: 'localhost', countDelta: 1 }]), 'VALIDATION_FAILED'],
    [withSites([{ host: 'instagram.com', countDelta: 1 }, { host: 'instagram.com', countDelta: 1 }]), 'VALIDATION_FAILED'],
    [withSites([{ host: 'instagram.com', countDelta: 0 }]), 'VALIDATION_FAILED'],
    [withSites([{ host: 'instagram.com', countDelta: 1, extra: 1 }]), 'VALIDATION_FAILED'],
    [withSites(Array.from({ length: 51 }, (_, i) => ({ host: `h${i}.example.com`, countDelta: 1 }))), 'VALIDATION_FAILED'],
    [withSites([{ host: 'instagram.com', countDelta: 501 }]), 'TELEMETRY_BATCH_TOO_LARGE'],
  ];
  for (const [body, code] of invalidBodies) {
    const { res, requestId } = await deviceRequest({
      deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath, body,
    });
    assertError(res, code === 'TELEMETRY_BATCH_TOO_LARGE' ? 422 : 400, code, requestId);
  }
  const sitesPath = `${COL.blockSites}/${UID_OWNER}__2026-12-27`;
  assert.strictEqual((await db.doc(sitesPath).get()).exists, false);

  const seeded = {};
  for (let i = 0; i < 50; i += 1) {
    seeded[`seed${i}.example.com`] = { count: 1, lastReceivedAtServerMs: NOW - 1000 };
  }
  await db.doc(sitesPath).set({
    accountUid: UID_OWNER, day: '2026-12-27', sites: seeded, updatedAtServerMs: NOW - 1000,
  });
  const capped = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: withSites([
      { host: 'seed0.example.com', countDelta: 2 },
      { host: 'new.example.com', countDelta: 1 },
    ]),
  });
  assert.strictEqual(capped.res.status, 200, capped.res.body.toString());
  const sites = (await db.doc(sitesPath).get()).get('sites');
  assert.strictEqual(Object.keys(sites).length, 50);
  assert.deepStrictEqual(sites['seed0.example.com'], { count: 3, lastReceivedAtServerMs: NOW });
  assert.strictEqual(sites['new.example.com'], undefined);
});

// --- partner summary -----------------------------------------------------------------------

test('partner summary: approximate account-local day counts for one active pairing; pair selection rules', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const accepted = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/events`,
    body: {
      batchId: nodeCrypto.randomUUID(), policyRevision: '1',
      counts: [{ categoryId: 'adult', countDelta: 4 }, { categoryId: 'personal_rule', countDelta: 1 }],
    },
  });
  assert.strictEqual(accepted.res.status, 200, accepted.res.body.toString());

  const summaryReq = nodeCrypto.randomUUID();
  const none = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', summaryReq),
  });
  assertError(none, 403, 'FORBIDDEN', summaryReq);

  await db.doc('pairings/pair-1').set({ status: 'active', members: [UID_PARTNER, UID_OWNER] });
  const summary = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', nodeCrypto.randomUUID()),
  });
  assert.strictEqual(summary.status, 200, summary.body.toString());
  assert.deepStrictEqual(jsonOf(summary), {
    timeZone: 'Africa/Nairobi',
    receivedDay: '2026-12-27',
    metric: 'reported_block_page_displays',
    approximate: true,
    categories: [
      { categoryId: 'adult', count: 4 },
      { categoryId: 'gambling', count: 0 },
      { categoryId: 'social', count: 0 },
      { categoryId: 'personal_rule', count: 1 },
    ],
    sites: [],
    telemetryIncomplete: false,
  });
  const byPair = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', nodeCrypto.randomUUID()),
    query: { pairId: 'pair-1' },
  });
  assert.strictEqual(byPair.status, 200);
  assert.deepStrictEqual(jsonOf(byPair), jsonOf(summary));

  await db.doc('pairings/pair-2').set({ status: 'active', members: [UID_OWNER, UID_OTHER] });
  const foreignPairReq = nodeCrypto.randomUUID();
  const foreignPair = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', foreignPairReq),
    query: { pairId: 'pair-2' },
  });
  assertError(foreignPair, 403, 'FORBIDDEN', foreignPairReq);

  await db.doc('pairings/pair-3').set({ status: 'active', members: [UID_PARTNER, UID_OTHER] });
  const ambiguousReq = nodeCrypto.randomUUID();
  const ambiguous = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', ambiguousReq),
  });
  assertError(ambiguous, 400, 'VALIDATION_FAILED', ambiguousReq);
  const selected = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', nodeCrypto.randomUUID()),
    query: { pairId: 'pair-1' },
  });
  assert.strictEqual(selected.status, 200);

  const badPairIdReq = nodeCrypto.randomUUID();
  const badPairId = await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', badPairIdReq),
    query: { pairId: '' },
  });
  assertError(badPairId, 400, 'VALIDATION_FAILED', badPairIdReq);

  await db.doc('pairings/pair-4').set({ status: 'revoked', members: [UID_PARTNER, UID_OWNER] });
  await db.doc(`${COL.telemetryAccountDaily}/${UID_OWNER}__2026-12-27`).set({ telemetryIncomplete: true }, { merge: true });
  const incomplete = jsonOf(await send('GET', '/api/v1/partner/browser-summary', {
    headers: androidHeaders('partner-token', nodeCrypto.randomUUID()),
    query: { pairId: 'pair-1' },
  }));
  assert.strictEqual(incomplete.telemetryIncomplete, true);

  const unauthenticatedReq = nodeCrypto.randomUUID();
  const unauthenticated = await send('GET', '/api/v1/partner/browser-summary', {
    headers: { 'x-mx-request-id': unauthenticatedReq },
  });
  assertError(unauthenticated, 401, 'UNAUTHENTICATED', unauthenticatedReq);
});

// --- dataset routes ------------------------------------------------------------------------

test('dataset: manifest and immutable pack with ETag/304, not found and integrity failures', async () => {
  const manifest = { datasetVersion: '5', generatedAtUtc: '2026-12-27T08:00:00Z', packs: [] };
  const manifestText = canonicalize(manifest);
  const etag = '"ds-manifest-5"';
  await db.doc(`${COL.datasetCurrent}/current`).set({ datasetVersion: '5', manifest, manifestText, etag });

  const manifestRes = await send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assert.strictEqual(manifestRes.status, 200);
  assert.strictEqual(manifestRes.headers['content-type'], 'application/json; charset=utf-8');
  assert.strictEqual(manifestRes.headers.etag, etag);
  assert.strictEqual(manifestRes.headers['cache-control'], 'no-cache');
  assert.strictEqual(manifestRes.body.toString('utf8'), manifestText);

  const notModified = await send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), 'if-none-match': etag },
  });
  assert.strictEqual(notModified.status, 304);
  assert.strictEqual(notModified.body.length, 0);
  assert.strictEqual(notModified.headers.etag, etag);

  const missingRequestId = await send('GET', '/api/v1/browser/datasets/current/manifest');
  assertError(missingRequestId, 400, 'VALIDATION_FAILED');

  const packText = '{"domain":"example.com","categoryId":"adult"}\n{"domain":"example.org","categoryId":"gambling"}\n';
  const packBytes = zlib.gzipSync(Buffer.from(packText, 'utf8'));
  const packSha = sha256Hex(packBytes);
  const split = Math.ceil(packBytes.length / 2);
  const chunk0 = packBytes.subarray(0, split);
  const chunk1 = packBytes.subarray(split);
  await db.doc(`${COL.datasetPacks}/5`).set({
    sha256: packSha, compressedBytes: packBytes.length, chunks: 2,
  });
  await db.doc(`${COL.datasetPackChunks}/5__0`).set({ dataBase64: chunk0.toString('base64') });
  await db.doc(`${COL.datasetPackChunks}/5__1`).set({ dataBase64: chunk1.toString('base64') });

  const packRes = await send('GET', '/api/v1/browser/datasets/5/pack.ndjson.gz', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assert.strictEqual(packRes.status, 200, packRes.body.toString());
  assert.strictEqual(packRes.headers['content-type'], 'application/gzip');
  assert.strictEqual(packRes.headers.etag, `"${packSha}"`);
  assert.strictEqual(packRes.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.strictEqual(Buffer.compare(packRes.body, packBytes), 0);
  assert.strictEqual(zlib.gunzipSync(packRes.body).toString('utf8'), packText);

  const packNotModified = await send('GET', '/api/v1/browser/datasets/5/pack.ndjson.gz', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), 'if-none-match': `"${packSha}"` },
  });
  assert.strictEqual(packNotModified.status, 304);
  assert.strictEqual(packNotModified.body.length, 0);

  const missingVersion = await send('GET', '/api/v1/browser/datasets/77/pack.ndjson.gz', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(missingVersion, 404, 'NOT_FOUND');

  const nonNumericVersion = await send('GET', '/api/v1/browser/datasets/abc/pack.ndjson.gz', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(nonNumericVersion, 404, 'NOT_FOUND');

  await db.doc(`${COL.datasetPacks}/6`).set({
    sha256: packSha, compressedBytes: packBytes.length, chunks: 1,
  });
  const missingChunk = await send('GET', '/api/v1/browser/datasets/6/pack.ndjson.gz', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(missingChunk, 503, 'SERVICE_UNAVAILABLE');

  await db.doc(`${COL.datasetPacks}/8`).set({
    sha256: sha256Hex(Buffer.from('different', 'utf8')), compressedBytes: chunk0.length, chunks: 1,
  });
  await db.doc(`${COL.datasetPackChunks}/8__0`).set({ dataBase64: chunk0.toString('base64') });
  const corrupt = await send('GET', '/api/v1/browser/datasets/8/pack.ndjson.gz', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(corrupt, 503, 'SERVICE_UNAVAILABLE');

  const missingManifest = await send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID(), 'if-none-match': '"other"' },
  });
  assert.strictEqual(missingManifest.status, 200, 'sanity: seeded manifest still served');
  await db.doc(`${COL.datasetCurrent}/current`).delete();
  const gone = await send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(gone, 404, 'NOT_FOUND');
});

// --- uninstall signal, wake job and sweep ---------------------------------------------------

test('uninstall signal: one-time capability consumption records the device signal and creates one PENDING job', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const sync = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/sync`, body: syncBodyOf(),
  });
  assert.strictEqual(sync.res.status, 200, sync.res.body.toString());
  const capability = jsonOf(sync.res).uninstallSignalUrl.split('/api/v1/browser/uninstall-signal/')[1];
  const capabilityHash = sha256Hex(Buffer.from(capability, 'utf8'));

  const signalRes = await send('GET', `/api/v1/browser/uninstall-signal/${capability}`);
  assert.strictEqual(signalRes.status, 200);
  assert.strictEqual(signalRes.headers['content-type'], 'text/html; charset=utf-8');
  assert.strictEqual(signalRes.headers['cache-control'], 'no-store');
  assert.match(signalRes.body.toString('utf8'), /no longer active in this browser/);

  const deviceSnap = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.strictEqual(deviceSnap.get('uninstallSignalReceivedAtServerMs'), NOW);
  assert.strictEqual((await db.doc(`${COL.uninstallCapabilities}/${capabilityHash}`).get()).get('consumedAtServerMs'), NOW);
  const jobSnap = await db.doc(`${COL.uninstallNotifications}/${deviceId}`).get();
  assert.strictEqual(jobSnap.get('deviceId'), deviceId);
  assert.strictEqual(jobSnap.get('accountUid'), UID_OWNER);
  assert.match(jobSnap.get('notificationId'), /^[0-9a-f-]{36}$/);
  assert.strictEqual(jobSnap.get('status'), 'PENDING');
  assert.strictEqual(jobSnap.get('attempts'), 0);
  assert.strictEqual(jobSnap.get('createdAtServerMs'), NOW);
  assert.strictEqual(jobSnap.get('updatedAtMs'), NOW);
  const notificationId = jobSnap.get('notificationId');

  clockMs = NOW + 5000;
  const second = await send('GET', `/api/v1/browser/uninstall-signal/${capability}`);
  assert.strictEqual(second.status, 200);
  assert.match(second.body.toString('utf8'), /no longer active in this browser/);
  const jobSnapAfter = await db.doc(`${COL.uninstallNotifications}/${deviceId}`).get();
  assert.strictEqual(jobSnapAfter.get('notificationId'), notificationId);
  assert.strictEqual(jobSnapAfter.get('createdAtServerMs'), NOW);
  assert.strictEqual((await db.doc(`${COL.uninstallCapabilities}/${capabilityHash}`).get()).get('consumedAtServerMs'), NOW);
  assert.strictEqual((await db.doc(`${COL.devices}/${deviceId}`).get()).get('uninstallSignalReceivedAtServerMs'), NOW);

  const invalid = await send('GET', '/api/v1/browser/uninstall-signal/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.strictEqual(invalid.status, 200);
  assert.match(invalid.body.toString('utf8'), /no longer active in this browser/);
  assert.strictEqual((await db.doc(`${COL.devices}/${deviceId}`).get()).get('uninstallSignalReceivedAtServerMs'), NOW);
});

test('uninstall signal: expired capability returns the landing page but records nothing', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const sync = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST',
    path: `/api/v1/browser/devices/${deviceId}/sync`, body: syncBodyOf(),
  });
  assert.strictEqual(sync.res.status, 200, sync.res.body.toString());
  const capability = jsonOf(sync.res).uninstallSignalUrl.split('/api/v1/browser/uninstall-signal/')[1];
  const capabilityHash = sha256Hex(Buffer.from(capability, 'utf8'));

  clockMs = NOW + 90 * DAY_MS;
  const signal = await send('GET', `/api/v1/browser/uninstall-signal/${capability}`);
  assert.strictEqual(signal.status, 200);
  assert.match(signal.body.toString('utf8'), /no longer active in this browser/);
  assert.strictEqual((await db.doc(`${COL.uninstallCapabilities}/${capabilityHash}`).get()).get('consumedAtServerMs'), null);
  assert.strictEqual((await db.doc(`${COL.devices}/${deviceId}`).get()).get('uninstallSignalReceivedAtServerMs'), null);
  assert.strictEqual((await db.doc(`${COL.uninstallNotifications}/${deviceId}`).get()).exists, false);
});

test('uninstall notify: closed wake token to active partners, one send per job, sweep cancels and retries', async () => {
  await db.doc('pairings/pair-1').set({ status: 'active', members: [UID_OWNER, UID_PARTNER] });
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: ['pair-1'],
  });
  await db.doc(`users/${UID_PARTNER}/push_installations/inst-1`).set({
    provider: 'fcm', token: 'partner-fcm-token-1', stale: false, pushEligible: true,
  });
  await db.doc(`users/${UID_PARTNER}/push_installations/inst-stale`).set({
    provider: 'fcm', token: 'stale-token', stale: true, pushEligible: true,
  });
  await db.doc(`users/${UID_PARTNER}/push_installations/inst-ineligible`).set({
    provider: 'fcm', token: 'ineligible-token', stale: false, pushEligible: false,
  });

  const notificationId = nodeCrypto.randomUUID();
  await db.doc(`${COL.uninstallNotifications}/dev-a`).set({
    deviceId: 'dev-a', accountUid: UID_OWNER, notificationId,
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const calls = [];
  const sendFake = async (installation, wakeData) => { calls.push({ installation, wakeData }); };
  const outcome = await runUninstallNotify({ db, deviceId: 'dev-a', send: sendFake, now: () => NOW });
  assert.deepStrictEqual(outcome, { status: 'SENT', sent: 1 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].installation.id, 'inst-1');
  assert.deepStrictEqual(calls[0].wakeData, {
    v: '1', type: 'PARTNER_UNINSTALL_SIGNAL', id: notificationId, pairId: 'pair-1',
  });
  const sentJob = await db.doc(`${COL.uninstallNotifications}/dev-a`).get();
  assert.strictEqual(sentJob.get('status'), 'SENT');
  assert.strictEqual(sentJob.get('attempts'), 1);
  assert.strictEqual(sentJob.get('lastSentAtMs'), NOW);

  const again = await runUninstallNotify({ db, deviceId: 'dev-a', send: sendFake, now: () => NOW });
  assert.deepStrictEqual(again, { status: 'SENT' });
  assert.strictEqual(calls.length, 1);

  await db.doc(`${COL.uninstallNotifications}/dev-b`).set({
    deviceId: 'dev-b', accountUid: UID_OTHER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const cancelled = await runUninstallNotify({ db, deviceId: 'dev-b', send: sendFake, now: () => NOW });
  assert.deepStrictEqual(cancelled, { status: 'CANCELLED' });
  assert.strictEqual((await db.doc(`${COL.uninstallNotifications}/dev-b`).get()).get('status'), 'CANCELLED');
  assert.strictEqual((await db.doc(`${COL.uninstallNotifications}/dev-b`).get()).get('cancelReason'), 'RELATION_REVOKED');

  await db.doc(`${COL.uninstallNotifications}/dev-c`).set({
    deviceId: 'dev-c', accountUid: UID_OWNER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 4, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const failingSend = async () => { const e = new Error('send failed'); e.code = 'UNAVAILABLE'; throw e; };
  const failed = await runUninstallNotify({ db, deviceId: 'dev-c', send: failingSend, now: () => NOW });
  assert.deepStrictEqual(failed, { status: 'FAILED', sent: 0 });
  const failedJob = await db.doc(`${COL.uninstallNotifications}/dev-c`).get();
  assert.strictEqual(failedJob.get('attempts'), 5);
  assert.strictEqual(failedJob.get('status'), 'FAILED');

  await db.doc(`${COL.uninstallNotifications}/dev-d`).set({
    deviceId: 'dev-d', accountUid: UID_OWNER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  await db.doc(`${COL.uninstallNotifications}/dev-e`).set({
    deviceId: 'dev-e', accountUid: UID_OTHER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const sweepCalls = [];
  const sweep = await runUninstallNotifySweep({
    db,
    send: async (installation, wakeData) => { sweepCalls.push({ installation, wakeData }); },
    now: () => NOW,
  });
  assert.deepStrictEqual(sweep, { examined: 2, sent: 1 });
  assert.strictEqual(sweepCalls.length, 1);
  assert.strictEqual(sweepCalls[0].wakeData.pairId, 'pair-1');
  assert.strictEqual((await db.doc(`${COL.uninstallNotifications}/dev-d`).get()).get('status'), 'SENT');
  assert.strictEqual((await db.doc(`${COL.uninstallNotifications}/dev-e`).get()).get('status'), 'CANCELLED');
});

test('uninstall notify: browser-rule partner only — protectionPairIds filters, legacy consent keeps all active pairs, no-browser-partner cancels', async () => {
  // #187 (ADR #378): the wake follows the phone-published protection selection, never every
  // active pair. pair-1 is the browser-rule partner; pair-2 is active but not selected.
  await db.doc('pairings/pair-1').set({ status: 'active', members: [UID_OWNER, UID_PARTNER] });
  await db.doc('pairings/pair-2').set({ status: 'active', members: [UID_OWNER, UID_OTHER] });
  await db.doc(`users/${UID_PARTNER}/push_installations/inst-p`).set({
    provider: 'fcm', token: 'partner-token', stale: false, pushEligible: true,
  });
  await db.doc(`users/${UID_OTHER}/push_installations/inst-o`).set({
    provider: 'fcm', token: 'other-token', stale: false, pushEligible: true,
  });
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: ['pair-1'],
  });
  const notificationId = nodeCrypto.randomUUID();
  await db.doc(`${COL.uninstallNotifications}/dev-browser`).set({
    deviceId: 'dev-browser', accountUid: UID_OWNER, notificationId,
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const calls = [];
  const outcome = await runUninstallNotify({
    db, deviceId: 'dev-browser',
    send: async (installation, wakeData) => { calls.push({ installation, wakeData }); },
    now: () => NOW,
  });
  assert.deepStrictEqual(outcome, { status: 'SENT', sent: 1 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].installation.id, 'inst-p');
  assert.deepStrictEqual(calls[0].wakeData, {
    v: '1', type: WAKE_TYPE_UNINSTALL, id: notificationId, pairId: 'pair-1',
  });

  // Legacy consent doc without protectionPairIds: all active pairs stay valid (old clients).
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({ protectionSharing: true });
  const legacyCalls = [];
  await db.doc(`${COL.uninstallNotifications}/dev-legacy`).set({
    deviceId: 'dev-legacy', accountUid: UID_OWNER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const legacy = await runUninstallNotify({
    db, deviceId: 'dev-legacy',
    send: async (installation, wakeData) => { legacyCalls.push({ installation, wakeData }); },
    now: () => NOW,
  });
  assert.deepStrictEqual(legacy, { status: 'SENT', sent: 2 });
  assert.deepStrictEqual(legacyCalls.map((c) => c.wakeData.pairId).sort(), ['pair-1', 'pair-2']);

  // Active pair exists but no live browser-rule partner: cancelled with its own reason.
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: ['some-other-pair'],
  });
  await db.doc(`${COL.uninstallNotifications}/dev-noweb`).set({
    deviceId: 'dev-noweb', accountUid: UID_OWNER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const noBrowser = await runUninstallNotify({ db, deviceId: 'dev-noweb', send: async () => {}, now: () => NOW });
  assert.deepStrictEqual(noBrowser, { status: 'CANCELLED' });
  const noBrowserJob = await db.doc(`${COL.uninstallNotifications}/dev-noweb`).get();
  assert.strictEqual(noBrowserJob.get('cancelReason'), 'NO_BROWSER_PARTNER');

  // Protection sharing off: nobody is eligible, still not a revoked relation.
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: false, protectionPairIds: ['pair-1'],
  });
  await db.doc(`${COL.uninstallNotifications}/dev-off`).set({
    deviceId: 'dev-off', accountUid: UID_OWNER, notificationId: nodeCrypto.randomUUID(),
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const off = await runUninstallNotify({ db, deviceId: 'dev-off', send: async () => {}, now: () => NOW });
  assert.deepStrictEqual(off, { status: 'CANCELLED' });
  assert.strictEqual(
    (await db.doc(`${COL.uninstallNotifications}/dev-off`).get()).get('cancelReason'),
    'NO_BROWSER_PARTNER',
  );
});

test('sync permission loss: real transitions queue one alert job per kind; neutral, unknown and enforcement changes never do', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const sync = async (overrides) => {
    const res = await deviceRequest({
      deviceId, signingKey: browserSigning, method: 'POST',
      path: `/api/v1/browser/devices/${deviceId}/sync`, body: syncBodyOf(overrides),
    });
    assert.strictEqual(res.res.status, 200, res.res.body.toString());
  };
  const jobs = async () => (await db.collection(COL.permissionNotifications).get()).docs
    .map((doc) => ({ id: doc.id, ...doc.data() }));

  // First sync reports all_sites/covered from the paired 'unknown' baseline: no alert.
  await sync({});
  assert.deepStrictEqual(await jobs(), []);

  // Host access dropped from all_sites to restricted: one HOST_ACCESS_LOST job.
  await sync({ hostAccess: 'restricted' });
  let rows = await jobs();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].kind, KIND_HOST_ACCESS_LOST);
  assert.strictEqual(rows[0].deviceId, deviceId);
  assert.strictEqual(rows[0].accountUid, UID_OWNER);
  assert.strictEqual(rows[0].status, 'PENDING');
  assert.strictEqual(rows[0].attempts, 0);
  assert.strictEqual(rows[0].createdAtServerMs, NOW);
  assert.match(rows[0].id, /^[0-9a-f-]{36}$/);

  // The same restricted value on the next sync is not a new transition.
  await sync({ hostAccess: 'restricted' });
  assert.strictEqual((await jobs()).length, 1);

  // Regaining access and losing it again is a new loss event.
  await sync({ hostAccess: 'all_sites' });
  assert.strictEqual((await jobs()).length, 1);
  await sync({ hostAccess: 'missing' });
  assert.strictEqual((await jobs()).length, 2);

  // Unknown on either side never fires.
  await sync({ hostAccess: 'all_sites' });
  await sync({ hostAccess: 'unknown' });
  await sync({ hostAccess: 'all_sites' });
  assert.strictEqual((await jobs()).length, 2);

  // Enforcement changes never alert (plan §14.3: never infer disablement).
  await sync({ enforcement: 'unavailable' });
  await sync({ enforcement: 'partial' });
  await sync({ enforcement: 'active' });
  assert.strictEqual((await jobs()).length, 2);

  // Private-window coverage covered → not_covered is its own kind.
  await sync({ privateWindowCoverage: 'not_covered' });
  rows = await jobs();
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows.filter((row) => row.kind === KIND_PRIVATE_WINDOW_LOST).length, 1);

  // Both losses reported in one sync queue both kinds.
  await sync({ privateWindowCoverage: 'covered', hostAccess: 'all_sites' });
  await sync({ hostAccess: 'restricted', privateWindowCoverage: 'not_covered' });
  rows = await jobs();
  assert.strictEqual(rows.length, 5);
  assert.strictEqual(rows.filter((row) => row.kind === KIND_HOST_ACCESS_LOST).length, 3);
  assert.strictEqual(rows.filter((row) => row.kind === KIND_PRIVATE_WINDOW_LOST).length, 2);

  // The existing permission-change event still logs alongside the queued alert.
  assert.ok(logLines.some((line) => line.event === 'device_permission_changed'));
  assert.ok(logLines.some((line) => line.event === 'permission_alert_queued' && line.kind === KIND_HOST_ACCESS_LOST));
});

test('permission alert notify: closed browser-alert wake to browser-rule partners, sweep cancels and retries', async () => {
  await db.doc('pairings/pair-1').set({ status: 'active', members: [UID_OWNER, UID_PARTNER] });
  await db.doc('pairings/pair-2').set({ status: 'active', members: [UID_OWNER, UID_OTHER] });
  await db.doc(`users/${UID_PARTNER}/push_installations/inst-1`).set({
    provider: 'fcm', token: 'partner-fcm-token-1', stale: false, pushEligible: true,
  });
  await db.doc(`users/${UID_OTHER}/push_installations/inst-2`).set({
    provider: 'fcm', token: 'other-fcm-token-2', stale: false, pushEligible: true,
  });
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: ['pair-1'],
  });

  const alertId = nodeCrypto.randomUUID();
  await db.doc(`${COL.permissionNotifications}/${alertId}`).set({
    deviceId: 'dev-p1', accountUid: UID_OWNER, kind: KIND_HOST_ACCESS_LOST,
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const calls = [];
  const outcome = await runPermissionNotify({
    db, notificationId: alertId,
    send: async (installation, wakeData) => { calls.push({ installation, wakeData }); },
    now: () => NOW,
  });
  assert.deepStrictEqual(outcome, { status: 'SENT', sent: 1 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].installation.id, 'inst-1');
  assert.deepStrictEqual(calls[0].wakeData, {
    v: '1', type: WAKE_TYPE_BROWSER_ALERT, id: alertId, kind: KIND_HOST_ACCESS_LOST, pairId: 'pair-1',
  });
  const sentJob = await db.doc(`${COL.permissionNotifications}/${alertId}`).get();
  assert.strictEqual(sentJob.get('status'), 'SENT');
  assert.strictEqual(sentJob.get('attempts'), 1);
  assert.strictEqual(sentJob.get('lastSentAtMs'), NOW);
  const again = await runPermissionNotify({ db, notificationId: alertId, send: async () => {}, now: () => NOW });
  assert.deepStrictEqual(again, { status: 'SENT' });

  // No browser-rule partner (protectionPairIds misses every active pair): cancelled, not sent.
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: [],
  });
  const noPartnerId = nodeCrypto.randomUUID();
  await db.doc(`${COL.permissionNotifications}/${noPartnerId}`).set({
    deviceId: 'dev-p2', accountUid: UID_OWNER, kind: KIND_PRIVATE_WINDOW_LOST,
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const cancelled = await runPermissionNotify({
    db, notificationId: noPartnerId, send: async () => {}, now: () => NOW,
  });
  assert.deepStrictEqual(cancelled, { status: 'CANCELLED' });
  const cancelledJob = await db.doc(`${COL.permissionNotifications}/${noPartnerId}`).get();
  assert.strictEqual(cancelledJob.get('status'), 'CANCELLED');
  assert.strictEqual(cancelledJob.get('cancelReason'), 'NO_BROWSER_PARTNER');

  // No active pairing at all: RELATION_REVOKED.
  const revokedId = nodeCrypto.randomUUID();
  await db.doc(`${COL.permissionNotifications}/${revokedId}`).set({
    deviceId: 'dev-p3', accountUid: 'uid-lonely', kind: KIND_HOST_ACCESS_LOST,
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const revoked = await runPermissionNotify({ db, notificationId: revokedId, send: async () => {}, now: () => NOW });
  assert.deepStrictEqual(revoked, { status: 'CANCELLED' });
  assert.strictEqual(
    (await db.doc(`${COL.permissionNotifications}/${revokedId}`).get()).get('cancelReason'),
    'RELATION_REVOKED',
  );

  // Retry budget: the 5th failed attempt is terminal; the sweep processes PENDING rows.
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: ['pair-1'],
  });
  const failId = nodeCrypto.randomUUID();
  await db.doc(`${COL.permissionNotifications}/${failId}`).set({
    deviceId: 'dev-p4', accountUid: UID_OWNER, kind: KIND_HOST_ACCESS_LOST,
    status: 'PENDING', attempts: 4, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const failingSend = async () => { const e = new Error('send failed'); e.code = 'UNAVAILABLE'; throw e; };
  const failed = await runPermissionNotify({ db, notificationId: failId, send: failingSend, now: () => NOW });
  assert.deepStrictEqual(failed, { status: 'FAILED', sent: 0 });
  assert.strictEqual((await db.doc(`${COL.permissionNotifications}/${failId}`).get()).get('status'), 'FAILED');

  const sweepId = nodeCrypto.randomUUID();
  await db.doc(`${COL.permissionNotifications}/${sweepId}`).set({
    deviceId: 'dev-p5', accountUid: UID_OWNER, kind: KIND_PRIVATE_WINDOW_LOST,
    status: 'PENDING', attempts: 0, createdAtServerMs: NOW, updatedAtMs: NOW,
  });
  const sweepCalls = [];
  const sweep = await runPermissionNotifySweep({
    db,
    send: async (installation, wakeData) => { sweepCalls.push({ installation, wakeData }); },
    now: () => NOW,
  });
  assert.deepStrictEqual(sweep, { examined: 1, sent: 1 });
  assert.strictEqual(sweepCalls.length, 1);
  assert.deepStrictEqual(sweepCalls[0].wakeData, {
    v: '1', type: WAKE_TYPE_BROWSER_ALERT, id: sweepId, kind: KIND_PRIVATE_WINDOW_LOST, pairId: 'pair-1',
  });
  assert.strictEqual((await db.doc(`${COL.permissionNotifications}/${sweepId}`).get()).get('status'), 'SENT');
});

test('site-blocked alerts: personal-rule sites rows queue one SITE_BLOCKED job per host with a 10-minute cooldown, and the wake carries the host', async () => {
  const device = await pairedDevice();
  const { deviceId, browserSigning } = device;
  const eventsPath = `/api/v1/browser/devices/${deviceId}/events`;
  const sendSites = (sites) => deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: eventsPath,
    body: {
      batchId: nodeCrypto.randomUUID(), policyRevision: '1',
      counts: [{ categoryId: 'personal_rule', countDelta: 1 }],
      sites,
    },
  });
  const jobs = async () => (await db.collection(COL.permissionNotifications).get()).docs
    .map((doc) => ({ id: doc.id, ...doc.data() }));

  const first = await sendSites([{ host: 'instagram.com', countDelta: 1 }, { host: 'tiktok.com', countDelta: 1 }]);
  assert.strictEqual(first.res.status, 200, first.res.body.toString());
  let rows = await jobs();
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows.map((row) => row.host).sort(), ['instagram.com', 'tiktok.com']);
  for (const row of rows) {
    assert.strictEqual(row.deviceId, deviceId);
    assert.strictEqual(row.accountUid, UID_OWNER);
    assert.strictEqual(row.kind, KIND_SITE_BLOCKED);
    assert.strictEqual(row.status, 'PENDING');
    assert.strictEqual(row.attempts, 0);
    assert.strictEqual(row.createdAtServerMs, NOW);
    assert.strictEqual(row.updatedAtMs, NOW);
  }
  assert.deepStrictEqual(
    (await db.doc(`${COL.blockAlertCooldowns}/${UID_OWNER}`).get()).get('hosts'),
    { 'instagram.com': NOW, 'tiktok.com': NOW },
  );
  assert.ok(logLines.some((line) => line.event === 'permission_alert_queued' && line.kind === KIND_SITE_BLOCKED));

  // Same hosts inside the 10-minute window queue nothing; a new host still queues.
  clockMs = NOW + 9 * 60 * 1000;
  const muted = await sendSites([{ host: 'instagram.com', countDelta: 2 }, { host: 'x.example.com', countDelta: 1 }]);
  assert.strictEqual(muted.res.status, 200, muted.res.body.toString());
  rows = await jobs();
  assert.strictEqual(rows.length, 3);
  assert.deepStrictEqual(rows.map((row) => row.host).sort(), ['instagram.com', 'tiktok.com', 'x.example.com']);
  assert.deepStrictEqual(
    (await db.doc(`${COL.blockAlertCooldowns}/${UID_OWNER}`).get()).get('hosts'),
    { 'instagram.com': NOW, 'tiktok.com': NOW, 'x.example.com': NOW + 9 * 60 * 1000 },
  );

  // After the cooldown expires instagram.com queues again and expired entries are pruned.
  clockMs = NOW + 10 * 60 * 1000;
  const again = await sendSites([{ host: 'instagram.com', countDelta: 1 }]);
  assert.strictEqual(again.res.status, 200, again.res.body.toString());
  rows = await jobs();
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(rows.filter((row) => row.host === 'instagram.com').length, 2);
  assert.deepStrictEqual(
    (await db.doc(`${COL.blockAlertCooldowns}/${UID_OWNER}`).get()).get('hosts'),
    { 'x.example.com': NOW + 9 * 60 * 1000, 'instagram.com': NOW + 10 * 60 * 1000 },
  );

  // The queued job delivers a closed wake carrying the host to the visible partner only.
  await db.doc('pairings/pair-1').set({ status: 'active', members: [UID_OWNER, UID_PARTNER] });
  await db.doc('pairings/pair-2').set({ status: 'active', members: [UID_OWNER, UID_OTHER] });
  await db.doc(`users/${UID_PARTNER}/push_installations/inst-1`).set({
    provider: 'fcm', token: 'partner-fcm-token-1', stale: false, pushEligible: true,
  });
  await db.doc(`users/${UID_OTHER}/push_installations/inst-2`).set({
    provider: 'fcm', token: 'other-fcm-token-2', stale: false, pushEligible: true,
  });
  await db.doc(`categorySharingConsent/${UID_OWNER}`).set({
    protectionSharing: true, protectionPairIds: ['pair-1'],
  });
  const job = (await jobs()).find((row) => row.host === 'x.example.com');
  const calls = [];
  const outcome = await runPermissionNotify({
    db, notificationId: job.id,
    send: async (installation, wakeData) => { calls.push({ installation, wakeData }); },
    now: () => clockMs,
  });
  assert.deepStrictEqual(outcome, { status: 'SENT', sent: 1 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].installation.id, 'inst-1');
  assert.deepStrictEqual(calls[0].wakeData, {
    v: '1', type: WAKE_TYPE_BROWSER_ALERT, id: job.id, kind: KIND_SITE_BLOCKED, host: 'x.example.com', pairId: 'pair-1',
  });
});

// --- rate limits ---------------------------------------------------------------------------

test('rate limits: pairing create and approve fixed windows return 429 with Retry-After', async () => {
  await db.doc(`${COL.rateLimits}/browserPairingCreate_${ipRateSuffix(IP)}`).set({
    window: { start: NOW, count: 60 },
  });
  const createReq = nodeCrypto.randomUUID();
  const limitedCreate = await send('POST', '/api/v1/browser/pairing-sessions', {
    headers: { 'x-mx-request-id': createReq },
    body: {
      protocolVersion: 'myexodus-browser-v1',
      browserFamily: 'firefox',
      browserVersion: '150.0.0.0',
      browserLabel: 'Firefox',
      browserEcdhPublicKey: newKeyPair().pointB64u,
      browserSigningPublicKey: newKeyPair().pointB64u,
    },
  });
  assertError(limitedCreate, 429, 'RATE_LIMITED', createReq);
  assert.strictEqual(limitedCreate.headers['retry-after'], '3600');
  await db.doc(`${COL.rateLimits}/browserPairingCreate_${ipRateSuffix(IP)}`).delete();

  const registration = await registerKey();
  const session = await createSession();
  const created = jsonOf(session.res);
  const envelopePair = buildEnvelope({
    deviceId: created.deviceId, policyEpoch: registration.policyEpoch, androidPolicyKeyId: registration.keyId,
  });
  await db.doc(`${COL.rateLimits}/browserPairingApprove_${UID_OWNER}`).set({
    window: { start: NOW, count: 120 },
  });
  const approveReq = nodeCrypto.randomUUID();
  const limitedApprove = await send('POST', `/api/v1/android/browser-pairing-sessions/${created.sessionId}/approve`, {
    headers: androidHeaders('owner-token', approveReq),
    body: approveBody({ deviceId: created.deviceId, registration, envelopePair, requestId: approveReq }),
  });
  assertError(limitedApprove, 429, 'RATE_LIMITED', approveReq);
  assert.strictEqual(limitedApprove.headers['retry-after'], '3600');
  const sessionSnap = await db.doc(`${COL.pairingSessions}/${created.sessionId}`).get();
  assert.strictEqual(sessionSnap.get('state'), 'waiting_for_android');
});

// --- revocation scope (device side of revoke) ---------------------------------------------

test('revocation scope: receipt fetch and ack with a revocation-scope ticket; mismatch and cleanup rules', async () => {
  const device = await pairedDevice();
  const { registration, deviceId, browserSigning } = device;
  const base = `/api/v1/browser/devices/${deviceId}`;

  const revokeReq = nodeCrypto.randomUUID();
  const revoke = await send('POST', `/api/v1/android/browser-devices/${deviceId}/revoke`, {
    headers: androidHeaders('owner-token', revokeReq),
    body: { requestId: revokeReq, reasonCode: 'android_revoked' },
  });
  assert.strictEqual(revoke.status, 200);
  const revoked = jsonOf(revoke);

  const receiptCall = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'GET',
    path: `${base}/revocation-receipt`, scope: 'revocation',
  });
  assert.strictEqual(receiptCall.res.status, 200, receiptCall.res.body.toString());
  const receipt = jsonOf(receiptCall.res);
  verifyReceipt(receipt, {
    receiptId: revoked.receiptId,
    deviceId,
    accountUid: UID_OWNER,
    policyEpoch: registration.policyEpoch,
    revokedAtServerMs: NOW,
    reasonCode: 'android_revoked',
  });

  const ackRequestId = nodeCrypto.randomUUID();
  const ack = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/revocation-ack`,
    scope: 'revocation', requestId: ackRequestId,
    body: {
      receiptId: revoked.receiptId, cleanupVerified: true,
      remainingOwnedDynamicRuleCount: 0, requestId: ackRequestId,
    },
  });
  assert.strictEqual(ack.res.status, 200, ack.res.body.toString());
  assert.deepStrictEqual(jsonOf(ack.res), {
    deviceId,
    receiptId: revoked.receiptId,
    cleanupAcknowledged: true,
    remainingOwnedDynamicRuleCount: 0,
  });
  const acked = await db.doc(`${COL.devices}/${deviceId}`).get();
  assert.deepStrictEqual(acked.get('revocation.ack'), {
    acknowledgedAtServerMs: NOW,
    remainingOwnedDynamicRuleCount: 0,
  });

  const repeatRequestId = nodeCrypto.randomUUID();
  const repeat = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/revocation-ack`,
    scope: 'revocation', requestId: repeatRequestId,
    body: {
      receiptId: revoked.receiptId, cleanupVerified: true,
      remainingOwnedDynamicRuleCount: 5, requestId: repeatRequestId,
    },
  });
  assert.strictEqual(repeat.res.status, 200, repeat.res.body.toString());
  assert.strictEqual(jsonOf(repeat.res).remainingOwnedDynamicRuleCount, 0);

  const mismatchRequestId = nodeCrypto.randomUUID();
  const mismatch = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/revocation-ack`,
    scope: 'revocation', requestId: mismatchRequestId,
    body: {
      receiptId: nodeCrypto.randomUUID(), cleanupVerified: true,
      remainingOwnedDynamicRuleCount: 0, requestId: mismatchRequestId,
    },
  });
  assertError(mismatch.res, 409, 'RECEIPT_MISMATCH', mismatchRequestId);

  const uncleanRequestId = nodeCrypto.randomUUID();
  const unclean = await deviceRequest({
    deviceId, signingKey: browserSigning, method: 'POST', path: `${base}/revocation-ack`,
    scope: 'revocation', requestId: uncleanRequestId,
    body: {
      receiptId: revoked.receiptId, cleanupVerified: false,
      remainingOwnedDynamicRuleCount: 0, requestId: uncleanRequestId,
    },
  });
  assertError(unclean.res, 400, 'VALIDATION_FAILED', uncleanRequestId);
});

// --- CORS transport policy (never authorization) -------------------------------------------

test('CORS: allowed Chromium/Firefox origins echo and preflight; unknown origins get no allow headers', async () => {
  const chromiumOrigin = `chrome-extension://${CHROMIUM_ID}`;
  const preflight = await send('OPTIONS', '/api/v1/browser/devices/00000000-0000-4000-8000-000000000000/sync', {
    headers: { origin: chromiumOrigin, 'access-control-request-method': 'POST' },
  });
  assert.strictEqual(preflight.status, 204);
  assert.strictEqual(preflight.body.length, 0);
  assert.strictEqual(preflight.headers['cache-control'], 'no-store');
  assert.strictEqual(preflight.headers['access-control-allow-origin'], chromiumOrigin);
  assert.strictEqual(preflight.headers['vary'], 'Origin');
  assert.strictEqual(preflight.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
  assert.strictEqual(preflight.headers['access-control-max-age'], '600');
  assert.ok(preflight.headers['access-control-allow-headers'].includes('x-mx-request-ticket'));
  assert.strictEqual(preflight.headers['access-control-allow-credentials'], undefined);

  const firefoxPreflight = await send('OPTIONS', '/api/v1/browser/pairing-sessions', {
    headers: { origin: FIREFOX_ORIGIN, 'access-control-request-method': 'POST' },
  });
  assert.strictEqual(firefoxPreflight.status, 204);
  assert.strictEqual(firefoxPreflight.headers['access-control-allow-origin'], FIREFOX_ORIGIN);

  const wrongChromium = await send('OPTIONS', '/api/v1/browser/pairing-sessions', {
    headers: { origin: 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', 'access-control-request-method': 'POST' },
  });
  assert.strictEqual(wrongChromium.status, 204);
  assert.strictEqual(wrongChromium.headers['access-control-allow-origin'], undefined);
  assert.strictEqual(wrongChromium.headers['access-control-allow-methods'], undefined);
  assert.strictEqual(wrongChromium.headers['vary'], 'Origin');

  const badFirefox = await send('OPTIONS', '/api/v1/browser/pairing-sessions', {
    headers: { origin: 'moz-extension://not-a-uuid', 'access-control-request-method': 'POST' },
  });
  assert.strictEqual(badFirefox.headers['access-control-allow-origin'], undefined);

  const unknownPath = await send('OPTIONS', '/api/v1/nope', { headers: { origin: chromiumOrigin } });
  assertError(unknownPath, 404, 'NOT_FOUND');

  const disallowed = await send('POST', '/api/v1/browser/pairing-sessions', {
    headers: { origin: 'https://evil.example', 'x-mx-request-id': nodeCrypto.randomUUID() },
    body: {},
  });
  assert.strictEqual(disallowed.status, 400);
  assert.strictEqual(disallowed.headers['access-control-allow-origin'], undefined);
  assert.strictEqual(disallowed.headers['vary'], 'Origin');

  const allowed = await send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { origin: chromiumOrigin, 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assert.strictEqual(allowed.status, 404);
  assert.strictEqual(allowed.headers['access-control-allow-origin'], chromiumOrigin);
  assert.strictEqual(allowed.headers['access-control-expose-headers'], 'etag, retry-after');
  assert.strictEqual(allowed.headers['access-control-allow-credentials'], undefined);

  // CORS never authorizes: a preflighted but unauthenticated Android route still fails auth.
  const unauthReq = nodeCrypto.randomUUID();
  const unauth = await send('GET', '/api/v1/android/browser-devices', {
    headers: { origin: chromiumOrigin, 'x-mx-request-id': unauthReq },
  });
  assertError(unauth, 401, 'UNAUTHENTICATED', unauthReq);
});

test('observability: request, rejection and state-transition events use closed tokens and never log secrets', async () => {
  const unknown = await send('GET', '/api/v1/nope', { headers: { 'x-mx-request-id': nodeCrypto.randomUUID() } });
  assertError(unknown, 404, 'NOT_FOUND');
  assert.deepStrictEqual(logLines.at(-1), {
    level: 'warn', event: 'request_rejected', area: 'browserApi', route: 'unmatched', status: 404, code: 'NOT_FOUND',
  });

  const missingRequestId = await send('POST', '/api/v1/browser/pairing-sessions');
  assertError(missingRequestId, 400, 'VALIDATION_FAILED');
  assert.deepStrictEqual(logLines.at(-1), {
    level: 'warn', event: 'request_rejected', area: 'browserApi',
    route: 'POST /api/v1/browser/pairing-sessions', status: 400, code: 'VALIDATION_FAILED',
  });

  const manifest = await send('GET', '/api/v1/browser/datasets/current/manifest', {
    headers: { 'x-mx-request-id': nodeCrypto.randomUUID() },
  });
  assertError(manifest, 404, 'NOT_FOUND');
  assert.deepStrictEqual(logLines.at(-1), {
    level: 'warn', event: 'request_rejected', area: 'browserApi',
    route: 'GET /api/v1/browser/datasets/current/manifest', status: 404, code: 'NOT_FOUND',
  });

  const session = await createSession();
  assert.strictEqual(session.res.status, 201);
  const created = jsonOf(session.res);
  assert.deepStrictEqual(
    logLines.find((line) => line.event === 'request' && line.route === 'POST /api/v1/browser/pairing-sessions'),
    { level: 'info', event: 'request', area: 'browserApi', route: 'POST /api/v1/browser/pairing-sessions', status: 201 },
  );
  assert.deepStrictEqual(logLines.find((line) => line.event === 'pairing_session_created'), {
    level: 'info', event: 'pairing_session_created', area: 'browserApi', device: hashForLog(created.deviceId),
  });

  const capability = 'A'.repeat(32);
  const signal = await send('GET', `/api/v1/browser/uninstall-signal/${capability}`);
  assert.strictEqual(signal.status, 200);
  assert.deepStrictEqual(logLines.find((line) => line.event === 'uninstall_signal'), {
    level: 'info', event: 'uninstall_signal', area: 'browserApi', outcome: 'invalid',
  });

  logLines.length = 0;
  const paired = await pairedDevice();
  const events = logLines.map((line) => line.event);
  for (const expected of ['pairing_session_created', 'policy_key_registered', 'pairing_approved', 'pairing_completed']) {
    assert.ok(events.includes(expected), `missing event ${expected}`);
  }
  assert.deepStrictEqual(logLines.find((line) => line.event === 'policy_key_registered'), {
    level: 'info', event: 'policy_key_registered', area: 'browserApi', account: hashForLog(UID_OWNER),
    status: 'registered', rotated: false, replayed: false, revokedDevices: 0,
  });
  const approvedLine = logLines.find((line) => line.event === 'pairing_approved');
  assert.strictEqual(approvedLine.account, hashForLog(UID_OWNER));
  assert.strictEqual(approvedLine.device, hashForLog(paired.deviceId));

  const everything = JSON.stringify(logLines);
  for (const secret of [capability, created.pairingCapability, created.serverNonce, session.requestId]) {
    assert.ok(!everything.includes(secret), 'secret value must never appear in logs');
  }
  assert.ok(!everything.includes(UID_OWNER), 'raw account uid must never appear in logs');
});
