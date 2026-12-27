// Background runtime shared by the Chromium service worker and the Firefox event page.
// All listeners are registered synchronously from registerRuntime(); no correctness-critical
// state lives only in globals (plan §4.1, §8.11).
import { getBrowserApi, type BrowserApiLike, type MessageSenderLike } from './browser.ts';
import { PUBLIC_CONFIG } from './config.ts';
import { MESSAGE_GET_STATUS, isRuntimeMessage, type SyncNowResult } from './messages.ts';
import { getDatabase } from './persistence/database.ts';
import { META_KEYS, readMeta, readStoredStatus, writeMeta } from './persistence/repositories.ts';
import { readHostAccess } from './status/permissionHealth.ts';
import { composeStatusSnapshot, type StatusSnapshot } from './status/snapshot.ts';

interface HostAccessObservation {
  hostAccess: string;
  observedAtMs: number;
}

export async function buildStatus(api: BrowserApiLike): Promise<StatusSnapshot> {
  const db = await getDatabase();
  const stored = await readStoredStatus(db);
  const manifest = api.runtime.getManifest();
  const hostAccess = await readHostAccess(api.permissions, manifest.host_permissions ?? []);
  const previous = await readMeta<HostAccessObservation>(db, META_KEYS.hostAccessObserved);
  if (previous?.hostAccess !== hostAccess) {
    await writeMeta<HostAccessObservation>(db, META_KEYS.hostAccessObserved, {
      hostAccess,
      observedAtMs: Date.now(),
    });
  }
  return composeStatusSnapshot({
    stored,
    hostAccess,
    browserFamily: PUBLIC_CONFIG.browserFamily,
    extensionVersion: manifest.version,
  });
}

export async function handleRuntimeMessage(api: BrowserApiLike, message: unknown): Promise<unknown> {
  if (!isRuntimeMessage(message)) return { ok: false, error: 'unknown_message' };
  if (message.type === MESSAGE_GET_STATUS) return await buildStatus(api);
  const syncResult: SyncNowResult = { ok: false, reason: 'not_available' };
  const status = await buildStatus(api);
  if (status.dimensions.deviceAuthorization !== 'paired') {
    syncResult.reason = 'not_paired';
  }
  return syncResult;
}

export function registerRuntime(api: BrowserApiLike = getBrowserApi()): void {
  const logFailure = (error: unknown): void => {
    console.warn('[myexodus] status refresh failed', error instanceof Error ? error.name : 'Error');
  };
  const refresh = (): void => {
    void buildStatus(api).catch(logFailure);
  };

  api.runtime.onInstalled?.addListener(() => refresh());
  api.runtime.onStartup?.addListener(() => refresh());
  api.permissions.onAdded?.addListener(() => refresh());
  api.permissions.onRemoved?.addListener(() => refresh());

  api.runtime.onMessage.addListener((message, sender: MessageSenderLike, sendResponse) => {
    if (!isRuntimeMessage(message)) return undefined;
    if (sender.id !== api.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized_sender' });
      return undefined;
    }
    void handleRuntimeMessage(api, message).then(sendResponse, (error: unknown) => {
      logFailure(error);
      sendResponse({ ok: false, error: 'internal_error' });
    });
    return true;
  });

  refresh();
}
