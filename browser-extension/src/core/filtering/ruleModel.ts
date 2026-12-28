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

export interface DnrQueryParam {
  key: string;
  value: string;
}

export interface DnrQueryTransform {
  addOrReplaceParams: DnrQueryParam[];
}

export interface DnrRedirectTransform {
  host?: string;
  queryTransform?: DnrQueryTransform;
}

export interface DnrRedirect {
  extensionPath?: string;
  url?: string;
  transform?: DnrRedirectTransform;
}

export interface DnrHeaderOperation {
  header: string;
  operation: 'append' | 'set' | 'remove';
  value?: string;
}

export interface DnrAction {
  type: 'redirect' | 'block' | 'allow' | 'modifyHeaders';
  redirect?: DnrRedirect;
  requestHeaders?: DnrHeaderOperation[];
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

function normalizeRedirectTransform(raw: unknown): DnrRedirectTransform {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new DnrCompileError('rule_invalid');
  const fields = raw as Record<string, unknown>;
  const hasHost = fields.host !== undefined && fields.host !== null;
  const hasQueryTransform = fields.queryTransform !== undefined && fields.queryTransform !== null;
  if (hasHost === hasQueryTransform) throw new DnrCompileError('rule_invalid');
  if (hasHost) {
    if (typeof fields.host !== 'string' || fields.host.length === 0 || /[/\s]/.test(fields.host)) {
      throw new DnrCompileError('rule_invalid');
    }
    return { host: fields.host };
  }
  const queryRaw = fields.queryTransform;
  if (queryRaw === null || typeof queryRaw !== 'object' || Array.isArray(queryRaw)) {
    throw new DnrCompileError('rule_invalid');
  }
  const query = queryRaw as Record<string, unknown>;
  if (query.removeParams !== undefined && query.removeParams !== null) throw new DnrCompileError('rule_invalid');
  const paramsRaw = query.addOrReplaceParams;
  if (!Array.isArray(paramsRaw) || paramsRaw.length === 0) throw new DnrCompileError('rule_invalid');
  const addOrReplaceParams: DnrQueryParam[] = paramsRaw.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new DnrCompileError('rule_invalid');
    const param = item as Record<string, unknown>;
    if (typeof param.key !== 'string' || param.key.length === 0) throw new DnrCompileError('rule_invalid');
    if (typeof param.value !== 'string' || param.value.length === 0) throw new DnrCompileError('rule_invalid');
    if (param.replaceOnly !== undefined && param.replaceOnly !== false) throw new DnrCompileError('rule_invalid');
    return { key: param.key, value: param.value };
  });
  return { queryTransform: { addOrReplaceParams } };
}

function normalizeHeaderOperations(raw: unknown): DnrHeaderOperation[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new DnrCompileError('rule_invalid');
  const operations: DnrHeaderOperation[] = raw.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new DnrCompileError('rule_invalid');
    const fields = item as Record<string, unknown>;
    if (typeof fields.header !== 'string' || fields.header.length === 0) throw new DnrCompileError('rule_invalid');
    const operation = fields.operation;
    if (operation !== 'append' && operation !== 'set' && operation !== 'remove') {
      throw new DnrCompileError('rule_invalid');
    }
    if (operation === 'remove') {
      if (fields.value !== undefined && fields.value !== null) throw new DnrCompileError('rule_invalid');
      return { header: fields.header, operation };
    }
    if (typeof fields.value !== 'string' || fields.value.length === 0) throw new DnrCompileError('rule_invalid');
    return { header: fields.header, operation, value: fields.value };
  });
  return operations.sort((a, b) => {
    if (a.header !== b.header) return a.header < b.header ? -1 : 1;
    if (a.operation !== b.operation) return a.operation < b.operation ? -1 : 1;
    return (a.value ?? '') < (b.value ?? '') ? -1 : (a.value ?? '') > (b.value ?? '') ? 1 : 0;
  });
}

