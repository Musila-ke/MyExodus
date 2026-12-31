// Browser pairing flow coverage (plan §6.1, §8.5, §8.7, §8.13): the create → poll → SAS →
// confirm → pin state machine against an in-process protocol peer that mirrors the backend's
// pairing routes (strict JCS bodies, real P-256 proofs, capability checks), plus the protocol
// helpers and the fail-closed cases (transcript mismatch, envelope mismatch, expiry, replay).
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { IDBFactory } from 'fake-indexeddb';
import { openDatabase } from '../../src/core/persistence/database.ts';
import {
  readAllStoreRecords,
  readStoredStatus,
} from '../../src/core/persistence/repositories.ts';
import {
  DEVICE_KEYS_STORE,
  createDeviceKeyRecord,
  listDeviceKeyRecords,
  saveDeviceKeyRecord,
} from '../../src/core/crypto/deviceKeys.ts';
import { base64UrlToBytes, bytesToBase64Url, utf8Encode } from '../../src/core/crypto/encoding.ts';
import { deriveSharedSecret, importEcdhPublicKey } from '../../src/core/crypto/ecdh.ts';
import { encryptEnvelope, envelopeHeaderToJson, parseEnvelopeHeader } from '../../src/core/crypto/envelope.ts';
import {
  parsePolicySnapshot,
  policyDigestHex,
  policyJcsBytes,
  signedPolicyPayloadToJson,
} from '../../src/core/crypto/policy.ts';
import { canonicalize } from '../../src/core/crypto/jcs.ts';
import { computeSasResult } from '../../src/core/crypto/sas.ts';
import { UUID_RE } from '../../src/core/crypto/schema.ts';
import {
  POLICY_CURRENT_ID,
  POLICY_PREVIOUS_ID,
  POLICY_STORE,
  readPolicyEnrollment,
  readVerifiedPolicyRecord,
} from '../../src/core/policy/store.ts';
import { createPairingFlow } from '../../src/core/pairing/flow.ts';
import {
  isSafeBrowserLabel,
  pairCompleteSigningMessage,
  pairingQrJson,
  sanitizeBrowserVersion,
  signingKeyFingerprintHex,
} from '../../src/core/pairing/protocol.ts';
import {
  isRuntimeMessage,
  MESSAGE_PAIRING_CANCEL,
  MESSAGE_PAIRING_CONFIRM,
  MESSAGE_PAIRING_POLL,
  MESSAGE_PAIRING_START,
  MESSAGE_PAIRING_STATE,
} from '../../src/core/messages.ts';
import {
  CLEANUP_PENDING_ID,
  writeCleanupPending,
} from '../../src/core/revocation/cleanup.ts';

const require = createRequire(import.meta.url);
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const { parseStrictJson } = require('../../../functions/browser-extension/json.js');

const API_BASE = 'https://myexodus-53804.web.app';
const ACCOUNT_UID = 'uid-pair-account';
const EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ANDROID_KEY_ID = 'android-policy-key-pair-1';
const SERVER_TIME = Date.UTC(2026, 11, 28, 9, 0, 0);
const LOCAL_NOW = SERVER_TIME + 5000;
const QR_KEYS = [
  'protocolVersion', 'sessionId', 'pairingCapability', 'serverNonce', 'deviceId',
  'browserFamily', 'browserLabel', 'browserEcdhPublicKey', 'browserSigningPublicKey',
  'expiresAtServerMs',
].sort();
const CREATE_KEYS = [
  'protocolVersion', 'browserFamily', 'browserVersion', 'browserLabel',
  'browserEcdhPublicKey', 'browserSigningPublicKey',
].sort();

const control = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    keyId: 'control-key-1',
    privateKey,
    pinned: { keyId: 'control-key-1', spkiBase64: Buffer.from(der).toString('base64') },
  };
})();

const foreignControl = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { keyId: 'control-key-1', privateKey, publicKey };
})();

function headersOf(entries = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(entries)) lower[key.toLowerCase()] = value;
  return { get: (name) => lower[String(name).toLowerCase()] ?? null };
}

async function freshDb() {
  globalThis.indexedDB = new IDBFactory();
  return openDatabase();
}

async function makeSigner() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  return { keys, publicKeyBase64Url: bytesToBase64Url(point) };
}

function basePolicy(revision, deviceId, overrides = {}) {
  return {
    schemaVersion: 1,
    accountUid: ACCOUNT_UID,
    deviceId,
    policyEpoch: EPOCH,
    revision,
    issuedAtUtc: '2026-12-28T09:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: false },
    personalRestrictions: [],
    allowList: [],
    ...overrides,
  };
}

