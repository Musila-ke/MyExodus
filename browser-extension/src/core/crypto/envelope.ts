import type { JsonValue } from './json.ts';
import { base64UrlToBytes, utf8Encode } from './encoding.ts';
import { canonicalize } from './jcs.ts';
import { derivePolicyKey, parseRevision } from './hkdf.ts';
import {
  requireExactObject,
  requireIntegerField,
  requireRfc3339Utc,
  requireStringField,
  requireUncompressedPointBase64Url,
} from './schema.ts';

export const ENVELOPE_PROTOCOL = 'myexodus-browser-v1';
export const ENVELOPE_SCHEMA_VERSION = 1;
export const AES_GCM_NONCE_LENGTH = 12;
export const AES_GCM_TAG_LENGTH = 16;
export const AES_256_KEY_LENGTH = 32;

export interface EnvelopeHeader {
  protocol: string;
  accountUid: string;
  deviceId: string;
  policyEpoch: string;
  revision: string;
  schemaVersion: number;
  issuedAtUtc: string;
  androidPolicyKeyId: string;
  ephemeralEcdhPublicKey: string;
  nonce: string;
}

const HEADER_KEYS = [
  'protocol',
  'accountUid',
  'deviceId',
  'policyEpoch',
  'revision',
  'schemaVersion',
  'issuedAtUtc',
  'androidPolicyKeyId',
  'ephemeralEcdhPublicKey',
  'nonce',
] as const;

export function parseEnvelopeHeader(value: JsonValue): EnvelopeHeader {
  const fields = requireExactObject(value, HEADER_KEYS, 'envelope header');
  const header: EnvelopeHeader = {
    protocol: requireStringField(fields.protocol, 'envelope header.protocol'),
    accountUid: requireStringField(fields.accountUid, 'envelope header.accountUid'),
    deviceId: requireStringField(fields.deviceId, 'envelope header.deviceId'),
    policyEpoch: requireStringField(fields.policyEpoch, 'envelope header.policyEpoch'),
    revision: requireStringField(fields.revision, 'envelope header.revision'),
    schemaVersion: requireIntegerField(fields.schemaVersion, 'envelope header.schemaVersion'),
    issuedAtUtc: requireRfc3339Utc(
      requireStringField(fields.issuedAtUtc, 'envelope header.issuedAtUtc'),
      'envelope header.issuedAtUtc',
    ),
    androidPolicyKeyId: requireStringField(fields.androidPolicyKeyId, 'envelope header.androidPolicyKeyId'),
    ephemeralEcdhPublicKey: requireUncompressedPointBase64Url(
      requireStringField(fields.ephemeralEcdhPublicKey, 'envelope header.ephemeralEcdhPublicKey'),
      'envelope header.ephemeralEcdhPublicKey',
    ),
    nonce: requireStringField(fields.nonce, 'envelope header.nonce'),
  };
  if (header.protocol !== ENVELOPE_PROTOCOL) throw new Error('envelope header: unsupported protocol');
  if (header.schemaVersion !== ENVELOPE_SCHEMA_VERSION) throw new Error('envelope header: unsupported schemaVersion');
  parseRevision(header.revision);
  if (base64UrlToBytes(header.nonce).length !== AES_GCM_NONCE_LENGTH) {
    throw new Error('envelope header: nonce must be 12 bytes');
  }
  return header;
}

export function envelopeHeaderToJson(header: EnvelopeHeader): JsonValue {
  return {
    protocol: header.protocol,
    accountUid: header.accountUid,
    deviceId: header.deviceId,
    policyEpoch: header.policyEpoch,
    revision: header.revision,
    schemaVersion: header.schemaVersion,
    issuedAtUtc: header.issuedAtUtc,
    androidPolicyKeyId: header.androidPolicyKeyId,
    ephemeralEcdhPublicKey: header.ephemeralEcdhPublicKey,
    nonce: header.nonce,
  };
}

export function envelopeHeaderAad(header: EnvelopeHeader): Uint8Array {
  return utf8Encode(canonicalize(envelopeHeaderToJson(header)));
}

export async function aesGcmEncrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  if (key.length !== AES_256_KEY_LENGTH) throw new Error('AES-256 key must be 32 bytes');
  if (nonce.length !== AES_GCM_NONCE_LENGTH) throw new Error('AES-GCM nonce must be 12 bytes');
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const out = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: AES_GCM_TAG_LENGTH * 8 },
    cryptoKey,
    plaintext,
  );
  return new Uint8Array(out);
}

export async function aesGcmDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertextAndTag: Uint8Array,
): Promise<Uint8Array> {
  if (key.length !== AES_256_KEY_LENGTH) throw new Error('AES-256 key must be 32 bytes');
  if (nonce.length !== AES_GCM_NONCE_LENGTH) throw new Error('AES-GCM nonce must be 12 bytes');
  if (ciphertextAndTag.length < AES_GCM_TAG_LENGTH) throw new Error('ciphertext shorter than tag');
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  try {
    const out = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: AES_GCM_TAG_LENGTH * 8 },
      cryptoKey,
      ciphertextAndTag,
    );
    return new Uint8Array(out);
  } catch {
    throw new Error('AES-GCM authentication failed');
  }
}

export async function decryptEnvelope(
  sharedSecret: Uint8Array,
  header: EnvelopeHeader,
  ciphertextAndTag: Uint8Array,
): Promise<Uint8Array> {
  const key = await derivePolicyKey(sharedSecret, header.deviceId, header.policyEpoch, header.revision);
  return aesGcmDecrypt(key, base64UrlToBytes(header.nonce), envelopeHeaderAad(header), ciphertextAndTag);
}

export async function encryptEnvelope(
  sharedSecret: Uint8Array,
  header: EnvelopeHeader,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const key = await derivePolicyKey(sharedSecret, header.deviceId, header.policyEpoch, header.revision);
  return aesGcmEncrypt(key, base64UrlToBytes(header.nonce), envelopeHeaderAad(header), plaintext);
}

export type RevisionDecision = 'activate' | 'idempotent_refresh' | 'integrity_failure' | 'revision_lower_rejected';

export function compareRevisions(a: string, b: string): number {
  const left = parseRevision(a);
  const right = parseRevision(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function decideRevision(
  currentRevision: string,
  currentPolicyDigestHex: string,
  envelopeRevision: string,
  envelopePolicyDigestHex: string,
): RevisionDecision {
  const comparison = compareRevisions(envelopeRevision, currentRevision);
  if (comparison < 0) return 'revision_lower_rejected';
  if (comparison > 0) return 'activate';
  return envelopePolicyDigestHex === currentPolicyDigestHex ? 'idempotent_refresh' : 'integrity_failure';
}
