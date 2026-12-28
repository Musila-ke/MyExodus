// Durable activation journal and rule-snapshot persistence (plan §4.5).
// The journal is written in a committed IndexedDB transaction BEFORE any DNR call and carries
// the complete previous known-good snapshot and the complete target snapshot.
import type { BrowserFamily } from '../config.ts';
import type { JsonValue } from '../crypto/json.ts';
import type { CategoryToggles } from '../crypto/policy.ts';
import {
  requireArrayField,
  requireBooleanField,
  requireExactObject,
  requireIntegerField,
  requireStringField,
  SHA256_HEX_RE,
} from '../crypto/schema.ts';
import { deleteStoreRecord, readStoreRecord, requestToPromise, writeStoreRecord } from '../persistence/repositories.ts';
import { RULE_GROUP_IDS, type RuleGroupId } from './ruleIds.ts';
import { parseRuleSnapshot, type RuleSnapshot } from './ruleModel.ts';

export const ACTIVATION_JOURNAL_ID = 'activation';
export const ACTIVATION_JOURNAL_SCHEMA_VERSION = 1;
export const ACTIVATION_PHASES = Object.freeze([
  'prepared',
  'dnr_applied',
  'readback_verified',
  'committed',
  'committed_ack_pending',
  'acknowledged',
  'rollback_required',
] as const);
export type ActivationPhase = (typeof ACTIVATION_PHASES)[number];

export interface JournalPolicySide {
  policyEpoch: string | null;
  revision: string | null;
  datasetVersion: string | null;
  categoryToggles: CategoryToggles | null;
  digestHex: string;
  ruleCount: number;
  groupCounts: Record<RuleGroupId, number>;
  snapshot: RuleSnapshot;
}

export interface ActivationAcknowledgementState {
  state: 'pending' | 'acknowledged';
  requestId: string | null;
  bodyDigestHex: string | null;
}

export interface ActivationJournalRecord {
  id: typeof ACTIVATION_JOURNAL_ID;
  schemaVersion: typeof ACTIVATION_JOURNAL_SCHEMA_VERSION;
  activationId: string;
  phase: ActivationPhase;
  createdAtMs: number;
  previous: JournalPolicySide | null;
  target: JournalPolicySide;
  removeRuleIds: number[];
  addRuleIds: number[];
  changedGroups: RuleGroupId[];
  acknowledgement: ActivationAcknowledgementState;
  failureCode: string | null;
}

const JOURNAL_KEYS = [
  'id',
  'schemaVersion',
  'activationId',
  'phase',
  'createdAtMs',
  'previous',
  'target',
  'removeRuleIds',
  'addRuleIds',
  'changedGroups',
  'acknowledgement',
  'failureCode',
] as const;
const SIDE_KEYS = [
  'policyEpoch',
  'revision',
  'datasetVersion',
  'categoryToggles',
  'digestHex',
  'ruleCount',
  'groupCounts',
  'snapshot',
] as const;
const TOGGLE_KEYS = ['adult', 'gambling', 'social'] as const;
const ACK_KEYS = ['state', 'requestId', 'bodyDigestHex'] as const;

function optionalString(value: JsonValue, what: string): string | null {
  if (value === null) return null;
  return requireStringField(value, what);
}

function parseToggles(value: JsonValue, what: string): CategoryToggles | null {
  if (value === null) return null;
  const fields = requireExactObject(value, TOGGLE_KEYS, what);
  return {
    adult: requireBooleanField(fields.adult, `${what}.adult`),
    gambling: requireBooleanField(fields.gambling, `${what}.gambling`),
    social: requireBooleanField(fields.social, `${what}.social`),
  };
}

function parseGroupCounts(value: JsonValue, what: string): Record<RuleGroupId, number> {
  const fields = requireExactObject(value, RULE_GROUP_IDS, what);
  const counts = {} as Record<RuleGroupId, number>;
  for (const groupId of RULE_GROUP_IDS) {
    const count = requireIntegerField(fields[groupId], `${what}.${groupId}`);
    if (count < 0) throw new Error(`${what}.${groupId}: negative`);
    counts[groupId] = count;
  }
  return counts;
}

function parseSide(value: JsonValue, what: string): JournalPolicySide {
  const fields = requireExactObject(value, SIDE_KEYS, what);
  const digestHex = requireStringField(fields.digestHex, `${what}.digestHex`);
  if (!SHA256_HEX_RE.test(digestHex)) throw new Error(`${what}.digestHex: invalid`);
  const ruleCount = requireIntegerField(fields.ruleCount, `${what}.ruleCount`);
  if (ruleCount < 0) throw new Error(`${what}.ruleCount: negative`);
  const groupCounts = parseGroupCounts(fields.groupCounts, `${what}.groupCounts`);
  const snapshot = parseRuleSnapshot(fields.snapshot);
  if (snapshot.digestHex !== digestHex) throw new Error(`${what}: digest mismatch`);
  if (snapshot.ruleCount !== ruleCount) throw new Error(`${what}: ruleCount mismatch`);
  for (const groupId of RULE_GROUP_IDS) {
    if (snapshot.groupCounts[groupId] !== groupCounts[groupId]) throw new Error(`${what}: groupCounts mismatch`);
  }
  return {
    policyEpoch: optionalString(fields.policyEpoch, `${what}.policyEpoch`),
    revision: optionalString(fields.revision, `${what}.revision`),
    datasetVersion: optionalString(fields.datasetVersion, `${what}.datasetVersion`),
    categoryToggles: parseToggles(fields.categoryToggles, `${what}.categoryToggles`),
    digestHex,
    ruleCount,
    groupCounts,
    snapshot,
  };
}

