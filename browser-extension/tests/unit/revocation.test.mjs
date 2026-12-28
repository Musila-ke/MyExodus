// Step 12 coverage (plan §4.14, §6.6, §8.10, §8.11, §12.1): revocation receipt parsing and
// pinned-control verification, owned-rule removal with readback, the revocation cleanup state
// machine (receipt -> rule removal -> tombstone -> ack -> wipe), revocation-scope ticket route
// restriction, the cleanup-pending path on the coordinator, uninstall capability validation
// and persistence, and the Android-approved unpair request against a protocol peer.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { IDBFactory } from 'fake-indexeddb';
import { openDatabase } from '../../src/core/persistence/database.ts';
import {
  META_KEYS,
  readAllStoreRecords,
  readMeta,
  readStoredStatus,
  writeMeta,
  writeStoreRecord,
} from '../../src/core/persistence/repositories.ts';
import { createDeviceKeyRecord, loadActiveDeviceKeys, saveDeviceKeyRecord } from '../../src/core/crypto/deviceKeys.ts';
import { base64UrlToBytes } from '../../src/core/crypto/encoding.ts';
import { canonicalize } from '../../src/core/crypto/jcs.ts';
import { readPolicyEnrollment, writePolicyEnrollment } from '../../src/core/policy/store.ts';
import { createRuleManager } from '../../src/core/filtering/ruleManager.ts';
import { createDatasetUpdater } from '../../src/core/dataset/updater.ts';
import { createSyncCoordinator } from '../../src/core/sync/coordinator.ts';
import { parseUninstallSignal, UNINSTALL_SIGNAL_PATH, validateUninstallSignal } from '../../src/core/sync/uninstall.ts';
import { sendSignedRequest } from '../../src/core/api/client.ts';
import { BrowserApiError } from '../../src/core/api/errors.ts';
import { createRevocationCleanup } from '../../src/core/revocation/flow.ts';
import {
  CLEANUP_PENDING_ID,
  isRevocationPending,
  readCleanupPending,
  writeCleanupPending,
} from '../../src/core/revocation/cleanup.ts';
import {
  parseRevocationReceipt,
  REVOCATION_RECEIPT_PROTOCOL,
  verifyRevocationReceipt,
} from '../../src/core/revocation/receipt.ts';
import { INITIAL_STORED_STATUS } from '../../src/core/status/snapshot.ts';

const require = createRequire(import.meta.url);
const serverCrypto = require('../../../functions/browser-extension/crypto.js');
const serverProtocol = require('../../../functions/browser-extension/protocol.js');
const { parseStrictJson } = require('../../../functions/browser-extension/json.js');

const API_BASE = 'https://myexodus-53804.web.app';
const DATASET_BASE = 'https://dataset.example.test';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const ACCOUNT_UID = 'uid-revocation-account';
const EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ANDROID_KEY_ID = 'android-policy-key-sync-1';
const TICKET_KEY_ID = 'ticket-key-1';
const RECEIPT_ID = '22222222-3333-4444-8555-666666666666';
const STALE_RECEIPT_ID = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const STALE_ACK_REQUEST_ID = '55555555-5555-4555-8555-555555555555';
const SERVER_TIME = Date.UTC(2026, 11, 28, 9, 0, 0);
const LOCAL_NOW = Date.UTC(2026, 11, 28, 9, 0, 5);
const BASE_PATH = `/api/v1/browser/devices/${DEVICE_ID}`;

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
  const { privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { keyId: 'control-key-1', privateKey };
})();

const datasetKey = (() => {
  const { publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    pinned: {
      keyId: 'dataset-key-1',
      spkiBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    },
  };
})();

function buildReceipt(overrides = {}) {
  return serverProtocol.buildRevocationReceipt({
    controlKey: overrides.controlKey ?? control,
    receiptId: overrides.receiptId ?? RECEIPT_ID,
    deviceId: overrides.deviceId ?? DEVICE_ID,
    accountUid: overrides.accountUid ?? ACCOUNT_UID,
    policyEpoch: overrides.policyEpoch ?? EPOCH,
    revokedAtServerMs: overrides.revokedAtServerMs ?? SERVER_TIME,
    reasonCode: overrides.reasonCode ?? 'android_revoked',
  });
}

function headersOf(entries = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(entries)) lower[key.toLowerCase()] = value;
  return { get: (name) => lower[String(name).toLowerCase()] ?? null };
}

function browserShape(rule) {
  const redirect = rule.action.redirect;
  const action =
    rule.action.type === 'redirect'
      ? {
          type: 'redirect',
          redirect:
            redirect.extensionPath !== undefined
              ? { extensionPath: redirect.extensionPath, url: null }
              : { extensionPath: null, url: redirect.url },
        }
      : { type: rule.action.type, redirect: null };
  const condition = {
    requestDomains: [...rule.condition.requestDomains],
    resourceTypes: [...rule.condition.resourceTypes],
    urlFilter: rule.condition.urlFilter ?? null,
  };
  return { id: rule.id, priority: rule.priority, action, condition, extraBrowserField: 'ignored' };
}

function ownedRule(id, domain) {
  return {
    id,
    priority: 1100,
    action: { type: 'redirect', redirect: { extensionPath: '/blocked/blocked.html' } },
    condition: { requestDomains: [domain], resourceTypes: ['main_frame'] },
  };
}

