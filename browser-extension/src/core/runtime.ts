// Background runtime shared by the Chromium service worker and the Firefox event page.
// All listeners are registered synchronously from registerRuntime(); no correctness-critical
// state lives only in globals (plan §4.1, §4.6, §8.11).
import { getBrowserApi, type AlarmsApiLike, type BrowserApiLike, type MessageSenderLike } from './browser.ts';
import type { FetchLike } from './api/client.ts';
import { PUBLIC_CONFIG } from './config.ts';
import { createDatasetUpdater } from './dataset/updater.ts';
import { browserDnrApi, createRuleManager } from './filtering/ruleManager.ts';
import { MESSAGE_GET_STATUS, isRuntimeMessage, MESSAGE_PAIRING_CANCEL, MESSAGE_PAIRING_CONFIRM, MESSAGE_PAIRING_POLL, MESSAGE_PAIRING_START, MESSAGE_PAIRING_STATE, MESSAGE_UNPAIR_REQUEST, type SyncNowResult } from './messages.ts';
import { createPairingFlow, type PairingFlow } from './pairing/flow.ts';
import { getDatabase } from './persistence/database.ts';
import { META_KEYS, readMeta, readStoredStatus, writeMeta } from './persistence/repositories.ts';
import { recordCanaryOutcome, runEnforcementCanary, type CanaryRunResult } from './status/canary.ts';
import { readHostAccess, readPrivateWindowAccess } from './status/permissionHealth.ts';
import { privateWindowCoverageFromAccess } from './status/dimensions.ts';
import { composeStatusSnapshot, parsePendingUnpair, type StatusSnapshot } from './status/snapshot.ts';
import { createSyncCoordinator, type SyncCoordinator, type SyncOutcome, type UnpairRequestResult } from './sync/coordinator.ts';
import { applyLocalElapsedDowngrades, readSyncState } from './sync/state.ts';
import { createTelemetryBatcher, type TelemetryBatcher } from './telemetry/batcher.ts';
import { handleBlockPageMessage } from './telemetry/blockPageHandler.ts';
import { isBlockPageMessageEnvelope } from './telemetry/blockPageMessage.ts';
import { deriveTelemetryDimension, readTelemetryConsent } from './telemetry/consent.ts';
import { readTelemetryOutboxState } from './telemetry/outbox.ts';

export const SYNC_ALARM_NAME = 'mx-sync';
export const READBACK_ALARM_NAME = 'mx-readback';
export const RETRY_ALARM_NAME = 'mx-retry';
export const SYNC_ALARM_PERIOD_MINUTES = 1;
export const READBACK_ALARM_PERIOD_MINUTES = 6 * 60;
// Shorter retries use one single-hop timer; alarms keep the 1-minute minimum across browsers.
export const RETRY_ALARM_MIN_DELAY_MS = 60_000;

interface HostAccessObservation {
  hostAccess: string;
  observedAtMs: number;
}

export interface CanaryRunner {
  run(): Promise<CanaryRunResult>;
}

export interface RuntimeOptions {
  coordinator?: SyncCoordinator | null;
  pairing?: PairingFlow | null;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  browserVersion?: string;
  telemetryBatcher?: TelemetryBatcher | null;
  canary?: CanaryRunner | null;
  sender?: MessageSenderLike;
  openDb?: () => Promise<IDBDatabase>;
}

export async function buildStatus(
  api: BrowserApiLike,
  nowMs: () => number = () => Date.now(),
): Promise<StatusSnapshot> {
  const db = await getDatabase();
  const stored = await readStoredStatus(db);
  const syncState = await readSyncState(db);
  const effective = applyLocalElapsedDowngrades(stored, syncState, nowMs());
  const manifest = api.runtime.getManifest();
  const hostAccess = await readHostAccess(api.permissions, manifest.host_permissions ?? []);
  const previous = await readMeta<HostAccessObservation>(db, META_KEYS.hostAccessObserved);
  if (previous?.hostAccess !== hostAccess) {
    await writeMeta<HostAccessObservation>(db, META_KEYS.hostAccessObserved, {
      hostAccess,
      observedAtMs: nowMs(),
    });
  }
  const consentGranted = await readTelemetryConsent(api.permissions, PUBLIC_CONFIG.browserFamily);
  const outboxState = await readTelemetryOutboxState(db);
  const telemetry = deriveTelemetryDimension({
    consentGranted,
    deviceAuthorization: effective.deviceAuthorization,
    degraded: outboxState.degraded,
    pendingOrQueued: outboxState.pending || outboxState.aggregateCount > 0,
  });
  const pendingUnpair = parsePendingUnpair(await readMeta<unknown>(db, META_KEYS.unpairRequest));
  const privateWindowAccessEnabled = await readPrivateWindowAccess(api);
  return composeStatusSnapshot({
    stored: { ...effective, telemetry },
    hostAccess,
    browserFamily: PUBLIC_CONFIG.browserFamily,
    extensionVersion: manifest.version,
    pendingUnpair,
    privateWindowAccessEnabled,
  });
}