function parseRuleIdList(value: JsonValue, what: string): number[] {
  const items = requireArrayField(value, what);
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const item of items) {
    const id = requireIntegerField(item, what);
    if (id <= 0 || seen.has(id)) throw new Error(`${what}: invalid rule id`);
    seen.add(id);
    ids.push(id);
  }
  return ids.sort((a, b) => a - b);
}

function parseChangedGroups(value: JsonValue, what: string): RuleGroupId[] {
  const items = requireArrayField(value, what);
  const groups: RuleGroupId[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string' || !(RULE_GROUP_IDS as readonly string[]).includes(item)) {
      throw new Error(`${what}: unknown group`);
    }
    if (seen.has(item)) throw new Error(`${what}: duplicate group`);
    seen.add(item);
    groups.push(item as RuleGroupId);
  }
  return groups;
}

function parseAcknowledgement(value: JsonValue, what: string): ActivationAcknowledgementState {
  const fields = requireExactObject(value, ACK_KEYS, what);
  const state = fields.state;
  if (state !== 'pending' && state !== 'acknowledged') throw new Error(`${what}.state: invalid`);
  const requestId = optionalString(fields.requestId, `${what}.requestId`);
  const bodyDigestHex = optionalString(fields.bodyDigestHex, `${what}.bodyDigestHex`);
  if (bodyDigestHex !== null && !SHA256_HEX_RE.test(bodyDigestHex)) throw new Error(`${what}.bodyDigestHex: invalid`);
  if ((requestId === null) !== (bodyDigestHex === null)) throw new Error(`${what}: partial descriptor`);
  if (state === 'acknowledged' && requestId === null) throw new Error(`${what}: acknowledged without descriptor`);
  return { state, requestId, bodyDigestHex };
}

export function parseActivationJournalRecord(value: unknown): ActivationJournalRecord {
  const fields = requireExactObject(value as JsonValue, JOURNAL_KEYS, 'activation journal');
  if (fields.id !== ACTIVATION_JOURNAL_ID) throw new Error('activation journal.id: invalid');
  const schemaVersion = requireIntegerField(fields.schemaVersion, 'activation journal.schemaVersion');
  if (schemaVersion !== ACTIVATION_JOURNAL_SCHEMA_VERSION) {
    throw new Error('activation journal: unsupported schemaVersion');
  }
  const activationId = requireStringField(fields.activationId, 'activation journal.activationId');
  const phaseRaw = fields.phase;
  if (typeof phaseRaw !== 'string' || !(ACTIVATION_PHASES as readonly string[]).includes(phaseRaw)) {
    throw new Error('activation journal.phase: invalid');
  }
  const phase = phaseRaw as ActivationPhase;
  const createdAtMs = requireIntegerField(fields.createdAtMs, 'activation journal.createdAtMs');
  if (createdAtMs < 0) throw new Error('activation journal.createdAtMs: negative');
  const previous = fields.previous === null ? null : parseSide(fields.previous, 'activation journal.previous');
  const target = parseSide(fields.target, 'activation journal.target');
  const removeRuleIds = parseRuleIdList(fields.removeRuleIds, 'activation journal.removeRuleIds');
  const addRuleIds = parseRuleIdList(fields.addRuleIds, 'activation journal.addRuleIds');
  const changedGroups = parseChangedGroups(fields.changedGroups, 'activation journal.changedGroups');
  const acknowledgement = parseAcknowledgement(fields.acknowledgement, 'activation journal.acknowledgement');
  const failureCode = optionalString(fields.failureCode, 'activation journal.failureCode');
  return {
    id: ACTIVATION_JOURNAL_ID,
    schemaVersion: ACTIVATION_JOURNAL_SCHEMA_VERSION,
    activationId,
    phase,
    createdAtMs,
    previous,
    target,
    removeRuleIds,
    addRuleIds,
    changedGroups,
    acknowledgement,
    failureCode,
  };
}

const JOURNAL_STORE = 'activationJournal';
const SNAPSHOT_STORE = 'ruleSnapshots';

export type JournalReadResult =
  | { status: 'none' }
  | { status: 'ok'; record: ActivationJournalRecord }
  | { status: 'corrupt' };

export async function readActivationJournal(db: IDBDatabase): Promise<JournalReadResult> {
  const raw = await readStoreRecord<unknown>(db, JOURNAL_STORE, ACTIVATION_JOURNAL_ID);
  if (raw === undefined) return { status: 'none' };
  try {
    return { status: 'ok', record: parseActivationJournalRecord(raw) };
  } catch {
    return { status: 'corrupt' };
  }
}