function fakeDnr() {
  const store = new Map();
  const hooks = { failUpdate: false, noopUpdate: false, failReadOnCall: null, readCalls: 0 };
  const api = {
    maxDynamicRules: null,
    maxUnsafeDynamicRules: null,
    async updateDynamicRules(opts) {
      if (hooks.failUpdate) throw new Error('update failed');
      if (hooks.noopUpdate) return;
      for (const id of opts.removeRuleIds ?? []) store.delete(id);
      for (const rule of opts.addRules ?? []) {
        if (store.has(rule.id)) throw new Error(`duplicate dynamic rule id ${rule.id}`);
        store.set(rule.id, structuredClone(rule));
      }
    },
    async getDynamicRules() {
      hooks.readCalls += 1;
      if (hooks.failReadOnCall !== null && hooks.readCalls === hooks.failReadOnCall) {
        throw new Error('read failed');
      }
      return [...store.values()].sort((a, b) => a.id - b.id).map(browserShape);
    },
  };
  return { api, store, hooks };
}

async function freshDb() {
  globalThis.indexedDB = new IDBFactory();
  return openDatabase();
}

async function seedPairing(db) {
  const deviceRecord = await createDeviceKeyRecord({
    deviceId: DEVICE_ID,
    androidPolicyKeyId: ANDROID_KEY_ID,
    policyEpoch: EPOCH,
    createdAtMs: 1,
  });
  await saveDeviceKeyRecord(db, deviceRecord);
  await writePolicyEnrollment(db, {
    id: 'enrollment',
    accountUid: ACCOUNT_UID,
    deviceId: DEVICE_ID,
    policyEpoch: EPOCH,
    androidPolicyKeyId: ANDROID_KEY_ID,
    androidPolicyPublicKey: 'android-policy-public-key',
    initialRevision: '1',
    initialPolicyDigestHex: 'a'.repeat(64),
    pinnedAtMs: 1,
  });
  return { deviceRecord };
}