async function buildEnvelopeForBrowser({ browserEcdhPublicKey, signer, policy }) {
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephemeralPoint = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const parsedPolicy = parsePolicySnapshot(policy);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.keys.privateKey, policyJcsBytes(parsedPolicy)),
  );
  const header = parseEnvelopeHeader({
    protocol: 'myexodus-browser-v1',
    accountUid: policy.accountUid,
    deviceId: policy.deviceId,
    policyEpoch: policy.policyEpoch,
    revision: policy.revision,
    schemaVersion: 1,
    issuedAtUtc: policy.issuedAtUtc,
    androidPolicyKeyId: ANDROID_KEY_ID,
    ephemeralEcdhPublicKey: bytesToBase64Url(ephemeralPoint),
    nonce: bytesToBase64Url(nonce),
  });
  const plaintext = utf8Encode(
    canonicalize(signedPolicyPayloadToJson({ policy: parsedPolicy, signature: bytesToBase64Url(signature) })),
  );
  const shared = await deriveSharedSecret(
    ephemeral.privateKey,
    await importEcdhPublicKey(base64UrlToBytes(browserEcdhPublicKey)),
  );
  const ciphertext = await encryptEnvelope(shared, header, plaintext);
  return {
    envelope: { header: envelopeHeaderToJson(header), ciphertext: bytesToBase64Url(ciphertext) },
    digestHex: await policyDigestHex(parsedPolicy),
  };
}

function makePairingPeer(options = {}) {
  const state = {
    serverTimeMs: options.serverTimeMs ?? SERVER_TIME,
    proofSigner: options.proofSigner ?? control,
    session: null,
    pollState: 'waiting_for_android',
    transcript: null,
    envelope: null,
    approval: null,
    createErrors: [],
    pollErrors: [],
    completeErrors: [],
    completed: false,
    completedRequestId: null,
    completionResult: null,
    createCalls: [],
    pollCalls: [],
    completeCalls: [],
  };
  const jsonResponse = (status, obj) => ({
    status,
    headers: headersOf({ 'content-type': 'application/json; charset=utf-8' }),
    text: async () => JSON.stringify(obj),
  });
  const errorResponse = (status, code, correlationId) =>
    jsonResponse(status, {
      error: { code, message: 'Request failed.', retryable: status === 429 || status === 503, correlationId },
    });
  const timeProof = (deviceId, requestId) =>
    serverProtocol.buildTimeProof({
      controlKey: state.proofSigner,
      deviceId,
      requestId,
      serverTimeMs: state.serverTimeMs,
    });
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const rawBody = init.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body);
    const headers = init.headers;
    const requestId = headers['x-mx-request-id'];
    if (parsed.pathname === '/api/v1/browser/pairing-sessions' && init.method === 'POST') {
      const bodyText = rawBody.toString('utf8');
      const body = parseStrictJson(bodyText);
      state.createCalls.push({ requestId, body, bodyText, contentType: headers['content-type'] });
      if (state.createErrors.length > 0) {
        const error = state.createErrors.shift();
        return errorResponse(error.status, error.code, requestId);
      }
      const session = {
        sessionId: nodeCrypto.randomBytes(24).toString('base64url'),
        pairingCapability: nodeCrypto.randomBytes(32).toString('base64url'),
        serverNonce: nodeCrypto.randomBytes(32).toString('base64url'),
        deviceId: nodeCrypto.randomUUID(),
        browserFamily: body.browserFamily,
        browserVersion: body.browserVersion,
        browserLabel: body.browserLabel,
        browserEcdhPublicKey: body.browserEcdhPublicKey,
        browserSigningPublicKey: body.browserSigningPublicKey,
        expiresAtServerMs: state.serverTimeMs + 5 * 60_000,
      };
      state.session = session;
      return jsonResponse(201, {
        sessionId: session.sessionId,
        pairingCapability: session.pairingCapability,
        serverNonce: session.serverNonce,
        deviceId: session.deviceId,
        expiresAtServerMs: session.expiresAtServerMs,
        serverTimeMs: state.serverTimeMs,
        serverTimeProof: timeProof(session.deviceId, requestId),
      });
    }
    const session = state.session;
    if (session !== null && parsed.pathname === `/api/v1/browser/pairing-sessions/${session.sessionId}` && init.method === 'GET') {
      state.pollCalls.push({ requestId, capability: headers['x-mx-pairing-capability'] });
      if (headers['x-mx-pairing-capability'] !== session.pairingCapability) {
        return errorResponse(401, 'PAIRING_CAPABILITY_INVALID', requestId);
      }
      if (state.pollErrors.length > 0) {
        const error = state.pollErrors.shift();
        return errorResponse(error.status, error.code, requestId);
      }
      const approved = state.pollState === 'approved' || state.pollState === 'completed';
      return jsonResponse(200, {
        sessionId: session.sessionId,
        state: state.pollState,
        deviceId: session.deviceId,
        expiresAtServerMs: session.expiresAtServerMs,
        androidPolicyKeyId: approved ? state.approval.androidPolicyKeyId : null,
        androidPolicyPublicKey: approved ? state.approval.androidPolicyPublicKey : null,
        policyEpoch: approved ? state.approval.policyEpoch : null,
        initialPolicyRevision: approved ? state.approval.initialPolicyRevision : null,
        initialPolicyDigest: approved ? state.approval.initialPolicyDigest : null,
        sasTranscript: approved ? state.transcript : null,
        initialPolicyEnvelope: approved ? state.envelope : null,
        serverTimeMs: state.serverTimeMs,
        serverTimeProof: timeProof(session.deviceId, requestId),
      });
    }
    if (session !== null && parsed.pathname === `/api/v1/browser/pairing-sessions/${session.sessionId}/complete` && init.method === 'POST') {
      const bodyText = rawBody.toString('utf8');
      const body = parseStrictJson(bodyText);
      state.completeCalls.push({
        requestId,
        capability: headers['x-mx-pairing-capability'],
        contentType: headers['content-type'],
        body,
        bodyText,
      });
      if (headers['x-mx-pairing-capability'] !== session.pairingCapability) {
        return errorResponse(401, 'PAIRING_CAPABILITY_INVALID', requestId);
      }
      if (state.completeErrors.length > 0) {
        const error = state.completeErrors.shift();
        return errorResponse(error.status, error.code, requestId);
      }
      if (body.sasConfirmed !== true) return errorResponse(400, 'SAS_NOT_CONFIRMED', requestId);
      const transcriptDigest = nodeCrypto
        .createHash('sha256')
        .update(Buffer.from(canonicalize(state.transcript), 'utf8'))
        .digest('hex');
      const message = serverProtocol.pairCompleteSigningMessage(
        session.sessionId,
        session.deviceId,
        transcriptDigest,
        requestId,
        session.serverNonce,
      );
      const proofOk = serverCrypto.verifyP256P1363(
        Buffer.from(base64UrlToBytes(session.browserSigningPublicKey)),
        Buffer.from(message, 'utf8'),
        Buffer.from(base64UrlToBytes(body.deviceProof)),
      );
      if (!proofOk) return errorResponse(401, 'DEVICE_PROOF_INVALID', requestId);
      if (state.completed) {
        if (state.completedRequestId === requestId) return jsonResponse(201, state.completionResult);
        return errorResponse(409, 'PAIRING_CONSUMED', requestId);
      }
      state.completed = true;
      state.completedRequestId = requestId;
      state.completionResult = {
        deviceId: session.deviceId,
        state: 'paired',
        policyEpoch: state.approval.policyEpoch,
        androidPolicyKeyId: state.approval.androidPolicyKeyId,
        completedAtServerMs: state.serverTimeMs,
        serverTimeMs: state.serverTimeMs,
        serverTimeProof: timeProof(session.deviceId, requestId),
      };
      return jsonResponse(201, state.completionResult);
    }
    throw new Error(`unexpected pairing request ${init.method} ${url}`);
  };
  return { state, fetchImpl };
}

