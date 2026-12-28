// Strict response schemas and the server error contract (plan §4.11, §8.7). The server
// time proof is structure- and binding-checked here; callers verify its P-256 signature
// against the pinned VPS control key.
import { base64UrlToBytes } from '../crypto/encoding.ts';
import type { JsonValue } from '../crypto/json.ts';
import { parseSasTranscript, type SasTranscript } from '../crypto/sas.ts';
import { KEY_ID_RE, SHA256_HEX_RE, UUID_RE } from '../crypto/schema.ts';
import { BrowserApiError } from './errors.ts';

export const TIME_PROOF_PROTOCOL = 'myexodus-browser-time-v1';

export class ResponseSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseSchemaError';
  }
}

const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const ERROR_MESSAGE_MAX = 300;

function exactObject(
  value: JsonValue,
  keys: readonly string[],
  what: string,
): { [key: string]: JsonValue } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ResponseSchemaError(`${what}: expected object`);
  }
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw new ResponseSchemaError(`${what}: unexpected field set`);
  }
  return value;
}

function requireNonNegativeInt(value: JsonValue, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ResponseSchemaError(`${what}: expected non-negative integer`);
  }
  return value;
}

export interface ServerTimeProof {
  protocol: string;
  deviceId: string;
  requestId: string;
  serverTimeMs: number;
  controlKeyId: string;
  signature: string;
}

export interface TimeProofExpectation {
  deviceId: string;
  requestId: string;
  serverTimeMs: number;
}

export function parseServerTimeProof(value: JsonValue, expected: TimeProofExpectation): ServerTimeProof {
  const record = exactObject(
    value,
    ['protocol', 'deviceId', 'requestId', 'serverTimeMs', 'controlKeyId', 'signature'],
    'serverTimeProof',
  );
  if (record.protocol !== TIME_PROOF_PROTOCOL) throw new ResponseSchemaError('serverTimeProof: unexpected protocol');
  if (record.deviceId !== expected.deviceId) throw new ResponseSchemaError('serverTimeProof: deviceId mismatch');
  if (record.requestId !== expected.requestId) throw new ResponseSchemaError('serverTimeProof: requestId mismatch');
  const serverTimeMs = requireNonNegativeInt(record.serverTimeMs, 'serverTimeProof.serverTimeMs');
  if (serverTimeMs !== expected.serverTimeMs) throw new ResponseSchemaError('serverTimeProof: serverTimeMs mismatch');
  if (typeof record.controlKeyId !== 'string' || !KEY_ID_RE.test(record.controlKeyId)) {
    throw new ResponseSchemaError('serverTimeProof: invalid controlKeyId');
  }
  let signatureBytes;
  try {
    signatureBytes = typeof record.signature === 'string' ? base64UrlToBytes(record.signature) : null;
  } catch {
    signatureBytes = null;
  }
  if (signatureBytes === null || signatureBytes.length !== 64) {
    throw new ResponseSchemaError('serverTimeProof: invalid signature');
  }
  return {
    protocol: TIME_PROOF_PROTOCOL,
    deviceId: expected.deviceId,
    requestId: expected.requestId,
    serverTimeMs,
    controlKeyId: record.controlKeyId,
    signature: record.signature as string,
  };
}

export interface ChallengeResponse {
  ticket: string;
  expiresAtServerMs: number;
  serverTimeMs: number;
  serverTimeProof: ServerTimeProof;
}

export interface ChallengeResponseExpectation {
  deviceId: string;
  requestId: string;
}

export function parseChallengeResponse(
  value: JsonValue,
  expected: ChallengeResponseExpectation,
): ChallengeResponse {
  const record = exactObject(
    value,
    ['ticket', 'expiresAtServerMs', 'serverTimeMs', 'serverTimeProof'],
    'challengeResponse',
  );
  if (typeof record.ticket !== 'string' || record.ticket.length === 0) {
    throw new ResponseSchemaError('challengeResponse: invalid ticket');
  }
  const expiresAtServerMs = requireNonNegativeInt(record.expiresAtServerMs, 'challengeResponse.expiresAtServerMs');
  const serverTimeMs = requireNonNegativeInt(record.serverTimeMs, 'challengeResponse.serverTimeMs');
  const serverTimeProof = parseServerTimeProof(record.serverTimeProof, {
    deviceId: expected.deviceId,
    requestId: expected.requestId,
    serverTimeMs,
  });
  return { ticket: record.ticket, expiresAtServerMs, serverTimeMs, serverTimeProof };
}