// In-process protocol peer mirroring the backend route contract (routes-device.js, http.js):
// verifies challenge/request signatures with the real backend helpers, enforces scope and
// revoked-device rules per route, and serves the receipt/ack/unpair-request endpoints.
function makePeer(options = {}) {
  const ticketSecret = nodeCrypto.randomBytes(32);
  let signingPublicKey = null;
  const state = {
    serverTimeMs: options.serverTimeMs ?? SERVER_TIME,
    revoked: options.revoked ?? false,
    receipt: options.receipt ?? null,
    receiptError: options.receiptError ?? null,
    ackFailuresRemaining: options.ackFailuresRemaining ?? 0,
    ackError: options.ackError ?? null,
    staleReceiptId: options.staleReceiptId ?? null,
    unpairError: options.unpairError ?? null,
    uninstallSignalUrl: options.uninstallSignalUrl ?? null,
    uninstallSignalExpiresAtServerMs: options.uninstallSignalExpiresAtServerMs ?? null,
    down: options.down ?? false,
    challengeCalls: 0,
    challengeScopes: [],
    syncCalls: [],
    receiptCalls: [],
    ackCalls: [],
    unpairCalls: [],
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
  const normalRouteNames = new Set(['sync', 'ack', 'unpair-request']);
  const fetchImpl = async (url, init) => {
    if (state.down) throw new TypeError('network down');
    const parsed = new URL(url);
    const rawBody = init.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body);
    if (parsed.pathname === `${BASE_PATH}/challenge`) {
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
      state.challengeScopes.push({ scope: body.scope, method: body.method, path: body.path });
      if (body.scope === 'normal' && state.revoked) {
        return errorResponse(410, 'DEVICE_REVOKED', body.requestId);
      }
      if (body.scope === 'revocation' && !state.revoked) {
        return errorResponse(403, 'SCOPE_NOT_PERMITTED', body.requestId);
      }
      const permitted =
        body.scope === 'normal'
          ? body.method === 'POST' &&
            body.path.startsWith(`${BASE_PATH}/`) &&
            normalRouteNames.has(body.path.slice(BASE_PATH.length + 1))
          : (body.method === 'GET' && body.path === `${BASE_PATH}/revocation-receipt`) ||
            (body.method === 'POST' && body.path === `${BASE_PATH}/revocation-ack`);
      if (!permitted) return errorResponse(403, 'SCOPE_NOT_PERMITTED', body.requestId);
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
          controlKey: control,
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
    let body = null;
    if (init.body !== undefined) {
      const bodyText = rawBody.toString('utf8');
      assert.equal(canonicalize(parseStrictJson(bodyText)), bodyText);
      body = JSON.parse(bodyText);
    }
    if (parsed.pathname === `${BASE_PATH}/sync`) {
      assert.equal(ticket.scope, 'normal');
      state.syncCalls.push({ requestId: ticket.requestId, scope: ticket.scope, body });
      return jsonResponse(200, {
        deviceId: DEVICE_ID,
        policyEnvelope: null,
        datasetManifest: null,
        presence: 'accepted',
        policyFreshness: 'current',
        lastSuccessfulSyncAtServerMs: state.serverTimeMs,
        uninstallSignalUrl: state.uninstallSignalUrl,
        uninstallSignalExpiresAtServerMs: state.uninstallSignalExpiresAtServerMs,
        serverTimeMs: state.serverTimeMs,
        serverTimeProof: serverProtocol.buildTimeProof({
          controlKey: control,
          deviceId: DEVICE_ID,
          requestId: ticket.requestId,
          serverTimeMs: state.serverTimeMs,
        }),
        correlationId: ticket.requestId,
      });
    }
    if (parsed.pathname === `${BASE_PATH}/revocation-receipt`) {
      assert.equal(init.method, 'GET');
      assert.equal(ticket.scope, 'revocation');
      state.receiptCalls.push({ requestId: ticket.requestId, scope: ticket.scope });
      if (state.receiptError !== null) {
        return errorResponse(state.receiptError.status, state.receiptError.code, ticket.requestId);
      }
      if (state.receipt === null) return errorResponse(404, 'NOT_FOUND', ticket.requestId);
      return jsonResponse(200, state.receipt);
    }
    if (parsed.pathname === `${BASE_PATH}/revocation-ack`) {
      assert.equal(init.method, 'POST');
      assert.equal(ticket.scope, 'revocation');
      assert.deepEqual(Object.keys(body).sort(), [
        'cleanupVerified',
        'receiptId',
        'remainingOwnedDynamicRuleCount',
        'requestId',
      ]);
      assert.equal(body.cleanupVerified, true);
      assert.equal(body.remainingOwnedDynamicRuleCount, 0);
      assert.equal(body.requestId, ticket.requestId);
      state.ackCalls.push({ requestId: ticket.requestId, scope: ticket.scope, body });
      if (state.ackFailuresRemaining > 0) {
        state.ackFailuresRemaining -= 1;
        return errorResponse(503, 'SERVICE_UNAVAILABLE', ticket.requestId);
      }
      if (state.ackError !== null) {
        return errorResponse(state.ackError.status, state.ackError.code, ticket.requestId);
      }
      if (state.staleReceiptId !== null && body.receiptId === state.staleReceiptId) {
        return errorResponse(409, 'RECEIPT_MISMATCH', ticket.requestId);
      }
      return jsonResponse(200, {
        deviceId: DEVICE_ID,
        receiptId: body.receiptId,
        cleanupAcknowledged: true,
        remainingOwnedDynamicRuleCount: 0,
      });
    }
    if (parsed.pathname === `${BASE_PATH}/unpair-request`) {
      assert.equal(init.method, 'POST');
      assert.equal(ticket.scope, 'normal');
      assert.deepEqual(Object.keys(body).sort(), ['reasonCode', 'requestId']);
      assert.equal(body.reasonCode, 'user_requested');
      assert.equal(body.requestId, ticket.requestId);
      state.unpairCalls.push({ requestId: ticket.requestId, scope: ticket.scope, body });
      if (state.unpairError !== null) {
        return errorResponse(state.unpairError.status, state.unpairError.code, ticket.requestId);
      }
      return jsonResponse(200, { status: 'pending_android_approval', requestId: body.requestId });
    }
    assert.fail(`unexpected path ${parsed.pathname}`);
  };
  return { state, fetchImpl, setSigningKey: (key) => { signingPublicKey = key; } };
}

async function setupRevocation(options = {}) {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const dnr = fakeDnr();
  await dnr.api.updateDynamicRules({
    addRules: [ownedRule(100001, 'adult.example.com'), ownedRule(500001, 'gamble.example.com')],
  });
  const peer = makePeer({ revoked: true, receipt: buildReceipt(), ...(options.peer ?? {}) });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ruleManager = createRuleManager({ openDb: async () => db, dnr: dnr.api, family: 'chromium' });
  const cleanup = createRevocationCleanup({
    openDb: async () => db,
    ruleManager,
    apiBaseUrl: API_BASE,
    controlKey: control.pinned,
    fetchImpl: peer.fetchImpl,
    nowMs: () => LOCAL_NOW,
  });
  return { db, dnr, peer, ruleManager, cleanup, deviceRecord };
}

function makeCoordinator(db, peer, options = {}) {
  const clock = options.clock ?? { now: LOCAL_NOW };
  const dnr = options.dnr ?? fakeDnr();
  const retryDelays = [];
  const urls = [];
  const ruleManager = createRuleManager({ openDb: async () => db, dnr: dnr.api, family: 'chromium' });
  const datasetUpdater = createDatasetUpdater({
    openDb: async () => db,
    ruleManager,
    family: 'chromium',
    manifestKey: datasetKey.pinned,
    datasetBaseUrl: DATASET_BASE,
  });
  const coordinator = createSyncCoordinator({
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
    fetchImpl: peer.fetchImpl,
    nowMs: () => clock.now,
    random: () => 0.5,
    scheduleRetry: (delayMs) => { retryDelays.push(delayMs); },
    clearRetry: () => undefined,
    ...(options.withUninstallHook !== false
      ? { setUninstallUrl: (url) => { urls.push(url); } }
      : {}),
  });
  return { coordinator, ruleManager, dnr, urls, retryDelays, clock };
}

test('revocation receipt parsing and verification bind the pinned control key and device identity', async () => {
  const expected = { deviceId: DEVICE_ID, policyEpoch: EPOCH, accountUid: ACCOUNT_UID };
  const receipt = buildReceipt();
  assert.equal(receipt.protocol, REVOCATION_RECEIPT_PROTOCOL);
  const parsed = parseRevocationReceipt(receipt, expected);
  assert.deepEqual(parsed, receipt);
  assert.equal(await verifyRevocationReceipt(parsed, control.pinned, expected), true);

  assert.equal(
    await verifyRevocationReceipt(parsed, { keyId: 'other-key-1', spkiBase64: control.pinned.spkiBase64 }, expected),
    false,
  );
  assert.equal(
    await verifyRevocationReceipt(parsed, control.pinned, { ...expected, accountUid: 'other-uid' }),
    false,
  );
  const tamperedSignature = { ...receipt, signature: receipt.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) };
  const tampered = parseRevocationReceipt(tamperedSignature, expected);
  assert.equal(await verifyRevocationReceipt(tampered, control.pinned, expected), false);

  const foreign = parseRevocationReceipt(buildReceipt({ controlKey: foreignControl }), expected);
  assert.equal(await verifyRevocationReceipt(foreign, control.pinned, expected), false);

  const mismatchCases = [
    buildReceipt({ deviceId: '99999999-9999-4999-8999-999999999999' }),
    buildReceipt({ accountUid: 'other-uid' }),
    buildReceipt({ policyEpoch: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }),
    buildReceipt({ policyEpoch: 'not-a-uuid' }),
    buildReceipt({ receiptId: '123' }),
    buildReceipt({ revokedAtServerMs: -1 }),
    { ...receipt, protocol: 'myexodus-revocation-v2' },
    { ...receipt, reasonCode: 'user_requested' },
    { ...receipt, extra: 'field' },
    { ...receipt, signature: 'AAAA' },
    { ...receipt, signature: '' },
  ];
  const withoutSignature = { ...receipt };
  delete withoutSignature.signature;
  mismatchCases.push(withoutSignature);
  for (const value of mismatchCases) {
    assert.throws(() => parseRevocationReceipt(value, expected), /revocationReceipt/);
  }
});

