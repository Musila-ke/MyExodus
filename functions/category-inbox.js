'use strict';
// Domain-intel plan §4.10-§4.12 / §6.4 / §8.13-§8.14 (owner override 2026-12-10: the
// authoritative store is Firestore us-central1, not the planned Nairobi backend): the
// category accountability inbox.
//
// Callables (all auth + App Check, server-resolved consent and recipients):
//   setCategoryConsent      — mirrors the per-category share consent; writes an audit row,
//                             scrubs revoked categories out of existing partner digests and
//                             emits a consent-change event + wake to every active partner.
//   submitCategoryEvents    — idempotent closed-day device events; aggregates per
//                             uid+category+UTC date; creates the pair digest and outbox row.
//   getCategoryInbox        — partner-side read; revalidates the pairing and live consent on
//                             every fetch and filters categories again.
//   deleteMyCategoryData    — FR-18 safe exit: deletes the caller's events, aggregates,
//                             consent, audit, digests, sharing events and pending wakes.
// Triggers/sweeps: generic-wake dispatch (outbox onDocumentCreated + 5-minute retry sweep)
// and the daily 30-day retention sweep (AR-09).
//
// Nothing here ever stores or returns a hostname, URL, IP or domain-derived HMAC (AR-07).

const { randomUUID } = require('node:crypto');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { logger } = require('firebase-functions');

const { consumeLimit } = require('./rate-window');
const { isValidInstallId } = require('./heartbeat-logic');
const {
  THRESHOLD,
  RETENTION_DAYS,
  AUDIT_RETENTION_DAYS,
  MAX_EVENTS_PER_CALL,
  UPLOAD_LIMIT_MAX,
  UPLOAD_WINDOW_MS,
  MAX_INSTALLATIONS,
  MAX_ATTEMPTS,
  SWEEP_BATCH,
  INBOX_MAX_DIGESTS,
  INBOX_MAX_SHARING_EVENTS,
  RESULT,
  eventDocId,
  aggregateDocId,
  digestDocId,
  expiryFrom,
  retentionCutoffUtcDate,
  validateEvent,
  sharedCategoriesOf,
  validateConsentInput,
  visibleCategoriesForPair,
  protectionVisibleForPair,
  visibleDigestCategories,
  buildCategoryWakeData,
  buildSharingWakeData,
  buildProtectionWakeData,
} = require('./category-inbox-logic');
const { visibleProtectionStatus } = require('./protection-heartbeat-logic');
const { LIVENESS_COLLECTION } = require('./device-liveness-logic');

require('./fcm-transport'); // registers the 'fcm' transport (AD-04)

const REGION = 'us-central1';
const MAX_PAIRINGS_PER_USER = 50;
const MAX_INSTALLS_PER_SUBJECT = 20;
const MAX_SUBJECT_DIGESTS_PER_SCRUB = 90;
const MAX_SHARING_EVENTS_PER_SCRUB = 500;
const CLEANUP_BATCH = 200;
const RETENTION_COLLECTIONS = [
  'categoryDeviceEvents',
  'categoryDailyAggregates',
  'partnerCategoryDigests',
  'categoryNotifyOutbox',
  'categoryConsentAudit',
  'partnerSharingEvents',
];

async function assertNotDeleting(db, uid) {
  const tombstone = await db.doc(`deletionJobs/${uid}`).get();
  if (tombstone.exists) throw new HttpsError('permission-denied', 'ACCOUNT_DELETING');
}

// ---------------------------------------------------------------------------------------
// setCategoryConsent

/**
 * Removes every category a partner pairing may no longer see from its digests of the past
 * retention window and cancels the pending wake when nothing visible remains. Owner directive
 * 2026-12-15: visibility is per pairing (consent AND recipient assignment), so a rule
 * reassignment scrubs the losing partner's digest silently, exactly like a revocation, and a
 * later re-grant cannot resurrect scrubbed data.
 */
async function scrubInvisibleDigestCategories({ db, uid, consentData, nowMs }) {
  const cutoff = retentionCutoffUtcDate(nowMs, RETENTION_DAYS);
  const snap = await db.collection('partnerCategoryDigests')
    .where('subjectUid', '==', uid)
    .where('utcDate', '>=', cutoff)
    .limit(MAX_SUBJECT_DIGESTS_PER_SCRUB)
    .get();
  for (const doc of snap.docs) {
    const categories = { ...(doc.get('categories') || {}) };
    const categoryBasis = { ...(doc.get('categoryBasis') || {}) };
    const visible = visibleCategoriesForPair(consentData, doc.get('pairId'));
    let changed = false;
    for (const key of Object.keys(categories)) {
      if (!visible.has(Number(key))) {
        delete categories[key];
        delete categoryBasis[key];
        changed = true;
      }
    }
    if (!changed) continue;
    const outboxRef = db.doc(`categoryNotifyOutbox/${doc.id}`);
    if (Object.keys(categories).length === 0) {
      const batch = db.batch();
      batch.delete(doc.ref);
      batch.delete(outboxRef);
      await batch.commit();
      continue;
    }
    await doc.ref.update({ categories, categoryBasis, updatedAtMs: nowMs });
    const outboxSnap = await outboxRef.get();
    if (outboxSnap.exists && outboxSnap.get('status') === 'PENDING') {
      await outboxRef.set({ status: 'CANCELLED', cancelReason: 'CONSENT_REVOKED', updatedAtMs: nowMs }, { merge: true });
    }
  }
}

/**
 * Owner directive 2026-12-15: a partner who loses a category (or protection visibility)
 * through a rule reassignment must not keep seeing it in the recent-changes history either —
 * the same silent scrub as the digest. Genuinely revoked categories stay: their CATEGORY_OFF
 * event is the revocation feedback the partner is owed (2026-12-11). The PROTECTION event is
 * dropped only while the sharing flag stays on and the recipient map removed the pairing.
 */
