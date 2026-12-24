'use strict';
// Domain-intel plan §4.10-§4.12 / §8.13-§8.14: pure logic for the category accountability
// inbox — event validation, idempotent ids, aggregate/threshold/digest decisions, consent
// filtering and the generic wake payload. Side effects live in category-inbox.js.
//
// Store deviation (owner ruling 2026-12-10): the plan's "Nairobi-resident backend, no
// Firestore" clause is overridden — Firestore us-central1 is the authoritative store for this
// feature. Everything else in §8.13 stands: server-side consent, idempotent device events,
// response-not-included partner reads, 30-day retention.

const { Timestamp } = require('firebase-admin/firestore');

const SCHEMA_VERSION = 2;
const LEGACY_SCHEMA_VERSION = 1;
// Owner directive 2026-12-15: schema 2 events carry distinct blocked-website counts; a legacy
// schema 1 bundle still uploads its raw request count and keeps that basis.
const COUNT_FIELD_BY_SCHEMA = Object.freeze({ 1: 'blockedDnsRequestCount', 2: 'blockedWebsiteCount' });
const COUNT_BASIS_BY_SCHEMA = Object.freeze({ 1: 'requests', 2: 'websites' });
const MAX_PAIR_ID_LENGTH = 128;
const TAXONOMY_VERSION = 1;
const SHAREABLE_CATEGORIES = [1, 2, 3, 4, 5, 6];
const AGE_GATED_CATEGORIES = [2, 3]; // ADULT, BETTING — FR-01 18+ gate
const THRESHOLD = 3; // AR-06: minimum blocked requests before a partner digest
const RETENTION_DAYS = 30; // AR-09
const AUDIT_RETENTION_DAYS = 90;
const MAX_EVENTS_PER_CALL = 50;
const MAX_DAILY_COUNT = 5_000_000;
const CLOCK_SKEW_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const UPLOAD_LIMIT_MAX = 20;
const UPLOAD_WINDOW_MS = 10 * 60 * 1000;
const MAX_INSTALLATIONS = 20;
const MAX_ATTEMPTS = 5;
const SWEEP_BATCH = 100;
const INBOX_MAX_DIGESTS = 30;
const INBOX_MAX_SHARING_EVENTS = 20;

const RESULT = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DUPLICATE: 'DUPLICATE',
  INVALID: 'INVALID',
  NOT_SHARED: 'NOT_SHARED',
  RETRYABLE: 'RETRYABLE',
});

function isShareableCategory(value) {
  return Number.isInteger(value) && SHAREABLE_CATEGORIES.includes(value);
}

function utcDateOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function isUtcDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && utcDateOf(ms) === value;
}

/** Whole UTC days from `utcDate` to the server's current UTC date (negative = future). */
function daysSinceUtcDate(utcDate, nowMs) {
  const dayStart = Date.parse(`${utcDate}T00:00:00.000Z`);
  const serverStart = Date.parse(`${utcDateOf(nowMs)}T00:00:00.000Z`);
  return Math.round((serverStart - dayStart) / DAY_MS);
}

/** Plan §4.10 exact formula: deviceInstallationId + categoryId + utcDate. */
function eventIdOf(installationId, categoryId, utcDate) {
  return `${installationId}_${categoryId}_${utcDate}`;
}

// Document ids are uid-prefixed so each top-level collection serves every account while the
// plan's eventId formula stays the stored `eventId` field.
function eventDocId(uid, eventId) {
  return `${uid}_${eventId}`;
}

function aggregateDocId(uid, categoryId, utcDate) {
  return `${uid}_${categoryId}_${utcDate}`;
}

function digestDocId(subjectUid, partnerUid, utcDate) {
  return `${subjectUid}_${partnerUid}_${utcDate}`;
}

function expiryFrom(nowMs, days = RETENTION_DAYS) {
  return Timestamp.fromMillis(nowMs + days * DAY_MS);
}

function retentionCutoffUtcDate(nowMs, days = RETENTION_DAYS) {
  return utcDateOf(nowMs - days * DAY_MS);
}

/**
 * Validates one uploaded device event (§4.10/§8.13): schema, taxonomy, count bounds, closed
 * UTC day, 30-day window, and the eventId formula. Clock anomalies are flagged, never used to
 * rewrite the event date.
 */
