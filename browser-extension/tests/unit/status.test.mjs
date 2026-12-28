// Step 5 unit coverage (plan §4.7, §8.11; Revision 2.1 §2.6):
// deriveSummary over the full dimension cross-product, host-access consequences,
// permission-health classification and stored-status sanitisation/snapshot composition.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyHostAccessConsequences,
  DATASET_FRESHNESS_VALUES,
  DEVICE_AUTHORIZATION_VALUES,
  ENFORCEMENT_SELF_TEST_VALUES,
  ENFORCEMENT_VALUES,
  HOST_ACCESS_VALUES,
  POLICY_FRESHNESS_VALUES,
  PRIVATE_WINDOW_COVERAGE_VALUES,
  privateWindowCoverageFromAccess,
  TELEMETRY_VALUES,
} from '../../src/core/status/dimensions.ts';
import { deriveSummary } from '../../src/core/status/deriveSummary.ts';
import { classifyHostAccess, readHostAccess, readPrivateWindowAccess } from '../../src/core/status/permissionHealth.ts';
import {
  composeStatusSnapshot,
  INITIAL_STORED_STATUS,
  parsePendingUnpair,
  sanitizeStoredStatus,
} from '../../src/core/status/snapshot.ts';

const BLOCK_PAGE_VALUES = ['redirect_available', 'unavailable'];

function expectedSummary(d) {
  const protectedNow =
    d.hostAccess === 'all_sites' &&
    d.blockPage === 'redirect_available' &&
    d.deviceAuthorization === 'paired' &&
    d.enforcement === 'active' &&
    d.enforcementSelfTest === 'passed' &&
    d.datasetFreshness === 'current' &&
    d.policyFreshness === 'current' &&
    d.privateWindowCoverage === 'covered';
  if (protectedNow) return 'protected';
  const definiteFailure =
    d.hostAccess !== 'all_sites' ||
    d.blockPage !== 'redirect_available' ||
    d.deviceAuthorization !== 'paired' ||
    d.enforcement === 'unavailable' ||
    d.enforcement === 'partial' ||
    d.enforcementSelfTest === 'failed' ||
    d.privateWindowCoverage === 'not_covered' ||
    d.datasetFreshness === 'update_available' ||
    d.datasetFreshness === 'stale' ||
    d.datasetFreshness === 'invalid' ||
    d.policyFreshness === 'stale';
  return definiteFailure ? 'not_protecting' : 'unknown';
}

