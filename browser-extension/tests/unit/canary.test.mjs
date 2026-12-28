// Step 14 unit coverage (plan §4.7, §4.8.1; Revision 2.1 §2.6, §3): enforcement canary
// challenge generation, per-family outcome classification, fetch sequence/flags, outcome
// persistence and the six-hour self-test freshness bound.
import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

globalThis.__MX_PUBLIC_CONFIG__ = {
  browserFamily: 'chromium',
  apiBaseUrl: 'https://myexodus-53804.web.app',
  datasetBaseUrl: 'https://dataset.example.test',
  canaryBaseUrl: 'https://myexodus-53804.web.app',
  datasetManifestKey: { keyId: 'test-dataset-key-1', spkiBase64: 'AA' },
  controlKey: { keyId: 'control-key-1', spkiBase64: 'AA' },
};

const {
  CANARY_CHALLENGE_BYTES,
  CANARY_QUALIFIED_BLOCK_ERROR,
  classifyCanaryOutcome,
  createCanaryChallenge,
  recordCanaryOutcome,
  runEnforcementCanary,
} = await import('../../src/core/status/canary.ts');
const { fetchCanaryUrl } = await import('../../src/core/api/client.ts');
const { ENFORCEMENT_SELF_TEST_MAX_AGE_MS } = await import('../../src/core/status/dimensions.ts');
const { applyLocalElapsedDowngrades, INITIAL_SYNC_STATE } = await import('../../src/core/sync/state.ts');
const { getDatabase } = await import('../../src/core/persistence/database.ts');
const { readStoredStatus, writeStoredStatus } = await import('../../src/core/persistence/repositories.ts');
const { INITIAL_STORED_STATUS } = await import('../../src/core/status/snapshot.ts');

function health(challenge) {
  return { ok: true, status: 200, body: challenge, errorName: null, errorMessage: null };
}

function blocked(family) {
  return {
    ok: false,
    status: 0,
    body: '',
    errorName: 'TypeError',
    errorMessage: CANARY_QUALIFIED_BLOCK_ERROR[family],
  };
}

test('classifyCanaryOutcome requires echoed health calls and the qualified blocked-fetch error', () => {
  const challenge = 'ab'.repeat(32);
  const passed = (family) =>
    classifyCanaryOutcome({ family, challenge, health1: health(challenge), probe: blocked(family), health2: health(challenge) });
  assert.equal(passed('chromium'), 'passed');
  assert.equal(passed('firefox'), 'passed');

  assert.equal(
    classifyCanaryOutcome({
      family: 'chromium',
      challenge,
      health1: health(challenge),
      probe: { ok: true, status: 200, body: 'ok', errorName: null, errorMessage: null },
      health2: health(challenge),
    }),
    'failed',
  );

  const unknown = (overrides) =>
    classifyCanaryOutcome({
      family: 'chromium',
      challenge,
      health1: health(challenge),
      probe: blocked('chromium'),
      health2: health(challenge),
      ...overrides,
    });
  assert.equal(unknown({ probe: blocked('firefox') }), 'unknown');
  assert.equal(unknown({ family: 'firefox' }), 'unknown');
  assert.equal(
    unknown({ probe: { ok: false, status: 0, body: '', errorName: 'TypeError', errorMessage: 'Load failed' } }),
    'unknown',
  );
  assert.equal(
    unknown({ probe: { ok: false, status: 0, body: '', errorName: 'AbortError', errorMessage: null } }),
    'unknown',
  );
  assert.equal(unknown({ health1: health('cd'.repeat(32)) }), 'unknown');
  assert.equal(unknown({ health1: { ...health(challenge), status: 503 } }), 'unknown');
  assert.equal(unknown({ health1: { ok: false, status: 0, body: '', errorName: 'TypeError', errorMessage: 'Failed to fetch' } }), 'unknown');
  assert.equal(unknown({ health2: { ok: false, status: 0, body: '', errorName: 'TypeError', errorMessage: 'Failed to fetch' } }), 'unknown');
});

test('createCanaryChallenge produces 256-bit hex challenges', () => {
  assert.equal(CANARY_CHALLENGE_BYTES, 32);
  assert.equal(CANARY_QUALIFIED_BLOCK_ERROR.chromium, 'Failed to fetch');
  assert.equal(CANARY_QUALIFIED_BLOCK_ERROR.firefox, 'NetworkError when attempting to fetch resource.');
  const challenge = createCanaryChallenge();
  assert.match(challenge, /^[0-9a-f]{64}$/);
  assert.notEqual(createCanaryChallenge(), challenge);
  assert.equal(
    createCanaryChallenge((bytes) => {
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = index;
    }),
    '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  );
});

test('runEnforcementCanary runs health, probe, health with the same challenge and no-store fetch flags', async () => {
  const calls = [];
  const challenge = '11'.repeat(32);
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (new URL(url).pathname === '/_mx/dnr-probe') throw new TypeError(CANARY_QUALIFIED_BLOCK_ERROR.chromium);
    return { status: 200, headers: { get: () => null }, text: async () => new URL(url).searchParams.get('challenge') };
  };
  const result = await runEnforcementCanary({
    canaryBaseUrl: 'https://myexodus-53804.web.app/',
    family: 'chromium',
    fetchImpl,
    challenge,
    nowMs: () => 1_800_000_000_000,
  });
  assert.deepEqual(result, { result: 'passed', atLocalMs: 1_800_000_000_000 });
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    ['/_mx/health', '/_mx/dnr-probe', '/_mx/health'],
  );
  for (const call of calls) {
    const parsed = new URL(call.url);
    assert.equal(parsed.origin, 'https://myexodus-53804.web.app');
    assert.equal(parsed.searchParams.get('challenge'), challenge);
    const { signal, ...init } = call.init;
    assert.deepEqual(init, { method: 'GET', headers: {}, credentials: 'omit', redirect: 'error', cache: 'no-store' });
    assert.equal(signal instanceof AbortSignal, true);
  }
});

