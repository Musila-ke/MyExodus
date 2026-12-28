// Shared DNR rule model: canonical form, SHA-256 digest, grouped snapshots and deltas.
import type { BrowserFamily } from '../config.ts';
import type { JsonValue } from '../crypto/json.ts';
import { canonicalize } from '../crypto/jcs.ts';
import { bytesToHex, sha256, utf8Encode } from '../crypto/encoding.ts';
import {
  requireArrayField,
  requireExactObject,
  requireIntegerField,
  requireStringField,
  SHA256_HEX_RE,
} from '../crypto/schema.ts';
import { DnrCompileError } from './ruleErrors.ts';
import { DNR_COMPILER_VERSION, RULE_GROUP_IDS, groupIdForRuleId, isOwnedRuleId, type RuleGroupId } from './ruleIds.ts';

export interface DnrRedirect {
  extensionPath?: string;
  url?: string;
}

export interface DnrAction {
  type: 'redirect' | 'block' | 'allow';
  redirect?: DnrRedirect;
}

export interface DnrCondition {
  requestDomains: string[];
  resourceTypes: string[];
  urlFilter?: string;
}

export interface DnrRule {
  id: number;
  priority: number;
  action: DnrAction;
  condition: DnrCondition;
}

// Plan §4.3 / Rev 2.1 §3: per-target explicit resourceTypes arrays. Never an unsupported enum.
export const CHROMIUM_RESOURCE_TYPES: readonly string[] = Object.freeze([
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
]);

export const FIREFOX_RESOURCE_TYPES: readonly string[] = Object.freeze([
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'other',
  'beacon',
  'imageset',
  'json',
  'object_subrequest',
  'speculative',
  'web_manifest',
  'xml_dtd',
  'xslt',
]);

export function resourceTypesForFamily(family: BrowserFamily): readonly string[] {
  if (family === 'chromium') return CHROMIUM_RESOURCE_TYPES;
  if (family === 'firefox') return FIREFOX_RESOURCE_TYPES;
  throw new DnrCompileError('rule_invalid');
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new DnrCompileError('rule_invalid');
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) throw new DnrCompileError('rule_invalid');
    list.push(item);
  }
  return list.sort();
}

export function canonicalizeDnrRule(rule: DnrRule): DnrRule {
  if (rule === null || typeof rule !== 'object') throw new DnrCompileError('rule_invalid');
  const { id, priority, action, condition } = rule;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new DnrCompileError('rule_invalid');
  if (typeof priority !== 'number' || !Number.isSafeInteger(priority) || priority < 0) {
    throw new DnrCompileError('rule_invalid');
  }
  if (action === null || typeof action !== 'object') throw new DnrCompileError('rule_invalid');
  if (action.type !== 'redirect' && action.type !== 'block' && action.type !== 'allow') {
    throw new DnrCompileError('rule_invalid');
  }
  let normalizedAction: DnrAction;
  if (action.type === 'redirect') {
    const redirect = action.redirect;
    if (redirect === null || typeof redirect !== 'object') throw new DnrCompileError('rule_invalid');
    if (typeof redirect.extensionPath === 'string' && redirect.extensionPath.length > 0) {
      normalizedAction = { type: 'redirect', redirect: { extensionPath: redirect.extensionPath } };
    } else if (typeof redirect.url === 'string' && redirect.url.length > 0) {
      normalizedAction = { type: 'redirect', redirect: { url: redirect.url } };
    } else {
      throw new DnrCompileError('rule_invalid');
    }
  } else {
    if (action.redirect !== undefined && action.redirect !== null) throw new DnrCompileError('rule_invalid');
    normalizedAction = { type: action.type };
  }
  if (condition === null || typeof condition !== 'object') throw new DnrCompileError('rule_invalid');
  const normalizedCondition: DnrCondition = {
    requestDomains: normalizeStringList(condition.requestDomains),
    resourceTypes: normalizeStringList(condition.resourceTypes),
  };
  if (condition.urlFilter !== undefined && condition.urlFilter !== null) {
    if (typeof condition.urlFilter !== 'string' || condition.urlFilter.length === 0) {
      throw new DnrCompileError('rule_invalid');
    }
    normalizedCondition.urlFilter = condition.urlFilter;
  }
  return { id, priority, action: normalizedAction, condition: normalizedCondition };
}