export interface SyncResponse {
  deviceId: string;
  policyEnvelope: JsonValue | null;
  datasetManifest: JsonValue | null;
  presence: 'accepted';
  policyFreshness: 'current';
  lastSuccessfulSyncAtServerMs: number;
  uninstallSignalUrl: string | null;
  uninstallSignalExpiresAtServerMs: number | null;
  serverTimeMs: number;
  serverTimeProof: ServerTimeProof;
  correlationId: string;
}

export interface SyncResponseExpectation {
  deviceId: string;
  requestId: string;
}

const SYNC_RESPONSE_KEYS = [
  'deviceId', 'policyEnvelope', 'datasetManifest', 'presence', 'policyFreshness',
  'lastSuccessfulSyncAtServerMs', 'uninstallSignalUrl', 'uninstallSignalExpiresAtServerMs',
  'serverTimeMs', 'serverTimeProof', 'correlationId',
] as const;

function requireNullableObject(value: JsonValue, what: string): JsonValue | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ResponseSchemaError(`${what}: expected object or null`);
  }
  return value;
}

export function parseSyncResponse(value: JsonValue, expected: SyncResponseExpectation): SyncResponse {
  const record = exactObject(value, SYNC_RESPONSE_KEYS, 'syncResponse');
  if (record.deviceId !== expected.deviceId) throw new ResponseSchemaError('syncResponse: deviceId mismatch');
  const policyEnvelope = requireNullableObject(record.policyEnvelope, 'syncResponse.policyEnvelope');
  const datasetManifest = requireNullableObject(record.datasetManifest, 'syncResponse.datasetManifest');
  if (record.presence !== 'accepted') throw new ResponseSchemaError('syncResponse: unexpected presence');
  if (record.policyFreshness !== 'current') throw new ResponseSchemaError('syncResponse: unexpected policyFreshness');
  const lastSuccessfulSyncAtServerMs = requireNonNegativeInt(
    record.lastSuccessfulSyncAtServerMs,
    'syncResponse.lastSuccessfulSyncAtServerMs',
  );
  if (
    (record.uninstallSignalUrl !== null && typeof record.uninstallSignalUrl !== 'string') ||
    (record.uninstallSignalExpiresAtServerMs !== null &&
      (typeof record.uninstallSignalExpiresAtServerMs !== 'number' ||
        !Number.isSafeInteger(record.uninstallSignalExpiresAtServerMs) ||
        record.uninstallSignalExpiresAtServerMs < 0)) ||
    (record.uninstallSignalUrl === null) !== (record.uninstallSignalExpiresAtServerMs === null)
  ) {
    throw new ResponseSchemaError('syncResponse: invalid uninstall signal fields');
  }
  const serverTimeMs = requireNonNegativeInt(record.serverTimeMs, 'syncResponse.serverTimeMs');
  const serverTimeProof = parseServerTimeProof(record.serverTimeProof, {
    deviceId: expected.deviceId,
    requestId: expected.requestId,
    serverTimeMs,
  });
  if (typeof record.correlationId !== 'string' || !UUID_RE.test(record.correlationId)) {
    throw new ResponseSchemaError('syncResponse: invalid correlationId');
  }
  return {
    deviceId: expected.deviceId,
    policyEnvelope,
    datasetManifest,
    presence: 'accepted',
    policyFreshness: 'current',
    lastSuccessfulSyncAtServerMs,
    uninstallSignalUrl: record.uninstallSignalUrl as string | null,
    uninstallSignalExpiresAtServerMs: record.uninstallSignalExpiresAtServerMs as number | null,
    serverTimeMs,
    serverTimeProof,
    correlationId: record.correlationId,
  };
}

