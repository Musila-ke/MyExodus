// Step 9 unit coverage (plan §4.4–§4.6, §8.14):
// journaled activation, readback verification, compensation/rollback, crash recovery,
// acknowledgement settlement, readback checks and the browser DNR adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { openDatabase } from '../../src/core/persistence/database.ts';
import {
  META_KEYS,
  readMeta,
  readStoredStatus,
  writeStoredStatus,
  writeStoreRecord,
} from '../../src/core/persistence/repositories.ts';
import {
  parseActivationJournalRecord,
  parseActiveRuleState,
  readActivationJournal,
  readRuleSnapshot,
  writeActivationJournal,
  writeRuleSnapshot,
} from '../../src/core/filtering/activationJournal.ts';
import { compileDnrRules } from '../../src/core/filtering/ruleCompiler.ts';
import {
  computeSnapshotDelta,
  snapshotFromCompile,
  snapshotRuleIds,
  snapshotRulesSorted,
} from '../../src/core/filtering/ruleModel.ts';
import { browserDnrApi, createRuleManager } from '../../src/core/filtering/ruleManager.ts';
import { RULE_GROUP_IDS } from '../../src/core/filtering/ruleIds.ts';

const DOMAINS_A = { adult: ['blocked.example.com'], gambling: [], social: [] };
const DOMAINS_B = { adult: ['other.example.com'], gambling: [], social: [] };
const DOMAINS_C = { adult: ['third.example.com'], gambling: [], social: [] };

async function freshDb() {
  globalThis.indexedDB = new IDBFactory();
  return openDatabase();
}

function policy(overrides = {}) {
  return {
    schemaVersion: 1,
    accountUid: 'uid-1',
    deviceId: 'device-1',
    policyEpoch: 'epoch-1',
    revision: '1',
    issuedAtUtc: '2026-12-28T10:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: false },
    personalRestrictions: [],
    allowList: [],
    ...overrides,
  };
}

async function makeReport(policyOverrides = {}, domains = DOMAINS_A, extra = {}) {
  return compileDnrRules({
    policy: policy(policyOverrides),
    categoryDomains: domains,
    family: extra.family ?? 'chromium',
    ...(extra.extensionBaseUrl !== undefined ? { extensionBaseUrl: extra.extensionBaseUrl } : {}),
    ...(extra.nowServerMs !== undefined ? { nowServerMs: extra.nowServerMs } : {}),
    ...(extra.quotas !== undefined ? { quotas: extra.quotas } : {}),
  });
}

function requestFor(report, overrides = {}) {
  return { report, datasetVersion: 'ds-1', ...overrides };
}

function managerFor(db, dnr, acknowledge) {
  return createRuleManager({
    openDb: async () => db,
    dnr: dnr.api,
    family: 'chromium',
    ...(acknowledge ? { acknowledge } : {}),
  });
}

// Browser getDynamicRules() shape: unset optionals come back as null and extra fields appear.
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

function fakeDnr(options = {}) {
  const store = new Map();
  const calls = [];
  const hooks = {
    beforeUpdate: null,
    afterUpdate: null,
    failUpdate: null,
    failReadOnce: false,
    failRead: false,
  };
  const api = {
    maxDynamicRules: options.maxDynamicRules ?? null,
    maxUnsafeDynamicRules: options.maxUnsafeDynamicRules ?? null,
    async updateDynamicRules(opts) {
      const callCount = calls.length + 1;
      calls.push({
        removeRuleIds: [...(opts.removeRuleIds ?? [])],
        addRules: (opts.addRules ?? []).map((rule) => structuredClone(rule)),
      });
      if (hooks.beforeUpdate) await hooks.beforeUpdate(callCount, opts);
      if (hooks.failUpdate) {
        const error = hooks.failUpdate(callCount, opts);
        if (error) throw error;
      }
      for (const id of opts.removeRuleIds ?? []) store.delete(id);
      for (const rule of opts.addRules ?? []) {
        if (store.has(rule.id)) throw new Error(`duplicate dynamic rule id ${rule.id}`);
        store.set(rule.id, structuredClone(rule));
      }
      if (hooks.afterUpdate) await hooks.afterUpdate(callCount, opts, store);
    },
    async getDynamicRules() {
      if (hooks.failRead) throw new Error('dnr read failed');
      if (hooks.failReadOnce) {
        hooks.failReadOnce = false;
        throw new Error('dnr read failed once');
      }
      const sorted = [...store.values()].sort((a, b) => a.id - b.id);
      return sorted.map(browserShape);
    },
  };
  return { api, store, calls, hooks };
}

function failSingleStoreWrites(db, storeName, failCalls) {
  const original = db.transaction.bind(db);
  const failSet = new Set(failCalls);
  const state = { count: 0 };
  db.transaction = (stores, mode, options) => {
    if (stores === storeName && mode === 'readwrite') {
      state.count += 1;
      if (failSet.has(state.count)) throw new Error(`injected failure for ${storeName} write #${state.count}`);
    }
    return original(stores, mode, options);
  };
  return {
    state,
    restore: () => {
      delete db.transaction;
    },
  };
}

function failMultiStoreTransactions(db, failCalls) {
  const original = db.transaction.bind(db);
  const failSet = new Set(failCalls);
  const state = { count: 0 };
  db.transaction = (stores, mode, options) => {
    if (Array.isArray(stores) && mode === 'readwrite') {
      state.count += 1;
      if (failSet.has(state.count)) throw new Error(`injected multi-store failure #${state.count}`);
    }
    return original(stores, mode, options);
  };
  return {
    state,
    restore: () => {
      delete db.transaction;
    },
  };
}

