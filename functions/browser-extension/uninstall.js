'use strict';
// Uninstall callback (plan §4.14, FR-25): a 192-bit opaque capability (hash stored only,
// 90-day expiry, rotated by sync below 14 days), atomic one-time consumption that records
// the signal before the single notification job exists, and the job's dispatch + sweep.

const { randomUUID } = require('node:crypto');
const { FieldValue } = require('firebase-admin/firestore');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');

const { base64urlEncode, randomBytes, sha256Hex } = require('./crypto');
const { hashForLog, logEvent } = require('./observe');
const { isUninstallCapability } = require('./validators');
const { COL, UNINSTALL_CAPABILITY_LIFETIME_MS } = require('./store');
const { dispatchViaProvider, isTokenInvalid } = require('../dispatch');

const REGION = 'us-central1';
const MAX_INSTALLATIONS = 20;
const MAX_ATTEMPTS = 5;
const SWEEP_BATCH = 20;
const WAKE_TYPE = 'PARTNER_UNINSTALL_SIGNAL';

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

function defaultSend() {
  return (installation, wakeData) => dispatchViaProvider(installation, wakeData);
}

async function activePartnersOf(db, accountUid) {
  const snap = await db.collection('pairings').where('members', 'array-contains', accountUid).get();
  const pairs = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    const members = Array.isArray(data.members) ? data.members : [];
    if (data.status !== 'active' || !members.includes(accountUid)) continue;
    const partnerUid = members.find((member) => member !== accountUid);
    if (typeof partnerUid === 'string') pairs.push({ pairId: doc.id, partnerUid });
  }
  return pairs;
}

async function markInstallationStale(db, partnerUid, installationId) {
  await db.doc(`users/${partnerUid}/push_installations/${installationId}`).set({
    stale: true,
    staleAt: FieldValue.serverTimestamp(),
    token: FieldValue.delete(),
  }, { merge: true });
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
  const pairs = await activePartnersOf(db, job.accountUid);
  if (pairs.length === 0) {
    await jobRef.set({ status: 'CANCELLED', cancelReason: 'RELATION_REVOKED', updatedAtMs: at }, { merge: true });
    logEvent({ log }, 'info', 'uninstall_notify', { device: hashForLog(deviceId), status: 'CANCELLED', sent: 0 });
    return { status: 'CANCELLED' };
  }

  let sent = 0;
  for (const { pairId, partnerUid } of pairs) {
    const wakeData = { v: '1', type: WAKE_TYPE, id: job.notificationId, pairId };
    const installsSnap = await db.collection(`users/${partnerUid}/push_installations`)
      .limit(MAX_INSTALLATIONS)
      .get();
    for (const doc of installsSnap.docs) {
      const installation = { id: doc.id, ...doc.data() };
      if (installation.provider !== 'fcm' || installation.stale === true ||
          installation.pushEligible === false || !installation.token) continue;
      try {
        await send(installation, wakeData);
        sent += 1;
      } catch (e) {
        logEvent({ log }, 'warn', 'uninstall_wake_failed', { reason: e && e.code ? e.code : 'SEND_FAILED' });
        if (isTokenInvalid('fcm', e)) await markInstallationStale(db, partnerUid, installation.id);
      }
    }
  }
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
