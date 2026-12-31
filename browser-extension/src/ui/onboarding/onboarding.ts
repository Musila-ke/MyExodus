import { getBrowserApi } from '../../core/browser.ts';
import { MESSAGE_GET_STATUS } from '../../core/messages.ts';
import type { StatusSnapshot } from '../../core/status/snapshot.ts';
import { PRIVATE_WINDOW_TEXT, privateWindowGuide } from '../shared/privateWindow.ts';

const api = getBrowserApi();

const HOST_ACCESS_TEXT = {
  all_sites: 'All sites',
  restricted: 'Restricted',
  missing: 'Not granted',
  unknown: 'Unknown',
} as const;

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

function render(snapshot: StatusSnapshot): void {
  setText(
    'version',
    `MyExodus browser extension v${snapshot.extensionVersion} · ${snapshot.browserFamily === 'chromium' ? 'Chromium' : 'Firefox'}`,
  );
  setText('host-access', HOST_ACCESS_TEXT[snapshot.dimensions.hostAccess]);
  setText('private-windows', PRIVATE_WINDOW_TEXT[snapshot.dimensions.privateWindowCoverage]);
  setText(
    'private-window-guide',
    privateWindowGuide(snapshot.browserFamily, snapshot.dimensions.privateWindowCoverage),
  );
  const grantButton = document.getElementById('grant-access') as HTMLButtonElement | null;
  if (grantButton) {
    grantButton.disabled = snapshot.dimensions.hostAccess === 'all_sites';
    grantButton.textContent = snapshot.dimensions.hostAccess === 'all_sites' ? 'Site access is on' : 'Grant site access';
  }
  const paired = snapshot.dimensions.deviceAuthorization === 'paired';
  const pairLink = document.getElementById('pair-link');
  if (pairLink) pairLink.setAttribute('data-hidden', paired ? 'true' : 'false');
  setText(
    'next-steps-hint',
    paired
      ? 'This browser is paired and receives your policy from your MyExodus app. You can change site access at any time in settings.'
      : 'Pair this browser with your MyExodus app to receive your policy. You can change site access at any time in settings.',
  );
}

async function load(): Promise<void> {
  setText('version', `MyExodus browser extension v${api.runtime.getManifest().version}`);
  try {
    const snapshot = (await api.runtime.sendMessage({ type: MESSAGE_GET_STATUS })) as StatusSnapshot;
    render(snapshot);
  } catch {
    setText('site-access-status', 'Could not read the current site access. Reload this page to try again.');
  }
}

document.getElementById('grant-access')?.addEventListener('click', () => {
  void (async () => {
    setText('site-access-status', '');
    if (typeof api.permissions?.request !== 'function') {
      setText('site-access-status', 'Site access cannot be requested here. Open the extension settings in its own tab and try again.');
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
      setText('site-access-status', 'Could not ask for site access. Keep this page open and try again.');
    }
  })();
});

void load();