async function makeJournalRecord(previousReport, targetReport, options = {}) {
  const targetSnapshot = await snapshotFromCompile({
    family: 'chromium',
    digestHex: targetReport.digestHex,
    rules: targetReport.rules,
    groupCounts: targetReport.groupCounts,
  });
  let previousSide = null;
  if (previousReport !== null) {
    const previousSnapshot = await snapshotFromCompile({
      family: 'chromium',
      digestHex: previousReport.digestHex,
      rules: previousReport.rules,
      groupCounts: previousReport.groupCounts,
    });
    previousSide = {
      policyEpoch: previousReport.policyEpoch,
      revision: previousReport.revision,
      datasetVersion: 'ds-1',
      categoryToggles: { ...previousReport.categoryToggles },
      digestHex: previousSnapshot.digestHex,
      ruleCount: previousSnapshot.ruleCount,
      groupCounts: { ...previousSnapshot.groupCounts },
      snapshot: previousSnapshot,
    };
  }
  const delta =
    previousSide === null
      ? {
          changedGroups: RULE_GROUP_IDS.filter((groupId) => targetSnapshot.groupCounts[groupId] > 0),
          removeRuleIds: [],
          addRuleIds: snapshotRuleIds(targetSnapshot),
        }
      : computeSnapshotDelta(previousSide.snapshot, targetSnapshot);
  return {
    id: 'activation',
    schemaVersion: 1,
    activationId: options.activationId ?? 'crafted-activation',
    phase: options.phase ?? 'prepared',
    createdAtMs: 1700000000000,
    previous: previousSide,
    target: {
      policyEpoch: targetReport.policyEpoch,
      revision: targetReport.revision,
      datasetVersion: 'ds-1',
      categoryToggles: { ...targetReport.categoryToggles },
      digestHex: targetSnapshot.digestHex,
      ruleCount: targetSnapshot.ruleCount,
      groupCounts: { ...targetSnapshot.groupCounts },
      snapshot: targetSnapshot,
    },
    removeRuleIds: [...delta.removeRuleIds],
    addRuleIds: [...delta.addRuleIds],
    changedGroups: [...delta.changedGroups],
    acknowledgement: options.acknowledge ?? { state: 'pending', requestId: null, bodyDigestHex: null },
    failureCode: null,
  };
}

async function seedObserved(dnr, report) {
  const snapshot = await snapshotFromCompile({
    family: 'chromium',
    digestHex: report.digestHex,
    rules: report.rules,
    groupCounts: report.groupCounts,
  });
  for (const rule of snapshotRulesSorted(snapshot)) dnr.store.set(rule.id, structuredClone(rule));
  return snapshot;
}

test('initial activation journals before DNR, applies the delta, commits and clears', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  let journalDuringUpdate = null;
  dnr.hooks.beforeUpdate = async () => {
    journalDuringUpdate = await readActivationJournal(db);
  };
  const manager = managerFor(db, dnr);
  const result = await manager.activate(requestFor(report, { statusUpdate: { deviceAuthorization: 'paired' } }));

  assert.equal(journalDuringUpdate.status, 'ok');
  assert.equal(journalDuringUpdate.record.phase, 'prepared');
  assert.equal(journalDuringUpdate.record.previous, null);
  assert.equal(journalDuringUpdate.record.target.digestHex, report.digestHex);
  assert.equal(journalDuringUpdate.record.target.revision, '1');
  assert.equal(journalDuringUpdate.record.target.datasetVersion, 'ds-1');
  assert.equal(journalDuringUpdate.record.acknowledgement.state, 'pending');
  assert.equal(journalDuringUpdate.record.acknowledgement.requestId, null);
  assert.deepEqual(journalDuringUpdate.record.removeRuleIds, []);
  assert.deepEqual(journalDuringUpdate.record.addRuleIds, [
    100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1200000,
  ]);
  assert.deepEqual(journalDuringUpdate.record.changedGroups, ['category:adult', 'safesearch', 'canary']);

  assert.equal(result.status, 'activated');
  assert.equal(result.digestHex, report.digestHex);
  assert.equal(result.revision, '1');
  assert.deepEqual(result.changedGroups, ['category:adult', 'safesearch', 'canary']);
  assert.equal(result.ruleCount, 8);
  assert.equal(result.dnrMutations, 1);
  assert.equal(result.acknowledgement, 'not_required');
  assert.equal(typeof result.activationId, 'string');
  assert.ok(result.activationId.length > 0);

  assert.equal(dnr.calls.length, 1);
  assert.deepEqual(dnr.calls[0].removeRuleIds, []);
  assert.deepEqual(dnr.calls[0].addRules.map((rule) => rule.id), [
    100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1200000,
  ]);

  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  const active = await readRuleSnapshot(db, 'active');
  assert.equal(active.status, 'ok');
  assert.equal(active.snapshot.digestHex, report.digestHex);
  assert.equal(active.snapshot.ruleCount, 8);
  assert.equal((await readRuleSnapshot(db, 'previous')).status, 'none');
  assert.equal((await readRuleSnapshot(db, 'orphaned')).status, 'none');

  const activeState = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.ok(activeState !== null);
  assert.equal(activeState.activationId, result.activationId);
  assert.equal(activeState.family, 'chromium');
  assert.equal(activeState.compilerVersion, 2);
  assert.equal(activeState.policyEpoch, 'epoch-1');
  assert.equal(activeState.revision, '1');
  assert.equal(activeState.datasetVersion, 'ds-1');
  assert.equal(activeState.digestHex, report.digestHex);
  assert.equal(activeState.ruleCount, 8);
  assert.deepEqual(activeState.categoryToggles, { adult: true, gambling: false, social: false });

  const status = await readStoredStatus(db);
  assert.equal(status.enforcement, 'active');
  assert.equal(status.policyRevision, '1');
  assert.equal(status.datasetVersion, 'ds-1');
  assert.equal(status.deviceAuthorization, 'paired');
  assert.deepEqual(status.categoryToggles, { adult: true, gambling: false, social: false });
});

test('identical re-delivery is a no-op with no DNR mutations', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const manager = managerFor(db, dnr);
  assert.equal((await manager.activate(requestFor(report))).status, 'activated');
  assert.deepEqual(await manager.activate(requestFor(report)), {
    status: 'no_change',
    digestHex: report.digestHex,
    revision: '1',
  });
  assert.equal(dnr.calls.length, 1);
  const fresh = managerFor(db, dnr);
  assert.deepEqual(await fresh.activate(requestFor(report)), {
    status: 'no_change',
    digestHex: report.digestHex,
    revision: '1',
  });
  assert.equal(dnr.calls.length, 1);
});

