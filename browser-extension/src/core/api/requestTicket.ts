// Stateless request ticket verification (plan §4.10, §8.7). A ticket is
// keyId.base64url(JCS(payload)).base64url(HMAC-SHA256) with an exact 11-field payload.
// The extension cannot verify the VPS HMAC; it verifies structure, canonical encoding and
// every binding. Expiry is VPS time only — never compared against the browser clock.
import { base64UrlToBytes, bytesToBase64Url, utf8Decode } from '../crypto/encoding.ts';
import { parseStrictJson, type JsonValue } from '../crypto/json.ts';
import { canonicalize } from '../crypto/jcs.ts';
import { KEY_ID_RE, SHA256_HEX_RE } from '../crypto/schema.ts';

export const TICKET_PROTOCOL = 'myexodus-browser-request-v1';
export const TICKET_SCOPES = ['normal', 'revocation'] as const;
export type TicketScope = (typeof TICKET_SCOPES)[number];
export const TICKET_PAYLOAD_KEYS = [
  'protocol', 'keyId', 'deviceId', 'method', 'path', 'bodySha256', 'requestId',
  'clientNonce', 'challengeNonce', 'expiresAtServerMs', 'scope',
] as const;

export const CHALLENGE_BODY_KEYS = [
  'method', 'path', 'requestId', 'bodySha256', 'scope', 'clientNonce',
] as const;

export class TicketVerificationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'TicketVerificationError';
    this.reason = reason;
  }
}

export interface TicketPayload {
  protocol: string;
  keyId: string;
  deviceId: string;
  method: 'GET' | 'POST';
  path: string;
  bodySha256: string;
  requestId: string;
  clientNonce: string;
  challengeNonce: string;
  expiresAtServerMs: number;
  scope: TicketScope;
}

export interface TicketExpectation {
  deviceId: string;
  method: 'GET' | 'POST';
  path: string;
  bodySha256: string;
  requestId: string;
  clientNonce: string;
  scope: TicketScope;
  expiresAtServerMs: number;
}

export type ChallengeRequestBody = {
  method: 'GET' | 'POST';
  path: string;
  requestId: string;
  bodySha256: string;
  scope: TicketScope;
  clientNonce: string;
};

export function createRequestId(): string {
  return crypto.randomUUID();
}

export function createClientNonce(): string {
  const nonce = new Uint8Array(32);
  crypto.getRandomValues(nonce);
  return bytesToBase64Url(nonce);
}

export function isRevocationScopeRoute(deviceId: string, method: string, path: string): boolean {
  const base = `/api/v1/browser/devices/${deviceId}`;
  if (method === 'GET' && path === `${base}/revocation-receipt`) return true;
  if (method === 'POST' && path === `${base}/revocation-ack`) return true;
  return false;
}

function decodeSegment(segment: string, reason: string): Uint8Array<ArrayBuffer> {
  try {
    return base64UrlToBytes(segment);
  } catch {
    throw new TicketVerificationError(reason);
  }
}

function parsePayload(segment: string): { [key: string]: JsonValue } {
  const bytes = decodeSegment(segment, 'ticket_payload_encoding');
  let text: string;
  try {
    text = utf8Decode(bytes);
  } catch {
    throw new TicketVerificationError('ticket_payload_encoding');
  }
  try {
    const payload = parseStrictJson(text);
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('payload is not an object');
    }
    if (canonicalize(payload) !== text) throw new Error('payload is not canonical JCS');
    return payload;
  } catch {
    throw new TicketVerificationError('ticket_payload_encoding');
  }
}

function isB64uOfBytes(value: JsonValue, length: number): value is string {
  if (typeof value !== 'string') return false;
  try {
    return base64UrlToBytes(value).length === length;
  } catch {
    return false;
  }
}

function isTicketScope(value: JsonValue): value is TicketScope {
  return value === 'normal' || value === 'revocation';
}

export function verifyTicket(ticket: string, expected: TicketExpectation): TicketPayload {
  const parts = ticket.split('.');
  if (parts.length !== 3) throw new TicketVerificationError('ticket_format');
  const [keyId, payloadSegment, macSegment] = parts;
  if (!KEY_ID_RE.test(keyId)) throw new TicketVerificationError('ticket_key_id');
  if (decodeSegment(macSegment, 'ticket_mac_encoding').length !== 32) {
    throw new TicketVerificationError('ticket_mac_encoding');
  }
  const payload = parsePayload(payloadSegment);
  const keys = Object.keys(payload).sort();
  const expectedKeys = [...TICKET_PAYLOAD_KEYS].sort();
  if (keys.length !== expectedKeys.length || keys.some((key, i) => key !== expectedKeys[i])) {
    throw new TicketVerificationError('ticket_payload_fields');
  }
  if (payload.protocol !== TICKET_PROTOCOL) throw new TicketVerificationError('ticket_protocol');
  if (payload.keyId !== keyId) throw new TicketVerificationError('ticket_key_id');
  if (payload.deviceId !== expected.deviceId) throw new TicketVerificationError('ticket_device_mismatch');
  if (payload.method !== expected.method) throw new TicketVerificationError('ticket_method_mismatch');
  if (payload.path !== expected.path) throw new TicketVerificationError('ticket_path_mismatch');
  if (typeof payload.bodySha256 !== 'string' || !SHA256_HEX_RE.test(payload.bodySha256) ||
      payload.bodySha256 !== expected.bodySha256) {
    throw new TicketVerificationError('ticket_body_mismatch');
  }
  if (payload.requestId !== expected.requestId) throw new TicketVerificationError('ticket_request_mismatch');
  if (typeof payload.clientNonce !== 'string' || !isB64uOfBytes(payload.clientNonce, 32) ||
      payload.clientNonce !== expected.clientNonce) {
    throw new TicketVerificationError('ticket_client_nonce_mismatch');
  }
  if (!isB64uOfBytes(payload.challengeNonce, 32)) {
    throw new TicketVerificationError('ticket_challenge_nonce_invalid');
  }
  if (typeof payload.expiresAtServerMs !== 'number' || !Number.isSafeInteger(payload.expiresAtServerMs) ||
      payload.expiresAtServerMs < 0 || payload.expiresAtServerMs !== expected.expiresAtServerMs) {
    throw new TicketVerificationError('ticket_expiry_mismatch');
  }
  if (!isTicketScope(payload.scope) || payload.scope !== expected.scope) {
    throw new TicketVerificationError('ticket_scope_mismatch');
  }
  return {
    protocol: TICKET_PROTOCOL,
    keyId,
    deviceId: expected.deviceId,
    method: expected.method,
    path: expected.path,
    bodySha256: expected.bodySha256,
    requestId: expected.requestId,
    clientNonce: expected.clientNonce,
    challengeNonce: payload.challengeNonce,
    expiresAtServerMs: expected.expiresAtServerMs,
    scope: expected.scope,
  };
}
