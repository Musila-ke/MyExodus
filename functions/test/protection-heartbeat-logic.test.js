'use strict';
// Domain-intel plan FR-17 / §4.12 / §6.5 / §8.15 + §12.9: pure-logic suite for the
// protection-status heartbeat. No emulator — runs under plain `npm test`.

const { test } = require('node:test');
const assert = require('node:assert');

const {
  NO_CHECK_IN_AFTER_MS,
  MIN_ACCEPT_INTERVAL_MS,
  DEGRADED_NOTIFY_AFTER_MS,
  NO_RECENT_CHECK_IN,
  validateHeartbeatInput,
  decideHeartbeat,
  decideProtectionNotification,
  visibleProtectionStatus,
} = require('../protection-heartbeat-logic');

const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const INSTALL = 'fid-abcdefgh12';

function goodHeartbeat(overrides = {}) {
  return {
    installationId: INSTALL,
    state: 'ACTIVE',
    freshness: 'FRESH',
    datasetSequence: 2,
    policyGeneration: 7,
    appVersion: '1.1.60',
    pairingVersion: 'pair-1:0',
    ...overrides,
  };
}

test('valid heartbeat is reduced to the closed wire field set (AR-07)', () => {
  const result = validateHeartbeatInput(goodHeartbeat({
    categoryId: 3, hostname: 'example.com', blockedCount: 12, // junk is dropped, not stored
  }));
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(Object.keys(result.heartbeat).sort(), [
    'appVersion', 'cause', 'challenge', 'datasetSequence', 'freshness', 'installationId',
    'pairingVersion', 'policyGeneration', 'state',
  ]);
  // §12.9: no heartbeat reports category activity.
  for (const key of ['categoryId', 'hostname', 'blockedCount']) {
    assert.strictEqual(key in result.heartbeat, false);
  }
});

test('cause is accepted only on DEGRADED, from the closed vocabulary, never rejecting the beat', () => {
  const degraded = validateHeartbeatInput(goodHeartbeat({
    state: 'DEGRADED', cause: 'DNS_UPSTREAM_UNREACHABLE',
  }));
  assert.strictEqual(degraded.ok, true);
  assert.strictEqual(degraded.heartbeat.cause, 'DNS_UPSTREAM_UNREACHABLE');

  // STOPPED/ACTIVE carrying a cause: the cause is dropped, the beat still valid.
  const active = validateHeartbeatInput(goodHeartbeat({
    state: 'ACTIVE', cause: 'DNS_UPSTREAM_UNREACHABLE',
  }));
  assert.strictEqual(active.ok, true);
  assert.strictEqual(active.heartbeat.cause, null);

  // Unknown/free-text cause: dropped to null, never a rejection (older/newer schema skew).
  assert.strictEqual(
    validateHeartbeatInput(goodHeartbeat({ state: 'DEGRADED', cause: 'some free text' }))
      .heartbeat.cause,
    null,
  );
  assert.strictEqual(
    validateHeartbeatInput(goodHeartbeat({ state: 'DEGRADED' })).heartbeat.cause, null,
  );
  for (const cause of ['DNS_UPSTREAM_UNREACHABLE', 'PRIVATE_DNS_ACTIVE', 'DNS_LOOP_DOWN', 'FILTER_DATA']) {
    assert.strictEqual(
      validateHeartbeatInput(goodHeartbeat({ state: 'DEGRADED', cause })).heartbeat.cause, cause,
    );
  }
});