test('revision-only bump activates with zero DNR mutations and settles the acknowledgement', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report1 = await makeReport();
  const report2 = await makeReport({ revision: '2' });
  assert.equal(report1.digestHex, report2.digestHex);
  assert.equal((await managerFor(db, dnr).activate(requestFor(report1))).status, 'activated');

  const ackCalls = [];
  let journalDuringAck = null;
  const manager = createRuleManager({
    openDb: async () => db,
    dnr: dnr.api,
    family: 'chromium',
    acknowledge: async (record) => {
      ackCalls.push(record);
      journalDuringAck = await readActivationJournal(db);
      return true;
    },
  });
  const descriptor = { requestId: 'req-1', bodyDigestHex: 'a'.repeat(64) };
  const result = await manager.activate(requestFor(report2, { acknowledgement: descriptor }));

  assert.equal(result.status, 'activated');
  assert.equal(result.revision, '2');
  assert.equal(result.dnrMutations, 0);
  assert.deepEqual(result.changedGroups, []);
  assert.equal(result.acknowledgement, 'acknowledged');
  assert.equal(dnr.calls.length, 1);

  assert.equal(ackCalls.length, 1);
  assert.equal(ackCalls[0].phase, 'committed_ack_pending');
  assert.equal(ackCalls[0].acknowledgement.state, 'pending');
  assert.equal(ackCalls[0].acknowledgement.requestId, 'req-1');
  assert.equal(ackCalls[0].acknowledgement.bodyDigestHex, 'a'.repeat(64));
  assert.equal(ackCalls[0].target.revision, '2');
  assert.equal(journalDuringAck.status, 'ok');
  assert.equal(journalDuringAck.record.phase, 'committed_ack_pending');

  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readRuleSnapshot(db, 'active')).status, 'ok');
  assert.equal((await readStoredStatus(db)).policyRevision, '2');
  const previous = await readRuleSnapshot(db, 'previous');
  assert.equal(previous.status, 'ok');
  assert.equal(previous.snapshot.digestHex, report1.digestHex);
});

test('unconfirmed acknowledgement leaves the journal committed_ack_pending and blocks activation', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report1 = await makeReport();
  const report2 = await makeReport({ revision: '2' });
  const report3 = await makeReport({ revision: '3' }, DOMAINS_B);
  assert.equal((await managerFor(db, dnr).activate(requestFor(report1))).status, 'activated');

  const descriptor = { requestId: 'req-2', bodyDigestHex: 'b'.repeat(64) };
  let ackCount = 0;
  const manager2 = createRuleManager({
    openDb: async () => db,
    dnr: dnr.api,
    family: 'chromium',
    acknowledge: async () => {
      ackCount += 1;
      return false;
    },
  });
  const result = await manager2.activate(requestFor(report2, { acknowledgement: descriptor }));
  assert.equal(result.status, 'activated');
  assert.equal(result.dnrMutations, 0);
  assert.equal(result.acknowledgement, 'pending');
  assert.equal(ackCount, 1);

  const journal = await readActivationJournal(db);
  assert.equal(journal.status, 'ok');
  assert.equal(journal.record.phase, 'committed_ack_pending');
  assert.equal(journal.record.acknowledgement.state, 'pending');
  assert.equal(journal.record.acknowledgement.requestId, 'req-2');
  assert.equal(journal.record.acknowledgement.bodyDigestHex, 'b'.repeat(64));

  const blocked = await manager2.activate(requestFor(report3));
  assert.deepEqual(blocked, { status: 'blocked', reason: 'ack_pending' });
  assert.equal(ackCount, 2);
  assert.equal(dnr.calls.length, 1);

  assert.deepEqual(await manager2.acknowledgePending(), { status: 'pending' });
  assert.equal(ackCount, 3);

  const manager3 = createRuleManager({
    openDb: async () => db,
    dnr: dnr.api,
    family: 'chromium',
    acknowledge: async () => true,
  });
  const recovery = await manager3.recoverOnStartup();
  assert.equal(recovery.journal, 'acknowledged');
  assert.equal(recovery.acknowledgement, 'acknowledged');
  assert.equal(recovery.verification.status, 'verified');
  assert.equal(recovery.verification.ruleCount, 8);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal(dnr.calls.length, 1);

  const retry = await manager3.activate(requestFor(report3));
  assert.equal(retry.status, 'activated');
  assert.equal(retry.revision, '3');
  assert.equal(dnr.calls.length, 2);
});

test('acknowledgePending classifies journal states without touching DNR', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const manager = managerFor(db, dnr);
  assert.deepEqual(await manager.acknowledgePending(), { status: 'none' });

  await writeStoreRecord(db, 'activationJournal', { id: 'activation', junk: true });
  assert.deepEqual(await manager.acknowledgePending(), { status: 'corrupt' });

  const db2 = await freshDb();
  const dnr2 = fakeDnr();
  const manager2 = managerFor(db2, dnr2);
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  await writeActivationJournal(db2, await makeJournalRecord(reportA, reportB, { phase: 'prepared' }));
  assert.deepEqual(await manager2.acknowledgePending(), { status: 'not_in_ack_phase' });

  await writeActivationJournal(db2, await makeJournalRecord(reportA, reportB, { phase: 'committed' }));
  assert.deepEqual(await manager2.acknowledgePending(), { status: 'none' });
  assert.deepEqual(await readActivationJournal(db2), { status: 'none' });
  assert.equal(dnr2.calls.length, 0);
});

test('journal prepare failure stops before any DNR call', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const fail = failSingleStoreWrites(db, 'activationJournal', [1]);
  const result = await managerFor(db, dnr).activate(requestFor(report));
  assert.deepEqual(result, { status: 'storage_failed', stage: 'journal_prepare' });
  assert.equal(fail.state.count, 1);
  assert.equal(dnr.calls.length, 0);
  assert.equal(dnr.store.size, 0);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  fail.restore();
});

