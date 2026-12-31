// Step 11 unit coverage (plan §4.5, §4.6, §4.7, §8.11): background runtime registration —
// synchronous listener wiring, periodic alarm management, alarm routing, permission and
// message handling, status building and version parsing, exercised with a coordinator stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

globalThis.__MX_PUBLIC_CONFIG__ = {
  browserFamily: 'chromium',
  apiBaseUrl: 'https://myexodus-53804.web.app',
  datasetBaseUrl: 'https://dataset.example.test',
  canaryBaseUrl: 'https://myexodus-53804.web.app',
  datasetManifestKey: { keyId: 'test-dataset-key-1', spkiBase64: 'AA' },
  controlKey: { keyId: 'control-key-1', spkiBase64: 'AA' },
};

const runtime = await import('../../src/core/runtime.ts');
const { getDatabase } = await import('../../src/core/persistence/database.ts');
const { META_KEYS, readStoredStatus, writeStoredStatus, writeStoreRecord, writeMeta, deleteStoreRecord } = await import(
  '../../src/core/persistence/repositories.ts'
);
const { INITIAL_STORED_STATUS } = await import('../../src/core/status/snapshot.ts');
const { OUTBOX_STORE, clearTelemetryInTransaction } = await import('../../src/core/telemetry/outbox.ts');
const { writeVerifiedPolicyRecord, POLICY_CURRENT_ID, POLICY_STORE } = await import('../../src/core/policy/store.ts');
const { bytesToBase64Url } = await import('../../src/core/crypto/encoding.ts');
const { BLOCK_PAGE_CONTEXT_MESSAGE, BLOCK_PAGE_VIEW_MESSAGE } = await import(
  '../../src/core/telemetry/blockPageMessage.ts'
);
const { randomUUID } = await import('node:crypto');

const SYNCED = {
  status: 'synced',
  code: null,
  policy: 'none',
  policyCode: null,
  dataset: 'none',
  datasetCode: null,
  reconcile: 'none',
  reconcileCode: null,
};

function makeApi(options = {}) {
  const listeners = { installed: [], startup: [], message: [], alarm: [], permAdded: [], permRemoved: [] };
  const alarms = new Map();
  for (const [name, period] of options.initialAlarms ?? []) {
    alarms.set(name, { name, periodInMinutes: period });
  }
  const created = [];
  const cleared = [];
  const tabsCreated = [];
  const api = {
    runtime: {
      id: 'ext-id-1',
      getURL: (path) => `chrome-extension://ext-id-1/${path}`,
      getManifest: () => ({ version: options.version ?? '0.1.0', host_permissions: ['<all_urls>'] }),
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      onStartup: { addListener: (fn) => listeners.startup.push(fn) },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      openOptionsPage: async () => undefined,
      sendMessage: async () => undefined,
    },
    permissions: {
      contains: async () => options.contains ?? true,
      request: async () => true,
      getAll: async () => ({ origins: ['<all_urls>'] }),
      onAdded: { addListener: (fn) => listeners.permAdded.push(fn) },
      onRemoved: { addListener: (fn) => listeners.permRemoved.push(fn) },
    },
    alarms: {
      create: (name, info) => {
        created.push({ name, ...info });
        alarms.set(name, { name, periodInMinutes: info.periodInMinutes, delayInMinutes: info.delayInMinutes });
      },
      get: (name) => alarms.get(name),
      clear: (name) => {
        cleared.push(name);
        alarms.delete(name);
        return true;
      },
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) },
    },
    __listeners: listeners,
    __alarms: alarms,
    __created: created,
    __cleared: cleared,
    __tabsCreated: tabsCreated,
  };
  if (options.noTabs !== true) {
    api.tabs = {
      create: (createOptions) => {
        tabsCreated.push(createOptions);
        return Promise.resolve({});
      },
    };
  }
  if (options.extension !== undefined) api.extension = options.extension;
  return api;
}

