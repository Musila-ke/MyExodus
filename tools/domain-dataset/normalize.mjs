// The Node half of the shared UTS #46 profile (plan §4.4). Mirrors
// app/src/main/java/com/example/myexodus/domainintel/DomainNormalizer.kt; the golden-vector
// corpus is run by verify-vectors.mjs and by the Android test.
//
// WHATWG domainToASCII is UTS #46 non-transitional without STD3, so this file applies the
// STD3/LDH rules itself. Two Android-stricter cases are deliberately not in the shared corpus
// (ICU rejects, WHATWG accepts): bidi violations inside one label and IDNA2008-disallowed
// symbols — see DomainNormalizerTest on Android.
import { domainToASCII } from 'node:url';

const DOT_EQUIVALENTS = new Set(['.', '。', '．', '｡']);
const LDH_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-');

export function normalizeHostname(raw) {
  let name = raw;
  const last = name.length ? name[name.length - 1] : '';
  if (DOT_EQUIVALENTS.has(last)) name = name.slice(0, -1);
  if (!name.length || name.length > 253) return null;
  for (const c of name) {
    if (c.charCodeAt(0) < 0x80 && !LDH_CHARS.has(c)) return null;
  }
  const ascii = domainToASCII(name);
  if (!ascii) return null;
  const host = ascii.toLowerCase();
  return isValidAsciiHostname(host) ? host : null;
}

export function isValidAsciiHostname(host) {
  if (!host || host.length > 253) return false;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label.length || label.length > 63) return false;
    if (label[0] === '-' || label[label.length - 1] === '-') return false;
    if (!/^[a-z0-9-]+$/.test(label)) return false;
  }
  if (labels.every((l) => /^[0-9]+$/.test(l))) return false;
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return false;
  return true;
}

export function reversedSuffixCandidates(asciiHost) {
  const labels = asciiHost.split('.');
  if (labels.length < 2) return [];
  const out = [];
  for (let first = 0; first < labels.length - 1; first++) {
    out.push(labels.slice(first).reverse().join('.'));
  }
  return out;
}
