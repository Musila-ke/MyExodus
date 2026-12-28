// Dataset staging and activation coordinator (plan §4.12, §8.8, §9): verifies the signed
// current manifest, resumes or restarts the bounded staged import, compiles category rules
// from the staged pack and current policy, then activates through the DNR journal. The active
// dataset pointer commits only inside the same activation transaction as the rule snapshot
// (commitExtra runs after readback verification).
import type { FetchLike, FetchStreamLike } from '../api/client.ts';
import type { BrowserFamily, PinnedKey } from '../config.ts';
import { bytesToHex, sha256, type Bytes } from '../crypto/encoding.ts';
import type { JsonValue } from '../crypto/json.ts';
import { parseStrictJson, StrictJsonError } from '../crypto/json.ts';
import type { PolicySnapshot } from '../crypto/policy.ts';
import type { RuntimeRuleQuotas } from '../filtering/ruleBudget.ts';
import type { CompileDnrReport } from '../filtering/ruleCompiler.ts';
import { compileDnrRules } from '../filtering/ruleCompiler.ts';
import { DnrCompileError, type DnrCompileErrorCode } from '../filtering/ruleErrors.ts';
import type { RuleGroupId } from '../filtering/ruleIds.ts';
import type {
  ActivationAckOutcome,
  ActivationAcknowledgementDescriptor,
  BlockedReason,
  CompensationReason,
  RuleManager,
} from '../filtering/ruleManager.ts';
import { readStoredStatus, writeStoredStatus } from '../persistence/repositories.ts';
import type { DatasetFreshness } from '../status/dimensions.ts';
import { sanitizeStoredStatus, type StoredStatus } from '../status/snapshot.ts';
import {
  downloadCurrentManifest,
  downloadDatasetPack,
  type DatasetDownloadFailure,
} from './download.ts';
import type { DatasetManifest } from './manifest.ts';
import {
  appendStagingBatch,
  clearDatasetStaging,
  commitActiveDatasetInTransaction,
  markStagingStage,
  readActiveDatasetSummary,
  readStagedDomains,
  readStagingState,
  revalidateStagingPack,
  verifyStagingChunksForResume,
  writeStagingDownload,
  type DatasetDomains,
  type DatasetStagingState,
} from './staging.ts';
import {
  DATASET_IMPORT_BATCH_SIZE,
  streamImportDatasetPack,
} from './streamImport.ts';
import {
  compareDatasetManifestToActive,
  verifyDatasetManifestValue,
  type ActiveDatasetSummary,
  type DatasetVerifyFailureCode,
} from './verify.ts';

export type DatasetStorageStage =
  | 'database_open'
  | 'active_read'
  | 'staging_read'
  | 'staging_write'
  | 'staging_reset'
  | 'journal_prepare'
  | 'metadata_commit';

export type DatasetPackRejectionCode =
  | 'pack_length_mismatch'
  | 'pack_digest_mismatch'
  | 'pack_decompress_failed'
  | 'line_too_long'
  | 'record_invalid'
  | 'record_order_invalid'
  | 'duplicate_record'
  | 'record_limit_exceeded'
  | 'uncompressed_limit_exceeded'
  | 'category_count_mismatch'
  | 'uncompressed_size_mismatch'
  | 'empty_pack';

export type DatasetUpdateRejectionCode = DatasetVerifyFailureCode | DatasetPackRejectionCode;

export type DatasetUpdateResult =
  | { status: 'up_to_date'; datasetVersion: string; manifestDigestHex: string }
  | {
      status: 'activated';
      datasetVersion: string;
      manifestDigestHex: string;
      activationId: string;
      changedGroups: RuleGroupId[];
      ruleCount: number;
      dnrMutations: 0 | 1;
      acknowledgement: ActivationAckOutcome;
    }
  | { status: 'no_policy'; datasetVersion: string; manifestDigestHex: string }
  | { status: 'rejected'; code: DatasetUpdateRejectionCode }
  | { status: 'download_failed'; failure: DatasetDownloadFailure }
  | { status: 'compile_failed'; code: DnrCompileErrorCode }
  | { status: 'activation_blocked'; reason: BlockedReason }
  | { status: 'activation_rejected'; code: 'dnr_capacity_exceeded' | 'target_mismatch' }
  | { status: 'apply_failed'; code: 'dnr_capacity_exceeded' | 'dnr_apply_failed' }
  | { status: 'compensated'; reason: CompensationReason }
  | { status: 'rollback_failed'; reason: CompensationReason }
  | { status: 'storage_failed'; stage: DatasetStorageStage };