test('runEnforcementCanary derives the outcome from the full sequence with a fresh challenge', async () => {
  const makeFetch = (probeBehavior, healthBody) => {
    const seen = [];
    const fetchImpl = async (url) => {
      const challenge = new URL(url).searchParams.get('challenge');
      seen.push(challenge);
      if (new URL(url).pathname === '/_mx/dnr-probe') return probeBehavior();
      return { status: 200, headers: { get: () => null }, text: async () => healthBody(challenge) };
    };
    return { fetchImpl, seen };
  };

  const resolved = makeFetch(async () => ({ status: 200, headers: { get: () => null }, text: async () => 'ok' }), (c) => c);
  const failed = await runEnforcementCanary({
    canaryBaseUrl: 'https://myexodus-53804.web.app',
    family: 'firefox',
    fetchImpl: resolved.fetchImpl,
    nowMs: () => 7,
  });
  assert.equal(failed.result, 'failed');
  assert.equal(failed.atLocalMs, 7);
  assert.equal(resolved.seen.length, 3);
  assert.equal(new Set(resolved.seen).size, 1);
  assert.match(resolved.seen[0], /^[0-9a-f]{64}$/);

  const mismatch = makeFetch(async () => {
    throw new TypeError(CANARY_QUALIFIED_BLOCK_ERROR.firefox);
  }, () => 'different');
  const unknown = await runEnforcementCanary({
    canaryBaseUrl: 'https://myexodus-53804.web.app',
    family: 'firefox',
    fetchImpl: mismatch.fetchImpl,
    nowMs: () => 8,
  });
  assert.equal(unknown.result, 'unknown');
});

test('fetchCanaryUrl reports response text, thrown error identity and timeouts', async () => {
  const ok = await fetchCanaryUrl({
    url: 'https://myexodus-53804.web.app/_mx/health?challenge=x',
    fetchImpl: async () => ({ status: 200, headers: { get: () => null }, text: async () => 'echo' }),
  });
  assert.deepEqual(ok, { ok: true, status: 200, body: 'echo', errorName: null, errorMessage: null });

  const thrown = await fetchCanaryUrl({
    url: 'https://myexodus-53804.web.app/_mx/dnr-probe?challenge=x',
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.deepEqual(thrown, { ok: false, status: 0, body: '', errorName: 'TypeError', errorMessage: 'Failed to fetch' });

  const timedOut = await fetchCanaryUrl({
    url: 'https://myexodus-53804.web.app/_mx/health?challenge=x',
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted by signal')));
      }),
    timeoutMs: 5,
  });
  assert.deepEqual(timedOut, { ok: false, status: 0, body: '', errorName: 'AbortError', errorMessage: null });
});

test('recordCanaryOutcome persists the result and observation time', async () => {
  globalThis.indexedDB = new IDBFactory();
  const db = await getDatabase();
  const before = { ...INITIAL_STORED_STATUS, deviceAuthorization: 'paired', policyRevision: '9' };
  await writeStoredStatus(db, before);
  await recordCanaryOutcome(db, { result: 'passed', atLocalMs: 1_800_000_000_000 });
  assert.deepEqual(await readStoredStatus(db), {
    ...before,
    enforcementSelfTest: 'passed',
    enforcementSelfTestAtMs: 1_800_000_000_000,
  });
});

test('a passed self-test expires to unknown after six hours of local elapsed time', () => {
  assert.equal(ENFORCEMENT_SELF_TEST_MAX_AGE_MS, 6 * 60 * 60 * 1000);
  const at = 1_000_000;
  const stored = {
    ...INITIAL_STORED_STATUS,
    enforcement: 'active',
    enforcementSelfTest: 'passed',
    enforcementSelfTestAtMs: at,
  };
  const boundary = applyLocalElapsedDowngrades(stored, INITIAL_SYNC_STATE, at + ENFORCEMENT_SELF_TEST_MAX_AGE_MS);
  assert.equal(boundary.enforcementSelfTest, 'passed');
  assert.equal(boundary.enforcement, 'active');

  const expired = applyLocalElapsedDowngrades(stored, INITIAL_SYNC_STATE, at + ENFORCEMENT_SELF_TEST_MAX_AGE_MS + 1);
  assert.equal(expired.enforcementSelfTest, 'unknown');
  assert.equal(expired.enforcement, 'active');

  const noTimestamp = applyLocalElapsedDowngrades(
    { ...stored, enforcementSelfTestAtMs: null },
    INITIAL_SYNC_STATE,
    at + 1,
  );
  assert.equal(noTimestamp.enforcementSelfTest, 'unknown');

  const failed = applyLocalElapsedDowngrades(
    { ...stored, enforcementSelfTest: 'failed' },
    INITIAL_SYNC_STATE,
    at + ENFORCEMENT_SELF_TEST_MAX_AGE_MS + 1,
  );
  assert.equal(failed.enforcementSelfTest, 'failed');
});