test('validation rejects malformed wires and unknown states', () => {
  const cases = [
    [{ installationId: 'bad!' }, 'INVALID_INSTALLATION'],
    [{ state: 'ON' }, 'INVALID_STATE'],
    [{ freshness: 'GEORGE' }, 'INVALID_FRESHNESS'],
    [{ datasetSequence: -1 }, 'INVALID_DATASET'],
    [{ policyGeneration: 1.5 }, 'INVALID_POLICY'],
    [{ appVersion: 'x'.repeat(41) }, 'INVALID_APP_VERSION'],
    [{ challenge: 'short' }, 'INVALID_CHALLENGE'],
    [{ pairingVersion: 'x'.repeat(513) }, 'INVALID_RELATIONSHIP'],
  ];
  for (const [overrides, reason] of cases) {
    assert.strictEqual(validateHeartbeatInput(goodHeartbeat(overrides)).reason, reason, reason);
  }
  assert.strictEqual(validateHeartbeatInput(null).reason, 'INVALID_REQUEST');
});

test('first beat is accepted with a server-issued challenge', () => {
  const decision = decideHeartbeat(null, validateHeartbeatInput(goodHeartbeat()).heartbeat, NOW);
  assert.strictEqual(decision.outcome, 'ACCEPTED');
  assert.match(decision.challenge, /^[A-Za-z0-9_-]{8,64}$/);
  assert.strictEqual(decision.challengeIssuedAtMs, NOW);
  assert.strictEqual(decision.lastReceivedAtMs, NOW);
});

test('a device echoing the stored challenge is accepted and the challenge stays stable', () => {
  const first = decideHeartbeat(null, validateHeartbeatInput(goodHeartbeat()).heartbeat, NOW);
  const previous = {
    challenge: first.challenge,
    challengeIssuedAtMs: first.challengeIssuedAtMs,
    lastReceivedAtMs: NOW,
  };
  const echo = validateHeartbeatInput(goodHeartbeat({ challenge: first.challenge })).heartbeat;
  const second = decideHeartbeat(previous, echo, NOW + 30 * 60 * 1000);
  assert.strictEqual(second.outcome, 'ACCEPTED');
  assert.strictEqual(second.challenge, first.challenge);
  // Two devices on one account share the challenge — a beat from the second one still passes.
  const otherDevice = validateHeartbeatInput(goodHeartbeat({
    installationId: 'fid-zzzzzzzz99', challenge: first.challenge,
  })).heartbeat;
  assert.strictEqual(
    decideHeartbeat(previous, otherDevice, NOW + 60 * 1000).outcome, 'ACCEPTED',
  );
});

test('mismatch inside the window is answered with the current challenge (§4.12 response)', () => {
  const previous = {
    challenge: 'current-challenge-1',
    challengeIssuedAtMs: NOW,
    lastReceivedAtMs: NOW,
  };
  const wrong = validateHeartbeatInput(goodHeartbeat({ challenge: 'stale-challenge-9' })).heartbeat;
  const decision = decideHeartbeat(previous, wrong, NOW + 60 * 1000);
  assert.strictEqual(decision.outcome, 'CHALLENGE_MISMATCH');
  assert.strictEqual(decision.challenge, 'current-challenge-1');
});

test('mismatch after 75 silent minutes self-heals with a fresh challenge', () => {
  const previous = {
    challenge: 'current-challenge-1',
    challengeIssuedAtMs: NOW,
    lastReceivedAtMs: NOW,
  };
  const wrong = validateHeartbeatInput(goodHeartbeat({ challenge: 'stale-challenge-9' })).heartbeat;
  const decision = decideHeartbeat(previous, wrong, NOW + NO_CHECK_IN_AFTER_MS + 1);
  assert.strictEqual(decision.outcome, 'ACCEPTED');
  assert.notStrictEqual(decision.challenge, 'current-challenge-1');
  assert.strictEqual(decision.lastReceivedAtMs, NOW + NO_CHECK_IN_AFTER_MS + 1);
});