function validateEvent(wire, installationId, nowMs) {
  if (wire === null || typeof wire !== 'object') return { ok: false, reason: 'INVALID_EVENT' };
  const categoryId = wire.categoryId;
  if (!isShareableCategory(categoryId)) return { ok: false, reason: 'INVALID_CATEGORY' };
  if (wire.taxonomyVersion !== TAXONOMY_VERSION) return { ok: false, reason: 'TAXONOMY_MISMATCH' };
  if (wire.schemaVersion !== LEGACY_SCHEMA_VERSION && wire.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, reason: 'SCHEMA_MISMATCH' };
  }
  const countField = COUNT_FIELD_BY_SCHEMA[wire.schemaVersion];
  const otherCountField = wire.schemaVersion === SCHEMA_VERSION ? 'blockedDnsRequestCount' : 'blockedWebsiteCount';
  // A schema-2 event must not smuggle a request count (and vice versa): one event, one basis.
  if (wire[otherCountField] !== undefined) return { ok: false, reason: 'SCHEMA_MISMATCH' };
  if (!isUtcDate(wire.utcDate)) return { ok: false, reason: 'INVALID_DATE' };
  const ageDays = daysSinceUtcDate(wire.utcDate, nowMs);
  if (ageDays < 1) return { ok: false, reason: 'DAY_NOT_CLOSED' };
  if (ageDays > RETENTION_DAYS) return { ok: false, reason: 'RETENTION_EXPIRED' };
  if (!Number.isInteger(wire[countField]) ||
      wire[countField] < 1 || wire[countField] > MAX_DAILY_COUNT) {
    return { ok: false, reason: 'COUNT_OUT_OF_BOUNDS' };
  }
  if (!Number.isInteger(wire.firstObservedAt) || wire.firstObservedAt < 0) {
    return { ok: false, reason: 'INVALID_TIMES' };
  }
  if (!Number.isInteger(wire.lastObservedAt) || wire.lastObservedAt < wire.firstObservedAt) {
    return { ok: false, reason: 'INVALID_TIMES' };
  }
  if (!Number.isInteger(wire.policyGeneration) || wire.policyGeneration < 0) {
    return { ok: false, reason: 'INVALID_POLICY' };
  }
  if (!Number.isInteger(wire.datasetSequence) || wire.datasetSequence < 0) {
    return { ok: false, reason: 'INVALID_DATASET' };
  }
  if (typeof wire.appVersion !== 'string' || wire.appVersion.length > 40) {
    return { ok: false, reason: 'INVALID_APP_VERSION' };
  }
  if (!Number.isInteger(wire.submittedAt) || wire.submittedAt < 0) {
    return { ok: false, reason: 'INVALID_TIMES' };
  }
  const eventId = eventIdOf(installationId, categoryId, wire.utcDate);
  if (wire.eventId !== undefined && wire.eventId !== eventId) {
    return { ok: false, reason: 'EVENT_ID_MISMATCH' };
  }
  const clockSuspicious = wire.submittedAt > nowMs + CLOCK_SKEW_MS ||
    wire.lastObservedAt > wire.submittedAt + CLOCK_SKEW_MS;
  return {
    ok: true,
    event: {
      eventId,
      categoryId,
      taxonomyVersion: wire.taxonomyVersion,
      utcDate: wire.utcDate,
      [countField]: wire[countField],
      countBasis: COUNT_BASIS_BY_SCHEMA[wire.schemaVersion],
      firstObservedAt: wire.firstObservedAt,
      lastObservedAt: wire.lastObservedAt,
      policyGeneration: wire.policyGeneration,
      datasetSequence: wire.datasetSequence,
      appVersion: wire.appVersion,
      schemaVersion: wire.schemaVersion,
      submittedAt: wire.submittedAt,
      clockSuspicious,
    },
  };
}

/** Server-side consent rows: `shared` is the current category-id array (AR-01). */
function sharedCategoriesOf(consentData) {
  const shared = consentData && Array.isArray(consentData.shared) ? consentData.shared : [];
  return new Set(shared.filter(isShareableCategory));
}

/** Sorted unique pairing ids, or null when malformed (owner directive 2026-12-15). */
function normalizePairIds(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const pairId of value) {
    if (typeof pairId !== 'string' || pairId.length < 1 || pairId.length > MAX_PAIR_ID_LENGTH) {
      return null;
    }
    if (!out.includes(pairId)) out.push(pairId);
  }
  return out.sort();
}

/**
 * Validates a consent sync (§8.2/AR-01): every listed category is shareable, flags are
 * booleans, and sharing an age-gated category requires the 18+ attestation.
 *
 * Owner directive 2026-12-15: optional `categoryRecipients` ([{categoryId, pairIds[]}]) and
 * `protectionPairIds` (string[]) scope each share to the partners assigned rules. Both are
 * optional so older clients stay valid — omitted means "keep the stored mapping".
 */