export interface AckResponse {
  deviceId: string;
  activationId: string;
  policyEpoch: string;
  policyRevision: string;
  datasetVersion: string;
  acknowledged: true;
}

export interface AckResponseExpectation {
  deviceId: string;
  activationId: string;
  policyEpoch: string;
  policyRevision: string;
  datasetVersion: string;
}

const ACK_RESPONSE_KEYS = [
  'deviceId', 'activationId', 'policyEpoch', 'policyRevision', 'datasetVersion', 'acknowledged',
] as const;

export function parseAckResponse(value: JsonValue, expected: AckResponseExpectation): AckResponse {
  const record = exactObject(value, ACK_RESPONSE_KEYS, 'ackResponse');
  if (record.acknowledged !== true) throw new ResponseSchemaError('ackResponse: not acknowledged');
  if (record.deviceId !== expected.deviceId) throw new ResponseSchemaError('ackResponse: deviceId mismatch');
  if (record.activationId !== expected.activationId) throw new ResponseSchemaError('ackResponse: activationId mismatch');
  if (record.policyEpoch !== expected.policyEpoch) throw new ResponseSchemaError('ackResponse: policyEpoch mismatch');
  if (record.policyRevision !== expected.policyRevision) {
    throw new ResponseSchemaError('ackResponse: policyRevision mismatch');
  }
  if (record.datasetVersion !== expected.datasetVersion) {
    throw new ResponseSchemaError('ackResponse: datasetVersion mismatch');
  }
  if (
    typeof record.policyRevision !== 'string' || !/^[0-9]{1,20}$/.test(record.policyRevision) ||
    typeof record.datasetVersion !== 'string' || !/^[0-9]{1,20}$/.test(record.datasetVersion) ||
    typeof record.policyEpoch !== 'string' || !UUID_RE.test(record.policyEpoch) ||
    typeof record.activationId !== 'string' || !UUID_RE.test(record.activationId)
  ) {
    throw new ResponseSchemaError('ackResponse: invalid field');
  }
  return {
    deviceId: expected.deviceId,
    activationId: expected.activationId,
    policyEpoch: expected.policyEpoch,
    policyRevision: expected.policyRevision,
    datasetVersion: expected.datasetVersion,
    acknowledged: true,
  };
}

export interface RevocationAckResponse {
  deviceId: string;
  receiptId: string;
  cleanupAcknowledged: true;
  remainingOwnedDynamicRuleCount: number;
}

export interface RevocationAckExpectation {
  deviceId: string;
  receiptId: string;
}

const REVOCATION_ACK_RESPONSE_KEYS = [
  'deviceId', 'receiptId', 'cleanupAcknowledged', 'remainingOwnedDynamicRuleCount',
] as const;

export function parseRevocationAckResponse(
  value: JsonValue,
  expected: RevocationAckExpectation,
): RevocationAckResponse {
  const record = exactObject(value, REVOCATION_ACK_RESPONSE_KEYS, 'revocationAckResponse');
  if (record.cleanupAcknowledged !== true) {
    throw new ResponseSchemaError('revocationAckResponse: not acknowledged');
  }
  if (record.deviceId !== expected.deviceId) throw new ResponseSchemaError('revocationAckResponse: deviceId mismatch');
  if (typeof record.receiptId !== 'string' || !UUID_RE.test(record.receiptId)) {
    throw new ResponseSchemaError('revocationAckResponse: invalid receiptId');
  }
  if (record.receiptId !== expected.receiptId) throw new ResponseSchemaError('revocationAckResponse: receiptId mismatch');
  const remaining = requireNonNegativeInt(
    record.remainingOwnedDynamicRuleCount,
    'revocationAckResponse.remainingOwnedDynamicRuleCount',
  );
  if (remaining !== 0) throw new ResponseSchemaError('revocationAckResponse: rules remaining');
  return {
    deviceId: expected.deviceId,
    receiptId: expected.receiptId,
    cleanupAcknowledged: true,
    remainingOwnedDynamicRuleCount: 0,
  };
}