async function approve(peer, options = {}) {
  const session = peer.state.session;
  const policy = options.policy ?? basePolicy('1', session.deviceId);
  const signer = options.signer ?? (await makeSigner());
  const env = await buildEnvelopeForBrowser({
    browserEcdhPublicKey: session.browserEcdhPublicKey,
    signer,
    policy: options.envelopePolicy ?? policy,
  });
  const transcript = serverProtocol.sasTranscriptOf({
    sessionId: session.sessionId,
    serverNonce: session.serverNonce,
    androidUid: ACCOUNT_UID,
    deviceId: session.deviceId,
    browserFamily: session.browserFamily,
    browserEcdhPublicKey: session.browserEcdhPublicKey,
    browserSigningPublicKey: session.browserSigningPublicKey,
    androidPolicyKeyId: ANDROID_KEY_ID,
    androidPolicyPublicKey: signer.publicKeyBase64Url,
    policyEpoch: policy.policyEpoch,
    initialPolicyRevision: policy.revision,
    initialPolicyDigest: env.digestHex,
  });
  peer.state.approval = {
    androidPolicyKeyId: ANDROID_KEY_ID,
    androidPolicyPublicKey: signer.publicKeyBase64Url,
    policyEpoch: policy.policyEpoch,
    initialPolicyRevision: policy.revision,
    initialPolicyDigest: env.digestHex,
  };
  peer.state.transcript = options.mutateTranscript ? options.mutateTranscript(transcript) : transcript;
  peer.state.envelope = env.envelope;
  peer.state.pollState = 'approved';
  return { transcript: peer.state.transcript, digestHex: env.digestHex, signer };
}

