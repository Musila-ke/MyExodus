'use strict';
// Domain-intel plan FR-17 / §4.12 / §6.5 / §8.15: pure logic for the protection-status
// heartbeat — wire validation, the challenge/echo decision, and the partner-visible
// missed-check-in state machine. Side effects live in protection-heartbeat.js.
//
// §8.15 says to reuse the existing monitoring-gap mechanism "if present". The DMS heartbeat
// (heartbeat.js/heartbeat-logic.js) IS present, but its contract (§8.10 of the partner
// event-delivery plan) is deliberately state-free — `{installId, counter}` only, no
// protection state — and it escalates a 6-hour monitoring-data gap to partners. FR-17 needs a
// 30-minute state-reporting cadence with a 75-minute unknown window, so it is the "otherwise"
// branch of §8.15: a device-status row and a missed-heartbeat state machine in the same
// backend. Reusing the DMS row would require carrying protection state through a channel
// contractually forbidden to carry any.
//
// Wire states are a closed vocabulary. The heartbeat carries NO category activity, hostname,
// URL, IP or domain-derived value (AR-07, §12.9 "no heartbeat reports category activity").

const { randomUUID } = require('node:crypto');
const { isValidInstallId } = require('./heartbeat-logic');

const CHECK_IN_INTERVAL_MS = 30 * 60 * 1000;
const NO_CHECK_IN_AFTER_MS = 75 * 60 * 1000;
// §4.12 server-issued challenge/response: a device that lost its challenge (data cleared,
// identity re-enrolled) must not be locked out forever. After the same 75-minute window the
// server accepts a mismatched echo and rotates the challenge, exactly like a fresh device.
const CHALLENGE_SELF_HEAL_MS = NO_CHECK_IN_AFTER_MS;
// §10.13-style abuse control: honest beats are 30 minutes apart, with short bursts around
// state transitions. Anything faster than this carries no new liveness and would only write.
const MIN_ACCEPT_INTERVAL_MS = 5 * 1000;

const PROTECTION_STATES = Object.freeze(['ACTIVE', 'DEGRADED', 'STOPPED', 'DISABLED']);
const FRESHNESS_STATES = Object.freeze(['FRESH', 'STALE', 'INVALID', 'MISSING', 'NONE']);
// ADR #355: closed DEGRADED-cause vocabulary — why protection is limited (DNS upstream
// failing, strict Private DNS bypassing, DNS filter loop down, filter data not loaded). Only
// meaningful when state is DEGRADED; absent/unknown is dropped to null so the partner copy
// falls back to the generic "limited" line. Never free text (Decision 12).
const PROTECTION_CAUSES = Object.freeze([
  'DNS_UPSTREAM_UNREACHABLE',
  'PRIVATE_DNS_ACTIVE',
  'DNS_LOOP_DOWN',
  'FILTER_DATA',
]);
// Partner-visible state computed on read; never stored as a report from the device (§4.12
// "This means status is unknown; it does not prove that the user deliberately disabled
// protection").
const NO_RECENT_CHECK_IN = 'NO_RECENT_CHECK_IN';
// ADR #350: a partner hears about protection STOPPED on the transition into it, and about
// DEGRADED only after the episode has lasted this long — a phone that flaps between DEGRADED
// and ACTIVE (DNS hiccups) must never notify per flip (real device: dozens per day).
const DEGRADED_NOTIFY_AFTER_MS = 15 * 60 * 1000;

const MAX_APP_VERSION = 40;
const MAX_PAIRING_VERSION = 512;

function isProtectionState(value) {
  return typeof value === 'string' && PROTECTION_STATES.includes(value);
}

function isFreshnessState(value) {
  return typeof value === 'string' && FRESHNESS_STATES.includes(value);
}

function isProtectionCause(value) {
  return typeof value === 'string' && PROTECTION_CAUSES.includes(value);
}

