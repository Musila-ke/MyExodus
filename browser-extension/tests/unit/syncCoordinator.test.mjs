// Step 11 integration coverage (plan §4.6, §4.7, §8.11, §8.14, §9): the sync coordinator
// against an in-process protocol peer — signed server-time proof gate, envelope verification
// and commit, dataset activation, ack journal, drift repair, timed-rule expiry decided only
// against verified server time, retry backoff, revocation/recovery outcomes and the local
// clock never upgrading freshness.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { IDBFactory } from 'fake-indexeddb';
import { openDatabase } from '../../src/core/persistence/database.ts';
import { META_KEYS, readMeta, readStoredStatus } from '../../src/core/persistence/repositories.ts';
import { createDeviceKeyRecord, saveDeviceKeyRecord } from '../../src/core/crypto/deviceKeys.ts';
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
import {
  POLICY_CURRENT_ID,
  POLICY_PREVIOUS_ID,
  readVerifiedPolicyRecord,
  writePolicyEnrollment,
} from '../../src/core/policy/store.ts';
import { readSyncState } from '../../src/core/sync/state.ts';
import { createSyncCoordinator } from '../../src/core/sync/coordinator.ts';
import { createRuleManager } from '../../src/core/filtering/ruleManager.ts';
import { createDatasetUpdater } from '../../src/core/dataset/updater.ts';
import { readActiveDatasetSummary } from '../../src/core/dataset/staging.ts';
import { parseActiveRuleState, readActivationJournal } from '../../src/core/filtering/activationJournal.ts';
import { buildManifest, signManifest, zeroCounts } from '../../scripts/lib/manifest.mjs';
import { FIXTURE_ATTRIBUTION, TEST_GENERATED_AT, TEST_KEY_ID } from '../dataset/helpers.mjs';

const require = createRequire(import.meta.url);
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const { parseStrictJson } = require('../../../functions/browser-extension/json.js');

const API_BASE = 'https://myexodus-53804.web.app';
const DATASET_BASE = 'https://dataset.example.test';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const ACCOUNT_UID = 'uid-sync-account';
const EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ANDROID_KEY_ID = 'android-policy-key-sync-1';
const TICKET_KEY_ID = 'ticket-key-1';
const SERVER_TIME = Date.UTC(2026, 11, 28, 9, 0, 0);
const LOCAL_NOW = Date.UTC(2026, 11, 28, 9, 0, 5);

const control = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    keyId: 'control-key-1',
    privateKey,
    point: Buffer.from(der).subarray(-65),
    pinned: { keyId: 'control-key-1', spkiBase64: Buffer.from(der).toString('base64') },
  };
})();

const foreignControl = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return { keyId: 'control-key-1', privateKey, point: Buffer.from(der).subarray(-65) };
})();

const datasetKey = (() => {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKey,
    pinned: {
      keyId: TEST_KEY_ID,
      spkiBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    },
  };
})();

const RECORDS_V1 = [
  { categoryId: 'adult', domain: 'alpha.example.com' },
  { categoryId: 'gambling', domain: 'bet.example.com' },
  { categoryId: 'social', domain: 'chat.example.com' },
];
const RECORDS_V2 = [
  { categoryId: 'adult', domain: 'alpha.example.com' },
  { categoryId: 'adult', domain: 'beta.example.com' },
  { categoryId: 'gambling', domain: 'bet.example.com' },
  { categoryId: 'social', domain: 'chat.example.com' },
];

function sha256Hex(bytes) {
  return nodeCrypto.createHash('sha256').update(bytes).digest('hex');
}

function packFor(records) {
  const text = `${records.map((r) => JSON.stringify({ categoryId: r.categoryId, domain: r.domain })).join('\n')}\n`;
  const uncompressed = Buffer.from(text, 'utf8');
  const bytes = new Uint8Array(gzipSync(uncompressed, { level: 9 }));
  const counts = { adult: 0, gambling: 0, social: 0 };
  for (const record of records) counts[record.categoryId] += 1;
  return { bytes, uncompressedBytes: uncompressed.length, counts, sha: sha256Hex(bytes) };
}

function buildVersion(version, records, previousManifest = null) {
  const pack = packFor(records);
  const unsigned = buildManifest({
    datasetVersion: String(version),
    generatedAtUtc: TEST_GENERATED_AT,
    sourceRevision: `domain_dataset_5.db@sha256:${'a'.repeat(64)}`,
    normalizerVersion: `ut46-nt-std3-v1@sha256:${'b'.repeat(64)}`,
    publicSuffixListVersion: '2026-09-18_18-42-54_UTC',
    categoryCounts: pack.counts,
    quarantineCounts: zeroCounts(),
    previousManifest,
    shrinkReasons: {},
    shrinkApprovals: {},
    compressedBytes: pack.bytes.length,
    uncompressedBytes: pack.uncompressedBytes,
    sha256: pack.sha,
    attribution: FIXTURE_ATTRIBUTION,
    signingKeyId: TEST_KEY_ID,
  });
  const signed = signManifest(unsigned, { keyId: TEST_KEY_ID, privateKey: datasetKey.privateKey });
  return { ...signed, unsignedManifest: unsigned, pack };
}

const V1 = buildVersion(1, RECORDS_V1);
const V2 = buildVersion(2, RECORDS_V2, V1.unsignedManifest);