function makeFlow(db, peer, options = {}) {
  const clock = options.clock ?? { now: LOCAL_NOW };
  const paired = [];
  const flow = createPairingFlow({
    openDb: async () => db,
    browserFamily: options.family ?? 'chromium',
    apiBaseUrl: API_BASE,
    controlKey: control.pinned,
    browserVersion: 'chrome-150.0.7871.125',
    nowMs: () => clock.now,
    fetchImpl: peer.fetchImpl,
    onPaired: options.onPaired ?? (() => {
      paired.push(true);
      return 'synced';
    }),
  });
  return { flow, clock, paired };
}

async function dumpAllStores(db) {
  const out = [];
  for (const name of Array.from(db.objectStoreNames)) {
    out.push({ name, records: await readAllStoreRecords(db, name) });
  }
  return out;
}

test('protocol helpers: QR payload, signing message, label and version sanitising', async () => {
  assert.equal(isSafeBrowserLabel('Chrome on macOS'), true);
  assert.equal(isSafeBrowserLabel(''), false);
  assert.equal(isSafeBrowserLabel('a'.repeat(80)), true);
  assert.equal(isSafeBrowserLabel('a'.repeat(81)), false);
  assert.equal(isSafeBrowserLabel('bad\nlabel'), false);
  assert.equal(isSafeBrowserLabel('bad' + String.fromCharCode(0x7f) + 'label'), false);

  assert.equal(sanitizeBrowserVersion('  chrome-150' + String.fromCharCode(0) + '.0.1 \n'), 'chrome-150.0.1');
  assert.equal(sanitizeBrowserVersion(String.fromCharCode(1)), 'unknown');
  assert.equal(sanitizeBrowserVersion('v'.repeat(70)).length, 64);

  const point = await (async () => {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  })();
  const payload = {
    protocolVersion: 'myexodus-browser-v1',
    sessionId: 'A'.repeat(32),
    pairingCapability: 'B'.repeat(43),
    serverNonce: 'C'.repeat(43),
    deviceId: '11111111-2222-4333-8444-555555555555',
    browserFamily: 'chromium',
    browserLabel: 'Chrome on macOS',
    browserEcdhPublicKey: point,
    browserSigningPublicKey: point,
    expiresAtServerMs: 1_800_000_000_000,
  };
  const json = pairingQrJson(payload);
  assert.deepEqual(Object.keys(JSON.parse(json)).sort(), QR_KEYS);
  assert.equal(json, canonicalize(payload));

  assert.equal(
    pairCompleteSigningMessage('session-1', 'device-1', 'ab'.repeat(32), 'req-1', 'nonce-1'),
    'MYEXODUS-PAIR-COMPLETE-V1\nsession-1\ndevice-1\n' + 'ab'.repeat(32) + '\nreq-1\nnonce-1',
  );

  const expectedFingerprint = nodeCrypto
    .createHash('sha256')
    .update(Buffer.from(base64UrlToBytes(point)))
    .digest('hex');
  assert.equal(await signingKeyFingerprintHex(point), expectedFingerprint);

  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_STATE }), true);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_START, browserLabel: 'Chrome' }), true);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_START, browserLabel: 'Chrome', rePair: true }), true);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_START, browserLabel: 'Chrome', rePair: 'yes' }), false);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_START }), false);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_POLL }), true);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_CONFIRM }), true);
  assert.equal(isRuntimeMessage({ type: MESSAGE_PAIRING_CANCEL }), true);
  assert.equal(isRuntimeMessage({ type: 'MX_OTHER' }), false);
});

