// Public runtime configuration injected at build time from scripts/lib/public-config.mjs.
// Hosts and public verification keys only; never secrets.

export type BrowserFamily = 'chromium' | 'firefox';

export interface PinnedKey {
  keyId: string;
  spkiBase64: string;
}

export interface PublicConfig {
  browserFamily: BrowserFamily;
  apiBaseUrl: string;
  datasetBaseUrl: string;
  canaryBaseUrl: string;
  datasetManifestKey: PinnedKey;
  controlKey: PinnedKey;
}

declare const __MX_PUBLIC_CONFIG__: PublicConfig;

export const PUBLIC_CONFIG: PublicConfig = __MX_PUBLIC_CONFIG__;