function isChallenge(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

/**
 * Validates one heartbeat (§4.12 payload minus account ID and relationship version, which the
 * server derives itself — the client's relationship claim is advisory only).
 */
function validateHeartbeatInput(data) {
  if (data === null || typeof data !== 'object') return { ok: false, reason: 'INVALID_REQUEST' };
  if (!isValidInstallId(data.installationId)) return { ok: false, reason: 'INVALID_INSTALLATION' };
  if (!isProtectionState(data.state)) return { ok: false, reason: 'INVALID_STATE' };
  if (!isFreshnessState(data.freshness)) return { ok: false, reason: 'INVALID_FRESHNESS' };
  if (!Number.isInteger(data.datasetSequence) || data.datasetSequence < 0) {
    return { ok: false, reason: 'INVALID_DATASET' };
  }
  if (!Number.isInteger(data.policyGeneration) || data.policyGeneration < 0) {
    return { ok: false, reason: 'INVALID_POLICY' };
  }
  if (typeof data.appVersion !== 'string' || data.appVersion.length > MAX_APP_VERSION) {
    return { ok: false, reason: 'INVALID_APP_VERSION' };
  }
  if (data.challenge !== undefined && data.challenge !== null && !isChallenge(data.challenge)) {
    return { ok: false, reason: 'INVALID_CHALLENGE' };
  }
  if (data.pairingVersion !== undefined && data.pairingVersion !== null &&
      (typeof data.pairingVersion !== 'string' || data.pairingVersion.length > MAX_PAIRING_VERSION)) {
    return { ok: false, reason: 'INVALID_RELATIONSHIP' };
  }
  return {
    ok: true,
    heartbeat: {
      installationId: data.installationId,
      state: data.state,
      cause: data.state === 'DEGRADED' && isProtectionCause(data.cause) ? data.cause : null,
      freshness: data.freshness,
      datasetSequence: data.datasetSequence,
      policyGeneration: data.policyGeneration,
      appVersion: data.appVersion,
      pairingVersion: typeof data.pairingVersion === 'string' ? data.pairingVersion : '',
      challenge: isChallenge(data.challenge) ? data.challenge : null,
    },
  };
}

/**
 * One heartbeat's decision over the prior status row.
 *
 * The challenge is stable while beats flow (two devices on one account both echo the same
 * value) and rotates when issued after a ≥75-minute silence. A mismatch inside the window is
 * answered with the current challenge as error details so the client can recover and retry.
 *
 * @returns {{ outcome: 'ACCEPTED'|'RATE_LIMITED'|'CHALLENGE_MISMATCH', challenge: string,
 *            challengeIssuedAtMs: number, lastReceivedAtMs: number|null }}
 */
function decideHeartbeat(previous, heartbeat, nowMs) {
  if (!previous) {
    return {
      outcome: 'ACCEPTED',
      challenge: randomUUID(),
      challengeIssuedAtMs: nowMs,
      lastReceivedAtMs: nowMs,
    };
  }
  const storedChallenge = typeof previous.challenge === 'string' ? previous.challenge : null;
  const issuedAt = Number(previous.challengeIssuedAtMs) || 0;
  if (!storedChallenge || nowMs - issuedAt >= CHALLENGE_SELF_HEAL_MS) {
    // No challenge on record, or the record is older than the unknown window: issue a fresh
    // one. An honest device that fell silent this long is indistinguishable from a new one.
    return {
      outcome: 'ACCEPTED',
      challenge: randomUUID(),
      challengeIssuedAtMs: nowMs,
      lastReceivedAtMs: nowMs,
    };
  }
  if (heartbeat.challenge !== storedChallenge) {
    return {
      outcome: 'CHALLENGE_MISMATCH',
      challenge: storedChallenge,
      challengeIssuedAtMs: issuedAt,
      lastReceivedAtMs: Number(previous.lastReceivedAtMs) || null,
    };
  }
  const lastReceivedAtMs = Number(previous.lastReceivedAtMs) || 0;
  if (lastReceivedAtMs > 0 && nowMs - lastReceivedAtMs < MIN_ACCEPT_INTERVAL_MS) {
    return {
      outcome: 'RATE_LIMITED',
      challenge: storedChallenge,
      challengeIssuedAtMs: issuedAt,
      lastReceivedAtMs,
    };
  }
  return {
    outcome: 'ACCEPTED',
    challenge: storedChallenge,
    challengeIssuedAtMs: issuedAt,
    lastReceivedAtMs: nowMs,
  };
}

/**
 * The partner-visible status (§4.12/§6.5). Recomputed on every read from server time, so a
 * scheduler outage can never leave a stale "healthy" visible.
 *
 * `lastCheckInAtMs` is the latest time ANY liveness channel heard from the subject's device
 * (DMS heartbeat or signed contact) — the same fact the availability notices ride on. It is
 * additive context only: a mere check-in is not a protection report, so it never lifts the
 * state above NO_RECENT_CHECK_IN (FR-16/AR-18: silence must not read as disabling, and
 * liveness must not read as protection).
 */
function visibleProtectionStatus(consentData, statusData, nowMs, lastCheckInAtMs = 0) {
  if (!consentData || consentData.protectionSharing !== true) return null;
  const lastReceivedAtMs = statusData ? Number(statusData.lastReceivedAtMs) || 0 : 0;
  const silentForMs = lastReceivedAtMs > 0 ? Math.max(nowMs - lastReceivedAtMs, 0) : null;
  const unknown = lastReceivedAtMs <= 0 || nowMs - lastReceivedAtMs > NO_CHECK_IN_AFTER_MS;
  const checkIn = Number(lastCheckInAtMs) || 0;
  return {
    state: unknown ? NO_RECENT_CHECK_IN : statusData.state,
    freshness: statusData ? statusData.freshness : 'NONE',
    datasetSequence: statusData ? Number(statusData.datasetSequence) || 0 : 0,
    lastReceivedAtMs: lastReceivedAtMs > 0 ? lastReceivedAtMs : null,
    // Owner incident 2026-12-13: a device that just checked in read as "no recent device
    // check-in" because this entry only knew protection beats. The card uses this timestamp
    // to say the phone is alive without pretending a protection state was reported.
    lastCheckInAtMs: checkIn > 0 ? checkIn : null,
    silentForMs,
    statusComputedAtMs: nowMs,
    source: 'device_reported',
  };
}

/**
 * Partner-notification decision for one ACCEPTED heartbeat (ADR #350).
 *
 * - STOPPED: announce on the transition into STOPPED from another reported state. A first
 *   report ever is a baseline, not a transition, and repeated STOPPED beats stay silent.
 * - DEGRADED: announce once per continuous episode, only once it has lasted
 *   [DEGRADED_NOTIFY_AFTER_MS]. Continuity breaks when the previous beat was another state or
 *   arrived more than the unknown window ago (the device was silent — what happened in
 *   between is unknown, so the episode restarts).
 * - RECOVERED (ADR #355): the announced DEGRADED episode ended — the next beat reports
 *   ACTIVE. Only when the partner was actually told (degradedNotified), so a flap that never
 *   announced gets no "back to normal" notice either.
 *
 * @returns {{ notifyState: 'STOPPED'|'DEGRADED'|'RECOVERED'|null, degradedSinceMs: number|null,
 *            degradedNotified: boolean }} bookkeeping is stored on the status row.
 */
function decideProtectionNotification(previous, next, nowMs) {
  const prevState = previous && typeof previous.state === 'string' ? previous.state : null;
  const prevDegradedSince = previous ? Number(previous.degradedSinceMs) || 0 : 0;
  const prevLastReceived = previous ? Number(previous.lastReceivedAtMs) || 0 : 0;
  if (next.state === 'DEGRADED') {
    const continuous = prevState === 'DEGRADED' && prevDegradedSince > 0 && prevLastReceived > 0 &&
      nowMs - prevLastReceived <= NO_CHECK_IN_AFTER_MS;
    const degradedSinceMs = continuous ? prevDegradedSince : nowMs;
    const alreadyNotified = continuous && previous.degradedNotified === true;
    const notify = !alreadyNotified && nowMs - degradedSinceMs >= DEGRADED_NOTIFY_AFTER_MS;
    return {
      notifyState: notify ? 'DEGRADED' : null,
      degradedSinceMs,
      degradedNotified: alreadyNotified || notify,
    };
  }
  if (next.state === 'STOPPED') {
    return {
      notifyState: prevState !== null && prevState !== 'STOPPED' ? 'STOPPED' : null,
      degradedSinceMs: null,
      degradedNotified: false,
    };
  }
  if (next.state === 'ACTIVE' && previous && previous.degradedNotified === true) {
    return { notifyState: 'RECOVERED', degradedSinceMs: null, degradedNotified: false };
  }
  return { notifyState: null, degradedSinceMs: null, degradedNotified: false };
}

module.exports = {
  CHECK_IN_INTERVAL_MS,
  NO_CHECK_IN_AFTER_MS,
  CHALLENGE_SELF_HEAL_MS,
  MIN_ACCEPT_INTERVAL_MS,
  DEGRADED_NOTIFY_AFTER_MS,
  PROTECTION_STATES,
  FRESHNESS_STATES,
  PROTECTION_CAUSES,
  NO_RECENT_CHECK_IN,
  isProtectionState,
  isFreshnessState,
  isProtectionCause,
  isChallenge,
  validateHeartbeatInput,
  decideHeartbeat,
  decideProtectionNotification,
  visibleProtectionStatus,
};
