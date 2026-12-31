'use strict';
// Browser partner alerts (#187, ADR #378; plan §14.3, FR-25): uninstall removal signals and
// permission-loss reports route ONLY to the active pairs the phone's protection selection is
// visible to (`categorySharingConsent` protectionPairIds — the same selection Android
// publishes for the protection status, owner directive 2026-12-15). Shared recipient
// selection and wake dispatch for the uninstall job (uninstall.js) and the permission-loss
// jobs created by /sync.

const { FieldValue } = require('firebase-admin/firestore');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');

const { hashForLog, logEvent } = require('./observe');
const { COL } = require('./store');
const { dispatchViaProvider, isTokenInvalid } = require('../dispatch');
const { protectionVisibleForPair } = require('../category-inbox-logic');

const REGION = 'us-central1';
const MAX_INSTALLATIONS = 20;
const MAX_ATTEMPTS = 5;
const SWEEP_BATCH = 20;

const WAKE_TYPE_UNINSTALL = 'PARTNER_UNINSTALL_SIGNAL';
const WAKE_TYPE_BROWSER_ALERT = 'PARTNER_BROWSER_ALERT';
const KIND_HOST_ACCESS_LOST = 'HOST_ACCESS_LOST';
const KIND_PRIVATE_WINDOW_LOST = 'PRIVATE_WINDOW_LOST';
const KIND_SITE_BLOCKED = 'SITE_BLOCKED';

const CANCEL_RELATION_REVOKED = 'RELATION_REVOKED';
const CANCEL_NO_BROWSER_PARTNER = 'NO_BROWSER_PARTNER';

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

/**
 * #187: the browser-rule partner selection. `protectionPairIds` on the subject's consent doc
 * is the phone-published list of live pairs assigned at least one enabled website rule
 * (CategoryRecipients); protectionVisibleForPair mirrors the phone's own protection-status
 * visibility, including the legacy all-active-partners behavior for old consent docs.
 * Without protection sharing no partner is eligible.
 */
async function eligiblePartnersOf(db, accountUid) {
  const active = await activePartnersOf(db, accountUid);
  if (active.length === 0) return { pairs: [], activeCount: 0 };
  const consentSnap = await db.doc(`categorySharingConsent/${accountUid}`).get();
  const consentData = consentSnap.exists ? consentSnap.data() : null;
  return {
    pairs: active.filter((pair) => protectionVisibleForPair(consentData, pair.pairId)),
    activeCount: active.length,
  };
}

/**
 * #187: permission-loss transitions from the stored device values to the newly reported
 * /sync values. Closed kinds; an unknown side never fires, and enforcement changes never
 * alert (plan §14.3: never infer disablement from anything else).
 */
function permissionLossKinds(previous, next) {
  const kinds = [];
  if (previous.hostAccess === 'all_sites' &&
      (next.hostAccess === 'restricted' || next.hostAccess === 'missing')) {
    kinds.push(KIND_HOST_ACCESS_LOST);
  }
  if (previous.privateWindowCoverage === 'covered' && next.privateWindowCoverage === 'not_covered') {
    kinds.push(KIND_PRIVATE_WINDOW_LOST);
  }
  return kinds;
}

async function markInstallationStale(db, partnerUid, installationId) {
  await db.doc(`users/${partnerUid}/push_installations/${installationId}`).set({
    stale: true,
    staleAt: FieldValue.serverTimestamp(),
    token: FieldValue.delete(),
  }, { merge: true });
}

/** Sends one closed wake to every eligible installation of every recipient pair. */
async function dispatchToPartners({ db, pairs, wakeBase, send, log, warnEvent }) {
  let sent = 0;
  for (const { pairId, partnerUid } of pairs) {
    const wakeData = { ...wakeBase, pairId };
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
        logEvent({ log }, 'warn', warnEvent, { reason: e && e.code ? e.code : 'SEND_FAILED' });
        if (isTokenInvalid('fcm', e)) await markInstallationStale(db, partnerUid, installation.id);
      }
    }
  }
  return sent;
}

