// Browser policy envelope verification (plan §8.6, §9): the ordered verification pipeline that
// turns a {header, ciphertext} envelope into an activation decision. Every failure exits through
// one closed code before any policy reaches the compiler.
import type { JsonValue } from '../crypto/json.ts';
import { parseStrictJson } from '../crypto/json.ts';
import type { Bytes } from '../crypto/encoding.ts';
import { base64UrlToBytes, utf8Decode } from '../crypto/encoding.ts';
import {
  AES_GCM_TAG_LENGTH,
  ENVELOPE_PROTOCOL,
  aesGcmDecrypt,
  decideRevision,
  envelopeHeaderAad,
  parseEnvelopeHeader,
} from '../crypto/envelope.ts';
import type { EnvelopeHeader } from '../crypto/envelope.ts';
import { derivePolicyKey } from '../crypto/hkdf.ts';
import { deriveSharedSecret, importEcdhPublicKey } from '../crypto/ecdh.ts';
import { verifyEcdsaP256 } from '../crypto/ecdsa.ts';
import { parseSignedPolicyPayload, policyDigestHex, policyJcsBytes } from '../crypto/policy.ts';
import type { PolicySnapshot, SignedPolicyPayload } from '../crypto/policy.ts';
import { requireExactObject, requireStringField } from '../crypto/schema.ts';

export const MAX_POLICY_ENVELOPE_CIPHERTEXT_BYTES = 512 * 1024;

export interface PolicyEnrollment {
  accountUid: string;
  deviceId: string;
  policyEpoch: string;
  androidPolicyKeyId: string;
  androidPolicyPublicKey: string;
}

// Only one trust anchor applies per verification: the SAS transcript binding for the initial
// pairing envelope, or the currently active verified policy for later envelopes.
export type PolicyTrustAnchor =
  | { kind: 'initial_pairing'; revision: string; policyDigestHex: string }
  | { kind: 'current'; revision: string; policyDigestHex: string };

export type PolicyVerifyFailureCode =
  | 'envelope_malformed'
  | 'enrollment_mismatch'
  | 'decrypt_failed'
  | 'plaintext_invalid'
  | 'signature_invalid'
  | 'policy_binding_mismatch'
  | 'initial_policy_mismatch'
  | 'revision_lower_rejected'
  | 'revision_integrity_failure';

export type PolicyVerifyResult =
  | {
      ok: true;
      decision: 'activate' | 'idempotent_refresh';
      header: EnvelopeHeader;
      policy: PolicySnapshot;
      revision: string;
      policyDigestHex: string;
    }
  | { ok: false; code: PolicyVerifyFailureCode };

export interface VerifyPolicyEnvelopeInput {
  envelope: JsonValue;
  enrollment: PolicyEnrollment;
  browserEcdhPrivateKey: CryptoKey;
  anchor: PolicyTrustAnchor;
}

const ENVELOPE_KEYS = ['header', 'ciphertext'] as const;

function fail(code: PolicyVerifyFailureCode): PolicyVerifyResult {
  return { ok: false, code };
}

export async function verifyPolicyEnvelope(input: VerifyPolicyEnvelopeInput): Promise<PolicyVerifyResult> {
  // 1. Exact envelope field set and sizes.
  let header: EnvelopeHeader;
  let ciphertextAndTag: Bytes;
  try {
    const fields = requireExactObject(input.envelope, ENVELOPE_KEYS, 'policy envelope');
    header = parseEnvelopeHeader(fields.header);
    ciphertextAndTag = base64UrlToBytes(requireStringField(fields.ciphertext, 'policy envelope.ciphertext'));
  } catch {
    return fail('envelope_malformed');
  }
  if (
    ciphertextAndTag.length < AES_GCM_TAG_LENGTH ||
    ciphertextAndTag.length > MAX_POLICY_ENVELOPE_CIPHERTEXT_BYTES
  ) {
    return fail('envelope_malformed');
  }

  // 2. Header protocol and pinned-enrollment binding (parseEnvelopeHeader already enforces
  //    protocol === ENVELOPE_PROTOCOL, the only protocol this enrollment can have pinned).
  const enrollment = input.enrollment;
  if (
    header.protocol !== ENVELOPE_PROTOCOL ||
    header.deviceId !== enrollment.deviceId ||
    header.accountUid !== enrollment.accountUid ||
    header.policyEpoch !== enrollment.policyEpoch ||
    header.androidPolicyKeyId !== enrollment.androidPolicyKeyId
  ) {
    return fail('enrollment_mismatch');
  }

  // 3-4. Import the ephemeral ECDH public key, derive the fixed-width shared secret and HKDF key.
  let aesKey: Bytes;
  try {
    const ephemeralPublicKey = await importEcdhPublicKey(base64UrlToBytes(header.ephemeralEcdhPublicKey));
    const sharedSecret = await deriveSharedSecret(input.browserEcdhPrivateKey, ephemeralPublicKey);
    aesKey = await derivePolicyKey(sharedSecret, header.deviceId, header.policyEpoch, header.revision);
  } catch {
    return fail('decrypt_failed');
  }

  // 5. Decrypt with the exact header AAD and AES-GCM tag length.
  let plaintext: Bytes;
  try {
    plaintext = await aesGcmDecrypt(
      aesKey,
      base64UrlToBytes(header.nonce),
      envelopeHeaderAad(header),
      ciphertextAndTag,
    );
  } catch {
    return fail('decrypt_failed');
  }

  // 6. Strict plaintext schema: duplicate and unknown fields are rejected.
  let payload: SignedPolicyPayload;
  try {
    payload = parseSignedPolicyPayload(parseStrictJson(utf8Decode(plaintext)));
  } catch {
    return fail('plaintext_invalid');
  }

  // 7. Verify the 64-byte P1363 Android signature over the JCS policy bytes.
  let androidPolicyPublicKey: Bytes;
  try {
    androidPolicyPublicKey = base64UrlToBytes(enrollment.androidPolicyPublicKey);
  } catch {
    return fail('signature_invalid');
  }
  const signatureValid = await verifyEcdsaP256(
    androidPolicyPublicKey,
    policyJcsBytes(payload.policy),
    base64UrlToBytes(payload.signature),
  );
  if (!signatureValid) return fail('signature_invalid');

  // 8. Policy fields must match the envelope header (which already equals the enrollment).
  const policy = payload.policy;
  if (
    policy.accountUid !== header.accountUid ||
    policy.deviceId !== header.deviceId ||
    policy.policyEpoch !== header.policyEpoch ||
    policy.revision !== header.revision ||
    policy.issuedAtUtc !== header.issuedAtUtc
  ) {
    return fail('policy_binding_mismatch');
  }

  // 9. BigInt revision comparison against the applicable trust anchor.
  const digestHex = await policyDigestHex(policy);
  if (input.anchor.kind === 'initial_pairing') {
    if (input.anchor.revision !== policy.revision || input.anchor.policyDigestHex !== digestHex) {
      return fail('initial_policy_mismatch');
    }
    return {
      ok: true,
      decision: 'activate',
      header,
      policy,
      revision: policy.revision,
      policyDigestHex: digestHex,
    };
  }
  const decision = decideRevision(
    input.anchor.revision,
    input.anchor.policyDigestHex,
    policy.revision,
    digestHex,
  );
  if (decision === 'revision_lower_rejected') return fail('revision_lower_rejected');
  if (decision === 'integrity_failure') return fail('revision_integrity_failure');
  return {
    ok: true,
    decision,
    header,
    policy,
    revision: policy.revision,
    policyDigestHex: digestHex,
  };
}
