'use strict';
// Uninstall callback (plan §4.14, FR-25): a 192-bit opaque capability (hash stored only,
// 90-day expiry, rotated by sync below 14 days), atomic one-time consumption that records
// the signal before the single notification job exists, and the job's dispatch + sweep.
// #187 (ADR #378): the wake goes only to browser-rule partners (browser-alerts.js
// eligiblePartnersOf), never to every active pair.

const { randomUUID } = require('node:crypto');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');

const { base64urlEncode, randomBytes, sha256Hex } = require('./crypto');
const { hashForLog, logEvent } = require('./observe');
const { isUninstallCapability } = require('./validators');
const { COL, UNINSTALL_CAPABILITY_LIFETIME_MS } = require('./store');
const {
  MAX_ATTEMPTS,
  SWEEP_BATCH,
  WAKE_TYPE_UNINSTALL,
  cancelReasonFor,
  defaultSend,
  dispatchToPartners,
  eligiblePartnersOf,
} = require('./browser-alerts');

const REGION = 'us-central1';

// Minimal static landing page: no scripts, redirects, images or third-party resources.
const UNINSTALL_LANDING_HTML = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>MyExodus</title>' +
  '</head><body><main><p>MyExodus browser protection is no longer active in this browser.</p>' +
  '</main></body></html>\n';

/** New capability value plus its stored hash and expiry (value never persisted). */
function issueUninstallCapability(nowMs) {
  const capability = base64urlEncode(randomBytes(24));
  return {
    capability,
    hash: sha256Hex(Buffer.from(capability, 'utf8')),
    expiresAtServerMs: nowMs + UNINSTALL_CAPABILITY_LIFETIME_MS,
  };
}

/**
 * One-time consume. Returns the outcome kind; only `consumed` writes: consumed mark, the
 * device's uninstallSignalReceivedAtServerMs (first time) and the single notification job.
 */
async function consumeUninstallSignal({ db, capability, nowMs }) {
  if (!isUninstallCapability(capability)) return { outcome: 'invalid' };
  const hash = sha256Hex(Buffer.from(capability, 'utf8'));
  const capRef = db.doc(`${COL.uninstallCapabilities}/${hash}`);
  const notificationId = randomUUID();
  return db.runTransaction(async (tx) => {
    const capSnap = await tx.get(capRef);
    if (!capSnap.exists) return { outcome: 'invalid' };
    const cap = capSnap.data();
    if (cap.consumedAtServerMs) return { outcome: 'already_consumed' };
    if (nowMs >= cap.expiresAtServerMs) return { outcome: 'expired' };

    const deviceRef = db.doc(`${COL.devices}/${cap.deviceId}`);
    const jobRef = db.doc(`${COL.uninstallNotifications}/${cap.deviceId}`);
    const [deviceSnap, jobSnap] = await Promise.all([tx.get(deviceRef), tx.get(jobRef)]);

    tx.set(capRef, { consumedAtServerMs: nowMs }, { merge: true });
    if (deviceSnap.exists && deviceSnap.get('uninstallSignalReceivedAtServerMs') == null) {
      tx.set(deviceRef, { uninstallSignalReceivedAtServerMs: nowMs }, { merge: true });
    }
    if (!jobSnap.exists) {
      tx.set(jobRef, {
        deviceId: cap.deviceId,
        accountUid: cap.accountUid,
        notificationId,
        status: 'PENDING',
        attempts: 0,
        createdAtServerMs: nowMs,
        updatedAtMs: nowMs,
      });
    }
    return { outcome: 'consumed' };
  });
}

/**
 * Dispatches one uninstall notification job. The wake carries only the closed type token and
 * ids — never any device or account detail.
 */
async function runUninstallNotify({ db, deviceId, send = defaultSend(), now = () => Date.now(), log = null }) {
  const jobRef = db.doc(`${COL.uninstallNotifications}/${deviceId}`);
  const jobSnap = await jobRef.get();
  if (!jobSnap.exists) return { status: 'MISSING' };
  const job = jobSnap.data();
  if (job.status !== 'PENDING') return { status: job.status };

  const at = now();
  const { pairs, activeCount } = await eligiblePartnersOf(db, job.accountUid);
  if (pairs.length === 0) {
    await jobRef.set({
      status: 'CANCELLED', cancelReason: cancelReasonFor(activeCount), updatedAtMs: at,
    }, { merge: true });
    logEvent({ log }, 'info', 'uninstall_notify', { device: hashForLog(deviceId), status: 'CANCELLED', sent: 0 });
    return { status: 'CANCELLED' };
  }

  const sent = await dispatchToPartners({
    db,
    pairs,
    wakeBase: { v: '1', type: WAKE_TYPE_UNINSTALL, id: job.notificationId },
    send,
    log,
    warnEvent: 'uninstall_wake_failed',
  });
  const attempts = (Number(job.attempts) || 0) + 1;
  const status = sent > 0 ? 'SENT' : (attempts >= MAX_ATTEMPTS ? 'FAILED' : 'PENDING');
  const update = { status, attempts, updatedAtMs: at };
  if (sent > 0) update.lastSentAtMs = at;
  await jobRef.set(update, { merge: true });
  logEvent({ log }, 'info', 'uninstall_notify', { device: hashForLog(deviceId), status, sent });
  return { status, sent };
}

async function runUninstallNotifySweep({ db, send = defaultSend(), now = () => Date.now(), log = null }) {
  const snap = await db.collection(COL.uninstallNotifications)
    .where('status', '==', 'PENDING')
    .where('attempts', '<', MAX_ATTEMPTS)
    .orderBy('attempts')
    .limit(SWEEP_BATCH)
    .get();
  let sent = 0;
  for (const doc of snap.docs) {
    try {
      const outcome = await runUninstallNotify({ db, deviceId: doc.id, send, now, log });
      if (outcome.status === 'SENT') sent += 1;
    } catch (e) {
      logEvent({ log }, 'warn', 'uninstall_sweep_entry_failed', { reason: e && e.name ? e.name : 'UNKNOWN' });
    }
  }
  logEvent({ log }, 'info', 'uninstall_sweep', { examined: snap.size, sent });
  return { examined: snap.size, sent };
}

function createUninstallNotifyTrigger({ db }) {
  return onDocumentCreated(
    { region: REGION, document: `${COL.uninstallNotifications}/{deviceId}`, retry: false, maxInstances: 10 },
    async (event) => {
      await runUninstallNotify({ db, deviceId: event.params.deviceId });
    },
  );
}

function createUninstallNotifySweep({ db }) {
  return onSchedule(
    { schedule: 'every 5 minutes', region: REGION, maxInstances: 1, timeoutSeconds: 120 },
    () => runUninstallNotifySweep({ db }),
  );
}

module.exports = {
  UNINSTALL_LANDING_HTML,
  issueUninstallCapability,
  consumeUninstallSignal,
  runUninstallNotify,
  runUninstallNotifySweep,
  createUninstallNotifyTrigger,
  createUninstallNotifySweep,
};
