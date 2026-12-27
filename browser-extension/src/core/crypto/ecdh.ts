import type { Bytes } from './encoding.ts';
import { base64UrlToBytes, concatBytes } from './encoding.ts';

export interface EcPrivateJwk {
  d: string;
  x: string;
  y: string;
}

export const P256_SHARED_SECRET_LENGTH = 32;
export const P256_UNCOMPRESSED_POINT_LENGTH = 65;

export function normalizeSharedSecret(bytes: Bytes): Bytes {
  if (bytes.length > P256_SHARED_SECRET_LENGTH) throw new Error('shared secret exceeds 32 bytes');
  if (bytes.length === P256_SHARED_SECRET_LENGTH) return bytes;
  const out = new Uint8Array(P256_SHARED_SECRET_LENGTH);
  out.set(bytes, P256_SHARED_SECRET_LENGTH - bytes.length);
  return out;
}

export async function importEcdhPrivateKey(jwk: EcPrivateJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}

export async function importEcdhPublicKey(uncompressedPoint: Bytes): Promise<CryptoKey> {
  if (uncompressedPoint.length !== P256_UNCOMPRESSED_POINT_LENGTH || uncompressedPoint[0] !== 0x04) {
    throw new Error('expected an uncompressed P-256 point');
  }
  return crypto.subtle.importKey('raw', uncompressedPoint, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

export async function deriveSharedSecret(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Bytes> {
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  return normalizeSharedSecret(new Uint8Array(bits));
}

export async function computeSharedSecret(
  ownPrivateJwk: EcPrivateJwk,
  peerPublicUncompressed: Bytes,
): Promise<Bytes> {
  const privateKey = await importEcdhPrivateKey(ownPrivateJwk);
  const publicKey = await importEcdhPublicKey(peerPublicUncompressed);
  return deriveSharedSecret(privateKey, publicKey);
}

export function uncompressedPointFromJwk(jwk: { x: string; y: string }): Bytes {
  const x = leftPad32(base64UrlToBytes(jwk.x));
  const y = leftPad32(base64UrlToBytes(jwk.y));
  return concatBytes(new Uint8Array([0x04]), x, y);
}

export function leftPad32(bytes: Bytes): Bytes {
  if (bytes.length > 32) throw new Error('coordinate exceeds 32 bytes');
  if (bytes.length === 32) return bytes;
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}