export interface UnpairRequestResponse {
  status: 'pending_android_approval';
  requestId: string;
}

export interface UnpairRequestExpectation {
  requestId: string;
}

const UNPAIR_REQUEST_RESPONSE_KEYS = ['status', 'requestId'] as const;

export function parseUnpairRequestResponse(
  value: JsonValue,
  expected: UnpairRequestExpectation,
): UnpairRequestResponse {
  const record = exactObject(value, UNPAIR_REQUEST_RESPONSE_KEYS, 'unpairRequestResponse');
  if (record.status !== 'pending_android_approval') {
    throw new ResponseSchemaError('unpairRequestResponse: unexpected status');
  }
  if (typeof record.requestId !== 'string' || !UUID_RE.test(record.requestId)) {
    throw new ResponseSchemaError('unpairRequestResponse: invalid requestId');
  }
  if (record.requestId !== expected.requestId) {
    throw new ResponseSchemaError('unpairRequestResponse: requestId mismatch');
  }
  return { status: 'pending_android_approval', requestId: expected.requestId };
}

function requireBase64UrlOfLength(value: JsonValue, what: string, expectedLength: number): string {
  if (typeof value !== 'string') throw new ResponseSchemaError(`${what}: expected base64url string`);
  let bytes;
  try {
    bytes = base64UrlToBytes(value);
  } catch {
    throw new ResponseSchemaError(`${what}: invalid base64url`);
  }
  if (bytes.length !== expectedLength) throw new ResponseSchemaError(`${what}: unexpected length`);
  return value;
}

function requireUuidField(value: JsonValue, what: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new ResponseSchemaError(`${what}: invalid UUID`);
  return value;
}

function requireKeyIdField(value: JsonValue, what: string): string {
  if (typeof value !== 'string' || !KEY_ID_RE.test(value)) throw new ResponseSchemaError(`${what}: invalid key ID`);
  return value;
}

function requirePointField(value: JsonValue, what: string): string {
  if (typeof value !== 'string') throw new ResponseSchemaError(`${what}: expected point`);
  let bytes;
  try {
    bytes = base64UrlToBytes(value);
  } catch {
    throw new ResponseSchemaError(`${what}: invalid point`);
  }
  if (bytes.length !== 65 || bytes[0] !== 0x04) throw new ResponseSchemaError(`${what}: invalid point`);
  return value;
}

export interface PairingCreateResponse {
  sessionId: string;
  pairingCapability: string;
  serverNonce: string;
  deviceId: string;
  expiresAtServerMs: number;
  serverTimeMs: number;
  serverTimeProof: ServerTimeProof;
}

export interface PairingCreateExpectation {
  requestId: string;
}

const PAIRING_CREATE_KEYS = [
  'sessionId', 'pairingCapability', 'serverNonce', 'deviceId',
  'expiresAtServerMs', 'serverTimeMs', 'serverTimeProof',
] as const;

export function parsePairingCreateResponse(
  value: JsonValue,
  expected: PairingCreateExpectation,
): PairingCreateResponse {
  const record = exactObject(value, PAIRING_CREATE_KEYS, 'pairingCreateResponse');
  const sessionId = requireBase64UrlOfLength(record.sessionId, 'pairingCreateResponse.sessionId', 24);
  const pairingCapability = requireBase64UrlOfLength(
    record.pairingCapability,
    'pairingCreateResponse.pairingCapability',
    32,
  );
  const serverNonce = requireBase64UrlOfLength(record.serverNonce, 'pairingCreateResponse.serverNonce', 32);
  const deviceId = requireUuidField(record.deviceId, 'pairingCreateResponse.deviceId');
  const expiresAtServerMs = requireNonNegativeInt(record.expiresAtServerMs, 'pairingCreateResponse.expiresAtServerMs');
  const serverTimeMs = requireNonNegativeInt(record.serverTimeMs, 'pairingCreateResponse.serverTimeMs');
  const serverTimeProof = parseServerTimeProof(record.serverTimeProof, {
    deviceId,
    requestId: expected.requestId,
    serverTimeMs,
  });
  return {
    sessionId,
    pairingCapability,
    serverNonce,
    deviceId,
    expiresAtServerMs,
    serverTimeMs,
    serverTimeProof,
  };
}