test('beats faster than the abuse window are rate-limited without touching liveness', () => {
  const previous = {
    challenge: 'current-challenge-1',
    challengeIssuedAtMs: NOW,
    lastReceivedAtMs: NOW,
  };
  const echo = validateHeartbeatInput(
    goodHeartbeat({ challenge: 'current-challenge-1' }),
  ).heartbeat;
  const decision = decideHeartbeat(previous, echo, NOW + MIN_ACCEPT_INTERVAL_MS - 1);
  assert.strictEqual(decision.outcome, 'RATE_LIMITED');
  assert.strictEqual(decision.lastReceivedAtMs, NOW);
  assert.strictEqual(
    decideHeartbeat(previous, echo, NOW + MIN_ACCEPT_INTERVAL_MS).outcome, 'ACCEPTED',
  );
});

test('partner status: consent is required, and a missing check-in is unknown, not healthy', () => {
  const status = {
    state: 'ACTIVE', freshness: 'FRESH', datasetSequence: 2, lastReceivedAtMs: NOW,
  };
  assert.strictEqual(visibleProtectionStatus(null, status, NOW + 1000), null);
  assert.strictEqual(
    visibleProtectionStatus({ protectionSharing: false }, status, NOW + 1000), null,
  );

  const fresh = visibleProtectionStatus({ protectionSharing: true }, status, NOW + 1000);
  assert.strictEqual(fresh.state, 'ACTIVE');
  assert.strictEqual(fresh.source, 'device_reported');

  // A consenting device that never checked in renders as unknown, never as a default state.
  const never = visibleProtectionStatus({ protectionSharing: true }, null, NOW);
  assert.strictEqual(never.state, NO_RECENT_CHECK_IN);
  assert.strictEqual(never.freshness, 'NONE');

  // 74 minutes is still the last reported state; 76 is NO_RECENT_CHECK_IN (§4.12).
  const at74 = visibleProtectionStatus(
    { protectionSharing: true }, status, NOW + 74 * 60 * 1000,
  );
  assert.strictEqual(at74.state, 'ACTIVE');
  const at76 = visibleProtectionStatus(
    { protectionSharing: true }, status, NOW + 76 * 60 * 1000,
  );
  assert.strictEqual(at76.state, NO_RECENT_CHECK_IN);
  assert.strictEqual(at76.lastReceivedAtMs, NOW);
});

test('a live check-in surfaces additively without lifting the unknown state', () => {
  // Owner incident 2026-12-13: the phone checked in (liveness channel) while no protection
  // beat had ever arrived — the entry must carry the check-in time, but the state stays
  // unknown because liveness is not a protection report (FR-16/AR-18).
  const consent = { protectionSharing: true };
  const checkedIn = visibleProtectionStatus(consent, null, NOW, NOW - 60 * 1000);
  assert.strictEqual(checkedIn.state, NO_RECENT_CHECK_IN);
  assert.strictEqual(checkedIn.lastCheckInAtMs, NOW - 60 * 1000);
  assert.strictEqual(checkedIn.lastReceivedAtMs, null);

  // No check-in row ever seen: the field stays null, nothing is invented.
  assert.strictEqual(visibleProtectionStatus(consent, null, NOW).lastCheckInAtMs, null);

  // Consent off hides the entry entirely, so the check-in never leaks.
  assert.strictEqual(
    visibleProtectionStatus({ protectionSharing: false }, null, NOW, NOW), null,
  );

  // A fresh protection beat still decides the state; the check-in rides along as context.
  const fresh = visibleProtectionStatus(
    consent,
    { state: 'ACTIVE', freshness: 'FRESH', datasetSequence: 2, lastReceivedAtMs: NOW },
    NOW + 1000,
    NOW,
  );
  assert.strictEqual(fresh.state, 'ACTIVE');
  assert.strictEqual(fresh.lastCheckInAtMs, NOW);
});

test('a stale degraded report stays degraded until the 75-minute window, then unknown', () => {
  const status = {
    state: 'DEGRADED', freshness: 'STALE', datasetSequence: 2, lastReceivedAtMs: NOW,
  };
  const fresh = visibleProtectionStatus({ protectionSharing: true }, status, NOW + 60 * 1000);
  assert.strictEqual(fresh.state, 'DEGRADED');
  assert.strictEqual(fresh.freshness, 'STALE');
  // §4.12: the visible state is never an accusation, only the device's own report or unknown.
  assert.strictEqual(
    visibleProtectionStatus(
      { protectionSharing: true }, status, NOW + NO_CHECK_IN_AFTER_MS + 1000,
    ).state,
    NO_RECENT_CHECK_IN,
  );
});

