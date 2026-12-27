'use strict';
// P-256 + hashing helpers for the browser extension API. Wire encodings are fixed by plan
// §4.9: uncompressed 65-byte points, 64-byte IEEE P1363 signatures, base64url, lowercase hex.

const crypto = require('node:crypto');

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const P256_POINT_BYTES = 65;
const P1363_SIGNATURE_BYTES = 64;

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function base64urlEncode(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

/** Strict base64url: alphabet-checked and canonical (round-trips to the same string). */
function base64urlDecode(text) {
  if (typeof text !== 'string' || !BASE64URL_RE.test(text)) return null;
  const buffer = Buffer.from(text, 'base64url');
  if (buffer.toString('base64url') !== text) return null;
  return buffer;
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function timingSafeEqual(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function randomBytes(length) {
  return crypto.randomBytes(length);
}

/** Public key object from an uncompressed P-256 point, or null if the point is invalid. */
function p256PublicKeyOfPoint(pointBytes) {
  if (!Buffer.isBuffer(pointBytes) || pointBytes.length !== P256_POINT_BYTES || pointBytes[0] !== 0x04) return null;
  try {
    return crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: base64urlEncode(pointBytes.subarray(1, 33)),
        y: base64urlEncode(pointBytes.subarray(33, 65)),
      },
      format: 'jwk',
    });
  } catch (e) {
    return null;
  }
}

function isValidP256Point(pointBytes) {
  return p256PublicKeyOfPoint(pointBytes) !== null;
}

/** ECDSA P-256/SHA-256 over raw bytes; returns the 64-byte P1363 r||s signature. */
function signP256P1363(privateKey, message) {
  return crypto.sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' });
}

function verifyP256P1363(pointBytes, message, signature) {
  if (!Buffer.isBuffer(signature) || signature.length !== P1363_SIGNATURE_BYTES) return false;
  const key = p256PublicKeyOfPoint(pointBytes);
  if (!key) return false;
  try {
    return crypto.verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch (e) {
    return false;
  }
}

module.exports = {
  P256_POINT_BYTES,
  P1363_SIGNATURE_BYTES,
  sha256Hex,
  base64urlEncode,
  base64urlDecode,
  hmacSha256,
  timingSafeEqual,
  randomBytes,
  p256PublicKeyOfPoint,
  isValidP256Point,
  signP256P1363,
  verifyP256P1363,
};