function stubCoordinator(overrides = {}) {
  const calls = { sync: 0, startup: 0, cheapCheck: 0, fullReadback: 0, acknowledgeActivation: 0 };
  const coordinator = {
    async sync() {
      calls.sync += 1;
      return overrides.syncOutcome ?? SYNCED;
    },
    async startup() {
      calls.startup += 1;
      return overrides.startupOutcome ?? { recovery: null, sync: await coordinator.sync() };
    },
    async cheapCheck() {
      calls.cheapCheck += 1;
      return overrides.cheapCheckOutcome ?? { status: 'ok', ruleCount: 0 };
    },
    async fullReadback() {
      calls.fullReadback += 1;
      return overrides.fullReadbackOutcome ?? { status: 'verified', digestHex: 'a'.repeat(64), ruleCount: 0 };
    },
    async acknowledgeActivation() {
      calls.acknowledgeActivation += 1;
      return true;
    },
  };
  return { coordinator, calls };
}

async function flushUntil(predicate, tries = 200) {
  for (let index = 0; index < tries; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('condition was not reached');
}

function countingCanary(result = 'unknown', atLocalMs = 1_800_000_000_000) {
  const state = { calls: 0 };
  return {
    state,
    canary: {
      run: async () => {
        state.calls += 1;
        return { result, atLocalMs };
      },
    },
  };
}

async function waitForStored(db, predicate, tries = 200) {
  for (let index = 0; index < tries; index += 1) {
    if (predicate(await readStoredStatus(db))) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('stored status condition was not reached');
}

async function deleteMeta(db, key) {
  await new Promise((resolve, reject) => {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

test('buildStatus composes a fresh profile with live host access', async () => {
  globalThis.indexedDB = new IDBFactory();
  const api = makeApi({ contains: true });
  const snapshot = await runtime.buildStatus(api, () => 1_800_000_000_000);
  assert.equal(snapshot.extensionVersion, '0.1.0');
  assert.equal(snapshot.browserFamily, 'chromium');
  assert.equal(snapshot.dimensions.hostAccess, 'all_sites');
  assert.equal(snapshot.dimensions.blockPage, 'redirect_available');
  assert.equal(snapshot.dimensions.deviceAuthorization, 'unpaired');
  assert.equal(snapshot.summary, 'not_protecting');
  assert.equal(snapshot.policyRevision, null);
  assert.equal(snapshot.presence, 'unknown');

  const restricted = await runtime.buildStatus(makeApi({ contains: false }), () => 1_800_000_000_000);
  assert.equal(restricted.dimensions.hostAccess, 'missing');
  assert.equal(restricted.dimensions.blockPage, 'unavailable');
  assert.equal(restricted.summary, 'not_protecting');
});

test('handleRuntimeMessage maps GET_STATUS and SYNC_NOW outcomes', async () => {
  globalThis.indexedDB = new IDBFactory();
  const api = makeApi();
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'UNKNOWN' }), {
    ok: false,
    error: 'unknown_message',
  });
  const snapshot = await runtime.handleRuntimeMessage(api, { type: 'MX_GET_STATUS' }, { nowMs: () => 1_800_000_000_000 });
  assert.equal(snapshot.extensionVersion, '0.1.0');

  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_SYNC_NOW' }), {
    ok: false,
    reason: 'not_available',
  });
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_SYNC_NOW' }, { coordinator: null }), {
    ok: false,
    reason: 'not_available',
  });

  const okStub = stubCoordinator();
  assert.deepEqual(
    await runtime.handleRuntimeMessage(api, { type: 'MX_SYNC_NOW' }, { coordinator: okStub.coordinator }),
    { ok: true },
  );
  assert.equal(okStub.calls.sync, 1);

  const refusedStub = stubCoordinator({ syncOutcome: { ...SYNCED, status: 'retryable_failure', code: 'SERVICE_UNAVAILABLE' } });
  assert.deepEqual(
    await runtime.handleRuntimeMessage(api, { type: 'MX_SYNC_NOW' }, { coordinator: refusedStub.coordinator }),
    { ok: false, reason: 'retryable_failure' },
  );

  const throwing = {
    ...stubCoordinator().coordinator,
    async sync() {
      throw new Error('boom');
    },
  };
  assert.deepEqual(
    await runtime.handleRuntimeMessage(api, { type: 'MX_SYNC_NOW' }, { coordinator: throwing }),
    { ok: false, reason: 'permanent_failure' },
  );
});