export async function writeActivationJournal(db: IDBDatabase, record: ActivationJournalRecord): Promise<void> {
  await writeStoreRecord(db, JOURNAL_STORE, record);
}

export async function clearActivationJournal(db: IDBDatabase): Promise<void> {
  await deleteStoreRecord(db, JOURNAL_STORE, ACTIVATION_JOURNAL_ID);
}

export function putJournalInTransaction(transaction: IDBTransaction, record: ActivationJournalRecord): Promise<void> {
  return requestToPromise(transaction.objectStore(JOURNAL_STORE).put(record)).then(() => undefined);
}

export function deleteJournalInTransaction(transaction: IDBTransaction): Promise<void> {
  return requestToPromise(transaction.objectStore(JOURNAL_STORE).delete(ACTIVATION_JOURNAL_ID));
}

export type RuleSnapshotSlot = 'active' | 'previous' | 'orphaned';

export type RuleSnapshotReadResult =
  | { status: 'ok'; snapshot: RuleSnapshot }
  | { status: 'none' }
  | { status: 'corrupt' };

export async function readRuleSnapshot(db: IDBDatabase, slot: RuleSnapshotSlot): Promise<RuleSnapshotReadResult> {
  const raw = await readStoreRecord<unknown>(db, SNAPSHOT_STORE, slot);
  if (raw === undefined) return { status: 'none' };
  try {
    const fields = requireExactObject(raw as JsonValue, ['id', 'snapshot'], 'rule snapshot record');
    if (fields.id !== slot) throw new Error('rule snapshot record: slot mismatch');
    return { status: 'ok', snapshot: parseRuleSnapshot(fields.snapshot) };
  } catch {
    return { status: 'corrupt' };
  }
}

export async function writeRuleSnapshot(db: IDBDatabase, slot: RuleSnapshotSlot, snapshot: RuleSnapshot): Promise<void> {
  await writeStoreRecord(db, SNAPSHOT_STORE, { id: slot, snapshot });
}

export function putSnapshotInTransaction(
  transaction: IDBTransaction,
  slot: RuleSnapshotSlot,
  snapshot: RuleSnapshot,
): Promise<void> {
  return requestToPromise(transaction.objectStore(SNAPSHOT_STORE).put({ id: slot, snapshot })).then(() => undefined);
}

export function deleteSnapshotInTransaction(transaction: IDBTransaction, slot: RuleSnapshotSlot): Promise<void> {
  return requestToPromise(transaction.objectStore(SNAPSHOT_STORE).delete(slot));
}

export interface ActiveRuleState {
  activationId: string;
  compilerVersion: number;
  family: BrowserFamily;
  policyEpoch: string | null;
  revision: string | null;
  datasetVersion: string | null;
  categoryToggles: CategoryToggles | null;
  digestHex: string;
  ruleCount: number;
  groupCounts: Record<RuleGroupId, number>;
  activatedAtMs: number;
}

const ACTIVE_STATE_KEYS = [
  'activationId',
  'compilerVersion',
  'family',
  'policyEpoch',
  'revision',
  'datasetVersion',
  'categoryToggles',
  'digestHex',
  'ruleCount',
  'groupCounts',
  'activatedAtMs',
] as const;

export function parseActiveRuleState(value: unknown): ActiveRuleState | null {
  try {
    const fields = requireExactObject(value as JsonValue, ACTIVE_STATE_KEYS, 'active rule state');
    const family = fields.family;
    if (family !== 'chromium' && family !== 'firefox') throw new Error('family');
    const compilerVersion = requireIntegerField(fields.compilerVersion, 'active rule state.compilerVersion');
    if (compilerVersion < 1) throw new Error('compilerVersion');
    const digestHex = requireStringField(fields.digestHex, 'active rule state.digestHex');
    if (!SHA256_HEX_RE.test(digestHex)) throw new Error('digest is not a SHA-256 hex');
    const ruleCount = requireIntegerField(fields.ruleCount, 'active rule state.ruleCount');
    if (ruleCount < 0) throw new Error('ruleCount is negative');
    const activatedAtMs = requireIntegerField(fields.activatedAtMs, 'active rule state.activatedAtMs');
    if (activatedAtMs < 0) throw new Error('activatedAtMs is negative');
    return {
      activationId: requireStringField(fields.activationId, 'active rule state.activationId'),
      compilerVersion,
      family,
      policyEpoch: optionalString(fields.policyEpoch, 'active rule state.policyEpoch'),
      revision: optionalString(fields.revision, 'active rule state.revision'),
      datasetVersion: optionalString(fields.datasetVersion, 'active rule state.datasetVersion'),
      categoryToggles: parseToggles(fields.categoryToggles, 'active rule state.categoryToggles'),
      digestHex,
      ruleCount,
      groupCounts: parseGroupCounts(fields.groupCounts, 'active rule state.groupCounts'),
      activatedAtMs,
    };
  } catch {
    return null;
  }
}