test('uninstall signal validation accepts only pinned-base 24-byte capabilities', () => {
  const capability = 'A'.repeat(32);
  const url = `${API_BASE}${UNINSTALL_SIGNAL_PATH}${capability}`;
  assert.equal(base64UrlToBytes(capability).length, 24);
  assert.deepEqual(validateUninstallSignal(url, 1234, API_BASE), { url, expiresAtServerMs: 1234 });
  assert.deepEqual(validateUninstallSignal(url, 1234, `${API_BASE}/`), { url, expiresAtServerMs: 1234 });
  assert.equal(validateUninstallSignal(null, 1234, API_BASE), null);
  assert.equal(validateUninstallSignal(url, null, API_BASE), null);
  assert.equal(validateUninstallSignal(url, 1234, 'http://myexodus-53804.web.app'), null);
  assert.equal(validateUninstallSignal(url, 1234, 'https://other.example.test'), null);
  assert.equal(
    validateUninstallSignal(`https://myexodus-53804.web.app.evil.test${UNINSTALL_SIGNAL_PATH}${capability}`, 1234, API_BASE),
    null,
  );
  assert.equal(validateUninstallSignal(`${API_BASE}${UNINSTALL_SIGNAL_PATH}${'A'.repeat(31)}`, 1234, API_BASE), null);
  assert.equal(validateUninstallSignal(`${API_BASE}${UNINSTALL_SIGNAL_PATH}${'A'.repeat(33)}`, 1234, API_BASE), null);
  assert.equal(validateUninstallSignal(`${API_BASE}${UNINSTALL_SIGNAL_PATH}${'A'.repeat(31)}!`, 1234, API_BASE), null);
  assert.equal(validateUninstallSignal(`${API_BASE}${UNINSTALL_SIGNAL_PATH}${capability}/extra`, 1234, API_BASE), null);
  assert.equal(validateUninstallSignal(url, -1, API_BASE), null);
  assert.equal(validateUninstallSignal(url, 1.5, API_BASE), null);

  assert.deepEqual(parseUninstallSignal({ url, expiresAtServerMs: 1234 }), { url, expiresAtServerMs: 1234 });
  assert.equal(parseUninstallSignal(null), null);
  assert.equal(parseUninstallSignal(undefined), null);
  assert.equal(parseUninstallSignal({ url, expiresAtServerMs: 1234, extra: true }), null);
  assert.equal(parseUninstallSignal({ url: 7, expiresAtServerMs: 1234 }), null);
  assert.equal(parseUninstallSignal({ url, expiresAtServerMs: -1 }), null);
  assert.equal(parseUninstallSignal([url, 1234]), null);
});

test('removeAllOwnedRules removes owned rules only with readback and reports failure codes', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  await dnr.api.updateDynamicRules({
    addRules: [
      ownedRule(100001, 'adult.example.com'),
      ownedRule(500001, 'gamble.example.com'),
      ownedRule(7, 'foreign.example.com'),
    ],
  });
  const manager = createRuleManager({ openDb: async () => db, dnr: dnr.api, family: 'chromium' });

  assert.deepEqual(await manager.removeAllOwnedRules(), {
    status: 'removed',
    removedRuleCount: 2,
    remainingOwnedRuleCount: 0,
  });
  assert.deepEqual([...dnr.store.keys()], [7]);
  assert.deepEqual(await manager.removeAllOwnedRules(), {
    status: 'removed',
    removedRuleCount: 0,
    remainingOwnedRuleCount: 0,
  });

  const readFail = fakeDnr();
  await readFail.api.updateDynamicRules({ addRules: [ownedRule(100001, 'adult.example.com')] });
  readFail.hooks.failReadOnCall = 1;
  const readFailManager = createRuleManager({ openDb: async () => db, dnr: readFail.api, family: 'chromium' });
  assert.deepEqual(await readFailManager.removeAllOwnedRules(), {
    status: 'failed',
    code: 'read_failed',
    remainingOwnedRuleCount: null,
  });

  const updateFail = fakeDnr();
  await updateFail.api.updateDynamicRules({ addRules: [ownedRule(100001, 'adult.example.com')] });
  updateFail.hooks.failUpdate = true;
  const updateFailManager = createRuleManager({ openDb: async () => db, dnr: updateFail.api, family: 'chromium' });
  assert.deepEqual(await updateFailManager.removeAllOwnedRules(), {
    status: 'failed',
    code: 'apply_failed',
    remainingOwnedRuleCount: null,
  });
  assert.equal(updateFail.store.size, 1);

  const readbackFail = fakeDnr();
  await readbackFail.api.updateDynamicRules({ addRules: [ownedRule(100001, 'adult.example.com')] });
  readbackFail.hooks.failReadOnCall = 2;
  const readbackFailManager = createRuleManager({ openDb: async () => db, dnr: readbackFail.api, family: 'chromium' });
  assert.deepEqual(await readbackFailManager.removeAllOwnedRules(), {
    status: 'failed',
    code: 'readback_failed',
    remainingOwnedRuleCount: null,
  });

  const noop = fakeDnr();
  await noop.api.updateDynamicRules({
    addRules: [ownedRule(100001, 'adult.example.com'), ownedRule(500001, 'gamble.example.com')],
  });
  noop.hooks.noopUpdate = true;
  const noopManager = createRuleManager({ openDb: async () => db, dnr: noop.api, family: 'chromium' });
  assert.deepEqual(await noopManager.removeAllOwnedRules(), {
    status: 'failed',
    code: 'rules_remaining',
    remainingOwnedRuleCount: 2,
  });
});

