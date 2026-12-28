import type { Bytes } from './encoding.ts';
import { P1363_SIGNATURE_LENGTH } from './p1363.ts';

export async function importEcdsaPublicKey(uncompressedPoint: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', uncompressedPoint, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

// Web Crypto ECDSA signatures are raw P1363 r||s (64 bytes for P-256) — never DER.
export async function verifyEcdsaP256(
  publicKeyUncompressed: Bytes,
  message: Bytes,
  signatureP1363: Bytes,
): Promise<boolean> {
  if (signatureP1363.length !== P1363_SIGNATURE_LENGTH) return false;
  try {
    const key = await importEcdsaPublicKey(publicKeyUncompressed);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signatureP1363, message);
  } catch {
    return false;
  }
}

export function decodeSpkiBase64(spkiBase64: string): Bytes {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(spkiBase64)) throw new Error('invalid base64');
  const binary = atob(spkiBase64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

// Verifies a P-256 P1363 signature against a pinned SPKI public key (time proofs, revocation
// receipts, dataset manifests).
export async function verifyEcdsaP256Spki(
  spkiBase64: string,
  message: Bytes,
  signatureP1363: Bytes,
): Promise<boolean> {
  if (signatureP1363.length !== P1363_SIGNATURE_LENGTH) return false;
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      decodeSpkiBase64(spkiBase64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signatureP1363, message);
  } catch {
    return false;
  }
}