function cancelReasonFor(activeCount) {
  return activeCount === 0 ? CANCEL_RELATION_REVOKED : CANCEL_NO_BROWSER_PARTNER;
}

/**
 * Dispatches one permission-loss alert job (doc id = the opaque notification id). The wake
 * carries only closed tokens and ids — never any device or account detail.
 */
async function runPermissionNotify({ db, notificationId, send = defaultSend(), now = () => Date.now(), log = null }) {
  const jobRef = db.doc(`${COL.permissionNotifications}/${notificationId}`);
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
    logEvent({ log }, 'info', 'permission_alert_notify', {
      device: hashForLog(job.deviceId), kind: job.kind, status: 'CANCELLED', sent: 0,
    });
    return { status: 'CANCELLED' };
  }

  // Only site-blocked alerts name the personal-rule host (owner directive 2026-12-31);
  // permission-loss kinds never carry one.
  const wakeBase = { v: '1', type: WAKE_TYPE_BROWSER_ALERT, id: notificationId, kind: job.kind };
  if (job.kind === KIND_SITE_BLOCKED) wakeBase.host = job.host;
  const sent = await dispatchToPartners({
    db,
    pairs,
    wakeBase,
    send,
    log,
    warnEvent: 'permission_alert_wake_failed',
  });
  const attempts = (Number(job.attempts) || 0) + 1;
  const status = sent > 0 ? 'SENT' : (attempts >= MAX_ATTEMPTS ? 'FAILED' : 'PENDING');
  const update = { status, attempts, updatedAtMs: at };
  if (sent > 0) update.lastSentAtMs = at;
  await jobRef.set(update, { merge: true });
  logEvent({ log }, 'info', 'permission_alert_notify', {
    device: hashForLog(job.deviceId), kind: job.kind, status, sent,
  });
  return { status, sent };
}

async function runPermissionNotifySweep({ db, send = defaultSend(), now = () => Date.now(), log = null }) {
  const snap = await db.collection(COL.permissionNotifications)
    .where('status', '==', 'PENDING')
    .where('attempts', '<', MAX_ATTEMPTS)
    .orderBy('attempts')
    .limit(SWEEP_BATCH)
    .get();
  let sent = 0;
  for (const doc of snap.docs) {
    try {
      const outcome = await runPermissionNotify({ db, notificationId: doc.id, send, now, log });
      if (outcome.status === 'SENT') sent += 1;
    } catch (e) {
      logEvent({ log }, 'warn', 'permission_alert_sweep_entry_failed', {
        reason: e && e.name ? e.name : 'UNKNOWN',
      });
    }
  }
  logEvent({ log }, 'info', 'permission_alert_sweep', { examined: snap.size, sent });
  return { examined: snap.size, sent };
}

function createPermissionNotifyTrigger({ db }) {
  return onDocumentCreated(
    { region: REGION, document: `${COL.permissionNotifications}/{notificationId}`, retry: false, maxInstances: 10 },
    async (event) => {
      await runPermissionNotify({ db, notificationId: event.params.notificationId });
    },
  );
}

function createPermissionNotifySweep({ db }) {
  return onSchedule(
    { schedule: 'every 5 minutes', region: REGION, maxInstances: 1, timeoutSeconds: 120 },
    () => runPermissionNotifySweep({ db }),
  );
}

module.exports = {
  MAX_INSTALLATIONS,
  MAX_ATTEMPTS,
  SWEEP_BATCH,
  WAKE_TYPE_UNINSTALL,
  WAKE_TYPE_BROWSER_ALERT,
  KIND_HOST_ACCESS_LOST,
  KIND_PRIVATE_WINDOW_LOST,
  KIND_SITE_BLOCKED,
  CANCEL_RELATION_REVOKED,
  CANCEL_NO_BROWSER_PARTNER,
  defaultSend,
  activePartnersOf,
  eligiblePartnersOf,
  permissionLossKinds,
  dispatchToPartners,
  cancelReasonFor,
  runPermissionNotify,
  runPermissionNotifySweep,
  createPermissionNotifyTrigger,
  createPermissionNotifySweep,
};