export function canonicalizeDnrRule(rule: DnrRule): DnrRule {
  if (rule === null || typeof rule !== 'object') throw new DnrCompileError('rule_invalid');
  const { id, priority, action, condition } = rule;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new DnrCompileError('rule_invalid');
  if (typeof priority !== 'number' || !Number.isSafeInteger(priority) || priority < 0) {
    throw new DnrCompileError('rule_invalid');
  }
  if (action === null || typeof action !== 'object') throw new DnrCompileError('rule_invalid');
  if (
    action.type !== 'redirect' &&
    action.type !== 'block' &&
    action.type !== 'allow' &&
    action.type !== 'modifyHeaders'
  ) {
    throw new DnrCompileError('rule_invalid');
  }
  let normalizedAction: DnrAction;
  if (action.type === 'redirect') {
    if (action.requestHeaders !== undefined && action.requestHeaders !== null) throw new DnrCompileError('rule_invalid');
    const redirect = action.redirect;
    if (redirect === null || typeof redirect !== 'object') throw new DnrCompileError('rule_invalid');
    const hasTransform = redirect.transform !== undefined && redirect.transform !== null;
    const hasExtensionPath = typeof redirect.extensionPath === 'string' && redirect.extensionPath.length > 0;
    const hasUrl = typeof redirect.url === 'string' && redirect.url.length > 0;
    const targetCount = (hasTransform ? 1 : 0) + (hasExtensionPath ? 1 : 0) + (hasUrl ? 1 : 0);
    if (targetCount !== 1) throw new DnrCompileError('rule_invalid');
    if (hasTransform) {
      normalizedAction = { type: 'redirect', redirect: { transform: normalizeRedirectTransform(redirect.transform) } };
    } else if (hasExtensionPath) {
      normalizedAction = { type: 'redirect', redirect: { extensionPath: redirect.extensionPath as string } };
    } else {
      normalizedAction = { type: 'redirect', redirect: { url: redirect.url as string } };
    }
  } else if (action.type === 'modifyHeaders') {
    if (action.redirect !== undefined && action.redirect !== null) throw new DnrCompileError('rule_invalid');
    normalizedAction = { type: 'modifyHeaders', requestHeaders: normalizeHeaderOperations(action.requestHeaders) };
  } else {
    if (action.redirect !== undefined && action.redirect !== null) throw new DnrCompileError('rule_invalid');
    if (action.requestHeaders !== undefined && action.requestHeaders !== null) throw new DnrCompileError('rule_invalid');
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
    if (redirect.transform !== undefined) {
      const transform = redirect.transform;
      action.redirect =
        transform.host !== undefined
          ? { transform: { host: transform.host } }
          : {
              transform: {
                queryTransform: {
                  addOrReplaceParams: (transform.queryTransform?.addOrReplaceParams ?? []).map((param) => ({
                    key: param.key,
                    value: param.value,
                  })),
                },
              },
            };
    } else {
      action.redirect =
        redirect.extensionPath !== undefined
          ? { extensionPath: redirect.extensionPath }
          : { url: redirect.url as string };
    }
  }
  if (rule.action.requestHeaders !== undefined) {
    action.requestHeaders = rule.action.requestHeaders.map((operation) => ({
      header: operation.header,
      operation: operation.operation,
      ...(operation.value === undefined ? {} : { value: operation.value }),
    }));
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
    if (type !== 'redirect' && type !== 'block' && type !== 'allow' && type !== 'modifyHeaders') {
      throw new Error('action.type');
    }
    let action: DnrAction;
    if (type === 'modifyHeaders') {
      if (actionFields.redirect !== undefined && actionFields.redirect !== null) {
        throw new Error('action.redirect on modifyHeaders');
      }
      const responseHeaders = actionFields.responseHeaders;
      if (responseHeaders !== undefined && responseHeaders !== null) {
        if (!Array.isArray(responseHeaders) || responseHeaders.length > 0) throw new Error('action.responseHeaders');
      }
      action = { type: 'modifyHeaders', requestHeaders: normalizeHeaderOperations(actionFields.requestHeaders) };
    } else if (type === 'redirect') {
      if (actionFields.requestHeaders !== undefined && actionFields.requestHeaders !== null) {
        throw new Error('action.requestHeaders on redirect');
      }
      const redirectRaw = actionFields.redirect;
      if (redirectRaw === null || typeof redirectRaw !== 'object' || Array.isArray(redirectRaw)) {
        throw new Error('action.redirect');
      }
      const redirectFields = redirectRaw as Record<string, unknown>;
      const hasTransform = redirectFields.transform !== undefined && redirectFields.transform !== null;
      const hasExtensionPath =
        typeof redirectFields.extensionPath === 'string' && redirectFields.extensionPath.length > 0;
      const hasUrl = typeof redirectFields.url === 'string' && redirectFields.url.length > 0;
      const targetCount = (hasTransform ? 1 : 0) + (hasExtensionPath ? 1 : 0) + (hasUrl ? 1 : 0);
      if (targetCount !== 1) throw new Error('action.redirect target');
      if (hasTransform) {
        action = {
          type: 'redirect',
          redirect: { transform: normalizeRedirectTransform(redirectFields.transform) },
        };
      } else if (hasExtensionPath) {
        action = { type: 'redirect', redirect: { extensionPath: redirectFields.extensionPath as string } };
      } else {
        action = { type: 'redirect', redirect: { url: redirectFields.url as string } };
      }
    } else {
      if (actionFields.redirect !== undefined && actionFields.redirect !== null) {
        throw new Error('action.redirect on non-redirect');
      }
      if (actionFields.requestHeaders !== undefined && actionFields.requestHeaders !== null) {
        throw new Error('action.requestHeaders on non-modifyHeaders');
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
