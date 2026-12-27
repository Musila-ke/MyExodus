// Mirrors tools/domain-dataset/compile.mjs loadPsl (same pinned PSL semantics: exact,
// wildcard, exception, implicit "*" rule). Semantics are identical for whole-host PSL check.
import { readFileSync } from 'node:fs';

export function loadPsl(path) {
  const exact = new Set();
  const wildcard = new Set();
  const exception = new Set();
  let version = null;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//')) {
      const at = trimmed.toLowerCase().indexOf('version:');
      if (at >= 0) version = trimmed.slice(at + 'version:'.length).trim();
      continue;
    }
    const line = trimmed.toLowerCase();
    if (line.startsWith('!')) {
      exception.add(line.slice(1));
      continue;
    }
    if (line.startsWith('*.')) {
      wildcard.add(line.slice(2));
      continue;
    }
    exact.add(line);
  }
  const isPublicSuffix = (host) => {
    if (exception.has(host)) return false;
    if (exact.has(host)) return true;
    const dot = host.indexOf('.');
    if (dot < 0) return true;
    return wildcard.has(host.slice(dot + 1));
  };
  return { isPublicSuffix, version };
}
