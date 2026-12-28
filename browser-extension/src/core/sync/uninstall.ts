// Uninstall signal capability (plan §4.14): the VPS issues an opaque 192-bit single-use
// capability in /sync; the extension accepts it only when it points at the pinned API base
// before passing it to runtime.setUninstallURL (when the browser implements it).
import { base64UrlToBytes } from '../crypto/encoding.ts';

export const UNINSTALL_SIGNAL_PATH = '/api/v1/browser/uninstall-signal/';
const UNINSTALL_CAPABILITY_RE = /^[A-Za-z0-9_-]{32}$/;

export interface UninstallSignalRecord {
  url: string;
  expiresAtServerMs: number;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseUninstallSignal(raw: unknown): UninstallSignalRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !('url' in record) || !('expiresAtServerMs' in record)) return null;
  if (typeof record.url !== 'string' || !isNonNegativeSafeInt(record.expiresAtServerMs)) return null;
  return { url: record.url, expiresAtServerMs: record.expiresAtServerMs };
}

export function validateUninstallSignal(
  url: string | null,
  expiresAtServerMs: number | null,
  apiBaseUrl: string,
): UninstallSignalRecord | null {
  if (url === null || expiresAtServerMs === null) return null;
  if (!isNonNegativeSafeInt(expiresAtServerMs)) return null;
  const base = apiBaseUrl.replace(/\/+$/, '');
  if (!base.startsWith('https://')) return null;
  const prefix = `${base}${UNINSTALL_SIGNAL_PATH}`;
  if (!url.startsWith(prefix)) return null;
  const capability = url.slice(prefix.length);
  if (!UNINSTALL_CAPABILITY_RE.test(capability)) return null;
  try {
    if (base64UrlToBytes(capability).length !== 24) return null;
  } catch {
    return null;
  }
  return { url, expiresAtServerMs };
}
