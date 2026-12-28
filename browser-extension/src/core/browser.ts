// One small browser/chrome compatibility layer (plan §4.2). Everything else imports this.

export interface ManifestLike {
  version: string;
  host_permissions?: string[];
}

export interface MessageSenderLike {
  id?: string;
  url?: string;
  frameId?: number;
  documentId?: string;
  tab?: { id?: number; incognito?: boolean };
}

export interface PermissionsRequest {
  origins?: string[];
  permissions?: string[];
  data_collection?: string[];
}

export interface PermissionsApiLike {
  contains(permissions: PermissionsRequest): Promise<boolean>;
  request(permissions: PermissionsRequest): Promise<boolean>;
  getAll(): Promise<{ origins?: string[]; permissions?: string[]; data_collection?: string[] }>;
  onAdded?: { addListener(listener: (permissions: PermissionsRequest) => void): void };
  onRemoved?: { addListener(listener: (permissions: PermissionsRequest) => void): void };
}

export interface RuntimeApiLike {
  id: string;
  getURL(path: string): string;
  getManifest(): ManifestLike;
  onInstalled?: { addListener(listener: (details?: { reason?: string }) => void): void };
  onStartup?: { addListener(listener: () => void): void };
  onMessage: {
    addListener(
      listener: (
        message: unknown,
        sender: MessageSenderLike,
        sendResponse: (response: unknown) => void,
      ) => boolean | void,
    ): void;
  };
  openOptionsPage(): Promise<void> | void;
  sendMessage(message: unknown): Promise<unknown>;
  setUninstallURL?(url: string): Promise<void> | void;
}

export interface AlarmLike {
  name: string;
  scheduledTime?: number;
  periodInMinutes?: number;
}

export interface AlarmsApiLike {
  create(name: string, alarmInfo: { delayInMinutes?: number; periodInMinutes?: number; when?: number }): Promise<void> | void;
  get(name: string): Promise<AlarmLike | undefined> | AlarmLike | undefined;
  clear(name: string): Promise<boolean> | boolean | void;
  onAlarm: { addListener(listener: (alarm: AlarmLike) => void): void };
}

export interface TabsApiLike {
  create?(options: { url: string }): Promise<unknown> | unknown;
}

export interface ExtensionApiLike {
  isAllowedIncognitoAccess?(): Promise<boolean> | boolean;
}

export interface BrowserApiLike {
  runtime: RuntimeApiLike;
  permissions: PermissionsApiLike;
  alarms?: AlarmsApiLike;
  tabs?: TabsApiLike;
  extension?: ExtensionApiLike;
}

interface BrowserGlobals {
  browser?: BrowserApiLike;
  chrome?: BrowserApiLike;
}

export function getBrowserApi(): BrowserApiLike {
  const globals = globalThis as unknown as BrowserGlobals;
  const api = globals.browser ?? globals.chrome;
  if (!api) throw new Error('browser extension API is unavailable');
  return api;
}
