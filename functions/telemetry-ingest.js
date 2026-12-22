'use strict';
// Observability directive §3D/§6 (owner directive 2026-12-22): `ingestTelemetry` — the remote
// event store behind the diagnostics ledger. Every ledger row a device was allowed to record
// (the Settings opt-out gates the upload worker) arrives here in labeled batches and lands in
// `telemetryEvents` under deterministic doc ids, so the owner can read one installation's
// timeline ("what happened on this device yesterday?") instead of asking the user to share a
// support report. Privacy: closed-vocabulary tokens validated above (telemetry-ingest-logic);
// the collection is server-only (firestore.rules) and retained 30 days
// (cleanupTelemetryEvents in cleanup.js). The caller's auth uid is the only identity written,
// and it is derived from auth — no uid crosses the wire.

const { getFirestore } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { logger } = require('firebase-functions');

const { consumeLimit } = require('./rate-window');
const { validateTelemetryBatch, documentFor } = require('./telemetry-ingest-logic');

const REGION = 'us-central1';
// Same fixed-window shape as submitCategoryEvents: a 500-row ledger drains in 5 calls, so
// 30 calls per 10 minutes leaves room for several devices per account and still bounds abuse.
const UPLOAD_LIMIT_MAX = 30;
const UPLOAD_WINDOW_MS = 10 * 60 * 1000;

async function assertNotDeleting(db, uid) {
  const tombstone = await db.doc(`deletionJobs/${uid}`).get();
  if (tombstone.exists) throw new HttpsError('permission-denied', 'ACCOUNT_DELETING');
}

function createIngestTelemetryHandler({ db, now = () => Date.now() }) {
  return async function ingestTelemetryHandler(request) {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'anonymous sign-in required');
    const at = now();
    const validation = validateTelemetryBatch(request.data, at);
    if (!validation.ok) {
      logger.warn('ingestTelemetry rejected', { reason: validation.reason });
      throw new HttpsError('invalid-argument', validation.reason);
    }
    await assertNotDeleting(db, auth.uid);
    const allowed = await consumeLimit(
      db, `rate-limits/telemetryUpload_${auth.uid}`, UPLOAD_LIMIT_MAX, UPLOAD_WINDOW_MS, at,
    );
    if (!allowed) throw new HttpsError('resource-exhausted', 'RATE_LIMITED');

    const batch = validation.batch;
    const write = db.batch();
    for (const event of batch.events) {
      const doc = documentFor(batch, event, auth.uid, at);
      // Deterministic id + full replace: a re-sent event overwrites the same row with the
      // same content, so retries are idempotent without a dedup table.
      write.set(db.doc(`telemetryEvents/${doc.id}`), doc.data);
    }
    await write.commit();
    if (batch.rejected > 0) {
      logger.warn('ingestTelemetry rejected events', {
        rejected: batch.rejected,
        accepted: batch.events.length,
      });
    }
    return { accepted: batch.events.length, rejected: batch.rejected };
  };
}

function createIngestTelemetry({ db = getFirestore() } = {}) {
  return onCall(
    { region: REGION, memory: '256MiB', timeoutSeconds: 15, minInstances: 0, maxInstances: 5, enforceAppCheck: true },
    createIngestTelemetryHandler({ db }),
  );
}

module.exports = {
  createIngestTelemetry,
  createIngestTelemetryHandler,
};
