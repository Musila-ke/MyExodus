import { getBrowserApi } from '../../core/browser.ts';
import {
  MESSAGE_GET_STATUS,
  MESSAGE_SYNC_NOW,
  type SyncNowReason,
  type SyncNowResult,
} from '../../core/messages.ts';
import type { SummaryLabel } from '../../core/status/deriveSummary.ts';
import type { StatusSnapshot } from '../../core/status/snapshot.ts';
import { PRIVATE_WINDOW_TEXT } from '../shared/privateWindow.ts';

const api = getBrowserApi();

const SUMMARY_TEXT: Record<SummaryLabel, string> = {
  protected: 'Protected',
  not_protecting: 'Not protecting',
  unknown: 'Unknown',
};

const SYNC_ERROR_TEXT: Record<SyncNowReason, string> = {
  synced: 'Sync complete.',
  not_paired: 'Pair this browser before syncing.',
  recovery_required: 'Sync stopped because this browser needs pairing again. Open settings to pair it.',
  revoked: 'This browser was removed from your account. Open settings to pair it again.',
  time_proof_invalid: 'Sync could not verify the server time, so nothing was applied. Try again in a few minutes.',
  retryable_failure: 'MyExodus is unreachable right now. The browser will retry automatically.',
  permanent_failure: 'Sync failed because the server rejected the request. Open settings, then try again.',
  not_available: 'Sync is not available yet.',
};

const HOST_ACCESS_TEXT = {
  all_sites: 'All sites',
  restricted: 'Restricted',
  missing: 'Not granted',
  unknown: 'Unknown',
} as const;

const FRESHNESS_TEXT = {
  current: 'Current',
  stale: 'Stale',
  unknown: 'Unknown',
} as const;

const DATASET_TEXT = {
  current: 'Current',
  update_available: 'Update available',
  stale: 'Stale',
  invalid: 'Invalid',
  unknown: 'Not checked yet',
} as const;

const PRESENCE_TEXT = {
  active_recently_seen: 'Active recently',
  not_recently_connected: 'Not recently connected',
  unknown: 'Unknown',
} as const;

const BLOCK_PAGE_TEXT = {
  redirect_available: 'Available',
  unavailable: 'Unavailable',
} as const;

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

function summaryDetail(snapshot: StatusSnapshot): string {
  const dims = snapshot.dimensions;
  if (snapshot.summary === 'protected') return 'Blocking is active on this browser.';
  if (dims.hostAccess !== 'all_sites') {
    return 'Site access is not granted for all sites. Grant it in settings to turn blocking on.';
  }
  if (dims.deviceAuthorization !== 'paired') return 'This browser is not paired yet. Use Pair browser to start.';
  if (dims.enforcement === 'unavailable') return 'The browser is not applying MyExodus rules right now. Open settings for details.';
  if (dims.policyFreshness === 'stale') return 'The policy is out of date. Sync to refresh it.';
  if (dims.datasetFreshness === 'update_available') return 'A newer site list is waiting to be applied.';
  if (dims.datasetFreshness === 'stale' || dims.datasetFreshness === 'invalid') {
    return 'The site list needs attention. Open settings for details.';
  }
  if (dims.enforcementSelfTest === 'failed') return 'The protection self-test failed. Open settings for details.';
  if (dims.privateWindowCoverage === 'not_covered') {
    return 'Private windows are not covered. Allow MyExodus in private windows in your browser settings.';
  }
  return 'MyExodus cannot confirm protection yet.';
}

function formatSyncTime(serverMs: number | null): string {
  if (serverMs === null) return 'Never';
  return new Date(serverMs).toLocaleString();
}

function render(snapshot: StatusSnapshot): void {
  setText('version', `v${snapshot.extensionVersion}`);
  const card = document.getElementById('summary-card');
  if (card) card.dataset.summary = snapshot.summary;
  setText('summary-label', SUMMARY_TEXT[snapshot.summary]);
  setText('summary-detail', summaryDetail(snapshot));

  const dims = snapshot.dimensions;
  setText('policy-revision', snapshot.policyRevision ?? 'None yet');
  setText(
    'dataset-state',
    snapshot.datasetVersion
      ? `v${snapshot.datasetVersion} · ${DATASET_TEXT[dims.datasetFreshness]}`
      : DATASET_TEXT[dims.datasetFreshness],
  );
  setText('policy-freshness', FRESHNESS_TEXT[dims.policyFreshness]);
  setText('last-sync', formatSyncTime(snapshot.lastSyncAtServerMs));
  setText('presence', PRESENCE_TEXT[snapshot.presence]);
  setText('host-access', HOST_ACCESS_TEXT[dims.hostAccess]);
  setText('block-page', BLOCK_PAGE_TEXT[dims.blockPage]);
  setText('private-windows', PRIVATE_WINDOW_TEXT[dims.privateWindowCoverage]);

  const toggles = snapshot.categoryToggles;
  setText('toggle-adult', toggles ? (toggles.adult ? 'On' : 'Off') : '—');
  setText('toggle-gambling', toggles ? (toggles.gambling ? 'On' : 'Off') : '—');
  setText('toggle-social', toggles ? (toggles.social ? 'On' : 'Off') : '—');
  setText(
    'categories-note',
    toggles
      ? 'Set on your phone. Time limits and schedules apply on the phone only.'
      : 'Categories appear here once this browser is paired and synced. Time limits and schedules apply on the phone only.',
  );
}

async function load(): Promise<void> {
  setText('version', `v${api.runtime.getManifest().version}`);
  try {
    const snapshot = (await api.runtime.sendMessage({ type: MESSAGE_GET_STATUS })) as StatusSnapshot;
    render(snapshot);
  } catch {
    const card = document.getElementById('summary-card');
    if (card) card.dataset.summary = 'unknown';
    setText('summary-label', 'Unknown');
    setText(
      'summary-detail',
      'Could not read protection status. The extension background did not respond. Reopen this popup to try again.',
    );
  }
}

document.getElementById('settings')?.addEventListener('click', () => {
  void Promise.resolve(api.runtime.openOptionsPage()).catch(() => {
    setText('action-status', 'Could not open settings. Open the extension options from the browser menu.');
  });
});

document.getElementById('sync')?.addEventListener('click', () => {
  void (async () => {
    try {
      const result = (await api.runtime.sendMessage({ type: MESSAGE_SYNC_NOW })) as SyncNowResult;
      if (result?.ok) {
        setText('action-status', 'Sync complete.');
        await load();
      } else {
        setText('action-status', SYNC_ERROR_TEXT[result?.reason ?? 'not_available']);
      }
    } catch {
      setText('action-status', 'Could not reach the MyExodus background. Reopen this popup and try again.');
    }
  })();
});

void load();