test('full pairing flow: create, poll approval, SAS, confirm, pin enrollment and keys', async () => {
  const db = await freshDb();
  const otherKey = await createDeviceKeyRecord({
    deviceId: '22222222-3333-4444-8555-666666666666',
    androidPolicyKeyId: 'android-policy-key-other-1',
    policyEpoch: EPOCH,
    createdAtMs: 1,
  });
  await saveDeviceKeyRecord(db, otherKey);

  const peer = makePairingPeer();
  const { flow, paired, clock } = makeFlow(db, peer);

  const initial = flow.snapshot();
  assert.equal(initial.phase, 'idle');
  assert.equal(initial.qrPayload, null);
  assert.equal(initial.sasCode, null);
  assert.equal(initial.syncStatus, null);

  // An active pairing already exists — plain start is refused, rePair proceeds.
  const refused = await flow.start('Chrome on macOS');
  assert.equal(refused.phase, 'already_paired');
  assert.equal(refused.errorCode, 'already_paired');
  assert.equal(refused.pairedDeviceId, otherKey.deviceId);
  assert.equal(peer.state.createCalls.length, 0);

  const started = await flow.start('Chrome on macOS', { rePair: true });
  assert.equal(started.phase, 'awaiting_scan');
  assert.equal(started.sasCode, null);
  assert.equal(started.browserLabel, 'Chrome on macOS');
  assert.ok(started.qrPayload);
  assert.ok(started.signingKeyFingerprintHex);

  assert.equal(peer.state.createCalls.length, 1);
  const createCall = peer.state.createCalls[0];
  assert.equal(createCall.contentType, 'application/json');
  assert.match(createCall.requestId, UUID_RE);
  assert.deepEqual(Object.keys(createCall.body).sort(), CREATE_KEYS);
  assert.equal(createCall.bodyText, canonicalize(createCall.body));
  assert.equal(createCall.body.protocolVersion, 'myexodus-browser-v1');
  assert.equal(createCall.body.browserFamily, 'chromium');
  assert.equal(createCall.body.browserVersion, 'chrome-150.0.7871.125');
  assert.equal(createCall.body.browserLabel, 'Chrome on macOS');

  const session = peer.state.session;
  const qr = JSON.parse(started.qrPayload);
  assert.deepEqual(Object.keys(qr).sort(), QR_KEYS);
  assert.deepEqual(qr, {
    protocolVersion: 'myexodus-browser-v1',
    sessionId: session.sessionId,
    pairingCapability: session.pairingCapability,
    serverNonce: session.serverNonce,
    deviceId: session.deviceId,
    browserFamily: 'chromium',
    browserLabel: 'Chrome on macOS',
    browserEcdhPublicKey: createCall.body.browserEcdhPublicKey,
    browserSigningPublicKey: createCall.body.browserSigningPublicKey,
    expiresAtServerMs: session.expiresAtServerMs,
  });
  const expectedFingerprint = await signingKeyFingerprintHex(createCall.body.browserSigningPublicKey);
  assert.equal(started.signingKeyFingerprintHex, expectedFingerprint);
  assert.equal(started.expiresAtServerMs, session.expiresAtServerMs);
  assert.equal(started.remainingSeconds, 300);
  clock.now += 10_000;
  assert.equal(flow.snapshot().remainingSeconds, 290);
  clock.now -= 10_000;

  const waiting = await flow.poll();
  assert.equal(waiting.phase, 'awaiting_scan');
  assert.equal(waiting.sasCode, null);
  assert.equal(peer.state.pollCalls.length, 1);
  assert.equal(peer.state.pollCalls[0].capability, session.pairingCapability);
  assert.match(peer.state.pollCalls[0].requestId, UUID_RE);

  const { transcript, digestHex, signer } = await approve(peer);
  const approved = await flow.poll();
  assert.equal(approved.phase, 'approved');
  assert.equal(approved.qrPayload, null);
  const expectedSas = serverProtocol.sasFromTranscript(transcript);
  const clientSas = await computeSasResult(transcript);
  assert.equal(expectedSas.code, clientSas.code);
  assert.equal(approved.sasCode, expectedSas.code);
  assert.match(approved.sasCode, /^[0-9]{8}$/);

  const pending = flow.snapshot();
  assert.equal(pending.phase, 'approved');

  const completed = await flow.confirm();
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.sasCode, null);
  assert.equal(completed.syncStatus, 'synced');
  assert.equal(paired.length, 1);
  assert.equal(peer.state.completeCalls.length, 1);

  const completeCall = peer.state.completeCalls[0];
  assert.equal(completeCall.contentType, 'application/json');
  assert.equal(completeCall.capability, session.pairingCapability);
  assert.match(completeCall.requestId, UUID_RE);
  assert.deepEqual(Object.keys(completeCall.body).sort(), ['deviceProof', 'requestId', 'sasConfirmed']);
  assert.equal(completeCall.bodyText, canonicalize(completeCall.body));
  assert.equal(completeCall.body.requestId, completeCall.requestId);
  assert.equal(completeCall.body.sasConfirmed, true);
  const transcriptDigest = nodeCrypto
    .createHash('sha256')
    .update(Buffer.from(canonicalize(transcript), 'utf8'))
    .digest('hex');
  const message = pairCompleteSigningMessage(
    session.sessionId,
    session.deviceId,
    transcriptDigest,
    completeCall.requestId,
    session.serverNonce,
  );
  assert.equal(
    serverCrypto.verifyP256P1363(
      Buffer.from(base64UrlToBytes(session.browserSigningPublicKey)),
      Buffer.from(message, 'utf8'),
      Buffer.from(base64UrlToBytes(completeCall.body.deviceProof)),
    ),
    true,
  );

  const enrollment = await readPolicyEnrollment(db);
  assert.ok(enrollment);
  assert.equal(enrollment.accountUid, ACCOUNT_UID);
  assert.equal(enrollment.deviceId, session.deviceId);
  assert.equal(enrollment.policyEpoch, EPOCH);
  assert.equal(enrollment.androidPolicyKeyId, ANDROID_KEY_ID);
  assert.equal(enrollment.androidPolicyPublicKey, signer.publicKeyBase64Url);
  assert.equal(enrollment.initialRevision, '1');
  assert.equal(enrollment.initialPolicyDigestHex, digestHex);

  const verified = await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID);
  assert.ok(verified);
  assert.equal(verified.revision, '1');
  assert.equal(verified.policyDigestHex, digestHex);
  assert.equal(verified.policyEpoch, EPOCH);
  assert.equal(verified.header.deviceId, session.deviceId);
  const previous = await readVerifiedPolicyRecord(db, POLICY_PREVIOUS_ID);
  assert.equal(previous, null);

  const keys = await listDeviceKeyRecords(db);
  assert.equal(keys.length, 2);
  const current = keys.find((record) => record.deviceId === session.deviceId);
  assert.ok(current);
  assert.equal(current.state, 'active');
  assert.equal(current.ecdhPublicKey, createCall.body.browserEcdhPublicKey);
  assert.equal(current.signingPublicKey, createCall.body.browserSigningPublicKey);
  assert.equal(current.androidPolicyKeyId, ANDROID_KEY_ID);
  assert.equal(current.policyEpoch, EPOCH);
  assert.ok(typeof current.ecdhPrivateKey === 'object' || typeof current.ecdhPrivateKey === 'string');
  const demoted = keys.find((record) => record.deviceId === otherKey.deviceId);
  assert.equal(demoted.state, 'recovery_required');

  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'paired');

  const stores = await dumpAllStores(db);
  for (const store of stores) {
    const serialized = JSON.stringify(store.records);
    assert.equal(serialized.includes(session.pairingCapability), false, `${store.name} persisted the capability`);
  }
  const deviceStoreNames = stores.map((store) => store.name);
  assert.ok(deviceStoreNames.includes(DEVICE_KEYS_STORE));
  assert.ok(deviceStoreNames.includes(POLICY_STORE));
});

