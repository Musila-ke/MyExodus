// The only module permitted to perform network requests (plan §8.1). Implements the
// §4.10/§8.7 stateless-ticket flow: signed challenge, client-side ticket verification,
// then the device-signature request over exact JCS bytes. No cookies, no redirects.
import { utf8Encode, type Bytes } from '../crypto/encoding.ts';
import { canonicalize } from '../crypto/jcs.ts';
import { parseStrictJson, StrictJsonError, type JsonValue } from '../crypto/json.ts';
import {
  canonicalPath,
  challengePathOf,
  challengeSigningMessage,
  requestSigningMessage,
  sha256HexOf,
  signDeviceMessage,
  type QueryValue,
} from '../crypto/requestSigner.ts';
import { UUID_RE } from '../crypto/schema.ts';
import { BrowserApiError } from './errors.ts';
import {
  createClientNonce,
  createRequestId,
  isRevocationScopeRoute,
  TicketVerificationError,
  verifyTicket,
  type ChallengeRequestBody,
  type TicketPayload,
  type TicketScope,
} from './requestTicket.ts';
import {
  parseChallengeResponse,
  parseErrorResponse,
  ResponseSchemaError,
  type ChallengeResponse,
  type ServerTimeProof,
} from './schemas.ts';

export const DEFAULT_API_TIMEOUT_MS = 10_000;

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface FetchRequestInitLike {
  method: string;
  headers: Record<string, string>;
  body?: Bytes;
  credentials: 'omit';
  redirect: 'error';
  signal: AbortSignal;
}

export type FetchLike = (url: string, init: FetchRequestInitLike) => Promise<FetchResponseLike>;

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

interface JsonHttpResult {
  status: number;
  json: JsonValue;
  retryAfterSeconds: number | null;
}

function parseRetryAfter(header: string | null): number | null {
  const text = header === null ? '' : header.trim();
  if (!/^[0-9]{1,6}$/.test(text)) return null;
  const value = Number(text);
  return value > 0 ? value : null;
}