async function scrubInvisibleSharingEvents({ db, uid, consentData }) {
  const shared = sharedCategoriesOf(consentData);
  const protectionShared = !!(consentData && consentData.protectionSharing === true);
  const snap = await db.collection('partnerSharingEvents')
    .where('subjectUid', '==', uid)
    .limit(MAX_SHARING_EVENTS_PER_SCRUB)
    .get();
  for (const doc of snap.docs) {
    const event = doc.data();
    const isProtection = event.kind === 'PROTECTION_ON' || event.kind === 'PROTECTION_OFF';
    const hadIds = Array.isArray(event.categoryIds) ? event.categoryIds : [];
    let keepIds = hadIds;
    let remove = false;
    if (isProtection) {
      remove = protectionShared && !protectionVisibleForPair(consentData, event.pairId);
    } else {
      const visible = visibleCategoriesForPair(consentData, event.pairId);
      keepIds = hadIds.filter((id) => visible.has(id) || !shared.has(id));
      remove = keepIds.length === 0;
    }
    if (!remove && keepIds.length === hadIds.length) continue;
    const batch = db.batch();
    if (remove) {
      batch.delete(doc.ref);
      batch.delete(db.doc(`categoryNotifyOutbox/${doc.id}`));
    } else {
      batch.update(doc.ref, { categoryIds: keepIds });
    }
    await batch.commit();
  }
}

/** Every active pairing the subject belongs to; the other member is the partner. */
async function activePartnersOf(db, uid) {
  const pairsSnap = await db.collection('pairings')
    .where('members', 'array-contains', uid)
    .limit(MAX_PAIRINGS_PER_USER)
    .get();
  const partners = [];
  for (const pairDoc of pairsSnap.docs) {
    const data = pairDoc.data();
    if (data.status !== 'active') continue;
    const members = Array.isArray(data.members) ? data.members : [];
    const partnerUid = members.find((member) => member !== uid);
    if (partnerUid) partners.push({ pairId: pairDoc.id, partnerUid });
  }
  return partners;
}

/**
 * Owner directive 2026-12-11: the partner hears the toggle flip. Owner directive 2026-12-15:
 * only partners the category actually reaches hear it — CATEGORY_ON goes to pairs eligible
 * under the new recipient map, CATEGORY_OFF to pairs that were eligible under the previous
 * one. A recipient-map-only change (rule reassignment) is scrubbed silently, never announced —
 * announcing a category to a partner who was never assigned it would itself be the leak; the
 * same holds for protection visibility, so PROTECTION_ON/OFF fire only when the explicit
 * sharing flag flipped, never when a rule reassignment changed the recipient map. An inactive
 * pairing never gets an event. The outbox row reuses the generic wake dispatch (AR-07).
 */
async function emitSharingEvents({
  db, subjectUid, partners, added, revoked, protectionChanged,
  previousConsent, nextConsent, at,
}) {
  if (!partners.length) return 0;
  const batch = db.batch();
  let created = 0;
  for (const partner of partners) {
    const changes = [];
    if (added.length) {
      const nextVisible = visibleCategoriesForPair(nextConsent, partner.pairId);
      const onIds = added.filter((categoryId) => nextVisible.has(categoryId)).sort((a, b) => a - b);
      if (onIds.length) changes.push({ kind: 'CATEGORY_ON', categoryIds: onIds });
    }
    if (revoked.length) {
      const previousVisible = visibleCategoriesForPair(previousConsent, partner.pairId);
      const offIds = revoked.filter((categoryId) => previousVisible.has(categoryId)).sort((a, b) => a - b);
      if (offIds.length) changes.push({ kind: 'CATEGORY_OFF', categoryIds: offIds });
    }
    if (protectionChanged) {
      const beforeProtection = protectionVisibleForPair(previousConsent, partner.pairId);
      const afterProtection = protectionVisibleForPair(nextConsent, partner.pairId);
      if (beforeProtection !== afterProtection) {
        changes.push({ kind: afterProtection ? 'PROTECTION_ON' : 'PROTECTION_OFF', categoryIds: [] });
      }
    }
    for (const change of changes) {
      const id = randomUUID();
      batch.set(db.doc(`partnerSharingEvents/${id}`), {
        subjectUid,
        partnerUid: partner.partnerUid,
        pairId: partner.pairId,
        kind: change.kind,
        categoryIds: change.categoryIds,
        atMs: at,
        expireAt: expiryFrom(at),
      });
      batch.set(db.doc(`categoryNotifyOutbox/${id}`), {
        kind: 'sharing',
        subjectUid,
        partnerUid: partner.partnerUid,
        notificationId: id,
        change: change.kind.endsWith('_ON') ? 'ON' : 'OFF',
        status: 'PENDING',
        attempts: 0,
        createdAtMs: at,
        expireAt: expiryFrom(at),
      });
      created += 1;
    }
  }
  if (created > 0) await batch.commit();
  return created;
}