test('apply failure classifies quota errors and leaves the prepared journal for recovery', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const manager = managerFor(db, dnr);

  dnr.hooks.failUpdate = () => new Error('MAX_NUMBER_OF_DYNAMIC_RULES exceeded');
  let result = await manager.activate(requestFor(report));
  assert.deepEqual(result, { status: 'apply_failed', code: 'dnr_capacity_exceeded' });
  let journal = await readActivationJournal(db);
  assert.equal(journal.status, 'ok');
  assert.equal(journal.record.phase, 'prepared');
  assert.equal(dnr.store.size, 0);
  let recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'rolled_back');
  assert.equal(recovery.acknowledgement, 'none');
  assert.equal(recovery.verification.status, 'no_active_snapshot');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });

  dnr.hooks.failUpdate = () => new Error('rule limit exceeded');
  result = await manager.activate(requestFor(report));
  assert.deepEqual(result, { status: 'apply_failed', code: 'dnr_capacity_exceeded' });
  recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'rolled_back');

  dnr.hooks.failUpdate = () => new Error('io failure');
  result = await manager.activate(requestFor(report));
  assert.deepEqual(result, { status: 'apply_failed', code: 'dnr_apply_failed' });
  dnr.hooks.failUpdate = null;
  recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'rolled_back');
  assert.equal((await readActivationJournal(db)).status, 'none');
});

test('readback failure after DNR apply compensates back to the previous rules', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  dnr.hooks.afterUpdate = (callCount) => {
    if (callCount === 2) dnr.hooks.failReadOnce = true;
  };
  const result = await manager.activate(requestFor(reportB));
  assert.deepEqual(result, { status: 'compensated', reason: 'readback_failed', restoredPrevious: true });
  assert.equal(dnr.calls.length, 3);
  assert.deepEqual(dnr.calls[2].removeRuleIds, [
    100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1200000,
  ]);
  assert.deepEqual(dnr.calls[2].addRules.map((rule) => rule.id), [
    100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1200000,
  ]);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readStoredStatus(db)).enforcement, 'active');
  const readback = await manager.fullReadback();
  assert.equal(readback.status, 'verified');
  assert.equal(readback.digestHex, reportA.digestHex);
});

test('readback content mismatch after DNR apply compensates back to the previous rules', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  dnr.hooks.afterUpdate = (callCount, _opts, store) => {
    if (callCount === 2) store.get(100000).priority = 999;
  };
  const result = await manager.activate(requestFor(reportB));
  assert.deepEqual(result, { status: 'compensated', reason: 'readback_mismatch', restoredPrevious: true });
  assert.equal(dnr.calls.length, 3);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
  assert.equal(dnr.store.get(100000).priority, 130);
  assert.equal((await readStoredStatus(db)).enforcement, 'active');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
});

test('dnr_applied journal persist failure compensates back to the previous rules', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  const fail = failSingleStoreWrites(db, 'activationJournal', [2]);
  const result = await manager.activate(requestFor(reportB));
  assert.deepEqual(result, { status: 'compensated', reason: 'persist_failed', restoredPrevious: true });
  assert.equal(fail.state.count, 3);
  fail.restore();
  assert.equal(dnr.calls.length, 3);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  const active = await readRuleSnapshot(db, 'active');
  assert.equal(active.snapshot.digestHex, reportA.digestHex);
  assert.equal((await readStoredStatus(db)).policyRevision, '1');
});

test('readback_verified journal persist failure compensates back to the previous rules', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  const fail = failSingleStoreWrites(db, 'activationJournal', [3]);
  const result = await manager.activate(requestFor(reportB));
  assert.deepEqual(result, { status: 'compensated', reason: 'persist_failed', restoredPrevious: true });
  assert.equal(fail.state.count, 4);
  fail.restore();
  assert.equal(dnr.calls.length, 3);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
});

test('a failing commitExtra metadata probe aborts the commit transaction and compensates', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  const commitExtra = (tx) => {
    tx.objectStore('meta').put({ key: 'probe', value: 1 });
    throw new Error('commit fault');
  };
  const result = await manager.activate(requestFor(reportB, { commitExtra }));
  assert.deepEqual(result, { status: 'compensated', reason: 'persist_failed', restoredPrevious: true });
  assert.equal(await readMeta(db, 'probe'), undefined);
  assert.equal(dnr.calls.length, 3);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
  const active = await readRuleSnapshot(db, 'active');
  assert.equal(active.snapshot.digestHex, reportA.digestHex);
  assert.equal((await readStoredStatus(db)).policyRevision, '1');
  const activeState = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.equal(activeState.revision, '1');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
});

test('a failed commit transaction compensates back to the previous rules', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  const fail = failMultiStoreTransactions(db, [1]);
  const result = await manager.activate(requestFor(reportB));
  assert.deepEqual(result, { status: 'compensated', reason: 'persist_failed', restoredPrevious: true });
  assert.equal(fail.state.count, 1);
  fail.restore();
  assert.equal(dnr.calls.length, 3);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
  const active = await readRuleSnapshot(db, 'active');
  assert.equal(active.snapshot.digestHex, reportA.digestHex);
  assert.equal((await readStoredStatus(db)).policyRevision, '1');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
});

test('initial activation readback mismatch compensates to an empty rule set', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  dnr.hooks.afterUpdate = (callCount, _opts, store) => {
    if (callCount === 1) store.get(100000).priority = 999;
  };
  const manager = managerFor(db, dnr);
  const result = await manager.activate(requestFor(report));
  assert.deepEqual(result, { status: 'compensated', reason: 'readback_mismatch', restoredPrevious: false });
  assert.equal(dnr.calls.length, 2);
  assert.deepEqual(dnr.calls[1].removeRuleIds, [
    100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1200000,
  ]);
  assert.deepEqual(dnr.calls[1].addRules, []);
  assert.equal(dnr.store.size, 0);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readStoredStatus(db)).enforcement, 'unavailable');
  assert.equal((await readRuleSnapshot(db, 'active')).status, 'none');
});