test('the client refuses a revocation-scope ticket for any route besides receipt and ack', async () => {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const peer = makePeer();
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const deviceKey = { deviceId: DEVICE_ID, signingPrivateKey: deviceRecord.signingPrivateKey };
  for (const [method, path] of [
    ['POST', `${BASE_PATH}/sync`],
    ['GET', `${BASE_PATH}/revocation-receipt/`],
    ['POST', `${BASE_PATH}/unpair-request`],
  ]) {
    await assert.rejects(
      sendSignedRequest({
        apiBaseUrl: API_BASE,
        deviceKey,
        method,
        path,
        ...(method === 'POST' ? { body: {} } : {}),
        scope: 'revocation',
        fetchImpl: peer.fetchImpl,
      }),
      (error) => error instanceof BrowserApiError && error.code === 'REVOCATION_SCOPE_NOT_PERMITTED',
    );
  }
  assert.equal(peer.state.challengeCalls, 0);
});

test('revocation cleanup verifies the receipt, removes rules, acknowledges and wipes local state', async () => {
  const env = await setupRevocation();
  await writeMeta(env.db, META_KEYS.uninstallSignal, { url: 'https://example.invalid/x', expiresAtServerMs: 1 });
  await writeStoreRecord(env.db, 'telemetryOutbox', { id: 'outbox-1', category: 'adult' });

  assert.equal(await env.cleanup.pending(), false);
  assert.equal(await isRevocationPending(env.db), false);
  assert.equal(await env.cleanup.attempt(), 'completed');

  assert.equal(env.peer.state.receiptCalls.length, 1);
  assert.equal(env.peer.state.receiptCalls[0].scope, 'revocation');
  assert.equal(env.peer.state.ackCalls.length, 1);
  assert.equal(env.peer.state.ackCalls[0].scope, 'revocation');
  assert.match(env.peer.state.ackCalls[0].requestId, /^[0-9a-f-]{36}$/);
  assert.equal(env.peer.state.ackCalls[0].body.requestId, env.peer.state.ackCalls[0].requestId);
  assert.equal(env.dnr.store.size, 0);
  assert.deepEqual(await readAllStoreRecords(env.db, 'deviceKeys'), []);
  assert.deepEqual(await readAllStoreRecords(env.db, 'telemetryOutbox'), []);
  assert.equal(await readPolicyEnrollment(env.db), null);
  assert.equal(await readMeta(env.db, META_KEYS.uninstallSignal), undefined);
  assert.equal(await readCleanupPending(env.db), null);
  assert.equal((await loadActiveDeviceKeys(env.db)).state, 'unpaired');
  assert.deepEqual(await readStoredStatus(env.db), INITIAL_STORED_STATUS);
  assert.equal(await env.cleanup.pending(), false);
  assert.equal(await isRevocationPending(env.db), false);
  assert.equal(await env.cleanup.attempt(), 'not_paired');
  assert.equal(env.peer.state.ackCalls.length, 1);
});

test('revocation cleanup rejects a foreign-signed or mismatched-device receipt without changes', async () => {
  const receipts = [
    buildReceipt({ controlKey: foreignControl }),
    buildReceipt({ deviceId: '99999999-9999-4999-8999-999999999999' }),
  ];
  for (const receipt of receipts) {
    const env = await setupRevocation({ peer: { receipt } });
    assert.equal(await env.cleanup.attempt(), 'receipt_invalid');
    assert.equal(env.peer.state.ackCalls.length, 0);
    assert.equal(env.dnr.store.size, 2);
    assert.equal(await readCleanupPending(env.db), null);
    assert.equal((await loadActiveDeviceKeys(env.db)).state, 'usable');
    assert.ok((await readPolicyEnrollment(env.db)) !== null);
  }
});

