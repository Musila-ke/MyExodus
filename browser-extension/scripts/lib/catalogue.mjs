// Authoritative Android catalogue export for the browser-extension dataset pack (plan §4.12,
// §8.2): read-only on the source database, the identical shared UTS #46 normalizer and the
// pinned PSL, quarantine invalid rows with reason + source reference, and a deterministic
// build report. Shared by step0/export-catalogue.mjs and scripts/build-dataset.mjs.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeHostname } from '../../../tools/domain-dataset/normalize.mjs';
import { loadPsl } from '../../step0/lib/psl.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../..');

export const DEFAULT_DB_PATH = resolve(REPO_ROOT, 'tools/domain-dataset/out/domain_dataset_5.db');
export const DEFAULT_PSL_PATH = resolve(REPO_ROOT, 'app/src/main/assets/public_suffix_list.dat');
export const DEFAULT_NORMALIZER_PATH = resolve(REPO_ROOT, 'tools/domain-dataset/normalize.mjs');
export const DEFAULT_ATTRIBUTION_PATH = resolve(REPO_ROOT, 'tools/domain-dataset/.cache/out/ATTRIBUTION.txt');

// D8: canary host is reserved exclusively for the enforcement self-test, excluded from
// every category and allow-list (plan §4.2/§4.3).
export const CANARY_HOST = 'myexodus-53804.web.app';

// Plan §4.12 pack enum is adult|gambling|social; Android stable_key "betting" maps to gambling.
export const CATEGORY_MAP = Object.freeze({ social: 'social', adult: 'adult', betting: 'gambling' });
export const CATEGORY_ORDER = Object.freeze(['adult', 'gambling', 'social']);

export const HARD_LIMITS = Object.freeze({
  compressedBytes: 64 * 1024 * 1024,
  uncompressedBytes: 256 * 1024 * 1024,
  records: 1_500_000,
  lineBytes: 1024,
  hostnameBytes: 253,
});

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function repoPath(filePath) {
  const rel = relative(REPO_ROOT, filePath);
  return rel.startsWith('..') ? filePath : rel.split(sep).join('/');
}

function unreverse(reversed) {
  return reversed.split('.').reverse().join('.');
}

