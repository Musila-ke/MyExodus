// Sync coordinator (plan §4.6, §4.7, §8.11, §9): one coalesced /sync check-in per trigger,
// verifies the VPS server-time proof before trusting serverTimeMs, verifies and commits the
// Android policy envelope and publisher dataset manifest, re-evaluates timed-rule expiry only
// against verified server time, repairs DNR drift, and persists server-time anchors, freshness,
// quota downgrades and retry backoff. The local wall clock never upgrades freshness or expiry.
import type { FetchLike, SyncRequestBody } from '../api/client.ts';
import { sendAckRequest, sendSyncRequest, sendUnpairRequest } from '../api/client.ts';
import { BrowserApiError } from '../api/errors.ts';
import type { SyncResponse } from '../api/schemas.ts';
import { verifyServerTimeProof } from '../api/timeProof.ts';
import type { BrowserFamily, PinnedKey } from '../config.ts';
import { loadActiveDeviceKeys, type DeviceKeyLoadResult } from '../crypto/deviceKeys.ts';
import { UUID_RE } from '../crypto/schema.ts';
import type { JsonValue } from '../crypto/json.ts';
import type { PolicySnapshot } from '../crypto/policy.ts';
import { readActiveDatasetRecord, readActiveDatasetSummary } from '../dataset/staging.ts';
import type { DatasetUpdateRejectionCode, DatasetUpdateResult, DatasetUpdater } from '../dataset/updater.ts';
import { parseActiveRuleState, type ActivationJournalRecord, type ActiveRuleState } from '../filtering/activationJournal.ts';
import type { CompileDnrReport } from '../filtering/ruleCompiler.ts';
import type {
  ActivationRequest,
  ActivationResult,
  CheapCheckResult,
  FullReadbackResult,
  RecoveryOutcome,
  RuleManager,
} from '../filtering/ruleManager.ts';
import {
  META_KEYS,
  readMeta,
  readStoredStatus,
  transactionDone,
  writeMeta,
  writeStoredStatus,
} from '../persistence/repositories.ts';
import {
  POLICY_CURRENT_ID,
  POLICY_PREVIOUS_ID,
  POLICY_STORE,
  putVerifiedPolicyInTransaction,
  readPolicyEnrollment,
  readVerifiedPolicyRecord,
  verifiedPolicyRecordToJson,
  type PolicyEnrollmentRecord,
  type VerifiedPolicyRecord,
} from '../policy/store.ts';
import { isRevocationPending } from '../revocation/cleanup.ts';
import { createRevocationCleanup } from '../revocation/flow.ts';
import { HOST_ACCESS_VALUES, PRIVATE_WINDOW_COVERAGE_VALUES, type HostAccess, type PrivateWindowCoverage } from '../status/dimensions.ts';
import { sanitizeStoredStatus, type StoredStatus } from '../status/snapshot.ts';
import { ackBodyFromJournal, prepareAcknowledgement } from './ack.ts';
import { applyPolicyEnvelope } from './policy.ts';
import { recompileActiveDataset } from './recompile.ts';
import { computeRetryDelayMs } from './retry.ts';
import { readSyncState, writeSyncState, type SyncStateRecord } from './state.ts';
import { parseUninstallSignal, validateUninstallSignal } from './uninstall.ts';

const UINT64_DECIMAL_RE = /^[0-9]{1,20}$/;
const TOKEN_CONTROL_RE = /[\u0000-\u001f\u007f]/g;

export type SyncStatus =
  | 'synced'
  | 'not_paired'
  | 'recovery_required'
  | 'revoked'
  | 'time_proof_invalid'
  | 'retryable_failure'
  | 'permanent_failure';

export interface SyncOutcome {
  status: SyncStatus;
  code: string | null;
  policy: 'none' | 'verified' | 'rejected';
  policyCode: string | null;
  dataset: 'none' | 'activated' | 'up_to_date' | 'no_policy' | 'rejected' | 'failed';
  datasetCode: string | null;
  reconcile: 'none' | 'activated' | 'unchanged' | 'failed';
  reconcileCode: string | null;
}

export interface StartupOutcome {
  recovery: RecoveryOutcome | null;
  sync: SyncOutcome;
}

export interface UnpairRequestResult {
  ok: boolean;
  reason?: string;
  requestId?: string;
}

