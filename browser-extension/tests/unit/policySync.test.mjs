// Step 11 unit coverage (plan §4.6, §4.7, §8.11, §9): sync retry backoff, durable sync
// state parsing, local-elapsed freshness/presence downgrades and VPS server-time proof
// verification against the pinned control key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  computeRetryDelayMs,
  SYNC_RETRY_BASE_MS,
  SYNC_RETRY_CAP_MS,
} from '../../src/core/sync/retry.ts';
import {
  applyLocalElapsedDowngrades,
  FRESHNESS_LEASE_MS,
  INITIAL_SYNC_STATE,
  parseSyncState,
  PRESENCE_SILENCE_MS,
} from '../../src/core/sync/state.ts';
import { verifyServerTimeProof } from '../../src/core/api/timeProof.ts';
import { INITIAL_STORED_STATUS } from '../../src/core/status/snapshot.ts';

const require = createRequire(import.meta.url);
const nodeCrypto = require('node:crypto');
const serverProtocol = require('../../../functions/browser-extension/protocol.js');

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const REQUEST_ID = '22222222-3333-4444-8555-666666666666';
const NOW = Date.UTC(2026, 11, 28, 9, 0, 0);

const control = (() => {
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    keyId: 'control-key-1',
    privateKey,
    point: Buffer.from(der).subarray(-65),
    pinned: { keyId: 'control-key-1', spkiBase64: Buffer.from(der).toString('base64') },
  };
})();

test('retry backoff is exponential with jitter starting at 2 s and capped at 6 h', () => {
  assert.equal(SYNC_RETRY_BASE_MS, 2000);
  assert.equal(SYNC_RETRY_CAP_MS, 6 * 60 * 60 * 1000);
  const mid = () => 0.5;
  assert.equal(computeRetryDelayMs(1, null, mid), 1500);
  assert.equal(computeRetryDelayMs(2, null, mid), 3000);
  assert.equal(computeRetryDelayMs(3, null, mid), 6000);
  assert.equal(computeRetryDelayMs(1, null, () => 0), 1000);
  assert.equal(computeRetryDelayMs(1, null, () => 0.999999), 2000);
  // Out-of-range attempts and random values fall back to the first attempt / midpoint.
  assert.equal(computeRetryDelayMs(0, null, mid), 1500);
  assert.equal(computeRetryDelayMs(Number.NaN, null, mid), 1500);
  assert.equal(computeRetryDelayMs(1.5, null, mid), 1500);
  assert.equal(computeRetryDelayMs(1, null, () => 1), 1500);
  // The cap holds even at absurd attempt counts.
  assert.equal(computeRetryDelayMs(40, null, () => 0), SYNC_RETRY_CAP_MS / 2);
  assert.ok(computeRetryDelayMs(40, null, () => 0.999999) <= SYNC_RETRY_CAP_MS);
  assert.ok(computeRetryDelayMs(1000, null, () => 0.999999) <= SYNC_RETRY_CAP_MS);
});

test('Retry-After raises the floor inside the same 6 h cap', () => {
  assert.equal(computeRetryDelayMs(1, 30, () => 0), 30_000);
  assert.equal(computeRetryDelayMs(1, 30, () => 0.5), 30_000);
  assert.equal(computeRetryDelayMs(5, 2, () => 0.5), 24_000);
  assert.equal(computeRetryDelayMs(2, 100_000, () => 0.5), SYNC_RETRY_CAP_MS);
  assert.equal(computeRetryDelayMs(2, -5, () => 0.5), 3000);
  assert.equal(computeRetryDelayMs(2, 1.5, () => 0.5), 3000);
});

test('parseSyncState keeps only well-formed anchors, retry and drift fields', () => {
  assert.deepEqual(parseSyncState(null), INITIAL_SYNC_STATE);
  assert.deepEqual(parseSyncState('x'), INITIAL_SYNC_STATE);
  assert.deepEqual(parseSyncState([]), INITIAL_SYNC_STATE);
  assert.deepEqual(
    parseSyncState({
      lastServerTimeMs: -1,
      lastSyncLocalMs: 1.5,
      lastManifestCheckLocalMs: '9',
      retry: { attempt: 0, nextRetryAtMs: 10 },
      driftDetected: 'true',
    }),
    INITIAL_SYNC_STATE,
  );
  assert.deepEqual(
    parseSyncState({ retry: { attempt: 1, nextRetryAtMs: -1 } }),
    INITIAL_SYNC_STATE,
  );
  const valid = {
    lastServerTimeMs: 10,
    lastSyncLocalMs: 20,
    lastManifestCheckLocalMs: 30,
    retry: { attempt: 2, nextRetryAtMs: 40 },
    driftDetected: true,
  };
  assert.deepEqual(parseSyncState(valid), valid);
});

function storedStatus(overrides = {}) {
  return {
    ...INITIAL_STORED_STATUS,
    deviceAuthorization: 'paired',
    enforcement: 'active',
    policyFreshness: 'current',
    datasetFreshness: 'current',
    presence: 'active_recently_seen',
    ...overrides,
  };
}

