import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXT_ROOT } from './paths.mjs';
import { resolvePublicConfig } from './public-config.mjs';
import { buildManifest } from './extension-manifest.mjs';

export const BROWSER_FAMILIES = ['chromium', 'firefox'];

const BACKGROUND_ENTRY = {
  chromium: 'src/chromium/background/service-worker.ts',
  firefox: 'src/firefox/background/event-page.ts',
};

const ESBUILD_TARGET = {
  chromium: ['chrome121'],
  firefox: ['firefox149'],
};

// Each page folder holds <name>.html, <name>.css and optionally <name>.ts.
const PAGES = [
  { name: 'popup', script: true },
  { name: 'options', script: true },
  { name: 'pairing', script: true },
  { name: 'blocked', script: true },
  { name: 'onboarding', script: true },
];

const ASSET_DIRS = ['fonts', 'icons', 'logo'];

export function extensionVersion() {
  return JSON.parse(readFileSync(resolve(EXT_ROOT, 'package.json'), 'utf8')).version;
}

export async function buildExtension(family, { env = process.env, outDir } = {}) {
  if (!BROWSER_FAMILIES.includes(family)) throw new Error(`unsupported browser family: ${String(family)}`);
  const config = resolvePublicConfig(env, family);
  const out = outDir ?? resolve(EXT_ROOT, 'build', family);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const common = {
    bundle: true,
    format: 'iife',
    target: ESBUILD_TARGET[family],
    define: { __MX_PUBLIC_CONFIG__: JSON.stringify(config) },
    legalComments: 'none',
    logLevel: 'silent',
    sourcemap: false,
  };

  await build({
    ...common,
    entryPoints: [resolve(EXT_ROOT, BACKGROUND_ENTRY[family])],
    outfile: resolve(out, 'background.js'),
  });

  for (const page of PAGES) {
    cpSync(resolve(EXT_ROOT, `src/ui/${page.name}/${page.name}.html`), resolve(out, `${page.name}.html`));
    cpSync(resolve(EXT_ROOT, `src/ui/${page.name}/${page.name}.css`), resolve(out, `${page.name}.css`));
    if (page.script) {
      await build({
        ...common,
        entryPoints: [resolve(EXT_ROOT, `src/ui/${page.name}/${page.name}.ts`)],
        outfile: resolve(out, `${page.name}.js`),
      });
    }
  }
  cpSync(resolve(EXT_ROOT, 'src/ui/shared/theme.css'), resolve(out, 'theme.css'));
  for (const dir of ASSET_DIRS) {
    cpSync(resolve(EXT_ROOT, 'src/assets', dir), resolve(out, dir), { recursive: true });
  }

  const manifest = buildManifest(family, { version: extensionVersion(), config });
  writeFileSync(resolve(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  return { family, outDir: out, version: manifest.version, config };
}
