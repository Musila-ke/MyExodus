'use strict';
// Approximate category telemetry ingestion (plan §4.13, §8.7, §8.12): one revision per
// batch, batch-ID dedupe for 35 days, server-side hourly (20) and daily (2,000) caps per
// device/category, account-timezone received-day bucket and the per-account daily aggregate
// the partner summary reads. Filtering never depends on this route.

const { sha256Hex } = require('./crypto');
const {
  TELEMETRY_CATEGORIES,
  isUuid,
  isUint64Decimal,
  isNonNegativeInt,
  hasExactKeys,
} = require('./validators');
const { ApiError } = require('./errors');
const { hashForLog, logEvent } = require('./observe');
const {
  COL,
  TELEMETRY_BATCH_RETENTION_MS,
  TELEMETRY_HOURLY_CAP,
  TELEMETRY_BATCH_CAP,
  TELEMETRY_DAILY_CAP,
  idempotencyRef,
  idempotencyRecord,
  idempotencyReplay,
  accountTimeZone,
  hourBucketAt,
  secondsUntilNextHour,
  telemetryBatchDocId,
  telemetryHourDocId,
  telemetryDeviceDayDocId,
  telemetryAccountDayDocId,
} = require('./store');
const { verifyDeviceRequest } = require('./auth');

const EVENTS_KEYS = ['batchId', 'policyRevision', 'counts'];
const COUNT_KEYS = ['categoryId', 'countDelta'];

function validateEventsBody(body) {
  if (!hasExactKeys(body, EVENTS_KEYS) || !isUuid(body.batchId) ||
      !isUint64Decimal(body.policyRevision) || !Array.isArray(body.counts)) {
    throw new ApiError('VALIDATION_FAILED');
  }
  if (body.counts.length < 1 || body.counts.length > TELEMETRY_CATEGORIES.size) {
    throw new ApiError('VALIDATION_FAILED');
  }
  const seen = new Set();
  for (const row of body.counts) {
    if (!hasExactKeys(row, COUNT_KEYS) || !TELEMETRY_CATEGORIES.has(row.categoryId) ||
        seen.has(row.categoryId)) {
      throw new ApiError('VALIDATION_FAILED');
    }
    if (!isNonNegativeInt(row.countDelta) || row.countDelta < 1) {
      throw new ApiError('VALIDATION_FAILED');
    }
    seen.add(row.categoryId);
  }
  if (body.counts.some((row) => row.countDelta > TELEMETRY_BATCH_CAP)) {
    throw new ApiError('TELEMETRY_BATCH_TOO_LARGE');
  }
}

function countsOf(snap) {
  const counts = snap.exists ? snap.get('counts') : null;
  return counts && typeof counts === 'object' ? counts : {};
}