test('handleRuntimeMessage routes pairing messages to the pairing flow', async () => {
  const api = makeApi();
  const calls = [];
  const pairing = {
    state: async () => {
      calls.push('state');
      return { phase: 'idle' };
    },
    start: async (label, options) => {
      calls.push(`start:${label}${options?.rePair === true ? ':rePair' : ''}`);
      return { phase: 'awaiting_scan' };
    },
    poll: async () => {
      calls.push('poll');
      return { phase: 'approved' };
    },
    confirm: async () => {
      calls.push('confirm');
      return { phase: 'completed' };
    },
    cancel: async () => {
      calls.push('cancel');
      return { phase: 'cancelled' };
    },
  };
  assert.equal(await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_STATE' }), null);
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_STATE' }, { pairing }), {
    phase: 'idle',
  });
  assert.deepEqual(
    await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_START', browserLabel: 'Chrome on macOS' }, { pairing }),
    { phase: 'awaiting_scan' },
  );
  assert.deepEqual(
    await runtime.handleRuntimeMessage(
      api,
      { type: 'MX_PAIRING_START', browserLabel: 'Chrome on macOS', rePair: true },
      { pairing },
    ),
    { phase: 'awaiting_scan' },
  );
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_POLL' }, { pairing }), {
    phase: 'approved',
  });
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_CONFIRM' }, { pairing }), {
    phase: 'completed',
  });
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_CANCEL' }, { pairing }), {
    phase: 'cancelled',
  });
  assert.deepEqual(calls, [
    'state',
    'start:Chrome on macOS',
    'start:Chrome on macOS:rePair',
    'poll',
    'confirm',
    'cancel',
  ]);
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_PAIRING_START' }), {
    ok: false,
    error: 'unknown_message',
  });
});

test('parseBrowserVersion maps Chrome and Firefox user agents', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Mozilla/5.0 Chrome/150.0.7871.125 Safari/537.36' },
      configurable: true,
    });
    assert.equal(runtime.parseBrowserVersion(), 'chrome-150.0.7871.125');
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Mozilla/5.0 Firefox/162.0' },
      configurable: true,
    });
    assert.equal(runtime.parseBrowserVersion(), 'firefox-162.0');
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'curl/8.7.1' }, configurable: true });
    assert.equal(runtime.parseBrowserVersion(), 'unknown');
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
  }
});

test('registerRuntime registers all listeners synchronously and creates the periodic alarms', async () => {
  const api = makeApi();
  const stub = stubCoordinator();
  runtime.registerRuntime(api, { coordinator: stub.coordinator, canary: null });
  assert.equal(api.__listeners.installed.length, 1);
  assert.equal(api.__listeners.startup.length, 1);
  assert.equal(api.__listeners.message.length, 1);
  assert.equal(api.__listeners.alarm.length, 1);
  assert.equal(api.__listeners.permAdded.length, 1);
  assert.equal(api.__listeners.permRemoved.length, 1);
  await flushUntil(() => api.__created.length >= 2);
  const created = api.__created
    .map((alarm) => ({ name: alarm.name, delay: alarm.delayInMinutes, period: alarm.periodInMinutes }))
    .sort((left, right) => left.name.localeCompare(right.name));
  assert.deepEqual(created, [
    { name: 'mx-readback', delay: 360, period: 360 },
    { name: 'mx-sync', delay: 1, period: 1 },
  ]);
});

test('existing alarms with the right period are kept and a wrong period is recreated', async () => {
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  runtime.registerRuntime(api, { coordinator: stubCoordinator().coordinator, canary: null });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(api.__created.length, 0);

  const wrong = makeApi({ initialAlarms: [['mx-sync', 30]] });
  runtime.registerRuntime(wrong, { coordinator: stubCoordinator().coordinator, canary: null });
  await flushUntil(() => wrong.__created.length >= 2);
  assert.deepEqual(
    wrong.__created.map((alarm) => ({ name: alarm.name, delay: alarm.delayInMinutes, period: alarm.periodInMinutes })),
    [
      { name: 'mx-sync', delay: 1, period: 1 },
      { name: 'mx-readback', delay: 360, period: 360 },
    ],
  );
});

test('onInstalled and onStartup run recovery startup', async () => {
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const stub = stubCoordinator();
  runtime.registerRuntime(api, { coordinator: stub.coordinator, canary: null });
  api.__listeners.installed[0]();
  await flushUntil(() => stub.calls.startup === 1 && stub.calls.sync === 1);
  api.__listeners.startup[0]();
  await flushUntil(() => stub.calls.startup === 2 && stub.calls.sync === 2);
  assert.equal(api.__created.length, 0);
});