export const PAIRING_POLL_STATES = ['waiting_for_android', 'approved', 'completed', 'cancelled', 'expired'] as const;
export type PairingPollState = (typeof PAIRING_POLL_STATES)[number];

export interface PairingPollResponse {
  sessionId: string;
  state: PairingPollState;
  deviceId: string;
  expiresAtServerMs: number;
  androidPolicyKeyId: string | null;
  androidPolicyPublicKey: string | null;
  policyEpoch: string | null;
  initialPolicyRevision: string | null;
  initialPolicyDigest: string | null;
  sasTranscript: SasTranscript | null;
  initialPolicyEnvelope: JsonValue | null;
  serverTimeMs: number;
  serverTimeProof: ServerTimeProof;
}

export interface PairingPollExpectation {
  sessionId: string;
  deviceId: string;
  requestId: string;
}

const PAIRING_POLL_KEYS = [
  'sessionId', 'state', 'deviceId', 'expiresAtServerMs',
  'androidPolicyKeyId', 'androidPolicyPublicKey', 'policyEpoch',
  'initialPolicyRevision', 'initialPolicyDigest', 'sasTranscript',
  'initialPolicyEnvelope', 'serverTimeMs', 'serverTimeProof',
] as const;

export function parsePairingPollResponse(
  value: JsonValue,
  expected: PairingPollExpectation,
): PairingPollResponse {
  const record = exactObject(value, PAIRING_POLL_KEYS, 'pairingPollResponse');
  if (record.sessionId !== expected.sessionId) {
    throw new ResponseSchemaError('pairingPollResponse: sessionId mismatch');
  }
  if (record.deviceId !== expected.deviceId) {
    throw new ResponseSchemaError('pairingPollResponse: deviceId mismatch');
  }
  if (
    typeof record.state !== 'string' ||
    !(PAIRING_POLL_STATES as readonly string[]).includes(record.state)
  ) {
    throw new ResponseSchemaError('pairingPollResponse: unexpected state');
  }
  const state = record.state as PairingPollState;
  const expiresAtServerMs = requireNonNegativeInt(record.expiresAtServerMs, 'pairingPollResponse.expiresAtServerMs');
  const serverTimeMs = requireNonNegativeInt(record.serverTimeMs, 'pairingPollResponse.serverTimeMs');
  const serverTimeProof = parseServerTimeProof(record.serverTimeProof, {
    deviceId: expected.deviceId,
    requestId: expected.requestId,
    serverTimeMs,
  });

  const approvalFields = [
    record.androidPolicyKeyId,
    record.androidPolicyPublicKey,
    record.policyEpoch,
    record.initialPolicyRevision,
    record.initialPolicyDigest,
    record.sasTranscript,
    record.initialPolicyEnvelope,
  ];
  const presentCount = approvalFields.filter((entry) => entry !== null).length;
  const anyPresent = presentCount > 0;
  const allPresent = presentCount === approvalFields.length;
  if (anyPresent !== allPresent) {
    throw new ResponseSchemaError('pairingPollResponse: inconsistent approval fields');
  }
  if ((state === 'approved' || state === 'completed') && !allPresent) {
    throw new ResponseSchemaError('pairingPollResponse: missing approval fields');
  }
  if ((state === 'waiting_for_android' || state === 'cancelled') && anyPresent) {
    throw new ResponseSchemaError('pairingPollResponse: unexpected approval fields');
  }
  if (!anyPresent) {
    return {
      sessionId: expected.sessionId,
      state,
      deviceId: expected.deviceId,
      expiresAtServerMs,
      androidPolicyKeyId: null,
      androidPolicyPublicKey: null,
      policyEpoch: null,
      initialPolicyRevision: null,
      initialPolicyDigest: null,
      sasTranscript: null,
      initialPolicyEnvelope: null,
      serverTimeMs,
      serverTimeProof,
    };
  }

  const androidPolicyKeyId = requireKeyIdField(record.androidPolicyKeyId, 'pairingPollResponse.androidPolicyKeyId');
  const androidPolicyPublicKey = requirePointField(
    record.androidPolicyPublicKey,
    'pairingPollResponse.androidPolicyPublicKey',
  );
  const policyEpoch = requireUuidField(record.policyEpoch, 'pairingPollResponse.policyEpoch');
  if (
    typeof record.initialPolicyRevision !== 'string' ||
    !/^[0-9]{1,20}$/.test(record.initialPolicyRevision)
  ) {
    throw new ResponseSchemaError('pairingPollResponse: invalid initialPolicyRevision');
  }
  if (
    typeof record.initialPolicyDigest !== 'string' ||
    !SHA256_HEX_RE.test(record.initialPolicyDigest)
  ) {
    throw new ResponseSchemaError('pairingPollResponse: invalid initialPolicyDigest');
  }
  if (
    record.initialPolicyEnvelope === null ||
    typeof record.initialPolicyEnvelope !== 'object' ||
    Array.isArray(record.initialPolicyEnvelope)
  ) {
    throw new ResponseSchemaError('pairingPollResponse: invalid initialPolicyEnvelope');
  }
  let sasTranscript: SasTranscript;
  try {
    sasTranscript = parseSasTranscript(record.sasTranscript);
  } catch {
    throw new ResponseSchemaError('pairingPollResponse: invalid sasTranscript');
  }
  return {
    sessionId: expected.sessionId,
    state,
    deviceId: expected.deviceId,
    expiresAtServerMs,
    androidPolicyKeyId,
    androidPolicyPublicKey,
    policyEpoch,
    initialPolicyRevision: record.initialPolicyRevision,
    initialPolicyDigest: record.initialPolicyDigest,
    sasTranscript,
    initialPolicyEnvelope: record.initialPolicyEnvelope,
    serverTimeMs,
    serverTimeProof,
  };
}