async function ingestEvents(ctx) {
  await verifyDeviceRequest({
    db: ctx.db,
    deps: ctx.deps,
    headers: ctx.headers,
    method: ctx.method,
    path: ctx.path,
    query: ctx.query,
    rawBody: ctx.rawBody,
    requestId: ctx.requestId,
    deviceId: ctx.params.deviceId,
    scope: 'normal',
    nowMs: ctx.nowMs,
  });
  const body = ctx.body;
  validateEventsBody(body);
  const { deviceId } = ctx.params;
  const method = ctx.method;
  const path = ctx.path;
  const bodyDigest = sha256Hex(ctx.rawBody);
  const idemRef = idempotencyRef(ctx.db, deviceId, ctx.requestId);
  const batchRef = ctx.db.doc(`${COL.telemetryBatches}/${telemetryBatchDocId(deviceId, body.batchId)}`);
  const deviceRef = ctx.db.doc(`${COL.devices}/${deviceId}`);
  const nowMs = ctx.nowMs;

  const outcome = await ctx.db.runTransaction(async (tx) => {
    const [idemSnap, batchSnap, deviceSnap] = await Promise.all([
      tx.get(idemRef), tx.get(batchRef), tx.get(deviceRef),
    ]);
    if (idemSnap.exists) {
      return { replay: idempotencyReplay(idemSnap.data(), { method, path, bodyDigest }) };
    }
    if (!deviceSnap.exists) throw new ApiError('TICKET_INVALID');
    const device = deviceSnap.data();
    if (device.deviceStatus === 'revoked') throw new ApiError('DEVICE_REVOKED');
    if (device.deviceStatus !== 'paired') throw new ApiError('DEVICE_STATE_CONFLICT');
    if (batchSnap.exists) {
      const batch = batchSnap.data();
      if (batch.bodyDigest !== bodyDigest) throw new ApiError('IDEMPOTENCY_CONFLICT');
      const responseBody = { ...batch.response, duplicate: true };
      tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
      return { status: 200, body: responseBody };
    }

    // All reads complete before any write (Firestore transaction rule).
    const accountSnap = await tx.get(ctx.db.doc(`${COL.accounts}/${device.accountUid}`));
    const timeZone = accountTimeZone(accountSnap.exists ? accountSnap.data() : null);
    const bucket = hourBucketAt(nowMs, timeZone);
    const day = bucket.day;
    const hourRef = ctx.db.doc(`${COL.telemetryHourly}/${telemetryHourDocId(deviceId, day, bucket.hour)}`);
    const deviceDayRef = ctx.db.doc(`${COL.telemetryDeviceDaily}/${telemetryDeviceDayDocId(deviceId, day)}`);
    const accountDayRef = ctx.db.doc(`${COL.telemetryAccountDaily}/${telemetryAccountDayDocId(device.accountUid, day)}`);
    const [hourSnap, deviceDaySnap, accountDaySnap] = await Promise.all([
      tx.get(hourRef), tx.get(deviceDayRef), tx.get(accountDayRef),
    ]);
    const hourCounts = countsOf(hourSnap);
    const deviceDayCounts = countsOf(deviceDaySnap);
    const accountDayCounts = countsOf(accountDaySnap);

    const hourlyExceeded = body.counts.some((row) =>
      (Number(hourCounts[row.categoryId]) || 0) + row.countDelta > TELEMETRY_HOURLY_CAP);
    if (hourlyExceeded) {
      return { rateLimited: true, retryAfterSeconds: secondsUntilNextHour(nowMs, timeZone) };
    }
    const dailyExceeded = body.counts.some((row) =>
      (Number(deviceDayCounts[row.categoryId]) || 0) + row.countDelta > TELEMETRY_DAILY_CAP);
    if (dailyExceeded) {
      return { dailyCap: true, accountUid: device.accountUid, day };
    }

    const hourNext = { ...hourCounts };
    const deviceDayNext = { ...deviceDayCounts };
    const accountDayNext = { ...accountDayCounts };
    for (const row of body.counts) {
      hourNext[row.categoryId] = (Number(hourCounts[row.categoryId]) || 0) + row.countDelta;
      deviceDayNext[row.categoryId] = (Number(deviceDayCounts[row.categoryId]) || 0) + row.countDelta;
      accountDayNext[row.categoryId] = (Number(accountDayCounts[row.categoryId]) || 0) + row.countDelta;
    }
    const acceptedCounts = body.counts.map((row) => ({
      categoryId: row.categoryId,
      countDelta: row.countDelta,
    }));
    const responseBody = {
      batchId: body.batchId,
      accepted: true,
      duplicate: false,
      receivedDay: day,
      acceptedCounts,
    };

    tx.set(hourRef, { deviceId, day, hour: bucket.hour, counts: hourNext, updatedAtServerMs: nowMs }, { merge: true });
    tx.set(deviceDayRef, {
      deviceId, accountUid: device.accountUid, day, counts: deviceDayNext, updatedAtServerMs: nowMs,
    }, { merge: true });
    tx.set(accountDayRef, {
      accountUid: device.accountUid, day, counts: accountDayNext, updatedAtServerMs: nowMs,
    }, { merge: true });
    tx.set(batchRef, {
      batchId: body.batchId,
      deviceId,
      accountUid: device.accountUid,
      policyRevision: body.policyRevision,
      bodyDigest,
      counts: acceptedCounts,
      response: responseBody,
      receivedDay: day,
      createdAtServerMs: nowMs,
      expiresAtServerMs: nowMs + TELEMETRY_BATCH_RETENTION_MS,
    });
    tx.set(idemRef, idempotencyRecord({ method, path, bodyDigest, status: 200, body: responseBody, nowMs }));
    return { status: 200, body: responseBody };
  });

  if (outcome.replay) {
    logEvent(ctx.deps, 'info', 'telemetry_replayed', { device: hashForLog(deviceId) });
    return { status: outcome.replay.status, json: outcome.replay.body };
  }
  if (outcome.rateLimited) {
    throw new ApiError('RATE_LIMITED', { retryAfterSeconds: outcome.retryAfterSeconds });
  }
  if (outcome.dailyCap) {
    // §4.13: the account-day aggregate carries the incomplete flag the partner summary reads.
    await ctx.db.doc(`${COL.telemetryAccountDaily}/${telemetryAccountDayDocId(outcome.accountUid, outcome.day)}`)
      .set({ telemetryIncomplete: true }, { merge: true });
    throw new ApiError('TELEMETRY_DAILY_CAP');
  }
  logEvent(ctx.deps, 'info', 'telemetry_ingested', {
    device: hashForLog(deviceId),
    duplicate: outcome.body.duplicate,
  });
  return { status: outcome.status, json: outcome.body };
}

module.exports = { ingestEvents };
