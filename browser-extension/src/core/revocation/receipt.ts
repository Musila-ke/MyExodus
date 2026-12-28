// Revocation receipt verification (plan §4.14, §6.6, §8.10): the VPS signs one P-256
// P1363 receipt per revoked device with the pinned control key. Only a receipt bound to
// the enrolled device ID, policy epoch and account UID may start destructive local cleanup.
import type { PinnedKey } from '../config.ts';
import { ResponseSchemaError } from '../api/schemas.ts';
import { base64UrlToBytes, utf8Encode } from '../crypto/encoding.ts';
import { verifyEcdsaP256Spki } from '../crypto/ecdsa.ts';
import { canonicalize } from '../crypto/jcs.ts';
import type { JsonValue } from '../crypto/json.ts';
import { KEY_ID_RE, UUID_RE } from '../crypto/schema.ts';

export const REVOCATION_RECEIPT_PROTOCOL = 'myexodus-revocation-v1';
// Closed set written by the backend receipt builder (store.js revocationOf); Android
// `account_recovery` requests are recorded server-side as android_key_epoch_rotated.
export const REVOCATION_RECEIPT_REASON_CODES = [
  'android_revoked',
  'android_key_epoch_rotated',
  'approved_unpair',
] as const;
export type RevocationReceiptReasonCode = (typeof REVOCATION_RECEIPT_REASON_CODES)[number];

export interface RevocationReceipt {
  protocol: typeof REVOCATION_RECEIPT_PROTOCOL;
  receiptId: string;
  deviceId: string;
  accountUid: string;
  policyEpoch: string;
  revokedAtServerMs: number;
  reasonCode: RevocationReceiptReasonCode;
  controlKeyId: string;
  signature: string;
}

export interface RevocationReceiptExpectation {
  deviceId: string;
  policyEpoch: string;
  accountUid: string;
}

const RECEIPT_KEYS = [
  'protocol', 'receiptId', 'deviceId', 'accountUid', 'policyEpoch',
  'revokedAtServerMs', 'reasonCode', 'controlKeyId', 'signature',
] as const;

export function parseRevocationReceipt(value: JsonValue, expected: RevocationReceiptExpectation): RevocationReceipt {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ResponseSchemaError('revocationReceipt: expected object');
  }
  const keys = Object.keys(value);
  if (keys.length !== RECEIPT_KEYS.length || RECEIPT_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw new ResponseSchemaError('revocationReceipt: unexpected field set');
  }
  const record = value as { [key: string]: JsonValue };
  if (record.protocol !== REVOCATION_RECEIPT_PROTOCOL) {
    throw new ResponseSchemaError('revocationReceipt: unexpected protocol');
  }
  if (typeof record.receiptId !== 'string' || !UUID_RE.test(record.receiptId)) {
    throw new ResponseSchemaError('revocationReceipt: invalid receiptId');
  }
  if (record.deviceId !== expected.deviceId) throw new ResponseSchemaError('revocationReceipt: deviceId mismatch');
  if (record.accountUid !== expected.accountUid) throw new ResponseSchemaError('revocationReceipt: accountUid mismatch');
  if (
    typeof record.policyEpoch !== 'string' ||
    !UUID_RE.test(record.policyEpoch) ||
    record.policyEpoch !== expected.policyEpoch
  ) {
    throw new ResponseSchemaError('revocationReceipt: policyEpoch mismatch');
  }
  const revokedAtServerMs = record.revokedAtServerMs;
  if (typeof revokedAtServerMs !== 'number' || !Number.isSafeInteger(revokedAtServerMs) || revokedAtServerMs < 0) {
    throw new ResponseSchemaError('revocationReceipt: invalid revokedAtServerMs');
  }
  if (
    typeof record.reasonCode !== 'string' ||
    !(REVOCATION_RECEIPT_REASON_CODES as readonly string[]).includes(record.reasonCode)
  ) {
    throw new ResponseSchemaError('revocationReceipt: invalid reasonCode');
  }
  if (typeof record.controlKeyId !== 'string' || !KEY_ID_RE.test(record.controlKeyId)) {
    throw new ResponseSchemaError('revocationReceipt: invalid controlKeyId');
  }
  if (typeof record.signature !== 'string') {
    throw new ResponseSchemaError('revocationReceipt: invalid signature');
  }
  let signatureBytes;
  try {
    signatureBytes = base64UrlToBytes(record.signature);
  } catch {
    throw new ResponseSchemaError('revocationReceipt: invalid signature');
  }
  if (signatureBytes.length !== 64) throw new ResponseSchemaError('revocationReceipt: invalid signature');
  return {
    protocol: REVOCATION_RECEIPT_PROTOCOL,
    receiptId: record.receiptId,
    deviceId: expected.deviceId,
    accountUid: expected.accountUid,
    policyEpoch: expected.policyEpoch,
    revokedAtServerMs,
    reasonCode: record.reasonCode as RevocationReceiptReasonCode,
    controlKeyId: record.controlKeyId,
    signature: record.signature,
  };
}

export function revocationReceiptUnsignedJson(receipt: RevocationReceipt): { [key: string]: JsonValue } {
  return {
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    deviceId: receipt.deviceId,
    accountUid: receipt.accountUid,
    policyEpoch: receipt.policyEpoch,
    revokedAtServerMs: receipt.revokedAtServerMs,
    reasonCode: receipt.reasonCode,
    controlKeyId: receipt.controlKeyId,
  };
}

export async function verifyRevocationReceipt(
  receipt: RevocationReceipt,
  controlKey: PinnedKey,
  expected: RevocationReceiptExpectation,
): Promise<boolean> {
  if (receipt.controlKeyId !== controlKey.keyId) return false;
  if (
    receipt.deviceId !== expected.deviceId ||
    receipt.policyEpoch !== expected.policyEpoch ||
    receipt.accountUid !== expected.accountUid
  ) {
    return false;
  }
  let signature;
  try {
    signature = base64UrlToBytes(receipt.signature);
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;
  let message;
  try {
    message = utf8Encode(canonicalize(revocationReceiptUnsignedJson(receipt)));
  } catch {
    return false;
  }
  return verifyEcdsaP256Spki(controlKey.spkiBase64, message, signature);
}
