// Shared manifest fragments → per-browser manifest (plan §4.2 as amended by Revision 2.1 §2.4).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXT_ROOT } from './paths.mjs';
import { hostPermissionPatterns } from './public-config.mjs';

export const REQUIRED_PERMISSIONS = ['declarativeNetRequest', 'storage', 'alarms', 'unlimitedStorage'];
export const FORBIDDEN_PERMISSIONS = [
  'declarativeNetRequestWithHostAccess',
  'declarativeNetRequestFeedback',
  'webRequest',
  'webRequestBlocking',
  'tabs',
  'scripting',
  'nativeMessaging',
];

function readJson(relPath) {
  return JSON.parse(readFileSync(resolve(EXT_ROOT, relPath), 'utf8'));
}

export function buildManifest(family, { version, config }) {
  const shared = readJson('src/manifest.shared.json');
  const fragment = readJson(`src/${family}/manifest.json`);
  const manifest = {
    ...shared,
    ...fragment,
    version,
    host_permissions: hostPermissionPatterns(config),
  };
  validateManifest(family, manifest, { expectCanaryOrigin: new URL(config.canaryBaseUrl).origin });
  return manifest;
}

export function validateManifest(family, manifest, { expectCanaryOrigin } = {}) {
  const require = (condition, message) => {
    if (!condition) throw new Error(`manifest (${family}): ${message}`);
  };
  require(family === 'chromium' || family === 'firefox', 'unknown family');
  require(manifest.manifest_version === 3, 'manifest_version must be 3');
  require(typeof manifest.name === 'string' && manifest.name.length > 0, 'name is required');
  require(/^\d+(\.\d+){0,3}$/.test(manifest.version ?? ''), 'version must be 1-4 dotted integers');

  const permissions = manifest.permissions ?? [];
  for (const required of REQUIRED_PERMISSIONS) {
    require(permissions.includes(required), `required permission missing: ${required}`);
  }
  for (const forbidden of FORBIDDEN_PERMISSIONS) {
    require(!permissions.includes(forbidden), `forbidden permission present: ${forbidden}`);
  }
  require(permissions.length === REQUIRED_PERMISSIONS.length, 'only the four required permissions may be declared');
  require(manifest.optional_host_permissions?.includes('<all_urls>'), 'optional_host_permissions must include <all_urls>');
  require(!(manifest.host_permissions ?? []).includes('<all_urls>'), '<all_urls> must not be a required host permission');
  require(manifest.content_scripts === undefined, 'content scripts are not allowed');
  require(manifest.incognito !== 'split', 'private-window split unsupported');

  const hosts = manifest.host_permissions ?? [];
  require(hosts.length > 0 && hosts.every((h) => h.startsWith('https://') || h.startsWith('http://127.0.0.1')), 'host permissions must be fixed HTTPS origins');
  if (expectCanaryOrigin) require(hosts.includes(expectCanaryOrigin + '/*'), 'canary origin must be a fixed host permission');

  const war = manifest.web_accessible_resources;
  require(Array.isArray(war) && war.some((entry) => entry.resources?.includes('blocked.html')), 'blocked.html must be web-accessible');
  require(war.every((entry) => entry.matches?.includes('<all_urls>')), 'web-accessible resources must match <all_urls>');
  require(!war.some((entry) => entry.resources?.includes('blocked.html') && entry.extension_ids), 'blocked.html must not be restricted to extension_ids');

  const background = manifest.background ?? {};
  if (family === 'chromium') {
    require(manifest.minimum_chrome_version === '121', 'minimum_chrome_version must be "121"');
    require(background.service_worker === 'background.js', 'background.service_worker must point to the compiled worker');
    require(background.scripts === undefined, 'background.scripts is not allowed on chromium');
    require(manifest.incognito === undefined || manifest.incognito === 'spanning', 'chromium incognito must be default spanning');
  } else {
    require(background.scripts?.includes('background.js'), 'background.scripts must include the compiled event page');
    require(background.service_worker === undefined, 'background.service_worker is not allowed on firefox');
    require(manifest.incognito === 'spanning', 'firefox incognito must be spanning');
    const gecko = manifest.browser_specific_settings?.gecko;
    require(typeof gecko?.id === 'string' && gecko.id.length > 0, 'gecko.id is required');
    require(gecko?.strict_min_version === '149.0', 'gecko.strict_min_version must be "149.0"');
    const dc = gecko?.data_collection_permissions;
    require(Array.isArray(dc?.required) && dc.required.length === 1 && dc.required[0] === 'none', 'data_collection_permissions.required must be ["none"]');
    require(dc?.optional?.includes('websiteActivity') && dc.optional?.includes('technicalAndInteraction'), 'optional collection permissions missing');
  }
  return manifest;
}