test('revocation cleanup keeps the tombstone across a failed ack and retries the same request', async () => {
  const env = await setupRevocation({ peer: { ackFailuresRemaining: 1 } });

  assert.equal(await env.cleanup.attempt(), 'ack_pending');
  assert.equal(env.dnr.store.size, 0);
  assert.equal(env.peer.state.receiptCalls.length, 1);
  assert.equal(env.peer.state.ackCalls.length, 1);
  const tombstone = await readCleanupPending(env.db);
  assert.ok(tombstone !== null);
  assert.equal(tombstone.id, CLEANUP_PENDING_ID);
  assert.equal(tombstone.receiptId, RECEIPT_ID);
  assert.equal(tombstone.deviceId, DEVICE_ID);
  assert.equal(tombstone.accountUid, ACCOUNT_UID);
  assert.equal(tombstone.policyEpoch, EPOCH);
  assert.equal(tombstone.revokedAtServerMs, SERVER_TIME);
  assert.equal(tombstone.reasonCode, 'android_revoked');
  assert.equal(tombstone.ackRequestId, env.peer.state.ackCalls[0].requestId);
  assert.equal(tombstone.recordedAtLocalMs, LOCAL_NOW);
  assert.equal(await env.cleanup.pending(), true);
  assert.equal(await isRevocationPending(env.db), true);
  assert.equal((await loadActiveDeviceKeys(env.db)).state, 'usable');

  assert.equal(await env.cleanup.attempt(), 'completed');
  assert.equal(env.peer.state.receiptCalls.length, 1);
  assert.equal(env.peer.state.ackCalls.length, 2);
  assert.equal(env.peer.state.ackCalls[1].requestId, env.peer.state.ackCalls[0].requestId);
  assert.deepEqual(env.peer.state.ackCalls[1].body, env.peer.state.ackCalls[0].body);
  assert.equal(await readCleanupPending(env.db), null);
  assert.deepEqual(await readAllStoreRecords(env.db, 'deviceKeys'), []);
  assert.deepEqual(await readStoredStatus(env.db), INITIAL_STORED_STATUS);
});

test('revocation cleanup replaces a stale tombstone with a fresh receipt and ack', async () => {
  const env = await setupRevocation({ peer: { staleReceiptId: STALE_RECEIPT_ID } });
  await writeCleanupPending(env.db, {
    id: CLEANUP_PENDING_ID,
    receiptId: STALE_RECEIPT_ID,
    deviceId: DEVICE_ID,
    accountUid: ACCOUNT_UID,
    policyEpoch: EPOCH,
    revokedAtServerMs: SERVER_TIME - 1000,
    reasonCode: 'android_revoked',
    ackRequestId: STALE_ACK_REQUEST_ID,
    recordedAtLocalMs: LOCAL_NOW - 1000,
  });

  assert.equal(await env.cleanup.attempt(), 'completed');
  assert.equal(env.peer.state.receiptCalls.length, 1);
  assert.equal(env.peer.state.ackCalls.length, 2);
  assert.equal(env.peer.state.ackCalls[0].requestId, STALE_ACK_REQUEST_ID);
  assert.equal(env.peer.state.ackCalls[0].body.receiptId, STALE_RECEIPT_ID);
  assert.equal(env.peer.state.ackCalls[1].body.receiptId, RECEIPT_ID);
  assert.notEqual(env.peer.state.ackCalls[1].requestId, STALE_ACK_REQUEST_ID);
  assert.equal(env.dnr.store.size, 0);
  assert.equal(await readCleanupPending(env.db), null);
  assert.deepEqual(await readAllStoreRecords(env.db, 'deviceKeys'), []);

  const foreign = await setupRevocation();
  await writeCleanupPending(foreign.db, {
    id: CLEANUP_PENDING_ID,
    receiptId: STALE_RECEIPT_ID,
    deviceId: '99999999-9999-4999-8999-999999999999',
    accountUid: ACCOUNT_UID,
    policyEpoch: EPOCH,
    revokedAtServerMs: SERVER_TIME - 1000,
    reasonCode: 'android_revoked',
    ackRequestId: STALE_ACK_REQUEST_ID,
    recordedAtLocalMs: LOCAL_NOW - 1000,
  });
  assert.equal(await foreign.cleanup.attempt(), 'completed');
  assert.equal(foreign.peer.state.receiptCalls.length, 1);
  assert.equal(foreign.peer.state.ackCalls.length, 1);
  assert.equal(foreign.peer.state.ackCalls[0].body.receiptId, RECEIPT_ID);
  assert.equal(foreign.dnr.store.size, 0);
});

test('revocation cleanup reports not_revoked and receipt_unavailable without local damage', async () => {
  const cases = [
    [{ revoked: false }, 'not_revoked', 0],
    [{ receipt: null }, 'receipt_unavailable', 1],
    [{ receiptError: { status: 503, code: 'SERVICE_UNAVAILABLE' } }, 'receipt_unavailable', 1],
    [{ down: true }, 'receipt_unavailable', 0],
  ];
  for (const [peerOptions, expected, receipts] of cases) {
    const env = await setupRevocation({ peer: peerOptions });
    assert.equal(await env.cleanup.attempt(), expected);
    assert.equal(env.peer.state.receiptCalls.length, receipts);
    assert.equal(env.peer.state.ackCalls.length, 0);
    assert.equal(env.dnr.store.size, 2);
    assert.equal(await readCleanupPending(env.db), null);
    assert.equal((await loadActiveDeviceKeys(env.db)).state, 'usable');
    assert.ok((await readPolicyEnrollment(env.db)) !== null);
  }
});

test('revocation cleanup does not acknowledge or write a tombstone when rule removal fails', async () => {
  const env = await setupRevocation();
  env.dnr.hooks.failUpdate = true;
  assert.equal(await env.cleanup.attempt(), 'rule_removal_failed');
  assert.equal(env.peer.state.receiptCalls.length, 1);
  assert.equal(env.peer.state.ackCalls.length, 0);
  assert.equal(env.dnr.store.size, 2);
  assert.equal(await readCleanupPending(env.db), null);
  assert.equal(await env.cleanup.pending(), false);
  assert.equal((await loadActiveDeviceKeys(env.db)).state, 'usable');
  assert.ok((await readPolicyEnrollment(env.db)) !== null);
});

