#!/usr/bin/env node
// Source adapters for the Domain Intelligence dataset (plan §8.3, DR-01–DR-03).
//
// Fetches only the approved feeds over a fixed host allowlist, with bounded retries,
// conditional GETs where the upstream supports them, the IPFire one-hour minimum fetch
// interval, Bon-Appetit meta.json filename resolution under a pinned commit, and the
// upstream allowlist subtraction. Writes the compiler input plus the full provenance
// manifest and the attribution notice that ships with the compiled artifact.
//
// Usage: node tools/domain-dataset/fetch-sources.mjs [--out sources.json]
//          [--manifest provenance.json] [--attribution ATTRIBUTION.txt] [--cache .cache]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeHostname } from './normalize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argValue = (name, fallback = null) => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
};
const cacheDir = resolve(argValue('--cache', join(HERE, '.cache')));
const outPath = resolve(argValue('--out', join(cacheDir, 'out', 'sources.json')));
const manifestPath = resolve(argValue('--manifest', join(cacheDir, 'out', 'provenance.json')));
const attributionPath = resolve(argValue('--attribution', join(cacheDir, 'out', 'ATTRIBUTION.txt')));

// DR-02: fixed outbound host allowlist. Redirects are re-checked against it.
const ALLOWED_HOSTS = new Set(['dbl.ipfire.org', 'raw.githubusercontent.com', 'api.github.com']);
const RETRIES = 3;
const TIMEOUT_MS = 60_000;
const IPFIRE_MIN_INTERVAL_S = 3_600;
const USER_AGENT = 'MyExodus-dataset-builder/1.0 (+https://github.com/Musila-ke/MyExodus)';
const LICENSE_ID = 'CC-BY-SA-4.0';
const IPFIRE_LICENCE_URL = 'https://www.ipfire.org/dbl/faq';
const BON_APPETIT = {
  owner: 'Bon-Appetit',
  repo: 'porn-domains',
  branch: 'main',
  licenceUrl: 'https://github.com/Bon-Appetit/porn-domains/blob/main/LICENSE',
};

// DR-01 mapping: only these feeds contribute; news has no approved source.
const IPFIRE_CATEGORIES = [
  ['social', 'social'],
  ['porn', 'adult'],
  ['gambling', 'betting'],
  ['streaming', 'video'],
  ['shopping', 'shopping'],
];

const statePath = join(cacheDir, 'state.json');
let state = {};
if (existsSync(statePath)) {
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    state = {};
  }
}
function saveState() {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
}

function assertUrlAllowed(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error(`non-https URL: ${url}`);
  if (!ALLOWED_HOSTS.has(u.hostname)) throw new Error(`host not allowlisted: ${u.hostname}`);
  return u;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpGet(url, headers = {}) {
  assertUrlAllowed(url);
  let lastError = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    let retryable = false;
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': USER_AGENT, ...headers },
      });
      if (res.redirected) assertUrlAllowed(res.url); // DR-02: redirects limited to approved hosts
      if (res.status === 200 || res.status === 304) return res;
      lastError = new Error(`HTTP ${res.status} for ${url}`);
      retryable = res.status === 429 || res.status >= 500;
      if (retryable) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : attempt * 2000;
        await sleep(Math.min(waitMs, 30_000));
      }
    } catch (err) {
      lastError = err;
      retryable = true;
      if (attempt < RETRIES) await sleep(attempt * 2000);
    }
    if (!retryable) break;
  }
  throw lastError ?? new Error(`fetch failed: ${url}`);
}

/**
 * Fetch with a local cache. `minIntervalSeconds` enforces DR-02's one-hour floor for
 * IPFire lists (a fresh cache is served without touching the network). `immutable`
 * marks commit-pinned URLs whose bytes can never change for that URL.
 */
async function fetchDocument(url, { name, minIntervalSeconds = 0, immutable = false }) {
  assertUrlAllowed(url);
  const cacheFile = join(cacheDir, name);
  const entry = state[url];

  if (entry && existsSync(cacheFile)) {
    const ageS = Date.now() / 1000 - entry.fetchedAtUtc;
    if (immutable || (minIntervalSeconds > 0 && ageS < minIntervalSeconds)) {
      return { bytes: readFileSync(cacheFile), provenance: { ...entry, file: cacheFile, fromCache: true } };
    }
  }

  const headers = {};
  if (entry?.etag) headers['if-none-match'] = entry.etag;
  if (entry?.lastModified) headers['if-modified-since'] = entry.lastModified;
  const res = await httpGet(url, headers);

  if (res.status === 304) {
    if (!entry || !existsSync(cacheFile)) throw new Error(`304 without a cache for ${url}`);
    state[url] = { ...entry, validatedAtUtc: Math.floor(Date.now() / 1000) };
    saveState();
    return { bytes: readFileSync(cacheFile), provenance: { ...state[url], file: cacheFile, fromCache: true } };
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, bytes);
  const nowUtc = Math.floor(Date.now() / 1000);
  state[url] = {
    url,
    finalUrl: res.url,
    etag: res.headers.get('etag'),
    lastModified: res.headers.get('last-modified'),
    fetchedAtUtc: nowUtc,
    validatedAtUtc: nowUtc,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    file: cacheFile,
  };
  saveState();
  console.error(`fetched ${url} (${bytes.length} bytes)`);
  return { bytes, provenance: { ...state[url], fromCache: false } };
}

