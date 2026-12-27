'use strict';
// Observability directive §3D/§6 (owner directive 2026-12-22): pure validation for the
// remote telemetry event store. The client's DiagnosticsRecorder rows are closed-vocabulary
// tokens (Decision 12 privacy contract) and stay that way here: anything outside the fixed
// area list or the token charset is refused rather than sanitized, so a misbehaving client
// cannot smuggle free text in. Side effects live in telemetry-ingest.js.
//
// Doc ids are deterministic (`<installId>__<eventId>`) so a re-upload after a lost response
// overwrites the same row — idempotent delivery without a dedup table. Retention matches the
// local ledger (30 days) and is enforced by the scheduled cleanup, not by reads.

const { isValidInstallId } = require('./heartbeat-logic');

const MAX_EVENTS_PER_CALL = 100;
const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 10 * 60 * 1000;
// One day of slack past retention: a device clock slightly behind must not have its whole
// ledger refused, while a bogus timestamp still cannot plant a row outside the window.
const MAX_AGE_MS = RETENTION_MS + 24 * 60 * 60 * 1000;

// The DiagnosticArea wire names (app: telemetry/DiagnosticsRecorder.kt). A new area on the
// client is refused until it is added here — the deliberate gate for the privacy contract.
const AREAS = Object.freeze([
  'vpn', 'app_lock', 'backup', 'partner', 'plan', 'recovery', 'update', 'accessibility',
  'permissions', 'database', 'notifications', 'sos', 'blocking', 'domain_usage', 'domain_intel',
  'widget', 'account', 'streaks', 'perf', 'telemetry', 'browser',
]);
const AREA_SET = new Set(AREAS);
const TOKEN_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{6,48}$/;
const VERSION_NAME_RE = /^[A-Za-z0-9_.:+-]{1,32}$/;

function isToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

function validateApp(wire) {
  if (!wire || typeof wire !== 'object') return null;
  const { versionCode, versionName, api, oem } = wire;
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 10_000_000) return null;
  if (typeof versionName !== 'string' || !VERSION_NAME_RE.test(versionName)) return null;
  if (!Number.isSafeInteger(api) || api < 21 || api > 100) return null;
  if (!isToken(oem)) return null;
  return { versionCode, versionName, api, oem };
}

function validateEvent(wire, nowMs) {
  if (!wire || typeof wire !== 'object') return { ok: false, reason: 'INVALID_EVENT' };
  if (typeof wire.id !== 'string' || !EVENT_ID_RE.test(wire.id)) {
    return { ok: false, reason: 'INVALID_EVENT' };
  }
  if (typeof wire.area !== 'string' || !AREA_SET.has(wire.area)) {
    return { ok: false, reason: 'INVALID_EVENT' };
  }
  if (!isToken(wire.code)) return { ok: false, reason: 'INVALID_EVENT' };
  const detail = wire.detail === undefined || wire.detail === null ? null : wire.detail;
  if (detail !== null && !isToken(detail)) return { ok: false, reason: 'INVALID_EVENT' };
  if (!Number.isSafeInteger(wire.atMs)) return { ok: false, reason: 'INVALID_EVENT' };
  if (wire.atMs > nowMs + FUTURE_SKEW_MS || wire.atMs < nowMs - MAX_AGE_MS) {
    return { ok: false, reason: 'INVALID_EVENT' };
  }
  return { ok: true, event: { id: wire.id, area: wire.area, code: wire.code, detail, atMs: wire.atMs } };
}

function validateTelemetryBatch(data, nowMs) {
  if (!data || typeof data !== 'object') return { ok: false, reason: 'INVALID_PAYLOAD' };
  if (!isValidInstallId(data.installId)) return { ok: false, reason: 'INVALID_INSTALLATION' };
  const events = data.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS_PER_CALL) {
    return { ok: false, reason: 'INVALID_BATCH' };
  }
  const app = validateApp(data.app);
  if (!app) return { ok: false, reason: 'INVALID_APP' };
  // Per-event partition: one invalid row (e.g. a clock-skewed timestamp) must not sink up to
  // 100 valid rows from the same device. The client treats an accepted batch as fully
  // acknowledged, so a refused row is dropped remotely; the local ledger keeps it for export.
  const out = [];
  let rejected = 0;
  let firstReason = null;
  for (const wire of events) {
    const validated = validateEvent(wire, nowMs);
    if (!validated.ok) {
      rejected += 1;
      if (firstReason === null) firstReason = validated.reason;
      continue;
    }
    out.push(validated.event);
  }
  if (out.length === 0) return { ok: false, reason: firstReason || 'INVALID_EVENT' };
  return { ok: true, batch: { installId: data.installId, app, events: out, rejected } };
}

function documentFor(batch, event, uid, nowMs) {
  return {
    id: `${batch.installId}__${event.id}`,
    data: {
      uid,
      installId: batch.installId,
      area: event.area,
      code: event.code,
      detail: event.detail,
      atMs: event.atMs,
      receivedAtMs: nowMs,
      expiresAtMs: nowMs + RETENTION_MS,
      appVersionCode: batch.app.versionCode,
      appVersionName: batch.app.versionName,
      api: batch.app.api,
      oem: batch.app.oem,
    },
  };
}

module.exports = {
  MAX_EVENTS_PER_CALL,
  RETENTION_DAYS,
  RETENTION_MS,
  AREAS,
  validateTelemetryBatch,
  documentFor,
};