function headersOf(entries = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(entries)) lower[key.toLowerCase()] = value;
  return { get: (name) => lower[String(name).toLowerCase()] ?? null };
}

function gzipResponse(bytes) {
  return {
    status: 200,
    headers: headersOf({ 'content-type': 'application/gzip', 'content-length': String(bytes.length) }),
    text: async () => '',
    arrayBuffer: async () => bytes.slice().buffer,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

function packFetchRouter(routes) {
  const fn = async (url) => {
    for (const [suffix, response] of routes) {
      if (url.endsWith(suffix)) return response;
    }
    throw new Error(`unexpected pack url ${url}`);
  };
  fn.routes = routes;
  return fn;
}

function browserShape(rule) {
  const redirect = rule.action.redirect;
  let action;
  if (rule.action.type === 'redirect') {
    if (redirect.transform !== undefined) {
      action = { type: 'redirect', redirect: { transform: structuredClone(redirect.transform) } };
    } else if (redirect.extensionPath !== undefined) {
      action = { type: 'redirect', redirect: { extensionPath: redirect.extensionPath, url: null } };
    } else {
      action = { type: 'redirect', redirect: { extensionPath: null, url: redirect.url } };
    }
  } else if (rule.action.type === 'modifyHeaders') {
    action = {
      type: 'modifyHeaders',
      redirect: null,
      requestHeaders: structuredClone(rule.action.requestHeaders),
    };
  } else {
    action = { type: rule.action.type, redirect: null };
  }
  const condition = {
    requestDomains: [...rule.condition.requestDomains],
    resourceTypes: [...rule.condition.resourceTypes],
    urlFilter: rule.condition.urlFilter ?? null,
  };
  return { id: rule.id, priority: rule.priority, action, condition, extraBrowserField: 'ignored' };
}

function fakeDnr() {
  const store = new Map();
  const counts = { updates: 0, reads: 0 };
  const api = {
    maxDynamicRules: null,
    maxUnsafeDynamicRules: null,
    async updateDynamicRules(opts) {
      counts.updates += 1;
      for (const id of opts.removeRuleIds ?? []) store.delete(id);
      for (const rule of opts.addRules ?? []) {
        if (store.has(rule.id)) throw new Error(`duplicate dynamic rule id ${rule.id}`);
        store.set(rule.id, structuredClone(rule));
      }
    },
    async getDynamicRules() {
      counts.reads += 1;
      return [...store.values()].sort((a, b) => a.id - b.id).map(browserShape);
    },
  };
  return { api, store, counts };
}

function dnrDomains(store) {
  const out = new Set();
  for (const rule of store.values()) {
    for (const domain of rule.condition.requestDomains ?? []) out.add(domain);
  }
  return out;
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

function basePolicy(revision, overrides = {}) {
  return {
    schemaVersion: 1,
    accountUid: ACCOUNT_UID,
    deviceId: DEVICE_ID,
    policyEpoch: EPOCH,
    revision,
    issuedAtUtc: '2026-12-28T09:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: false },
    personalRestrictions: [],
    allowList: [],
    ...overrides,
  };
}

async function buildEnvelope({ deviceRecord, signer, policy, mutateSignature = null }) {
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephemeralPoint = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const parsedPolicy = parsePolicySnapshot(policy);
  let signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.keys.privateKey, policyJcsBytes(parsedPolicy)),
  );
  if (mutateSignature !== null) signature = mutateSignature(signature);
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
    await importEcdhPublicKey(base64UrlToBytes(deviceRecord.ecdhPublicKey)),
  );
  const ciphertext = await encryptEnvelope(shared, header, plaintext);
  return {
    envelope: { header: envelopeHeaderToJson(header), ciphertext: bytesToBase64Url(ciphertext) },
    digestHex: await policyDigestHex(parsedPolicy),
  };
}