test('revoked sync runs receipt cleanup once and leaves the extension unpaired with no traffic', async () => {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const dnr = fakeDnr();
  await dnr.api.updateDynamicRules({
    addRules: [ownedRule(100001, 'adult.example.com'), ownedRule(500001, 'gamble.example.com')],
  });
  const peer = makePeer({ revoked: true, receipt: buildReceipt() });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { dnr });

  const outcome = await ctx.coordinator.sync();
  assert.deepEqual(outcome, {
    status: 'revoked',
    code: 'DEVICE_REVOKED',
    policy: 'none',
    policyCode: null,
    dataset: 'none',
    datasetCode: null,
    reconcile: 'none',
    reconcileCode: null,
  });
  assert.deepEqual(peer.state.challengeScopes, [
    { scope: 'normal', method: 'POST', path: `${BASE_PATH}/sync` },
    { scope: 'revocation', method: 'GET', path: `${BASE_PATH}/revocation-receipt` },
    { scope: 'revocation', method: 'POST', path: `${BASE_PATH}/revocation-ack` },
  ]);
  assert.equal(peer.state.syncCalls.length, 0);
  assert.equal(peer.state.receiptCalls.length, 1);
  assert.equal(peer.state.ackCalls.length, 1);
  assert.equal(peer.state.ackCalls[0].body.receiptId, RECEIPT_ID);
  assert.equal(dnr.store.size, 0);
  assert.deepEqual(await readAllStoreRecords(db, 'deviceKeys'), []);
  assert.equal(await readPolicyEnrollment(db), null);
  assert.equal(await readCleanupPending(db), null);
  assert.deepEqual(await readStoredStatus(db), INITIAL_STORED_STATUS);

  const challengesAfter = peer.state.challengeCalls;
  const second = await ctx.coordinator.sync();
  assert.equal(second.status, 'not_paired');
  assert.equal(second.code, null);
  assert.equal(peer.state.challengeCalls, challengesAfter);
  assert.equal(peer.state.ackCalls.length, 1);
});

test('a failed revocation ack keeps the tombstone and the next sync retries the identical request', async () => {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const dnr = fakeDnr();
  await dnr.api.updateDynamicRules({ addRules: [ownedRule(100001, 'adult.example.com')] });
  const peer = makePeer({ revoked: true, receipt: buildReceipt(), ackFailuresRemaining: 1 });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { dnr });

  const first = await ctx.coordinator.sync();
  assert.equal(first.status, 'revoked');
  assert.equal(first.code, 'DEVICE_REVOKED');
  assert.equal(peer.state.syncCalls.length, 0);
  assert.equal(peer.state.receiptCalls.length, 1);
  assert.equal(peer.state.ackCalls.length, 1);
  assert.equal(dnr.store.size, 0);
  const tombstone = await readCleanupPending(db);
  assert.ok(tombstone !== null);
  assert.equal(tombstone.receiptId, RECEIPT_ID);
  assert.equal(tombstone.ackRequestId, peer.state.ackCalls[0].requestId);
  assert.equal((await loadActiveDeviceKeys(db)).state, 'usable');
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'revoked');

  const challengesBefore = peer.state.challengeCalls;
  const second = await ctx.coordinator.sync();
  assert.equal(second.status, 'revoked');
  assert.equal(second.code, 'completed');
  assert.equal(peer.state.syncCalls.length, 0);
  assert.equal(peer.state.receiptCalls.length, 1);
  assert.equal(peer.state.ackCalls.length, 2);
  assert.equal(peer.state.ackCalls[1].requestId, peer.state.ackCalls[0].requestId);
  assert.deepEqual(peer.state.ackCalls[1].body, peer.state.ackCalls[0].body);
  assert.equal(peer.state.challengeCalls, challengesBefore + 1);
  assert.equal(await readCleanupPending(db), null);
  assert.deepEqual(await readAllStoreRecords(db, 'deviceKeys'), []);
  assert.deepEqual(await readStoredStatus(db), INITIAL_STORED_STATUS);

  const third = await ctx.coordinator.sync();
  assert.equal(third.status, 'not_paired');
  assert.equal(peer.state.challengeCalls, challengesBefore + 1);
});

test('startup skips rule recovery while revocation cleanup is pending', async () => {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const dnr = fakeDnr();
  await dnr.api.updateDynamicRules({ addRules: [ownedRule(100001, 'adult.example.com')] });
  const peer = makePeer({ revoked: true, receipt: buildReceipt(), ackFailuresRemaining: 1 });
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer, { dnr });
  await ctx.coordinator.sync();
  assert.ok((await readCleanupPending(db)) !== null);

  let recoveryCalls = 0;
  const originalRecover = ctx.ruleManager.recoverOnStartup;
  ctx.ruleManager.recoverOnStartup = async () => {
    recoveryCalls += 1;
    return originalRecover();
  };

  const pendingStartup = await ctx.coordinator.startup();
  assert.equal(recoveryCalls, 0);
  assert.equal(pendingStartup.recovery, null);
  assert.equal(pendingStartup.sync.status, 'revoked');
  assert.equal(pendingStartup.sync.code, 'completed');
  assert.deepEqual(await readAllStoreRecords(db, 'deviceKeys'), []);

  const cleanStartup = await ctx.coordinator.startup();
  assert.equal(recoveryCalls, 1);
  assert.ok(cleanStartup.recovery !== null);
  assert.equal(cleanStartup.recovery.journal, 'none');
  assert.equal(cleanStartup.sync.status, 'not_paired');
});