function dnrRuleToJson(rule: DnrRule): JsonValue {
  const condition: { [key: string]: JsonValue } = {
    requestDomains: [...rule.condition.requestDomains],
    resourceTypes: [...rule.condition.resourceTypes],
  };
  if (rule.condition.urlFilter !== undefined) condition.urlFilter = rule.condition.urlFilter;
  const action: { [key: string]: JsonValue } = { type: rule.action.type };
  const redirect = rule.action.redirect;
  if (redirect !== undefined) {
    action.redirect =
      redirect.extensionPath !== undefined
        ? { extensionPath: redirect.extensionPath }
        : { url: redirect.url as string };
  }
  return { id: rule.id, priority: rule.priority, action, condition };
}

export function canonicalRulesText(rules: readonly DnrRule[]): string {
  const canonical = rules.map((rule) => canonicalizeDnrRule(rule)).sort((a, b) => a.id - b.id);
  return canonicalize(canonical.map(dnrRuleToJson));
}

export async function canonicalRuleDigestHex(rules: readonly DnrRule[]): Promise<string> {
  return bytesToHex(await sha256(utf8Encode(canonicalRulesText(rules))));
}

// Browser getDynamicRules() readback: Firefox returns unset optional fields as null, Chromium
// may add fields we never set. Pick the canonical supported fields and reject anything invalid.
export function normalizeReturnedDnrRule(raw: unknown): DnrRule {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('raw');
    const value = raw as Record<string, unknown>;
    const actionRaw = value.action;
    if (actionRaw === null || typeof actionRaw !== 'object' || Array.isArray(actionRaw)) throw new Error('action');
    const actionFields = actionRaw as Record<string, unknown>;
    const type = actionFields.type;
    if (type !== 'redirect' && type !== 'block' && type !== 'allow') throw new Error('action.type');
    let action: DnrAction;
    if (type === 'redirect') {
      const redirectRaw = actionFields.redirect;
      if (redirectRaw === null || typeof redirectRaw !== 'object' || Array.isArray(redirectRaw)) {
        throw new Error('action.redirect');
      }
      const redirectFields = redirectRaw as Record<string, unknown>;
      if (typeof redirectFields.extensionPath === 'string' && redirectFields.extensionPath.length > 0) {
        action = { type: 'redirect', redirect: { extensionPath: redirectFields.extensionPath } };
      } else if (typeof redirectFields.url === 'string' && redirectFields.url.length > 0) {
        action = { type: 'redirect', redirect: { url: redirectFields.url } };
      } else {
        throw new Error('action.redirect target');
      }
    } else {
      if (actionFields.redirect !== undefined && actionFields.redirect !== null) {
        throw new Error('action.redirect on non-redirect');
      }
      action = { type };
    }
    const conditionRaw = value.condition;
    if (conditionRaw === null || typeof conditionRaw !== 'object' || Array.isArray(conditionRaw)) {
      throw new Error('condition');
    }
    const conditionFields = conditionRaw as Record<string, unknown>;
    const requestDomains = strictStringArray(conditionFields.requestDomains);
    const resourceTypes = strictStringArray(conditionFields.resourceTypes);
    const condition: DnrCondition = { requestDomains, resourceTypes };
    if (conditionFields.urlFilter !== undefined && conditionFields.urlFilter !== null) {
      if (typeof conditionFields.urlFilter !== 'string' || conditionFields.urlFilter.length === 0) {
        throw new Error('condition.urlFilter');
      }
      condition.urlFilter = conditionFields.urlFilter;
    }
    return canonicalizeDnrRule({
      id: value.id as number,
      priority: value.priority as number,
      action,
      condition,
    });
  } catch (error) {
    if (error instanceof DnrCompileError) throw error;
    throw new DnrCompileError('rule_invalid');
  }
}

function strictStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('expected string array');
  return value.map((item) => {
    if (typeof item !== 'string' || item.length === 0) throw new Error('expected string item');
    return item;
  });
}

