import { P1363_SIGNATURE_LENGTH } from './p1363.ts';

export async function importEcdsaPublicKey(uncompressedPoint: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', uncompressedPoint, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

// Web Crypto ECDSA signatures are raw P1363 r||s (64 bytes for P-256) — never DER.
export async function verifyEcdsaP256(
  publicKeyUncompressed: Uint8Array,
  message: Uint8Array,
  signatureP1363: Uint8Array,
): Promise<boolean> {
  if (signatureP1363.length !== P1363_SIGNATURE_LENGTH) return false;
  try {
    const key = await importEcdsaPublicKey(publicKeyUncompressed);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signatureP1363, message);
  } catch {
    return false;
  }
}
