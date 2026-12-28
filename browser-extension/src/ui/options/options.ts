import { getBrowserApi } from '../../core/browser.ts';
import { MESSAGE_GET_STATUS, MESSAGE_UNPAIR_REQUEST } from '../../core/messages.ts';
import type { SummaryLabel } from '../../core/status/deriveSummary.ts';
import type { StatusSnapshot } from '../../core/status/snapshot.ts';
import { PRIVATE_WINDOW_TEXT, privateWindowGuide } from '../shared/privateWindow.ts';

const api = getBrowserApi();

const SUMMARY_TEXT: Record<SummaryLabel, string> = {
  protected: 'Protected',
  not_protecting: 'Not protecting',
  unknown: 'Unknown',
};

const TEXT = {
  deviceAuthorization: {
    paired: 'Paired',
    disconnected: 'Disconnected',
    revoked: 'Revoked',
    unpaired: 'Not paired',
    recovery_required: 'Re-pair required',
  },
  enforcement: { active: 'Active', partial: 'Partial', unavailable: 'Unavailable', unknown: 'Unknown' },
  freshness: { current: 'Current', stale: 'Stale', unknown: 'Unknown' },
  dataset: { current: 'Current', update_available: 'Update available', stale: 'Stale', invalid: 'Invalid', unknown: 'Not checked yet' },
  presence: { active_recently_seen: 'Active recently', not_recently_connected: 'Not recently connected', unknown: 'Unknown' },
  selfTest: { passed: 'Passed', failed: 'Failed', unknown: 'Unknown' },
  blockPage: { redirect_available: 'Available', unavailable: 'Unavailable' },
  telemetry: { enabled_healthy: 'On', delayed: 'Delayed', degraded: 'Degraded', consent_disabled: 'Off' },
  hostAccess: { all_sites: 'All sites', restricted: 'Restricted', missing: 'Not granted', unknown: 'Unknown' },
} as const;

const HOST_ACCESS_REPAIR = {
  all_sites: 'Site access is on. MyExodus can block matching pages in this browser.',
  missing: 'Site access is not granted. Select Grant site access and allow access on all sites to turn blocking on.',
  restricted:
    'Site access is limited to some sites. In your browser settings, set site access for MyExodus to all sites, then select Grant site access.',
  unknown:
    'MyExodus could not confirm site access. Reload this page, then check this extension\'s site access in your browser settings.',
} as const;

const UNPAIR_ERROR_TEXT: Record<string, string> = {
  not_paired: 'This browser is not paired.',
  revoked: 'This browser was already removed from your account.',
  recovery_required: 'Pair this browser again before it can be unpaired.',
  retryable_failure: 'The request could not be sent right now. Try again in a few minutes.',
  permanent_failure: 'The server rejected the request. Sync again, then try once more.',
  not_available: 'Unpairing is not available yet.',
  storage_unavailable: 'The request could not be saved. Try again.',
};

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

function summaryDetail(snapshot: StatusSnapshot): string {
  const dims = snapshot.dimensions;
  if (snapshot.summary === 'protected') return 'Blocking is active on this browser.';
  if (dims.hostAccess !== 'all_sites') {
    return 'Site access is not granted for all sites. Grant it below to turn blocking on.';
  }
  if (dims.deviceAuthorization !== 'paired') return 'This browser is not paired with your MyExodus app yet.';
  if (dims.enforcement === 'unavailable') return 'The browser is not applying MyExodus rules right now.';
  if (dims.policyFreshness === 'stale') return 'The policy on this browser is out of date and needs a sync.';
  if (dims.datasetFreshness === 'update_available') return 'A newer site list is waiting to be applied.';
  if (dims.datasetFreshness === 'stale' || dims.datasetFreshness === 'invalid') return 'The site list needs attention.';
  if (dims.enforcementSelfTest === 'failed') return 'The protection self-test failed.';
  if (dims.privateWindowCoverage === 'not_covered') {
    return 'Private windows are not covered. Allow MyExodus in private windows in your browser settings.';
  }
  return 'MyExodus cannot confirm protection yet.';
}