// In-process protocol peer: verifies the extension's challenge/request signatures with the
// real backend protocol helpers and serves scripted sync/ack responses.
function makePeer(options = {}) {
  const ticketSecret = nodeCrypto.randomBytes(32);
  let signingPublicKey = null;
  const state = {
    serverTimeMs: options.serverTimeMs ?? SERVER_TIME,
    policyEnvelope: options.policyEnvelope ?? null,
    datasetManifest: options.datasetManifest ?? null,
    syncError: options.syncError ?? null,
    ackError: options.ackError ?? null,
    ackFailuresRemaining: options.ackFailuresRemaining ?? 0,
    proofSigner: options.proofSigner ?? control,
    down: options.down ?? false,
    syncCalls: [],
    ackCalls: [],
    challengeCalls: 0,
  };
  const jsonResponse = (status, obj, headers = {}) => ({
    status,
    headers: headersOf({ 'content-type': 'application/json; charset=utf-8', ...headers }),
    text: async () => JSON.stringify(obj),
  });
  const errorResponse = (status, code, correlationId, retryAfter = null) =>
    jsonResponse(
      status,
      { error: { code, message: 'Request failed.', retryable: status === 429 || status === 503, correlationId } },
      retryAfter === null ? {} : { 'retry-after': String(retryAfter) },
    );
  const fetchImpl = async (url, init) => {
    if (state.down) throw new TypeError('network down');
    const parsed = new URL(url);
    const rawBody = init.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body);
    if (parsed.pathname === `/api/v1/browser/devices/${DEVICE_ID}/challenge`) {
      state.challengeCalls += 1;
      const bodyText = rawBody.toString('utf8');
      const body = parseStrictJson(bodyText);
      assert.equal(canonicalize(body), bodyText);
      assert.deepEqual(Object.keys(body).sort(), ['bodySha256', 'clientNonce', 'method', 'path', 'requestId', 'scope']);
      const bodyHash = serverCrypto.sha256Hex(rawBody);
      const message = serverProtocol.challengeSigningMessage(DEVICE_ID, bodyHash, body.requestId);
      const verified = serverCrypto.verifyP256P1363(
        Buffer.from(base64UrlToBytes(signingPublicKey)),
        Buffer.from(message, 'utf8'),
        Buffer.from(base64UrlToBytes(init.headers['x-mx-challenge-signature'])),
      );
      if (!verified) return errorResponse(401, 'DEVICE_PROOF_INVALID', body.requestId);
      const expiresAtServerMs = state.serverTimeMs + serverProtocol.TICKET_LIFETIME_MS;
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
      };
      return jsonResponse(200, {
        ticket: serverProtocol.issueTicket({ keyId: TICKET_KEY_ID, secret: ticketSecret, payload }),
        expiresAtServerMs,
        serverTimeMs: state.serverTimeMs,
        serverTimeProof: serverProtocol.buildTimeProof({
          controlKey: state.proofSigner,
          deviceId: DEVICE_ID,
          requestId: body.requestId,
          serverTimeMs: state.serverTimeMs,
        }),
      });
    }
    const ticketText = init.headers['x-mx-request-ticket'];
    const [keyId, payloadSegment] = String(ticketText).split('.');
    assert.equal(keyId, TICKET_KEY_ID);
    const ticket = parseStrictJson(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
    const cp = serverProtocol.canonicalPath(parsed.pathname, {});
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
    if (!verified) return errorResponse(401, 'DEVICE_PROOF_INVALID', ticket.requestId);
    parseStrictJson(rawBody.toString('utf8'));
    const body = JSON.parse(rawBody.toString('utf8'));
    if (parsed.pathname === `/api/v1/browser/devices/${DEVICE_ID}/sync`) {
      state.syncCalls.push({ requestId: ticket.requestId, body });
      if (state.syncError !== null) {
        const { status, code, retryAfter = null } = state.syncError;
        return errorResponse(status, code, ticket.requestId, retryAfter);
      }
      return jsonResponse(200, {
        deviceId: DEVICE_ID,
        policyEnvelope: state.policyEnvelope,
        datasetManifest: state.datasetManifest,
        presence: 'accepted',
        policyFreshness: 'current',
        lastSuccessfulSyncAtServerMs: state.serverTimeMs,
        uninstallSignalUrl: null,
        uninstallSignalExpiresAtServerMs: null,
        serverTimeMs: state.serverTimeMs,
        serverTimeProof: serverProtocol.buildTimeProof({
          controlKey: state.proofSigner,
          deviceId: DEVICE_ID,
          requestId: ticket.requestId,
          serverTimeMs: state.serverTimeMs,
        }),
        correlationId: ticket.requestId,
      });
    }
    assert.equal(parsed.pathname, `/api/v1/browser/devices/${DEVICE_ID}/ack`);
    state.ackCalls.push({ requestId: ticket.requestId, body });
    if (state.ackFailuresRemaining > 0) {
      state.ackFailuresRemaining -= 1;
      return errorResponse(503, 'SERVICE_UNAVAILABLE', ticket.requestId);
    }
    if (state.ackError !== null) {
      const { status, code, retryAfter = null } = state.ackError;
      return errorResponse(status, code, ticket.requestId, retryAfter);
    }
    return jsonResponse(200, {
      deviceId: DEVICE_ID,
      activationId: body.activationId,
      policyEpoch: body.policyEpoch,
      policyRevision: body.policyRevision,
      datasetVersion: body.datasetVersion,
      acknowledged: true,
    });
  };
  return { state, fetchImpl, setSigningKey: (key) => { signingPublicKey = key; } };
}

async function seedPairing(db, policy) {
  const deviceRecord = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: ANDROID_KEY_ID,
    policyEpoch: EPOCH,
    createdAtMs: 1,
  });
  await saveDeviceKeyRecord(db, deviceRecord);
  const signer = await makeSigner();
  await writePolicyEnrollment(db, {
    id: 'enrollment',
    accountUid: ACCOUNT_UID,
    deviceId: DEVICE_ID,
    policyEpoch: EPOCH,
    androidPolicyKeyId: ANDROID_KEY_ID,
    androidPolicyPublicKey: signer.publicKeyBase64Url,
    initialRevision: policy.revision,
    initialPolicyDigestHex: await policyDigestHex(parsePolicySnapshot(policy)),
    pinnedAtMs: 1,
  });
  return { deviceRecord, signer };
}

