// Strict response schemas and the server error contract (plan §4.11, §8.7). The server
// time proof is structure- and binding-checked here; verifying its P-256 signature against
// the pinned VPS control key happens in Step 11 once that key is pinned in public config.
import { base64UrlToBytes } from '../crypto/encoding.ts';
import type { JsonValue } from '../crypto/json.ts';
import { KEY_ID_RE, UUID_RE } from '../crypto/schema.ts';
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
