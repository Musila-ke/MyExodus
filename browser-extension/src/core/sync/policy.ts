// Policy envelope verification for a sync response (plan §4.9, §9): verifies the signed
// envelope against the pinned enrollment and the SAS-anchored initial digest or the current
// verified policy, records the closed policy-integrity marker for rejected envelopes, and
// flags recovery_required on account/device/epoch/key-ID binding errors.
import type { JsonValue } from '../crypto/json.ts';
import { META_KEYS, readStoredStatus, writeMeta, writeStoredStatus } from '../persistence/repositories.ts';
import { sanitizeStoredStatus } from '../status/snapshot.ts';
import {
  POLICY_CURRENT_ID,
  type PolicyEnrollmentRecord,
  type PolicyIntegrityCode,
  type VerifiedPolicyRecord,
} from '../policy/store.ts';
import {
  verifyPolicyEnvelope,
  type PolicyEnrollment,
  type PolicyTrustAnchor,
  type PolicyVerifyFailureCode,
  type PolicyVerifyResult,
} from '../policy/verify.ts';

export type SyncedPolicyOutcome =
  | { result: 'verified'; record: VerifiedPolicyRecord }
  | { result: 'rejected'; code: PolicyVerifyFailureCode; markerCode: PolicyIntegrityCode | null; recoveryRequired: boolean };

const INTEGRITY_MARKER_FOR: Partial<Record<PolicyVerifyFailureCode, PolicyIntegrityCode>> = {
  signature_invalid: 'policy_integrity_failed',
  policy_binding_mismatch: 'policy_integrity_failed',
  plaintext_invalid: 'policy_integrity_failed',
  revision_integrity_failure: 'policy_revision_integrity_conflict',
  envelope_malformed: 'envelope_malformed',
  decrypt_failed: 'policy_decrypt_failed',
};

// Wrong account/device/epoch/key ID or an initial envelope that does not match the SAS-pinned
// digest: reject before compile and mark the device recovery_required (plan §9).
const RECOVERY_FAILURE_CODES: readonly PolicyVerifyFailureCode[] = [
  'enrollment_mismatch',
  'initial_policy_mismatch',
];

function envelopeRevision(envelope: JsonValue): string | null {
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
  const header = (envelope as { [key: string]: JsonValue }).header;
  if (header === null || typeof header !== 'object' || Array.isArray(header)) return null;
  const revision = (header as { [key: string]: JsonValue }).revision;
  return typeof revision === 'string' && revision.length >= 1 && revision.length <= 20 ? revision : null;
}

async function markDeviceAuthorization(
  db: IDBDatabase,
  value: 'recovery_required',
): Promise<void> {
  try {
    const current = await readStoredStatus(db);
    await writeStoredStatus(db, sanitizeStoredStatus({ ...current, deviceAuthorization: value }));
  } catch {
    // The marker and the missing policy record still keep the next sync on the recovery path.
  }
}

export interface ApplyPolicyEnvelopeInput {
  db: IDBDatabase;
  envelope: JsonValue;
  enrollment: PolicyEnrollmentRecord;
  browserEcdhPrivateKey: CryptoKey;
  existing: VerifiedPolicyRecord | null;
  nowMs: number;
}

export async function applyPolicyEnvelope(input: ApplyPolicyEnvelopeInput): Promise<SyncedPolicyOutcome> {
  const enrollment: PolicyEnrollment = {
    accountUid: input.enrollment.accountUid,
    deviceId: input.enrollment.deviceId,
    policyEpoch: input.enrollment.policyEpoch,
    androidPolicyKeyId: input.enrollment.androidPolicyKeyId,
    androidPolicyPublicKey: input.enrollment.androidPolicyPublicKey,
  };
  const anchor: PolicyTrustAnchor =
    input.existing !== null
      ? {
          kind: 'current',
          revision: input.existing.revision,
          policyDigestHex: input.existing.policyDigestHex,
        }
      : {
          kind: 'initial_pairing',
          revision: input.enrollment.initialRevision,
          policyDigestHex: input.enrollment.initialPolicyDigestHex,
        };

  let verified: PolicyVerifyResult;
  try {
    verified = await verifyPolicyEnvelope({
      envelope: input.envelope,
      enrollment,
      browserEcdhPrivateKey: input.browserEcdhPrivateKey,
      anchor,
    });
  } catch {
    verified = { ok: false, code: 'envelope_malformed' };
  }

  if (verified.ok) {
    try {
      await writeMeta(input.db, META_KEYS.policyIntegrity, null);
    } catch {
      // Clearing a stale marker is best effort; the verified policy commits separately.
    }
    return {
      result: 'verified',
      record: {
        id: POLICY_CURRENT_ID,
        policy: verified.policy,
        policyEpoch: verified.header.policyEpoch,
        revision: verified.revision,
        policyDigestHex: verified.policyDigestHex,
        header: verified.header,
        verifiedAtMs: input.nowMs,
      },
    };
  }

  const markerCode = INTEGRITY_MARKER_FOR[verified.code] ?? null;
  if (markerCode !== null) {
    try {
      await writeMeta(input.db, META_KEYS.policyIntegrity, {
        code: markerCode,
        revision: envelopeRevision(input.envelope),
        observedAtMs: input.nowMs,
      });
    } catch {
      // The rejection still stands even if the marker cannot be persisted.
    }
  }
  const recoveryRequired = RECOVERY_FAILURE_CODES.includes(verified.code);
  if (recoveryRequired) await markDeviceAuthorization(input.db, 'recovery_required');
  return { result: 'rejected', code: verified.code, markerCode, recoveryRequired };
}
