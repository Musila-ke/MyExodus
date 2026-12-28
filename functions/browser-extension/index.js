'use strict';
// Deployment entry for the browser extension API (plan §4.11, §8.7): environment-derived
// dependencies (control signing key, HMAC ticket keys, allowed Chromium extension IDs), the
// transport-neutral handler, the Cloud Functions HTTP adapter and the uninstall and
// permission-alert wake triggers/sweeps.

const nodeCrypto = require('node:crypto');
const { randomUUID } = require('node:crypto');
const { logger } = require('firebase-functions');
const { createBrowserApiHandler } = require('./http');
const { errorBody } = require('./errors');
const { isKeyId } = require('./validators');
const { base64urlDecode } = require('./crypto');

require('../fcm-transport'); // registers the 'fcm' transport (AD-04) for the uninstall wake

const {
  runUninstallNotify,
  runUninstallNotifySweep,
  createUninstallNotifyTrigger,
  createUninstallNotifySweep,
} = require('./uninstall');
const {
  runPermissionNotify,
  runPermissionNotifySweep,
  createPermissionNotifyTrigger,
  createPermissionNotifySweep,
} = require('./browser-alerts');

const DEFAULT_PUBLIC_BASE_URL = 'https://myexodus-53804.web.app';
const CHROMIUM_ID_RE = /^[a-p]{32}$/;
const MIN_TICKET_SECRET_BYTES = 32;
const BASE64_STANDARD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const TICKET_KEY_ENTRY_KEYS = new Set(['keyId', 'secret', 'retireAtServerMs']);

function decodeBase64Strict(text) {
  if (typeof text !== 'string' || !BASE64_STANDARD_RE.test(text)) return null;
  const buffer = Buffer.from(text, 'base64');
  return buffer.toString('base64') === text ? buffer : null;
}

function parseControlKey(env) {
  const keyId = env.MX_BROWSER_CONTROL_KEY_ID;
  const der = decodeBase64Strict(env.MX_BROWSER_CONTROL_KEY_PKCS8_B64);
  if (!isKeyId(keyId) || !der) return null;
  let privateKey;
  try {
    privateKey = nodeCrypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } catch (e) {
    return null;
  }
  if (privateKey.asymmetricKeyType !== 'ec' ||
      !privateKey.asymmetricKeyDetails ||
      privateKey.asymmetricKeyDetails.namedCurve !== 'prime256v1') return null;
  return { keyId, privateKey };
}

function parseTicketKeys(env) {
  const raw = env.MX_BROWSER_TICKET_KEYS;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const keys = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
    if (Object.keys(entry).some((key) => !TICKET_KEY_ENTRY_KEYS.has(key))) return null;
    if (!isKeyId(entry.keyId)) return null;
    const secret = typeof entry.secret === 'string' ? base64urlDecode(entry.secret) : null;
    if (!secret || secret.length < MIN_TICKET_SECRET_BYTES) return null;
    const key = { keyId: entry.keyId, secret };
    if (entry.retireAtServerMs !== undefined) {
      if (typeof entry.retireAtServerMs !== 'number' ||
          !Number.isSafeInteger(entry.retireAtServerMs) || entry.retireAtServerMs < 0) return null;
      key.retireAtServerMs = entry.retireAtServerMs;
    }
    keys.push(key);
  }
  if (new Set(keys.map((key) => key.keyId)).size !== keys.length) return null;
  return keys;
}

function parseChromiumExtensionIds(env) {
  const raw = env.MX_BROWSER_CHROMIUM_EXTENSION_IDS;
  if (raw === undefined || raw === null || raw === '') return new Set();
  if (typeof raw !== 'string') return null;
  const ids = raw.split(',').map((id) => id.trim()).filter((id) => id.length > 0);
  if (ids.some((id) => !CHROMIUM_ID_RE.test(id))) return null;
  return new Set(ids);
}

function parsePublicBaseUrl(env) {
  const raw = env.MX_PUBLIC_BASE_URL;
  const value = typeof raw === 'string' && raw.length > 0 ? raw : DEFAULT_PUBLIC_BASE_URL;
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  return value.replace(/\/+$/, '');
}

/** Validated runtime dependencies from the function's environment, or null if unusable. */
function depsFromEnv(env) {
  const source = env || {};
  const controlKey = parseControlKey(source);
  const ticketKeys = parseTicketKeys(source);
  const chromiumExtensionIds = parseChromiumExtensionIds(source);
  const publicBaseUrl = parsePublicBaseUrl(source);
  if (!controlKey || !ticketKeys || !chromiumExtensionIds || !publicBaseUrl) return null;
  return { controlKey, ticketKeys, chromiumExtensionIds, publicBaseUrl };
}

function sendServiceUnavailable(res) {
  const { status, body } = errorBody('SERVICE_UNAVAILABLE', randomUUID());
  res.status(status);
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/**
 * Cloud Functions HTTP adapter: lazily builds the handler from the environment on the first
 * request and maps the transport-neutral {status, headers, body} result onto the response.
 */
function createBrowserApiRequest({ db, authAdmin, env, presenceCache, now } = {}) {
  let handler = null;
  let configLogged = false;
  return async function browserApiRequest(req, res) {
    if (!handler) {
      const config = depsFromEnv(env);
      if (!config) {
        if (!configLogged) {
          logger.error('mxBrowserApi configuration missing or invalid', { area: 'browserApi' });
          configLogged = true;
        }
        sendServiceUnavailable(res);
        return;
      }
      handler = createBrowserApiHandler({ db, authAdmin, presenceCache, now, ...config });
    }
    const url = new URL(req.originalUrl || req.url || '/', 'https://myexodus.invalid');
    const response = await handler({
      method: req.method,
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      rawBody: Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0),
      sourceIp: req.ip || (req.socket && req.socket.remoteAddress) || 'unknown',
    });
    res.status(response.status);
    for (const key of Object.keys(response.headers || {})) res.set(key, response.headers[key]);
    res.end(response.body);
  };
}

module.exports = {
  depsFromEnv,
  createBrowserApiRequest,
  createBrowserApiHandler,
  runUninstallNotify,
  runUninstallNotifySweep,
  createUninstallNotifyTrigger,
  createUninstallNotifySweep,
  runPermissionNotify,
  runPermissionNotifySweep,
  createPermissionNotifyTrigger,
  createPermissionNotifySweep,
};