function validateHost(rawHost, psl) {
  if (!rawHost || !rawHost.length) return { reason: 'empty' };
  if (/[\s\\/?#@:]/.test(rawHost)) return { reason: 'url_or_scheme_syntax' };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rawHost)) return { reason: 'ip_literal' };
  const host = normalizeHostname(rawHost);
  if (!host) return { reason: 'normalization_rejected' };
  if (normalizeHostname(host) !== host) return { reason: 'normalization_not_idempotent' };
  if (host === 'localhost' || host.endsWith('.localhost')) return { reason: 'localhost' };
  if (psl.isPublicSuffix(host)) return { reason: 'public_suffix' };
  if (host === CANARY_HOST || host.endsWith('.' + CANARY_HOST)) return { reason: 'reserved_canary_host' };
  return { host };
}

/**
 * Exports the source database into the deterministic pack. Returns:
 * { report, records, ndjsonBytes, gzBytes, quarantine, domainCategories }
 * report.source.sourceCounts is keyed by source stable_key (social/adult/betting/...).
 */
export function exportCatalogue({
  dbPath = DEFAULT_DB_PATH,
  pslPath = DEFAULT_PSL_PATH,
  normalizerPath = DEFAULT_NORMALIZER_PATH,
  step = undefined,
  generatedAtUtc = new Date().toISOString(),
} = {}) {
  const psl = loadPsl(pslPath);
  const dbBytes = readFileSync(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const categoryRows = db.prepare('SELECT category_id, stable_key FROM category ORDER BY category_id').all();
  const categoryIdByStableKey = new Map(categoryRows.map((r) => [r.stable_key, r.category_id]));

  const sourceCounts = {};
  for (const row of categoryRows) {
    const count = db.prepare('SELECT COUNT(*) AS n FROM domain_category WHERE category_id = ?').get(row.category_id).n;
    sourceCounts[row.stable_key] = count;
  }

  const records = new Map();
  const quarantine = [];
  const rejectedCounts = {};
  const duplicatesWithinCategory = new Map();
  const domainCategories = new Map();

  for (const stableKey of Object.keys(CATEGORY_MAP)) {
    const categoryId = CATEGORY_MAP[stableKey];
    const sourceCategoryId = categoryIdByStableKey.get(stableKey);
    const rows = db.prepare('SELECT reversed_domain FROM domain_category WHERE category_id = ?').all(sourceCategoryId);
    for (const row of rows) {
      const rawHost = unreverse(row.reversed_domain);
      const verdict = validateHost(rawHost, psl);
      if (verdict.reason) {
        rejectedCounts[verdict.reason] = (rejectedCounts[verdict.reason] ?? 0) + 1;
        quarantine.push({
          sourceCategory: stableKey,
          categoryId,
          reversedDomain: row.reversed_domain,
          host: rawHost,
          reason: verdict.reason,
        });
        continue;
      }
      const key = `${categoryId} ${verdict.host}`;
      if (records.has(key)) {
        duplicatesWithinCategory.set(categoryId, (duplicatesWithinCategory.get(categoryId) ?? 0) + 1);
        continue;
      }
      records.set(key, { categoryId, domain: verdict.host });
      if (!domainCategories.has(verdict.host)) domainCategories.set(verdict.host, new Set());
      domainCategories.get(verdict.host).add(categoryId);
    }
  }
  db.close();

  const sorted = [...records.values()].sort((a, b) => {
    const c = CATEGORY_ORDER.indexOf(a.categoryId) - CATEGORY_ORDER.indexOf(b.categoryId);
    return c !== 0 ? c : a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0;
  });

  const acceptedCounts = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, 0]));
  for (const r of sorted) acceptedCounts[r.categoryId]++;

  const ndjson = sorted.map((r) => JSON.stringify({ categoryId: r.categoryId, domain: r.domain }) + '\n').join('');
  const ndjsonBytes = Buffer.from(ndjson, 'utf8');
  const gzBytes = gzipSync(ndjsonBytes, { level: 9 });

  const multi = [...domainCategories.values()].filter((s) => s.size > 1);
  const pairCounts = {};
  const tripleCount = { adult_gambling_social: 0 };
  for (const cats of multi) {
    const list = [...cats].sort((a, b) => CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b));
    if (list.length === 3) tripleCount.adult_gambling_social++;
    else pairCounts[list.join('+')] = (pairCounts[list.join('+')] ?? 0) + 1;
  }

  const maxLineBytes = sorted.reduce((m, r) => Math.max(m, Buffer.byteLength(JSON.stringify(r) + '\n')), 0);
  const pslSha256 = sha256Hex(readFileSync(pslPath));

  const report = {
    schemaVersion: 1,
    generatedAtUtc,
    ...(step ? { step } : {}),
    source: {
      database: repoPath(dbPath),
      sha256: sha256Hex(dbBytes),
      sizeBytes: dbBytes.length,
      sourceCounts,
      outOfScopeSourceCounts: Object.fromEntries(
        Object.entries(sourceCounts).filter(([k]) => !(k in CATEGORY_MAP)),
      ),
      categoryMapping: CATEGORY_MAP,
    },
    acceptedCounts,
    totalAccepted: sorted.length,
    duplicatesWithinCategory: Object.fromEntries(CATEGORY_ORDER.map((c) => [c, duplicatesWithinCategory.get(c) ?? 0])),
    rejectedCounts,
    quarantineCount: quarantine.length,
    crossCategory: {
      domainsInMultipleCategories: multi.length,
      pairCounts,
      tripleCount,
    },
    pack: {
      records: sorted.length,
      uncompressedBytes: ndjsonBytes.length,
      compressedBytes: gzBytes.length,
      ndjsonSha256: sha256Hex(ndjsonBytes),
      gzipSha256: sha256Hex(gzBytes),
      maxLineBytes,
    },
    normalizer: {
      module: repoPath(normalizerPath),
      sha256: sha256Hex(readFileSync(normalizerPath)),
      profile: 'UTS #46 non-transitional via WHATWG domainToASCII + STD3/LDH checks',
    },
    publicSuffixList: {
      file: repoPath(pslPath),
      version: psl.version,
      sha256: pslSha256,
    },
    reservedHosts: { canaryHost: CANARY_HOST, excludedFromCategories: true },
    hardLimits: {
      ...HARD_LIMITS,
      withinLimits:
        gzBytes.length <= HARD_LIMITS.compressedBytes &&
        ndjsonBytes.length <= HARD_LIMITS.uncompressedBytes &&
        sorted.length <= HARD_LIMITS.records &&
        maxLineBytes <= HARD_LIMITS.lineBytes,
    },
  };

  return { report, records: sorted, ndjsonBytes, gzBytes, quarantine, domainCategories };
}
