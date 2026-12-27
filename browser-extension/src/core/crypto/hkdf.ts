import type { Bytes } from './encoding.ts';
import { sha256, utf8Encode } from './encoding.ts';

export const POLICY_ENVELOPE_LABEL = 'MYEXODUS-POLICY-ENVELOPE-V1';
export const POLICY_ENVELOPE_INFO = 'myexodus/browser-policy/aes-256-gcm/v1';
export const POLICY_KEY_LENGTH = 32;

const UINT64_MAX = (1n << 64n) - 1n;
const CANONICAL_DECIMAL = /^(0|[1-9][0-9]*)$/;

// FR-13 revisions are canonical unsigned 64-bit decimal strings; leading zeroes are rejected so a
// revision has exactly one representation.
export function parseRevision(revision: string): bigint {
  if (!CANONICAL_DECIMAL.test(revision)) throw new Error('revision must be a canonical unsigned decimal string');
  const value = BigInt(revision);
  if (value > UINT64_MAX) throw new Error('revision exceeds uint64');
  return value;
}

export function revisionToUint64Be(revision: string): Bytes {
  let value = parseRevision(revision);
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

export async function hkdfSha256(
  ikm: Bytes,
  salt: Bytes,
  info: Bytes,
  length: number,
): Promise<Bytes> {
  if (!Number.isInteger(length) || length < 0 || length > 255 * 32) throw new Error('invalid HKDF output length');
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

export async function envelopeSalt(deviceId: string, policyEpoch: string, revision: string): Promise<Bytes> {
  return sha256(
    utf8Encode(POLICY_ENVELOPE_LABEL),
    new Uint8Array([0]),
    utf8Encode(deviceId),
    new Uint8Array([0]),
    utf8Encode(policyEpoch),
    new Uint8Array([0]),
    revisionToUint64Be(revision),
  );
}

export async function derivePolicyKey(
  sharedSecret: Bytes,
  deviceId: string,
  policyEpoch: string,
  revision: string,
): Promise<Bytes> {
  const salt = await envelopeSalt(deviceId, policyEpoch, revision);
  return hkdfSha256(sharedSecret, salt, utf8Encode(POLICY_ENVELOPE_INFO), POLICY_KEY_LENGTH);
}
