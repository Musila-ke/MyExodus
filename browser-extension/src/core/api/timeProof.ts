// VPS server-time proof signature verification (plan §4.6, §4.9): the proof binds protocol,
// device ID, request ID, server time and control-key ID; the signature is P-256 P1363 over
// the JCS bytes of the five unsigned fields, verified against the pinned control key before
// the time is trusted for expiry or freshness.
import type { PinnedKey } from '../config.ts';
import { base64UrlToBytes, utf8Encode } from '../crypto/encoding.ts';
import { verifyEcdsaP256Spki } from '../crypto/ecdsa.ts';
import { canonicalize } from '../crypto/jcs.ts';
import type { JsonValue } from '../crypto/json.ts';
import type { ServerTimeProof, TimeProofExpectation } from './schemas.ts';

export function timeProofUnsignedJson(proof: ServerTimeProof): { [key: string]: JsonValue } {
  return {
    protocol: proof.protocol,
    deviceId: proof.deviceId,
    requestId: proof.requestId,
    serverTimeMs: proof.serverTimeMs,
    controlKeyId: proof.controlKeyId,
  };
}

export async function verifyServerTimeProof(
  proof: ServerTimeProof,
  controlKey: PinnedKey,
  expected: TimeProofExpectation,
): Promise<boolean> {
  if (proof.controlKeyId !== controlKey.keyId) return false;
  if (
    proof.deviceId !== expected.deviceId ||
    proof.requestId !== expected.requestId ||
    proof.serverTimeMs !== expected.serverTimeMs
  ) {
    return false;
  }
  let signature;
  try {
    signature = base64UrlToBytes(proof.signature);
  } catch {
    return false;
  }
  let message;
  try {
    message = utf8Encode(canonicalize(timeProofUnsignedJson(proof)));
  } catch {
    return false;
  }
  return verifyEcdsaP256Spki(controlKey.spkiBase64, message, signature);
}
