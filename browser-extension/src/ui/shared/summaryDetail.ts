// Summary detail copy shared by the popup and options pages (plan §4.7 / FR-26).
// Branch order mirrors deriveSummary's definite-failure order so the detail always
// explains the same cause the summary label was derived from.
import type { StatusSnapshot } from '../../core/status/snapshot.ts';

export type SummaryDetailPlace = 'popup' | 'options';

export function summaryDetail(snapshot: StatusSnapshot, place: SummaryDetailPlace): string {
  const dims = snapshot.dimensions;
  if (snapshot.summary === 'protected') return 'Blocking is active on this browser.';
  if (dims.hostAccess !== 'all_sites') {
    return place === 'popup'
      ? 'Site access is not granted for all sites. Grant it in settings to turn blocking on.'
      : 'Site access is not granted for all sites. Grant it below to turn blocking on.';
  }
  if (dims.deviceAuthorization === 'revoked') {
    return 'This browser was removed from your account. Pair it again to turn blocking back on.';
  }
  if (dims.deviceAuthorization === 'recovery_required') {
    return 'This browser needs pairing again. Use Pair browser to pair it again.';
  }
  if (dims.deviceAuthorization === 'disconnected') {
    return 'This browser is disconnected from your account. Open settings for details.';
  }
  if (dims.deviceAuthorization !== 'paired') {
    return 'This browser is not paired yet. Use Pair browser to start.';
  }
  if (dims.enforcement === 'unavailable') {
    return place === 'popup'
      ? 'The browser is not applying MyExodus rules right now. Open settings for details.'
      : 'The browser is not applying MyExodus rules right now.';
  }
  if (dims.enforcement === 'partial') {
    return place === 'popup'
      ? 'Protection is only partly active. Open settings for details.'
      : 'Protection is only partly active.';
  }
  if (dims.enforcementSelfTest === 'failed') {
    return place === 'popup'
      ? 'The protection self-test failed. Open settings for details.'
      : 'The protection self-test failed.';
  }
  if (dims.privateWindowCoverage === 'not_covered') {
    return 'Private windows are not covered. Allow MyExodus in private windows in your browser settings.';
  }
  if (dims.datasetFreshness === 'update_available') return 'A newer site list is waiting to be applied.';
  if (dims.datasetFreshness === 'stale' || dims.datasetFreshness === 'invalid') {
    return place === 'popup' ? 'The site list needs attention. Open settings for details.' : 'The site list needs attention.';
  }
  if (dims.policyFreshness === 'stale') {
    return place === 'popup'
      ? 'The policy is out of date. Sync to refresh it.'
      : 'The policy on this browser is out of date and needs a sync.';
  }
  return 'MyExodus cannot confirm protection yet.';
}
