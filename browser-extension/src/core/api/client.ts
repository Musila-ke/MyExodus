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
  parseAckResponse,
  parseChallengeResponse,
  parseErrorResponse,
  parseSyncResponse,
  ResponseSchemaError,
  type AckResponse,
  type ChallengeResponse,
  type ServerTimeProof,
  type SyncResponse,
} from './schemas.ts';
import type { Enforcement, HostAccess } from '../status/dimensions.ts';

export const DEFAULT_API_TIMEOUT_MS = 10_000;
export const DATASET_MANIFEST_TIMEOUT_MS = 10_000;
export const DATASET_DOWNLOAD_TIMEOUT_MS = 60_000;
export const DATASET_MANIFEST_PATH = '/api/v1/browser/datasets/current/manifest';

// Exact /sync request body field set (backend SYNC_KEYS). Type aliases (not interfaces) so
// the objects stay assignable to JsonValue.
export type SyncRequestBody = {
  lastPolicyEpoch: string | null;
  lastPolicyRevision: string | null;
  activeDatasetVersion: string | null;
  activeRuleDigest: string | null;
  activeRuleCount: number;
  browserVersion: string;
  extensionVersion: string;
  hostAccess: HostAccess;
  privateWindowCoverage: 'unsupported';
  enforcement: Enforcement;
};