test('failed rollback persists rollback_required, blocks activation, and recovers when DNR heals', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  let restoreFailures = 2;
  dnr.hooks.afterUpdate = (callCount, _opts, store) => {
    if (callCount === 2) store.get(100000).priority = 999;
  };
  dnr.hooks.failUpdate = (callCount) => {
    if (callCount >= 3 && restoreFailures > 0) {
      restoreFailures -= 1;
      return new Error('restore failed');
    }
    return null;
  };
  const result = await manager.activate(requestFor(reportB));
  assert.deepEqual(result, { status: 'rollback_failed', reason: 'readback_mismatch' });
  assert.equal(dnr.calls.length, 3);
  let journal = await readActivationJournal(db);
  assert.equal(journal.status, 'ok');
  assert.equal(journal.record.phase, 'rollback_required');
  assert.equal(journal.record.failureCode, 'readback_mismatch');
  assert.equal((await readStoredStatus(db)).enforcement, 'unknown');

  const blocked = await manager.activate(requestFor(reportB));
  assert.deepEqual(blocked, { status: 'blocked', reason: 'rollback_required' });
  assert.equal(dnr.calls.length, 4);
  assert.equal(restoreFailures, 0);

  dnr.hooks.afterUpdate = null;
  dnr.hooks.failUpdate = null;
  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'rolled_back');
  assert.equal(recovery.acknowledgement, 'none');
  assert.equal(recovery.verification.status, 'verified');
  assert.equal(recovery.verification.digestHex, reportA.digestHex);
  assert.equal(recovery.verification.ruleCount, 8);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readStoredStatus(db)).enforcement, 'active');
  assert.equal(dnr.calls.length, 5);

  const retry = await manager.activate(requestFor(reportB));
  assert.equal(retry.status, 'activated');
  assert.equal(retry.dnrMutations, 1);
  assert.equal(dnr.calls.length, 6);
});

test('startup recovery recognizes the previous rules when the journal is still prepared', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'prepared' }));

  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'previous_preserved');
  assert.equal(recovery.acknowledgement, 'none');
  assert.equal(recovery.verification.status, 'verified');
  assert.equal(recovery.verification.digestHex, reportA.digestHex);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, reportA.digestHex);
  assert.equal((await readStoredStatus(db)).enforcement, 'active');
  assert.equal(dnr.calls.length, 1);
});

test('startup recovery forward-commits when the observed rules already match the target', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  await seedObserved(dnr, reportB);
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'dnr_applied' }));

  const manager = managerFor(db, dnr);
  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'forward_committed');
  assert.equal(recovery.acknowledgement, 'not_required');
  assert.equal(recovery.verification.status, 'verified');
  assert.equal(recovery.verification.digestHex, reportB.digestHex);
  assert.equal(dnr.calls.length, 0);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, reportB.digestHex);
  const previous = await readRuleSnapshot(db, 'previous');
  assert.equal(previous.status, 'ok');
  assert.equal(previous.snapshot.digestHex, reportA.digestHex);
  const activeState = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.equal(activeState.revision, '2');
  assert.equal(activeState.digestHex, reportB.digestHex);
  const status = await readStoredStatus(db);
  assert.equal(status.policyRevision, '2');
  assert.equal(status.enforcement, 'active');
});

test('startup recovery forward-commits and retries a pending acknowledgement', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  await seedObserved(dnr, reportB);
  const descriptor = { state: 'pending', requestId: 'req-9', bodyDigestHex: 'c'.repeat(64) };
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'readback_verified', acknowledge: descriptor }));

  let ackCalls = 0;
  const manager = managerFor(db, dnr, async () => {
    ackCalls += 1;
    return false;
  });
  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'forward_committed');
  assert.equal(recovery.acknowledgement, 'pending');
  assert.equal(ackCalls, 1);
  const journal = await readActivationJournal(db);
  assert.equal(journal.status, 'ok');
  assert.equal(journal.record.phase, 'committed_ack_pending');
  assert.equal(journal.record.acknowledgement.requestId, 'req-9');

  const manager2 = managerFor(db, dnr, async () => true);
  const recovery2 = await manager2.recoverOnStartup();
  assert.equal(recovery2.journal, 'acknowledged');
  assert.equal(recovery2.acknowledgement, 'acknowledged');
  assert.equal(recovery2.verification.status, 'verified');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal(dnr.calls.length, 0);
});

test('startup recovery rolls back to previous when observed rules match neither side', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  dnr.store.set(1000001, {
    id: 1000001,
    priority: 499,
    action: { type: 'block' },
    condition: { requestDomains: ['stray.example.com'], resourceTypes: ['main_frame'] },
  });
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'prepared' }));

  const manager = managerFor(db, dnr);
  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'rolled_back');
  assert.equal(recovery.acknowledgement, 'none');
  assert.equal(dnr.calls.length, 1);
  assert.deepEqual(dnr.calls[0].removeRuleIds, [1000001]);
  assert.deepEqual(dnr.calls[0].addRules.map((rule) => rule.id), [
    100000, 500000, 1090000, 1090001, 1090002, 1090003, 1090004, 1200000,
  ]);
  assert.equal(dnr.store.size, 8);
  assert.equal(recovery.verification.status, 'no_active_snapshot');
  assert.equal(recovery.verification.ownedRuleCount, 8);
  assert.equal(recovery.verification.orphaned, true);
  assert.equal((await readStoredStatus(db)).enforcement, 'unknown');
});

test('a rollback_required journal retries on startup and reports the mismatch while it fails', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  await seedObserved(dnr, reportB);
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'rollback_required' }));

  let fail = true;
  dnr.hooks.failUpdate = () => (fail ? new Error('restore fails') : null);
  const first = await manager.recoverOnStartup();
  assert.equal(first.journal, 'rollback_required');
  assert.deepEqual(first.verification, {
    status: 'mismatch',
    reason: 'digest_mismatch',
    expectedRuleCount: 8,
    observedRuleCount: 8,
  });
  assert.equal((await readStoredStatus(db)).enforcement, 'unavailable');

  fail = false;
  const second = await manager.recoverOnStartup();
  assert.equal(second.journal, 'rolled_back');
  assert.equal(second.verification.status, 'verified');
  assert.equal(second.verification.digestHex, reportA.digestHex);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readStoredStatus(db)).enforcement, 'active');
  assert.equal(dnr.calls.length, 3);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'blocked.example.com');
});

test('a corrupt journal blocks activation until cleared', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  await writeStoreRecord(db, 'activationJournal', { id: 'activation', junk: true });
  const manager = managerFor(db, dnr);
  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'corrupt');
  assert.equal(recovery.acknowledgement, 'none');
  assert.equal(recovery.verification.status, 'no_active_snapshot');
  assert.deepEqual(await manager.activate(requestFor(report)), { status: 'blocked', reason: 'journal_corrupt' });
  assert.deepEqual(await manager.acknowledgePending(), { status: 'corrupt' });
  assert.equal(dnr.calls.length, 0);
});