export interface RuleSnapshot {
  schemaVersion: 1;
  compilerVersion: number;
  family: BrowserFamily;
  digestHex: string;
  ruleCount: number;
  groupCounts: Record<RuleGroupId, number>;
  groups: Record<RuleGroupId, DnrRule[]>;
}

export interface SnapshotCompileSource {
  family: BrowserFamily;
  digestHex: string;
  rules: readonly DnrRule[];
  groupCounts: Record<RuleGroupId, number>;
}

function emptyGroupCounts(): Record<RuleGroupId, number> {
  const counts = {} as Record<RuleGroupId, number>;
  for (const groupId of RULE_GROUP_IDS) counts[groupId] = 0;
  return counts;
}

function emptyGroups(): Record<RuleGroupId, DnrRule[]> {
  const groups = {} as Record<RuleGroupId, DnrRule[]>;
  for (const groupId of RULE_GROUP_IDS) groups[groupId] = [];
  return groups;
}

function assertFamily(family: BrowserFamily): void {
  if (family !== 'chromium' && family !== 'firefox') throw new DnrCompileError('rule_invalid');
}

function groupRules(rules: DnrRule[]): {
  groups: Record<RuleGroupId, DnrRule[]>;
  groupCounts: Record<RuleGroupId, number>;
} {
  const groups = emptyGroups();
  const groupCounts = emptyGroupCounts();
  for (const rule of rules) {
    const groupId = groupIdForRuleId(rule.id);
    if (groupId === null) throw new DnrCompileError('rule_invalid');
    groups[groupId].push(rule);
    groupCounts[groupId] += 1;
  }
  return { groups, groupCounts };
}

export async function snapshotFromCompile(source: SnapshotCompileSource): Promise<RuleSnapshot> {
  assertFamily(source.family);
  const canonical: DnrRule[] = [];
  const seen = new Set<number>();
  for (const rule of source.rules) {
    const normalized = canonicalizeDnrRule(rule);
    if (seen.has(normalized.id)) throw new DnrCompileError('rule_id_conflict');
    seen.add(normalized.id);
    canonical.push(normalized);
  }
  canonical.sort((a, b) => a.id - b.id);
  const { groups, groupCounts } = groupRules(canonical);
  for (const groupId of RULE_GROUP_IDS) {
    if (groupCounts[groupId] !== source.groupCounts?.[groupId]) throw new DnrCompileError('rule_invalid');
  }
  const digestHex = await canonicalRuleDigestHex(canonical);
  if (digestHex !== source.digestHex) throw new DnrCompileError('rule_invalid');
  return {
    schemaVersion: 1,
    compilerVersion: DNR_COMPILER_VERSION,
    family: source.family,
    digestHex,
    ruleCount: canonical.length,
    groupCounts,
    groups,
  };
}

export async function snapshotFromObserved(family: BrowserFamily, rules: readonly DnrRule[]): Promise<RuleSnapshot> {
  assertFamily(family);
  const owned: DnrRule[] = [];
  const seen = new Set<number>();
  for (const rule of rules) {
    const normalized = canonicalizeDnrRule(rule);
    if (!isOwnedRuleId(normalized.id)) continue;
    if (seen.has(normalized.id)) throw new DnrCompileError('rule_invalid');
    seen.add(normalized.id);
    owned.push(normalized);
  }
  owned.sort((a, b) => a.id - b.id);
  const { groups, groupCounts } = groupRules(owned);
  const digestHex = await canonicalRuleDigestHex(owned);
  return {
    schemaVersion: 1,
    compilerVersion: DNR_COMPILER_VERSION,
    family,
    digestHex,
    ruleCount: owned.length,
    groupCounts,
    groups,
  };
}

const SNAPSHOT_KEYS = [
  'schemaVersion',
  'compilerVersion',
  'family',
  'digestHex',
  'ruleCount',
  'groupCounts',
  'groups',
] as const;