export interface PreparedActivationAcknowledgement {
  activationId: string;
  acknowledgement: ActivationAcknowledgementDescriptor;
}

export interface DatasetUpdateContext {
  policy: PolicySnapshot | null;
  nowServerMs?: number | null;
  extensionBaseUrl?: string | null;
  activationId?: string;
  acknowledgement?: ActivationAcknowledgementDescriptor | null;
  prepareAcknowledgement?: (
    report: CompileDnrReport,
  ) => PreparedActivationAcknowledgement | Promise<PreparedActivationAcknowledgement>;
  statusUpdate?: Partial<StoredStatus> | null;
  commitExtra?: ((tx: IDBTransaction) => void) | null;
  quotas?: RuntimeRuleQuotas | null;
}

export interface DatasetRefreshContext extends DatasetUpdateContext {
  etag?: string | null;
}

export interface DatasetUpdaterDeps {
  openDb: () => Promise<IDBDatabase>;
  ruleManager: RuleManager;
  family: BrowserFamily;
  manifestKey: PinnedKey;
  datasetBaseUrl: string;
  manifestFetchImpl?: FetchLike;
  packFetchImpl?: FetchStreamLike;
  nowMs?: () => number;
  batchSize?: number;
}

export interface DatasetUpdater {
  updateFromManifestText(manifestText: string, context: DatasetUpdateContext): Promise<DatasetUpdateResult>;
  updateFromManifestValue(manifestJson: JsonValue, context: DatasetUpdateContext): Promise<DatasetUpdateResult>;
  refreshFromServer(context: DatasetRefreshContext): Promise<DatasetUpdateResult>;
}

interface ResolvedDeps {
  openDb: () => Promise<IDBDatabase>;
  ruleManager: RuleManager;
  family: BrowserFamily;
  manifestKey: PinnedKey;
  datasetBaseUrl: string;
  manifestFetchImpl: FetchLike | null;
  packFetchImpl: FetchStreamLike | null;
  nowMs: () => number;
  batchSize: number;
}

type StageFailure =
  | { kind: 'storage'; stage: DatasetStorageStage }
  | { kind: 'download'; failure: DatasetDownloadFailure }
  | { kind: 'rejected'; code: DatasetPackRejectionCode };

type StageOutcome =
  | { ok: true; domains: DatasetDomains; packBytes: Bytes }
  | { ok: false; failure: StageFailure };

type ImportOutcome =
  | { kind: 'ok'; domains: DatasetDomains }
  | { kind: 'cursor_mismatch' }
  | { kind: 'storage'; stage: DatasetStorageStage }
  | { kind: 'rejected'; code: DatasetPackRejectionCode };

function isInvalidatingVerifyCode(code: DatasetVerifyFailureCode): boolean {
  return (
    code !== 'manifest_downgrade_rejected' &&
    code !== 'manifest_version_conflict' &&
    code !== 'manifest_previous_mismatch'
  );
}

async function importFromCursor(
  db: IDBDatabase,
  manifest: DatasetManifest,
  state: DatasetStagingState,
  packBytes: Bytes,
  batchSize: number,
): Promise<ImportOutcome> {
  const result = await streamImportDatasetPack({
    packBytes,
    categoryCounts: manifest.categoryCounts,
    uncompressedBytes: manifest.uncompressedBytes,
    startRecordIndex: state.cursor.recordCount,
    startCounts: { ...state.cursor.counts },
    batchSize,
    onBatch: async (records) => {
      const cursor = await appendStagingBatch(db, manifest.datasetVersion, records);
      if (cursor === null) throw new Error('staging batch rejected');
    },
  });
  if (!result.ok) {
    if (result.code === 'staging_write_failed') return { kind: 'storage', stage: 'staging_write' };
    if (result.code === 'staging_cursor_mismatch') return { kind: 'cursor_mismatch' };
    return { kind: 'rejected', code: result.code };
  }
  let imported: DatasetStagingState | null;
  try {
    imported = await markStagingStage(db, manifest.datasetVersion, 'imported');
  } catch {
    return { kind: 'storage', stage: 'staging_write' };
  }
  if (imported === null) return { kind: 'storage', stage: 'staging_write' };
  let domains: DatasetDomains | null;
  try {
    domains = await readStagedDomains(db, imported);
  } catch {
    return { kind: 'storage', stage: 'staging_read' };
  }
  if (domains === null) return { kind: 'storage', stage: 'staging_write' };
  return { kind: 'ok', domains };
}