test('already-paired guard: state reports the pairing and start refuses until rePair is chosen', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);

  assert.equal((await flow.state()).phase, 'idle');

  await flow.start('Chrome on macOS');
  await approve(peer);
  await flow.poll();
  assert.equal((await flow.confirm()).phase, 'completed');
  const deviceId = peer.state.session.deviceId;

  // A fresh flow instance simulates the background worker restarting after the pairing.
  const peer2 = makePairingPeer();
  const { flow: reopened } = makeFlow(db, peer2);
  const state = await reopened.state();
  assert.equal(state.phase, 'already_paired');
  assert.equal(state.pairedDeviceId, deviceId);
  assert.equal(state.pairedBrowserLabel, 'Chrome on macOS');
  assert.equal(reopened.snapshot().phase, 'already_paired');

  const refused = await reopened.start('Chrome on macOS');
  assert.equal(refused.phase, 'already_paired');
  assert.equal(refused.errorCode, 'already_paired');
  assert.equal(refused.pairedDeviceId, deviceId);
  assert.equal(refused.pairedBrowserLabel, 'Chrome on macOS');
  assert.equal(peer2.state.createCalls.length, 0);

  const again = await reopened.start('Chrome on macOS', { rePair: true });
  assert.equal(again.phase, 'awaiting_scan');
  assert.equal(again.errorCode, null);
  assert.equal(peer2.state.createCalls.length, 1);
});

test('already-paired guard: a pairing awaiting revocation cleanup does not block pairing again', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');
  await approve(peer);
  await flow.poll();
  assert.equal((await flow.confirm()).phase, 'completed');

  await writeCleanupPending(db, {
    id: CLEANUP_PENDING_ID,
    receiptId: '33333333-4444-4555-8666-777777777777',
    deviceId: peer.state.session.deviceId,
    accountUid: ACCOUNT_UID,
    policyEpoch: EPOCH,
    revokedAtServerMs: SERVER_TIME,
    reasonCode: 'android_revoked',
    ackRequestId: '44444444-5555-4666-8777-888888888888',
    recordedAtLocalMs: SERVER_TIME,
  });

  const peer2 = makePairingPeer();
  const { flow: reopened } = makeFlow(db, peer2);
  assert.equal((await reopened.state()).phase, 'idle');
  const started = await reopened.start('Chrome on macOS');
  assert.equal(started.phase, 'awaiting_scan');
});