export interface PairingCompleteResponse {
  deviceId: string;
  state: 'paired';
  policyEpoch: string;
  androidPolicyKeyId: string;
  completedAtServerMs: number;
  serverTimeMs: number;
  serverTimeProof: ServerTimeProof;
}

export interface PairingCompleteExpectation {
  deviceId: string;
  requestId: string;
}

const PAIRING_COMPLETE_KEYS = [
  'deviceId', 'state', 'policyEpoch', 'androidPolicyKeyId',
  'completedAtServerMs', 'serverTimeMs', 'serverTimeProof',
] as const;

export function parsePairingCompleteResponse(
  value: JsonValue,
  expected: PairingCompleteExpectation,
): PairingCompleteResponse {
  const record = exactObject(value, PAIRING_COMPLETE_KEYS, 'pairingCompleteResponse');
  if (record.deviceId !== expected.deviceId) {
    throw new ResponseSchemaError('pairingCompleteResponse: deviceId mismatch');
  }
  if (record.state !== 'paired') throw new ResponseSchemaError('pairingCompleteResponse: unexpected state');
  const policyEpoch = requireUuidField(record.policyEpoch, 'pairingCompleteResponse.policyEpoch');
  const androidPolicyKeyId = requireKeyIdField(
    record.androidPolicyKeyId,
    'pairingCompleteResponse.androidPolicyKeyId',
  );
  const completedAtServerMs = requireNonNegativeInt(
    record.completedAtServerMs,
    'pairingCompleteResponse.completedAtServerMs',
  );
  const serverTimeMs = requireNonNegativeInt(record.serverTimeMs, 'pairingCompleteResponse.serverTimeMs');
  const serverTimeProof = parseServerTimeProof(record.serverTimeProof, {
    deviceId: expected.deviceId,
    requestId: expected.requestId,
    serverTimeMs,
  });
  return {
    deviceId: expected.deviceId,
    state: 'paired',
    policyEpoch,
    androidPolicyKeyId,
    completedAtServerMs,
    serverTimeMs,
    serverTimeProof,
  };
}

export interface EventsAcceptedCount {
  categoryId: string;
  countDelta: number;
}

