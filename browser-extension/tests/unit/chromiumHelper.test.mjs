// Step 15c (D2 owner decision): Chrome/Brave install helper — browser detection, target
// selection, unpacked-folder resolution and the chrome://extensions launch command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXTENSIONS_URL,
  detectBrowsers,
  findUnpackedDir,
  openExtensionsPage,
  pickBrowser,
} from '../../distribution/install-chromium-helper.mjs';

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MAC_BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';

test('darwin detection finds Chrome and Brave under /Applications', () => {
  const installed = new Set([MAC_CHROME, MAC_BRAVE]);
  const found = detectBrowsers({ platform: 'darwin', env: { HOME: '/Users/x' }, exists: (p) => installed.has(p) });
  assert.deepEqual(found.map((b) => b.id), ['chrome', 'brave']);
  assert.equal(found[0].path, MAC_CHROME);
  assert.equal(found[0].name, 'Google Chrome');
});

test('darwin detection falls back to ~/Applications', () => {
  const homeBrave = '/Users/x/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
  const found = detectBrowsers({ platform: 'darwin', env: { HOME: '/Users/x' }, exists: (p) => p === homeBrave });
  assert.deepEqual(found.map((b) => b.id), ['brave']);
  assert.equal(found[0].path, homeBrave);
});

test('darwin detection returns nothing when neither browser is installed', () => {
  assert.deepEqual(detectBrowsers({ platform: 'darwin', env: { HOME: '/Users/x' }, exists: () => false }), []);
});

test('win32 detection checks ProgramFiles, ProgramFiles(x86) and LOCALAPPDATA', () => {
  const localChrome = 'C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  const instBrave = 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
  const found = detectBrowsers({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' },
    exists: (p) => p === localChrome || p === instBrave,
  });
  assert.deepEqual(found.map((b) => b.id), ['chrome', 'brave']);
  assert.equal(found[0].path, localChrome);
  assert.equal(found[1].path, instBrave);
});

test('linux detection uses PATH lookups for chrome and brave commands', () => {
  const found = detectBrowsers({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    which: (cmd) => (cmd === 'brave-browser' ? '/usr/bin/brave-browser' : null),
    exists: () => true,
  });
  assert.deepEqual(found.map((b) => b.id), ['brave']);
  assert.equal(found[0].path, '/usr/bin/brave-browser');
});

test('pickBrowser prefers Chrome, honours --browser and rejects a missing browser', () => {
  const chrome = { id: 'chrome', name: 'Google Chrome', path: '/c' };
  const brave = { id: 'brave', name: 'Brave', path: '/b' };
  assert.equal(pickBrowser([brave, chrome], null).id, 'chrome');
  assert.equal(pickBrowser([brave, chrome], 'brave').id, 'brave');
  assert.equal(pickBrowser([brave], null).id, 'brave');
  assert.throws(() => pickBrowser([chrome], 'brave'), /Brave is not installed or not detected \(found: Google Chrome\)/);
});

test('findUnpackedDir finds manifest.json in cwd or an extracted myexodus-chromium folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-helper-'));
  const empty = join(root, 'empty');
  mkdirSync(empty);
  assert.equal(findUnpackedDir(empty), null);

  const extracted = join(root, 'myexodus-chromium-1.0.0');
  mkdirSync(extracted);
  writeFileSync(join(extracted, 'manifest.json'), '{}');
  assert.equal(findUnpackedDir(root), extracted);
  assert.equal(findUnpackedDir(extracted), extracted);
});

test('openExtensionsPage launches the browser binary with chrome://extensions/ and unrefs', () => {
  assert.equal(EXTENSIONS_URL, 'chrome://extensions/');
  const calls = [];
  const child = new EventEmitter();
  child.unref = () => calls.push(['unref']);
  const spawnImpl = (cmd, args, options) => {
    calls.push([cmd, args, options]);
    return child;
  };
  openExtensionsPage({ id: 'chrome', name: 'Google Chrome', path: '/x/chrome' }, { spawnImpl });
  assert.deepEqual(calls[0], ['/x/chrome', [EXTENSIONS_URL], { detached: true, stdio: 'ignore' }]);
  child.emit('spawn');
  assert.deepEqual(calls[1], ['unref']);
});