export interface SyncCoordinatorDeps {
  openDb: () => Promise<IDBDatabase>;
  ruleManager: RuleManager;
  datasetUpdater: DatasetUpdater;
  family: BrowserFamily;
  apiBaseUrl: string;
  controlKey: PinnedKey;
  extensionBaseUrl?: string | null;
  browserVersion: string;
  extensionVersion: string;
  readHostAccess: () => Promise<HostAccess> | HostAccess;
  readPrivateWindowCoverage?: () => Promise<PrivateWindowCoverage> | PrivateWindowCoverage;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  random?: () => number;
  scheduleRetry?: (delayMs: number) => Promise<void> | void;
  clearRetry?: () => Promise<void> | void;
  setUninstallUrl?: (url: string) => Promise<void> | void;
  telemetryFlush?: () => Promise<unknown>;
}

export interface SyncCoordinator {
  sync(): Promise<SyncOutcome>;
  startup(): Promise<StartupOutcome>;
  cheapCheck(): Promise<CheapCheckResult>;
  fullReadback(): Promise<FullReadbackResult>;
  acknowledgeActivation(record: ActivationJournalRecord): Promise<boolean>;
  requestUnpair(): Promise<UnpairRequestResult>;
}

function baseOutcome(status: SyncStatus, code: string | null = null): SyncOutcome {
  return {
    status,
    code,
    policy: 'none',
    policyCode: null,
    dataset: 'none',
    datasetCode: null,
    reconcile: 'none',
    reconcileCode: null,
  };
}

function errorCodeOf(error: unknown): string {
  return error instanceof BrowserApiError ? error.code : 'unexpected';
}

