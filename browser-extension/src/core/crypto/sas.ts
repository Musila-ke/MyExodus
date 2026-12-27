import type { JsonValue } from './json.ts';
import { bytesToHex, sha256, utf8Encode } from './encoding.ts';
import { canonicalize } from './jcs.ts';
import { parseRevision } from './hkdf.ts';
import { requireExactObject, requireStringField, requireUncompressedPointBase64Url } from './schema.ts';

export const SAS_LABEL = 'MYEXODUS-PAIR-SAS-V1\n';
export const SAS_PROTOCOL = 'myexodus-browser-v1';

export interface SasTranscript {
  protocol: string;
  sessionId: string;
  serverNonce: string;
  accountUid: string;
  deviceId: string;
  browserFamily: string;
  browserEcdhPublicKey: string;
  browserSigningPublicKey: string;
  androidPolicyKeyId: string;
  androidPolicyPublicKey: string;
  policyEpoch: string;
  initialPolicyRevision: string;
  initialPolicyDigest: string;
}

export interface SasResult {
  jcs: string;
  digestHex: string;
  code: string;
}

const TRANSCRIPT_KEYS = [
  'protocol',
  'sessionId',
  'serverNonce',
  'accountUid',
  'deviceId',
  'browserFamily',
  'browserEcdhPublicKey',
  'browserSigningPublicKey',
  'androidPolicyKeyId',
  'androidPolicyPublicKey',
  'policyEpoch',
  'initialPolicyRevision',
  'initialPolicyDigest',
] as const;

const DIGEST_HEX = /^[0-9a-f]{64}$/;

export function parseSasTranscript(value: JsonValue): SasTranscript {
  const fields = requireExactObject(value, TRANSCRIPT_KEYS, 'SAS transcript');
  const transcript: SasTranscript = {
    protocol: requireStringField(fields.protocol, 'SAS transcript.protocol'),
    sessionId: requireStringField(fields.sessionId, 'SAS transcript.sessionId'),
    serverNonce: requireStringField(fields.serverNonce, 'SAS transcript.serverNonce'),
    accountUid: requireStringField(fields.accountUid, 'SAS transcript.accountUid'),
    deviceId: requireStringField(fields.deviceId, 'SAS transcript.deviceId'),
    browserFamily: requireStringField(fields.browserFamily, 'SAS transcript.browserFamily'),
    browserEcdhPublicKey: requireUncompressedPointBase64Url(
      requireStringField(fields.browserEcdhPublicKey, 'SAS transcript.browserEcdhPublicKey'),
      'SAS transcript.browserEcdhPublicKey',
    ),
    browserSigningPublicKey: requireUncompressedPointBase64Url(
      requireStringField(fields.browserSigningPublicKey, 'SAS transcript.browserSigningPublicKey'),
      'SAS transcript.browserSigningPublicKey',
    ),
    androidPolicyKeyId: requireStringField(fields.androidPolicyKeyId, 'SAS transcript.androidPolicyKeyId'),
    androidPolicyPublicKey: requireUncompressedPointBase64Url(
      requireStringField(fields.androidPolicyPublicKey, 'SAS transcript.androidPolicyPublicKey'),
      'SAS transcript.androidPolicyPublicKey',
    ),
    policyEpoch: requireStringField(fields.policyEpoch, 'SAS transcript.policyEpoch'),
    initialPolicyRevision: requireStringField(fields.initialPolicyRevision, 'SAS transcript.initialPolicyRevision'),
    initialPolicyDigest: requireStringField(fields.initialPolicyDigest, 'SAS transcript.initialPolicyDigest'),
  };
  if (transcript.protocol !== SAS_PROTOCOL) throw new Error('SAS transcript: unsupported protocol');
  parseRevision(transcript.initialPolicyRevision);
  if (!DIGEST_HEX.test(transcript.initialPolicyDigest)) {
    throw new Error('SAS transcript: initialPolicyDigest must be lowercase hex SHA-256');
  }
  return transcript;
}

export function sasTranscriptToJson(transcript: SasTranscript): JsonValue {
  return {
    protocol: transcript.protocol,
    sessionId: transcript.sessionId,
    serverNonce: transcript.serverNonce,
    accountUid: transcript.accountUid,
    deviceId: transcript.deviceId,
    browserFamily: transcript.browserFamily,
    browserEcdhPublicKey: transcript.browserEcdhPublicKey,
    browserSigningPublicKey: transcript.browserSigningPublicKey,
    androidPolicyKeyId: transcript.androidPolicyKeyId,
    androidPolicyPublicKey: transcript.androidPolicyPublicKey,
    policyEpoch: transcript.policyEpoch,
    initialPolicyRevision: transcript.initialPolicyRevision,
    initialPolicyDigest: transcript.initialPolicyDigest,
  };
}

export async function computeSasResult(transcript: SasTranscript): Promise<SasResult> {
  const jcs = canonicalize(sasTranscriptToJson(transcript));
  const digest = await sha256(utf8Encode(SAS_LABEL), utf8Encode(jcs));
  const n = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return { jcs, digestHex: bytesToHex(digest), code: String(n % 100_000_000).padStart(8, '0') };
}