export interface EventsResponse {
  batchId: string;
  accepted: true;
  duplicate: boolean;
  receivedDay: string;
  acceptedCounts: EventsAcceptedCount[];
}

export interface EventsResponseExpectation {
  batchId: string;
  counts: { categoryId: string; countDelta: number }[];
}

const EVENTS_RESPONSE_KEYS = ['batchId', 'accepted', 'duplicate', 'receivedDay', 'acceptedCounts'] as const;
const EVENT_COUNT_KEYS = ['categoryId', 'countDelta'] as const;
const RECEIVED_DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export function parseEventsResponse(value: JsonValue, expected: EventsResponseExpectation): EventsResponse {
  const record = exactObject(value, EVENTS_RESPONSE_KEYS, 'eventsResponse');
  if (record.batchId !== expected.batchId) throw new ResponseSchemaError('eventsResponse: batchId mismatch');
  if (record.accepted !== true) throw new ResponseSchemaError('eventsResponse: not accepted');
  if (typeof record.duplicate !== 'boolean') throw new ResponseSchemaError('eventsResponse: invalid duplicate');
  if (typeof record.receivedDay !== 'string' || !RECEIVED_DAY_RE.test(record.receivedDay)) {
    throw new ResponseSchemaError('eventsResponse: invalid receivedDay');
  }
  if (!Array.isArray(record.acceptedCounts) || record.acceptedCounts.length !== expected.counts.length) {
    throw new ResponseSchemaError('eventsResponse: acceptedCounts length mismatch');
  }
  const expectedByCategory = new Map(expected.counts.map((row) => [row.categoryId, row.countDelta]));
  const seen = new Set<string>();
  const acceptedCounts: EventsAcceptedCount[] = [];
  for (const rawRow of record.acceptedCounts) {
    const row = exactObject(rawRow, EVENT_COUNT_KEYS, 'eventsResponse.acceptedCounts[]');
    if (typeof row.categoryId !== 'string' || !expectedByCategory.has(row.categoryId)) {
      throw new ResponseSchemaError('eventsResponse: unexpected category');
    }
    if (seen.has(row.categoryId)) throw new ResponseSchemaError('eventsResponse: duplicate category');
    seen.add(row.categoryId);
    const countDelta = requireNonNegativeInt(row.countDelta, 'eventsResponse.acceptedCounts[].countDelta');
    if (countDelta < 1 || countDelta !== expectedByCategory.get(row.categoryId)) {
      throw new ResponseSchemaError('eventsResponse: countDelta mismatch');
    }
    acceptedCounts.push({ categoryId: row.categoryId, countDelta });
  }
  return {
    batchId: expected.batchId,
    accepted: true,
    duplicate: record.duplicate,
    receivedDay: record.receivedDay,
    acceptedCounts,
  };
}

export function parseErrorResponse(
  value: JsonValue,
  status: number,
  retryAfterSeconds: number | null,
): BrowserApiError {
  const outer = exactObject(value, ['error'], 'errorResponse');
  const error = exactObject(outer.error, ['code', 'message', 'retryable', 'correlationId'], 'errorResponse.error');
  if (typeof error.code !== 'string' || !ERROR_CODE_RE.test(error.code)) {
    throw new ResponseSchemaError('errorResponse: invalid code');
  }
  if (typeof error.message !== 'string' || error.message.length === 0 || error.message.length > ERROR_MESSAGE_MAX) {
    throw new ResponseSchemaError('errorResponse: invalid message');
  }
  if (typeof error.retryable !== 'boolean') throw new ResponseSchemaError('errorResponse: invalid retryable');
  if (error.retryable !== (status === 429 || status === 503)) {
    throw new ResponseSchemaError('errorResponse: retryable mismatch');
  }
  if (typeof error.correlationId !== 'string' || !UUID_RE.test(error.correlationId)) {
    throw new ResponseSchemaError('errorResponse: invalid correlationId');
  }
  return new BrowserApiError(error.code, {
    status,
    retryable: error.retryable,
    correlationId: error.correlationId,
    retryAfterSeconds,
  });
}
