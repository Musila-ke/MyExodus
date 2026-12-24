'use strict';
// Domain-intel plan FR-17 / §4.12 / §6.5 / §8.15: `submitProtectionHeartbeat` callable.
// One authenticated, App Check-enforced call that records the consented device's current
// protection state under `protectionStatus/{uid}`. The server stamps its OWN receipt time —
// a client clock never influences the missed-check-in window. The partner-visible status is
// derived on read in getCategoryInbox (category-inbox.js), not stored as a claim.
//
// Consent and relationship are revalidated here on every call: no protectionSharing consent →
// permission-denied; no registered installation under the caller's uid → permission-denied
// (same AD-18a binding submitCategoryEvents uses). Heartbeats contain no category activity.

const { randomUUID } = require('node:crypto');
const { getFirestore } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { logger } = require('firebase-functions');

const {
  validateHeartbeatInput,
  decideHeartbeat,
  decideProtectionNotification,
} = require('./protection-heartbeat-logic');
const { protectionVisibleForPair, expiryFrom } = require('./category-inbox-logic');

const REGION = 'us-central1';
const MAX_PAIRINGS_PER_USER = 50;

async function assertNotDeleting(db, uid) {
  const tombstone = await db.doc(`deletionJobs/${uid}`).get();
  if (tombstone.exists) throw new HttpsError('permission-denied', 'ACCOUNT_DELETING');
}

/** Active pairings for the caller — the server's own relationship truth (§4.12). */
async function activePairsOf(db, uid) {
  const snap = await db.collection('pairings')
    .where('members', 'array-contains', uid)
    .limit(MAX_PAIRINGS_PER_USER)
    .get();
  const pairs = [];
  for (const doc of snap.docs) {
    const members = doc.get('members');
    if (doc.get('status') !== 'active' || !Array.isArray(members) || !members.includes(uid)) {
      continue;
    }
    const partnerUid = members.find((member) => member !== uid);
    if (typeof partnerUid !== 'string' || partnerUid.length === 0) continue;
    pairs.push({ pairId: doc.id, partnerUid });
  }
  // Code-unit order, same as the pre-existing activePairIdsOf (...).sort().
  return pairs.sort((a, b) => (a.pairId < b.pairId ? -1 : a.pairId > b.pairId ? 1 : 0));
}

/** Active pair ids for the caller — the server's own relationship truth (§4.12). */
async function activePairIdsOf(db, uid) {
  return (await activePairsOf(db, uid)).map((pair) => pair.pairId);
}

function createSubmitProtectionHeartbeatHandler({ db, now = () => Date.now() }) {
  return async function submitProtectionHeartbeatHandler(request) {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'anonymous sign-in required');
    const validation = validateHeartbeatInput(request.data);
    if (!validation.ok) {
      logger.warn('submitProtectionHeartbeat rejected', { reason: validation.reason });
      throw new HttpsError('invalid-argument', validation.reason);
    }
    await assertNotDeleting(db, auth.uid);

    const consentSnap = await db.doc(`categorySharingConsent/${auth.uid}`).get();
    if (!consentSnap.exists || consentSnap.get('protectionSharing') !== true) {
      logger.warn('submitProtectionHeartbeat rejected', { reason: 'CONSENT_REQUIRED' });
      throw new HttpsError('permission-denied', 'CONSENT_REQUIRED');
    }
    const consentData = consentSnap.data();
    const heartbeat = validation.heartbeat;
    const installSnap = await db.doc(
      `users/${auth.uid}/push_installations/${heartbeat.installationId}`,
    ).get();
    if (!installSnap.exists) {
      logger.warn('submitProtectionHeartbeat rejected', { reason: 'INSTALL_NOT_REGISTERED' });
      throw new HttpsError('permission-denied', 'INSTALL_NOT_REGISTERED');
    }

    const pairs = await activePairsOf(db, auth.uid);
    const pairIds = pairs.map((pair) => pair.pairId);
    const nowMs = now();
    const statusRef = db.doc(`protectionStatus/${auth.uid}`);

    return db.runTransaction(async (tx) => {
      const snap = await tx.get(statusRef);
      const previous = snap.exists ? snap.data() : null;
      const decision = decideHeartbeat(previous, heartbeat, nowMs);
      if (decision.outcome === 'CHALLENGE_MISMATCH') {
        // details carries the current challenge so the client recovers and retries once.
        throw new HttpsError('failed-precondition', 'CHALLENGE_MISMATCH', {
          challenge: decision.challenge,
        });
      }
      if (decision.outcome === 'ACCEPTED') {
        const notify = decideProtectionNotification(previous, heartbeat, nowMs);
        tx.set(statusRef, {
          uid: auth.uid,
          installationId: heartbeat.installationId,
          state: heartbeat.state,
          cause: heartbeat.cause,
          freshness: heartbeat.freshness,
          datasetSequence: heartbeat.datasetSequence,
          policyGeneration: heartbeat.policyGeneration,
          appVersion: heartbeat.appVersion,
          pairingVersion: heartbeat.pairingVersion,
          pairIds,
          degradedSinceMs: notify.degradedSinceMs,
          degradedNotified: notify.degradedNotified,
          challenge: decision.challenge,
          challengeIssuedAtMs: decision.challengeIssuedAtMs,
          lastReceivedAtMs: nowMs,
          updatedAtMs: nowMs,
        });
        // ADR #350: the partner wake rides the shared outbox pipeline (trigger + sweep),
        // written atomically with the status row so a beat can never be recorded without its
        // announcement. Only pairs protection is visible to; dispatch revalidates again.
        if (notify.notifyState) {
          for (const pair of pairs) {
            if (!protectionVisibleForPair(consentData, pair.pairId)) continue;
            const id = randomUUID();
            tx.set(db.doc(`categoryNotifyOutbox/${id}`), {
              kind: 'protection',
              subjectUid: auth.uid,
              partnerUid: pair.partnerUid,
              pairId: pair.pairId,
              notificationId: id,
              state: notify.notifyState,
              // ADR #355: the notifying beat's cause rides the wake (null unless DEGRADED).
              cause: heartbeat.cause,
              status: 'PENDING',
              attempts: 0,
              createdAtMs: nowMs,
              expireAt: expiryFrom(nowMs),
            });
          }
        }
      }
      return {
        ok: true,
        accepted: decision.outcome === 'ACCEPTED',
        challenge: decision.challenge,
      };
    });
  };
}

function createSubmitProtectionHeartbeat({ db = getFirestore() } = {}) {
  return onCall(
    { region: REGION, memory: '256MiB', timeoutSeconds: 15, minInstances: 0, maxInstances: 20, enforceAppCheck: true },
    createSubmitProtectionHeartbeatHandler({ db }),
  );
}

module.exports = {
  createSubmitProtectionHeartbeat,
  createSubmitProtectionHeartbeatHandler,
  activePairIdsOf,
};