export async function handleRuntimeMessage(
  api: BrowserApiLike,
  message: unknown,
  options: RuntimeOptions = {},
): Promise<unknown> {
  if (isBlockPageMessageEnvelope(message)) {
    return await handleBlockPageMessage(api, message, {
      ...(options.openDb !== undefined ? { openDb: options.openDb } : {}),
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options.sender !== undefined ? { sender: options.sender } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
  }
  if (!isRuntimeMessage(message)) return { ok: false, error: 'unknown_message' };
  if (message.type === MESSAGE_GET_STATUS) return await buildStatus(api, options.nowMs);
  if (
    message.type === MESSAGE_PAIRING_STATE ||
    message.type === MESSAGE_PAIRING_START ||
    message.type === MESSAGE_PAIRING_POLL ||
    message.type === MESSAGE_PAIRING_CONFIRM ||
    message.type === MESSAGE_PAIRING_CANCEL
  ) {
    const pairing = options.pairing ?? null;
    if (pairing === null) return null;
    if (message.type === MESSAGE_PAIRING_STATE) return await pairing.state();
    if (message.type === MESSAGE_PAIRING_START) {
      return await pairing.start(message.browserLabel, { rePair: message.rePair === true });
    }
    if (message.type === MESSAGE_PAIRING_POLL) return await pairing.poll();
    if (message.type === MESSAGE_PAIRING_CONFIRM) return await pairing.confirm();
    return await pairing.cancel();
  }
  if (message.type === MESSAGE_UNPAIR_REQUEST) {
    const coordinator = options.coordinator ?? null;
    if (coordinator === null || typeof coordinator.requestUnpair !== 'function') {
      const unavailable: UnpairRequestResult = { ok: false, reason: 'not_available' };
      return unavailable;
    }
    try {
      return await coordinator.requestUnpair();
    } catch {
      const failed: UnpairRequestResult = { ok: false, reason: 'permanent_failure' };
      return failed;
    }
  }
  const coordinator = options.coordinator ?? null;
  if (coordinator === null) {
    const unavailable: SyncNowResult = { ok: false, reason: 'not_available' };
    return unavailable;
  }
  let outcome: SyncOutcome;
  try {
    outcome = await coordinator.sync();
  } catch {
    const failed: SyncNowResult = { ok: false, reason: 'permanent_failure' };
    return failed;
  }
  if (outcome.status === 'synced') {
    const ok: SyncNowResult = { ok: true };
    return ok;
  }
  const refused: SyncNowResult = { ok: false, reason: outcome.status };
  return refused;
}

export function parseBrowserVersion(): string {
  const userAgent = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  const chrome = /Chrome\/([0-9]+(?:\.[0-9]+){0,3})/.exec(userAgent);
  if (chrome !== null) return `chrome-${chrome[1]}`;
  const firefox = /Firefox\/([0-9]+(?:\.[0-9]+)?)/.exec(userAgent);
  if (firefox !== null) return `firefox-${firefox[1]}`;
  return 'unknown';
}

// Recreating an existing alarm on every worker wake would postpone it; only create when
// absent or carrying the wrong period.
async function ensurePeriodicAlarm(alarms: AlarmsApiLike, name: string, periodInMinutes: number): Promise<void> {
  const existing = await Promise.resolve(alarms.get(name));
  if (existing !== undefined && existing !== null && existing.periodInMinutes === periodInMinutes) return;
  await Promise.resolve(alarms.create(name, { delayInMinutes: periodInMinutes, periodInMinutes }));
}

function createDefaultCanary(options: RuntimeOptions, nowMs: () => number): CanaryRunner {
  return {
    run: () =>
      runEnforcementCanary({
        canaryBaseUrl: PUBLIC_CONFIG.canaryBaseUrl,
        family: PUBLIC_CONFIG.browserFamily,
        nowMs,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      }),
  };
}

function createDefaultCoordinator(
  api: BrowserApiLike,
  options: RuntimeOptions,
  hooks: { scheduleRetry: (delayMs: number) => void; clearRetry: () => void },
  telemetryBatcher: TelemetryBatcher | null,
): SyncCoordinator | null {
  let dnr;
  try {
    dnr = browserDnrApi(api);
  } catch {
    return null;
  }
  const manifest = api.runtime.getManifest();
  const setUninstallURL = api.runtime.setUninstallURL;
  let coordinator: SyncCoordinator | null = null;
  const ruleManager = createRuleManager({
    openDb: getDatabase,
    dnr,
    family: PUBLIC_CONFIG.browserFamily,
    acknowledge: (record) =>
      coordinator === null ? Promise.resolve(false) : coordinator.acknowledgeActivation(record),
  });
  const datasetUpdater = createDatasetUpdater({
    openDb: getDatabase,
    ruleManager,
    family: PUBLIC_CONFIG.browserFamily,
    manifestKey: PUBLIC_CONFIG.datasetManifestKey,
    datasetBaseUrl: PUBLIC_CONFIG.datasetBaseUrl,
  });
  coordinator = createSyncCoordinator({
    openDb: getDatabase,
    ruleManager,
    datasetUpdater,
    family: PUBLIC_CONFIG.browserFamily,
    apiBaseUrl: PUBLIC_CONFIG.apiBaseUrl,
    controlKey: PUBLIC_CONFIG.controlKey,
    extensionBaseUrl: PUBLIC_CONFIG.browserFamily === 'firefox' ? api.runtime.getURL('') : null,
    browserVersion: options.browserVersion ?? parseBrowserVersion(),
    extensionVersion: manifest.version,
    readHostAccess: () => readHostAccess(api.permissions, manifest.host_permissions ?? []),
    readPrivateWindowCoverage: async () => privateWindowCoverageFromAccess(await readPrivateWindowAccess(api)),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    scheduleRetry: hooks.scheduleRetry,
    clearRetry: hooks.clearRetry,
    ...(typeof setUninstallURL === 'function'
      ? { setUninstallUrl: (url: string) => setUninstallURL.call(api.runtime, url) }
      : {}),
    ...(telemetryBatcher !== null ? { telemetryFlush: () => telemetryBatcher.flush() } : {}),
  });
  return coordinator;
}

export function registerRuntime(api: BrowserApiLike = getBrowserApi(), options: RuntimeOptions = {}): void {
  const nowMs = options.nowMs ?? (() => Date.now());
  const logFailure = (error: unknown): void => {
    console.warn('[myexodus] runtime task failed', error instanceof Error ? error.name : 'Error');
  };

  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  let coordinator: SyncCoordinator | null = null;
  const refresh = (): void => {
    void buildStatus(api, nowMs).catch(logFailure);
  };
  const runSync = (): Promise<void> =>
    coordinator === null ? Promise.resolve() : coordinator.sync().then(() => refresh(), logFailure);

  const scheduleRetry = (delayMs: number): void => {
    if (delayMs < RETRY_ALARM_MIN_DELAY_MS) {
      clearRetryTimer();
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void runSync();
      }, delayMs);
      return;
    }
    if (api.alarms !== undefined) {
      const alarms = api.alarms;
      void Promise.resolve(alarms.create(RETRY_ALARM_NAME, { delayInMinutes: delayMs / 60_000 })).catch(logFailure);
    }
  };
  const clearRetry = (): void => {
    clearRetryTimer();
    if (api.alarms !== undefined) {
      void Promise.resolve(api.alarms.clear(RETRY_ALARM_NAME)).catch(logFailure);
    }
  };

  const telemetryBatcher: TelemetryBatcher | null =
    options.telemetryBatcher !== undefined
      ? options.telemetryBatcher
      : createTelemetryBatcher({
          openDb: getDatabase,
          apiBaseUrl: PUBLIC_CONFIG.apiBaseUrl,
          consentGranted: () => readTelemetryConsent(api.permissions, PUBLIC_CONFIG.browserFamily),
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        });

  const canaryRunner: CanaryRunner | null =
    options.canary !== undefined ? options.canary : createDefaultCanary(options, nowMs);

  let canaryInFlight: Promise<void> | null = null;
  const runCanary = (): Promise<void> => {
    if (canaryRunner === null) return Promise.resolve();
    if (canaryInFlight !== null) return canaryInFlight;
    canaryInFlight = (async () => {
      try {
        const outcome = await canaryRunner.run();
        const db = await getDatabase();
        await recordCanaryOutcome(db, outcome);
      } catch (error) {
        logFailure(error);
      } finally {
        canaryInFlight = null;
      }
    })();
    return canaryInFlight;
  };

  const baseCoordinator =
    options.coordinator !== undefined
      ? options.coordinator
      : createDefaultCoordinator(api, options, { scheduleRetry, clearRetry }, telemetryBatcher);
  coordinator =
    baseCoordinator === null
      ? null
      : {
          ...baseCoordinator,
          async sync() {
            const outcome = await baseCoordinator.sync();
            if (outcome.reconcile === 'activated' || outcome.dataset === 'activated') {
              void runCanary().then(() => refresh(), logFailure);
            }
            return outcome;
          },
        };

  const pairingFlow: PairingFlow | null =
    options.pairing !== undefined
      ? options.pairing
      : createPairingFlow({
          openDb: getDatabase,
          browserFamily: PUBLIC_CONFIG.browserFamily,
          apiBaseUrl: PUBLIC_CONFIG.apiBaseUrl,
          controlKey: PUBLIC_CONFIG.controlKey,
          browserVersion: options.browserVersion ?? parseBrowserVersion(),
          ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          // First sync (download + import + compile) takes 15-25 s; confirm must not block on it.
          // The pairing UI shows "The policy will sync now." while syncStatus is null.
          onPaired: () => {
            if (coordinator === null) return null;
            void coordinator.sync().then(() => refresh(), logFailure);
            return null;
          },
        });

  const ensureAlarms = (): void => {
    const alarms = api.alarms;
    if (alarms === undefined) return;
    void (async () => {
      await ensurePeriodicAlarm(alarms, SYNC_ALARM_NAME, SYNC_ALARM_PERIOD_MINUTES);
      await ensurePeriodicAlarm(alarms, READBACK_ALARM_NAME, READBACK_ALARM_PERIOD_MINUTES);
    })().catch(logFailure);
  };

  const startup = (): void => {
    if (coordinator === null) {
      refresh();
      return;
    }
    const activeCoordinator = coordinator;
    void (async () => {
      try {
        await activeCoordinator.startup();
      } catch (error) {
        logFailure(error);
      }
      await runCanary();
      refresh();
    })();
  };

  const onPeriodicSync = async (): Promise<void> => {
    try {
      if (coordinator === null) return;
      const cheap = await coordinator.cheapCheck().catch(() => null);
      if (cheap !== null && (cheap.status === 'mismatch' || (cheap.status === 'no_active_snapshot' && cheap.orphaned))) {
        await coordinator.fullReadback().catch(logFailure);
      }
      await coordinator.sync();
    } catch (error) {
      logFailure(error);
    } finally {
      refresh();
    }
  };

  const onReadback = async (): Promise<void> => {
    try {
      if (coordinator !== null) await coordinator.fullReadback();
    } catch (error) {
      logFailure(error);
    }
    await runCanary();
    refresh();
  };

  const openOnboarding = (): void => {
    const tabs = api.tabs;
    if (tabs === undefined || typeof tabs.create !== 'function') return;
    try {
      void Promise.resolve(tabs.create({ url: api.runtime.getURL('onboarding.html') })).catch(logFailure);
    } catch (error) {
      logFailure(error);
    }
  };

  api.runtime.onInstalled?.addListener((details) => {
    ensureAlarms();
    startup();
    if (details?.reason === 'install') openOnboarding();
  });
  api.runtime.onStartup?.addListener(() => {
    ensureAlarms();
    startup();
  });
  const onPermissionChange = (): void => {
    refresh();
    void runSync()
      .then(() => runCanary())
      .then(() => refresh())
      .catch(logFailure);
  };
  api.permissions.onAdded?.addListener(onPermissionChange);
  api.permissions.onRemoved?.addListener(onPermissionChange);
  api.alarms?.onAlarm.addListener((alarm) => {
    if (alarm?.name === SYNC_ALARM_NAME) {
      void onPeriodicSync();
      return;
    }
    if (alarm?.name === READBACK_ALARM_NAME) {
      void onReadback();
      return;
    }
    if (alarm?.name === RETRY_ALARM_NAME) {
      void runSync();
    }
  });

  const eventTarget = globalThis as unknown as { addEventListener?: (type: string, listener: () => void) => void };
  if (typeof eventTarget.addEventListener === 'function') {
    eventTarget.addEventListener('online', () => {
      void runSync();
    });
    eventTarget.addEventListener('offline', () => {
      refresh();
    });
  }

  api.runtime.onMessage.addListener((message, sender: MessageSenderLike, sendResponse) => {
    const blockPage = isBlockPageMessageEnvelope(message);
    if (!blockPage && !isRuntimeMessage(message)) return undefined;
    if (sender.id !== api.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized_sender' });
      return undefined;
    }
    const context: RuntimeOptions = {
      ...(coordinator !== null ? { coordinator } : {}),
      ...(pairingFlow !== null ? { pairing: pairingFlow } : {}),
      nowMs,
      sender,
    };
    void handleRuntimeMessage(api, message, context).then(
      (response) => {
        sendResponse(response);
        const counted =
          response !== null &&
          typeof response === 'object' &&
          (response as { ok?: unknown }).ok === true &&
          (response as { counted?: unknown }).counted === true;
        if (blockPage && counted && telemetryBatcher !== null) {
          void telemetryBatcher
            .flush()
            .then(() => refresh())
            .catch(logFailure);
        }
      },
      (error: unknown) => {
        logFailure(error);
        sendResponse({ ok: false, error: 'internal_error' });
      },
    );
    return true;
  });

  refresh();
  ensureAlarms();
}