test('startup recovery settles and clears a committed journal, then activation proceeds', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr, async () => true);
  await manager.activate(requestFor(reportA));
  const descriptor = { state: 'pending', requestId: 'req-c', bodyDigestHex: 'd'.repeat(64) };
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'committed', acknowledge: descriptor }));

  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'acknowledged');
  assert.equal(recovery.acknowledgement, 'acknowledged');
  assert.equal(recovery.verification.status, 'verified');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal(dnr.calls.length, 1);

  const result = await manager.activate(requestFor(reportB));
  assert.equal(result.status, 'activated');
  assert.equal(dnr.calls.length, 2);
});

test('startup recovery clears a committed journal that needs no acknowledgement', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'committed' }));

  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'cleared');
  assert.equal(recovery.acknowledgement, 'not_required');
  assert.equal(recovery.verification.status, 'verified');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal(dnr.calls.length, 1);
});

test('activate recovers an interrupted journal before running', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const reportC = await makeReport({ revision: '3' }, DOMAINS_C);
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(reportA));
  await writeActivationJournal(db, await makeJournalRecord(reportA, reportB, { phase: 'prepared' }));

  const result = await manager.activate(requestFor(reportC));
  assert.equal(result.status, 'activated');
  assert.equal(result.revision, '3');
  assert.equal(dnr.calls.length, 2);
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, reportC.digestHex);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'third.example.com');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
});

test('zero-delta metadata commit failure leaves a prepared journal that recovery forward-commits', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report1 = await makeReport();
  const report2 = await makeReport({ revision: '2' });
  const manager = managerFor(db, dnr);
  await manager.activate(requestFor(report1));
  const fail = failMultiStoreTransactions(db, [1]);
  const result = await manager.activate(requestFor(report2));
  assert.deepEqual(result, { status: 'storage_failed', stage: 'metadata_commit' });
  assert.equal(fail.state.count, 1);
  fail.restore();

  const journal = await readActivationJournal(db);
  assert.equal(journal.status, 'ok');
  assert.equal(journal.record.phase, 'prepared');
  assert.equal(journal.record.target.revision, '2');
  assert.equal((await readStoredStatus(db)).policyRevision, '1');

  const recovery = await manager.recoverOnStartup();
  assert.equal(recovery.journal, 'forward_committed');
  assert.equal(recovery.acknowledgement, 'not_required');
  assert.equal(recovery.verification.status, 'verified');
  assert.equal(dnr.calls.length, 1);
  assert.equal((await readStoredStatus(db)).policyRevision, '2');
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
});

test('fullReadback verifies, detects mismatches, and reports missing snapshots', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const manager = managerFor(db, dnr);

  assert.deepEqual(await manager.fullReadback(), { status: 'no_active_snapshot', ownedRuleCount: 0, orphaned: false });

  await manager.activate(requestFor(report));
  assert.deepEqual(await manager.fullReadback(), { status: 'verified', digestHex: report.digestHex, ruleCount: 8 });
  assert.equal((await readStoredStatus(db)).enforcement, 'active');

  dnr.store.set(1000001, {
    id: 1000001,
    priority: 499,
    action: { type: 'block' },
    condition: { requestDomains: ['extra.example.com'], resourceTypes: ['main_frame'] },
  });
  let result = await manager.fullReadback();
  assert.deepEqual(result, {
    status: 'mismatch',
    reason: 'count_mismatch',
    expectedRuleCount: 8,
    observedRuleCount: 9,
  });
  assert.equal((await readStoredStatus(db)).enforcement, 'unavailable');
  dnr.store.delete(1000001);

  const originalFallback = structuredClone(dnr.store.get(500000));
  dnr.store.get(500000).priority = 128;
  result = await manager.fullReadback();
  assert.deepEqual(result, {
    status: 'mismatch',
    reason: 'digest_mismatch',
    expectedRuleCount: 8,
    observedRuleCount: 8,
  });
  dnr.store.set(500000, originalFallback);

  const canary = structuredClone(dnr.store.get(1200000));
  dnr.store.delete(1200000);
  dnr.store.set(1000001, {
    id: 1000001,
    priority: 499,
    action: { type: 'block' },
    condition: { requestDomains: ['extra.example.com'], resourceTypes: ['main_frame'] },
  });
  result = await manager.fullReadback();
  assert.deepEqual(result, {
    status: 'mismatch',
    reason: 'unexpected_rule',
    expectedRuleCount: 8,
    observedRuleCount: 8,
  });
  dnr.store.delete(1000001);
  dnr.store.set(1200000, canary);

  dnr.hooks.failRead = true;
  assert.deepEqual(await manager.fullReadback(), { status: 'read_failed' });
  assert.equal((await readStoredStatus(db)).enforcement, 'unknown');
  dnr.hooks.failRead = false;

  result = await manager.fullReadback();
  assert.equal(result.status, 'verified');
  assert.equal((await readStoredStatus(db)).enforcement, 'active');

  const activeSnapshot = await readRuleSnapshot(db, 'active');
  await writeRuleSnapshot(db, 'active', { ...activeSnapshot.snapshot, digestHex: 'e'.repeat(64) });
  result = await manager.fullReadback();
  assert.deepEqual(result, {
    status: 'mismatch',
    reason: 'snapshot_corrupt',
    expectedRuleCount: 8,
    observedRuleCount: 8,
  });
  assert.equal((await readStoredStatus(db)).enforcement, 'unavailable');
});

test('fullReadback snapshots orphaned owned rules when no active snapshot exists', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  await seedObserved(dnr, report);
  dnr.store.set(77777, {
    id: 77777,
    priority: 1,
    action: { type: 'block' },
    condition: { requestDomains: ['foreign.example.com'], resourceTypes: ['main_frame'] },
  });
  const manager = managerFor(db, dnr);
  const result = await manager.fullReadback();
  assert.deepEqual(result, { status: 'no_active_snapshot', ownedRuleCount: 8, orphaned: true });
  const orphaned = await readRuleSnapshot(db, 'orphaned');
  assert.equal(orphaned.status, 'ok');
  assert.equal(orphaned.snapshot.digestHex, report.digestHex);
  assert.equal(orphaned.snapshot.ruleCount, 8);
  assert.equal((await readStoredStatus(db)).enforcement, 'unknown');
});