// ---------------------------------------------------------------------------------------
// ADR #350 partner notification decisions.

function statusRow(overrides = {}) {
  return {
    state: 'ACTIVE', freshness: 'FRESH', datasetSequence: 2, lastReceivedAtMs: NOW,
    degradedSinceMs: null, degradedNotified: false, ...overrides,
  };
}

test('protection notification: STOPPED announces once on the transition, never on a baseline', () => {
  // A first report ever is a baseline, not a transition.
  assert.strictEqual(
    decideProtectionNotification(null, { state: 'STOPPED' }, NOW).notifyState, null,
  );
  // Repeated STOPPED beats stay silent.
  assert.strictEqual(
    decideProtectionNotification(
      statusRow({ state: 'STOPPED' }), { state: 'STOPPED' }, NOW + 60_000,
    ).notifyState,
    null,
  );
  // A real transition announces.
  assert.strictEqual(
    decideProtectionNotification(
      statusRow({ state: 'ACTIVE' }), { state: 'STOPPED' }, NOW + 60_000,
    ).notifyState,
    'STOPPED',
  );
  assert.strictEqual(
    decideProtectionNotification(
      statusRow({ state: 'DEGRADED', degradedSinceMs: NOW }), { state: 'STOPPED' }, NOW + 60_000,
    ).notifyState,
    'STOPPED',
  );
  // Leaving STOPPED clears the degradation bookkeeping.
  assert.deepStrictEqual(
    decideProtectionNotification(statusRow({ state: 'STOPPED' }), { state: 'ACTIVE' }, NOW + 60_000),
    { notifyState: null, degradedSinceMs: null, degradedNotified: false },
  );
});

test('protection notification: DEGRADED announces once after the continuous debounce', () => {
  const first = decideProtectionNotification(statusRow(), { state: 'DEGRADED' }, NOW);
  assert.strictEqual(first.notifyState, null);
  assert.strictEqual(first.degradedSinceMs, NOW);
  assert.strictEqual(first.degradedNotified, false);

  const tenMin = NOW + 10 * 60 * 1000;
  const stillEarly = decideProtectionNotification(
    statusRow({ state: 'DEGRADED', degradedSinceMs: NOW, lastReceivedAtMs: NOW }),
    { state: 'DEGRADED' },
    tenMin,
  );
  assert.strictEqual(stillEarly.notifyState, null);
  assert.strictEqual(stillEarly.degradedSinceMs, NOW);
  assert.strictEqual(stillEarly.degradedNotified, false);

  const atThreshold = NOW + DEGRADED_NOTIFY_AFTER_MS;
  const announce = decideProtectionNotification(
    statusRow({ state: 'DEGRADED', degradedSinceMs: NOW, lastReceivedAtMs: tenMin }),
    { state: 'DEGRADED' },
    atThreshold,
  );
  assert.strictEqual(announce.notifyState, 'DEGRADED');
  assert.strictEqual(announce.degradedSinceMs, NOW);
  assert.strictEqual(announce.degradedNotified, true);

  // Once per episode.
  const repeat = decideProtectionNotification(
    statusRow({
      state: 'DEGRADED', degradedSinceMs: NOW, degradedNotified: true, lastReceivedAtMs: atThreshold,
    }),
    { state: 'DEGRADED' },
    atThreshold + 30 * 60 * 1000,
  );
  assert.strictEqual(repeat.notifyState, null);
  assert.strictEqual(repeat.degradedNotified, true);
});

