import type { CategoryToggles } from '../crypto/policy.ts';
import type { BrowserFamily } from '../config.ts';
import {
  applyHostAccessConsequences,
  DATASET_FRESHNESS_VALUES,
  DEVICE_AUTHORIZATION_VALUES,
  ENFORCEMENT_SELF_TEST_VALUES,
  ENFORCEMENT_VALUES,
  POLICY_FRESHNESS_VALUES,
  privateWindowCoverageFromAccess,
  TELEMETRY_VALUES,
  type DatasetFreshness,
  type DeviceAuthorization,
  type Enforcement,
  type EnforcementSelfTest,
  type HostAccess,
  type PolicyFreshness,
  type StatusDimensions,
  type Telemetry,
} from './dimensions.ts';
import { deriveSummary, type SummaryLabel } from './deriveSummary.ts';

export type PresenceState = 'active_recently_seen' | 'not_recently_connected' | 'unknown';
const PRESENCE_VALUES: readonly PresenceState[] = ['active_recently_seen', 'not_recently_connected', 'unknown'];

// Everything the storage layer keeps across restarts. Host access and block-page availability
// are live checks and are not stored here.
export interface StoredStatus {
  enforcement: Enforcement;
  policyFreshness: PolicyFreshness;
  deviceAuthorization: DeviceAuthorization;
  enforcementSelfTest: EnforcementSelfTest;
  enforcementSelfTestAtMs: number | null;
  datasetFreshness: DatasetFreshness;
  telemetry: Telemetry;
  presence: PresenceState;
  policyRevision: string | null;
  datasetVersion: string | null;
  lastSyncAtServerMs: number | null;
  categoryToggles: CategoryToggles | null;
}

export const INITIAL_STORED_STATUS: StoredStatus = Object.freeze({
  enforcement: 'unknown',
  policyFreshness: 'unknown',
  deviceAuthorization: 'unpaired',
  enforcementSelfTest: 'unknown',
  enforcementSelfTestAtMs: null,
  datasetFreshness: 'unknown',
  telemetry: 'consent_disabled',
  presence: 'unknown',
  policyRevision: null,
  datasetVersion: null,
  lastSyncAtServerMs: null,
  categoryToggles: null,
});

function pick<T extends string>(values: readonly T[], raw: unknown): T | null {
  return typeof raw === 'string' && (values as readonly string[]).includes(raw) ? (raw as T) : null;
}

function parseCategoryToggles(raw: unknown): CategoryToggles | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.adult !== 'boolean' || typeof value.gambling !== 'boolean' || typeof value.social !== 'boolean') {
    return null;
  }
  return { adult: value.adult, gambling: value.gambling, social: value.social };
}

export function sanitizeStoredStatus(raw: unknown): StoredStatus {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ...INITIAL_STORED_STATUS };
  const value = raw as Record<string, unknown>;
  return {
    enforcement: pick(ENFORCEMENT_VALUES, value.enforcement) ?? INITIAL_STORED_STATUS.enforcement,
    policyFreshness: pick(POLICY_FRESHNESS_VALUES, value.policyFreshness) ?? INITIAL_STORED_STATUS.policyFreshness,
    deviceAuthorization:
      pick(DEVICE_AUTHORIZATION_VALUES, value.deviceAuthorization) ?? INITIAL_STORED_STATUS.deviceAuthorization,
    enforcementSelfTest:
      pick(ENFORCEMENT_SELF_TEST_VALUES, value.enforcementSelfTest) ?? INITIAL_STORED_STATUS.enforcementSelfTest,
    enforcementSelfTestAtMs:
      typeof value.enforcementSelfTestAtMs === 'number' &&
      Number.isFinite(value.enforcementSelfTestAtMs) &&
      value.enforcementSelfTestAtMs >= 0
        ? value.enforcementSelfTestAtMs
        : null,
    datasetFreshness: pick(DATASET_FRESHNESS_VALUES, value.datasetFreshness) ?? INITIAL_STORED_STATUS.datasetFreshness,
    telemetry: pick(TELEMETRY_VALUES, value.telemetry) ?? INITIAL_STORED_STATUS.telemetry,
    presence: pick(PRESENCE_VALUES, value.presence) ?? INITIAL_STORED_STATUS.presence,
    policyRevision: typeof value.policyRevision === 'string' && value.policyRevision.length > 0 ? value.policyRevision : null,
    datasetVersion: typeof value.datasetVersion === 'string' && value.datasetVersion.length > 0 ? value.datasetVersion : null,
    lastSyncAtServerMs:
      typeof value.lastSyncAtServerMs === 'number' && Number.isFinite(value.lastSyncAtServerMs)
        ? value.lastSyncAtServerMs
        : null,
    categoryToggles: parseCategoryToggles(value.categoryToggles),
  };
}