async function stageDataset(
  db: IDBDatabase,
  manifest: DatasetManifest,
  manifestDigestHex: string,
  deps: ResolvedDeps,
): Promise<StageOutcome> {
  const storage = (stage: DatasetStorageStage): StageOutcome => ({ ok: false, failure: { kind: 'storage', stage } });
  const rejected = (code: DatasetPackRejectionCode): StageOutcome => ({
    ok: false,
    failure: { kind: 'rejected', code },
  });
  const batchSize = deps.batchSize;

  let state: DatasetStagingState | null;
  try {
    state = await readStagingState(db);
  } catch {
    return storage('staging_read');
  }
  const resumable =
    state !== null &&
    state.stagingVersion === manifest.datasetVersion &&
    state.manifestDigestHex === manifestDigestHex &&
    state.compressedSha256 === manifest.sha256 &&
    state.compressedBytes === manifest.compressedBytes;

  if (resumable && state !== null) {
    if (state.stage === 'imported') {
      try {
        const domains = await readStagedDomains(db, state);
        const packBytes = await revalidateStagingPack(db, state);
        if (domains !== null && packBytes !== null) return { ok: true, domains, packBytes };
      } catch {
        return storage('staging_read');
      }
    } else {
      let packBytes: Bytes | null;
      let chunksOk: boolean;
      try {
        packBytes = await revalidateStagingPack(db, state);
        chunksOk = packBytes !== null && (await verifyStagingChunksForResume(db, state, batchSize));
      } catch {
        return storage('staging_read');
      }
      if (packBytes !== null && chunksOk) {
        let importing: DatasetStagingState | null = state;
        if (state.stage === 'downloaded') {
          try {
            importing = await markStagingStage(db, manifest.datasetVersion, 'importing');
          } catch {
            return storage('staging_write');
          }
        }
        if (importing !== null) {
          const outcome = await importFromCursor(db, manifest, importing, packBytes, batchSize);
          if (outcome.kind === 'ok') return { ok: true, domains: outcome.domains, packBytes };
          if (outcome.kind === 'storage') return storage(outcome.stage);
          if (outcome.kind === 'rejected') return rejected(outcome.code);
          // cursor_mismatch falls through to a fresh bounded download below
        }
      }
    }
  }

  // Fresh bounded download: the incomplete staging version is deleted first (plan §4.12).
  try {
    await clearDatasetStaging(db);
  } catch {
    return storage('staging_reset');
  }
  const download = await downloadDatasetPack({
    datasetBaseUrl: deps.datasetBaseUrl,
    packPath: manifest.packPath,
    maxBytes: manifest.compressedBytes,
    ...(deps.packFetchImpl !== null ? { fetchImpl: deps.packFetchImpl } : {}),
  });
  if (!download.ok) return { ok: false, failure: { kind: 'download', failure: download } };
  if (download.bytes.length !== manifest.compressedBytes) return rejected('pack_length_mismatch');
  const digestHex = bytesToHex(await sha256(download.bytes));
  if (digestHex !== manifest.sha256) return rejected('pack_digest_mismatch');

  const initialState: DatasetStagingState = {
    id: 'state',
    stagingVersion: manifest.datasetVersion,
    manifestDigestHex,
    compressedSha256: manifest.sha256,
    compressedBytes: manifest.compressedBytes,
    stage: 'downloaded',
    cursor: { recordCount: 0, chunkCount: 0, counts: { adult: 0, gambling: 0, social: 0 } },
  };
  try {
    await writeStagingDownload(db, initialState, download.bytes);
  } catch {
    return storage('staging_write');
  }
  let importing: DatasetStagingState | null;
  try {
    importing = await markStagingStage(db, manifest.datasetVersion, 'importing');
  } catch {
    return storage('staging_write');
  }
  if (importing === null) return storage('staging_write');
  const outcome = await importFromCursor(db, manifest, importing, download.bytes, batchSize);
  if (outcome.kind === 'ok') return { ok: true, domains: outcome.domains, packBytes: download.bytes };
  if (outcome.kind === 'storage') return storage(outcome.stage);
  if (outcome.kind === 'rejected') return rejected(outcome.code);
  return storage('staging_write');
}