function makeCoordinator(db, peer, options = {}) {
  const clock = options.clock ?? { now: LOCAL_NOW };
  const dnr = options.dnr ?? fakeDnr();
  const retryDelays = [];
  let cleared = 0;
  let coordinator = null;
  const ruleManager = createRuleManager({
    openDb: async () => db,
    dnr: dnr.api,
    family: 'chromium',
    acknowledge: (record) => (coordinator === null ? Promise.resolve(false) : coordinator.acknowledgeActivation(record)),
  });
  const datasetUpdater = createDatasetUpdater({
    openDb: async () => db,
    ruleManager,
    family: 'chromium',
    manifestKey: datasetKey.pinned,
    datasetBaseUrl: DATASET_BASE,
    ...(options.packFetchImpl !== undefined ? { packFetchImpl: options.packFetchImpl } : {}),
  });
  coordinator = createSyncCoordinator({
    openDb: async () => db,
    ruleManager,
    datasetUpdater,
    family: 'chromium',
    apiBaseUrl: API_BASE,
    controlKey: control.pinned,
    extensionBaseUrl: null,
    browserVersion: 'chrome-150.0.7871.125',
    extensionVersion: '0.1.0',
    readHostAccess: () => 'all_sites',
    readPrivateWindowCoverage: () => 'covered',
    fetchImpl: peer.fetchImpl,
    nowMs: () => clock.now,
    random: () => 0.5,
    scheduleRetry: (delayMs) => { retryDelays.push(delayMs); },
    clearRetry: () => { cleared += 1; },
  });
  return { coordinator, ruleManager, dnr, retryDelays, cleared: () => cleared, clock };
}

// Fresh responses per test: a ReadableStream body can only be consumed once.
function packRoutes() {
  return [
    ['/datasets/1/pack.ndjson.gz', gzipResponse(V1.pack.bytes)],
    ['/datasets/2/pack.ndjson.gz', gzipResponse(V2.pack.bytes)],
  ];
}

test('first sync verifies the envelope, activates policy+dataset and acknowledges once', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });

  const outcome = await ctx.coordinator.sync();
  assert.deepEqual(outcome, {
    status: 'synced',
    code: null,
    policy: 'verified',
    policyCode: null,
    dataset: 'activated',
    datasetCode: null,
    reconcile: 'none',
    reconcileCode: null,
  });

  assert.equal(peer.state.syncCalls.length, 1);
  assert.deepEqual(peer.state.syncCalls[0].body, {
    lastPolicyEpoch: null,
    lastPolicyRevision: null,
    activeDatasetVersion: null,
    activeRuleDigest: null,
    activeRuleCount: 0,
    browserVersion: 'chrome-150.0.7871.125',
    extensionVersion: '0.1.0',
    hostAccess: 'all_sites',
    privateWindowCoverage: 'covered',
    enforcement: 'unknown',
  });

  const active = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.ok(active !== null && active.ruleCount > 0);
  assert.equal(peer.state.ackCalls.length, 1);
  const ack = peer.state.ackCalls[0];
  assert.equal(ack.body.policyEpoch, EPOCH);
  assert.equal(ack.body.policyRevision, '1');
  assert.equal(ack.body.datasetVersion, '1');
  assert.equal(ack.body.activeRuleDigest, active.digestHex);
  assert.equal(ack.body.activeRuleCount, active.ruleCount);
  assert.match(ack.body.activationId, /^[0-9a-f-]{36}$/);
  assert.equal(ack.requestId, ack.requestId.toLowerCase());

  const current = await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID);
  assert.equal(current.revision, '1');
  assert.equal(current.policyDigestHex, env.digestHex);
  assert.equal(await readVerifiedPolicyRecord(db, POLICY_PREVIOUS_ID), null);
  assert.equal((await readActiveDatasetSummary(db)).datasetVersion, '1');
  assert.ok(ctx.dnr.store.size > 0);

  const status = await readStoredStatus(db);
  assert.equal(status.deviceAuthorization, 'paired');
  assert.equal(status.presence, 'active_recently_seen');
  assert.equal(status.enforcement, 'active');
  assert.equal(status.policyFreshness, 'current');
  assert.equal(status.datasetFreshness, 'current');
  assert.equal(status.policyRevision, '1');
  assert.equal(status.datasetVersion, '1');
  assert.equal(status.lastSyncAtServerMs, SERVER_TIME);
  assert.deepEqual(status.categoryToggles, { adult: true, gambling: false, social: false });

  const syncState = await readSyncState(db);
  assert.equal(syncState.lastServerTimeMs, SERVER_TIME);
  assert.equal(syncState.lastSyncLocalMs, LOCAL_NOW);
  assert.equal(syncState.lastManifestCheckLocalMs, LOCAL_NOW);
  assert.equal(syncState.retry, null);
  assert.equal(syncState.driftDetected, false);
  assert.equal((await readActivationJournal(db)).status, 'none');
  assert.equal(peer.state.challengeCalls, 2);
});

test('idle null-envelope sync carries the active anchors and skips the recompile', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });
  await ctx.coordinator.sync();
  const updatesBefore = ctx.dnr.counts.updates;
  const readsBefore = ctx.dnr.counts.reads;

  peer.state.policyEnvelope = null;
  peer.state.datasetManifest = null;
  peer.state.serverTimeMs = SERVER_TIME + 60_000;
  ctx.clock.now = LOCAL_NOW + 60_000;
  const outcome = await ctx.coordinator.sync();
  assert.equal(outcome.status, 'synced');
  assert.equal(outcome.policy, 'none');
  assert.equal(outcome.dataset, 'none');
  assert.equal(outcome.reconcile, 'none');
  assert.equal(outcome.reconcileCode, null);
  assert.equal(ctx.dnr.counts.updates, updatesBefore);
  assert.equal(ctx.dnr.counts.reads, readsBefore);

  const secondBody = peer.state.syncCalls[1].body;
  const active = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.equal(secondBody.lastPolicyEpoch, EPOCH);
  assert.equal(secondBody.lastPolicyRevision, '1');
  assert.equal(secondBody.activeDatasetVersion, '1');
  assert.equal(secondBody.activeRuleDigest, active.digestHex);
  assert.equal(secondBody.activeRuleCount, active.ruleCount);
  assert.equal(secondBody.enforcement, 'active');

  assert.equal(peer.state.ackCalls.length, 1);
  const status = await readStoredStatus(db);
  assert.equal(status.policyFreshness, 'current');
  assert.equal(status.datasetFreshness, 'current');
  const syncState = await readSyncState(db);
  assert.equal(syncState.lastServerTimeMs, SERVER_TIME + 60_000);
  assert.equal(syncState.lastSyncLocalMs, LOCAL_NOW + 60_000);
  assert.equal(syncState.lastManifestCheckLocalMs, LOCAL_NOW + 60_000);
  assert.equal((await readActivationJournal(db)).status, 'none');
});