function render(snapshot: StatusSnapshot): void {
  const dims = snapshot.dimensions;
  setText(
    'version',
    `MyExodus browser extension v${snapshot.extensionVersion} · ${snapshot.browserFamily === 'chromium' ? 'Chromium' : 'Firefox'}`,
  );
  const card = document.getElementById('summary-card');
  if (card) card.dataset.summary = snapshot.summary;
  setText('summary-label', SUMMARY_TEXT[snapshot.summary]);
  setText('summary-detail', summaryDetail(snapshot));

  setText('device-authorization', TEXT.deviceAuthorization[dims.deviceAuthorization]);
  setText('enforcement', TEXT.enforcement[dims.enforcement]);
  setText('policy-revision', snapshot.policyRevision ?? 'None yet');
  setText('policy-freshness', TEXT.freshness[dims.policyFreshness]);
  setText(
    'dataset-state',
    snapshot.datasetVersion ? `v${snapshot.datasetVersion} · ${TEXT.dataset[dims.datasetFreshness]}` : TEXT.dataset[dims.datasetFreshness],
  );
  setText('last-sync', snapshot.lastSyncAtServerMs === null ? 'Never' : new Date(snapshot.lastSyncAtServerMs).toLocaleString());
  setText('presence', TEXT.presence[snapshot.presence]);
  setText('self-test', TEXT.selfTest[dims.enforcementSelfTest]);
  setText('block-page', TEXT.blockPage[dims.blockPage]);
  setText('telemetry', TEXT.telemetry[dims.telemetry]);

  setText('host-access', TEXT.hostAccess[dims.hostAccess]);
  setText('site-access-repair', HOST_ACCESS_REPAIR[dims.hostAccess]);
  const grantButton = document.getElementById('grant-access') as HTMLButtonElement | null;
  if (grantButton) {
    grantButton.disabled = dims.hostAccess === 'all_sites';
    grantButton.textContent = dims.hostAccess === 'all_sites' ? 'Site access is on' : 'Grant site access';
  }

  setText('private-windows', PRIVATE_WINDOW_TEXT[dims.privateWindowCoverage]);
  setText('private-window-guide', privateWindowGuide(snapshot.browserFamily, dims.privateWindowCoverage));

  setText(
    'pending-unpair',
    snapshot.pendingUnpair === null
      ? 'None'
      : `Requested ${new Date(snapshot.pendingUnpair.requestedAtLocalMs).toLocaleString()}`,
  );
  const unpairButton = document.getElementById('request-unpair') as HTMLButtonElement | null;
  const canRequestUnpair =
    (dims.deviceAuthorization === 'paired' || dims.deviceAuthorization === 'disconnected') &&
    snapshot.pendingUnpair === null;
  if (unpairButton) unpairButton.disabled = !canRequestUnpair;
  if (snapshot.pendingUnpair !== null) {
    setText('unpair-hint', 'Unpair request sent. Approve it on your phone to finish removing this browser.');
  } else if (dims.deviceAuthorization === 'paired' || dims.deviceAuthorization === 'disconnected') {
    setText('unpair-hint', 'Requesting unpair asks your phone to approve removing this browser.');
  } else if (dims.deviceAuthorization === 'recovery_required') {
    setText('unpair-hint', 'Pair this browser again before it can be unpaired.');
  } else if (dims.deviceAuthorization === 'revoked') {
    setText('unpair-hint', 'This browser was already removed from your account. Pair it again to use it.');
  } else {
    setText('unpair-hint', 'Unpairing becomes available after this browser is paired.');
  }
}

async function load(): Promise<void> {
  try {
    const snapshot = (await api.runtime.sendMessage({ type: MESSAGE_GET_STATUS })) as StatusSnapshot;
    render(snapshot);
  } catch {
    const card = document.getElementById('summary-card');
    if (card) card.dataset.summary = 'unknown';
    setText('summary-label', 'Unknown');
    setText(
      'summary-detail',
      'Could not read protection status. The extension background did not respond. Reload this page to try again.',
    );
  }
}

document.getElementById('grant-access')?.addEventListener('click', () => {
  void (async () => {
    setText('site-access-status', '');
    if (typeof api.permissions?.request !== 'function') {
      setText('site-access-status', 'Site access cannot be requested from this page. Open the extension settings in its own tab and try again.');
      return;
    }
    try {
      const granted = await api.permissions.request({ origins: ['<all_urls>'] });
      setText(
        'site-access-status',
        granted
          ? 'Site access granted. Blocking can now run on matching sites.'
          : 'Site access was not granted. Blocking stays off until it is granted.',
      );
      await load();
    } catch {
      setText('site-access-status', 'Could not ask for site access. Open this page in its own tab and try again.');
    }
  })();
});

document.getElementById('request-unpair')?.addEventListener('click', () => {
  void (async () => {
    const button = document.getElementById('request-unpair') as HTMLButtonElement | null;
    if (button) button.disabled = true;
    setText('unpair-status', '');
    try {
      const result = (await api.runtime.sendMessage({ type: MESSAGE_UNPAIR_REQUEST })) as {
        ok?: boolean;
        reason?: string;
      };
      if (result?.ok === true) {
        setText('unpair-status', 'Unpair request sent. Approve it on your phone.');
      } else {
        setText('unpair-status', UNPAIR_ERROR_TEXT[result?.reason ?? ''] ?? 'Could not send the unpair request. Try again.');
      }
      await load();
    } catch {
      setText('unpair-status', 'Could not reach the MyExodus background. Reload this page and try again.');
      if (button) button.disabled = false;
    }
  })();
});

void load();