function parseDomains(bytes) {
  const out = [];
  for (const raw of bytes.toString('utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // Tolerates hosts-file lines ("0.0.0.0 example.com") without inventing semantics.
    out.push(line.split(/\s+/).pop().toLowerCase());
  }
  return out;
}

const atOrUnder = (host, roots) => {
  let candidate = host;
  for (;;) {
    if (roots.has(candidate)) return true;
    const dot = candidate.indexOf('.');
    if (dot < 0) return false;
    candidate = candidate.slice(dot + 1);
  }
};

function checkRawUrl(url) {
  const u = assertUrlAllowed(url);
  const m = u.pathname.match(/^\/Bon-Appetit\/porn-domains\/([0-9a-f]{40})\//);
  if (!m) throw new Error(`unexpected Bon-Appetit raw URL: ${url}`);
  return m[1];
}

const sources = [];
const manifestSources = [];
const entries = (domains, category) => domains.map((domain) => ({ domain, category }));

for (const [upstream, category] of IPFIRE_CATEGORIES) {
  const url = `https://dbl.ipfire.org/lists/${upstream}/domains.txt`;
  const { bytes, provenance } = await fetchDocument(url, {
    name: join('ipfire', `${upstream}.txt`),
    minIntervalSeconds: IPFIRE_MIN_INTERVAL_S,
  });
  const domains = parseDomains(bytes);
  const sourceId = `ipfire-dbl-${upstream}`;
  sources.push({ id: sourceId, licence: LICENSE_ID, fetchedAtUtc: provenance.fetchedAtUtc, entries: entries(domains, category) });
  manifestSources.push({
    ...provenance,
    sourceId,
    kind: 'ipfire-dbl',
    upstreamCategory: upstream,
    mappedCategory: category,
    licence: LICENSE_ID,
    licenceUrl: IPFIRE_LICENCE_URL,
    domains: domains.length,
  });
}

// DR-02: pin the commit first, then resolve every generated filename through meta.json
// at that pinned commit. Generated names are never hardcoded.
const commitRes = await httpGet(
  `https://api.github.com/repos/${BON_APPETIT.owner}/${BON_APPETIT.repo}/commits/${BON_APPETIT.branch}`,
  { accept: 'application/vnd.github+json' },
);
const commitSha = (await commitRes.json()).sha;
if (!/^[0-9a-f]{40}$/.test(commitSha ?? '')) throw new Error(`unexpected commit sha: ${commitSha}`);
console.error(`pinned ${BON_APPETIT.repo} commit ${commitSha}`);

const metaUrl = `https://raw.githubusercontent.com/${BON_APPETIT.owner}/${BON_APPETIT.repo}/${commitSha}/meta.json`;
const metaFetch = await fetchDocument(metaUrl, { name: join('bon-appetit', commitSha, 'meta.json'), immutable: true });
const meta = JSON.parse(metaFetch.bytes.toString('utf8'));
const blockUrl = meta?.blocklist?.raw_url;
const allowUrl = meta?.allowlist?.raw_url;
if (!blockUrl || !allowUrl) throw new Error('meta.json is missing blocklist/allowlist raw_url');
const blockCommit = checkRawUrl(blockUrl);
const allowCommit = checkRawUrl(allowUrl);

const blockFetch = await fetchDocument(blockUrl, {
  name: join('bon-appetit', blockCommit, 'block.txt'),
  immutable: true,
});
const allowFetch = await fetchDocument(allowUrl, {
  name: join('bon-appetit', allowCommit, 'allow.txt'),
  immutable: true,
});

// Declared sizes must match the downloaded bytes before anything is trusted.
if (Number(meta.blocklist.size) !== blockFetch.bytes.length) {
  throw new Error(`block size mismatch: meta=${meta.blocklist.size} actual=${blockFetch.bytes.length}`);
}
if (Number(meta.allowlist.size) !== allowFetch.bytes.length) {
  throw new Error(`allow size mismatch: meta=${meta.allowlist.size} actual=${allowFetch.bytes.length}`);
}

// DR-01: the licence is checked at the pinned upstream commit, not inferred.
const licenceUrl = `https://raw.githubusercontent.com/${BON_APPETIT.owner}/${BON_APPETIT.repo}/${blockCommit}/LICENSE`;
const licenceFetch = await fetchDocument(licenceUrl, { name: join('bon-appetit', blockCommit, 'LICENSE'), immutable: true });
const licenceText = licenceFetch.bytes.toString('utf8');
if (!/Attribution-ShareAlike 4\.0 International/i.test(licenceText)) {
  throw new Error('pinned LICENSE is not CC BY-SA 4.0; DR-01 excludes this source');
}

const blockDomains = parseDomains(blockFetch.bytes);
const allowDomains = parseDomains(allowFetch.bytes);
const allowRoots = new Set(allowDomains.map((d) => normalizeHostname(d)).filter(Boolean));
const keptDomains = blockDomains.filter((raw) => {
  const host = normalizeHostname(raw);
  return !(host && atOrUnder(host, allowRoots));
});
console.error(`bon-appetit: ${blockDomains.length} blocked, ${blockDomains.length - keptDomains.length} removed by the upstream allowlist`);

const blockSourceId = 'bon-appetit-block';
sources.push({ id: blockSourceId, licence: LICENSE_ID, fetchedAtUtc: blockFetch.provenance.fetchedAtUtc, entries: entries(keptDomains, 'adult') });
manifestSources.push({
  ...blockFetch.provenance,
  sourceId: blockSourceId,
  kind: 'bon-appetit-block',
  pinnedCommit: commitSha,
  dataCommit: blockCommit,
  mappedCategory: 'adult',
  licence: LICENSE_ID,
  licenceUrl: BON_APPETIT.licenceUrl,
  licenceSha256: licenceFetch.provenance.sha256,
  upstreamLines: meta.blocklist.lines,
  upstreamUpdated: meta.blocklist.updated,
  domainsBeforeAllowlist: blockDomains.length,
  domainsAfterAllowlist: keptDomains.length,
});
manifestSources.push({
  ...allowFetch.provenance,
  sourceId: 'bon-appetit-allow',
  kind: 'bon-appetit-allow',
  pinnedCommit: commitSha,
  dataCommit: allowCommit,
  note: 'upstream allowlist; subtracted from the blocklist, never added as entries',
  licence: LICENSE_ID,
  licenceUrl: BON_APPETIT.licenceUrl,
  upstreamLines: meta.allowlist.lines,
  domains: allowDomains.length,
});

const generatedAtUtc = Math.floor(Date.now() / 1000);
const manifest = {
  generatedAtUtc,
  hostAllowlist: [...ALLOWED_HOSTS],
  categorySources: Object.fromEntries([
    ...IPFIRE_CATEGORIES.map(([upstream, category]) => [
      category,
      manifestSources.filter((s) => s.sourceId === `ipfire-dbl-${upstream}`).map((s) => s.sourceId),
    ]),
    ['adult', ['ipfire-dbl-porn', blockSourceId]],
    ['news', []],
  ]),
  sources: manifestSources,
};
mkdirSync(dirname(manifestPath), { recursive: true });
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

const attribution = [
  'MyExodus domain-category dataset: attribution and licence notice',
  '',
  `Generated at ${new Date(generatedAtUtc * 1000).toISOString()} from:`,
  `- IPFire DBL (https://www.ipfire.org/dbl), categories social, porn, gambling, streaming, shopping.`,
  `  Licensed ${LICENSE_ID} (${IPFIRE_LICENCE_URL}).`,
  `- Bon-Appetit/porn-domains (https://github.com/${BON_APPETIT.owner}/${BON_APPETIT.repo}),`,
  `  commit ${commitSha}. "Bon-Appetit/porn-domains is licensed under CC BY-SA 4.0"`,
  `  (https://creativecommons.org/licenses/by-sa/4.0/).`,
  '',
  'The compiled dataset is a derivative work of these sources and is distributed under',
  `CC BY-SA 4.0. The MyExodus application code is licensed separately.`,
  '',
].join('\n');
writeFileSync(attributionPath, attribution);

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ generatedAtUtc, sources }, null, 2) + '\n');

console.log(
  JSON.stringify({
    ok: true,
    out: outPath,
    manifest: manifestPath,
    attribution: attributionPath,
    sourceCount: sources.length,
    totals: Object.fromEntries(sources.map((s) => [s.id, s.entries.length])),
    rowsBeforeCompile: sources.reduce((n, s) => n + s.entries.length, 0),
  }),
);
