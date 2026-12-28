// Independent protection state dimensions (plan §4.7 as amended by Revision 2.1 §2.6 and Revision 2.2 §2.5).

export const ENFORCEMENT_VALUES = ['active', 'partial', 'unavailable', 'unknown'] as const;
export type Enforcement = (typeof ENFORCEMENT_VALUES)[number];

export const POLICY_FRESHNESS_VALUES = ['current', 'stale', 'unknown'] as const;
export type PolicyFreshness = (typeof POLICY_FRESHNESS_VALUES)[number];

export const DEVICE_AUTHORIZATION_VALUES = ['paired', 'disconnected', 'revoked', 'unpaired', 'recovery_required'] as const;
export type DeviceAuthorization = (typeof DEVICE_AUTHORIZATION_VALUES)[number];

export const HOST_ACCESS_VALUES = ['all_sites', 'restricted', 'missing', 'unknown'] as const;
export type HostAccess = (typeof HOST_ACCESS_VALUES)[number];

// Revision 2.2 §2.1/§2.5: private windows are covered while the user enables the browser's own toggle.
export const PRIVATE_WINDOW_COVERAGE_VALUES = ['covered', 'not_covered', 'unknown'] as const;
export type PrivateWindowCoverage = (typeof PRIVATE_WINDOW_COVERAGE_VALUES)[number];

export function privateWindowCoverageFromAccess(enabled: boolean | null): PrivateWindowCoverage {
  if (enabled === true) return 'covered';
  if (enabled === false) return 'not_covered';
  return 'unknown';
}

// Revision 2.1 §2.6: no native_block_fallback value — with host access absent no DNR rule applies.
export const BLOCK_PAGE_VALUES = ['redirect_available', 'unavailable'] as const;
export type BlockPage = (typeof BLOCK_PAGE_VALUES)[number];

export const ENFORCEMENT_SELF_TEST_VALUES = ['passed', 'failed', 'unknown'] as const;
export type EnforcementSelfTest = (typeof ENFORCEMENT_SELF_TEST_VALUES)[number];

// Plan §4.7/§4.8.1: `protected` requires a passed canary within the preceding six hours.
export const ENFORCEMENT_SELF_TEST_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export const DATASET_FRESHNESS_VALUES = ['current', 'update_available', 'stale', 'invalid', 'unknown'] as const;
export type DatasetFreshness = (typeof DATASET_FRESHNESS_VALUES)[number];

export const TELEMETRY_VALUES = ['enabled_healthy', 'delayed', 'degraded', 'consent_disabled'] as const;
export type Telemetry = (typeof TELEMETRY_VALUES)[number];

export interface StatusDimensions {
  enforcement: Enforcement;
  policyFreshness: PolicyFreshness;
  deviceAuthorization: DeviceAuthorization;
  hostAccess: HostAccess;
  privateWindowCoverage: PrivateWindowCoverage;
  blockPage: BlockPage;
  enforcementSelfTest: EnforcementSelfTest;
  datasetFreshness: DatasetFreshness;
  telemetry: Telemetry;
}

// Revision 2.1 §2.4/§2.6: unless host access is positively verified, no MyExodus DNR rule applies —
// the block page is unavailable and enforcement is unavailable regardless of stored state.
export function applyHostAccessConsequences(dimensions: StatusDimensions): StatusDimensions {
  if (dimensions.hostAccess === 'all_sites') return dimensions;
  return { ...dimensions, blockPage: 'unavailable', enforcement: 'unavailable' };
}
