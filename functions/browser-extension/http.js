'use strict';
// HTTP entry for the browser extension API (plan §4.11, §8.7): the single strict route
// table, CORS transport policy (never authorization), exact-JCS JSON body parsing,
// request-ID rules, response shaping and the
// { error: { code, message, retryable, correlationId } } contract.

const { randomUUID } = require('node:crypto');
const { parseStrictJson, canonicalize, isPlainObject } = require('./json');
const { logEvent } = require('./observe');
const { ApiError, errorBody } = require('./errors');
const { isUuid } = require('./validators');
const {
  createPairingSession, pollPairingSession, completePairing,
  getCurrentManifest, getDatasetPack, uninstallSignal,
} = require('./routes-public');
const {
  issueChallenge, syncDevice, ackActivation, requestUnpair,
  getRevocationReceipt, ackRevocation,
} = require('./routes-device');
const { ingestEvents } = require('./routes-telemetry');
const { registerPolicyKey, approvePairing } = require('./routes-android-pairing');
const { listDevices, publishPolicy, revokeDevice, unpairDecision } = require('./routes-android-devices');
const { partnerSummary } = require('./routes-partner');

const PARAM_PATTERNS = {
  deviceId: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  sessionId: '[A-Za-z0-9_-]{32}',
  version: '(?:0|[1-9][0-9]{0,19})',
  capability: '[A-Za-z0-9_-]{1,128}',
};
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const ENVELOPE_MAX_BODY_BYTES = 2 * 1024 * 1024;
const FIREFOX_ORIGIN_RE = /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHROMIUM_ORIGIN_PREFIX = 'chrome-extension://';
const ALLOWED_METHODS = 'GET, POST, OPTIONS';
const ALLOWED_HEADERS = [
  'content-type', 'authorization', 'x-mx-device-id', 'x-mx-request-id',
  'x-mx-challenge-signature', 'x-mx-request-ticket', 'x-mx-device-signature',
  'x-mx-pairing-capability',
].join(', ');
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function route(method, template, handler, options = {}) {
  const names = [];
  const source = template.split('/').map((segment) => {
    if (segment.startsWith(':')) {
      const name = segment.slice(1);
      names.push(name);
      return `(?<${name}>${PARAM_PATTERNS[name]})`;
    }
    return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return {
    method,
    template,
    re: new RegExp(`^${source}$`),
    paramNames: names,
    handler,
    json: options.json === true,
    skipRequestId: options.skipRequestId === true,
    maxBodyBytes: options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES,
  };
}

const ROUTES = [
  route('POST', '/api/v1/browser/pairing-sessions', createPairingSession, { json: true }),
  route('GET', '/api/v1/browser/pairing-sessions/:sessionId', pollPairingSession),
  route('POST', '/api/v1/browser/pairing-sessions/:sessionId/complete', completePairing, { json: true }),
  route('GET', '/api/v1/browser/datasets/current/manifest', getCurrentManifest),
  route('GET', '/api/v1/browser/datasets/:version/pack.ndjson.gz', getDatasetPack),
  route('GET', '/api/v1/browser/uninstall-signal/:capability', uninstallSignal, { skipRequestId: true }),
  route('POST', '/api/v1/browser/devices/:deviceId/challenge', issueChallenge, { json: true }),
  route('POST', '/api/v1/browser/devices/:deviceId/sync', syncDevice, { json: true }),
  route('POST', '/api/v1/browser/devices/:deviceId/ack', ackActivation, { json: true }),
  route('POST', '/api/v1/browser/devices/:deviceId/events', ingestEvents, { json: true }),
  route('POST', '/api/v1/browser/devices/:deviceId/unpair-request', requestUnpair, { json: true }),
  route('GET', '/api/v1/browser/devices/:deviceId/revocation-receipt', getRevocationReceipt),
  route('POST', '/api/v1/browser/devices/:deviceId/revocation-ack', ackRevocation, { json: true }),
  route('POST', '/api/v1/android/browser-policy-key', registerPolicyKey, { json: true }),
  route('POST', '/api/v1/android/browser-pairing-sessions/:sessionId/approve', approvePairing,
    { json: true, maxBodyBytes: ENVELOPE_MAX_BODY_BYTES }),
  route('GET', '/api/v1/android/browser-devices', listDevices),
  route('POST', '/api/v1/android/browser-devices/:deviceId/policy', publishPolicy,
    { json: true, maxBodyBytes: ENVELOPE_MAX_BODY_BYTES }),
  route('POST', '/api/v1/android/browser-devices/:deviceId/revoke', revokeDevice, { json: true }),
  route('POST', '/api/v1/android/browser-devices/:deviceId/unpair-decision', unpairDecision, { json: true }),
  route('GET', '/api/v1/partner/browser-summary', partnerSummary),
];

function lowerHeaders(headers) {
  const out = {};
  if (!headers) return out;
  for (const key of Object.keys(headers)) {
    const value = headers[key];
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

/** Query object in the shape canonicalPath() expects (repeated keys become arrays). */
function queryObjectOf(query) {
  const out = {};
  if (!query) return out;
  if (typeof query.entries === 'function') {
    for (const [key, value] of query) {
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
      } else {
        out[key] = value;
      }
    }
    return out;
  }
  for (const key of Object.keys(query)) out[key] = query[key];
  return out;
}

function isAllowedOrigin(origin, deps) {
  if (typeof origin !== 'string') return false;
  if (FIREFOX_ORIGIN_RE.test(origin)) return true;
  if (origin.startsWith(CHROMIUM_ORIGIN_PREFIX)) {
    return deps.chromiumExtensionIds.has(origin.slice(CHROMIUM_ORIGIN_PREFIX.length));
  }
  return false;
}

function corsHeaders(origin, deps) {
  const headers = { vary: 'Origin' };
  if (isAllowedOrigin(origin, deps)) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-expose-headers'] = 'etag, retry-after';
  }
  return headers;
}

function errorResult(code, correlationId, retryAfterSeconds) {
  const { status, body } = errorBody(code, correlationId);
  const result = { status, json: body };
  if (code === 'RATE_LIMITED' && Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
    result.headers = { 'retry-after': String(retryAfterSeconds) };
  }
  return result;
}

/** Normalizes a handler result into a concrete HTTP response {status, headers, body}. */
function toResponse(result, baseHeaders) {
  const headers = { 'cache-control': 'no-store', ...baseHeaders, ...(result.headers || {}) };
  if (Object.prototype.hasOwnProperty.call(result, 'json')) {
    headers['content-type'] = 'application/json; charset=utf-8';
    return { status: result.status, headers, body: Buffer.from(JSON.stringify(result.json), 'utf8') };
  }
  if (Object.prototype.hasOwnProperty.call(result, 'text')) {
    headers['content-type'] = result.contentType || 'text/plain; charset=utf-8';
    return { status: result.status, headers, body: Buffer.from(result.text, 'utf8') };
  }
  if (Object.prototype.hasOwnProperty.call(result, 'bytes')) {
    headers['content-type'] = result.contentType || 'application/octet-stream';
    return { status: result.status, headers, body: result.bytes };
  }
  return { status: result.status, headers, body: Buffer.alloc(0) };
}

/**
 * Builds the transport-neutral handler: `handle(request) -> {status, headers, body}`.
 * request: {method, path, query (object or URLSearchParams), headers, rawBody Buffer, sourceIp}.
 */
function createBrowserApiHandler(rawDeps) {
  const base = rawDeps || {};
  const deps = {
    ...base,
    presenceCache: base.presenceCache || new Map(),
    publicBaseUrl: base.publicBaseUrl || 'https://myexodus-53804.web.app',
    now: base.now || (() => Date.now()),
    chromiumExtensionIds: base.chromiumExtensionIds instanceof Set
      ? base.chromiumExtensionIds
      : new Set(Array.isArray(base.chromiumExtensionIds) ? base.chromiumExtensionIds : []),
  };

  return async function handle(request) {
    const nowMs = deps.now();
    const method = String(request.method || 'GET').toUpperCase();
    const path = typeof request.path === 'string' ? request.path : '/';
    const headers = lowerHeaders(request.headers);
    const origin = headers.origin;
    const baseCors = corsHeaders(origin, deps);
    const query = queryObjectOf(request.query);
    const rawBody = Buffer.isBuffer(request.rawBody) ? request.rawBody : Buffer.alloc(0);
    const headerRequestId = typeof headers['x-mx-request-id'] === 'string' ? headers['x-mx-request-id'] : null;
    const requestIdValid = isUuid(headerRequestId);
    const correlationId = requestIdValid ? headerRequestId : randomUUID();
    // Never log the raw path: the uninstall route carries its capability in the URL.
    const reject = (code, routeLabel, retryAfterSeconds) => {
      const result = errorResult(code, correlationId, retryAfterSeconds);
      logEvent(deps, 'warn', 'request_rejected', { route: routeLabel, status: result.status, code });
      return result;
    };

    let matched = null;
    const allowedMethods = [];
    for (const candidate of ROUTES) {
      const match = candidate.re.exec(path);
      if (!match) continue;
      if (candidate.method === method) {
        matched = { candidate, match };
        break;
      }
      if (!allowedMethods.includes(candidate.method)) allowedMethods.push(candidate.method);
    }
    const pathKnown = matched !== null || allowedMethods.length > 0;

    if (method === 'OPTIONS') {
      if (!pathKnown) return toResponse(reject('NOT_FOUND', 'unmatched'), baseCors);
      const headersOut = { ...baseCors };
      if (isAllowedOrigin(origin, deps)) {
        headersOut['access-control-allow-methods'] = ALLOWED_METHODS;
        headersOut['access-control-allow-headers'] = ALLOWED_HEADERS;
        headersOut['access-control-max-age'] = '600';
      }
      return { status: 204, headers: { 'cache-control': 'no-store', ...headersOut }, body: Buffer.alloc(0) };
    }

    if (!pathKnown) return toResponse(reject('NOT_FOUND', 'unmatched'), baseCors);
    if (!matched) {
      const allow = [...allowedMethods, 'OPTIONS'].join(', ');
      return toResponse(reject('METHOD_NOT_ALLOWED', 'unmatched'), { ...baseCors, allow });
    }

    const matchedRoute = matched.candidate;
    const routeLabel = `${matchedRoute.method} ${matchedRoute.template}`;
    if (!matchedRoute.skipRequestId && !requestIdValid) {
      return toResponse(reject('VALIDATION_FAILED', routeLabel), baseCors);
    }
    const requestId = matchedRoute.skipRequestId ? correlationId : headerRequestId;

    try {
      if (rawBody.length > matchedRoute.maxBodyBytes) throw new ApiError('MALFORMED_REQUEST');
      let body = null;
      if (matchedRoute.json) {
        const contentType = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') throw new ApiError('MALFORMED_REQUEST');
        let text;
        try {
          text = UTF8_DECODER.decode(rawBody);
        } catch (e) {
          throw new ApiError('MALFORMED_REQUEST');
        }
        try {
          body = parseStrictJson(text);
          if (!isPlainObject(body) || canonicalize(body) !== text) throw new Error('non-canonical');
        } catch (e) {
          throw new ApiError('MALFORMED_REQUEST');
        }
        if (Object.prototype.hasOwnProperty.call(body, 'requestId') && body.requestId !== requestId) {
          throw new ApiError('VALIDATION_FAILED');
        }
      } else if (rawBody.length > 0) {
        throw new ApiError('MALFORMED_REQUEST');
      }

      const params = {};
      for (const name of matchedRoute.paramNames) params[name] = matched.match.groups[name];

      const result = await matchedRoute.handler({
        db: deps.db,
        deps,
        nowMs,
        requestId,
        headers,
        rawBody,
        body,
        params,
        query,
        sourceIp: typeof request.sourceIp === 'string' && request.sourceIp.length > 0
          ? request.sourceIp
          : 'unknown',
        path,
        method,
      });
      const response = toResponse(result, baseCors);
      logEvent(deps, 'info', 'request', { route: routeLabel, status: response.status });
      return response;
    } catch (e) {
      if (e instanceof ApiError) {
        return toResponse(reject(e.code, routeLabel, e.retryAfterSeconds), baseCors);
      }
      logEvent(deps, 'error', 'request_failed', { route: routeLabel, name: e && e.name ? e.name : 'UNKNOWN' });
      return toResponse(errorResult('SERVICE_UNAVAILABLE', correlationId), baseCors);
    }
  };
}

module.exports = { ROUTES, createBrowserApiHandler, toResponse };