function safeToken(value: string, fallback: string): string {
  const cleaned = value.replace(TOKEN_CONTROL_RE, '').trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

function isInvalidatingDatasetCode(code: DatasetUpdateRejectionCode): boolean {
  return (
    code !== 'manifest_downgrade_rejected' &&
    code !== 'manifest_version_conflict' &&
    code !== 'manifest_previous_mismatch'
  );
}

function extractDatasetVersion(manifest: JsonValue): string {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return '';
  const value = (manifest as { [key: string]: JsonValue }).datasetVersion;
  return typeof value === 'string' && UINT64_DECIMAL_RE.test(value) ? value : '';
}

function driftWorthyReadback(result: FullReadbackResult): boolean {
  if (result.status === 'verified') return false;
  if (result.status === 'no_active_snapshot') return result.orphaned || result.ownedRuleCount > 0;
  return true;
}

function activationFailureCode(result: ActivationResult): string {
  switch (result.status) {
    case 'blocked':
      return `blocked_${result.reason}`;
    case 'rejected':
      return `rejected_${result.code}`;
    case 'apply_failed':
      return `apply_${result.code}`;
    case 'compensated':
      return `compensated_${result.reason}`;
    case 'rollback_failed':
      return `rollback_${result.reason}`;
    case 'storage_failed':
      return `storage_${result.stage}`;
    default:
      return 'unexpected';
  }
}

async function patchStatus(db: IDBDatabase, update: Partial<StoredStatus>): Promise<void> {
  try {
    const current = await readStoredStatus(db);
    await writeStoredStatus(db, sanitizeStoredStatus({ ...current, ...update }));
  } catch {
    // Status is advisory on the sync path; the server anchor and journal stay authoritative.
  }
}

async function persistPolicyRecords(
  db: IDBDatabase,
  existing: VerifiedPolicyRecord | null,
  next: VerifiedPolicyRecord,
): Promise<void> {
  const tx = db.transaction(POLICY_STORE, 'readwrite');
  const done = transactionDone(tx);
  if (existing !== null) {
    tx.objectStore(POLICY_STORE).put(verifiedPolicyRecordToJson({ ...existing, id: POLICY_PREVIOUS_ID }));
  }
  putVerifiedPolicyInTransaction(tx, next);
  await done;
}

export function createSyncCoordinator(input: SyncCoordinatorDeps): SyncCoordinator {
  const nowMs = input.nowMs ?? (() => Date.now());
  const random = input.random ?? Math.random;
  const revocationCleanup = createRevocationCleanup({
    openDb: input.openDb,
    ruleManager: input.ruleManager,
    apiBaseUrl: input.apiBaseUrl,
    controlKey: input.controlKey,
    nowMs,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });

  async function applyUninstallUrl(url: string): Promise<void> {
    if (!input.setUninstallUrl) return;
    try {
      await input.setUninstallUrl(url);
    } catch {
      // setUninstallURL is best effort; the stored capability is re-applied on the next sync.
    }
  }

  async function applyUninstallFromResponse(
    db: IDBDatabase,
    url: string | null,
    expiresAtServerMs: number | null,
  ): Promise<void> {
    const signal = validateUninstallSignal(url, expiresAtServerMs, input.apiBaseUrl);
    if (signal === null) return;
    try {
      await writeMeta(db, META_KEYS.uninstallSignal, signal);
    } catch {
      // Best effort; the URL from this response is still applied below.
    }
    await applyUninstallUrl(signal.url);
  }

  async function reapplyStoredUninstallUrl(db: IDBDatabase): Promise<void> {
    if (!input.setUninstallUrl) return;
    let stored: unknown;
    try {
      stored = await readMeta<unknown>(db, META_KEYS.uninstallSignal);
    } catch {
      return;
    }
    const parsed = parseUninstallSignal(stored);
    if (parsed === null) return;
    const signal = validateUninstallSignal(parsed.url, parsed.expiresAtServerMs, input.apiBaseUrl);
    if (signal === null) return;
    await applyUninstallUrl(signal.url);
  }

  async function writeStateSafe(db: IDBDatabase, state: SyncStateRecord): Promise<void> {
    try {
      await writeSyncState(db, state);
    } catch {
      // Retry/anchor persistence is best effort; the next successful sync rewrites it.
    }
  }

  async function callClearRetry(): Promise<void> {
    if (!input.clearRetry) return;
    try {
      await input.clearRetry();
    } catch {
      // Clearing a retry alarm is best effort.
    }
  }

  async function setDrift(db: IDBDatabase, value: boolean): Promise<void> {
    try {
      const state = await readSyncState(db);
      if (state.driftDetected !== value) await writeSyncState(db, { ...state, driftDetected: value });
    } catch {
      // Drift flag persistence is best effort; readback checks rerun on the next wakeup.
    }
  }

  async function handleSyncFailure(
    db: IDBDatabase,
    state: SyncStateRecord,
    localNow: number,
    error: unknown,
  ): Promise<SyncOutcome> {
    const code = errorCodeOf(error);
    if (error instanceof BrowserApiError) {
      if (error.code === 'DEVICE_REVOKED') {
        await patchStatus(db, { deviceAuthorization: 'revoked' });
        await writeStateSafe(db, { ...state, retry: null });
        await callClearRetry();
        try {
          await revocationCleanup.attempt();
        } catch {
          // Cleanup is retried from the revocation-pending path on the next sync.
        }
        return baseOutcome('revoked', code);
      }
      if (error.code === 'TICKET_INVALID' || error.code === 'DEVICE_STATE_CONFLICT') {
        await patchStatus(db, { deviceAuthorization: 'recovery_required' });
        await writeStateSafe(db, { ...state, retry: null });
        await callClearRetry();
        return baseOutcome('recovery_required', code);
      }
      if (error.retryable) {
        const attempt = (state.retry?.attempt ?? 0) + 1;
        const delayMs = computeRetryDelayMs(attempt, error.retryAfterSeconds, random);
        await writeStateSafe(db, { ...state, retry: { attempt, nextRetryAtMs: localNow + delayMs } });
        if (input.scheduleRetry) {
          try {
            await input.scheduleRetry(delayMs);
          } catch {
            // The periodic 1-minute alarm remains the retry floor.
          }
        }
        return baseOutcome('retryable_failure', code);
      }
    }
    await writeStateSafe(db, { ...state, retry: null });
    await callClearRetry();
    return baseOutcome('permanent_failure', code);
  }

  async function acknowledgeActivation(record: ActivationJournalRecord): Promise<boolean> {
    const requestId = record.acknowledgement.requestId;
    if (requestId === null) return false;
    const body = await ackBodyFromJournal(record);
    if (body === null) return false;
    try {
      const db = await input.openDb();
      const keys = await loadActiveDeviceKeys(db);
      if (keys.state !== 'usable') return false;
      const response = await sendAckRequest({
        apiBaseUrl: input.apiBaseUrl,
        deviceKey: { deviceId: keys.record.deviceId, signingPrivateKey: keys.record.signingPrivateKey },
        requestId,
        body,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      return response.acknowledged === true;
    } catch (error) {
      console.warn('[myexodus] device ack failed', errorCodeOf(error));
      return false;
    }
  }

  async function performSync(): Promise<SyncOutcome> {
    let db: IDBDatabase;
    try {
      db = await input.openDb();
    } catch {
      return baseOutcome('permanent_failure', 'storage_unavailable');
    }

    // Plan §4.14, §8.10: a revoked or cleanup-pending device retries cleanup instead of
    // syncing, and never re-enables rules.
    let pendingRevocation = false;
    try {
      pendingRevocation = await isRevocationPending(db);
    } catch {
      pendingRevocation = false;
    }
    if (pendingRevocation) {
      return baseOutcome('revoked', await revocationCleanup.attempt());
    }
    await reapplyStoredUninstallUrl(db);

    let keys: DeviceKeyLoadResult;
    try {
      keys = await loadActiveDeviceKeys(db);
    } catch {
      return baseOutcome('permanent_failure', 'storage_unavailable');
    }
    if (keys.state === 'unpaired') return baseOutcome('not_paired');
    if (keys.state === 'recovery_required') return baseOutcome('recovery_required', 'device_key_unusable');
    const deviceKey = keys.record;

    let enrollment: PolicyEnrollmentRecord | null;
    try {
      enrollment = await readPolicyEnrollment(db);
    } catch {
      enrollment = null;
    }
    if (enrollment === null) return baseOutcome('not_paired');
    if (
      enrollment.deviceId !== deviceKey.deviceId ||
      enrollment.policyEpoch !== deviceKey.policyEpoch ||
      enrollment.androidPolicyKeyId !== deviceKey.androidPolicyKeyId
    ) {
      await patchStatus(db, { deviceAuthorization: 'recovery_required' });
      return baseOutcome('recovery_required', 'enrollment_mismatch');
    }

    const localNow = nowMs();
    const syncState = await readSyncState(db);
    let stored: StoredStatus;
    try {
      stored = await readStoredStatus(db);
    } catch {
      stored = sanitizeStoredStatus(null);
    }
    let activeState: ActiveRuleState | null = null;
    try {
      activeState = parseActiveRuleState(await readMeta<unknown>(db, META_KEYS.activeRuleState));
    } catch {
      activeState = null;
    }
    let activeSummaryDatasetVersion: string | null = null;
    try {
      activeSummaryDatasetVersion = (await readActiveDatasetSummary(db))?.datasetVersion ?? null;
    } catch {
      activeSummaryDatasetVersion = null;
    }
    let activeRecordExists = false;
    try {
      activeRecordExists = (await readActiveDatasetRecord(db)) !== null;
    } catch {
      activeRecordExists = false;
    }
    let hostAccess: HostAccess = 'unknown';
    try {
      const observed = await input.readHostAccess();
      hostAccess = (HOST_ACCESS_VALUES as readonly string[]).includes(observed) ? observed : 'unknown';
    } catch {
      hostAccess = 'unknown';
    }
    let privateWindowCoverage: PrivateWindowCoverage = 'unknown';
    try {
      const observed = await input.readPrivateWindowCoverage?.();
      privateWindowCoverage = (PRIVATE_WINDOW_COVERAGE_VALUES as readonly string[]).includes(observed ?? '')
        ? (observed as PrivateWindowCoverage)
        : 'unknown';
    } catch {
      privateWindowCoverage = 'unknown';
    }

    const activePolicyOk =
      activeState !== null &&
      activeState.policyEpoch !== null &&
      UUID_RE.test(activeState.policyEpoch) &&
      activeState.revision !== null &&
      UINT64_DECIMAL_RE.test(activeState.revision);
    const body: SyncRequestBody = {
      lastPolicyEpoch: activePolicyOk ? activeState!.policyEpoch : null,
      lastPolicyRevision: activePolicyOk ? activeState!.revision : null,
      activeDatasetVersion: activeSummaryDatasetVersion,
      activeRuleDigest: activeState !== null ? activeState.digestHex : null,
      activeRuleCount: activeState !== null ? activeState.ruleCount : 0,
      browserVersion: safeToken(input.browserVersion, 'unknown'),
      extensionVersion: safeToken(input.extensionVersion, 'unknown'),
      hostAccess,
      privateWindowCoverage,
      enforcement: hostAccess === 'all_sites' ? stored.enforcement : 'unavailable',
    };

    let requestId: string;
    let response: SyncResponse;
    try {
      const sent = await sendSyncRequest({
        apiBaseUrl: input.apiBaseUrl,
        deviceKey: { deviceId: deviceKey.deviceId, signingPrivateKey: deviceKey.signingPrivateKey },
        body,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      requestId = sent.requestId;
      response = sent.response;
    } catch (error) {
      return handleSyncFailure(db, syncState, localNow, error);
    }

    // Plan §4.6: verify the signed VPS time proof before trusting serverTimeMs for anything.
    let proofOk = false;
    try {
      proofOk = await verifyServerTimeProof(response.serverTimeProof, input.controlKey, {
        deviceId: deviceKey.deviceId,
        requestId,
        serverTimeMs: response.serverTimeMs,
      });
    } catch {
      proofOk = false;
    }
    if (!proofOk) {
      await writeStateSafe(db, { ...syncState, retry: null });
      await callClearRetry();
      return baseOutcome('time_proof_invalid', 'time_proof_invalid');
    }

    const serverTimeMs = response.serverTimeMs;
    const syncedAtLocal = nowMs();
    const afterProofState: SyncStateRecord = {
      ...syncState,
      lastServerTimeMs: serverTimeMs,
      lastSyncLocalMs: syncedAtLocal,
      retry: null,
    };
    await writeStateSafe(db, afterProofState);
    await callClearRetry();
    await patchStatus(db, {
      presence: 'active_recently_seen',
      deviceAuthorization: 'paired',
      lastSyncAtServerMs: response.lastSuccessfulSyncAtServerMs,
    });
    await applyUninstallFromResponse(db, response.uninstallSignalUrl, response.uninstallSignalExpiresAtServerMs);

    let existingPolicy: VerifiedPolicyRecord | null;
    try {
      existingPolicy = await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID);
    } catch {
      existingPolicy = null;
    }

    let policyOutcome: SyncOutcome['policy'] = 'none';
    let policyCode: string | null = null;
    let verifiedPolicy: VerifiedPolicyRecord | null = null;
    let recoveryRequired = false;
    if (response.policyEnvelope !== null) {
      const applied = await applyPolicyEnvelope({
        db,
        envelope: response.policyEnvelope,
        enrollment,
        browserEcdhPrivateKey: deviceKey.ecdhPrivateKey,
        existing: existingPolicy,
        nowMs: syncedAtLocal,
      });
      if (applied.result === 'verified') {
        policyOutcome = 'verified';
        verifiedPolicy = applied.record;
      } else {
        policyOutcome = 'rejected';
        policyCode = applied.code;
        recoveryRequired = applied.recoveryRequired;
      }
    }

    const policyRecordToCommit: VerifiedPolicyRecord | null =
      verifiedPolicy !== null &&
      (existingPolicy === null ||
        existingPolicy.revision !== verifiedPolicy.revision ||
        existingPolicy.policyDigestHex !== verifiedPolicy.policyDigestHex)
        ? verifiedPolicy
        : null;
    const effectivePolicy: PolicySnapshot | null =
      verifiedPolicy !== null ? verifiedPolicy.policy : existingPolicy !== null ? existingPolicy.policy : null;
    const policyRejected = policyOutcome === 'rejected';
    if (policyRejected) await patchStatus(db, { policyFreshness: 'stale' });
    const policyCommitExtra = (tx: IDBTransaction): void => {
      if (policyRecordToCommit === null) return;
      if (existingPolicy !== null) {
        tx.objectStore(POLICY_STORE).put(verifiedPolicyRecordToJson({ ...existingPolicy, id: POLICY_PREVIOUS_ID }));
      }
      putVerifiedPolicyInTransaction(tx, policyRecordToCommit);
    };

    const manifestPresent = response.datasetManifest !== null;
    let datasetOutcome: SyncOutcome['dataset'] = 'none';
    let datasetCode: string | null = null;
    let manifestVerified = false;
    let manifestInvalid = false;
    let activatedThisSync = false;
    let policyCommitted = false;

    if (manifestPresent && !recoveryRequired) {
      let result: DatasetUpdateResult;
      try {
        result = await input.datasetUpdater.updateFromManifestValue(response.datasetManifest as JsonValue, {
          policy: effectivePolicy,
          nowServerMs: serverTimeMs,
          extensionBaseUrl: input.extensionBaseUrl ?? null,
          prepareAcknowledgement: (report: CompileDnrReport) =>
            prepareAcknowledgement(report, extractDatasetVersion(response.datasetManifest as JsonValue)),
          ...(!policyRejected ? { statusUpdate: { policyFreshness: 'current' as const } } : {}),
          commitExtra: policyRecordToCommit !== null ? policyCommitExtra : null,
        });
      } catch {
        result = { status: 'storage_failed', stage: 'metadata_commit' };
      }
      switch (result.status) {
        case 'activated':
          datasetOutcome = 'activated';
          manifestVerified = true;
          activatedThisSync = true;
          if (policyRecordToCommit !== null) policyCommitted = true;
          break;
        case 'up_to_date':
          datasetOutcome = 'up_to_date';
          manifestVerified = true;
          break;
        case 'no_policy':
          datasetOutcome = 'no_policy';
          manifestVerified = true;
          break;
        case 'rejected':
          datasetOutcome = 'rejected';
          datasetCode = result.code;
          manifestInvalid = isInvalidatingDatasetCode(result.code);
          break;
        case 'download_failed':
          datasetOutcome = 'failed';
          datasetCode = `download_${result.failure.code}`;
          manifestVerified = true;
          break;
        case 'compile_failed':
          datasetOutcome = 'failed';
          datasetCode = `compile_${result.code}`;
          manifestVerified = true;
          break;
        case 'activation_blocked':
          datasetOutcome = 'failed';
          datasetCode = `blocked_${result.reason}`;
          manifestVerified = true;
          break;
        case 'activation_rejected':
          datasetOutcome = 'failed';
          datasetCode = `rejected_${result.code}`;
          manifestVerified = true;
          break;
        case 'apply_failed':
          datasetOutcome = 'failed';
          datasetCode = `apply_${result.code}`;
          manifestVerified = true;
          break;
        case 'compensated':
          datasetOutcome = 'failed';
          datasetCode = `compensated_${result.reason}`;
          manifestVerified = true;
          break;
        case 'rollback_failed':
          datasetOutcome = 'failed';
          datasetCode = `rollback_${result.reason}`;
          manifestVerified = true;
          break;
        case 'storage_failed':
          datasetOutcome = 'failed';
          datasetCode = `storage_${result.stage}`;
          manifestVerified = false;
          break;
      }
    }

    const driftAtStart = syncState.driftDetected;
    const policyFreshnessEligible =
      !policyRejected && !manifestInvalid && !recoveryRequired && (!manifestPresent || manifestVerified);
    // Compile output is deterministic from (policy, dataset, family) except timed-rule expiries,
    // which depend on verified server time (FR-13/FR-17). A routine sync with none of these
    // recompiles the whole dataset for nothing (~15-25 s CPU that starved block-page telemetry).
    const policyHasTimedRules =
      effectivePolicy !== null &&
      effectivePolicy.personalRestrictions.some((restriction) => restriction.expiresAtUtc !== null);
    let reconcileOutcome: SyncOutcome['reconcile'] = 'none';
    let reconcileCode: string | null = null;

    if (
      !recoveryRequired &&
      effectivePolicy !== null &&
      (!activatedThisSync || driftAtStart) &&
      (driftAtStart || policyRecordToCommit !== null || policyHasTimedRules)
    ) {
      const recompiled = await recompileActiveDataset({
        db,
        policy: effectivePolicy,
        family: input.family,
        extensionBaseUrl: input.extensionBaseUrl ?? null,
        serverTimeMs,
      });
      if (!recompiled.ok) {
        if (recompiled.code !== 'no_active_dataset') {
          reconcileOutcome = 'failed';
          reconcileCode = recompiled.code;
        }
      } else {
        const prepared = await prepareAcknowledgement(recompiled.report, recompiled.record.datasetVersion);
        const needPolicyCommit = policyRecordToCommit !== null && !policyCommitted;
        const policyUpdate: Partial<StoredStatus> = {};
        if (policyFreshnessEligible) policyUpdate.policyFreshness = 'current';
        if (!manifestPresent) policyUpdate.datasetFreshness = 'current';
        const request: ActivationRequest = {
          report: recompiled.report,
          datasetVersion: recompiled.record.datasetVersion,
          activationId: prepared.activationId,
          acknowledgement: prepared.acknowledgement,
          statusUpdate: policyUpdate,
          commitExtra: needPolicyCommit ? policyCommitExtra : null,
        };
        const activateSafe = async (forceReinstall: boolean): Promise<ActivationResult | null> => {
          try {
            return await input.ruleManager.activate(request, { forceReinstall });
          } catch {
            return { status: 'storage_failed', stage: 'metadata_commit' };
          }
        };
        const result = await activateSafe(driftAtStart);
        if (result === null) {
          reconcileOutcome = 'failed';
          reconcileCode = 'storage_metadata_commit';
        } else if (result.status === 'activated') {
          reconcileOutcome = 'activated';
          if (needPolicyCommit) policyCommitted = true;
        } else if (result.status === 'no_change') {
          let check: CheapCheckResult;
          try {
            check = await input.ruleManager.cheapRuleCheck();
          } catch {
            check = { status: 'read_failed' };
          }
          if (check.status === 'ok') {
            reconcileOutcome = 'unchanged';
            if (Object.keys(policyUpdate).length > 0) await patchStatus(db, policyUpdate);
          } else if (check.status === 'mismatch' || check.status === 'no_active_snapshot') {
            const repaired = await activateSafe(true);
            if (repaired === null) {
              reconcileOutcome = 'failed';
              reconcileCode = 'storage_metadata_commit';
            } else if (repaired.status === 'activated') {
              reconcileOutcome = 'activated';
              if (needPolicyCommit) policyCommitted = true;
            } else if (repaired.status === 'no_change') {
              reconcileOutcome = 'unchanged';
              if (Object.keys(policyUpdate).length > 0) await patchStatus(db, policyUpdate);
            } else {
              reconcileOutcome = 'failed';
              reconcileCode = activationFailureCode(repaired);
            }
          } else {
            reconcileOutcome = 'failed';
            reconcileCode = 'read_failed';
          }
        } else {
          reconcileOutcome = 'failed';
          reconcileCode = activationFailureCode(result);
        }
      }
    } else if (
      !recoveryRequired &&
      effectivePolicy !== null &&
      !activatedThisSync &&
      !driftAtStart &&
      policyRecordToCommit === null &&
      !policyHasTimedRules &&
      policyFreshnessEligible
    ) {
      // Routine sync with nothing to compile: skip the recompile but keep the old success-path
      // freshness patch so presence reads stay identical to a reconciled 'unchanged' sync.
      const routineUpdate: Partial<StoredStatus> = { policyFreshness: 'current' };
      if (!manifestPresent) routineUpdate.datasetFreshness = 'current';
      await patchStatus(db, routineUpdate);
    }

    // No activation ran this sync but a newly verified policy record still needs to land so the
    // next envelope is verified against the right trust anchor (plan §8.14).
    if (!recoveryRequired && policyRecordToCommit !== null && !policyCommitted) {
      try {
        await persistPolicyRecords(db, existingPolicy, policyRecordToCommit);
        policyCommitted = true;
      } catch {
        // Next sync verifies the same envelope again; the anchor stays on the previous record.
      }
    }

    try {
      await input.ruleManager.acknowledgePending();
    } catch {
      // A pending ack is retried at the start of the next activation or sync.
    }

    const manifestChecked = manifestVerified || (!manifestPresent && activeRecordExists);
    const driftNext =
      reconcileOutcome === 'activated' || reconcileOutcome === 'unchanged' ? false : driftAtStart;
    const finalState: SyncStateRecord = {
      ...afterProofState,
      ...(manifestChecked ? { lastManifestCheckLocalMs: syncedAtLocal } : {}),
      driftDetected: driftNext,
      retry: null,
    };
    await writeStateSafe(db, finalState);

    // Plan §4.13: filtering and sync never wait for telemetry; outbox failures are contained.
    if (!recoveryRequired && typeof input.telemetryFlush === 'function') {
      try {
        await input.telemetryFlush();
      } catch {
        // Telemetry never fails or blocks policy synchronization.
      }
    }

    return {
      status: recoveryRequired ? 'recovery_required' : 'synced',
      code: recoveryRequired ? 'recovery_required' : null,
      policy: policyOutcome,
      policyCode,
      dataset: datasetOutcome,
      datasetCode,
      reconcile: reconcileOutcome,
      reconcileCode,
    };
  }

  let inFlight: Promise<SyncOutcome> | null = null;

  function sync(): Promise<SyncOutcome> {
    if (inFlight !== null) return inFlight;
    const run = performSync()
      .catch((error: unknown): SyncOutcome => {
        console.warn('[myexodus] sync failed', errorCodeOf(error));
        return baseOutcome('permanent_failure', 'unexpected');
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run;
  }

  async function startup(): Promise<StartupOutcome> {
    let recovery: RecoveryOutcome | null = null;
    // Plan §4.14: rule recovery must not run for a revoked or cleanup-pending device, or it
    // could re-enable rules; the sync below retries cleanup instead.
    let pendingRevocation = false;
    try {
      const db = await input.openDb();
      pendingRevocation = await isRevocationPending(db);
    } catch {
      pendingRevocation = false;
    }
    if (!pendingRevocation) {
      try {
        recovery = await input.ruleManager.recoverOnStartup();
      } catch {
        recovery = null;
      }
      if (recovery !== null) {
        try {
          const db = await input.openDb();
          await setDrift(db, driftWorthyReadback(recovery.verification));
        } catch {
          // Drift state is rewritten by the sync's own readback path.
        }
      }
    }
    return { recovery, sync: await sync() };
  }

  async function cheapCheck(): Promise<CheapCheckResult> {
    let result: CheapCheckResult;
    try {
      result = await input.ruleManager.cheapRuleCheck();
    } catch {
      return { status: 'read_failed' };
    }
    try {
      const db = await input.openDb();
      if (result.status === 'ok') await setDrift(db, false);
      else if (result.status === 'mismatch') await setDrift(db, true);
      else if (result.status === 'no_active_snapshot' && (result.orphaned || result.ownedRuleCount > 0)) {
        await setDrift(db, true);
      }
    } catch {
      // Drift flag update is best effort.
    }
    return result;
  }

  async function fullReadback(): Promise<FullReadbackResult> {
    let result: FullReadbackResult;
    try {
      result = await input.ruleManager.fullReadback();
    } catch {
      return { status: 'read_failed' };
    }
    try {
      const db = await input.openDb();
      await setDrift(db, driftWorthyReadback(result));
    } catch {
      // Drift flag update is best effort.
    }
    return result;
  }

  async function requestUnpair(): Promise<UnpairRequestResult> {
    let db: IDBDatabase;
    try {
      db = await input.openDb();
    } catch {
      return { ok: false, reason: 'storage_unavailable' };
    }
    try {
      if (await isRevocationPending(db)) return { ok: false, reason: 'revoked' };
    } catch {
      // Fall through to the key and enrollment checks.
    }
    let keys: DeviceKeyLoadResult;
    try {
      keys = await loadActiveDeviceKeys(db);
    } catch {
      return { ok: false, reason: 'storage_unavailable' };
    }
    if (keys.state === 'unpaired') return { ok: false, reason: 'not_paired' };
    if (keys.state === 'recovery_required') return { ok: false, reason: 'recovery_required' };
    const deviceKey = keys.record;
    let enrollment: PolicyEnrollmentRecord | null;
    try {
      enrollment = await readPolicyEnrollment(db);
    } catch {
      enrollment = null;
    }
    if (enrollment === null) return { ok: false, reason: 'not_paired' };
    if (enrollment.deviceId !== deviceKey.deviceId || enrollment.policyEpoch !== deviceKey.policyEpoch) {
      return { ok: false, reason: 'recovery_required' };
    }
    try {
      const result = await sendUnpairRequest({
        apiBaseUrl: input.apiBaseUrl,
        deviceKey: { deviceId: deviceKey.deviceId, signingPrivateKey: deviceKey.signingPrivateKey },
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      try {
        await writeMeta(db, META_KEYS.unpairRequest, {
          requestId: result.requestId,
          requestedAtLocalMs: nowMs(),
        });
      } catch {
        // The request is recorded server-side; the local marker is advisory for the UI.
      }
      return { ok: true, requestId: result.requestId };
    } catch (error) {
      if (error instanceof BrowserApiError) {
        if (error.code === 'DEVICE_REVOKED') {
          await patchStatus(db, { deviceAuthorization: 'revoked' });
          return { ok: false, reason: 'revoked' };
        }
        if (error.code === 'DEVICE_STATE_CONFLICT') return { ok: false, reason: 'not_paired' };
        if (error.code === 'TICKET_INVALID' || error.code === 'NOT_FOUND') {
          return { ok: false, reason: 'recovery_required' };
        }
        if (error.retryable) return { ok: false, reason: 'retryable_failure' };
        return { ok: false, reason: error.code };
      }
      return { ok: false, reason: 'permanent_failure' };
    }
  }

  return { sync, startup, cheapCheck, fullReadback, acknowledgeActivation, requestUnpair };
}