function createSetCategoryConsentHandler({ db, now = () => Date.now() }) {
  return async function setCategoryConsentHandler(request) {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'anonymous sign-in required');
    const validation = validateConsentInput(request.data);
    if (!validation.ok) {
      logger.warn('setCategoryConsent rejected', { reason: validation.reason });
      throw new HttpsError('invalid-argument', validation.reason);
    }
    await assertNotDeleting(db, auth.uid);
    const nowMs = now();
    const partners = await activePartnersOf(db, auth.uid);
    const consentRef = db.doc(`categorySharingConsent/${auth.uid}`);
    let previousConsent = null;
    let nextConsent = null;
    let revoked = [];
    let added = [];
    let protectionChanged = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(consentRef);
      previousConsent = snap.exists ? snap.data() : null;
      const previous = previousConsent ? [...sharedCategoriesOf(previousConsent)] : [];
      revoked = previous.filter((categoryId) => !validation.shared.includes(categoryId));
      // FR-17: an omitted flag (older client) keeps the stored value; an explicit false is a
      // revocation and kills the protection-status row in the same transaction so a revoked
      // status can never render from a cached app state, let alone be refreshed later.
      const previousProtection = !!previousConsent && previousConsent.protectionSharing === true;
      const protectionSharing = validation.protectionSharingProvided
        ? validation.protectionSharing
        : previousProtection;
      protectionChanged = previousProtection !== protectionSharing;
      // Owner directive 2026-12-15: an omitted recipient field (old client, or a device whose
      // dataset is not loaded yet) keeps the stored mapping; an explicit empty list means
      // "nobody is assigned", never "everyone".
      const categoryRecipients = validation.categoryRecipientsProvided
        ? validation.categoryRecipients
        : (previousConsent ? previousConsent.categoryRecipients : undefined);
      const protectionPairIds = validation.protectionPairIdsProvided
        ? validation.protectionPairIds
        : (previousConsent ? previousConsent.protectionPairIds : undefined);
      nextConsent = {
        uid: auth.uid,
        shared: validation.shared,
        ageVerified: validation.ageVerified,
        protectionSharing,
        consentVersion: validation.consentVersion,
        updatedAtMs: nowMs,
        expireAt: expiryFrom(nowMs, AUDIT_RETENTION_DAYS),
      };
      if (categoryRecipients !== undefined) nextConsent.categoryRecipients = categoryRecipients;
      if (protectionPairIds !== undefined) nextConsent.protectionPairIds = protectionPairIds;
      tx.set(consentRef, nextConsent);
      if (previousProtection && !protectionSharing) {
        tx.delete(db.doc(`protectionStatus/${auth.uid}`));
      }
      added = validation.shared.filter((categoryId) => !previous.includes(categoryId));
      if (added.length || revoked.length || !snap.exists ||
          previousProtection !== protectionSharing) {
        tx.set(db.collection('categoryConsentAudit').doc(), {
          uid: auth.uid,
          shared: validation.shared,
          added,
          removed: revoked,
          ageVerified: validation.ageVerified,
          protectionSharing,
          consentVersion: validation.consentVersion,
          atMs: nowMs,
          expireAt: expiryFrom(nowMs, AUDIT_RETENTION_DAYS),
        });
      }
    });
    await scrubInvisibleDigestCategories({ db, uid: auth.uid, consentData: nextConsent, nowMs });
    await scrubInvisibleSharingEvents({ db, uid: auth.uid, consentData: nextConsent });
    await emitSharingEvents({
      db,
      subjectUid: auth.uid,
      partners,
      added,
      revoked,
      protectionChanged,
      previousConsent,
      nextConsent,
      at: nowMs,
    });
    return { ok: true, shared: validation.shared };
  };
}

function createSetCategoryConsent({ db = getFirestore() } = {}) {
  return onCall(
    { region: REGION, memory: '256MiB', timeoutSeconds: 15, minInstances: 0, maxInstances: 20, enforceAppCheck: true },
    createSetCategoryConsentHandler({ db }),
  );
}

// ---------------------------------------------------------------------------------------
// submitCategoryEvents

/**
 * One device event idempotently inserted; the account-level aggregate increments only on a
 * first insert (§4.11 "Duplicate upload: acknowledge the existing event ID without
 * incrementing counts twice").
 */
async function processCategoryEvent({ db, uid, installationId, event, at }) {
  const eventRef = db.doc(`categoryDeviceEvents/${eventDocId(uid, event.eventId)}`);
  const aggregateRef = db.doc(`categoryDailyAggregates/${aggregateDocId(uid, event.categoryId, event.utcDate)}`);
  return db.runTransaction(async (tx) => {
    const [eventSnap, aggregateSnap] = await Promise.all([tx.get(eventRef), tx.get(aggregateRef)]);
    // Aggregates written before the owner directive 2026-12-15 kept only a request `count`;
    // treat them as request basis. A mixed-basis day (mid-upgrade devices) stays labelled
    // requests — the conservative unit, never silently mislabelled websites.
    const hasBasisFields = aggregateSnap.exists &&
      (aggregateSnap.get('websiteCount') !== undefined || aggregateSnap.get('requestCount') !== undefined);
    const priorWebsite = hasBasisFields ? Number(aggregateSnap.get('websiteCount')) || 0 : 0;
    const priorRequests = aggregateSnap.exists
      ? (hasBasisFields ? Number(aggregateSnap.get('requestCount')) || 0 : Number(aggregateSnap.get('count')) || 0)
      : 0;
    const priorCount = priorWebsite + priorRequests;
    if (eventSnap.exists) {
      return {
        result: { eventId: event.eventId, code: RESULT.DUPLICATE },
        total: priorCount,
        countBasis: priorRequests > 0 ? 'requests' : (priorWebsite > 0 ? 'websites' : 'requests'),
      };
    }
    const isWebsite = event.countBasis === 'websites';
    const websiteCount = priorWebsite + (isWebsite ? event.blockedWebsiteCount : 0);
    const requestCount = priorRequests + (isWebsite ? 0 : event.blockedDnsRequestCount);
    const total = websiteCount + requestCount;
    const countBasis = requestCount > 0 ? 'requests' : (websiteCount > 0 ? 'websites' : 'requests');
    tx.set(eventRef, { uid, installationId, ...event, receivedAtMs: at, expireAt: expiryFrom(at) });
    tx.set(aggregateRef, {
      uid,
      categoryId: event.categoryId,
      utcDate: event.utcDate,
      count: total,
      websiteCount,
      requestCount,
      countBasis,
      updatedAtMs: at,
      expireAt: expiryFrom(at),
    }, { merge: true });
    return {
      result: { eventId: event.eventId, code: RESULT.ACCEPTED, categoryId: event.categoryId, utcDate: event.utcDate },
      total,
      countBasis,
    };
  });
}

