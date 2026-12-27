// Summary label derived from independent dimensions only (plan §4.7, §8.11; Revision 2.1 §2.6).
import type { StatusDimensions } from './dimensions.ts';

export type SummaryLabel = 'protected' | 'not_protecting' | 'unknown';

export function deriveSummary(dimensions: StatusDimensions): SummaryLabel {
  const definiteFailure =
    dimensions.hostAccess !== 'all_sites' ||
    dimensions.blockPage !== 'redirect_available' ||
    dimensions.deviceAuthorization !== 'paired' ||
    dimensions.enforcement === 'unavailable' ||
    dimensions.enforcement === 'partial' ||
    dimensions.enforcementSelfTest === 'failed' ||
    (dimensions.datasetFreshness !== 'current' && dimensions.datasetFreshness !== 'unknown') ||
    dimensions.policyFreshness === 'stale';
  if (definiteFailure) return 'not_protecting';

  const protectedNow =
    dimensions.enforcement === 'active' &&
    dimensions.policyFreshness === 'current' &&
    dimensions.enforcementSelfTest === 'passed' &&
    dimensions.datasetFreshness === 'current';
  return protectedNow ? 'protected' : 'unknown';
}