async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  request: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: Bytes; timeoutMs: number },
): Promise<JsonHttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  let status: number;
  let contentType: string | null;
  let retryAfterHeader: string | null;
  let text: string;
  try {
    const response = await fetchImpl(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    status = response.status;
    contentType = response.headers.get('content-type');
    retryAfterHeader = response.headers.get('retry-after');
    text = await response.text();
  } catch {
    if (controller.signal.aborted) throw new BrowserApiError('TIMEOUT', { retryable: true });
    throw new BrowserApiError('NETWORK_FAILURE', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
  const mediaType = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') throw new BrowserApiError('INVALID_RESPONSE', { status });
  let json: JsonValue;
  try {
    json = parseStrictJson(text);
  } catch (error) {
    if (error instanceof StrictJsonError) throw new BrowserApiError('INVALID_RESPONSE', { status });
    throw error;
  }
  const retryAfterSeconds = parseRetryAfter(retryAfterHeader);
  if (status < 200 || status >= 300) {
    let apiError: BrowserApiError;
    try {
      apiError = parseErrorResponse(json, status, retryAfterSeconds);
    } catch (error) {
      if (error instanceof ResponseSchemaError) throw new BrowserApiError('INVALID_RESPONSE', { status });
      throw error;
    }
    throw apiError;
  }
  return { status, json, retryAfterSeconds };
}

export interface DeviceSigner {
  deviceId: string;
  signingPrivateKey: CryptoKey;
}

export interface SignedRequestInput {
  apiBaseUrl: string;
  deviceKey: DeviceSigner;
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, QueryValue>;
  body?: JsonValue;
  scope?: TicketScope;
  requestId?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface SignedRequestResult {
  status: number;
  json: JsonValue;
  requestId: string;
  ticket: TicketPayload;
  serverTimeMs: number;
  serverTimeProof: ServerTimeProof;
  retryAfterSeconds: number | null;
}

function normalizeBaseUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.replace(/\/+$/, '');
  if (!trimmed.startsWith('https://')) throw new BrowserApiError('INVALID_REQUEST');
  return trimmed;
}

async function performSignedRequest(
  input: SignedRequestInput,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<SignedRequestResult> {
  const baseUrl = normalizeBaseUrl(input.apiBaseUrl);
  const { deviceId, signingPrivateKey } = input.deviceKey;
  const scope: TicketScope = input.scope ?? 'normal';
  if (scope !== 'normal' && scope !== 'revocation') throw new BrowserApiError('INVALID_REQUEST');
  if (input.method === 'GET' && input.body !== undefined) throw new BrowserApiError('INVALID_REQUEST');
  if (!input.path.startsWith('/api/v1/') || input.path.includes('?') || input.path.includes('#')) {
    throw new BrowserApiError('INVALID_REQUEST');
  }
  const requestId = input.requestId ?? createRequestId();
  if (!UUID_RE.test(requestId)) throw new BrowserApiError('INVALID_REQUEST');
  const signedPath = canonicalPath(input.path, input.query);
  if (scope === 'revocation' && !isRevocationScopeRoute(deviceId, input.method, signedPath)) {
    throw new BrowserApiError('REVOCATION_SCOPE_NOT_PERMITTED');
  }

  const bodyBytes = input.body === undefined ? undefined : utf8Encode(canonicalize(input.body));
  const bodySha256 = await sha256HexOf(bodyBytes ?? new Uint8Array(0));
  const clientNonce = createClientNonce();

  const challengeBody: ChallengeRequestBody = {
    method: input.method,
    path: signedPath,
    requestId,
    bodySha256,
    scope,
    clientNonce,
  };
  const challengeBytes = utf8Encode(canonicalize(challengeBody));
  const challengeBodyHash = await sha256HexOf(challengeBytes);
  const challengeSignature = await signDeviceMessage(
    signingPrivateKey,
    challengeSigningMessage(deviceId, challengeBodyHash, requestId),
  );
  const challengeResult = await fetchJson(fetchImpl, `${baseUrl}${challengePathOf(deviceId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-mx-device-id': deviceId,
      'x-mx-request-id': requestId,
      'x-mx-challenge-signature': challengeSignature,
    },
    body: challengeBytes,
    timeoutMs,
  });

  let challenge: ChallengeResponse;
  try {
    challenge = parseChallengeResponse(challengeResult.json, { deviceId, requestId });
  } catch (error) {
    if (error instanceof ResponseSchemaError) {
      throw new BrowserApiError('INVALID_RESPONSE', { status: challengeResult.status });
    }
    throw error;
  }
  let ticket: TicketPayload;
  try {
    ticket = verifyTicket(challenge.ticket, {
      deviceId,
      method: input.method,
      path: signedPath,
      bodySha256,
      requestId,
      clientNonce,
      scope,
      expiresAtServerMs: challenge.expiresAtServerMs,
    });
  } catch (error) {
    if (error instanceof TicketVerificationError) {
      throw new BrowserApiError('TICKET_MISMATCH', { status: challengeResult.status });
    }
    throw error;
  }

  const requestSignature = await signDeviceMessage(
    signingPrivateKey,
    await requestSigningMessage(input.method, signedPath, bodySha256, deviceId, requestId, challenge.ticket),
  );
  const headers: Record<string, string> = {
    'x-mx-device-id': deviceId,
    'x-mx-request-id': requestId,
    'x-mx-request-ticket': challenge.ticket,
    'x-mx-device-signature': requestSignature,
  };
  if (bodyBytes !== undefined) headers['content-type'] = 'application/json';
  const result = await fetchJson(fetchImpl, `${baseUrl}${signedPath}`, {
    method: input.method,
    headers,
    ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
    timeoutMs,
  });
  return {
    status: result.status,
    json: result.json,
    requestId,
    ticket,
    serverTimeMs: challenge.serverTimeMs,
    serverTimeProof: challenge.serverTimeProof,
    retryAfterSeconds: result.retryAfterSeconds,
  };
}

export async function sendSignedRequest(input: SignedRequestInput): Promise<SignedRequestResult> {
  const fetchImpl = input.fetchImpl ?? defaultFetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  try {
    return await performSignedRequest(input, fetchImpl, timeoutMs);
  } catch (error) {
    const code = error instanceof BrowserApiError ? error.code : 'UNEXPECTED';
    console.warn('[myexodus] device request failed', code);
    throw error;
  }
}
