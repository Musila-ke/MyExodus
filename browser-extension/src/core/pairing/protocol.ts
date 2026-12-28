// Browser-side pairing protocol strings (plan §8.5, §8.7): the QR payload contract shared
// with Android PairingQrPayload.kt, the MYEXODUS-PAIR-COMPLETE-V1 signing message and the
// signing-key fingerprint shown next to the QR.
import { base64UrlToBytes, bytesToHex, sha256 } from '../crypto/encoding.ts';
import { canonicalize } from '../crypto/jcs.ts';
import type { JsonValue } from '../crypto/json.ts';

export const PAIR_COMPLETE_LABEL = 'MYEXODUS-PAIR-COMPLETE-V1';
export const PAIRING_LABEL_MAX_LENGTH = 80;
export const PAIRING_VERSION_MAX_LENGTH = 64;

export function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function stripControlChars(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code !== 0x7f) out += value[index];
  }
  return out;
}

export interface PairingQrPayload {
  protocolVersion: string;
  sessionId: string;
  pairingCapability: string;
  serverNonce: string;
  deviceId: string;
  browserFamily: string;
  browserLabel: string;
  browserEcdhPublicKey: string;
  browserSigningPublicKey: string;
  expiresAtServerMs: number;
}

export function pairingQrJson(payload: PairingQrPayload): string {
  return canonicalize(payload as unknown as JsonValue);
}

export function isSafeBrowserLabel(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= PAIRING_LABEL_MAX_LENGTH &&
    !hasControlChars(value);
}

// Matches the backend isSafeString(browserVersion, 64) rule: non-empty, no control chars.
export function sanitizeBrowserVersion(value: string): string {
  const cleaned = stripControlChars(value).trim().slice(0, PAIRING_VERSION_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : 'unknown';
}

export function pairCompleteSigningMessage(
  sessionId: string,
  deviceId: string,
  transcriptJcsSha256Hex: string,
  requestId: string,
  serverNonce: string,
): string {
  return [
    PAIR_COMPLETE_LABEL,
    sessionId,
    deviceId,
    transcriptJcsSha256Hex,
    requestId,
    serverNonce,
  ].join('\n');
}

export async function signingKeyFingerprintHex(signingPublicKey: string): Promise<string> {
  return bytesToHex(await sha256(base64UrlToBytes(signingPublicKey)));
}
