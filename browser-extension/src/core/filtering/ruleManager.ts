// Single-flight DNR rule manager (plan §4.4–§4.6): journaled activation, readback and crash
// recovery. This is the ONLY module allowed to call declarativeNetRequest.updateDynamicRules.
import type { BrowserFamily } from '../config.ts';
import { getBrowserApi, type BrowserApiLike } from '../browser.ts';
import { SHA256_HEX_RE, UUID_RE } from '../crypto/schema.ts';
import { V1_STORES } from '../persistence/migrations.ts';
import {
  META_KEYS,
  readMeta,
  readStoredStatus,
  requestToPromise,
  transactionDone,
  writeStoredStatus,
} from '../persistence/repositories.ts';
import { sanitizeStoredStatus, type StoredStatus } from '../status/snapshot.ts';
import {
  ACTIVATION_JOURNAL_ID,
  ACTIVATION_JOURNAL_SCHEMA_VERSION,
  clearActivationJournal,
  deleteSnapshotInTransaction,
  parseActiveRuleState,
  putJournalInTransaction,
  putSnapshotInTransaction,
  readActivationJournal,
  readRuleSnapshot,
  writeActivationJournal,
  writeRuleSnapshot,
  type ActiveRuleState,
  type ActivationAcknowledgementState,
  type ActivationJournalRecord,
  type JournalPolicySide,
  type JournalReadResult,
  type RuleSnapshotReadResult,
} from './activationJournal.ts';
import {
  canonicalRuleDigestHex,
  canonicalRulesText,
  canonicalizeDnrRule,
  computeSnapshotDelta,
  normalizeReturnedDnrRule,
  ruleSnapshotDigestHex,
  snapshotFromCompile,
  snapshotFromObserved,
  snapshotRuleIds,
  snapshotRulesSorted,
  type DnrRule,
  type RuleSnapshot,
} from './ruleModel.ts';
import { DNR_COMPILER_VERSION, RULE_GROUP_IDS, isOwnedRuleId, type RuleGroupId } from './ruleIds.ts';
import { DnrCompileError } from './ruleErrors.ts';
import type { CompileDnrReport } from './ruleCompiler.ts';

export interface DnrUpdateOptions {
  removeRuleIds?: number[];
  addRules?: DnrRule[];
}

export interface DnrApi {
  updateDynamicRules(options: DnrUpdateOptions): Promise<void>;
  getDynamicRules(): Promise<unknown[]>;
  maxDynamicRules: number | null;
  maxUnsafeDynamicRules: number | null;
}

interface BrowserDnrNamespace {
  updateDynamicRules?: (options: DnrUpdateOptions) => Promise<void>;
  getDynamicRules?: () => Promise<unknown[]>;
  MAX_NUMBER_OF_DYNAMIC_RULES?: number;
  MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES?: number;
}

function quotaValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function browserDnrApi(api: BrowserApiLike = getBrowserApi()): DnrApi {
  const dnr = (api as unknown as { declarativeNetRequest?: BrowserDnrNamespace }).declarativeNetRequest;
  if (dnr === undefined || dnr === null) throw new Error('declarativeNetRequest API unavailable');
  if (typeof dnr.updateDynamicRules !== 'function' || typeof dnr.getDynamicRules !== 'function') {
    throw new Error('declarativeNetRequest API unavailable');
  }
  const update = dnr.updateDynamicRules;
  const read = dnr.getDynamicRules;
  return {
    updateDynamicRules: (options) => update.call(dnr, options),
    getDynamicRules: () => read.call(dnr),
    maxDynamicRules: quotaValue(dnr.MAX_NUMBER_OF_DYNAMIC_RULES),
    maxUnsafeDynamicRules: quotaValue(dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES),
  };
}

export interface ActivationAcknowledgementDescriptor {
  requestId: string;
  bodyDigestHex: string;
}

export interface ActivationRequest {
  report: CompileDnrReport;
  datasetVersion: string;
  activationId?: string;
  acknowledgement?: ActivationAcknowledgementDescriptor | null;
  statusUpdate?: Partial<StoredStatus> | null;
  commitExtra?: ((tx: IDBTransaction) => void) | null;
}

export interface ActivateOptions {
  resolveLatest?: () => Promise<ActivationRequest | null>;
  // Drift repair (Step 11): compute the delta against the observed DNR rules instead of the
  // stored snapshot, so a readback mismatch is rewritten by a normal journaled activation.
  forceReinstall?: boolean;
}

export type ActivationAckOutcome = 'acknowledged' | 'pending' | 'not_required';
export type BlockedReason = 'journal_corrupt' | 'ack_pending' | 'rollback_required' | 'unverifiable';
export type CompensationReason = 'readback_failed' | 'readback_mismatch' | 'persist_failed';

export type ActivationResult =
  | {
      status: 'activated';
      activationId: string;
      digestHex: string;
      revision: string;
      changedGroups: RuleGroupId[];
      ruleCount: number;
      dnrMutations: 0 | 1;
      acknowledgement: ActivationAckOutcome;
    }
  | { status: 'no_change'; digestHex: string; revision: string }
  | { status: 'blocked'; reason: BlockedReason }
  | { status: 'rejected'; code: 'dnr_capacity_exceeded' | 'target_mismatch' }
  | { status: 'apply_failed'; code: 'dnr_capacity_exceeded' | 'dnr_apply_failed' }
  | { status: 'compensated'; reason: CompensationReason; restoredPrevious: boolean }
  | { status: 'rollback_failed'; reason: CompensationReason }
  | { status: 'storage_failed'; stage: 'journal_prepare' | 'metadata_commit' };

