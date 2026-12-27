// Materializes the Step 0 prototype extensions into a given directory.
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROTO_DIR = resolve(HERE, '../proto');

const FILE_TEMPLATES = {
  chromium: ['manifest.chromium.json'],
  firefox: ['manifest.firefox.json'],
};

export function buildExtension({
  family,
  destDir,
  serverPort,
  version = '0.0.1',
  requireAllUrls = true,
}) {
  mkdirSync(destDir, { recursive: true });
  for (const f of ['background.js', 'blocked.html', 'blocked.js', 'options.html', 'options.js']) {
    copyFileSync(join(PROTO_DIR, f), join(destDir, f));
  }
  writeFileSync(
    join(destDir, 'config.js'),
    `globalThis.MX_CONFIG = ${JSON.stringify({ server: `http://127.0.0.1:${serverPort}`, family })};\n`,
  );
  const tplPath = join(PROTO_DIR, FILE_TEMPLATES[family][0]);
  const manifest = JSON.parse(readFileSync(tplPath, 'utf8'));
  manifest.version = version;
  manifest.host_permissions = manifest.host_permissions.filter((h) => h !== '__ALL_URLS_IF_REQUIRED__');
  if (requireAllUrls) manifest.host_permissions.push('<all_urls>');
  manifest.optional_host_permissions = manifest.optional_host_permissions.filter((h) => h !== '__OPTIONAL_ALL_URLS__');
  if (!requireAllUrls) manifest.optional_host_permissions.push('<all_urls>');
  writeFileSync(join(destDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return destDir;
}

export function buildSecondExtension({ family, destDir }) {
  mkdirSync(destDir, { recursive: true });
  copyFileSync(join(PROTO_DIR, 'second/sw.js'), join(destDir, 'sw.js'));
  copyFileSync(join(PROTO_DIR, `second/manifest.${family}.json`), join(destDir, 'manifest.json'));
  return destDir;
}

export function zipDir(dir, outXpi) {
  if (existsSync(outXpi)) spawnSync('rm', ['-f', outXpi]);
  const r = spawnSync('zip', ['-qr', outXpi, '.'], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`zip failed: ${r.stderr}`);
  return outXpi;
}

export { readdirSync };
