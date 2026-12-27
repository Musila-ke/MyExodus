import type { Bytes } from './encoding.ts';
export const P1363_SIGNATURE_LENGTH = 64;
const COMPONENT_LENGTH = 32;

export function derToP1363(der: Bytes): Bytes {
  if (der.length < 3 || der[0] !== 0x30) throw new Error('expected DER SEQUENCE');
  if (der[1] & 0x80) throw new Error('unsupported DER SEQUENCE length');
  if (der[1] !== der.length - 2) throw new Error('DER SEQUENCE length mismatch');
  const r = readDerInteger(der, 2);
  const s = readDerInteger(der, r.next);
  if (s.next !== der.length) throw new Error('trailing DER bytes');
  if (r.bytes.length > COMPONENT_LENGTH || s.bytes.length > COMPONENT_LENGTH) {
    throw new Error('ECDSA component exceeds 32 bytes');
  }
  const out = new Uint8Array(P1363_SIGNATURE_LENGTH);
  out.set(r.bytes, COMPONENT_LENGTH - r.bytes.length);
  out.set(s.bytes, P1363_SIGNATURE_LENGTH - s.bytes.length);
  return out;
}

export function p1363ToDer(p1363: Bytes): Bytes {
  if (p1363.length !== P1363_SIGNATURE_LENGTH) throw new Error('P1363 signature must be 64 bytes');
  const r = encodeDerInteger(p1363.subarray(0, COMPONENT_LENGTH));
  const s = encodeDerInteger(p1363.subarray(COMPONENT_LENGTH));
  const bodyLength = r.length + s.length;
  if (bodyLength > 127) throw new Error('DER body too long');
  const out = new Uint8Array(2 + bodyLength);
  out[0] = 0x30;
  out[1] = bodyLength;
  out.set(r, 2);
  out.set(s, 2 + r.length);
  return out;
}

function readDerInteger(der: Bytes, offset: number): { bytes: Bytes; next: number } {
  if (der[offset] !== 0x02) throw new Error('expected DER INTEGER');
  const len = der[offset + 1];
  if (len === undefined || len === 0 || (len & 0x80) !== 0) throw new Error('unsupported DER INTEGER length');
  const start = offset + 2;
  const end = start + len;
  if (end > der.length) throw new Error('DER INTEGER overflow');
  let bytes = der.subarray(start, end);
  if (bytes[0] & 0x80) throw new Error('negative DER INTEGER');
  if (bytes.length > 1 && bytes[0] === 0 && !(bytes[1] & 0x80)) throw new Error('non-minimal DER INTEGER');
  if (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
  return { bytes, next: end };
}

function encodeDerInteger(component: Bytes): Bytes {
  let start = 0;
  while (start < component.length - 1 && component[start] === 0) start++;
  let body = component.subarray(start);
  if (body[0] & 0x80) {
    const prefixed = new Uint8Array(body.length + 1);
    prefixed.set(body, 1);
    body = prefixed;
  }
  const out = new Uint8Array(2 + body.length);
  out[0] = 0x02;
  out[1] = body.length;
  out.set(body, 2);
  return out;
}