test('local elapsed downgrades use strict thresholds and never upgrade freshness', () => {
  const now = 1_800_000_000_000;
  assert.equal(PRESENCE_SILENCE_MS, 90 * 60 * 1000);
  assert.equal(FRESHNESS_LEASE_MS, 24 * 60 * 60 * 1000);
  const status = storedStatus();
  const atBoundary = { ...INITIAL_SYNC_STATE, lastSyncLocalMs: now - PRESENCE_SILENCE_MS, lastManifestCheckLocalMs: now - FRESHNESS_LEASE_MS };
  const boundary = applyLocalElapsedDowngrades(status, atBoundary, now);
  assert.equal(boundary.presence, 'active_recently_seen');
  assert.equal(boundary.policyFreshness, 'current');
  assert.equal(boundary.datasetFreshness, 'current');

  const past = applyLocalElapsedDowngrades(
    status,
    {
      ...INITIAL_SYNC_STATE,
      lastSyncLocalMs: now - FRESHNESS_LEASE_MS - 1,
      lastManifestCheckLocalMs: now - FRESHNESS_LEASE_MS - 1,
    },
    now,
  );
  assert.equal(past.presence, 'not_recently_connected');
  assert.equal(past.policyFreshness, 'stale');
  assert.equal(past.datasetFreshness, 'stale');

  const policyOnly = applyLocalElapsedDowngrades(
    status,
    { ...INITIAL_SYNC_STATE, lastSyncLocalMs: now - FRESHNESS_LEASE_MS - 1 },
    now,
  );
  assert.equal(policyOnly.policyFreshness, 'stale');
  assert.equal(policyOnly.datasetFreshness, 'current');

  const datasetOnly = applyLocalElapsedDowngrades(
    status,
    { ...INITIAL_SYNC_STATE, lastManifestCheckLocalMs: now - FRESHNESS_LEASE_MS - 1 },
    now,
  );
  assert.equal(datasetOnly.policyFreshness, 'current');
  assert.equal(datasetOnly.datasetFreshness, 'stale');

  const neverUpgrades = applyLocalElapsedDowngrades(
    storedStatus({ presence: 'not_recently_connected', policyFreshness: 'stale', datasetFreshness: 'update_available' }),
    { ...INITIAL_SYNC_STATE },
    now,
  );
  assert.equal(neverUpgrades.presence, 'not_recently_connected');
  assert.equal(neverUpgrades.policyFreshness, 'stale');
  assert.equal(neverUpgrades.datasetFreshness, 'update_available');

  const noAnchors = applyLocalElapsedDowngrades(status, { ...INITIAL_SYNC_STATE }, now);
  assert.equal(noAnchors.presence, 'active_recently_seen');
  assert.equal(noAnchors.policyFreshness, 'current');
  assert.equal(noAnchors.datasetFreshness, 'current');

  assert.deepEqual(applyLocalElapsedDowngrades(null, { ...INITIAL_SYNC_STATE }, now), INITIAL_STORED_STATUS);
});

test('a VPS-signed time proof verifies only for its exact bindings and pinned key', async () => {
  const proof = serverProtocol.buildTimeProof({
    controlKey: control,
    deviceId: DEVICE_ID,
    requestId: REQUEST_ID,
    serverTimeMs: NOW,
  });
  const expected = { deviceId: DEVICE_ID, requestId: REQUEST_ID, serverTimeMs: NOW };
  assert.equal(await verifyServerTimeProof(proof, control.pinned, expected), true);
  assert.equal(
    await verifyServerTimeProof(
      { ...proof, deviceId: '33333333-3333-4333-8333-333333333333' },
      control.pinned,
      expected,
    ),
    false,
  );
  assert.equal(
    await verifyServerTimeProof(
      { ...proof, requestId: '44444444-3333-4444-8444-444444444444' },
      control.pinned,
      expected,
    ),
    false,
  );
  assert.equal(
    await verifyServerTimeProof({ ...proof, serverTimeMs: NOW + 1 }, control.pinned, expected),
    false,
  );
  assert.equal(
    await verifyServerTimeProof({ ...proof, controlKeyId: 'control-key-2' }, control.pinned, expected),
    false,
  );
  const tampered = `${proof.signature.slice(0, -2)}${proof.signature.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.equal(await verifyServerTimeProof({ ...proof, signature: tampered }, control.pinned, expected), false);
  assert.equal(await verifyServerTimeProof({ ...proof, signature: 'not-base64url!' }, control.pinned, expected), false);

  const other = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const otherPinned = {
    keyId: 'control-key-1',
    spkiBase64: other.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
  assert.equal(await verifyServerTimeProof(proof, otherPinned, expected), false);
  const foreign = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const foreignProof = serverProtocol.buildTimeProof({
    controlKey: {
      keyId: 'control-key-1',
      privateKey: foreign.privateKey,
      point: Buffer.from(foreign.publicKey.export({ type: 'spki', format: 'der' })).subarray(-65),
    },
    deviceId: DEVICE_ID,
    requestId: REQUEST_ID,
    serverTimeMs: NOW,
  });
  assert.equal(await verifyServerTimeProof(foreignProof, control.pinned, expected), false);
});