// Exact /ack request body field set (backend ACK_KEYS).
export type AckRequestBody = {
  policyEpoch: string;
  policyRevision: string;
  datasetVersion: string;
  activeRuleDigest: string;
  activeRuleCount: number;
  activationId: string;
};

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface FetchStreamResponseLike extends FetchResponseLike {
  body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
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
export type FetchStreamLike = (url: string, init: FetchRequestInitLike) => Promise<FetchStreamResponseLike>;

const defaultFetch: FetchLike = (url, init) => fetch(url, init);
const defaultStreamFetch: FetchStreamLike = (url, init) => fetch(url, init);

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

function parseJsonResponse(
  status: number,
  contentType: string | null,
  text: string,
  retryAfterHeader: string | null,
): { json: JsonValue; retryAfterSeconds: number | null } {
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
  return { json, retryAfterSeconds };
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
  const { json, retryAfterSeconds } = parseJsonResponse(status, contentType, text, retryAfterHeader);
  return { status, json, retryAfterSeconds };
}

export interface DatasetManifestFetchInput {
  datasetBaseUrl: string;
  etag?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export type DatasetManifestFetchResult =
  | { status: 'ok'; manifestText: string }
  | { status: 'not_modified' };

// Public current-manifest endpoint (plan §8.8): 200 carries the JCS manifest text; 304 means
// the caller's If-None-Match still matches.
export async function fetchDatasetCurrentManifest(
  input: DatasetManifestFetchInput,
): Promise<DatasetManifestFetchResult> {
  const baseUrl = normalizeBaseUrl(input.datasetBaseUrl);
  const fetchImpl = input.fetchImpl ?? defaultFetch;
  const timeoutMs = input.timeoutMs ?? DATASET_MANIFEST_TIMEOUT_MS;
  const headers: Record<string, string> = {};
  if (input.etag !== undefined && input.etag !== null) headers['if-none-match'] = input.etag;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number;
  let contentType: string | null;
  let retryAfterHeader: string | null;
  let text: string;
  try {
    const response = await fetchImpl(`${baseUrl}${DATASET_MANIFEST_PATH}`, {
      method: 'GET',
      headers,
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
  if (status === 304) {
    if (input.etag === undefined || input.etag === null) throw new BrowserApiError('INVALID_RESPONSE', { status });
    return { status: 'not_modified' };
  }
  parseJsonResponse(status, contentType, text, retryAfterHeader);
  return { status: 'ok', manifestText: text };
}

export interface DatasetPackFetchInput {
  datasetBaseUrl: string;
  packPath: string;
  maxBytes: number;
  fetchImpl?: FetchStreamLike;
  timeoutMs?: number;
}

export type DatasetPackFetchResult = { status: 'ok'; bytes: Bytes } | { status: 'too_large' };

// Bounded streaming pack download (plan §4.12): never buffers past `maxBytes`.
export async function fetchDatasetPack(input: DatasetPackFetchInput): Promise<DatasetPackFetchResult> {
  const baseUrl = normalizeBaseUrl(input.datasetBaseUrl);
  const path = input.packPath;
  if (
    !path.startsWith('/api/v1/browser/datasets/') ||
    path.includes('?') ||
    path.includes('#') ||
    path.includes('..') ||
    !Number.isSafeInteger(input.maxBytes) ||
    input.maxBytes <= 0
  ) {
    throw new BrowserApiError('INVALID_REQUEST');
  }
  const fetchImpl = input.fetchImpl ?? defaultStreamFetch;
  const timeoutMs = input.timeoutMs ?? DATASET_DOWNLOAD_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'GET',
      headers: {},
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    const status = response.status;
    if (status < 200 || status >= 300) {
      const text = await response.text();
      parseJsonResponse(status, response.headers.get('content-type'), text, response.headers.get('retry-after'));
      throw new BrowserApiError('INVALID_RESPONSE', { status });
    }
    const mediaType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/gzip') throw new BrowserApiError('INVALID_RESPONSE', { status });
    const contentLength = (response.headers.get('content-length') ?? '').trim();
    if (/^[0-9]{1,15}$/.test(contentLength) && Number(contentLength) > input.maxBytes) {
      if (response.body !== null) await response.body.cancel();
      return { status: 'too_large' };
    }
    if (response.body === null) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > input.maxBytes) return { status: 'too_large' };
      return { status: 'ok', bytes };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.length;
      if (total > input.maxBytes) {
        await reader.cancel();
        return { status: 'too_large' };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { status: 'ok', bytes };
  } catch (error) {
    if (error instanceof BrowserApiError) throw error;
    if (controller.signal.aborted) throw new BrowserApiError('TIMEOUT', { retryable: true });
    throw new BrowserApiError('NETWORK_FAILURE', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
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

export interface SyncRequestInput {
  apiBaseUrl: string;
  deviceKey: DeviceSigner;
  body: SyncRequestBody;
  requestId?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface SyncRequestResult {
  requestId: string;
  response: SyncResponse;
}

export async function sendSyncRequest(input: SyncRequestInput): Promise<SyncRequestResult> {
  const signed = await sendSignedRequest({
    apiBaseUrl: input.apiBaseUrl,
    deviceKey: input.deviceKey,
    method: 'POST',
    path: `/api/v1/browser/devices/${input.deviceKey.deviceId}/sync`,
    body: input.body,
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  try {
    const response = parseSyncResponse(signed.json, {
      deviceId: input.deviceKey.deviceId,
      requestId: signed.requestId,
    });
    return { requestId: signed.requestId, response };
  } catch (error) {
    if (error instanceof ResponseSchemaError) {
      throw new BrowserApiError('INVALID_RESPONSE', { status: signed.status });
    }
    throw error;
  }
}

export interface AckRequestInput {
  apiBaseUrl: string;
  deviceKey: DeviceSigner;
  requestId: string;
  body: AckRequestBody;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export async function sendAckRequest(input: AckRequestInput): Promise<AckResponse> {
  const signed = await sendSignedRequest({
    apiBaseUrl: input.apiBaseUrl,
    deviceKey: input.deviceKey,
    method: 'POST',
    path: `/api/v1/browser/devices/${input.deviceKey.deviceId}/ack`,
    body: input.body,
    requestId: input.requestId,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  try {
    return parseAckResponse(signed.json, {
      deviceId: input.deviceKey.deviceId,
      activationId: input.body.activationId,
      policyEpoch: input.body.policyEpoch,
      policyRevision: input.body.policyRevision,
      datasetVersion: input.body.datasetVersion,
    });
  } catch (error) {
    if (error instanceof ResponseSchemaError) {
      throw new BrowserApiError('INVALID_RESPONSE', { status: signed.status });
    }
    throw error;
  }
}