export function parseRuleSnapshot(value: unknown): RuleSnapshot {
  const fields = requireExactObject(value as JsonValue, SNAPSHOT_KEYS, 'rule snapshot');
  const schemaVersion = requireIntegerField(fields.schemaVersion, 'rule snapshot.schemaVersion');
  if (schemaVersion !== 1) throw new Error('rule snapshot: unsupported schemaVersion');
  const compilerVersion = requireIntegerField(fields.compilerVersion, 'rule snapshot.compilerVersion');
  if (compilerVersion < 1) throw new Error('rule snapshot.compilerVersion: expected positive integer');
  const family = fields.family;
  if (family !== 'chromium' && family !== 'firefox') throw new Error('rule snapshot.family: unsupported');
  const digestHex = requireStringField(fields.digestHex, 'rule snapshot.digestHex');
  if (!SHA256_HEX_RE.test(digestHex)) throw new Error('rule snapshot.digestHex: invalid');
  const ruleCount = requireIntegerField(fields.ruleCount, 'rule snapshot.ruleCount');
  if (ruleCount < 0) throw new Error('rule snapshot.ruleCount: negative');
  const countFields = requireExactObject(fields.groupCounts, RULE_GROUP_IDS, 'rule snapshot.groupCounts');
  const groupFields = requireExactObject(fields.groups, RULE_GROUP_IDS, 'rule snapshot.groups');
  const groups = emptyGroups();
  const groupCounts = emptyGroupCounts();
  const seenIds = new Set<number>();
  let total = 0;
  for (const groupId of RULE_GROUP_IDS) {
    const count = requireIntegerField(countFields[groupId], `rule snapshot.groupCounts.${groupId}`);
    if (count < 0) throw new Error(`rule snapshot.groupCounts.${groupId}: negative`);
    const rawRules = requireArrayField(groupFields[groupId], `rule snapshot.groups.${groupId}`);
    const rules = rawRules.map((item) => normalizeReturnedDnrRule(item));
    if (rules.length !== count) throw new Error(`rule snapshot.groups.${groupId}: count mismatch`);
    for (const rule of rules) {
      if (groupIdForRuleId(rule.id) !== groupId) {
        throw new Error(`rule snapshot.groups.${groupId}: rule id in wrong group`);
      }
      if (seenIds.has(rule.id)) throw new Error('rule snapshot: duplicate rule id');
      seenIds.add(rule.id);
    }
    rules.sort((a, b) => a.id - b.id);
    groups[groupId] = rules;
    groupCounts[groupId] = count;
    total += count;
  }
  if (total !== ruleCount) throw new Error('rule snapshot: ruleCount mismatch');
  return {
    schemaVersion: 1,
    compilerVersion,
    family,
    digestHex,
    ruleCount,
    groupCounts,
    groups,
  };
}

export function snapshotRulesSorted(snapshot: RuleSnapshot): DnrRule[] {
  const all: DnrRule[] = [];
  for (const groupId of RULE_GROUP_IDS) {
    for (const rule of snapshot.groups[groupId]) all.push(rule);
  }
  return all.sort((a, b) => a.id - b.id);
}

export function snapshotRuleIds(snapshot: RuleSnapshot): number[] {
  return snapshotRulesSorted(snapshot).map((rule) => rule.id);
}

export async function ruleSnapshotDigestHex(snapshot: RuleSnapshot): Promise<string> {
  return canonicalRuleDigestHex(snapshotRulesSorted(snapshot));
}

export interface SnapshotGroupDelta {
  changedGroups: RuleGroupId[];
  removeRuleIds: number[];
  addRuleIds: number[];
}

export function computeSnapshotDelta(previous: RuleSnapshot | null, target: RuleSnapshot): SnapshotGroupDelta {
  const changedGroups: RuleGroupId[] = [];
  const removeRuleIds: number[] = [];
  const addRuleIds: number[] = [];
  for (const groupId of RULE_GROUP_IDS) {
    const previousRules = previous ? previous.groups[groupId] : [];
    const targetRules = target.groups[groupId];
    if (canonicalRulesText(previousRules) === canonicalRulesText(targetRules)) continue;
    changedGroups.push(groupId);
    for (const rule of previousRules) removeRuleIds.push(rule.id);
    for (const rule of targetRules) addRuleIds.push(rule.id);
  }
  removeRuleIds.sort((a, b) => a - b);
  addRuleIds.sort((a, b) => a - b);
  return { changedGroups, removeRuleIds, addRuleIds };
}