test('transcript mismatch fails closed with sas_mismatch and writes nothing', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');

  const otherPointKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const otherPoint = bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', otherPointKeys.publicKey)));
  await approve(peer, {
    mutateTranscript: (transcript) => ({ ...transcript, browserEcdhPublicKey: otherPoint }),
  });

  const failed = await flow.poll();
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.errorCode, 'sas_mismatch');
  assert.equal(failed.qrPayload, null);
  assert.equal(failed.sasCode, null);

  const again = await flow.confirm();
  assert.equal(again.phase, 'failed');
  assert.equal(peer.state.completeCalls.length, 0);
  assert.equal(await readPolicyEnrollment(db), null);
  assert.equal(await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID), null);
  assert.deepEqual(await listDeviceKeyRecords(db), []);
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'unpaired');

  const db2 = await freshDb();
  const peer2 = makePairingPeer();
  const second = makeFlow(db2, peer2);
  await second.flow.start('Chrome on macOS');
  await approve(peer2, {
    mutateTranscript: (transcript) => ({
      ...transcript,
      initialPolicyDigest: transcript.initialPolicyDigest === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64),
    }),
  });
  const mismatched = await second.flow.poll();
  assert.equal(mismatched.phase, 'failed');
  assert.equal(mismatched.errorCode, 'sas_mismatch');
  assert.equal(await readPolicyEnrollment(db2), null);
});

test('initial policy envelope mismatch fails before pinning anything', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');

  const deviceId = peer.state.session.deviceId;
  await approve(peer, {
    policy: basePolicy('1', deviceId),
    envelopePolicy: basePolicy('2', deviceId),
  });

  const approved = await flow.poll();
  assert.equal(approved.phase, 'approved');
  assert.ok(approved.sasCode);

  const failed = await flow.confirm();
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.errorCode, 'initial_policy_mismatch');
  assert.equal(peer.state.completeCalls.length, 1);
  assert.equal(await readPolicyEnrollment(db), null);
  assert.equal(await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID), null);
  assert.deepEqual(await listDeviceKeyRecords(db), []);
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'unpaired');
});

test('retryable completion failures replay the identical requestId and proof', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');
  await approve(peer);
  assert.equal((await flow.poll()).phase, 'approved');

  peer.state.completeErrors.push({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  const retried = await flow.confirm();
  assert.equal(retried.phase, 'approved');
  assert.equal(retried.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(peer.state.completeCalls.length, 1);

  const stillApproved = await flow.poll();
  assert.equal(stillApproved.phase, 'approved');
  assert.equal(stillApproved.errorCode, null);

  const completed = await flow.confirm();
  assert.equal(completed.phase, 'completed');
  assert.equal(peer.state.completeCalls.length, 2);
  const first = peer.state.completeCalls[0];
  const second = peer.state.completeCalls[1];
  assert.equal(first.requestId, second.requestId);
  assert.equal(first.bodyText, second.bodyText);
  assert.equal(second.body.requestId, second.requestId);

  const replay = await flow.confirm();
  assert.equal(replay.phase, 'completed');
  assert.equal(peer.state.completeCalls.length, 2);
});

test('a completed session seen without our completion is refused as consumed', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');
  await approve(peer);
  assert.equal((await flow.poll()).phase, 'approved');

  peer.state.pollState = 'completed';
  peer.state.completed = true;
  peer.state.completedRequestId = nodeCrypto.randomUUID();
  const refused = await flow.poll();
  assert.equal(refused.phase, 'failed');
  assert.equal(refused.errorCode, 'PAIRING_CONSUMED');
  assert.equal(await readPolicyEnrollment(db), null);
});

test('polls surface waiting, retryable and terminal server errors correctly', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');

  peer.state.pollErrors.push({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  const retryable = await flow.poll();
  assert.equal(retryable.phase, 'awaiting_scan');
  assert.equal(retryable.errorCode, 'SERVICE_UNAVAILABLE');
  assert.ok(retryable.qrPayload);

  const recovered = await flow.poll();
  assert.equal(recovered.phase, 'awaiting_scan');
  assert.equal(recovered.errorCode, null);

  peer.state.pollState = 'expired';
  const expired = await flow.poll();
  assert.equal(expired.phase, 'expired');
  assert.equal(expired.errorCode, 'PAIRING_EXPIRED');
  assert.equal(expired.qrPayload, null);

  const pollsAfterExpiry = peer.state.pollCalls.length;
  const repeat = await flow.poll();
  assert.equal(repeat.phase, 'expired');
  assert.equal(peer.state.pollCalls.length, pollsAfterExpiry);

  const db2 = await freshDb();
  const peer2 = makePairingPeer();
  const second = makeFlow(db2, peer2);
  await second.flow.start('Chrome on macOS');
  peer2.state.pollState = 'cancelled';
  const cancelled = await second.flow.poll();
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal(cancelled.errorCode, null);

  const db3 = await freshDb();
  const peer3 = makePairingPeer();
  const third = makeFlow(db3, peer3);
  await third.flow.start('Chrome on macOS');
  peer3.state.pollErrors.push({ status: 404, code: 'NOT_FOUND' });
  const fatal = await third.flow.poll();
  assert.equal(fatal.phase, 'failed');
  assert.equal(fatal.errorCode, 'NOT_FOUND');
});

test('cancel discards the pending session and ignores later polls and confirms', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);
  await flow.start('Chrome on macOS');
  assert.equal(flow.snapshot().phase, 'awaiting_scan');

  const cancelled = await flow.cancel();
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal(cancelled.qrPayload, null);
  assert.equal(cancelled.errorCode, null);
  assert.equal(cancelled.sasCode, null);

  const before = peer.state.pollCalls.length;
  const pollAfter = await flow.poll();
  assert.equal(pollAfter.phase, 'cancelled');
  assert.equal(peer.state.pollCalls.length, before);
  const confirmAfter = await flow.confirm();
  assert.equal(confirmAfter.phase, 'cancelled');
  assert.equal(peer.state.completeCalls.length, 0);
  assert.equal(await readPolicyEnrollment(db), null);
});