test('activation after an orphaned snapshot replaces it and records it as previous', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  await seedObserved(dnr, reportA);
  const manager = managerFor(db, dnr);
  const orphan = await manager.fullReadback();
  assert.equal(orphan.status, 'no_active_snapshot');
  assert.equal(orphan.orphaned, true);

  const result = await manager.activate(requestFor(reportB));
  assert.equal(result.status, 'activated');
  assert.equal(result.dnrMutations, 1);
  assert.deepEqual(result.changedGroups, ['category:adult']);
  assert.equal(dnr.calls.length, 1);
  assert.deepEqual(dnr.calls[0].removeRuleIds, [100000, 500000]);
  assert.equal((await readRuleSnapshot(db, 'orphaned')).status, 'none');
  const previous = await readRuleSnapshot(db, 'previous');
  assert.equal(previous.status, 'ok');
  assert.equal(previous.snapshot.digestHex, reportA.digestHex);
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, reportB.digestHex);
  const status = await readStoredStatus(db);
  assert.equal(status.enforcement, 'active');
  assert.equal(status.policyRevision, '2');
});

test('activation of an orphaned snapshot with identical rules is a zero-mutation metadata commit', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  await seedObserved(dnr, report);
  const manager = managerFor(db, dnr);
  const orphan = await manager.fullReadback();
  assert.equal(orphan.orphaned, true);

  const result = await manager.activate(requestFor(report));
  assert.equal(result.status, 'activated');
  assert.equal(result.dnrMutations, 0);
  assert.deepEqual(result.changedGroups, []);
  assert.equal(dnr.calls.length, 0);
  assert.equal((await readRuleSnapshot(db, 'orphaned')).status, 'none');
  const previous = await readRuleSnapshot(db, 'previous');
  assert.equal(previous.status, 'ok');
  assert.equal(previous.snapshot.digestHex, report.digestHex);
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, report.digestHex);
  const status = await readStoredStatus(db);
  assert.equal(status.enforcement, 'active');
  assert.equal(status.policyRevision, '1');
  const activeState = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.equal(activeState.digestHex, report.digestHex);
});

test('cheapRuleCheck compares owned rule IDs without writes', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const manager = managerFor(db, dnr);

  assert.deepEqual(await manager.cheapRuleCheck(), {
    status: 'no_active_snapshot',
    ownedRuleCount: 0,
    orphaned: false,
  });
  await manager.activate(requestFor(report));
  await writeStoredStatus(db, { ...(await readStoredStatus(db)), enforcement: 'partial' });

  dnr.store.set(77777, {
    id: 77777,
    priority: 1,
    action: { type: 'block' },
    condition: { requestDomains: ['foreign.example.com'], resourceTypes: ['main_frame'] },
  });
  assert.deepEqual(await manager.cheapRuleCheck(), { status: 'ok', ruleCount: 8 });

  dnr.store.get(500000).priority = 128;
  assert.deepEqual(await manager.cheapRuleCheck(), { status: 'ok', ruleCount: 8 });
  dnr.store.get(500000).priority = 129;

  const canary = structuredClone(dnr.store.get(1200000));
  dnr.store.delete(1200000);
  dnr.store.set(1000001, {
    id: 1000001,
    priority: 499,
    action: { type: 'block' },
    condition: { requestDomains: ['extra.example.com'], resourceTypes: ['main_frame'] },
  });
  assert.deepEqual(await manager.cheapRuleCheck(), {
    status: 'mismatch',
    expectedRuleCount: 8,
    observedRuleCount: 8,
  });
  dnr.store.delete(1000001);
  dnr.store.set(1200000, canary);

  dnr.hooks.failRead = true;
  assert.deepEqual(await manager.cheapRuleCheck(), { status: 'read_failed' });
  dnr.hooks.failRead = false;
  assert.equal((await readStoredStatus(db)).enforcement, 'partial');
});

test('resolveLatest can supersede the supplied request before activation', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportOld = await makeReport();
  const reportNew = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  let resolved = 0;
  const result = await manager.activate(requestFor(reportOld), {
    resolveLatest: async () => {
      resolved += 1;
      return requestFor(reportNew);
    },
  });
  assert.equal(resolved, 1);
  assert.equal(result.status, 'activated');
  assert.equal(result.revision, '2');
  assert.equal(dnr.calls.length, 1);
  assert.equal(dnr.store.get(100000).condition.requestDomains[0], 'other.example.com');
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, reportNew.digestHex);
});

test('a failing or identical resolveLatest falls back to the supplied request', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const manager = managerFor(db, dnr);
  const result = await manager.activate(requestFor(report), {
    resolveLatest: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(result.status, 'activated');
  assert.equal(result.revision, '1');

  const report2 = await makeReport({ revision: '2' });
  const result2 = await managerFor(db, dnr).activate(requestFor(report2), {
    resolveLatest: async () => requestFor(report2),
  });
  assert.equal(result2.status, 'activated');
  assert.equal(result2.dnrMutations, 0);
});

test('concurrent activations are serialized single-flight', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const manager = managerFor(db, dnr);
  const [first, second] = await Promise.all([
    manager.activate(requestFor(reportA)),
    manager.activate(requestFor(reportB)),
  ]);
  assert.equal(first.status, 'activated');
  assert.equal(first.revision, '1');
  assert.equal(second.status, 'activated');
  assert.equal(second.revision, '2');
  assert.equal(dnr.calls.length, 2);
  assert.equal((await readRuleSnapshot(db, 'active')).snapshot.digestHex, reportB.digestHex);
  const status = await readStoredStatus(db);
  assert.equal(status.policyRevision, '2');
  assert.equal(status.enforcement, 'active');
});