export function createDatasetUpdater(input: DatasetUpdaterDeps): DatasetUpdater {
  const deps: ResolvedDeps = {
    openDb: input.openDb,
    ruleManager: input.ruleManager,
    family: input.family,
    manifestKey: input.manifestKey,
    datasetBaseUrl: input.datasetBaseUrl,
    manifestFetchImpl: input.manifestFetchImpl ?? null,
    packFetchImpl: input.packFetchImpl ?? null,
    nowMs: input.nowMs ?? (() => Date.now()),
    batchSize: input.batchSize ?? DATASET_IMPORT_BATCH_SIZE,
  };
  const inFlight = new Map<string, Promise<DatasetUpdateResult>>();
  let queue: Promise<void> = Promise.resolve();

  // Single-flight queue: same version+digest coalesces onto the in-progress promise;
  // different versions serialize so the newest verified manifest wins.
  function coalesce(key: string, task: () => Promise<DatasetUpdateResult>): Promise<DatasetUpdateResult> {
    const existing = inFlight.get(key);
    if (existing !== undefined) return existing;
    const previous = queue;
    let release: () => void = () => undefined;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    const promise = (async (): Promise<DatasetUpdateResult> => {
      await previous;
      try {
        return await task();
      } finally {
        release();
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, promise);
    return promise;
  }

  async function setFreshness(db: IDBDatabase, value: DatasetFreshness): Promise<void> {
    try {
      const status = await readStoredStatus(db);
      await writeStoredStatus(db, sanitizeStoredStatus({ ...status, datasetFreshness: value }));
    } catch {
      // Freshness outside the activation commit is best effort; the commit writes it atomically.
    }
  }

  async function runUpdate(
    db: IDBDatabase,
    manifest: DatasetManifest,
    manifestDigestHex: string,
    context: DatasetUpdateContext,
  ): Promise<DatasetUpdateResult> {
    let active: ActiveDatasetSummary | null;
    try {
      active = await readActiveDatasetSummary(db);
    } catch {
      return { status: 'storage_failed', stage: 'active_read' };
    }
    const decision = compareDatasetManifestToActive(manifest, manifestDigestHex, active);
    if (decision === 'up_to_date') {
      await setFreshness(db, 'current');
      return { status: 'up_to_date', datasetVersion: manifest.datasetVersion, manifestDigestHex };
    }
    if (decision !== 'new') return { status: 'rejected', code: decision };

    await setFreshness(db, 'update_available');
    const policy = context.policy;
    if (policy === null) {
      return { status: 'no_policy', datasetVersion: manifest.datasetVersion, manifestDigestHex };
    }

    const staged = await stageDataset(db, manifest, manifestDigestHex, deps);
    if (!staged.ok) {
      if (staged.failure.kind === 'storage') {
        return { status: 'storage_failed', stage: staged.failure.stage };
      }
      if (staged.failure.kind === 'download') {
        return { status: 'download_failed', failure: staged.failure.failure };
      }
      try {
        await clearDatasetStaging(db);
      } catch {
        // Staging cleanup after a rejection is best effort; the active pack is untouched.
      }
      return { status: 'rejected', code: staged.failure.code };
    }

    let report: CompileDnrReport;
    try {
      report = await compileDnrRules({
        policy,
        categoryDomains: staged.domains,
        family: deps.family,
        ...(context.extensionBaseUrl !== undefined ? { extensionBaseUrl: context.extensionBaseUrl } : {}),
        ...(context.nowServerMs !== undefined ? { nowServerMs: context.nowServerMs } : {}),
        ...(context.quotas !== undefined ? { quotas: context.quotas } : {}),
      });
    } catch (error) {
      if (error instanceof DnrCompileError) return { status: 'compile_failed', code: error.code };
      throw error;
    }

    let activationId = context.activationId;
    let acknowledgement = context.acknowledgement ?? null;
    if (context.prepareAcknowledgement) {
      const prepared = await context.prepareAcknowledgement(report);
      activationId = prepared.activationId;
      acknowledgement = prepared.acknowledgement;
    }
    const activation = await deps.ruleManager.activate({
      report,
      datasetVersion: manifest.datasetVersion,
      ...(activationId !== undefined ? { activationId } : {}),
      acknowledgement,
      statusUpdate: { datasetFreshness: 'current', ...(context.statusUpdate ?? {}) },
      commitExtra: (tx) => {
        commitActiveDatasetInTransaction(tx, {
          manifest,
          manifestDigestHex,
          packBytes: staged.packBytes,
          verifiedAtMs: deps.nowMs(),
        });
        if (context.commitExtra) context.commitExtra(tx);
      },
    });

    switch (activation.status) {
      case 'activated':
        return {
          status: 'activated',
          datasetVersion: manifest.datasetVersion,
          manifestDigestHex,
          activationId: activation.activationId,
          changedGroups: activation.changedGroups,
          ruleCount: activation.ruleCount,
          dnrMutations: activation.dnrMutations,
          acknowledgement: activation.acknowledgement,
        };
      case 'no_change':
        return { status: 'up_to_date', datasetVersion: manifest.datasetVersion, manifestDigestHex };
      case 'blocked':
        return { status: 'activation_blocked', reason: activation.reason };
      case 'rejected':
        return { status: 'activation_rejected', code: activation.code };
      case 'apply_failed':
        return { status: 'apply_failed', code: activation.code };
      case 'compensated':
        return { status: 'compensated', reason: activation.reason };
      case 'rollback_failed':
        return { status: 'rollback_failed', reason: activation.reason };
      case 'storage_failed':
        return { status: 'storage_failed', stage: activation.stage };
    }
  }

  async function updateFromManifestValue(
    manifestJson: JsonValue,
    context: DatasetUpdateContext,
  ): Promise<DatasetUpdateResult> {
    let db: IDBDatabase;
    let active: ActiveDatasetSummary | null;
    try {
      db = await deps.openDb();
    } catch {
      return { status: 'storage_failed', stage: 'database_open' };
    }
    try {
      active = await readActiveDatasetSummary(db);
    } catch {
      return { status: 'storage_failed', stage: 'active_read' };
    }
    const verified = await verifyDatasetManifestValue({
      manifestJson,
      pinnedKey: deps.manifestKey,
      active,
    });
    if (!verified.ok) {
      if (isInvalidatingVerifyCode(verified.code)) await setFreshness(db, 'invalid');
      return { status: 'rejected', code: verified.code };
    }
    if (verified.decision === 'up_to_date') {
      await setFreshness(db, 'current');
      return {
        status: 'up_to_date',
        datasetVersion: verified.manifest.datasetVersion,
        manifestDigestHex: verified.manifestDigestHex,
      };
    }
    const manifest = verified.manifest;
    const manifestDigestHex = verified.manifestDigestHex;
    const key = `${manifest.datasetVersion}:${manifestDigestHex}`;
    return coalesce(key, () => runUpdate(db, manifest, manifestDigestHex, context));
  }

  async function updateFromManifestText(
    manifestText: string,
    context: DatasetUpdateContext,
  ): Promise<DatasetUpdateResult> {
    let manifestJson: JsonValue;
    try {
      manifestJson = parseStrictJson(manifestText);
    } catch (error) {
      if (!(error instanceof StrictJsonError)) throw error;
      try {
        const db = await deps.openDb();
        await setFreshness(db, 'invalid');
      } catch {
        // Freshness mark is best effort; the rejection still stands.
      }
      return { status: 'rejected', code: 'manifest_json_invalid' };
    }
    return updateFromManifestValue(manifestJson, context);
  }

  async function refreshFromServer(context: DatasetRefreshContext): Promise<DatasetUpdateResult> {
    let db: IDBDatabase;
    try {
      db = await deps.openDb();
    } catch {
      return { status: 'storage_failed', stage: 'database_open' };
    }
    let active: ActiveDatasetSummary | null;
    try {
      active = await readActiveDatasetSummary(db);
    } catch {
      return { status: 'storage_failed', stage: 'active_read' };
    }
    const activeEtag = active !== null ? `"${active.manifestDigestHex}"` : null;
    const etag = context.etag !== undefined ? context.etag : activeEtag;
    const download = await downloadCurrentManifest({
      datasetBaseUrl: deps.datasetBaseUrl,
      etag,
      ...(deps.manifestFetchImpl !== null ? { fetchImpl: deps.manifestFetchImpl } : {}),
    });
    if (!download.ok) return { status: 'download_failed', failure: download };
    if (download.status === 'not_modified') {
      if (active !== null && etag === activeEtag) {
        await setFreshness(db, 'current');
        return { status: 'up_to_date', datasetVersion: active.datasetVersion, manifestDigestHex: active.manifestDigestHex };
      }
      return {
        status: 'download_failed',
        failure: {
          ok: false,
          code: 'dataset_invalid_response',
          httpStatus: 304,
          retryable: false,
          retryAfterSeconds: null,
          apiCode: null,
        },
      };
    }
    return updateFromManifestText(download.manifestText, context);
  }

  return { updateFromManifestText, updateFromManifestValue, refreshFromServer };
}