function validateConsentInput(data) {
  if (data === null || typeof data !== 'object') return { ok: false, reason: 'INVALID_REQUEST' };
  if (!Array.isArray(data.categories) || data.categories.length > SHAREABLE_CATEGORIES.length) {
    return { ok: false, reason: 'INVALID_CATEGORIES' };
  }
  const share = new Map();
  for (const entry of data.categories) {
    if (entry === null || typeof entry !== 'object' ||
        !isShareableCategory(entry.categoryId) || typeof entry.shareWithPartner !== 'boolean') {
      return { ok: false, reason: 'INVALID_CATEGORIES' };
    }
    if (share.has(entry.categoryId)) return { ok: false, reason: 'DUPLICATE_CATEGORY' };
    share.set(entry.categoryId, entry.shareWithPartner);
  }
  if (typeof data.ageVerified !== 'boolean') return { ok: false, reason: 'INVALID_AGE_FLAG' };
  if (!Number.isInteger(data.consentVersion) || data.consentVersion < 1) {
    return { ok: false, reason: 'INVALID_CONSENT_VERSION' };
  }
  // FR-17: optional so clients released before the protection heartbeat are still valid;
  // when omitted the handler preserves the previously stored flag instead of revoking it.
  if (data.protectionSharing !== undefined && typeof data.protectionSharing !== 'boolean') {
    return { ok: false, reason: 'INVALID_PROTECTION_FLAG' };
  }
  let categoryRecipients = null;
  if (data.categoryRecipients !== undefined) {
    if (!Array.isArray(data.categoryRecipients) ||
        data.categoryRecipients.length > SHAREABLE_CATEGORIES.length) {
      return { ok: false, reason: 'INVALID_RECIPIENTS' };
    }
    categoryRecipients = {};
    for (const entry of data.categoryRecipients) {
      if (entry === null || typeof entry !== 'object' || !isShareableCategory(entry.categoryId) ||
          categoryRecipients[entry.categoryId] !== undefined) {
        return { ok: false, reason: 'INVALID_RECIPIENTS' };
      }
      const pairIds = normalizePairIds(entry.pairIds);
      if (pairIds === null) return { ok: false, reason: 'INVALID_RECIPIENTS' };
      if (pairIds.length) categoryRecipients[entry.categoryId] = pairIds;
    }
  }
  let protectionPairIds = null;
  if (data.protectionPairIds !== undefined) {
    protectionPairIds = normalizePairIds(data.protectionPairIds);
    if (protectionPairIds === null) return { ok: false, reason: 'INVALID_RECIPIENTS' };
  }
  const shared = [...share.entries()]
    .filter(([, enabled]) => enabled)
    .map(([categoryId]) => categoryId)
    .sort((a, b) => a - b);
  if (shared.some((categoryId) => AGE_GATED_CATEGORIES.includes(categoryId)) && data.ageVerified !== true) {
    return { ok: false, reason: 'AGE_VERIFICATION_REQUIRED' };
  }
  return {
    ok: true,
    shared,
    ageVerified: data.ageVerified,
    consentVersion: data.consentVersion,
    protectionSharing: data.protectionSharing === true,
    protectionSharingProvided: data.protectionSharing !== undefined,
    categoryRecipientsProvided: data.categoryRecipients !== undefined,
    categoryRecipients: categoryRecipients || {},
    protectionPairIdsProvided: data.protectionPairIds !== undefined,
    protectionPairIds: protectionPairIds || [],
  };
}

/**
 * Owner directive 2026-12-15: categories a partner pairing may see right now — shared AND
 * the pair is listed in the category's recipient map (partners assigned enabled website rules
 * of that category). A consent doc written before the recipient fields existed (no
 * `categoryRecipients`) keeps the legacy all-active-partners visibility.
 */
function visibleCategoriesForPair(consentData, pairId) {
  const shared = sharedCategoriesOf(consentData);
  const recipients = consentData && consentData.categoryRecipients &&
    typeof consentData.categoryRecipients === 'object' && !Array.isArray(consentData.categoryRecipients)
    ? consentData.categoryRecipients
    : null;
  if (!recipients) return shared;
  const visible = new Set();
  for (const categoryId of shared) {
    const pairs = recipients[String(categoryId)];
    if (Array.isArray(pairs) && pairs.includes(pairId)) visible.add(categoryId);
  }
  return visible;
}