test('runtime quotas reject over-budget activations before journaling', async () => {
  const db = await freshDb();
  const report = await makeReport();

  const dnrSmall = fakeDnr({ maxDynamicRules: 2 });
  let result = await managerFor(db, dnrSmall).activate(requestFor(report));
  assert.deepEqual(result, { status: 'rejected', code: 'dnr_capacity_exceeded' });
  assert.equal(dnrSmall.calls.length, 0);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readRuleSnapshot(db, 'active')).status, 'none');

  const reportTwo = await makeReport(
    { categoryToggles: { adult: true, gambling: true, social: false } },
    { adult: ['blocked.example.com'], gambling: ['bet.example.com'], social: [] },
  );
  const dnrUnsafe = fakeDnr({ maxUnsafeDynamicRules: 1 });
  result = await managerFor(db, dnrUnsafe).activate(requestFor(reportTwo));
  assert.deepEqual(result, { status: 'rejected', code: 'dnr_capacity_exceeded' });
  assert.equal(dnrUnsafe.calls.length, 0);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });

  const dnrOk = fakeDnr({ maxDynamicRules: 10, maxUnsafeDynamicRules: 7 });
  result = await managerFor(db, dnrOk).activate(requestFor(reportTwo));
  assert.equal(result.status, 'activated');
  assert.equal(result.ruleCount, 10);
  assert.equal(dnrOk.calls.length, 1);
});

test('invalid activation requests are rejected as target_mismatch without side effects', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  const manager = managerFor(db, dnr);
  const badRequests = [
    null,
    { ...requestFor(report), datasetVersion: '' },
    { ...requestFor(report), acknowledgement: { requestId: 'req-1', bodyDigestHex: 'zz' } },
    { ...requestFor(report), acknowledgement: { requestId: '', bodyDigestHex: 'a'.repeat(64) } },
    requestFor({ ...report, digestHex: '1'.repeat(64) }),
    requestFor({ ...report, ruleCount: report.ruleCount + 1 }),
    requestFor({ ...report, family: 'firefox' }),
    { report: { ...report, compilerVersion: 3 }, datasetVersion: 'ds-1' },
  ];
  for (const bad of badRequests) {
    const result = await manager.activate(bad);
    assert.deepEqual(result, { status: 'rejected', code: 'target_mismatch' });
  }
  assert.equal(dnr.calls.length, 0);
  assert.deepEqual(await readActivationJournal(db), { status: 'none' });
  assert.equal((await readRuleSnapshot(db, 'active')).status, 'none');
});

test('browserDnrApi adapts a declarativeNetRequest namespace and requires both methods', async () => {
  const calls = [];
  const namespace = {
    MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
    MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES: 5000,
    updateDynamicRules: async (options) => {
      calls.push({ self: namespace, options });
    },
    getDynamicRules: async () => {
      calls.push({ self: namespace });
      return [];
    },
  };
  const api = browserDnrApi({ declarativeNetRequest: namespace });
  assert.equal(api.maxDynamicRules, 30000);
  assert.equal(api.maxUnsafeDynamicRules, 5000);
  await api.updateDynamicRules({ removeRuleIds: [1] });
  assert.deepEqual(await api.getDynamicRules(), []);
  assert.equal(calls[0].self, namespace);
  assert.deepEqual(calls[0].options, { removeRuleIds: [1] });
  assert.equal(calls[1].self, namespace);

  assert.throws(() => browserDnrApi({}), /declarativeNetRequest API unavailable/);
  assert.throws(() => browserDnrApi({ declarativeNetRequest: {} }), /declarativeNetRequest API unavailable/);
  assert.throws(
    () => browserDnrApi({ declarativeNetRequest: { updateDynamicRules: async () => {} } }),
    /declarativeNetRequest API unavailable/,
  );

  const weird = browserDnrApi({
    declarativeNetRequest: {
      updateDynamicRules: async () => {},
      getDynamicRules: async () => [],
      MAX_NUMBER_OF_DYNAMIC_RULES: -1,
      MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES: 1.5,
    },
  });
  assert.equal(weird.maxDynamicRules, null);
  assert.equal(weird.maxUnsafeDynamicRules, null);

  const bare = browserDnrApi({
    declarativeNetRequest: { updateDynamicRules: async () => {}, getDynamicRules: async () => [] },
  });
  assert.equal(bare.maxDynamicRules, null);
  assert.equal(bare.maxUnsafeDynamicRules, null);
});

test('parseActivationJournalRecord accepts the crafted journal and rejects tampering', async () => {
  const reportA = await makeReport();
  const reportB = await makeReport({ revision: '2' }, DOMAINS_B);
  const record = await makeJournalRecord(reportA, reportB, { phase: 'prepared' });
  const parsed = parseActivationJournalRecord(record);
  assert.equal(parsed.phase, 'prepared');
  assert.equal(parsed.target.revision, '2');
  assert.equal(parsed.previous.revision, '1');

  const tampers = [
    { ...record, extra: 1 },
    { ...record, schemaVersion: 2 },
    { ...record, phase: 'bogus' },
    { ...record, createdAtMs: -1 },
    { ...record, removeRuleIds: [0] },
    { ...record, removeRuleIds: [100000, 100000] },
    { ...record, addRuleIds: [1.5] },
    { ...record, changedGroups: ['nope'] },
    { ...record, acknowledgement: { state: 'acknowledged', requestId: null, bodyDigestHex: null } },
    { ...record, acknowledgement: { state: 'pending', requestId: 'req-1', bodyDigestHex: null } },
    { ...record, acknowledgement: { state: 'pending', requestId: null, bodyDigestHex: 'a'.repeat(64) } },
    { ...record, target: { ...record.target, digestHex: 'f'.repeat(64) } },
    { ...record, target: { ...record.target, ruleCount: 9 } },
  ];
  for (const tamper of tampers) {
    assert.throws(() => parseActivationJournalRecord(tamper), Error);
  }
});

test('parseActiveRuleState accepts live state and rejects garbage', async () => {
  const db = await freshDb();
  const dnr = fakeDnr();
  const report = await makeReport();
  await managerFor(db, dnr).activate(requestFor(report));
  const state = parseActiveRuleState(await readMeta(db, META_KEYS.activeRuleState));
  assert.ok(state !== null);
  assert.equal(state.revision, '1');
  assert.equal(parseActiveRuleState(null), null);
  assert.equal(parseActiveRuleState({ junk: true }), null);
  assert.equal(parseActiveRuleState({ ...state, digestHex: 'xyz' }), null);
  assert.equal(parseActiveRuleState({ ...state, family: 'safari' }), null);
  assert.equal(parseActiveRuleState({ ...state, extra: 1 }), null);
  assert.equal(parseActiveRuleState({ ...state, compilerVersion: 0 }), null);
});
