// Device request authentication strings (plan §4.10, §8.7): the exact
// MYEXODUS-BROWSER-CHALLENGE-V1 / MYEXODUS-BROWSER-REQUEST-V1 signing messages,
// the canonical-path rule and raw 64-byte P1363 device signatures. Mirrors
// functions/browser-extension/protocol.js byte for byte.
import { bytesToBase64Url, bytesToHex, sha256, utf8Encode, type Bytes } from './encoding.ts';
import { P1363_SIGNATURE_LENGTH } from './p1363.ts';

export const CHALLENGE_SIGNING_LABEL = 'MYEXODUS-BROWSER-CHALLENGE-V1';
export const REQUEST_SIGNING_LABEL = 'MYEXODUS-BROWSER-REQUEST-V1';

export function challengePathOf(deviceId: string): string {
  return `/api/v1/browser/devices/${deviceId}/challenge`;
}

export function challengeSigningMessage(
  deviceId: string,
  challengeBodyJcsSha256Hex: string,
  requestId: string,
): string {
  return [
    CHALLENGE_SIGNING_LABEL,
    'POST',
    challengePathOf(deviceId),
    challengeBodyJcsSha256Hex,
    deviceId,
    requestId,
  ].join('\n');
}

export async function sha256HexOf(data: Bytes): Promise<string> {
  return bytesToHex(await sha256(data));
}

export async function requestSigningMessage(
  method: string,
  canonicalPath: string,
  bodySha256Hex: string,
  deviceId: string,
  requestId: string,
  ticket: string,
): Promise<string> {
  const ticketHash = await sha256HexOf(utf8Encode(ticket));
  return [
    REQUEST_SIGNING_LABEL,
    method,
    canonicalPath,
    bodySha256Hex,
    deviceId,
    requestId,
    ticketHash,
  ].join('\n');
}

export async function signDeviceMessage(signingPrivateKey: CryptoKey, message: string): Promise<string> {
  const signature: Bytes = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPrivateKey, utf8Encode(message)),
  );
  if (signature.length !== P1363_SIGNATURE_LENGTH) throw new Error('unexpected ECDSA signature length');
  return bytesToBase64Url(signature);
}

export type QueryValue = string | readonly string[];

const encodeComponent = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function canonicalPath(path: string, query?: Record<string, QueryValue>): string {
  const params = query ?? {};
  const keys = Object.keys(params).sort();
  if (keys.length === 0) return path;
  const pairs: string[] = [];
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string') {
      pairs.push(`${encodeComponent(key)}=${encodeComponent(value)}`);
    } else {
      for (const item of value) pairs.push(`${encodeComponent(key)}=${encodeComponent(item)}`);
    }
  }
  return `${path}?${pairs.join('&')}`;
}