test('mx-sync alarm runs a cheap check then sync and full readback only on drift', async () => {
  const healthy = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const okStub = stubCoordinator();
  runtime.registerRuntime(healthy, { coordinator: okStub.coordinator, canary: null });
  healthy.__listeners.alarm[0]({ name: 'mx-sync' });
  await flushUntil(() => okStub.calls.cheapCheck === 1 && okStub.calls.sync === 1);
  assert.equal(okStub.calls.fullReadback, 0);

  const drifted = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const mismatchStub = stubCoordinator({
    cheapCheckOutcome: { status: 'mismatch', expectedRuleCount: 3, observedRuleCount: 1 },
  });
  runtime.registerRuntime(drifted, { coordinator: mismatchStub.coordinator, canary: null });
  drifted.__listeners.alarm[0]({ name: 'mx-sync' });
  await flushUntil(() => mismatchStub.calls.fullReadback === 1 && mismatchStub.calls.sync === 1);
  assert.equal(mismatchStub.calls.cheapCheck, 1);

  const orphaned = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const orphanStub = stubCoordinator({
    cheapCheckOutcome: { status: 'no_active_snapshot', ownedRuleCount: 0, orphaned: true },
  });
  runtime.registerRuntime(orphaned, { coordinator: orphanStub.coordinator, canary: null });
  orphaned.__listeners.alarm[0]({ name: 'mx-sync' });
  await flushUntil(() => orphanStub.calls.fullReadback === 1 && orphanStub.calls.sync === 1);
  assert.equal(orphanStub.calls.cheapCheck, 1);
});