test('sync stores a validated uninstall signal, re-applies it and ignores invalid values', async () => {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const peer = makePeer();
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer);
  const url = `${API_BASE}${UNINSTALL_SIGNAL_PATH}${'A'.repeat(32)}`;
  const expires = SERVER_TIME + 90 * 24 * 60 * 60 * 1000;

  peer.state.uninstallSignalUrl = url;
  peer.state.uninstallSignalExpiresAtServerMs = expires;
  assert.equal((await ctx.coordinator.sync()).status, 'synced');
  assert.deepEqual(ctx.urls, [url]);
  assert.deepEqual(await readMeta(db, META_KEYS.uninstallSignal), { url, expiresAtServerMs: expires });

  peer.state.uninstallSignalUrl = null;
  peer.state.uninstallSignalExpiresAtServerMs = null;
  assert.equal((await ctx.coordinator.sync()).status, 'synced');
  assert.deepEqual(ctx.urls, [url, url]);
  assert.deepEqual(await readMeta(db, META_KEYS.uninstallSignal), { url, expiresAtServerMs: expires });

  const invalid = `https://evil.example.test${UNINSTALL_SIGNAL_PATH}${'B'.repeat(32)}`;
  peer.state.uninstallSignalUrl = invalid;
  peer.state.uninstallSignalExpiresAtServerMs = expires;
  assert.equal((await ctx.coordinator.sync()).status, 'synced');
  assert.deepEqual(ctx.urls, [url, url, url]);
  assert.deepEqual(await readMeta(db, META_KEYS.uninstallSignal), { url, expiresAtServerMs: expires });

  const noHookDb = await freshDb();
  const noHookPair = await seedPairing(noHookDb);
  const noHookPeer = makePeer({ uninstallSignalUrl: url, uninstallSignalExpiresAtServerMs: expires });
  noHookPeer.setSigningKey(noHookPair.deviceRecord.signingPublicKey);
  const noHook = makeCoordinator(noHookDb, noHookPeer, { withUninstallHook: false });
  assert.equal((await noHook.coordinator.sync()).status, 'synced');
  assert.deepEqual(await readMeta(noHookDb, META_KEYS.uninstallSignal), { url, expiresAtServerMs: expires });
});

test('requestUnpair files a pending request with Android and maps failures', async () => {
  const db = await freshDb();
  const { deviceRecord } = await seedPairing(db);
  const peer = makePeer();
  peer.setSigningKey(deviceRecord.signingPublicKey);
  const ctx = makeCoordinator(db, peer);

  const result = await ctx.coordinator.requestUnpair();
  assert.equal(result.ok, true);
  assert.match(result.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(peer.state.unpairCalls.length, 1);
  assert.equal(peer.state.unpairCalls[0].scope, 'normal');
  assert.equal(peer.state.unpairCalls[0].requestId, result.requestId);
  assert.deepEqual(peer.state.unpairCalls[0].body, {
    requestId: result.requestId,
    reasonCode: 'user_requested',
  });
  assert.deepEqual(await readMeta(db, META_KEYS.unpairRequest), {
    requestId: result.requestId,
    requestedAtLocalMs: LOCAL_NOW,
  });
  assert.equal((await loadActiveDeviceKeys(db)).state, 'usable');
  assert.ok((await readPolicyEnrollment(db)) !== null);

  const emptyDb = await freshDb();
  const emptyPeer = makePeer();
  const empty = makeCoordinator(emptyDb, emptyPeer);
  assert.deepEqual(await empty.coordinator.requestUnpair(), { ok: false, reason: 'not_paired' });
  assert.equal(emptyPeer.state.challengeCalls, 0);

  for (const [peerOptions, expected] of [
    [{ unpairError: { status: 409, code: 'DEVICE_STATE_CONFLICT' } }, { ok: false, reason: 'not_paired' }],
    [{ unpairError: { status: 401, code: 'TICKET_INVALID' } }, { ok: false, reason: 'recovery_required' }],
    [{ unpairError: { status: 503, code: 'SERVICE_UNAVAILABLE' } }, { ok: false, reason: 'retryable_failure' }],
    [{ unpairError: { status: 400, code: 'VALIDATION_FAILED' } }, { ok: false, reason: 'VALIDATION_FAILED' }],
  ]) {
    const caseDb = await freshDb();
    const casePair = await seedPairing(caseDb);
    const casePeer = makePeer(peerOptions);
    casePeer.setSigningKey(casePair.deviceRecord.signingPublicKey);
    const caseCtx = makeCoordinator(caseDb, casePeer);
    assert.deepEqual(await caseCtx.coordinator.requestUnpair(), expected);
    assert.equal(await readMeta(caseDb, META_KEYS.unpairRequest), undefined);
  }

  const revokedDb = await freshDb();
  const revokedPair = await seedPairing(revokedDb);
  const revokedPeer = makePeer({ revoked: true });
  revokedPeer.setSigningKey(revokedPair.deviceRecord.signingPublicKey);
  const revoked = makeCoordinator(revokedDb, revokedPeer);
  assert.deepEqual(await revoked.coordinator.requestUnpair(), { ok: false, reason: 'revoked' });
  assert.equal((await readStoredStatus(revokedDb)).deviceAuthorization, 'revoked');
  const challengesAfter = revokedPeer.state.challengeCalls;
  assert.deepEqual(await revoked.coordinator.requestUnpair(), { ok: false, reason: 'revoked' });
  assert.equal(revokedPeer.state.challengeCalls, challengesAfter);
});