export interface PendingUnpair {
  requestId: string;
  requestedAtLocalMs: number;
}

export function parsePendingUnpair(raw: unknown): PendingUnpair | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.requestId !== 'string' || value.requestId.length === 0) return null;
  if (
    typeof value.requestedAtLocalMs !== 'number' ||
    !Number.isFinite(value.requestedAtLocalMs) ||
    value.requestedAtLocalMs < 0
  ) {
    return null;
  }
  return { requestId: value.requestId, requestedAtLocalMs: value.requestedAtLocalMs };
}

export interface StatusSnapshot {
  summary: SummaryLabel;
  dimensions: StatusDimensions;
  policyRevision: string | null;
  datasetVersion: string | null;
  lastSyncAtServerMs: number | null;
  presence: PresenceState;
  categoryToggles: CategoryToggles | null;
  pendingUnpair: PendingUnpair | null;
  privateWindowAccessEnabled: boolean | null;
  browserFamily: BrowserFamily;
  extensionVersion: string;
}

export interface StatusSnapshotInput {
  stored: StoredStatus;
  hostAccess: HostAccess;
  browserFamily: BrowserFamily;
  extensionVersion: string;
  pendingUnpair?: PendingUnpair | null;
  privateWindowAccessEnabled?: boolean | null;
}

// Plan §4.7: a failed canary reports enforcement unavailable; an incomplete health control
// (unknown) can never claim stored enforcement.
function enforcementForReport(stored: StoredStatus): Enforcement {
  if (stored.enforcementSelfTest === 'failed') return 'unavailable';
  if (stored.enforcementSelfTest === 'unknown') return 'unknown';
  return stored.enforcement;
}

export function composeStatusSnapshot(input: StatusSnapshotInput): StatusSnapshot {
  const dimensions = applyHostAccessConsequences({
    enforcement: enforcementForReport(input.stored),
    policyFreshness: input.stored.policyFreshness,
    deviceAuthorization: input.stored.deviceAuthorization,
    hostAccess: input.hostAccess,
    privateWindowCoverage: privateWindowCoverageFromAccess(input.privateWindowAccessEnabled ?? null),
    blockPage: input.hostAccess === 'all_sites' ? 'redirect_available' : 'unavailable',
    enforcementSelfTest: input.stored.enforcementSelfTest,
    datasetFreshness: input.stored.datasetFreshness,
    telemetry: input.stored.telemetry,
  });
  return {
    summary: deriveSummary(dimensions),
    dimensions,
    policyRevision: input.stored.policyRevision,
    datasetVersion: input.stored.datasetVersion,
    lastSyncAtServerMs: input.stored.lastSyncAtServerMs,
    presence: input.stored.presence,
    categoryToggles: input.stored.categoryToggles,
    pendingUnpair: input.pendingUnpair ?? null,
    privateWindowAccessEnabled: input.privateWindowAccessEnabled ?? null,
    browserFamily: input.browserFamily,
    extensionVersion: input.extensionVersion,
  };
}