test('mx-readback, mx-retry and unknown alarms route to their own tasks only', async () => {
  const readback = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const readbackStub = stubCoordinator();
  runtime.registerRuntime(readback, { coordinator: readbackStub.coordinator, canary: null });
  readback.__listeners.alarm[0]({ name: 'mx-readback' });
  await flushUntil(() => readbackStub.calls.fullReadback === 1);
  assert.equal(readbackStub.calls.sync, 0);
  assert.equal(readbackStub.calls.cheapCheck, 0);

  const retry = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const retryStub = stubCoordinator();
  runtime.registerRuntime(retry, { coordinator: retryStub.coordinator, canary: null });
  retry.__listeners.alarm[0]({ name: 'mx-retry' });
  await flushUntil(() => retryStub.calls.sync === 1);
  assert.equal(retryStub.calls.fullReadback, 0);
  assert.equal(retryStub.calls.cheapCheck, 0);

  const unknown = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const unknownStub = stubCoordinator();
  runtime.registerRuntime(unknown, { coordinator: unknownStub.coordinator, canary: null });
  unknown.__listeners.alarm[0]({ name: 'mx-other' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(unknownStub.calls, {
    sync: 0,
    startup: 0,
    cheapCheck: 0,
    fullReadback: 0,
    acknowledgeActivation: 0,
  });
});

test('permission changes trigger a sync', async () => {
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const stub = stubCoordinator();
  runtime.registerRuntime(api, { coordinator: stub.coordinator, canary: null });
  api.__listeners.permAdded[0]({ origins: ['<all_urls>'] });
  await flushUntil(() => stub.calls.sync === 1);
  api.__listeners.permRemoved[0]({ origins: ['<all_urls>'] });
  await flushUntil(() => stub.calls.sync === 2);
});

test('runtime messages require the extension sender id and answer GET_STATUS', async () => {
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const stub = stubCoordinator();
  const pairing = {
    state: async () => ({ phase: 'idle' }),
    start: async () => ({ phase: 'awaiting_scan' }),
    poll: async () => ({ phase: 'awaiting_scan' }),
    confirm: async () => ({ phase: 'completed' }),
    cancel: async () => ({ phase: 'cancelled' }),
  };
  runtime.registerRuntime(api, { coordinator: stub.coordinator, pairing, canary: null, nowMs: () => 1_800_000_000_000 });
  const listener = api.__listeners.message[0];

  let returned;
  const rejected = await new Promise((resolve) => {
    returned = listener({ type: 'MX_GET_STATUS' }, { id: 'other-extension' }, resolve);
  });
  assert.equal(returned, undefined);
  assert.deepEqual(rejected, { ok: false, error: 'unauthorized_sender' });

  const snapshot = await new Promise((resolve) => {
    returned = listener({ type: 'MX_GET_STATUS' }, { id: 'ext-id-1' }, resolve);
  });
  assert.equal(returned, true);
  assert.equal(snapshot.extensionVersion, '0.1.0');
  assert.equal(typeof snapshot.summary, 'string');

  const syncResult = await new Promise((resolve) => {
    returned = listener({ type: 'MX_SYNC_NOW' }, { id: 'ext-id-1' }, resolve);
  });
  assert.equal(returned, true);
  assert.deepEqual(syncResult, { ok: true });
  assert.equal(stub.calls.sync, 1);

  const pairingState = await new Promise((resolve) => {
    returned = listener({ type: 'MX_PAIRING_STATE' }, { id: 'ext-id-1' }, resolve);
  });
  assert.equal(returned, true);
  assert.deepEqual(pairingState, { phase: 'idle' });

  let responded = false;
  const unknownReturn = listener({ type: 'NOT_A_MESSAGE' }, { id: 'ext-id-1' }, () => {
    responded = true;
  });
  assert.equal(unknownReturn, undefined);
  assert.equal(responded, false);
});

test('handleRuntimeMessage maps MX_UNPAIR_REQUEST outcomes and guards missing coordinators', async () => {
  globalThis.indexedDB = new IDBFactory();
  const api = makeApi();
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_UNPAIR_REQUEST' }), {
    ok: false,
    reason: 'not_available',
  });
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_UNPAIR_REQUEST' }, { coordinator: null }), {
    ok: false,
    reason: 'not_available',
  });
  assert.deepEqual(
    await runtime.handleRuntimeMessage(api, { type: 'MX_UNPAIR_REQUEST' }, { coordinator: stubCoordinator().coordinator }),
    { ok: false, reason: 'not_available' },
  );

  let unpairCalls = 0;
  const requestId = '11111111-2222-4333-8444-555555555555';
  const coordinator = {
    ...stubCoordinator().coordinator,
    async requestUnpair() {
      unpairCalls += 1;
      return { ok: true, requestId };
    },
  };
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_UNPAIR_REQUEST' }, { coordinator }), {
    ok: true,
    requestId,
  });
  assert.equal(unpairCalls, 1);

  const failed = {
    ...stubCoordinator().coordinator,
    async requestUnpair() {
      return { ok: false, reason: 'retryable_failure' };
    },
  };
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_UNPAIR_REQUEST' }, { coordinator: failed }), {
    ok: false,
    reason: 'retryable_failure',
  });

  const throwing = {
    ...stubCoordinator().coordinator,
    async requestUnpair() {
      throw new Error('boom');
    },
  };
  assert.deepEqual(await runtime.handleRuntimeMessage(api, { type: 'MX_UNPAIR_REQUEST' }, { coordinator: throwing }), {
    ok: false,
    reason: 'permanent_failure',
  });
});

test('runtime message listener routes MX_UNPAIR_REQUEST to coordinator.requestUnpair', async () => {
  globalThis.indexedDB = new IDBFactory();
  const requestId = '11111111-2222-4333-8444-555555555555';
  let unpairCalls = 0;
  const coordinator = {
    ...stubCoordinator().coordinator,
    async requestUnpair() {
      unpairCalls += 1;
      return { ok: true, requestId };
    },
  };
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  runtime.registerRuntime(api, { coordinator, canary: null, nowMs: () => 1_800_000_000_000 });
  const listener = api.__listeners.message[0];
  let returned;
  const result = await new Promise((resolve) => {
    returned = listener({ type: 'MX_UNPAIR_REQUEST' }, { id: 'ext-id-1' }, resolve);
  });
  assert.equal(returned, true);
  assert.deepEqual(result, { ok: true, requestId });
  assert.equal(unpairCalls, 1);
});