export type FullReadbackResult =
  | { status: 'verified'; digestHex: string; ruleCount: number }
  | {
      status: 'mismatch';
      reason: 'digest_mismatch' | 'count_mismatch' | 'unexpected_rule' | 'snapshot_corrupt';
      expectedRuleCount: number;
      observedRuleCount: number;
    }
  | { status: 'no_active_snapshot'; ownedRuleCount: number; orphaned: boolean }
  | { status: 'read_failed' };

export type CheapCheckResult =
  | { status: 'ok'; ruleCount: number }
  | { status: 'mismatch'; expectedRuleCount: number; observedRuleCount: number }
  | { status: 'no_active_snapshot'; ownedRuleCount: number; orphaned: boolean }
  | { status: 'read_failed' };

export type RecoveryJournalOutcome =
  | 'none'
  | 'corrupt'
  | 'forward_committed'
  | 'ack_pending'
  | 'acknowledged'
  | 'cleared'
  | 'previous_preserved'
  | 'rolled_back'
  | 'rollback_required'
  | 'unverifiable';

export interface RecoveryOutcome {
  journal: RecoveryJournalOutcome;
  acknowledgement: 'none' | ActivationAckOutcome;
  verification: FullReadbackResult;
}

export type AcknowledgePendingResult =
  | { status: 'none' }
  | { status: 'corrupt' }
  | { status: 'not_in_ack_phase' }
  | { status: 'acknowledged' }
  | { status: 'pending' };

// Revocation cleanup result (plan §4.14, §8.10): owned rules removed and readback shows
// none remain, or the failure that kept them from being fully removed.
export type RemoveOwnedRulesResult =
  | { status: 'removed'; removedRuleCount: number; remainingOwnedRuleCount: 0 }
  | {
      status: 'failed';
      code: 'read_failed' | 'apply_failed' | 'readback_failed' | 'rules_remaining';
      remainingOwnedRuleCount: number | null;
    };

export interface RuleManagerDeps {
  openDb: () => Promise<IDBDatabase>;
  dnr: DnrApi;
  family: BrowserFamily;
  acknowledge?: (record: ActivationJournalRecord) => Promise<boolean>;
}

export interface RuleManager {
  activate(request: ActivationRequest, options?: ActivateOptions): Promise<ActivationResult>;
  recoverOnStartup(): Promise<RecoveryOutcome>;
  fullReadback(): Promise<FullReadbackResult>;
  cheapRuleCheck(): Promise<CheapCheckResult>;
  acknowledgePending(): Promise<AcknowledgePendingResult>;
  removeAllOwnedRules(): Promise<RemoveOwnedRulesResult>;
}

interface SideMeta {
  policyEpoch: string | null;
  revision: string | null;
  datasetVersion: string | null;
  categoryToggles: JournalPolicySide['categoryToggles'];
}

interface RecoveryStep {
  journal: RecoveryJournalOutcome;
  acknowledgement: 'none' | ActivationAckOutcome;
}

type RemainingJournal = { status: 'none' } | { status: 'blocked'; reason: BlockedReason };

type PreviousState =
  | { status: 'ok'; snapshot: RuleSnapshot | null; side: JournalPolicySide | null }
  | { status: 'unverifiable' };