/**
 * One digest per subject/partner/UTC day, created only for a category that is shared now and
 * has reached the threshold (§8.14). The outbox row is written in the same transaction as a
 * new digest, so a crash can never leave an unsent digest without its wake.
 */
async function ensureDigest({ db, uid, partnerUid, pairId, categoryId, utcDate, total, countBasis, at }) {
  const id = digestDocId(uid, partnerUid, utcDate);
  const digestRef = db.doc(`partnerCategoryDigests/${id}`);
  const outboxRef = db.doc(`categoryNotifyOutbox/${id}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(digestRef);
    if (snap.exists) {
      const categories = { ...(snap.get('categories') || {}), [categoryId]: total };
      const categoryBasis = { ...(snap.get('categoryBasis') || {}), [categoryId]: countBasis };
      tx.update(digestRef, { categories, categoryBasis, pairId, updatedAtMs: at });
      return 0;
    }
    const notificationId = randomUUID();
    tx.set(digestRef, {
      subjectUid: uid,
      partnerUid,
      pairId,
      utcDate,
      categories: { [categoryId]: total },
      categoryBasis: { [categoryId]: countBasis },
      notificationId,
      createdAtMs: at,
      updatedAtMs: at,
      expireAt: expiryFrom(at),
    });
    tx.set(outboxRef, {
      subjectUid: uid,
      partnerUid,
      notificationId,
      status: 'PENDING',
      attempts: 0,
      createdAtMs: at,
      expireAt: expiryFrom(at),
    });
    return 1;
  });
}

function utcDateOfMs(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function pairStartMs(data) {
  for (const stamp of [data.activatedAt, data.createdAt]) {
    if (stamp && typeof stamp.toMillis === 'function') return stamp.toMillis();
    if (stamp instanceof Date) return stamp.getTime();
  }
  return null;
}

async function createDigestsForTouched({ db, uid, touched, consentData, at }) {
  const pairsSnap = await db.collection('pairings')
    .where('members', 'array-contains', uid)
    .limit(MAX_PAIRINGS_PER_USER)
    .get();
  const partners = [];
  for (const pairDoc of pairsSnap.docs) {
    const data = pairDoc.data();
    if (data.status !== 'active') continue;
    const members = Array.isArray(data.members) ? data.members : [];
    const partnerUid = members.find((member) => member !== uid);
    if (!partnerUid) continue;
    const startedMs = pairStartMs(data);
    partners.push({ pairId: pairDoc.id, partnerUid, startedOn: startedMs === null ? null : utcDateOfMs(startedMs) });
  }
  if (!partners.length) return 0;
  let created = 0;
  for (const { categoryId, utcDate, total, countBasis } of touched.values()) {
    if (total < THRESHOLD) continue;
    for (const partner of partners) {
      // Owner directive 2026-12-15: a digest reaches a partner only when the category is
      // shared AND this pairing is assigned to it (legacy consent docs: all pairs).
      if (!visibleCategoriesForPair(consentData, partner.pairId).has(categoryId)) continue;
      // AR-09: a partner linked after the event day never receives queued historical
      // activity. Unknown pair age (legacy doc without stamps) is treated as pre-existing.
      if (partner.startedOn && utcDate < partner.startedOn) continue;
      created += await ensureDigest({
        db, uid, partnerUid: partner.partnerUid, pairId: partner.pairId, categoryId, utcDate, total, countBasis, at,
      });
    }
  }
  return created;
}

function createSubmitCategoryEventsHandler({ db, now = () => Date.now() }) {
  return async function submitCategoryEventsHandler(request) {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'anonymous sign-in required');
    const data = request.data || {};
    const installationId = data.installationId;
    const events = data.events;
    if (!isValidInstallId(installationId)) {
      throw new HttpsError('invalid-argument', 'INVALID_INSTALLATION');
    }
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS_PER_CALL) {
      throw new HttpsError('invalid-argument', 'INVALID_BATCH');
    }
    await assertNotDeleting(db, auth.uid);
    // §8.13: the installation must already be registered under this uid — auth alone cannot
    // prove the caller owns a device id.
    const installSnap = await db.doc(`users/${auth.uid}/push_installations/${installationId}`).get();
    if (!installSnap.exists) throw new HttpsError('permission-denied', 'INSTALL_NOT_REGISTERED');

    const at = now();
    const allowed = await consumeLimit(
      db, `rate-limits/categoryUpload_${auth.uid}`, UPLOAD_LIMIT_MAX, UPLOAD_WINDOW_MS, at,
    );
    if (!allowed) throw new HttpsError('resource-exhausted', 'RATE_LIMITED');

    const consentSnap = await db.doc(`categorySharingConsent/${auth.uid}`).get();
    const consentData = consentSnap.exists ? consentSnap.data() : null;
    const shared = sharedCategoriesOf(consentData);

    const results = [];
    const touched = new Map();
    for (const wire of events) {
      const validated = validateEvent(wire, installationId, at);
      if (!validated.ok) {
        results.push({ eventId: wire && wire.eventId, code: RESULT.INVALID, reason: validated.reason });
        continue;
      }
      const event = validated.event;
      if (!shared.has(event.categoryId)) {
        results.push({ eventId: event.eventId, code: RESULT.NOT_SHARED });
        continue;
      }
      try {
        const outcome = await processCategoryEvent({ db, uid: auth.uid, installationId, event, at });
        results.push(outcome.result);
        // Duplicates re-check the threshold too: a crashed first pass must heal on retry.
        if (outcome.total >= THRESHOLD) {
          touched.set(`${event.categoryId}|${event.utcDate}`, {
            categoryId: event.categoryId, utcDate: event.utcDate, total: outcome.total,
            countBasis: outcome.countBasis,
          });
        }
      } catch (e) {
        logger.warn('submitCategoryEvents transient failure', {
          reason: e && e.message ? e.message : 'unknown',
        });
        results.push({ eventId: event.eventId, code: RESULT.RETRYABLE });
      }
    }

    const digestsCreated = touched.size
      ? await createDigestsForTouched({ db, uid: auth.uid, touched, consentData, at })
      : 0;
    return { results, digestsCreated };
  };
}

function createSubmitCategoryEvents({ db = getFirestore() } = {}) {
  return onCall(
    { region: REGION, memory: '256MiB', timeoutSeconds: 60, minInstances: 0, maxInstances: 10, enforceAppCheck: true },
    createSubmitCategoryEventsHandler({ db }),
  );
}

// ---------------------------------------------------------------------------------------
// getCategoryInbox

function createGetCategoryInboxHandler({ db, now = () => Date.now() }) {
  return async function getCategoryInboxHandler(request) {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'anonymous sign-in required');
    await assertNotDeleting(db, auth.uid);
    // Owner decision 2026-12-12: the reports page follows the hub's selected partner, so
    // every section is scoped to one pairing. Absent = legacy all-pairings read.
    const requestedPairId = typeof (request.data && request.data.pairId) === 'string'
      ? request.data.pairId
      : null;
    const requested = Number(request.data && request.data.limit);
    const limit = Number.isInteger(requested)
      ? Math.min(Math.max(requested, 1), INBOX_MAX_DIGESTS)
      : 14;
    const [snap, pairsSnap, sharingSnap] = await Promise.all([
      db.collection('partnerCategoryDigests')
        .where('partnerUid', '==', auth.uid)
        .orderBy('utcDate', 'desc')
        .limit(limit)
        .get(),
      // FR-17: the partner's relationships come from the pairing docs, not from whichever
      // digests happen to exist — a consented device with no reports yet still shows status.
      db.collection('pairings')
        .where('members', 'array-contains', auth.uid)
        .limit(MAX_PAIRINGS_PER_USER)
        .get(),
      // Owner directive 2026-12-11: recent toggle changes, filtered to live pairs below.
      db.collection('partnerSharingEvents')
        .where('partnerUid', '==', auth.uid)
        .orderBy('atMs', 'desc')
        .limit(INBOX_MAX_SHARING_EVENTS)
        .get(),
    ]);

    const relationshipByPairId = new Map();
    const relationships = [];
    for (const doc of pairsSnap.docs) {
      if (requestedPairId && doc.id !== requestedPairId) continue;
      const data = doc.data();
      if (data.status !== 'active' || !Array.isArray(data.members) ||
          !data.members.includes(auth.uid)) continue;
      const subjectUid = data.members.find((member) => member !== auth.uid);
      if (!subjectUid) continue;
      const relationship = { pairId: doc.id, subjectUid };
      relationshipByPairId.set(doc.id, relationship);
      relationships.push(relationship);
    }
    // A scoped read names one pairing; if it is gone or no longer active the client must
    // show "couldn't load", never an empty page that implies "nothing is shared".
    if (requestedPairId && relationships.length === 0) {
      throw new HttpsError('permission-denied', 'PAIRING_INACTIVE');
    }

    const digestSubjectUids = snap.docs.map((doc) => doc.get('subjectUid'));
    const subjectUids = [...new Set([
      ...digestSubjectUids,
      ...relationships.map((relationship) => relationship.subjectUid),
    ])];
    const [consentDocs, statusDocs, installStateSnaps, livenessSnaps] = await Promise.all([
      Promise.all(subjectUids.map((uid) => db.doc(`categorySharingConsent/${uid}`).get())),
      Promise.all(subjectUids.map((uid) => db.doc(`protectionStatus/${uid}`).get())),
      // Owner incident 2026-12-13: the check-in a partner is notified about is written by the
      // liveness channels (DMS heartbeat / signed contact), not the protection heartbeat —
      // read both so this entry can never claim "no recent device check-in" right after the
      // partner was told the device checked in. The timestamp stays additive context only.
      Promise.all(subjectUids.map((uid) =>
        db.collection('dms_install_state').where('uid', '==', uid)
          .limit(MAX_INSTALLS_PER_SUBJECT).get())),
      Promise.all(subjectUids.map((uid) =>
        db.collection(LIVENESS_COLLECTION).where('ownerUid', '==', uid)
          .limit(MAX_INSTALLS_PER_SUBJECT).get())),
    ]);
    const consentBySubject = new Map(consentDocs.map((doc) => [
      doc.id, doc.exists ? doc.data() : null,
    ]));
    const statusBySubject = new Map(statusDocs.map((doc) => [
      doc.id, doc.exists ? doc.data() : null,
    ]));
    const lastCheckInBySubject = new Map(subjectUids.map((uid, index) => {
      let latest = 0;
      for (const doc of [...installStateSnaps[index].docs, ...livenessSnaps[index].docs]) {
        const data = doc.data();
        const at = Number(data.last_received_at_ms) ||
          Number(data.lastAcceptedContactAtMs) || 0;
        if (at > latest) latest = at;
      }
      return [uid, latest];
    }));
    const digests = [];
    for (const doc of snap.docs) {
      const digest = doc.data();
      const relationship = relationshipByPairId.get(digest.pairId);
      if (!relationship || relationship.subjectUid !== digest.subjectUid) continue;
      // Owner directive 2026-12-15: shared AND assigned to this pairing (legacy: shared).
      const visible = visibleDigestCategories(
        digest.categories,
        visibleCategoriesForPair(consentBySubject.get(digest.subjectUid), digest.pairId),
      );
      const categories = Object.entries(visible)
        .map(([key, count]) => ({ categoryId: Number(key), count }))
        .sort((a, b) => a.categoryId - b.categoryId);
      if (!categories.length) continue;
      const basisMap = digest.categoryBasis || {};
      // One unit per digest: "websites" only when every visible category is website-basis;
      // a mixed or legacy digest stays conservatively "requests" so no count is mislabelled.
      const countBasis = categories.every(({ categoryId }) => basisMap[String(categoryId)] === 'websites')
        ? 'websites' : 'requests';
      digests.push({
        utcDate: digest.utcDate,
        notificationId: digest.notificationId,
        subjectUid: digest.subjectUid,
        categories,
        countBasis,
        generatedAtMs: digest.createdAtMs,
        source: 'device_reported', // AR-08: never presented as independently verified
      });
    }

    // FR-17 §4.12: the missed-check-in window is computed against server time on every read;
    // consent is revalidated here, so a revoked status never renders even from a stale page.
    // Owner directive 2026-12-15: only a pairing assigned website rules sees the status.
    const nowMs = now();
    const seenSubjects = new Set();
    const protectionStatus = [];
    for (const relationship of relationships) {
      const consent = consentBySubject.get(relationship.subjectUid);
      if (!protectionVisibleForPair(consent, relationship.pairId)) continue;
      if (seenSubjects.has(relationship.subjectUid)) continue;
      seenSubjects.add(relationship.subjectUid);
      const entry = visibleProtectionStatus(
        consent,
        statusBySubject.get(relationship.subjectUid),
        nowMs,
        lastCheckInBySubject.get(relationship.subjectUid),
      );
      if (entry) protectionStatus.push({ subjectUid: relationship.subjectUid, ...entry });
    }

    // Owner directive 2026-12-11: the partner sees what is shared right now and every recent
    // toggle change. Both readings are server-authoritative and filtered to live pairs;
    // owner directive 2026-12-15: the sharing state is per pairing, so a partner learns only
    // what actually reaches it.
    const sharing = [];
    for (const relationship of relationships) {
      const consent = consentBySubject.get(relationship.subjectUid);
      sharing.push({
        subjectUid: relationship.subjectUid,
        categories: [...visibleCategoriesForPair(consent, relationship.pairId)].sort((a, b) => a - b),
        protectionSharing: protectionVisibleForPair(consent, relationship.pairId),
      });
    }
    const sharingEvents = [];
    for (const doc of sharingSnap.docs) {
      const event = doc.data();
      const relationship = relationshipByPairId.get(event.pairId);
      if (!relationship || relationship.subjectUid !== event.subjectUid) continue;
      // Owner directive 2026-12-15: same per-pair visibility as the scrub — a rule
      // reassignment never leaves an event naming a category the pair may not see, while a
      // revoked category's CATEGORY_OFF event stays as the revocation feedback.
      const consent = consentBySubject.get(event.subjectUid);
      const isProtection = event.kind === 'PROTECTION_ON' || event.kind === 'PROTECTION_OFF';
      let categoryIds = Array.isArray(event.categoryIds) ? event.categoryIds : [];
      if (isProtection) {
        if (consent && consent.protectionSharing === true &&
            !protectionVisibleForPair(consent, event.pairId)) continue;
      } else {
        const visible = visibleCategoriesForPair(consent, event.pairId);
        const shared = sharedCategoriesOf(consent);
        categoryIds = categoryIds.filter((id) => visible.has(id) || !shared.has(id));
        if (!categoryIds.length) continue;
      }
      sharingEvents.push({
        subjectUid: event.subjectUid,
        kind: event.kind,
        categoryIds,
        atMs: event.atMs,
      });
    }
    return { digests, protectionStatus, sharing, sharingEvents };
  };
}

function createGetCategoryInbox({ db = getFirestore() } = {}) {
  return onCall(
    { region: REGION, memory: '256MiB', timeoutSeconds: 15, minInstances: 0, maxInstances: 20, enforceAppCheck: true },
    createGetCategoryInboxHandler({ db }),
  );
}

// ---------------------------------------------------------------------------------------
// deleteMyCategoryData

async function deleteByQuery(db, query, counter) {
  for (;;) {
    const snap = await query.limit(CLEANUP_BATCH).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    counter.deleted += snap.size;
    if (snap.size < CLEANUP_BATCH) return;
  }
}

function createDeleteMyCategoryDataHandler({ db }) {
  return async function deleteMyCategoryDataHandler(request) {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'anonymous sign-in required');
    const counter = { deleted: 0 };
    await deleteByQuery(db, db.collection('categoryDeviceEvents').where('uid', '==', auth.uid), counter);
    await deleteByQuery(db, db.collection('categoryDailyAggregates').where('uid', '==', auth.uid), counter);
    await deleteByQuery(db, db.collection('categoryConsentAudit').where('uid', '==', auth.uid), counter);
    const digests = await db.collection('partnerCategoryDigests')
      .where('subjectUid', '==', auth.uid)
      .limit(MAX_SUBJECT_DIGESTS_PER_SCRUB)
      .get();
    for (const digest of digests.docs) {
      const batch = db.batch();
      batch.delete(digest.ref);
      batch.delete(db.doc(`categoryNotifyOutbox/${digest.id}`));
      await batch.commit();
      counter.deleted += 1;
    }
    // Owner directive 2026-12-11 sharing events, with their pending wake rows (same id).
    for (;;) {
      const events = await db.collection('partnerSharingEvents')
        .where('subjectUid', '==', auth.uid)
        .limit(CLEANUP_BATCH)
        .get();
      if (events.empty) break;
      const batch = db.batch();
      events.docs.forEach((doc) => {
        batch.delete(doc.ref);
        batch.delete(db.doc(`categoryNotifyOutbox/${doc.id}`));
      });
      await batch.commit();
      counter.deleted += events.size;
      if (events.size < CLEANUP_BATCH) break;
    }
    const consentRef = db.doc(`categorySharingConsent/${auth.uid}`);
    if ((await consentRef.get()).exists) {
      await consentRef.delete();
      counter.deleted += 1;
    }
    const statusRef = db.doc(`protectionStatus/${auth.uid}`);
    if ((await statusRef.get()).exists) {
      await statusRef.delete();
      counter.deleted += 1;
    }
    return { ok: true, deleted: counter.deleted };
  };
}

function createDeleteMyCategoryData({ db = getFirestore() } = {}) {
  return onCall(
    { region: REGION, memory: '256MiB', timeoutSeconds: 120, minInstances: 0, maxInstances: 5, enforceAppCheck: true },
    createDeleteMyCategoryDataHandler({ db }),
  );
}

// ---------------------------------------------------------------------------------------
// Generic wake dispatch + retry sweep

function defaultSend() {
  const { dispatchViaProvider } = require('./dispatch');
  return (installation, wakeData) => dispatchViaProvider(installation, wakeData);
}

/**
 * Digest rows revalidate pairing + live consent immediately before dispatch (§4.11/§8.13);
 * sharing rows (owner directive 2026-12-11) check the pairing only — the event IS the consent
 * change; protection rows (ADR #350) revalidate pairing + protection visibility. Either way
 * the wake goes to each usable partner installation. Since the owner directive 2026-12-12 a
 * sharing wake carries its opaque taxonomy ids (never names, counts or uid); nothing here
 * logs them.
 */
async function dispatchOutboxEntry({ db, digestId, send, at }) {
  const outboxRef = db.doc(`categoryNotifyOutbox/${digestId}`);
  const outboxSnap = await outboxRef.get();
  if (!outboxSnap.exists) return { status: 'MISSING' };
  const outbox = outboxSnap.data();
  if (outbox.status !== 'PENDING') return { status: outbox.status };
  // Rows written before the sharing events existed carry no kind and are digests.
  if (outbox.kind === 'sharing') {
    return dispatchSharingEntry({ db, outboxRef, outbox, send, at });
  }
  if (outbox.kind === 'protection') {
    return dispatchProtectionEntry({ db, outboxRef, outbox, send, at });
  }

  const digestSnap = await db.doc(`partnerCategoryDigests/${digestId}`).get();
  let relationActive = false;
  let visible = {};
  if (digestSnap.exists) {
    const digest = digestSnap.data();
    const pairSnap = await db.doc(`pairings/${digest.pairId}`).get();
    relationActive = pairSnap.exists && pairSnap.get('status') === 'active' &&
      Array.isArray(pairSnap.get('members')) &&
      pairSnap.get('members').includes(digest.subjectUid) &&
      pairSnap.get('members').includes(digest.partnerUid);
    if (relationActive) {
      const consentSnap = await db.doc(`categorySharingConsent/${digest.subjectUid}`).get();
      const consentData = consentSnap.exists ? consentSnap.data() : null;
      visible = visibleDigestCategories(
        digest.categories,
        visibleCategoriesForPair(consentData, digest.pairId),
      );
    }
  }
  if (!digestSnap.exists || !relationActive || Object.keys(visible).length === 0) {
    const cancelReason = !digestSnap.exists ? 'DIGEST_GONE'
      : (!relationActive ? 'RELATION_REVOKED' : 'CONSENT_REVOKED');
    await outboxRef.set({ status: 'CANCELLED', cancelReason, updatedAtMs: at }, { merge: true });
    return { status: 'CANCELLED' };
  }

  return sendWakeToPartner({
    db,
    partnerUid: digestSnap.get('partnerUid'),
    wakeData: buildCategoryWakeData(digestSnap.get('notificationId'), digestSnap.get('pairId')),
    send,
    at,
    outboxRef,
    outbox,
  });
}

/**
 * The consent-change wake: the event IS the consent change, so live consent is not re-asked
 * here (a reversal emits its own event); the pairing must still be active so a removed
 * partner never hears about a change made after the split.
 */
async function dispatchSharingEntry({ db, outboxRef, outbox, send, at }) {
  const eventSnap = await db.doc(`partnerSharingEvents/${outboxRef.id}`).get();
  let relationActive = false;
  if (eventSnap.exists) {
    const event = eventSnap.data();
    const pairSnap = await db.doc(`pairings/${event.pairId}`).get();
    relationActive = pairSnap.exists && pairSnap.get('status') === 'active' &&
      Array.isArray(pairSnap.get('members')) &&
      pairSnap.get('members').includes(event.subjectUid) &&
      pairSnap.get('members').includes(event.partnerUid);
  }
  if (!eventSnap.exists || !relationActive) {
    const cancelReason = !eventSnap.exists ? 'EVENT_GONE' : 'RELATION_REVOKED';
    await outboxRef.set({ status: 'CANCELLED', cancelReason, updatedAtMs: at }, { merge: true });
    return { status: 'CANCELLED' };
  }
  const kind = String(eventSnap.get('kind') || '');
  return sendWakeToPartner({
    db,
    partnerUid: eventSnap.get('partnerUid'),
    wakeData: buildSharingWakeData(
      outbox.notificationId,
      outbox.change === 'ON',
      kind.startsWith('PROTECTION_') ? 'PROTECTION' : 'CATEGORY',
      eventSnap.get('categoryIds'),
      eventSnap.get('pairId'),
    ),
    send,
    at,
    outboxRef,
    outbox,
  });
}

/**
 * ADR #350: a protection-state wake (STOPPED transition or a sustained DEGRADED episode).
 * Both gates are revalidated right before the wake leaves the backend: the pairing must still
 * be active and protection must still be visible to that pair — a split or a revoked consent
 * drops the row silently (the consent change emits its own event).
 */
async function dispatchProtectionEntry({ db, outboxRef, outbox, send, at }) {
  const pairSnap = await db.doc(`pairings/${outbox.pairId}`).get();
  const members = pairSnap.exists ? pairSnap.get('members') : null;
  const relationActive = pairSnap.exists && pairSnap.get('status') === 'active' &&
    Array.isArray(members) && members.includes(outbox.subjectUid) &&
    members.includes(outbox.partnerUid);
  let visible = false;
  if (relationActive) {
    const consentSnap = await db.doc(`categorySharingConsent/${outbox.subjectUid}`).get();
    visible = protectionVisibleForPair(
      consentSnap.exists ? consentSnap.data() : null, outbox.pairId,
    );
  }
  if (!relationActive || !visible) {
    await outboxRef.set({
      status: 'CANCELLED',
      cancelReason: relationActive ? 'CONSENT_REVOKED' : 'RELATION_REVOKED',
      updatedAtMs: at,
    }, { merge: true });
    return { status: 'CANCELLED' };
  }
  return sendWakeToPartner({
    db,
    partnerUid: outbox.partnerUid,
    wakeData: buildProtectionWakeData(
      outbox.notificationId, outbox.state, outbox.pairId, outbox.cause,
    ),
    send,
    at,
    outboxRef,
    outbox,
  });
}

/** Sends one generic wake to each usable partner installation, then records the outbox
 *  verdict: SENT on the first accepted send, else PENDING for the sweep until MAX_ATTEMPTS. */
async function sendWakeToPartner({ db, partnerUid, wakeData, send, at, outboxRef, outbox }) {
  const installsSnap = await db.collection(`users/${partnerUid}/push_installations`)
    .limit(MAX_INSTALLATIONS)
    .get();
  let sent = 0;
  for (const doc of installsSnap.docs) {
    const installation = { id: doc.id, ...doc.data() };
    if (installation.provider !== 'fcm' || installation.stale === true ||
        installation.pushEligible === false || !installation.token) continue;
    try {
      await send(installation, wakeData);
      sent += 1;
    } catch (e) {
      logger.warn('partner wake failed', { reason: e && e.code ? e.code : 'SEND_FAILED' });
    }
  }
  const attempts = (Number(outbox.attempts) || 0) + 1;
  const status = sent > 0 ? 'SENT' : (attempts >= MAX_ATTEMPTS ? 'FAILED' : 'PENDING');
  const update = { status, attempts, updatedAtMs: at };
  if (sent > 0) update.lastSentAtMs = at;
  await outboxRef.set(update, { merge: true });
  return { status, sent };
}

function createCategoryNotifyTrigger({ db = getFirestore() } = {}) {
  return onDocumentCreated(
    { region: REGION, document: 'categoryNotifyOutbox/{digestId}', retry: false, maxInstances: 10 },
    async (event) => {
      await dispatchOutboxEntry({ db, digestId: event.params.digestId, send: defaultSend(), at: Date.now() });
    },
  );
}

async function runCategoryNotifySweep({ db, send = defaultSend(), now = () => Date.now() }) {
  const snap = await db.collection('categoryNotifyOutbox')
    .where('status', '==', 'PENDING')
    .where('attempts', '<', MAX_ATTEMPTS)
    .orderBy('attempts')
    .limit(SWEEP_BATCH)
    .get();
  let sent = 0;
  for (const doc of snap.docs) {
    try {
      const outcome = await dispatchOutboxEntry({ db, digestId: doc.id, send, at: now() });
      if (outcome.status === 'SENT') sent += 1;
    } catch (e) {
      logger.warn('category notify sweep entry failed', { reason: e && e.message ? e.message : 'unknown' });
    }
  }
  return { examined: snap.size, sent };
}

function createCategoryNotifySweep({ db = getFirestore() } = {}) {
  return onSchedule(
    { schedule: 'every 5 minutes', region: REGION, maxInstances: 1, timeoutSeconds: 120 },
    () => runCategoryNotifySweep({ db }),
  );
}

// ---------------------------------------------------------------------------------------
// 30-day retention (AR-09)

async function runCategoryRetentionSweep({ db, now = () => Date.now() }) {
  const cutoff = Timestamp.fromMillis(now());
  let deleted = 0;
  for (const collection of RETENTION_COLLECTIONS) {
    for (;;) {
      const snap = await db.collection(collection)
        .where('expireAt', '<=', cutoff)
        .limit(CLEANUP_BATCH)
        .get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();
      deleted += snap.size;
      if (snap.size < CLEANUP_BATCH) break;
    }
  }
  if (deleted > 0) logger.info('category inbox retention', { deleted });
  return { deleted };
}

function createCategoryRetentionSweep({ db = getFirestore() } = {}) {
  return onSchedule(
    { schedule: '23 2 * * *', timeZone: 'UTC', region: REGION, maxInstances: 1, timeoutSeconds: 300 },
    () => runCategoryRetentionSweep({ db }),
  );
}

module.exports = {
  createSetCategoryConsent,
  createSetCategoryConsentHandler,
  createSubmitCategoryEvents,
  createSubmitCategoryEventsHandler,
  createGetCategoryInbox,
  createGetCategoryInboxHandler,
  createDeleteMyCategoryData,
  createDeleteMyCategoryDataHandler,
  createCategoryNotifyTrigger,
  createCategoryNotifySweep,
  createCategoryRetentionSweep,
  runCategoryNotifySweep,
  runCategoryRetentionSweep,
  dispatchOutboxEntry,
  processCategoryEvent,
  ensureDigest,
};
