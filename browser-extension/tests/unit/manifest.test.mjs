// Step 5 unit coverage (plan §4.2, §13.7; Revision 2.1 §2.4; D8):
// manifest fragments, public build-time config overrides and validation invariants.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PUBLIC_CONFIG,
  hostPermissionPatterns,
  resolvePublicConfig,
} from '../../scripts/lib/public-config.mjs';
import {
  buildManifest,
  FORBIDDEN_PERMISSIONS,
  REQUIRED_PERMISSIONS,
  validateManifest,
} from '../../scripts/lib/extension-manifest.mjs';

const VERSION = '0.1.0';

function manifestFor(family, env = {}) {
  return buildManifest(family, { version: VERSION, config: resolvePublicConfig(env, family) });
}

test('default public config pins the production Firebase host and dataset key', () => {
  assert.equal(DEFAULT_PUBLIC_CONFIG.apiBaseUrl, 'https://myexodus-53804.web.app');
  assert.equal(DEFAULT_PUBLIC_CONFIG.datasetBaseUrl, 'https://myexodus-53804.web.app');
  assert.equal(DEFAULT_PUBLIC_CONFIG.canaryBaseUrl, 'https://myexodus-53804.web.app');
  const config = resolvePublicConfig({}, 'chromium');
  assert.deepEqual(hostPermissionPatterns(config), ['https://myexodus-53804.web.app/*']);
  assert.equal(config.browserFamily, 'chromium');
  assert.equal(config.datasetManifestKey.spkiBase64, DEFAULT_PUBLIC_CONFIG.datasetManifestKey.spkiBase64);
});

test('public config overrides validate URLs and key material', () => {
  const loopback = resolvePublicConfig(
    { MX_API_BASE_URL: 'http://127.0.0.1:5001/proj/us-central1/', MX_DATASET_MANIFEST_KEY_ID: 'test-key' },
    'firefox',
  );
  assert.equal(loopback.apiBaseUrl, 'http://127.0.0.1:5001/proj/us-central1');
  assert.equal(loopback.datasetManifestKey.keyId, 'test-key');
  assert.deepEqual(hostPermissionPatterns(loopback), [
    'http://127.0.0.1:5001/*',
    'https://myexodus-53804.web.app/*',
  ]);

  assert.throws(() => resolvePublicConfig({ MX_API_BASE_URL: 'http://example.com' }, 'chromium'), /https URL/);
  assert.throws(() => resolvePublicConfig({ MX_API_BASE_URL: 'https://example.com/?a=1' }, 'chromium'), /query or fragment/);
  assert.throws(() => resolvePublicConfig({ MX_API_BASE_URL: 'https://example.com/#x' }, 'chromium'), /query or fragment/);
  assert.throws(() => resolvePublicConfig({ MX_API_BASE_URL: 'not a url' }, 'chromium'), /absolute URL/);
  assert.throws(() => resolvePublicConfig({}, 'safari'), /unsupported browser family/);
});

test('chromium manifest matches the Rev 2.1 contract', () => {
  const manifest = manifestFor('chromium');
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, VERSION);
  assert.deepEqual(manifest.permissions, REQUIRED_PERMISSIONS);
  assert.deepEqual(manifest.optional_host_permissions, ['<all_urls>']);
  assert.deepEqual(manifest.host_permissions, ['https://myexodus-53804.web.app/*']);
  assert.deepEqual(manifest.background, { service_worker: 'background.js' });
  assert.equal(manifest.minimum_chrome_version, '121');
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.incognito, undefined);
  assert.ok(manifest.web_accessible_resources.some((entry) => entry.resources.includes('blocked.html')));
  for (const forbidden of FORBIDDEN_PERMISSIONS) assert.ok(!manifest.permissions.includes(forbidden));
  assert.ok(!JSON.stringify(manifest).includes('declarativeNetRequestWithHostAccess'));
});

test('firefox manifest carries gecko identity, event page and data collection declarations', () => {
  const manifest = manifestFor('firefox');
  assert.deepEqual(manifest.background, { scripts: ['background.js'] });
  assert.equal(manifest.incognito, 'spanning');
  const gecko = manifest.browser_specific_settings.gecko;
  assert.equal(gecko.strict_min_version, '149.0');
  assert.match(gecko.id, /^[^@\s]+@[^@\s]+$/);
  assert.deepEqual(gecko.data_collection_permissions.required, ['none']);
  assert.deepEqual(gecko.data_collection_permissions.optional, ['websiteActivity', 'technicalAndInteraction']);
  assert.equal(manifest.minimum_chrome_version, undefined);
});

test('validateManifest rejects contract violations', () => {
  const chromium = manifestFor('chromium');
  const firefox = manifestFor('firefox');
  const mutate = (base, change) => {
    const copy = structuredClone(base);
    change(copy);
    return copy;
  };

  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => m.permissions.push('notifications'))), /only the four required/);
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => m.permissions.push('tabs'))), /forbidden permission/);
  assert.throws(
    () => validateManifest('chromium', mutate(chromium, (m) => m.permissions.push('declarativeNetRequestWithHostAccess'))),
    /forbidden permission/,
  );
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => { m.host_permissions = ['<all_urls>']; })), /must not be a required host/);
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => { m.content_scripts = []; })), /content scripts/);
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => { m.incognito = 'split'; })), /private-window/);
  assert.doesNotThrow(() => validateManifest('chromium', mutate(chromium, (m) => { m.incognito = 'spanning'; })));
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => { m.incognito = 'not_allowed'; })), /chromium incognito/);
  assert.throws(() => validateManifest('firefox', mutate(firefox, (m) => { m.incognito = 'not_allowed'; })), /firefox incognito/);
  assert.throws(() => validateManifest('firefox', mutate(firefox, (m) => { m.incognito = 'split'; })), /private-window/);
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => { m.background = { scripts: ['background.js'] }; })), /service_worker/);
  assert.throws(() => validateManifest('chromium', mutate(chromium, (m) => { m.minimum_chrome_version = '120'; })), /minimum_chrome_version/);
  assert.throws(
    () => validateManifest('chromium', mutate(chromium, (m) => { m.web_accessible_resources[0].extension_ids = ['abc']; })),
    /extension_ids/,
  );
  assert.throws(
    () => validateManifest('firefox', mutate(firefox, (m) => { m.browser_specific_settings.gecko.strict_min_version = '148.0'; })),
    /strict_min_version/,
  );
  assert.throws(
    () => validateManifest('firefox', mutate(firefox, (m) => { m.browser_specific_settings.gecko.data_collection_permissions.required = ['websiteActivity']; })),
    /data_collection_permissions\.required/,
  );
  assert.throws(
    () => validateManifest('firefox', mutate(firefox, (m) => { delete m.browser_specific_settings.gecko.id; })),
    /gecko\.id/,
  );
  assert.throws(
    () => validateManifest('chromium', chromium, { expectCanaryOrigin: 'https://canary.example' }),
    /canary origin/,
  );
  assert.doesNotThrow(() => validateManifest('chromium', chromium, { expectCanaryOrigin: 'https://myexodus-53804.web.app' }));
});
