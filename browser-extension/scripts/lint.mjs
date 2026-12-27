// Boundary and UI hygiene gate (plan §8.1): the rule manager alone may touch DNR mutations,
// the API client alone may use the network, and UI pages stay static + CSP-locked.
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { EXT_ROOT } from './lib/paths.mjs';
import { buildManifest } from './lib/extension-manifest.mjs';
import { extensionVersion } from './lib/build.mjs';
import { resolvePublicConfig } from './lib/public-config.mjs';

const violations = [];

function report(file, rule, detail) {
  violations.push(`${file}: ${rule}${detail ? ` — ${detail}` : ''}`);
}

function walk(dir, extensions, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walk(full, extensions, out);
    else if (entry.isFile() && extensions.includes(full.slice(full.lastIndexOf('.')))) out.push(full);
  }
  return out;
}

const TS_RULES = [
  { rule: 'updateDynamicRules only in ruleManager', pattern: /\bupdateDynamicRules\b/g, allowed: ['src/core/filtering/ruleManager.ts'] },
  { rule: 'network only in api client', pattern: /\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bWebSocket\b|\bEventSource\b/g, allowed: ['src/core/api/client.ts'] },
  { rule: 'dynamic code execution banned', pattern: /\beval\s*\(|\bnew\s+Function\b|\bdocument\.write\s*\(/g },
  { rule: 'HTML sink banned', pattern: /\.innerHTML\b|\.outerHTML\b|\binsertAdjacentHTML\b/g },
  { rule: 'localStorage banned', pattern: /\blocalStorage\b/g },
  { rule: 'sessionStorage only in blocked page', pattern: /\bsessionStorage\b/g, allowed: ['src/ui/blocked/blocked.ts'] },
  { rule: 'UI must not touch IndexedDB', pattern: /\bindexedDB\b/g, uiOnly: true },
  { rule: 'UI must not use WebCrypto directly', pattern: /\bcrypto\.subtle\b/g, uiOnly: true },
];

const tsFiles = walk(resolve(EXT_ROOT, 'src'), ['.ts']);
for (const file of tsFiles) {
  const rel = relative(EXT_ROOT, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  const isUi = rel.startsWith('src/ui/');
  for (const check of TS_RULES) {
    if (check.uiOnly && !isUi) continue;
    if (check.allowed && check.allowed.includes(rel)) continue;
    const matches = text.match(check.pattern);
    if (matches) report(rel, check.rule, matches[0]);
  }
}

const CSP_REQUIRED = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
];

const htmlFiles = walk(resolve(EXT_ROOT, 'src', 'ui'), ['.html']);
for (const file of htmlFiles) {
  const rel = relative(EXT_ROOT, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');

  const csp = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(text);
  if (!csp) report(rel, 'CSP meta missing');
  else {
    for (const directive of CSP_REQUIRED) {
      if (!csp[1].includes(directive)) report(rel, 'CSP directive missing', directive);
    }
    if (/unsafe-inline|unsafe-eval/.test(csp[1])) report(rel, 'CSP must not allow unsafe sources');
  }

  for (const match of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\bsrc=/.test(match[1])) report(rel, 'inline script tag');
    if (match[2].trim().length > 0) report(rel, 'inline script body');
  }

  for (const tag of text.matchAll(/<[a-z][^>]*>/gi)) {
    if (/\sstyle\s*=/i.test(tag[0])) report(rel, 'inline style attribute');
    if (/\son[a-z]+\s*=/i.test(tag[0])) report(rel, 'inline event handler');
    if (/javascript\s*:/i.test(tag[0])) report(rel, 'javascript: URL');
  }
}

for (const family of ['chromium', 'firefox']) {
  try {
    buildManifest(family, { version: extensionVersion(), config: resolvePublicConfig(process.env, family) });
  } catch (error) {
    report(`src/${family}/manifest.json`, 'manifest invalid', error.message);
  }
}

if (violations.length > 0) {
  for (const line of violations) process.stderr.write(`lint: ${line}\n`);
  process.exit(1);
}
console.log(`lint ok: ${tsFiles.length} TypeScript files, ${htmlFiles.length} HTML pages, 2 manifests`);