/**
 * Owner directive 2026-12-15: the protection status reaches only partners assigned any
 * enabled website rule (`protectionPairIds`). Legacy docs without the field keep the old
 * all-active-partners behavior while the subject has protection sharing on.
 */
function protectionVisibleForPair(consentData, pairId) {
  if (!consentData || consentData.protectionSharing !== true) return false;
  const pairs = consentData.protectionPairIds;
  if (!Array.isArray(pairs)) return true;
  return pairs.includes(pairId);
}

/** Categories a partner may see right now: still shared and above the daily threshold. */
function visibleDigestCategories(categoriesMap, sharedSet) {
  const visible = {};
  for (const [key, count] of Object.entries(categoriesMap || {})) {
    const categoryId = Number(key);
    if (sharedSet.has(categoryId) && Number.isInteger(count) && count >= THRESHOLD) {
      visible[categoryId] = count;
    }
  }
  return visible;
}

/**
 * Plan §8.14: generic marker + opaque notification id only — no categories, counts or uid.
 * Owner report 2026-12-19: the wake also carries the pairing id (routing data, like the DMS
 * notice) so the app can name the partner and its tap opens that pair's reports page.
 */
function buildCategoryWakeData(notificationId, pairId) {
  const data = { v: '1', type: 'PARTNER_CATEGORY_DIGEST', id: notificationId };
  if (typeof pairId === 'string' && pairId.length > 0) data.pairId = pairId;
  return data;
}

/**
 * Owner directive 2026-12-11: a consent-change wake. Owner directive 2026-12-12: the wake
 * names what changed — `scope` CATEGORY or PROTECTION and, for CATEGORY, the stable taxonomy
 * ids as a comma-joined string (FCM data values must be strings). Still no category *names*,
 * counts or uid in the payload: the receiving app renders the label from its own taxonomy.
 * Owner override 2026-12-12 (AR-07): that label may appear on the lock screen; the generic
 * on/off copy stays as the fallback when the payload carries no specifics.
 */
function buildSharingWakeData(notificationId, active, scope, categoryIds, pairId) {
  const protection = scope === 'PROTECTION';
  const data = {
    v: '1',
    type: 'PARTNER_SHARING_UPDATE',
    id: notificationId,
    change: active ? 'ON' : 'OFF',
    scope: protection ? 'PROTECTION' : 'CATEGORY',
  };
  const ids = (Array.isArray(categoryIds) ? categoryIds : []).filter(Number.isInteger);
  if (!protection && ids.length > 0) data.categoryIds = ids.join(',');
  // Owner report 2026-12-19: pairing id rides along so the tap opens the right pair's page.
  if (typeof pairId === 'string' && pairId.length > 0) data.pairId = pairId;
  return data;
}

/**
 * ADR #350 / ADR #355: protection-state wake. STOPPED (protection turned off on the device),
 * DEGRADED (an episode sustained past the debounce) or RECOVERED (that episode ended) — a
 * closed vocabulary, plus the opaque notification id, the routing pair id, and for DEGRADED
 * the closed cause token (why protection is limited). No device, installation or account data.
 */
function buildProtectionWakeData(notificationId, state, pairId, cause) {
  const data = { v: '1', type: 'PARTNER_PROTECTION_UPDATE', id: notificationId, state };
  if (typeof cause === 'string' && cause.length > 0) data.cause = cause;
  if (typeof pairId === 'string' && pairId.length > 0) data.pairId = pairId;
  return data;
}

module.exports = {
  SCHEMA_VERSION,
  LEGACY_SCHEMA_VERSION,
  COUNT_FIELD_BY_SCHEMA,
  COUNT_BASIS_BY_SCHEMA,
  TAXONOMY_VERSION,
  SHAREABLE_CATEGORIES,
  AGE_GATED_CATEGORIES,
  THRESHOLD,
  RETENTION_DAYS,
  AUDIT_RETENTION_DAYS,
  MAX_EVENTS_PER_CALL,
  MAX_DAILY_COUNT,
  UPLOAD_LIMIT_MAX,
  UPLOAD_WINDOW_MS,
  MAX_INSTALLATIONS,
  MAX_ATTEMPTS,
  SWEEP_BATCH,
  INBOX_MAX_DIGESTS,
  INBOX_MAX_SHARING_EVENTS,
  RESULT,
  isShareableCategory,
  utcDateOf,
  isUtcDate,
  daysSinceUtcDate,
  eventIdOf,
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
};