test('start rejects invalid labels and unverifiable server time proofs', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  const { flow } = makeFlow(db, peer);

  const invalid = await flow.start('   ');
  assert.equal(invalid.phase, 'idle');
  assert.equal(invalid.errorCode, 'browser_label_invalid');
  assert.equal(peer.state.createCalls.length, 0);

  const tooLong = await flow.start('a'.repeat(81));
  assert.equal(tooLong.phase, 'idle');
  assert.equal(tooLong.errorCode, 'browser_label_invalid');

  const foreignPeer = makePairingPeer({ proofSigner: foreignControl });
  const second = makeFlow(db, foreignPeer);
  const rejected = await second.flow.start('Chrome on macOS');
  assert.equal(rejected.phase, 'idle');
  assert.equal(rejected.errorCode, 'time_proof_invalid');
  assert.equal(rejected.qrPayload, null);
  assert.equal(foreignPeer.state.createCalls.length, 1);

  const failingPeer = makePairingPeer();
  failingPeer.state.createErrors.push({ status: 400, code: 'VALIDATION_FAILED' });
  const third = makeFlow(db, failingPeer);
  const failed = await third.flow.start('Chrome on macOS');
  assert.equal(failed.phase, 'idle');
  assert.equal(failed.errorCode, 'VALIDATION_FAILED');
  assert.equal(failed.qrPayload, null);
});

test('confirm from a non-approved state is a no-op and storage failures keep the session retryable', async () => {
  const db = await freshDb();
  const peer = makePairingPeer();
  let dbAvailable = true;
  const flow = createPairingFlow({
    openDb: async () => {
      if (!dbAvailable) throw new Error('disk unavailable');
      return db;
    },
    browserFamily: 'chromium',
    apiBaseUrl: API_BASE,
    controlKey: control.pinned,
    browserVersion: 'chrome-150.0.7871.125',
    nowMs: () => LOCAL_NOW,
    fetchImpl: peer.fetchImpl,
  });
  const idleConfirm = await flow.confirm();
  assert.equal(idleConfirm.phase, 'idle');
  assert.equal(peer.state.completeCalls.length, 0);

  await flow.start('Chrome on macOS');
  const awaitingConfirm = await flow.confirm();
  assert.equal(awaitingConfirm.phase, 'awaiting_scan');
  assert.equal(peer.state.completeCalls.length, 0);

  await approve(peer);
  assert.equal((await flow.poll()).phase, 'approved');

  dbAvailable = false;
  const storageFailed = await flow.confirm();
  assert.equal(storageFailed.phase, 'approved');
  assert.equal(storageFailed.errorCode, 'storage_unavailable');
  assert.equal(peer.state.completeCalls.length, 1);
  assert.equal(peer.state.completed, true);

  dbAvailable = true;
  const replayed = await flow.confirm();
  assert.equal(replayed.phase, 'completed');
  assert.equal(peer.state.completeCalls.length, 2);
  assert.equal(peer.state.completeCalls[0].requestId, peer.state.completeCalls[1].requestId);
  assert.equal(peer.state.completeCalls[0].bodyText, peer.state.completeCalls[1].bodyText);
  assert.ok(await readPolicyEnrollment(db));
});