test('a newer verified revision replaces policy, rotates previous and re-activates', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env1 = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env1.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });
  await ctx.coordinator.sync();
  const rulesAfterRev1 = ctx.dnr.store.size;

  const rev2 = basePolicy('2', { categoryToggles: { adult: true, gambling: true, social: false } });
  const env2 = await buildEnvelope({ deviceRecord, signer, policy: rev2 });
  peer.state.policyEnvelope = env2.envelope;
  peer.state.datasetManifest = null;
  ctx.clock.now = LOCAL_NOW + 120_000;
  const outcome = await ctx.coordinator.sync();
  assert.equal(outcome.status, 'synced');
  assert.equal(outcome.policy, 'verified');
  assert.equal(outcome.policyCode, null);
  assert.equal(outcome.dataset, 'none');
  assert.equal(outcome.reconcile, 'activated');
  assert.equal(outcome.reconcileCode, null);

  assert.equal((await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID)).revision, '2');
  assert.equal((await readVerifiedPolicyRecord(db, POLICY_PREVIOUS_ID)).revision, '1');
  assert.ok(ctx.dnr.store.size > rulesAfterRev1);
  assert.ok(dnrDomains(ctx.dnr.store).has('bet.example.com'));
  assert.equal(peer.state.ackCalls.length, 2);
  assert.equal(peer.state.ackCalls[1].body.policyRevision, '2');
  assert.equal(peer.state.ackCalls[1].body.datasetVersion, '1');
  const status = await readStoredStatus(db);
  assert.equal(status.policyRevision, '2');
  assert.equal(status.policyFreshness, 'current');
  assert.equal(status.enforcement, 'active');
  assert.deepEqual(status.categoryToggles, { adult: true, gambling: true, social: false });
  assert.equal((await readActivationJournal(db)).status, 'none');
});

test('timed-rule expiry follows verified server time, never the local wall clock', async () => {
  const db = await freshDb();
  const policy = basePolicy('1', {
    personalRestrictions: [
      { ruleId: 'rule-early', domain: 'early.example.com', expiresAtUtc: '2026-12-28T09:05:00Z' },
      { ruleId: 'rule-late', domain: 'late.example.com', expiresAtUtc: '2026-12-28T12:00:00Z' },
    ],
  });
  const { deviceRecord, signer } = await seedPairing(db, policy);
  const env = await buildEnvelope({ deviceRecord, signer, policy });
  const peer = makePeer({ policyEnvelope: env.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const clock = { now: Date.UTC(2027, 0, 7, 0, 0, 0) };
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()), clock });
  await ctx.coordinator.sync();
  let domains = dnrDomains(ctx.dnr.store);
  assert.ok(domains.has('early.example.com'));
  assert.ok(domains.has('late.example.com'));

  peer.state.policyEnvelope = null;
  peer.state.datasetManifest = null;
  peer.state.serverTimeMs = Date.UTC(2026, 11, 28, 9, 10, 0);
  clock.now += 60_000;
  const second = await ctx.coordinator.sync();
  assert.equal(second.status, 'synced');
  assert.equal(second.reconcile, 'activated');
  domains = dnrDomains(ctx.dnr.store);
  assert.equal(domains.has('early.example.com'), false);
  assert.ok(domains.has('late.example.com'));
  assert.equal((await readSyncState(db)).lastServerTimeMs, peer.state.serverTimeMs);
  assert.equal(peer.state.ackCalls.length, 2);
  assert.equal((await readActivationJournal(db)).status, 'none');
});

test('a sync time proof signed by an unpinned key is rejected before anything is trusted', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env.envelope, datasetManifest: V1.manifest, proofSigner: foreignControl });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });

  const outcome = await ctx.coordinator.sync();
  assert.equal(outcome.status, 'time_proof_invalid');
  assert.equal(outcome.code, 'time_proof_invalid');
  assert.equal(outcome.policy, 'none');
  assert.equal(outcome.dataset, 'none');
  assert.equal(outcome.reconcile, 'none');

  const syncState = await readSyncState(db);
  assert.equal(syncState.lastServerTimeMs, null);
  assert.equal(syncState.lastSyncLocalMs, null);
  assert.equal(syncState.retry, null);
  const status = await readStoredStatus(db);
  assert.equal(status.presence, 'unknown');
  assert.equal(status.deviceAuthorization, 'unpaired');
  assert.equal(peer.state.ackCalls.length, 0);
  assert.equal(await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID), null);
  assert.ok(ctx.cleared() >= 1);
});