test('deriveSummary matches the rule table over every dimension combination', () => {
  const seen = new Set();
  let combos = 0;
  for (const hostAccess of HOST_ACCESS_VALUES) {
    for (const blockPage of BLOCK_PAGE_VALUES) {
      for (const deviceAuthorization of DEVICE_AUTHORIZATION_VALUES) {
        for (const enforcement of ENFORCEMENT_VALUES) {
          for (const enforcementSelfTest of ENFORCEMENT_SELF_TEST_VALUES) {
            for (const datasetFreshness of DATASET_FRESHNESS_VALUES) {
              for (const policyFreshness of POLICY_FRESHNESS_VALUES) {
                for (const telemetry of TELEMETRY_VALUES) {
                  for (const privateWindowCoverage of PRIVATE_WINDOW_COVERAGE_VALUES) {
                    const dimensions = {
                      hostAccess,
                      blockPage,
                      deviceAuthorization,
                      enforcement,
                      enforcementSelfTest,
                      datasetFreshness,
                      policyFreshness,
                      telemetry,
                      privateWindowCoverage,
                    };
                    const actual = deriveSummary(dimensions);
                    const expected = expectedSummary(dimensions);
                    assert.equal(actual, expected, JSON.stringify(dimensions));
                    seen.add(actual);
                    combos += 1;
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(combos, 86400);
  assert.deepEqual([...seen].sort(), ['not_protecting', 'protected', 'unknown']);
});

test('telemetry never changes the derived summary', () => {
  const base = {
    hostAccess: 'all_sites',
    blockPage: 'redirect_available',
    deviceAuthorization: 'paired',
    enforcement: 'active',
    enforcementSelfTest: 'passed',
    datasetFreshness: 'current',
    policyFreshness: 'current',
    privateWindowCoverage: 'covered',
  };
  for (const telemetry of TELEMETRY_VALUES) {
    assert.equal(deriveSummary({ ...base, telemetry }), 'protected');
  }
});

test('private-window coverage: not_covered is a definite failure and unknown never protects', () => {
  const healthy = {
    hostAccess: 'all_sites',
    blockPage: 'redirect_available',
    deviceAuthorization: 'paired',
    enforcement: 'active',
    enforcementSelfTest: 'passed',
    datasetFreshness: 'current',
    policyFreshness: 'current',
    telemetry: 'enabled_healthy',
    privateWindowCoverage: 'covered',
  };
  assert.equal(deriveSummary(healthy), 'protected');
  assert.equal(deriveSummary({ ...healthy, privateWindowCoverage: 'not_covered' }), 'not_protecting');
  assert.equal(deriveSummary({ ...healthy, privateWindowCoverage: 'unknown' }), 'unknown');
});

test('privateWindowCoverageFromAccess maps the browser toggle to the coverage dimension', () => {
  assert.equal(privateWindowCoverageFromAccess(true), 'covered');
  assert.equal(privateWindowCoverageFromAccess(false), 'not_covered');
  assert.equal(privateWindowCoverageFromAccess(null), 'unknown');
});

test('readPrivateWindowAccess reads isAllowedIncognitoAccess and degrades to null', async () => {
  assert.equal(await readPrivateWindowAccess({ extension: { isAllowedIncognitoAccess: async () => true } }), true);
  assert.equal(await readPrivateWindowAccess({ extension: { isAllowedIncognitoAccess: () => false } }), false);
  assert.equal(await readPrivateWindowAccess({}), null);
  assert.equal(
    await readPrivateWindowAccess({ extension: { isAllowedIncognitoAccess: async () => { throw new Error('x'); } } }),
    null,
  );
});

test('applyHostAccessConsequences forces blockPage and enforcement unavailable without all_sites', () => {
  const healthy = {
    hostAccess: 'all_sites',
    blockPage: 'redirect_available',
    deviceAuthorization: 'paired',
    enforcement: 'active',
    enforcementSelfTest: 'passed',
    datasetFreshness: 'current',
    policyFreshness: 'current',
    telemetry: 'enabled_healthy',
    privateWindowCoverage: 'covered',
  };
  assert.deepEqual(applyHostAccessConsequences(healthy), healthy);
  for (const hostAccess of ['restricted', 'missing', 'unknown']) {
    const result = applyHostAccessConsequences({ ...healthy, hostAccess });
    assert.equal(result.hostAccess, hostAccess);
    assert.equal(result.blockPage, 'unavailable');
    assert.equal(result.enforcement, 'unavailable');
    assert.equal(result.deviceAuthorization, 'paired');
    assert.equal(result.enforcementSelfTest, 'passed');
    assert.equal(deriveSummary(result), 'not_protecting');
  }
});

test('classifyHostAccess maps permission snapshots to host-access dimensions', () => {
  const requiredOrigins = ['https://myexodus-53804.web.app/*'];
  assert.equal(classifyHostAccess({ containsAllUrls: null, grantedOrigins: [], requiredOrigins }), 'unknown');
  assert.equal(classifyHostAccess({ containsAllUrls: false, grantedOrigins: null, requiredOrigins }), 'unknown');
  assert.equal(classifyHostAccess({ containsAllUrls: true, grantedOrigins: [], requiredOrigins }), 'all_sites');
  assert.equal(classifyHostAccess({ containsAllUrls: false, grantedOrigins: [...requiredOrigins], requiredOrigins }), 'missing');
  assert.equal(
    classifyHostAccess({ containsAllUrls: false, grantedOrigins: [...requiredOrigins, 'https://example.org/*'], requiredOrigins }),
    'restricted',
  );
});

test('readHostAccess handles API failures and partial grants', async () => {
  const requiredOrigins = ['https://myexodus-53804.web.app/*'];
  const fake = (contains, getAll) => ({ contains, getAll });

  assert.equal(await readHostAccess(fake(async () => { throw new Error('x'); }, async () => ({ origins: [] })), requiredOrigins), 'unknown');
  assert.equal(await readHostAccess(fake(async () => true, async () => ({ origins: [] })), requiredOrigins), 'all_sites');
  assert.equal(await readHostAccess(fake(async () => false, async () => { throw new Error('x'); }), requiredOrigins), 'unknown');
  assert.equal(await readHostAccess(fake(async () => false, async () => ({ origins: requiredOrigins })), requiredOrigins), 'missing');
  assert.equal(await readHostAccess(fake(async () => false, async () => ({})), requiredOrigins), 'missing');
  assert.equal(
    await readHostAccess(fake(async () => false, async () => ({ origins: [...requiredOrigins, 'https://example.org/*'] })), requiredOrigins),
    'restricted',
  );
});

test('sanitizeStoredStatus falls back to initial values field-wise', () => {
  assert.deepEqual(sanitizeStoredStatus(null), { ...INITIAL_STORED_STATUS });
  assert.deepEqual(sanitizeStoredStatus([]), { ...INITIAL_STORED_STATUS });
  assert.deepEqual(sanitizeStoredStatus('junk'), { ...INITIAL_STORED_STATUS });
  assert.notEqual(sanitizeStoredStatus(null), INITIAL_STORED_STATUS);

  const full = {
    enforcement: 'active',
    policyFreshness: 'current',
    deviceAuthorization: 'paired',
    enforcementSelfTest: 'passed',
    enforcementSelfTestAtMs: 1_800_000_000_000,
    datasetFreshness: 'current',
    telemetry: 'enabled_healthy',
    presence: 'active_recently_seen',
    policyRevision: '42',
    datasetVersion: '7',
    lastSyncAtServerMs: 0,
    categoryToggles: { adult: true, gambling: false, social: true },
    unknownExtra: 'ignored',
  };
  assert.deepEqual(sanitizeStoredStatus(full), {
    enforcement: 'active',
    policyFreshness: 'current',
    deviceAuthorization: 'paired',
    enforcementSelfTest: 'passed',
    enforcementSelfTestAtMs: 1_800_000_000_000,
    datasetFreshness: 'current',
    telemetry: 'enabled_healthy',
    presence: 'active_recently_seen',
    policyRevision: '42',
    datasetVersion: '7',
    lastSyncAtServerMs: 0,
    categoryToggles: { adult: true, gambling: false, social: true },
  });

  const corrupted = {
    enforcement: 'bogus',
    policyFreshness: 7,
    deviceAuthorization: 'paired',
    enforcementSelfTest: 'maybe',
    datasetFreshness: null,
    telemetry: 'partial',
    presence: 'online',
    policyRevision: '',
    datasetVersion: 12,
    lastSyncAtServerMs: Number.NaN,
    categoryToggles: { adult: true, gambling: 'no', social: false },
  };
  assert.deepEqual(sanitizeStoredStatus(corrupted), {
    ...INITIAL_STORED_STATUS,
    deviceAuthorization: 'paired',
  });

  assert.equal(sanitizeStoredStatus({ categoryToggles: [true, false, true] }).categoryToggles, null);
  assert.equal(sanitizeStoredStatus({ lastSyncAtServerMs: Number.POSITIVE_INFINITY }).lastSyncAtServerMs, null);
  assert.equal(sanitizeStoredStatus({ lastSyncAtServerMs: '123' }).lastSyncAtServerMs, null);
  assert.deepEqual(
    sanitizeStoredStatus({ categoryToggles: { adult: false, gambling: true, social: false, extra: true } }).categoryToggles,
    { adult: false, gambling: true, social: false },
  );
  assert.equal(sanitizeStoredStatus({ enforcementSelfTestAtMs: -1 }).enforcementSelfTestAtMs, null);
  assert.equal(sanitizeStoredStatus({ enforcementSelfTestAtMs: Number.NaN }).enforcementSelfTestAtMs, null);
  assert.equal(sanitizeStoredStatus({ enforcementSelfTestAtMs: Number.POSITIVE_INFINITY }).enforcementSelfTestAtMs, null);
  assert.equal(sanitizeStoredStatus({ enforcementSelfTestAtMs: '123' }).enforcementSelfTestAtMs, null);
  assert.equal(sanitizeStoredStatus({ enforcementSelfTestAtMs: 0 }).enforcementSelfTestAtMs, 0);
});

test('parsePendingUnpair keeps only well-formed pending requests', () => {
  const valid = { requestId: '11111111-2222-4333-8444-555555555555', requestedAtLocalMs: 1_800_000_000_000 };
  assert.deepEqual(parsePendingUnpair(valid), valid);
  assert.equal(parsePendingUnpair(null), null);
  assert.equal(parsePendingUnpair([]), null);
  assert.equal(parsePendingUnpair('junk'), null);
  assert.equal(parsePendingUnpair({ ...valid, requestId: '' }), null);
  assert.equal(parsePendingUnpair({ ...valid, requestId: 7 }), null);
  assert.equal(parsePendingUnpair({ ...valid, requestedAtLocalMs: '100' }), null);
  assert.equal(parsePendingUnpair({ ...valid, requestedAtLocalMs: Number.NaN }), null);
  assert.equal(parsePendingUnpair({ ...valid, requestedAtLocalMs: -1 }), null);
});

test('composeStatusSnapshot maps self-test outcomes onto the reported enforcement dimension', () => {
  const base = {
    ...INITIAL_STORED_STATUS,
    enforcement: 'active',
    policyFreshness: 'current',
    deviceAuthorization: 'paired',
    datasetFreshness: 'current',
    policyRevision: '42',
  };
  const compose = (overrides) =>
    composeStatusSnapshot({
      stored: { ...base, ...overrides },
      hostAccess: 'all_sites',
      browserFamily: 'chromium',
      extensionVersion: '0.1.0',
      privateWindowAccessEnabled: true,
    });

  const passed = compose({ enforcementSelfTest: 'passed' });
  assert.equal(passed.dimensions.enforcement, 'active');
  assert.equal(passed.summary, 'protected');

  const failed = compose({ enforcementSelfTest: 'failed' });
  assert.equal(failed.dimensions.enforcement, 'unavailable');
  assert.equal(failed.dimensions.enforcementSelfTest, 'failed');
  assert.equal(failed.dimensions.blockPage, 'redirect_available');
  assert.equal(failed.summary, 'not_protecting');

  const unknown = compose({ enforcementSelfTest: 'unknown' });
  assert.equal(unknown.dimensions.enforcement, 'unknown');
  assert.equal(unknown.dimensions.enforcementSelfTest, 'unknown');
  assert.equal(unknown.summary, 'unknown');

  const partialFailed = compose({ enforcement: 'partial', enforcementSelfTest: 'failed' });
  assert.equal(partialFailed.dimensions.enforcement, 'unavailable');
  assert.equal(partialFailed.summary, 'not_protecting');

  assert.equal(base.enforcement, 'active');
});

test('composeStatusSnapshot carries pending unpair and private-window access state', () => {
  const stored = { ...INITIAL_STORED_STATUS, deviceAuthorization: 'paired' };
  const base = { stored, hostAccess: 'all_sites', browserFamily: 'chromium', extensionVersion: '0.1.0' };
  const defaults = composeStatusSnapshot(base);
  assert.equal(defaults.pendingUnpair, null);
  assert.equal(defaults.privateWindowAccessEnabled, null);
  assert.equal(defaults.dimensions.privateWindowCoverage, 'unknown');

  const pendingUnpair = { requestId: 'req-1', requestedAtLocalMs: 1_800_000_000_000 };
  assert.deepEqual(
    composeStatusSnapshot({ ...base, pendingUnpair, privateWindowAccessEnabled: true }).pendingUnpair,
    pendingUnpair,
  );
  const covered = composeStatusSnapshot({ ...base, privateWindowAccessEnabled: true });
  assert.equal(covered.privateWindowAccessEnabled, true);
  assert.equal(covered.dimensions.privateWindowCoverage, 'covered');
  const notCovered = composeStatusSnapshot({ ...base, privateWindowAccessEnabled: false });
  assert.equal(notCovered.privateWindowAccessEnabled, false);
  assert.equal(notCovered.dimensions.privateWindowCoverage, 'not_covered');
});

test('composeStatusSnapshot derives blockPage from live host access', () => {
  const healthyStored = {
    ...INITIAL_STORED_STATUS,
    enforcement: 'active',
    policyFreshness: 'current',
    deviceAuthorization: 'paired',
    enforcementSelfTest: 'passed',
    datasetFreshness: 'current',
    telemetry: 'enabled_healthy',
    presence: 'active_recently_seen',
    policyRevision: '42',
    datasetVersion: '7',
    lastSyncAtServerMs: 1767225600000,
    categoryToggles: { adult: true, gambling: true, social: false },
  };

  const full = composeStatusSnapshot({
    stored: healthyStored,
    hostAccess: 'all_sites',
    browserFamily: 'chromium',
    extensionVersion: '0.1.0',
    privateWindowAccessEnabled: true,
  });
  assert.equal(full.summary, 'protected');
  assert.equal(full.dimensions.blockPage, 'redirect_available');
  assert.equal(full.dimensions.enforcement, 'active');
  assert.equal(full.dimensions.privateWindowCoverage, 'covered');
  assert.equal(full.policyRevision, '42');
  assert.equal(full.datasetVersion, '7');
  assert.equal(full.lastSyncAtServerMs, 1767225600000);
  assert.equal(full.presence, 'active_recently_seen');
  assert.deepEqual(full.categoryToggles, { adult: true, gambling: true, social: false });
  assert.equal(full.browserFamily, 'chromium');
  assert.equal(full.extensionVersion, '0.1.0');

  for (const hostAccess of ['restricted', 'missing', 'unknown']) {
    const degraded = composeStatusSnapshot({
      stored: healthyStored,
      hostAccess,
      browserFamily: 'firefox',
      extensionVersion: '0.1.0',
      privateWindowAccessEnabled: true,
    });
    assert.equal(degraded.dimensions.blockPage, 'unavailable');
    assert.equal(degraded.dimensions.enforcement, 'unavailable');
    assert.equal(degraded.summary, 'not_protecting');
    assert.equal(healthyStored.enforcement, 'active');
    assert.equal(degraded.browserFamily, 'firefox');
  }

  const notCovered = composeStatusSnapshot({
    stored: healthyStored,
    hostAccess: 'all_sites',
    browserFamily: 'chromium',
    extensionVersion: '0.1.0',
    privateWindowAccessEnabled: false,
  });
  assert.equal(notCovered.dimensions.privateWindowCoverage, 'not_covered');
  assert.equal(notCovered.dimensions.enforcement, 'active');
  assert.equal(notCovered.dimensions.blockPage, 'redirect_available');
  assert.equal(notCovered.summary, 'not_protecting');

  const unknown = composeStatusSnapshot({
    stored: { ...INITIAL_STORED_STATUS, deviceAuthorization: 'paired' },
    hostAccess: 'all_sites',
    browserFamily: 'chromium',
    extensionVersion: '0.1.0',
  });
  assert.equal(unknown.summary, 'unknown');
  assert.equal(unknown.dimensions.blockPage, 'redirect_available');
  assert.equal(unknown.dimensions.privateWindowCoverage, 'unknown');

  const unpaired = composeStatusSnapshot({
    stored: { ...healthyStored, deviceAuthorization: 'unpaired' },
    hostAccess: 'all_sites',
    browserFamily: 'chromium',
    extensionVersion: '0.1.0',
  });
  assert.equal(unpaired.summary, 'not_protecting');
});