export function createRuleManager(deps: RuleManagerDeps): RuleManager {
  let tail: Promise<void> = Promise.resolve();

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(() => task());
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function sideFromSnapshot(snapshot: RuleSnapshot, meta: SideMeta): JournalPolicySide {
    return {
      policyEpoch: meta.policyEpoch,
      revision: meta.revision,
      datasetVersion: meta.datasetVersion,
      categoryToggles: meta.categoryToggles ? { ...meta.categoryToggles } : null,
      digestHex: snapshot.digestHex,
      ruleCount: snapshot.ruleCount,
      groupCounts: { ...snapshot.groupCounts },
      snapshot,
    };
  }

  function previousSideFromActive(snapshot: RuleSnapshot, activeState: ActiveRuleState | null): JournalPolicySide {
    if (
      activeState !== null &&
      activeState.digestHex === snapshot.digestHex &&
      activeState.ruleCount === snapshot.ruleCount
    ) {
      return sideFromSnapshot(snapshot, {
        policyEpoch: activeState.policyEpoch,
        revision: activeState.revision,
        datasetVersion: activeState.datasetVersion,
        categoryToggles: activeState.categoryToggles,
      });
    }
    return sideFromSnapshot(snapshot, {
      policyEpoch: null,
      revision: null,
      datasetVersion: null,
      categoryToggles: null,
    });
  }

  function targetSide(report: CompileDnrReport, datasetVersion: string, snapshot: RuleSnapshot): JournalPolicySide {
    return sideFromSnapshot(snapshot, {
      policyEpoch: report.policyEpoch,
      revision: report.revision,
      datasetVersion,
      categoryToggles: { ...report.categoryToggles },
    });
  }

  function normalizeOwnedRules(returned: unknown): DnrRule[] {
    if (!Array.isArray(returned)) throw new DnrCompileError('rule_invalid');
    const owned: DnrRule[] = [];
    const seen = new Set<number>();
    for (const raw of returned) {
      const rawId =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>).id
          : undefined;
      if (typeof rawId !== 'number' || !isOwnedRuleId(rawId)) continue;
      const rule = normalizeReturnedDnrRule(raw);
      if (seen.has(rule.id)) throw new DnrCompileError('rule_invalid');
      seen.add(rule.id);
      owned.push(rule);
    }
    return owned.sort((a, b) => a.id - b.id);
  }

  function rulesMatchSnapshot(rules: DnrRule[], snapshot: RuleSnapshot | null): boolean {
    try {
      const expected = snapshot ? canonicalRulesText(snapshotRulesSorted(snapshot)) : canonicalRulesText([]);
      return expected === canonicalRulesText(rules);
    } catch {
      return false;
    }
  }

  function enforcementForPrevious(previous: JournalPolicySide | null): StoredStatus['enforcement'] {
    if (previous === null) return 'unavailable';
    return previous.policyEpoch !== null ? 'active' : 'unknown';
  }

  function classifyApplyError(error: unknown): 'dnr_capacity_exceeded' | 'dnr_apply_failed' {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (/MAX_NUMBER_OF_(UNSAFE_)?DYNAMIC_RULES/i.test(message)) return 'dnr_capacity_exceeded';
    if (/exceed/i.test(message) && /rule/i.test(message)) return 'dnr_capacity_exceeded';
    return 'dnr_apply_failed';
  }

  function runtimeQuotaRejection(report: CompileDnrReport): 'dnr_capacity_exceeded' | null {
    const maxDynamic = deps.dnr.maxDynamicRules;
    const maxUnsafe = deps.dnr.maxUnsafeDynamicRules;
    if (maxDynamic !== null && report.ruleCount > maxDynamic) return 'dnr_capacity_exceeded';
    if (maxUnsafe !== null && report.budget.unsafeDynamicRules > maxUnsafe) return 'dnr_capacity_exceeded';
    return null;
  }

  function validateAckDescriptor(
    value: ActivationAcknowledgementDescriptor | null | undefined,
  ): ActivationAcknowledgementState | 'invalid' | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object') return 'invalid';
    const requestId = value.requestId;
    const bodyDigestHex = value.bodyDigestHex;
    if (typeof requestId !== 'string' || requestId.length === 0) return 'invalid';
    if (typeof bodyDigestHex !== 'string' || !SHA256_HEX_RE.test(bodyDigestHex)) return 'invalid';
    return { state: 'pending', requestId, bodyDigestHex };
  }

  function isActivatableRequest(request: ActivationRequest): boolean {
    if (request === null || typeof request !== 'object') return false;
    if (typeof request.datasetVersion !== 'string' || request.datasetVersion.length === 0) return false;
    const report = request.report;
    if (report === null || typeof report !== 'object') return false;
    if (report.family !== deps.family) return false;
    if (report.compilerVersion !== DNR_COMPILER_VERSION) return false;
    if (typeof report.policyEpoch !== 'string' || report.policyEpoch.length === 0) return false;
    if (typeof report.revision !== 'string' || report.revision.length === 0) return false;
    if (typeof report.digestHex !== 'string' || !SHA256_HEX_RE.test(report.digestHex)) return false;
    if (typeof report.ruleCount !== 'number' || !Number.isSafeInteger(report.ruleCount) || report.ruleCount < 0) {
      return false;
    }
    if (!Array.isArray(report.rules)) return false;
    if (report.groupCounts === null || typeof report.groupCounts !== 'object') return false;
    if (report.budget === null || typeof report.budget !== 'object') return false;
    if (
      typeof report.budget.unsafeDynamicRules !== 'number' ||
      !Number.isSafeInteger(report.budget.unsafeDynamicRules) ||
      report.budget.unsafeDynamicRules < 0
    ) {
      return false;
    }
    if (report.categoryToggles === null || typeof report.categoryToggles !== 'object') return false;
    return true;
  }

  function requestsDiffer(a: ActivationRequest, b: ActivationRequest): boolean {
    if (a === b) return false;
    if (a.datasetVersion !== b.datasetVersion || a.activationId !== b.activationId) return true;
    const left = a.report;
    const right = b.report;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return true;
    return (
      left.policyEpoch !== right.policyEpoch ||
      left.revision !== right.revision ||
      left.digestHex !== right.digestHex
    );
  }

  function targetChangedRules(target: RuleSnapshot, changedGroups: RuleGroupId[]): DnrRule[] {
    const changed = new Set<RuleGroupId>(changedGroups);
    const rules: DnrRule[] = [];
    for (const groupId of RULE_GROUP_IDS) {
      if (!changed.has(groupId)) continue;
      for (const rule of target.groups[groupId]) rules.push(rule);
    }
    return rules;
  }

  async function prospectiveDigestHex(
    previous: RuleSnapshot | null,
    target: RuleSnapshot,
    changedGroups: RuleGroupId[],
  ): Promise<string> {
    const changed = new Set<RuleGroupId>(changedGroups);
    const rules: DnrRule[] = [];
    for (const groupId of RULE_GROUP_IDS) {
      const source = changed.has(groupId) ? target.groups[groupId] : previous ? previous.groups[groupId] : [];
      for (const rule of source) rules.push(rule);
    }
    return canonicalRuleDigestHex(rules);
  }

  async function readActiveState(db: IDBDatabase): Promise<ActiveRuleState | null> {
    try {
      return parseActiveRuleState(await readMeta<unknown>(db, META_KEYS.activeRuleState));
    } catch {
      return null;
    }
  }

  async function readActiveSnapshotSafe(db: IDBDatabase): Promise<RuleSnapshotReadResult> {
    try {
      return await readRuleSnapshot(db, 'active');
    } catch {
      return { status: 'none' };
    }
  }

  async function patchStatus(db: IDBDatabase, patch: Partial<StoredStatus>): Promise<void> {
    const current = await readStoredStatus(db);
    await writeStoredStatus(db, sanitizeStoredStatus({ ...current, ...patch }));
  }

  async function patchStatusSafe(db: IDBDatabase, patch: Partial<StoredStatus>): Promise<void> {
    try {
      await patchStatus(db, patch);
    } catch {
      // Status is advisory on failure paths; journal and snapshots stay authoritative.
    }
  }

  async function loadPreviousState(db: IDBDatabase): Promise<PreviousState> {
    const activeState = await readActiveState(db);
    const activeSnapshot = await readActiveSnapshotSafe(db);
    if (activeSnapshot.status === 'ok') {
      return {
        status: 'ok',
        snapshot: activeSnapshot.snapshot,
        side: previousSideFromActive(activeSnapshot.snapshot, activeState),
      };
    }
    let orphanedSnapshot: RuleSnapshotReadResult;
    try {
      orphanedSnapshot = await readRuleSnapshot(db, 'orphaned');
    } catch {
      return { status: 'unverifiable' };
    }
    if (orphanedSnapshot.status === 'ok') {
      return {
        status: 'ok',
        snapshot: orphanedSnapshot.snapshot,
        side: sideFromSnapshot(orphanedSnapshot.snapshot, {
          policyEpoch: null,
          revision: null,
          datasetVersion: null,
          categoryToggles: null,
        }),
      };
    }
    let observed: DnrRule[];
    try {
      observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return { status: 'unverifiable' };
    }
    if (observed.length === 0) return { status: 'ok', snapshot: null, side: null };
    let snapshot: RuleSnapshot;
    try {
      snapshot = await snapshotFromObserved(deps.family, observed);
    } catch {
      return { status: 'unverifiable' };
    }
    return {
      status: 'ok',
      snapshot,
      side: sideFromSnapshot(snapshot, {
        policyEpoch: null,
        revision: null,
        datasetVersion: null,
        categoryToggles: null,
      }),
    };
  }

  async function loadObservedPreviousState(db: IDBDatabase): Promise<PreviousState> {
    let observed: DnrRule[];
    try {
      observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return { status: 'unverifiable' };
    }
    if (observed.length === 0) return { status: 'ok', snapshot: null, side: null };
    let snapshot: RuleSnapshot;
    try {
      snapshot = await snapshotFromObserved(deps.family, observed);
    } catch {
      return { status: 'unverifiable' };
    }
    const activeState = await readActiveState(db);
    return { status: 'ok', snapshot, side: previousSideFromActive(snapshot, activeState) };
  }

  async function restoreSnapshot(previous: RuleSnapshot | null): Promise<boolean> {
    let installed: DnrRule[];
    try {
      installed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return false;
    }
    if (!rulesMatchSnapshot(installed, previous)) {
      try {
        await deps.dnr.updateDynamicRules({
          removeRuleIds: installed.map((rule) => rule.id),
          addRules: previous ? snapshotRulesSorted(previous).map((rule) => canonicalizeDnrRule(rule)) : [],
        });
      } catch {
        return false;
      }
    }
    let readback: DnrRule[];
    try {
      readback = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return false;
    }
    return rulesMatchSnapshot(readback, previous);
  }

  async function rollbackToPrevious(
    db: IDBDatabase,
    record: ActivationJournalRecord,
    failureCode?: string,
  ): Promise<'rolled_back' | 'rollback_required'> {
    const restored = await restoreSnapshot(record.previous ? record.previous.snapshot : null);
    if (!restored) {
      const failedRecord: ActivationJournalRecord = {
        ...record,
        phase: 'rollback_required',
        failureCode: record.failureCode ?? failureCode ?? 'rollback_unverified',
      };
      try {
        await writeActivationJournal(db, failedRecord);
      } catch {
        // Journal keeps its last durable phase; startup recovery repeats the same decision.
      }
      await patchStatusSafe(db, { enforcement: 'unknown' });
      return 'rollback_required';
    }
    try {
      await clearActivationJournal(db);
    } catch {
      // Restored rules match previous; recovery recognizes previous on the next pass.
    }
    await patchStatusSafe(db, { enforcement: enforcementForPrevious(record.previous) });
    return 'rolled_back';
  }

  async function compensate(
    db: IDBDatabase,
    record: ActivationJournalRecord,
    reason: CompensationReason,
  ): Promise<ActivationResult> {
    const outcome = await rollbackToPrevious(db, record, reason);
    if (outcome === 'rolled_back') {
      return { status: 'compensated', reason, restoredPrevious: record.previous !== null };
    }
    return { status: 'rollback_failed', reason };
  }

  async function commitTarget(
    db: IDBDatabase,
    record: ActivationJournalRecord,
    extras: { statusUpdate: Partial<StoredStatus> | null; commitExtra: ((tx: IDBTransaction) => void) | null; activatedAtMs: number },
  ): Promise<ActivationJournalRecord> {
    const currentStatus = await readStoredStatus(db);
    const target = record.target;
    const mergedStatus = sanitizeStoredStatus({
      ...currentStatus,
      ...(extras.statusUpdate ?? {}),
      enforcement: 'active',
      policyRevision: target.revision,
      datasetVersion: target.datasetVersion,
      categoryToggles: target.categoryToggles,
    });
    const activeState: ActiveRuleState = {
      activationId: record.activationId,
      compilerVersion: DNR_COMPILER_VERSION,
      family: target.snapshot.family,
      policyEpoch: target.policyEpoch,
      revision: target.revision,
      datasetVersion: target.datasetVersion,
      categoryToggles: target.categoryToggles,
      digestHex: target.digestHex,
      ruleCount: target.ruleCount,
      groupCounts: { ...target.groupCounts },
      activatedAtMs: extras.activatedAtMs,
    };
    const committedRecord: ActivationJournalRecord = { ...record, phase: 'committed', failureCode: null };
    const tx = db.transaction(
      V1_STORES.map((store) => store.name),
      'readwrite',
    );
    const done = transactionDone(tx);
    const pending: Promise<unknown>[] = [];
    const metaStore = tx.objectStore('meta');
    try {
      pending.push(putJournalInTransaction(tx, committedRecord));
      pending.push(putSnapshotInTransaction(tx, 'active', target.snapshot));
      pending.push(deleteSnapshotInTransaction(tx, 'orphaned'));
      if (record.previous !== null) {
        pending.push(putSnapshotInTransaction(tx, 'previous', record.previous.snapshot));
      } else {
        pending.push(deleteSnapshotInTransaction(tx, 'previous'));
      }
      pending.push(requestToPromise(metaStore.put({ key: META_KEYS.activeRuleState, value: activeState })));
      pending.push(requestToPromise(metaStore.put({ key: META_KEYS.status, value: mergedStatus })));
      if (extras.commitExtra) extras.commitExtra(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Transaction already aborting.
      }
      await Promise.allSettled([...pending, done]);
      throw error;
    }
    try {
      await Promise.all([...pending, done]);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Transaction already failed.
      }
      throw error;
    }
    return committedRecord;
  }

  async function settleAcknowledgement(db: IDBDatabase, record: ActivationJournalRecord): Promise<ActivationAckOutcome> {
    const ack = record.acknowledgement;
    if (ack.requestId === null || ack.bodyDigestHex === null) {
      try {
        await clearActivationJournal(db);
      } catch {
        // Journal remains past commit with no ack required; recovery clears it later.
      }
      return 'not_required';
    }
    const requestId = ack.requestId;
    const bodyDigestHex = ack.bodyDigestHex;
    if (record.phase === 'acknowledged' && ack.state === 'acknowledged') {
      try {
        await clearActivationJournal(db);
      } catch {
        // Ack already recorded; recovery clears the journal later.
      }
      return 'acknowledged';
    }
    let pendingRecord: ActivationJournalRecord = record;
    if (record.phase !== 'committed_ack_pending' || ack.state !== 'pending') {
      pendingRecord = {
        ...record,
        phase: 'committed_ack_pending',
        acknowledgement: { state: 'pending', requestId, bodyDigestHex },
      };
      try {
        await writeActivationJournal(db, pendingRecord);
      } catch {
        return 'pending';
      }
    }
    let confirmed = false;
    if (deps.acknowledge) {
      try {
        confirmed = await deps.acknowledge(pendingRecord);
      } catch {
        confirmed = false;
      }
    }
    if (!confirmed) return 'pending';
    const acknowledgedRecord: ActivationJournalRecord = {
      ...pendingRecord,
      phase: 'acknowledged',
      acknowledgement: { state: 'acknowledged', requestId, bodyDigestHex },
    };
    try {
      await writeActivationJournal(db, acknowledgedRecord);
    } catch {
      return 'pending';
    }
    try {
      await clearActivationJournal(db);
    } catch {
      // Journal stays in acknowledged phase; recovery clears it later.
    }
    return 'acknowledged';
  }

  async function inspectRemainingJournal(db: IDBDatabase): Promise<RemainingJournal> {
    let result: JournalReadResult;
    try {
      result = await readActivationJournal(db);
    } catch {
      return { status: 'blocked', reason: 'unverifiable' };
    }
    if (result.status === 'none') return { status: 'none' };
    if (result.status === 'corrupt') return { status: 'blocked', reason: 'journal_corrupt' };
    const phase = result.record.phase;
    if (phase === 'committed' || phase === 'committed_ack_pending' || phase === 'acknowledged') {
      return { status: 'blocked', reason: 'ack_pending' };
    }
    if (phase === 'rollback_required') return { status: 'blocked', reason: 'rollback_required' };
    return { status: 'blocked', reason: 'unverifiable' };
  }

  async function recoverRecord(db: IDBDatabase, record: ActivationJournalRecord): Promise<RecoveryStep> {
    if (record.phase === 'acknowledged') {
      try {
        await clearActivationJournal(db);
      } catch {
        return { journal: 'ack_pending', acknowledgement: 'acknowledged' };
      }
      return { journal: 'acknowledged', acknowledgement: 'acknowledged' };
    }
    if (record.phase === 'committed' || record.phase === 'committed_ack_pending') {
      const settlement = await settleAcknowledgement(db, record);
      if (settlement === 'pending') return { journal: 'ack_pending', acknowledgement: 'pending' };
      if (settlement === 'acknowledged') return { journal: 'acknowledged', acknowledgement: 'acknowledged' };
      return { journal: 'cleared', acknowledgement: 'not_required' };
    }
    if (record.phase === 'rollback_required') {
      const outcome = await rollbackToPrevious(db, record);
      return outcome === 'rolled_back'
        ? { journal: 'rolled_back', acknowledgement: 'none' }
        : { journal: 'rollback_required', acknowledgement: 'none' };
    }
    // prepared | dnr_applied | readback_verified: compare observed rules with target, then previous.
    let observed: DnrRule[] | null = null;
    try {
      observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      observed = null;
    }
    if (observed === null) {
      await patchStatusSafe(db, { enforcement: 'unknown' });
      return { journal: 'unverifiable', acknowledgement: 'none' };
    }
    const observedDigest = await canonicalRuleDigestHex(observed);
    const target = record.target;
    if (observed.length === target.ruleCount && observedDigest === target.digestHex) {
      let committedRecord: ActivationJournalRecord;
      try {
        committedRecord = await commitTarget(db, record, {
          statusUpdate: null,
          commitExtra: null,
          activatedAtMs: Date.now(),
        });
      } catch {
        await patchStatusSafe(db, { enforcement: 'unknown' });
        return { journal: 'unverifiable', acknowledgement: 'none' };
      }
      const settlement = await settleAcknowledgement(db, committedRecord);
      return { journal: 'forward_committed', acknowledgement: settlement };
    }
    const previous = record.previous;
    if (
      previous !== null &&
      observed.length === previous.ruleCount &&
      observedDigest === previous.digestHex
    ) {
      try {
        await clearActivationJournal(db);
      } catch {
        // Retry clearing on the next pass; current rules already match previous.
      }
      await patchStatusSafe(db, { enforcement: enforcementForPrevious(previous) });
      return { journal: 'previous_preserved', acknowledgement: 'none' };
    }
    const outcome = await rollbackToPrevious(db, record);
    return outcome === 'rolled_back'
      ? { journal: 'rolled_back', acknowledgement: 'none' }
      : { journal: 'rollback_required', acknowledgement: 'none' };
  }

  async function runActivation(
    db: IDBDatabase,
    request: ActivationRequest,
    forceReinstall = false,
  ): Promise<ActivationResult> {
    if (!isActivatableRequest(request)) return { status: 'rejected', code: 'target_mismatch' };
    const activationId = request.activationId ?? crypto.randomUUID();
    if (!UUID_RE.test(activationId)) return { status: 'rejected', code: 'target_mismatch' };
    const report = request.report;
    const capacity = runtimeQuotaRejection(report);
    if (capacity !== null) return { status: 'rejected', code: capacity };

    const activeState = await readActiveState(db);
    const activeSnapshot = await readActiveSnapshotSafe(db);
    if (
      !forceReinstall &&
      activeState !== null &&
      activeSnapshot.status === 'ok' &&
      activeState.family === deps.family &&
      activeSnapshot.snapshot.family === deps.family &&
      activeState.digestHex === report.digestHex &&
      activeState.revision === report.revision &&
      activeState.policyEpoch === report.policyEpoch &&
      activeState.datasetVersion === request.datasetVersion &&
      activeSnapshot.snapshot.digestHex === report.digestHex &&
      activeState.categoryToggles !== null &&
      activeState.categoryToggles.adult === report.categoryToggles.adult &&
      activeState.categoryToggles.gambling === report.categoryToggles.gambling &&
      activeState.categoryToggles.social === report.categoryToggles.social
    ) {
      return { status: 'no_change', digestHex: report.digestHex, revision: report.revision };
    }

    let targetSnapshot: RuleSnapshot;
    try {
      targetSnapshot = await snapshotFromCompile({
        family: report.family,
        digestHex: report.digestHex,
        rules: report.rules,
        groupCounts: report.groupCounts,
      });
    } catch {
      return { status: 'rejected', code: 'target_mismatch' };
    }
    if (targetSnapshot.ruleCount !== report.ruleCount) return { status: 'rejected', code: 'target_mismatch' };

    const ackState = validateAckDescriptor(request.acknowledgement);
    if (ackState === 'invalid') return { status: 'rejected', code: 'target_mismatch' };

    const previousState = forceReinstall ? await loadObservedPreviousState(db) : await loadPreviousState(db);
    if (previousState.status === 'unverifiable') return { status: 'blocked', reason: 'unverifiable' };
    const previousSnapshot = previousState.snapshot;
    const delta = computeSnapshotDelta(previousSnapshot, targetSnapshot);
    const targetRulesById = new Map<number, DnrRule>();
    for (const rule of snapshotRulesSorted(targetSnapshot)) targetRulesById.set(rule.id, rule);
    const addRules: DnrRule[] = [];
    for (const id of delta.addRuleIds) {
      const rule = targetRulesById.get(id);
      if (rule === undefined) return { status: 'rejected', code: 'target_mismatch' };
      addRules.push(canonicalizeDnrRule(rule));
    }

    let record: ActivationJournalRecord = {
      id: ACTIVATION_JOURNAL_ID,
      schemaVersion: ACTIVATION_JOURNAL_SCHEMA_VERSION,
      activationId,
      phase: 'prepared',
      createdAtMs: Date.now(),
      previous: previousState.side,
      target: targetSide(report, request.datasetVersion, targetSnapshot),
      removeRuleIds: [...delta.removeRuleIds],
      addRuleIds: [...delta.addRuleIds],
      changedGroups: [...delta.changedGroups],
      acknowledgement: ackState ?? { state: 'pending', requestId: null, bodyDigestHex: null },
      failureCode: null,
    };

    try {
      await writeActivationJournal(db, record);
    } catch {
      return { status: 'storage_failed', stage: 'journal_prepare' };
    }

    if (delta.changedGroups.length > 0) {
      try {
        await deps.dnr.updateDynamicRules({ removeRuleIds: [...delta.removeRuleIds], addRules });
      } catch (error) {
        return { status: 'apply_failed', code: classifyApplyError(error) };
      }
      record = { ...record, phase: 'dnr_applied' };
      try {
        await writeActivationJournal(db, record);
      } catch {
        return compensate(db, record, 'persist_failed');
      }
      let observed: DnrRule[];
      try {
        observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
      } catch {
        return compensate(db, record, 'readback_failed');
      }
      const changedIds = new Set<number>([...delta.removeRuleIds, ...delta.addRuleIds]);
      const observedChanged = observed.filter((rule) => changedIds.has(rule.id));
      let readbackOk = false;
      try {
        readbackOk =
          canonicalRulesText(observedChanged) === canonicalRulesText(targetChangedRules(targetSnapshot, delta.changedGroups));
      } catch {
        readbackOk = false;
      }
      if (!readbackOk) return compensate(db, record, 'readback_mismatch');
      let prospective: string | null = null;
      try {
        prospective = await prospectiveDigestHex(previousSnapshot, targetSnapshot, delta.changedGroups);
      } catch {
        prospective = null;
      }
      if (prospective !== report.digestHex) return compensate(db, record, 'readback_mismatch');
      record = { ...record, phase: 'readback_verified' };
      try {
        await writeActivationJournal(db, record);
      } catch {
        return compensate(db, record, 'persist_failed');
      }
      let committedRecord: ActivationJournalRecord;
      try {
        committedRecord = await commitTarget(db, record, {
          statusUpdate: request.statusUpdate ?? null,
          commitExtra: request.commitExtra ?? null,
          activatedAtMs: Date.now(),
        });
      } catch {
        return compensate(db, record, 'persist_failed');
      }
      const acknowledgement = await settleAcknowledgement(db, committedRecord);
      return {
        status: 'activated',
        activationId: committedRecord.activationId,
        digestHex: report.digestHex,
        revision: report.revision,
        changedGroups: [...delta.changedGroups],
        ruleCount: targetSnapshot.ruleCount,
        dnrMutations: 1,
        acknowledgement,
      };
    }

    // Zero-delta activation: metadata only, no DNR call (plan §4.4).
    let committedRecord: ActivationJournalRecord;
    try {
      committedRecord = await commitTarget(db, record, {
        statusUpdate: request.statusUpdate ?? null,
        commitExtra: request.commitExtra ?? null,
        activatedAtMs: Date.now(),
      });
    } catch {
      return { status: 'storage_failed', stage: 'metadata_commit' };
    }
    const acknowledgement = await settleAcknowledgement(db, committedRecord);
    return {
      status: 'activated',
      activationId: committedRecord.activationId,
      digestHex: report.digestHex,
      revision: report.revision,
      changedGroups: [],
      ruleCount: targetSnapshot.ruleCount,
      dnrMutations: 0,
      acknowledgement,
    };
  }

  async function fullReadbackInternal(db: IDBDatabase): Promise<FullReadbackResult> {
    let snapshotResult: RuleSnapshotReadResult;
    try {
      snapshotResult = await readRuleSnapshot(db, 'active');
    } catch {
      return { status: 'read_failed' };
    }
    let observed: DnrRule[];
    try {
      observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      await patchStatusSafe(db, { enforcement: 'unknown' });
      return { status: 'read_failed' };
    }
    if (snapshotResult.status !== 'ok') {
      let orphaned = false;
      if (observed.length > 0) {
        try {
          const snapshot = await snapshotFromObserved(deps.family, observed);
          await writeRuleSnapshot(db, 'orphaned', snapshot);
          orphaned = true;
        } catch {
          orphaned = false;
        }
      }
      await patchStatusSafe(db, { enforcement: 'unknown' });
      return { status: 'no_active_snapshot', ownedRuleCount: observed.length, orphaned };
    }
    const snapshot = snapshotResult.snapshot;
    const expectedCount = snapshot.ruleCount;
    const observedCount = observed.length;
    let snapshotDigestOk = false;
    try {
      snapshotDigestOk = (await ruleSnapshotDigestHex(snapshot)) === snapshot.digestHex;
    } catch {
      snapshotDigestOk = false;
    }
    if (!snapshotDigestOk) {
      await patchStatusSafe(db, { enforcement: 'unavailable' });
      return {
        status: 'mismatch',
        reason: 'snapshot_corrupt',
        expectedRuleCount: expectedCount,
        observedRuleCount: observedCount,
      };
    }
    if (expectedCount !== observedCount) {
      await patchStatusSafe(db, { enforcement: 'unavailable' });
      return {
        status: 'mismatch',
        reason: 'count_mismatch',
        expectedRuleCount: expectedCount,
        observedRuleCount: observedCount,
      };
    }
    const expectedIds = new Set(snapshotRuleIds(snapshot));
    if (observed.some((rule) => !expectedIds.has(rule.id))) {
      await patchStatusSafe(db, { enforcement: 'unavailable' });
      return {
        status: 'mismatch',
        reason: 'unexpected_rule',
        expectedRuleCount: expectedCount,
        observedRuleCount: observedCount,
      };
    }
    let observedDigest: string | null = null;
    try {
      observedDigest = await canonicalRuleDigestHex(observed);
    } catch {
      observedDigest = null;
    }
    if (observedDigest !== snapshot.digestHex) {
      await patchStatusSafe(db, { enforcement: 'unavailable' });
      return {
        status: 'mismatch',
        reason: 'digest_mismatch',
        expectedRuleCount: expectedCount,
        observedRuleCount: observedCount,
      };
    }
    await patchStatusSafe(db, { enforcement: 'active' });
    return { status: 'verified', digestHex: snapshot.digestHex, ruleCount: observedCount };
  }

  async function cheapRuleCheckInternal(db: IDBDatabase): Promise<CheapCheckResult> {
    let snapshotResult: RuleSnapshotReadResult;
    try {
      snapshotResult = await readRuleSnapshot(db, 'active');
    } catch {
      return { status: 'read_failed' };
    }
    let observed: DnrRule[];
    try {
      observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return { status: 'read_failed' };
    }
    if (snapshotResult.status !== 'ok') {
      return { status: 'no_active_snapshot', ownedRuleCount: observed.length, orphaned: observed.length > 0 };
    }
    const expectedIds = snapshotRuleIds(snapshotResult.snapshot);
    if (expectedIds.length !== observed.length) {
      return { status: 'mismatch', expectedRuleCount: expectedIds.length, observedRuleCount: observed.length };
    }
    for (let index = 0; index < expectedIds.length; index += 1) {
      if (expectedIds[index] !== observed[index].id) {
        return { status: 'mismatch', expectedRuleCount: expectedIds.length, observedRuleCount: observed.length };
      }
    }
    return { status: 'ok', ruleCount: observed.length };
  }

  async function recoverOnStartupInternal(db: IDBDatabase): Promise<RecoveryOutcome> {
    let journal: RecoveryJournalOutcome = 'none';
    let acknowledgement: 'none' | ActivationAckOutcome = 'none';
    let journalRead: JournalReadResult | null = null;
    try {
      journalRead = await readActivationJournal(db);
    } catch {
      journal = 'unverifiable';
    }
    if (journal !== 'unverifiable' && journalRead !== null) {
      if (journalRead.status === 'corrupt') {
        journal = 'corrupt';
      } else if (journalRead.status === 'ok') {
        const step = await recoverRecord(db, journalRead.record);
        journal = step.journal;
        acknowledgement = step.acknowledgement;
      }
    }
    const verification = await fullReadbackInternal(db);
    return { journal, acknowledgement, verification };
  }

  async function acknowledgePendingInternal(db: IDBDatabase): Promise<AcknowledgePendingResult> {
    let journalRead: JournalReadResult;
    try {
      journalRead = await readActivationJournal(db);
    } catch {
      return { status: 'pending' };
    }
    if (journalRead.status === 'none') return { status: 'none' };
    if (journalRead.status === 'corrupt') return { status: 'corrupt' };
    const phase = journalRead.record.phase;
    if (phase !== 'committed' && phase !== 'committed_ack_pending' && phase !== 'acknowledged') {
      return { status: 'not_in_ack_phase' };
    }
    const acknowledgement = await settleAcknowledgement(db, journalRead.record);
    if (acknowledgement === 'pending') return { status: 'pending' };
    if (acknowledgement === 'acknowledged') return { status: 'acknowledged' };
    return { status: 'none' };
  }

  // Removes every MyExodus-owned dynamic rule and reads back to verify none remain. Never
  // adds rules; a failed or incomplete removal reports the failure for retry.
  async function removeAllOwnedRulesInternal(): Promise<RemoveOwnedRulesResult> {
    let observed: DnrRule[];
    try {
      observed = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return { status: 'failed', code: 'read_failed', remainingOwnedRuleCount: null };
    }
    if (observed.length === 0) {
      return { status: 'removed', removedRuleCount: 0, remainingOwnedRuleCount: 0 };
    }
    try {
      await deps.dnr.updateDynamicRules({ removeRuleIds: observed.map((rule) => rule.id) });
    } catch {
      return { status: 'failed', code: 'apply_failed', remainingOwnedRuleCount: null };
    }
    let readback: DnrRule[];
    try {
      readback = normalizeOwnedRules(await deps.dnr.getDynamicRules());
    } catch {
      return { status: 'failed', code: 'readback_failed', remainingOwnedRuleCount: null };
    }
    if (readback.length > 0) {
      return { status: 'failed', code: 'rules_remaining', remainingOwnedRuleCount: readback.length };
    }
    return { status: 'removed', removedRuleCount: observed.length, remainingOwnedRuleCount: 0 };
  }

  return {
    activate: (request, options) =>
      serialize(async () => {
        const db = await deps.openDb();
        let journalRead: JournalReadResult;
        try {
          journalRead = await readActivationJournal(db);
        } catch {
          return { status: 'blocked', reason: 'unverifiable' };
        }
        if (journalRead.status === 'corrupt') return { status: 'blocked', reason: 'journal_corrupt' };
        if (journalRead.status === 'ok') {
          await recoverRecord(db, journalRead.record);
          const remaining = await inspectRemainingJournal(db);
          if (remaining.status === 'blocked') return { status: 'blocked', reason: remaining.reason };
        }
        let effective = request;
        if (options !== undefined && options !== null && typeof options.resolveLatest === 'function') {
          let latest: ActivationRequest | null = null;
          try {
            latest = await options.resolveLatest();
          } catch {
            latest = null;
          }
          if (latest !== null && requestsDiffer(latest, request)) effective = latest;
        }
        const forceReinstall = options !== undefined && options !== null && options.forceReinstall === true;
        return runActivation(db, effective, forceReinstall);
      }),
    recoverOnStartup: () =>
      serialize(async () => {
        const db = await deps.openDb();
        return recoverOnStartupInternal(db);
      }),
    fullReadback: () =>
      serialize(async () => {
        const db = await deps.openDb();
        return fullReadbackInternal(db);
      }),
    cheapRuleCheck: () =>
      serialize(async () => {
        const db = await deps.openDb();
        return cheapRuleCheckInternal(db);
      }),
    acknowledgePending: () =>
      serialize(async () => {
        const db = await deps.openDb();
        return acknowledgePendingInternal(db);
      }),
    removeAllOwnedRules: () =>
      serialize(async () => removeAllOwnedRulesInternal()),
  };
}