test('retryable failures schedule exponential backoff with Retry-After floor and recovery clears it', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord } = await seedPairing(db, rev1);
  const peer = makePeer({ syncError: { status: 503, code: 'SERVICE_UNAVAILABLE', retryAfter: 30 } });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer);
  ctx.clock.now = LOCAL_NOW;

  const first = await ctx.coordinator.sync();
  assert.equal(first.status, 'retryable_failure');
  assert.equal(first.code, 'SERVICE_UNAVAILABLE');
  assert.deepEqual(ctx.retryDelays, [30_000]);
  let syncState = await readSyncState(db);
  assert.deepEqual(syncState.retry, { attempt: 1, nextRetryAtMs: LOCAL_NOW + 30_000 });

  peer.state.syncError = { status: 503, code: 'SERVICE_UNAVAILABLE' };
  ctx.clock.now = LOCAL_NOW + 30_000;
  const second = await ctx.coordinator.sync();
  assert.equal(second.status, 'retryable_failure');
  assert.deepEqual(ctx.retryDelays, [30_000, 3_000]);
  syncState = await readSyncState(db);
  assert.deepEqual(syncState.retry, { attempt: 2, nextRetryAtMs: LOCAL_NOW + 33_000 });

  peer.state.syncError = null;
  ctx.clock.now = LOCAL_NOW + 33_000;
  const clearedBefore = ctx.cleared();
  const recovered = await ctx.coordinator.sync();
  assert.equal(recovered.status, 'synced');
  syncState = await readSyncState(db);
  assert.equal(syncState.retry, null);
  assert.equal(syncState.lastServerTimeMs, SERVER_TIME);
  assert.equal(syncState.lastSyncLocalMs, LOCAL_NOW + 33_000);
  assert.ok(ctx.cleared() > clearedBefore);
  const status = await readStoredStatus(db);
  assert.equal(status.presence, 'active_recently_seen');
  assert.equal(status.deviceAuthorization, 'paired');
  assert.equal(status.lastSyncAtServerMs, SERVER_TIME);
});

test('offline failures escalate the backoff and a permanent failure stops retrying', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord } = await seedPairing(db, rev1);
  const peer = makePeer({ down: true });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer);

  assert.equal((await ctx.coordinator.sync()).status, 'retryable_failure');
  assert.equal((await ctx.coordinator.sync()).status, 'retryable_failure');
  assert.equal((await ctx.coordinator.sync()).status, 'retryable_failure');
  assert.deepEqual(ctx.retryDelays, [1500, 3000, 6000]);
  assert.equal((await readSyncState(db)).retry.attempt, 3);

  peer.state.down = false;
  peer.state.syncError = { status: 400, code: 'VALIDATION_FAILED' };
  const permanent = await ctx.coordinator.sync();
  assert.equal(permanent.status, 'permanent_failure');
  assert.equal(permanent.code, 'VALIDATION_FAILED');
  assert.equal((await readSyncState(db)).retry, null);
  assert.deepEqual(ctx.retryDelays, [1500, 3000, 6000]);
});

test('revoked, recovery, unpaired and enrollment-mismatch paths stay off the network', async () => {
  for (const [error, expected, authorization] of [
    [{ status: 410, code: 'DEVICE_REVOKED' }, 'revoked', 'revoked'],
    [{ status: 401, code: 'TICKET_INVALID' }, 'recovery_required', 'recovery_required'],
    [{ status: 409, code: 'DEVICE_STATE_CONFLICT' }, 'recovery_required', 'recovery_required'],
  ]) {
    const db = await freshDb();
    const rev1 = basePolicy('1');
    const { deviceRecord } = await seedPairing(db, rev1);
    const peer = makePeer({ syncError: error });
    peer.setSigningKey(deviceRecord.signingPublicKey);
    const ctx = makeCoordinator(db, peer);
    const outcome = await ctx.coordinator.sync();
    assert.equal(outcome.status, expected, error.code);
    assert.equal(outcome.code, error.code);
    const status = await readStoredStatus(db);
    assert.equal(status.deviceAuthorization, authorization);
    assert.equal((await readSyncState(db)).retry, null);
    assert.deepEqual(ctx.retryDelays, []);
  }

  const unpairedDb = await freshDb();
  const unpairedPeer = makePeer();
  const unpaired = makeCoordinator(unpairedDb, unpairedPeer);
  const unpairedOutcome = await unpaired.coordinator.sync();
  assert.equal(unpairedOutcome.status, 'not_paired');
  assert.equal(unpairedOutcome.code, null);
  assert.equal(unpairedPeer.state.challengeCalls, 0);

  const mismatchDb = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord } = await seedPairing(mismatchDb, rev1);
  const signer = await makeSigner();
  await writePolicyEnrollment(mismatchDb, {
    id: 'enrollment',
    accountUid: ACCOUNT_UID,
    deviceId: '33333333-3333-4333-8333-333333333333',
    policyEpoch: EPOCH,
    androidPolicyKeyId: ANDROID_KEY_ID,
    androidPolicyPublicKey: signer.publicKeyBase64Url,
    initialRevision: '1',
    initialPolicyDigestHex: '0'.repeat(64),
    pinnedAtMs: 1,
  });
  const mismatchPeer = makePeer();
  mismatchPeer.setSigningKey(deviceRecord.signingPublicKey);
  const mismatch = makeCoordinator(mismatchDb, mismatchPeer);
  const mismatchOutcome = await mismatch.coordinator.sync();
  assert.equal(mismatchOutcome.status, 'recovery_required');
  assert.equal(mismatchOutcome.code, 'enrollment_mismatch');
  assert.equal(mismatchPeer.state.challengeCalls, 0);
  assert.equal((await readStoredStatus(mismatchDb)).deviceAuthorization, 'recovery_required');
});

