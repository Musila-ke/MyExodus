#!/usr/bin/env node
// D2 (owner decision 2026-12-27): Chrome and Brave install from the GitHub Releases ZIP.
// Detects installed Chrome/Brave, opens chrome://extensions/ and prints the Load unpacked steps.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

export const EXTENSIONS_URL = 'chrome://extensions/';
const BROWSER_NAMES = { chrome: 'Google Chrome', brave: 'Brave' };

function onPath(cmd, env) {
  for (const dir of (env.PATH || '').split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    const full = join(dir, cmd);
    if (existsSync(full)) return full;
  }
  return null;
}

export function detectBrowsers({
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  which = (cmd) => onPath(cmd, env),
} = {}) {
  const candidates = [];
  if (platform === 'darwin') {
    const roots = ['/Applications', `${env.HOME || ''}/Applications`];
    candidates.push(...roots.map((root) => ['chrome', `${root}/Google Chrome.app/Contents/MacOS/Google Chrome`]));
    candidates.push(...roots.map((root) => ['brave', `${root}/Brave Browser.app/Contents/MacOS/Brave Browser`]));
  } else if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
    candidates.push(...roots.map((root) => ['chrome', `${root}\\Google\\Chrome\\Application\\chrome.exe`]));
    candidates.push(...roots.map((root) => ['brave', `${root}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`]));
  } else {
    for (const [id, cmd] of [
      ['chrome', 'google-chrome'],
      ['chrome', 'google-chrome-stable'],
      ['brave', 'brave-browser'],
      ['brave', 'brave'],
    ]) {
      candidates.push([id, which(cmd)]);
    }
  }
  const found = [];
  for (const [id, path] of candidates) {
    if (!path || found.some((b) => b.id === id) || !exists(path)) continue;
    found.push({ id, name: BROWSER_NAMES[id], path });
  }
  return found;
}

export function pickBrowser(detected, requested) {
  if (requested) {
    const hit = detected.find((b) => b.id === requested);
    if (!hit) {
      const names = detected.map((b) => b.name).join(', ') || 'none';
      throw new Error(`${BROWSER_NAMES[requested] || requested} is not installed or not detected (found: ${names})`);
    }
    return hit;
  }
  return detected.find((b) => b.id === 'chrome') ?? detected[0] ?? null;
}

export function findUnpackedDir(cwd, exists = existsSync, list = readdirSync) {
  if (exists(join(cwd, 'manifest.json'))) return cwd;
  for (const name of list(cwd).sort()) {
    if (/^myexodus-chromium/.test(name) && exists(join(cwd, name, 'manifest.json'))) return join(cwd, name);
  }
  return null;
}

export function openExtensionsPage(browser, { spawnImpl = spawn } = {}) {
  const child = spawnImpl(browser.path, [EXTENSIONS_URL], { detached: true, stdio: 'ignore' });
  child.once('spawn', () => child.unref());
  return child;
}

function main(argv = process.argv.slice(2)) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] ?? null : null;
  };
  const browserArg = arg('--browser');
  const dirArg = arg('--dir');
  const dryRun = argv.includes('--dry-run');

  if (browserArg && !BROWSER_NAMES[browserArg]) {
    console.error('--browser must be chrome or brave');
    return 1;
  }
  const detected = detectBrowsers();
  console.log(`MyExodus install helper — detected: ${detected.map((b) => b.name).join(', ') || 'no Chrome or Brave installation'}`);
  if (detected.length === 0) {
    console.log('Install Google Chrome or Brave, then run this helper again.');
    return 1;
  }
  let browser;
  try {
    browser = pickBrowser(detected, browserArg);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const others = detected.filter((b) => b.id !== browser.id);
  if (!browserArg && others.length > 0) {
    console.log(`Opening ${browser.name}. Pass --browser ${others[0].id} to use ${others[0].name} instead.`);
  }
  const dir = dirArg ? resolve(dirArg) : findUnpackedDir(process.cwd());
  const folder = dir ?? 'the folder you extracted myexodus-chromium-<version>.zip into (it contains manifest.json)';
  console.log(`Opening ${EXTENSIONS_URL} in ${browser.name}.`);
  console.log(`\nIn the Extensions page:\n  1. Turn on Developer mode.\n  2. Click Load unpacked and select: ${folder}\n  3. The MyExodus setup tab opens automatically — grant site access and pair with your MyExodus app there.`);

  if (dryRun) {
    console.log(`\nDry run: would run ${browser.path} ${EXTENSIONS_URL}`);
    return 0;
  }
  const child = openExtensionsPage(browser);
  child.once('error', (error) => {
    console.error(`Could not open ${browser.name}: ${error.message}`);
    process.exitCode = 1;
  });
  return undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = main();
  if (typeof code === 'number') process.exitCode = code;
}
