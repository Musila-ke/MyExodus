// Recompiles the active dataset with a verified policy and verified server time (plan §4.5,
// §4.9 step 9, FR-17): re-evaluates signed timed-rule expiries against newest VPS server time
// and produces the target report for drift repair or policy activation. The local clock is
// never an input here.
import type { BrowserFamily } from '../config.ts';
import type { PolicySnapshot } from '../crypto/policy.ts';
import { readActiveDatasetRecord, type DatasetDomains, type StoredDatasetRecord } from '../dataset/staging.ts';
import { streamImportDatasetPack, type StreamImportResult } from '../dataset/streamImport.ts';
import { compileDnrRules, type CompileDnrReport } from '../filtering/ruleCompiler.ts';
import { DnrCompileError } from '../filtering/ruleErrors.ts';

export type RecompileOutcome =
  | { ok: true; report: CompileDnrReport; record: StoredDatasetRecord }
  | { ok: false; code: string };

export interface RecompileInput {
  db: IDBDatabase;
  policy: PolicySnapshot;
  family: BrowserFamily;
  extensionBaseUrl: string | null;
  serverTimeMs: number;
}

export async function recompileActiveDataset(input: RecompileInput): Promise<RecompileOutcome> {
  let record: StoredDatasetRecord | null;
  try {
    record = await readActiveDatasetRecord(input.db);
  } catch {
    return { ok: false, code: 'active_dataset_read_failed' };
  }
  if (record === null) return { ok: false, code: 'no_active_dataset' };

  const domains: DatasetDomains = { adult: [], gambling: [], social: [] };
  let imported: StreamImportResult;
  try {
    imported = await streamImportDatasetPack({
      packBytes: record.packBytes,
      categoryCounts: record.categoryCounts,
      uncompressedBytes: record.manifest.uncompressedBytes,
      onBatch: async (records) => {
        for (const item of records) domains[item.categoryId].push(item.domain);
      },
    });
  } catch {
    return { ok: false, code: 'dataset_import_failed' };
  }
  if (!imported.ok) return { ok: false, code: imported.code };

  try {
    const report = await compileDnrRules({
      policy: input.policy,
      categoryDomains: domains,
      family: input.family,
      extensionBaseUrl: input.extensionBaseUrl,
      nowServerMs: input.serverTimeMs,
    });
    return { ok: true, report, record };
  } catch (error) {
    if (error instanceof DnrCompileError) return { ok: false, code: error.code };
    return { ok: false, code: 'compile_failed' };
  }
}