test('protection notification: a flapping device never accumulates a DEGRADED episode', () => {
  // DEGRADED -> ACTIVE clears the episode; the next DEGRADED starts a fresh clock.
  const cleared = decideProtectionNotification(
    statusRow({ state: 'DEGRADED', degradedSinceMs: NOW, lastReceivedAtMs: NOW }),
    { state: 'ACTIVE' },
    NOW + 60_000,
  );
  assert.deepStrictEqual(
    cleared, { notifyState: null, degradedSinceMs: null, degradedNotified: false },
  );
  const restarted = decideProtectionNotification(
    statusRow({ state: 'ACTIVE', lastReceivedAtMs: NOW + 60_000 }),
    { state: 'DEGRADED' },
    NOW + 120_000,
  );
  assert.strictEqual(restarted.notifyState, null);
  assert.strictEqual(restarted.degradedSinceMs, NOW + 120_000);
  // The old episode stamp is gone, so one minute of the new episode announces nothing.
  const young = decideProtectionNotification(
    statusRow({
      state: 'DEGRADED', degradedSinceMs: NOW + 120_000, lastReceivedAtMs: NOW + 120_000,
    }),
    { state: 'DEGRADED' },
    NOW + 180_000,
  );
  assert.strictEqual(young.notifyState, null);
  assert.strictEqual(young.degradedSinceMs, NOW + 120_000);
});

test('protection notification: silence past the unknown window restarts a DEGRADED episode', () => {
  const restarted = decideProtectionNotification(
    statusRow({ state: 'DEGRADED', degradedSinceMs: NOW, lastReceivedAtMs: NOW }),
    { state: 'DEGRADED' },
    NOW + NO_CHECK_IN_AFTER_MS + 1000,
  );
  assert.strictEqual(restarted.notifyState, null);
  assert.strictEqual(restarted.degradedSinceMs, NOW + NO_CHECK_IN_AFTER_MS + 1000);
  assert.strictEqual(restarted.degradedNotified, false);
});

test('protection notification: RECOVERED announces once when an announced DEGRADED episode ends', () => {
  const notified = statusRow({
    state: 'DEGRADED', degradedSinceMs: NOW, degradedNotified: true, lastReceivedAtMs: NOW,
  });
  const recovered = decideProtectionNotification(
    notified, { state: 'ACTIVE' }, NOW + 60_000,
  );
  assert.deepStrictEqual(recovered, {
    notifyState: 'RECOVERED', degradedSinceMs: null, degradedNotified: false,
  });

  // The bookkeeping is cleared, so a repeated ACTIVE beat stays silent.
  const next = decideProtectionNotification(
    statusRow({ state: 'ACTIVE', lastReceivedAtMs: NOW + 60_000 }),
    { state: 'ACTIVE' },
    NOW + 120_000,
  );
  assert.strictEqual(next.notifyState, null);

  // A DEGRADED episode that never announced (flap under the debounce) gets no recovery.
  const unannounced = decideProtectionNotification(
    statusRow({
      state: 'DEGRADED', degradedSinceMs: NOW + 60_000, degradedNotified: false,
      lastReceivedAtMs: NOW + 60_000,
    }),
    { state: 'ACTIVE' },
    NOW + 120_000,
  );
  assert.strictEqual(unannounced.notifyState, null);

  // A recovery beat after a silence gap still closes the announced episode.
  const afterSilence = decideProtectionNotification(
    statusRow({
      state: 'DEGRADED', degradedSinceMs: NOW, degradedNotified: true, lastReceivedAtMs: NOW,
    }),
    { state: 'ACTIVE' },
    NOW + NO_CHECK_IN_AFTER_MS + 60_000,
  );
  assert.strictEqual(afterSilence.notifyState, 'RECOVERED');

  // STOPPED in between is its own transition — no RECOVERED for a stopped device.
  assert.strictEqual(
    decideProtectionNotification(notified, { state: 'STOPPED' }, NOW + 60_000).notifyState,
    'STOPPED',
  );
});