test('a tampered newer envelope is rejected: stale freshness, integrity marker, trust anchor kept', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env1 = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env1.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });
  await ctx.coordinator.sync();
  const rulesBefore = ctx.dnr.store.size;

  const rev2 = basePolicy('2', { categoryToggles: { adult: true, gambling: true, social: false } });
  const tampered = await buildEnvelope({
    deviceRecord,
    signer,
    policy: rev2,
    mutateSignature: (signature) => {
      const copy = signature.slice();
      copy[0] ^= 0x01;
      return copy;
    },
  });
  peer.state.policyEnvelope = tampered.envelope;
  peer.state.datasetManifest = null;
  ctx.clock.now = LOCAL_NOW + 60_000;
  const outcome = await ctx.coordinator.sync();
  assert.equal(outcome.status, 'synced');
  assert.equal(outcome.policy, 'rejected');
  assert.equal(outcome.policyCode, 'signature_invalid');
  assert.equal(outcome.dataset, 'none');
  assert.equal(outcome.reconcile, 'none');

  assert.deepEqual(await readMeta(db, META_KEYS.policyIntegrity), {
    code: 'policy_integrity_failed',
    revision: '2',
    observedAtMs: LOCAL_NOW + 60_000,
  });
  assert.equal((await readStoredStatus(db)).policyFreshness, 'stale');
  assert.equal((await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID)).revision, '1');
  assert.equal(ctx.dnr.store.size, rulesBefore);
  assert.equal(peer.state.ackCalls.length, 1);
});

test('a lower revision envelope is rejected without an integrity marker', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env1 = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env1.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });
  await ctx.coordinator.sync();

  const rev2 = basePolicy('2', { categoryToggles: { adult: true, gambling: true, social: false } });
  const env2 = await buildEnvelope({ deviceRecord, signer, policy: rev2 });
  peer.state.policyEnvelope = env2.envelope;
  peer.state.datasetManifest = null;
  assert.equal((await ctx.coordinator.sync()).policy, 'verified');

  peer.state.policyEnvelope = env1.envelope;
  ctx.clock.now = LOCAL_NOW + 120_000;
  const outcome = await ctx.coordinator.sync();
  assert.equal(outcome.status, 'synced');
  assert.equal(outcome.policy, 'rejected');
  assert.equal(outcome.policyCode, 'revision_lower_rejected');
  assert.equal(await readMeta(db, META_KEYS.policyIntegrity), null);
  assert.equal((await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID)).revision, '2');
  assert.equal((await readStoredStatus(db)).policyFreshness, 'stale');
});

test('DNR drift is repaired on the next sync once flagged by readback or cheap check', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env1 = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env1.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });
  await ctx.coordinator.sync();
  const expectedRules = ctx.dnr.store.size;

  const dropOneRule = () => {
    const firstKey = ctx.dnr.store.keys().next().value;
    ctx.dnr.store.delete(firstKey);
  };

  dropOneRule();
  const readback = await ctx.coordinator.fullReadback();
  assert.equal(readback.status, 'mismatch');
  assert.equal((await readSyncState(db)).driftDetected, true);
  peer.state.policyEnvelope = null;
  peer.state.datasetManifest = null;
  const repairedByReadback = await ctx.coordinator.sync();
  assert.equal(repairedByReadback.reconcile, 'activated');
  assert.equal(ctx.dnr.store.size, expectedRules);
  assert.equal((await readSyncState(db)).driftDetected, false);
  assert.equal((await readStoredStatus(db)).enforcement, 'active');

  dropOneRule();
  const cheap = await ctx.coordinator.cheapCheck();
  assert.equal(cheap.status, 'mismatch');
  assert.equal((await readSyncState(db)).driftDetected, true);
  const repairedByCheap = await ctx.coordinator.sync();
  assert.equal(repairedByCheap.reconcile, 'activated');
  assert.equal(ctx.dnr.store.size, expectedRules);
  assert.equal((await readSyncState(db)).driftDetected, false);

  dropOneRule();
  assert.equal((await readSyncState(db)).driftDetected, false);
  const routine = await ctx.coordinator.sync();
  assert.equal(routine.reconcile, 'none');
  assert.equal(ctx.dnr.store.size, expectedRules - 1);
  const flagged = await ctx.coordinator.cheapCheck();
  assert.equal(flagged.status, 'mismatch');
  assert.equal((await readSyncState(db)).driftDetected, true);
  const repairedByCheapAgain = await ctx.coordinator.sync();
  assert.equal(repairedByCheapAgain.reconcile, 'activated');
  assert.equal(ctx.dnr.store.size, expectedRules);
  assert.equal((await readSyncState(db)).driftDetected, false);
});