async function seedRuntimePolicy(db, revision = '5') {
  const point = new Uint8Array(65);
  point[0] = 0x04;
  point[1] = 0x11;
  await writeVerifiedPolicyRecord(db, {
    id: POLICY_CURRENT_ID,
    policy: {
      schemaVersion: 1,
      accountUid: 'uid-1',
      deviceId: '11111111-2222-4333-8444-555555555555',
      policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      revision,
      issuedAtUtc: '2026-12-28T09:00:00Z',
      categoryToggles: { adult: true, gambling: false, social: false },
      personalRestrictions: [],
      allowList: [],
    },
    policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    revision,
    policyDigestHex: 'ab'.repeat(32),
    header: {
      protocol: 'myexodus-browser-v1',
      accountUid: 'uid-1',
      deviceId: '11111111-2222-4333-8444-555555555555',
      policyEpoch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      revision,
      schemaVersion: 1,
      issuedAtUtc: '2026-12-28T09:00:00Z',
      androidPolicyKeyId: 'android-policy-key-1',
      ephemeralEcdhPublicKey: bytesToBase64Url(point),
      nonce: bytesToBase64Url(new Uint8Array(12).fill(7)),
    },
    verifiedAtMs: 1_800_000_000_000,
  });
}

async function wipeTelemetry(db) {
  await new Promise((resolve, reject) => {
    const tx = db.transaction([OUTBOX_STORE, 'meta'], 'readwrite');
    clearTelemetryInTransaction(tx);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

test('buildStatus derives the telemetry dimension from pairing, outbox, degradation and consent', async () => {
  const db = await getDatabase();
  const api = makeApi({ contains: true });
  const now = () => 1_800_000_000_000;
  const previousStatus = await readStoredStatus(db);
  const setStatus = (deviceAuthorization) =>
    writeStoredStatus(db, { ...INITIAL_STORED_STATUS, deviceAuthorization });
  try {
    await wipeTelemetry(db);
    await setStatus('unpaired');
    assert.equal((await runtime.buildStatus(api, now)).dimensions.telemetry, 'consent_disabled');

    await setStatus('paired');
    assert.equal((await runtime.buildStatus(api, now)).dimensions.telemetry, 'enabled_healthy');

    await writeStoreRecord(db, OUTBOX_STORE, {
      id: 'agg:5:adult',
      kind: 'aggregate',
      policyRevision: '5',
      categoryId: 'adult',
      count: 1,
      firstRecordedLocalMs: 1000,
      lastRecordedLocalMs: 1000,
    });
    assert.equal((await runtime.buildStatus(api, now)).dimensions.telemetry, 'delayed');

    await writeMeta(db, META_KEYS.telemetryDegraded, { degraded: true, reason: 'outbox_corrupt', atLocalMs: 1 });
    assert.equal((await runtime.buildStatus(api, now)).dimensions.telemetry, 'degraded');

    await wipeTelemetry(db);
    await setStatus('disconnected');
    assert.equal((await runtime.buildStatus(api, now)).dimensions.telemetry, 'delayed');

    await setStatus('revoked');
    assert.equal((await runtime.buildStatus(api, now)).dimensions.telemetry, 'consent_disabled');
  } finally {
    await wipeTelemetry(db);
    await writeStoredStatus(db, previousStatus);
  }
});

test('runtime listener routes block-page messages through sender validation', async () => {
  const db = await getDatabase();
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  runtime.registerRuntime(api, { coordinator: stubCoordinator().coordinator, canary: null, nowMs: () => 1_800_000_000_000 });
  const listener = api.__listeners.message[0];
  const extensionSender = {
    id: 'ext-id-1',
    frameId: 0,
    url: 'chrome-extension://ext-id-1/blocked.html?category=adult',
    tab: { id: 4 },
  };
  const send = (message, sender) =>
    new Promise((resolve) => {
      const returned = listener(message, sender, resolve);
      if (returned === undefined) resolve(undefined);
    });
  try {
    await deleteStoreRecord(db, POLICY_STORE, POLICY_CURRENT_ID);
    assert.deepEqual(await send({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' }, extensionSender), {
      ok: false,
      error: 'policy_not_committed',
    });
    assert.deepEqual(await send({ type: BLOCK_PAGE_VIEW_MESSAGE }, extensionSender), {
      ok: false,
      error: 'invalid_message',
    });
    let returned;
    const foreign = await new Promise((resolve) => {
      returned = listener(
        { type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: randomUUID() },
        { id: 'other', frameId: 0, url: 'chrome-extension://other/blocked.html' },
        resolve,
      );
    });
    assert.equal(returned, undefined);
    assert.deepEqual(foreign, { ok: false, error: 'unauthorized_sender' });
  } finally {
    await deleteStoreRecord(db, POLICY_STORE, POLICY_CURRENT_ID);
  }
});

test('runtime listener records block-page views and flushes telemetry only on counted reports', async () => {
  const db = await getDatabase();
  await wipeTelemetry(db);
  await seedRuntimePolicy(db, '5');
  let flushes = 0;
  const telemetryBatcher = {
    flush: async () => {
      flushes += 1;
      return { status: 'idle', batchesSent: 0 };
    },
  };
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  runtime.registerRuntime(api, {
    coordinator: stubCoordinator().coordinator,
    telemetryBatcher,
    canary: null,
    nowMs: () => 1_800_000_000_000,
  });
  const listener = api.__listeners.message[0];
  const sender = {
    id: 'ext-id-1',
    frameId: 0,
    url: 'chrome-extension://ext-id-1/blocked.html?category=adult',
    tab: { id: 9 },
  };
  const send = (message) => new Promise((resolve) => listener(message, sender, resolve));
  try {
    const counted = await send({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: randomUUID() });
    assert.deepEqual(counted, { ok: true, counted: true });
    await flushUntil(() => flushes === 1);

    const duplicate = await send({ type: BLOCK_PAGE_VIEW_MESSAGE, category: 'adult', clientEventId: randomUUID() });
    assert.deepEqual(duplicate, { ok: true, counted: false, reason: 'duplicate' });
    assert.equal(flushes, 1);

    const context = await send({ type: BLOCK_PAGE_CONTEXT_MESSAGE, category: 'adult' });
    assert.deepEqual(context, { ok: true, policyRevision: '5' });
  } finally {
    await wipeTelemetry(db);
    await deleteStoreRecord(db, POLICY_STORE, POLICY_CURRENT_ID);
  }
});

test('onInstalled with reason install opens the onboarding page and other reasons do not', async () => {
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  runtime.registerRuntime(api, { coordinator: stubCoordinator().coordinator, canary: null });
  api.__listeners.installed[0]({ reason: 'update' });
  api.__listeners.installed[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(api.__tabsCreated, []);
  api.__listeners.installed[0]({ reason: 'install' });
  await flushUntil(() => api.__tabsCreated.length === 1);
  assert.deepEqual(api.__tabsCreated, [{ url: 'chrome-extension://ext-id-1/onboarding.html' }]);

  const headless = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]], noTabs: true });
  runtime.registerRuntime(headless, { coordinator: stubCoordinator().coordinator, canary: null });
  headless.__listeners.installed[0]({ reason: 'install' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(headless.tabs, undefined);
});

test('buildStatus exposes pending unpair and private-window access state', async () => {
  const db = await getDatabase();
  const now = () => 1_800_000_000_000;

  const base = await runtime.buildStatus(makeApi({ contains: true }), now);
  assert.equal(base.pendingUnpair, null);
  assert.equal(base.privateWindowAccessEnabled, null);
  assert.equal(base.dimensions.privateWindowCoverage, 'unknown');

  const covered = await runtime.buildStatus(
    makeApi({ contains: true, extension: { isAllowedIncognitoAccess: async () => true } }),
    now,
  );
  assert.equal(covered.privateWindowAccessEnabled, true);
  assert.equal(covered.dimensions.privateWindowCoverage, 'covered');
  const notCovered = await runtime.buildStatus(
    makeApi({ contains: true, extension: { isAllowedIncognitoAccess: async () => false } }),
    now,
  );
  assert.equal(notCovered.privateWindowAccessEnabled, false);
  assert.equal(notCovered.dimensions.privateWindowCoverage, 'not_covered');
  assert.equal(
    (
      await runtime.buildStatus(
        makeApi({
          contains: true,
          extension: {
            isAllowedIncognitoAccess: async () => {
              throw new Error('boom');
            },
          },
        }),
        now,
      )
    ).privateWindowAccessEnabled,
    null,
  );

  try {
    await writeMeta(db, META_KEYS.unpairRequest, { requestId: 'req-1', requestedAtLocalMs: 12345 });
    const pending = await runtime.buildStatus(makeApi({ contains: true }), now);
    assert.deepEqual(pending.pendingUnpair, { requestId: 'req-1', requestedAtLocalMs: 12345 });

    await writeMeta(db, META_KEYS.unpairRequest, { requestId: '', requestedAtLocalMs: 12345 });
    assert.equal((await runtime.buildStatus(makeApi({ contains: true }), now)).pendingUnpair, null);
  } finally {
    await deleteMeta(db, META_KEYS.unpairRequest);
  }
});

test('permission changes run the enforcement canary after syncing', async () => {
  const db = await getDatabase();
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const stub = stubCoordinator();
  const state = { calls: 0 };
  const canary = {
    run: async () => {
      state.calls += 1;
      return { result: 'unknown', atLocalMs: 500 + state.calls };
    },
  };
  runtime.registerRuntime(api, { coordinator: stub.coordinator, canary });
  api.__listeners.permAdded[0]({ origins: ['<all_urls>'] });
  await flushUntil(() => stub.calls.sync === 1 && state.calls === 1);
  await waitForStored(db, (status) => status.enforcementSelfTestAtMs === 501);
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
  api.__listeners.permRemoved[0]({ origins: ['<all_urls>'] });
  await flushUntil(() => stub.calls.sync === 2 && state.calls === 2);
  await waitForStored(db, (status) => status.enforcementSelfTestAtMs === 502);
});

test('startup and mx-readback run the enforcement canary after their coordinator work', async () => {
  const db = await getDatabase();
  const order = [];
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const base = stubCoordinator();
  const coordinator = {
    ...base.coordinator,
    async startup() {
      order.push('startup');
      return await base.coordinator.startup();
    },
    async fullReadback() {
      order.push('readback');
      return await base.coordinator.fullReadback();
    },
  };
  const canary = {
    run: async () => {
      order.push('canary');
      return { result: 'unknown', atLocalMs: 1 };
    },
  };
  runtime.registerRuntime(api, { coordinator, canary });
  api.__listeners.startup[0]();
  await flushUntil(() => order.filter((entry) => entry === 'canary').length === 1);
  assert.deepEqual(order.slice(0, 2), ['startup', 'canary']);
  await waitForStored(db, (status) => status.enforcementSelfTestAtMs === 1);
  api.__listeners.alarm[0]({ name: 'mx-readback' });
  await flushUntil(() => order.filter((entry) => entry === 'canary').length === 2);
  assert.deepEqual(order.slice(-2), ['readback', 'canary']);
});

test('only activating sync outcomes trigger the enforcement canary', async () => {
  const quiet = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const quietStub = stubCoordinator();
  const quietCanary = countingCanary();
  runtime.registerRuntime(quiet, { coordinator: quietStub.coordinator, canary: quietCanary.canary });
  quiet.__listeners.alarm[0]({ name: 'mx-sync' });
  await flushUntil(() => quietStub.calls.sync === 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(quietCanary.state.calls, 0);

  const activated = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const activatedStub = stubCoordinator({ syncOutcome: { ...SYNCED, reconcile: 'activated' } });
  const activatedCanary = countingCanary();
  runtime.registerRuntime(activated, { coordinator: activatedStub.coordinator, canary: activatedCanary.canary });
  activated.__listeners.alarm[0]({ name: 'mx-sync' });
  await flushUntil(() => activatedStub.calls.sync === 1 && activatedCanary.state.calls === 1);

  const dataset = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  const datasetStub = stubCoordinator({ syncOutcome: { ...SYNCED, dataset: 'activated' } });
  const datasetCanary = countingCanary();
  runtime.registerRuntime(dataset, { coordinator: datasetStub.coordinator, canary: datasetCanary.canary });
  dataset.__listeners.alarm[0]({ name: 'mx-sync' });
  await flushUntil(() => datasetStub.calls.sync === 1 && datasetCanary.state.calls === 1);
});

test('overlapping canary runs are coalesced into one execution', async () => {
  const db = await getDatabase();
  const api = makeApi({ initialAlarms: [['mx-sync', 1], ['mx-readback', 360]] });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let runs = 0;
  const canary = {
    run: async () => {
      runs += 1;
      await gate;
      return { result: 'passed', atLocalMs: 777 };
    },
  };
  runtime.registerRuntime(api, { coordinator: stubCoordinator().coordinator, canary });
  api.__listeners.startup[0]();
  api.__listeners.alarm[0]({ name: 'mx-readback' });
  await flushUntil(() => runs === 1);
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 1);
  release();
  await waitForStored(db, (status) => status.enforcementSelfTest === 'passed' && status.enforcementSelfTestAtMs === 777);
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
  api.__listeners.alarm[0]({ name: 'mx-readback' });
  await flushUntil(() => runs === 2);
});
