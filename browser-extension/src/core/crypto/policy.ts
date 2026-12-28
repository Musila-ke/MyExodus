import type { JsonValue } from './json.ts';
import { base64UrlToBytes, bytesToHex, sha256, utf8Encode } from './encoding.ts';
import { canonicalize } from './jcs.ts';
import { parseRevision } from './hkdf.ts';
import { P1363_SIGNATURE_LENGTH } from './p1363.ts';
import type { Bytes } from './encoding.ts';
import {
  requireArrayField,
  requireBooleanField,
  requireExactObject,
  requireIntegerField,
  requireRfc3339Utc,
  requireStringField,
} from './schema.ts';

export const POLICY_SCHEMA_VERSION = 1;

export interface CategoryToggles {
  adult: boolean;
  gambling: boolean;
  social: boolean;
}

export interface PersonalRestriction {
  ruleId: string;
  domain: string;
  expiresAtUtc: string | null;
}

export interface PolicySnapshot {
  schemaVersion: number;
  accountUid: string;
  deviceId: string;
  policyEpoch: string;
  revision: string;
  issuedAtUtc: string;
  categoryToggles: CategoryToggles;
  personalRestrictions: PersonalRestriction[];
  allowList: string[];
  // Additive field (ADR #377): absent in records/envelopes signed before the YouTube
  // Restricted Mode addendum; absent means the phone default (restricted on). Round-trips
  // exactly so legacy signatures and digests stay verifiable.
  youtubeRestricted?: boolean;
}

export interface SignedPolicyPayload {
  policy: PolicySnapshot;
  signature: string;
}

const POLICY_KEYS = [
  'schemaVersion',
  'accountUid',
  'deviceId',
  'policyEpoch',
  'revision',
  'issuedAtUtc',
  'categoryToggles',
  'personalRestrictions',
  'allowList',
] as const;
const POLICY_KEYS_V2 = [...POLICY_KEYS, 'youtubeRestricted'] as const;
const TOGGLE_KEYS = ['adult', 'gambling', 'social'] as const;
const RESTRICTION_KEYS = ['ruleId', 'domain', 'expiresAtUtc'] as const;
const SIGNED_PAYLOAD_KEYS = ['policy', 'signature'] as const;

export function parsePolicySnapshot(value: JsonValue): PolicySnapshot {
  const hasYoutubeRestricted =
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, 'youtubeRestricted');
  const fields = requireExactObject(value, hasYoutubeRestricted ? POLICY_KEYS_V2 : POLICY_KEYS, 'policy');
  const youtubeRestricted = hasYoutubeRestricted
    ? requireBooleanField(fields.youtubeRestricted, 'policy.youtubeRestricted')
    : undefined;
  const schemaVersion = requireIntegerField(fields.schemaVersion, 'policy.schemaVersion');
  if (schemaVersion !== POLICY_SCHEMA_VERSION) throw new Error('policy: unsupported schemaVersion');
  const revision = requireStringField(fields.revision, 'policy.revision');
  parseRevision(revision);
  const toggleFields = requireExactObject(fields.categoryToggles, TOGGLE_KEYS, 'policy.categoryToggles');
  const personalRestrictions = requireArrayField(fields.personalRestrictions, 'policy.personalRestrictions').map(
    (item, index) => {
      const what = `policy.personalRestrictions[${index}]`;
      const restriction = requireExactObject(item, RESTRICTION_KEYS, what);
      const ruleId = requireStringField(restriction.ruleId, `${what}.ruleId`);
      const domain = requireStringField(restriction.domain, `${what}.domain`);
      const expiresAtUtc =
        restriction.expiresAtUtc === null
          ? null
          : requireRfc3339Utc(requireStringField(restriction.expiresAtUtc, `${what}.expiresAtUtc`), `${what}.expiresAtUtc`);
      return { ruleId, domain, expiresAtUtc };
    },
  );
  const allowList = requireArrayField(fields.allowList, 'policy.allowList').map((item, index) =>
    requireStringField(item, `policy.allowList[${index}]`),
  );
  return {
    schemaVersion,
    accountUid: requireStringField(fields.accountUid, 'policy.accountUid'),
    deviceId: requireStringField(fields.deviceId, 'policy.deviceId'),
    policyEpoch: requireStringField(fields.policyEpoch, 'policy.policyEpoch'),
    revision,
    issuedAtUtc: requireRfc3339Utc(requireStringField(fields.issuedAtUtc, 'policy.issuedAtUtc'), 'policy.issuedAtUtc'),
    categoryToggles: {
      adult: requireBooleanField(toggleFields.adult, 'policy.categoryToggles.adult'),
      gambling: requireBooleanField(toggleFields.gambling, 'policy.categoryToggles.gambling'),
      social: requireBooleanField(toggleFields.social, 'policy.categoryToggles.social'),
    },
    personalRestrictions,
    allowList,
    ...(youtubeRestricted === undefined ? {} : { youtubeRestricted }),
  };
}

export function policySnapshotToJson(policy: PolicySnapshot): JsonValue {
  return {
    schemaVersion: policy.schemaVersion,
    accountUid: policy.accountUid,
    deviceId: policy.deviceId,
    policyEpoch: policy.policyEpoch,
    revision: policy.revision,
    issuedAtUtc: policy.issuedAtUtc,
    categoryToggles: {
      adult: policy.categoryToggles.adult,
      gambling: policy.categoryToggles.gambling,
      social: policy.categoryToggles.social,
    },
    personalRestrictions: policy.personalRestrictions.map((restriction) => ({
      ruleId: restriction.ruleId,
      domain: restriction.domain,
      expiresAtUtc: restriction.expiresAtUtc,
    })),
    allowList: [...policy.allowList],
    ...(policy.youtubeRestricted === undefined ? {} : { youtubeRestricted: policy.youtubeRestricted }),
  };
}

export function parseSignedPolicyPayload(value: JsonValue): SignedPolicyPayload {
  const fields = requireExactObject(value, SIGNED_PAYLOAD_KEYS, 'signed policy payload');
  const signature = requireStringField(fields.signature, 'signed policy payload.signature');
  if (base64UrlToBytes(signature).length !== P1363_SIGNATURE_LENGTH) {
    throw new Error('signed policy payload: signature must be a 64-byte P1363 signature');
  }
  return { policy: parsePolicySnapshot(fields.policy), signature };
}

export function signedPolicyPayloadToJson(payload: SignedPolicyPayload): JsonValue {
  return { policy: policySnapshotToJson(payload.policy), signature: payload.signature };
}

export function policyJcsText(policy: PolicySnapshot): string {
  return canonicalize(policySnapshotToJson(policy));
}

export function policyJcsBytes(policy: PolicySnapshot): Bytes {
  return utf8Encode(policyJcsText(policy));
}

export async function policyDigestHex(policy: PolicySnapshot): Promise<string> {
  return bytesToHex(await sha256(policyJcsBytes(policy)));
}
