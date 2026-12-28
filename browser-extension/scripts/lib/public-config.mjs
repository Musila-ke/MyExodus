// Public build-time configuration (plan §13.7): hosts and public verification keys only.
// Private keys, service account credentials and Android policy keys never belong here.

export const DEFAULT_PUBLIC_CONFIG = Object.freeze({
  apiBaseUrl: 'https://myexodus-53804.web.app',
  datasetBaseUrl: 'https://myexodus-53804.web.app',
  canaryBaseUrl: 'https://myexodus-53804.web.app',
  datasetManifestKey: Object.freeze({
    keyId: 'dataset-manifest-2026-12-27',
    spkiBase64:
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaa1aZ+jWHEFes9uwb5BNq3i5HGhTsym2XlQZaVAZ5l76Bu+i045aTm0/Slb7tyPUJUqqyQFZvNF5w0boRzuWAw==',
  }),
  // ADR #369: VPS control-signing public key (time proofs; revocation receipts at Step 12).
  // Paired with scripts/browser-control-keygen.sh; the private key stays on the VPS.
  controlKey: Object.freeze({
    keyId: 'control-key-2026-12-28',
    spkiBase64:
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1nPN3Cst4Nsim6mYblb6zDhTeqb9nXoSQhlLOIjDnxibLbm4q08+Wc10A51SYU5zqjQfqZYQw/eRyeF4hmXQkg==',
  }),
});

function parseBaseUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error(`${name} must be an https URL (http is allowed only for loopback test hosts)`);
  }
  if (url.search || url.hash) throw new Error(`${name} must not carry a query or fragment`);
  return url.toString().replace(/\/+$/, '');
}

export function resolvePublicConfig(env, browserFamily) {
  if (browserFamily !== 'chromium' && browserFamily !== 'firefox') {
    throw new Error(`unsupported browser family: ${String(browserFamily)}`);
  }
  return {
    browserFamily,
    apiBaseUrl: parseBaseUrl('MX_API_BASE_URL', env.MX_API_BASE_URL ?? DEFAULT_PUBLIC_CONFIG.apiBaseUrl),
    datasetBaseUrl: parseBaseUrl('MX_DATASET_BASE_URL', env.MX_DATASET_BASE_URL ?? DEFAULT_PUBLIC_CONFIG.datasetBaseUrl),
    canaryBaseUrl: parseBaseUrl('MX_CANARY_BASE_URL', env.MX_CANARY_BASE_URL ?? DEFAULT_PUBLIC_CONFIG.canaryBaseUrl),
    datasetManifestKey: {
      keyId: env.MX_DATASET_MANIFEST_KEY_ID ?? DEFAULT_PUBLIC_CONFIG.datasetManifestKey.keyId,
      spkiBase64: env.MX_DATASET_MANIFEST_KEY_SPKI_B64 ?? DEFAULT_PUBLIC_CONFIG.datasetManifestKey.spkiBase64,
    },
    controlKey: {
      keyId: env.MX_CONTROL_KEY_ID ?? DEFAULT_PUBLIC_CONFIG.controlKey.keyId,
      spkiBase64: env.MX_CONTROL_KEY_SPKI_B64 ?? DEFAULT_PUBLIC_CONFIG.controlKey.spkiBase64,
    },
  };
}

export function hostPermissionPatterns(config) {
  const origins = [config.apiBaseUrl, config.datasetBaseUrl, config.canaryBaseUrl].map(
    (base) => new URL(base).origin + '/*',
  );
  return [...new Set(origins)];
}