test('a failed ack keeps the frozen body in the journal and retries the identical request', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env1 = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env1.envelope, datasetManifest: V1.manifest, ackFailuresRemaining: 2 });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });

  const first = await ctx.coordinator.sync();
  assert.equal(first.status, 'synced');
  assert.equal(first.dataset, 'activated');
  assert.equal(peer.state.ackCalls.length, 2);
  assert.equal(peer.state.ackCalls[0].requestId, peer.state.ackCalls[1].requestId);
  assert.deepEqual(peer.state.ackCalls[0].body, peer.state.ackCalls[1].body);
  const journal = await readActivationJournal(db);
  assert.equal(journal.status, 'ok');
  assert.equal(journal.record.phase, 'committed_ack_pending');

  peer.state.policyEnvelope = null;
  peer.state.datasetManifest = null;
  ctx.clock.now = LOCAL_NOW + 60_000;
  const second = await ctx.coordinator.sync();
  assert.equal(second.status, 'synced');
  assert.equal(second.reconcile, 'none');
  assert.equal(peer.state.ackCalls.length, 3);
  assert.equal(peer.state.ackCalls[2].requestId, peer.state.ackCalls[0].requestId);
  assert.deepEqual(peer.state.ackCalls[2].body, peer.state.ackCalls[0].body);
  assert.equal((await readActivationJournal(db)).status, 'none');
});

test('dataset manifest updates activate v2, reject a tampered manifest and report no_policy honestly', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord, signer } = await seedPairing(db, rev1);
  const env1 = await buildEnvelope({ deviceRecord, signer, policy: rev1 });
  const peer = makePeer({ policyEnvelope: env1.envelope, datasetManifest: V1.manifest });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { packFetchImpl: packFetchRouter(packRoutes()) });
  await ctx.coordinator.sync();

  peer.state.datasetManifest = V2.manifest;
  ctx.clock.now = LOCAL_NOW + 60_000;
  const upgraded = await ctx.coordinator.sync();
  assert.equal(upgraded.dataset, 'activated');
  assert.equal((await readActiveDatasetSummary(db)).datasetVersion, '2');
  assert.equal(peer.state.ackCalls.length, 2);
  assert.equal(peer.state.ackCalls[1].body.datasetVersion, '2');
  assert.equal((await readStoredStatus(db)).datasetVersion, '2');

  const upgradedAgain = await ctx.coordinator.sync();
  assert.equal(upgradedAgain.dataset, 'up_to_date');

  const tampered = { ...V2.manifest, signature: V2.manifest.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) };
  peer.state.datasetManifest = tampered;
  ctx.clock.now = LOCAL_NOW + 120_000;
  const rejected = await ctx.coordinator.sync();
  assert.equal(rejected.status, 'synced');
  assert.equal(rejected.dataset, 'rejected');
  assert.equal(rejected.datasetCode, 'manifest_signature_invalid');
  assert.equal((await readStoredStatus(db)).datasetFreshness, 'invalid');
  assert.equal((await readActiveDatasetSummary(db)).datasetVersion, '2');

  const noPolicyDb = await freshDb();
  const noPolicyPolicy = basePolicy('1');
  const noPolicyPair = await seedPairing(noPolicyDb, noPolicyPolicy);
  const noPolicyPeer = makePeer({ datasetManifest: V1.manifest });
  noPolicyPeer.setSigningKey(noPolicyPair.deviceRecord.signingPublicKey);
  const noPolicy = makeCoordinator(noPolicyDb, noPolicyPeer, { packFetchImpl: packFetchRouter(packRoutes()) });
  const noPolicyOutcome = await noPolicy.coordinator.sync();
  assert.equal(noPolicyOutcome.status, 'synced');
  assert.equal(noPolicyOutcome.policy, 'none');
  assert.equal(noPolicyOutcome.dataset, 'no_policy');
  assert.equal(noPolicyOutcome.reconcile, 'none');
  assert.equal(noPolicyPeer.state.ackCalls.length, 0);
  const noPolicyStatus = await readStoredStatus(noPolicyDb);
  assert.equal(noPolicyStatus.datasetFreshness, 'update_available');
  const noPolicyState = await readSyncState(noPolicyDb);
  assert.equal(noPolicyState.lastManifestCheckLocalMs, LOCAL_NOW);
});

test('acknowledgeActivation refuses records with a missing or mismatched frozen digest', async () => {
  const db = await freshDb();
  const rev1 = basePolicy('1');
  const { deviceRecord } = await seedPairing(db, rev1);
  const peer = makePeer();
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer);

  assert.equal(
    await ctx.coordinator.acknowledgeActivation({
      activationId: '44444444-4444-4444-8444-444444444444',
      target: {
        policyEpoch: EPOCH,
        revision: '1',
        datasetVersion: '1',
        digestHex: 'a'.repeat(64),
        ruleCount: 1,
      },
      acknowledgement: { requestId: null, bodyDigestHex: null },
    }),
    false,
  );
  assert.equal(
    await ctx.coordinator.acknowledgeActivation({
      activationId: '44444444-4444-4444-8444-444444444444',
      target: {
        policyEpoch: EPOCH,
        revision: '1',
        datasetVersion: '1',
        digestHex: 'a'.repeat(64),
        ruleCount: 1,
      },
      acknowledgement: { requestId: '55555555-5555-4555-8555-555555555555', bodyDigestHex: '0'.repeat(64) },
    }),
    false,
  );
  assert.equal(peer.state.challengeCalls, 0);
  assert.equal(peer.state.ackCalls.length, 0);
});
