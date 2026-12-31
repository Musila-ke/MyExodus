'use strict';
// Persistence model for the browser extension API (plan §4.11, §8.14): collection names,
// 35-day idempotency records, account-timezone day/hour buckets, presence/freshness
// projection and the signed-receipt revocation state shared by Android and device routes.

const { randomUUID } = require('node:crypto');
const { sha256Hex, base64urlEncode, base64urlDecode } = require('./crypto');
const { parseStrictJson, isPlainObject } = require('./json');
const { isUuid, isNonNegativeInt } = require('./validators');
const { buildRevocationReceipt } = require('./protocol');
const { ApiError } = require('./errors');

const COL = Object.freeze({
  accounts: 'browserAccounts',
  pairingSessions: 'browserPairingSessions',
  devices: 'browserDevices',
  devicePolicies: 'browserDevicePolicies',
  idempotency: 'browserIdempotency',
  telemetryBatches: 'browserTelemetryBatches',
  telemetryHourly: 'browserTelemetryHourly',
  telemetryDeviceDaily: 'browserTelemetryDeviceDaily',
  telemetryAccountDaily: 'browserTelemetryAccountDaily',
  // Owner directive 2026-12-31 (Decision 12 amendment): per-account-local-day personal-rule
  // site block counts (host -> {count, lastReceivedAtServerMs}) the partner summary reads.
  blockSites: 'browserBlockSites',
  // Per-account site-block alert cooldown: hosts -> last queued ms (10-minute quiet window).
  blockAlertCooldowns: 'browserBlockAlertCooldowns',
  uninstallCapabilities: 'browserUninstallCapabilities',
  uninstallNotifications: 'browserUninstallNotifications',
  permissionNotifications: 'browserPermissionNotifications',
  datasetCurrent: 'browserDatasetCurrent',
  datasetPacks: 'browserDatasetPacks',
  datasetPackChunks: 'browserDatasetPackChunks',
  rateLimits: 'rate-limits',
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const PAIRING_SESSION_LIFETIME_MS = 5 * 60 * 1000;
const PAIRING_MAX_INVALID_COMPLETIONS = 5;
const PRESENCE_WRITE_COALESCE_MS = HOUR_MS;
const PRESENCE_DISCONNECT_MS = 90 * 60 * 1000;
const POLICY_STALE_MS = 24 * HOUR_MS;
const IDEMPOTENCY_RETENTION_MS = 35 * DAY_MS;
const UNINSTALL_CAPABILITY_LIFETIME_MS = 90 * DAY_MS;
const UNINSTALL_ROTATE_BELOW_MS = 14 * DAY_MS;
const TELEMETRY_BATCH_RETENTION_MS = 35 * DAY_MS;
const TELEMETRY_HOURLY_CAP = 20;
const TELEMETRY_BATCH_CAP = 500;
const TELEMETRY_DAILY_CAP = 2000;
const BLOCK_SITES_MAX_HOSTS_PER_DAY = 50;
const BLOCK_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
const DEVICE_LIST_PAGE_SIZE = 50;
const DEFAULT_TIME_ZONE = 'Africa/Nairobi';

// ---------------------------------------------------------------------------------------
// Idempotency records (§4.11): keyed by (deviceId or accountUid, requestId).

function idempotencyDocId(principal, requestId) {
  return `${sha256Hex(Buffer.from(principal, 'utf8')).slice(0, 24)}__${requestId}`;
}

function idempotencyRef(db, principal, requestId) {
  return db.doc(`${COL.idempotency}/${idempotencyDocId(principal, requestId)}`);
}

function idempotencyRecord({ method, path, bodyDigest, status, body, nowMs }) {
  return {
    method,
    path,
    bodyDigest,
    status,
    body,
    createdAtServerMs: nowMs,
    expiresAtServerMs: nowMs + IDEMPOTENCY_RETENTION_MS,
  };
}

/** Stored replay for the same method/path/body digest; anything else is a conflict. */
function idempotencyReplay(record, { method, path, bodyDigest }) {
  if (record.method !== method || record.path !== path || record.bodyDigest !== bodyDigest) {
    throw new ApiError('IDEMPOTENCY_CONFLICT');
  }
  return { status: record.status, body: record.body };
}

// ---------------------------------------------------------------------------------------
// Account timezone day/hour buckets (plan §4.13: account timezone, default Africa/Nairobi).

const zoneFormatters = new Map();

function zoneFormatter(timeZone) {
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    zoneFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length === 0) return false;
  try {
    zoneFormatter(timeZone);
    return true;
  } catch (e) {
    return false;
  }
}

function accountTimeZone(accountData) {
  const timeZone = accountData && accountData.timeZone;
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
}

function zonedParts(nowMs, timeZone) {
  const parts = {};
  for (const part of zoneFormatter(timeZone).formatToParts(new Date(nowMs))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

function dayKeyAt(nowMs, timeZone) {
  const p = zonedParts(nowMs, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

function hourBucketAt(nowMs, timeZone) {
  const p = zonedParts(nowMs, timeZone);
  return { day: `${p.year}-${p.month}-${p.day}`, hour: p.hour };
}

/** Seconds until the next local hour boundary — 429 Retry-After for the hourly cap. */
function secondsUntilNextHour(nowMs, timeZone) {
  const p = zonedParts(nowMs, timeZone);
  return 3600 - (Number(p.minute) * 60 + Number(p.second));
}

function telemetryBatchDocId(deviceId, batchId) {
  return `${deviceId}__${batchId}`;
}

function telemetryHourDocId(deviceId, day, hour) {
  return `${deviceId}__${day}__${hour}`;
}

function telemetryDeviceDayDocId(deviceId, day) {
  return `${deviceId}__${day}`;
}

function telemetryAccountDayDocId(accountUid, day) {
  return `${accountUid}__${day}`;
}

function blockSitesDocId(accountUid, day) {
  return `${accountUid}__${day}`;
}

// ---------------------------------------------------------------------------------------
// Presence, freshness and the §4.11 device list projection.

function effectiveLastSeenMs(device, presenceCache, deviceId) {
  const durable = typeof device.lastSeenAtServerMs === 'number' ? device.lastSeenAtServerMs : 0;
  const cached = presenceCache && presenceCache.has(deviceId) ? presenceCache.get(deviceId) : 0;
  return Math.max(durable, cached);
}

function presenceOf(lastSeenMs, nowMs) {
  return lastSeenMs > 0 && nowMs - lastSeenMs <= PRESENCE_DISCONNECT_MS
    ? 'active_recently_seen'
    : 'not_recently_connected';
}

function policyFreshnessOf(lastSeenMs, nowMs) {
  return lastSeenMs > 0 && nowMs - lastSeenMs <= POLICY_STALE_MS ? 'current' : 'stale';
}

/** §4.11 list item: closed field set, never keys, capabilities, tickets or plaintext. */
function deviceListItem(device, nowMs, presenceCache) {
  const lastSeenMs = effectiveLastSeenMs(device, presenceCache, device.deviceId);
  return {
    deviceId: device.deviceId,
    browserFamily: device.browserFamily,
    browserLabel: device.browserLabel,
    browserVersion: device.browserVersion ?? null,
    createdAtServerMs: device.createdAtServerMs,
    lastSeenAtServerMs: lastSeenMs > 0 ? lastSeenMs : null,
    presence: presenceOf(lastSeenMs, nowMs),
    policyFreshness: policyFreshnessOf(lastSeenMs, nowMs),
    deviceStatus: device.deviceStatus,
    policyEpoch: device.policyEpoch,
    activePolicyRevision: device.activePolicyRevision ?? null,
    acknowledgedPolicyRevision: device.acknowledgedPolicyRevision ?? null,
    activeDatasetVersion: device.activeDatasetVersion ?? null,
    acknowledgedDatasetVersion: device.acknowledgedDatasetVersion ?? null,
    hostAccess: device.hostAccess ?? 'unknown',
    enforcement: device.enforcement ?? 'unknown',
    pendingUnpairRequestId: device.pendingUnpairRequest
      ? device.pendingUnpairRequest.unpairRequestId
      : null,
    uninstallSignalReceivedAtServerMs: device.uninstallSignalReceivedAtServerMs ?? null,
  };
}

function encodeDeviceCursor(device) {
  return base64urlEncode(Buffer.from(JSON.stringify({
    c: device.createdAtServerMs,
    d: device.deviceId,
  }), 'utf8'));
}

/** Opaque cursor; anything that does not decode to {c, d} is rejected by the caller. */
function decodeDeviceCursor(text) {
  const buffer = base64urlDecode(text);
  if (!buffer) return null;
  try {
    const parsed = parseStrictJson(buffer.toString('utf8'));
    if (!isPlainObject(parsed) || !isNonNegativeInt(parsed.c) || !isUuid(parsed.d)) return null;
    return { createdAtServerMs: parsed.c, deviceId: parsed.d };
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------------------
// Revocation state (plan §4.14): one signed control receipt per device.

/**
 * `account_recovery` is an Android request reason only; the receipt's closed reasonCode
 * set has no such value, so the receipt records `android_key_epoch_rotated` (recorded
 * decision, owner-plan gap).
 */
function revocationOf({ controlKey, device, reasonCode, receiptId, revokedAtServerMs }) {
  const receiptReason = reasonCode === 'account_recovery' ? 'android_key_epoch_rotated' : reasonCode;
  const id = receiptId || randomUUID();
  const receipt = buildRevocationReceipt({
    controlKey,
    receiptId: id,
    deviceId: device.deviceId,
    accountUid: device.accountUid,
    policyEpoch: device.policyEpoch,
    revokedAtServerMs,
    reasonCode: receiptReason,
  });
  return { receiptId: id, revokedAtServerMs, reasonCode: receiptReason, receipt, ack: null };
}

function compareUint64(a, b) {
  const left = BigInt(a);
  const right = BigInt(b);
  return left === right ? 0 : (left < right ? -1 : 1);
}

module.exports = {
  COL,
  HOUR_MS,
  DAY_MS,
  PAIRING_SESSION_LIFETIME_MS,
  PAIRING_MAX_INVALID_COMPLETIONS,
  PRESENCE_WRITE_COALESCE_MS,
  PRESENCE_DISCONNECT_MS,
  POLICY_STALE_MS,
  IDEMPOTENCY_RETENTION_MS,
  UNINSTALL_CAPABILITY_LIFETIME_MS,
  UNINSTALL_ROTATE_BELOW_MS,
  TELEMETRY_BATCH_RETENTION_MS,
  TELEMETRY_HOURLY_CAP,
  TELEMETRY_BATCH_CAP,
  TELEMETRY_DAILY_CAP,
  BLOCK_SITES_MAX_HOSTS_PER_DAY,
  BLOCK_ALERT_COOLDOWN_MS,
  DEVICE_LIST_PAGE_SIZE,
  DEFAULT_TIME_ZONE,
  idempotencyDocId,
  idempotencyRef,
  idempotencyRecord,
  idempotencyReplay,
  isValidTimeZone,
  accountTimeZone,
  dayKeyAt,
  hourBucketAt,
  secondsUntilNextHour,
  telemetryBatchDocId,
  telemetryHourDocId,
  telemetryDeviceDayDocId,
  telemetryAccountDayDocId,
  blockSitesDocId,
  effectiveLastSeenMs,
  presenceOf,
  policyFreshnessOf,
  deviceListItem,
  encodeDeviceCursor,
  decodeDeviceCursor,
  revocationOf,
  compareUint64,
};
