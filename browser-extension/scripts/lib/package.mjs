import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { EXT_ROOT } from './paths.mjs';
import { createZip } from './zip.mjs';
import { BROWSER_FAMILIES } from './build.mjs';

function collectFiles(dir, base, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, base, out);
    else if (entry.isFile()) out.push({ name: relative(base, full).split(sep).join('/'), data: readFileSync(full) });
    else throw new Error(`unsupported file type in extension build: ${full}`);
  }
  return out;
}

export function packageExtension(family) {
  if (!BROWSER_FAMILIES.includes(family)) throw new Error(`unsupported browser family: ${String(family)}`);
  const distDir = resolve(EXT_ROOT, 'build', family);
  const manifestPath = resolve(distDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`build/${family}/manifest.json is missing; run the build for ${family} first`);

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
    throw new Error(`build/${family}/manifest.json has no version`);
  }

  const entries = collectFiles(distDir, distDir, []);
  const zip = createZip(entries);
  const fileName = `myexodus-${family}-${manifest.version}.zip`;
  const zipPath = resolve(EXT_ROOT, 'build', fileName);
  mkdirSync(resolve(EXT_ROOT, 'build'), { recursive: true });
  writeFileSync(zipPath, zip);

  return { family, version: manifest.version, fileName, zipPath, entryCount: entries.length, zipBytes: zip.length };
}
