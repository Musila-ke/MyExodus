// #198 status truthfulness: the popup/options summary detail must always explain the same
// cause deriveSummary used for the label — never the "cannot confirm" fallback while the
// summary says not_protecting, and never a protected line for any non-protected state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeStatusSnapshot, INITIAL_STORED_STATUS } from '../../src/core/status/snapshot.ts';
import { summaryDetail } from '../../src/ui/shared/summaryDetail.ts';

const HEALTHY_STORED = {
  ...INITIAL_STORED_STATUS,
  enforcement: 'active',
  policyFreshness: 'current',
  deviceAuthorization: 'paired',
  enforcementSelfTest: 'passed',
  enforcementSelfTestAtMs: 1,
  datasetFreshness: 'current',
  telemetry: 'enabled_healthy',
  presence: 'active_recently_seen',
  policyRevision: '18',
  datasetVersion: '1',
  lastSyncAtServerMs: 1,
  categoryToggles: { adult: true, gambling: true, social: true },
};

function snap(overrides = {}, input = {}) {
  return composeStatusSnapshot({
    stored: { ...HEALTHY_STORED, ...overrides },
    hostAccess: 'all_sites',
    browserFamily: 'chromium',
    extensionVersion: '1.0.0',
    privateWindowAccessEnabled: true,
    ...input,
  });
}

const PROTECTED_TEXT = 'Blocking is active on this browser.';
const FALLBACK_TEXT = 'MyExodus cannot confirm protection yet.';

test('healthy snapshot is protected with the same detail on both pages', () => {
  const s = snap();
  assert.equal(s.summary, 'protected');
  assert.equal(summaryDetail(s, 'popup'), PROTECTED_TEXT);
  assert.equal(summaryDetail(s, 'options'), PROTECTED_TEXT);
});

test('detail always matches the derived summary over the full composed cross-product', () => {
  const hostAccessValues = ['all_sites', 'restricted', 'missing', 'unknown'];
  const enforcementValues = ['active', 'partial', 'unavailable', 'unknown'];
  const authValues = ['paired', 'disconnected', 'revoked', 'unpaired', 'recovery_required'];
  const selfTestValues = ['passed', 'failed', 'unknown'];
  const datasetValues = ['current', 'update_available', 'stale', 'invalid', 'unknown'];
  const policyValues = ['current', 'stale', 'unknown'];
  const privateWindowValues = [true, false, null];
  let combos = 0;
  for (const hostAccess of hostAccessValues) {
    for (const enforcement of enforcementValues) {
      for (const deviceAuthorization of authValues) {
        for (const enforcementSelfTest of selfTestValues) {
          for (const datasetFreshness of datasetValues) {
            for (const policyFreshness of policyValues) {
              for (const privateWindowAccessEnabled of privateWindowValues) {
                const s = snap(
                  { enforcement, deviceAuthorization, enforcementSelfTest, datasetFreshness, policyFreshness },
                  { hostAccess, privateWindowAccessEnabled },
                );
                for (const place of ['popup', 'options']) {
                  const detail = summaryDetail(s, place);
                  if (s.summary === 'protected') {
                    assert.equal(detail, PROTECTED_TEXT, JSON.stringify({ place, ...s.dimensions }));
                  } else if (s.summary === 'not_protecting') {
                    assert.notEqual(detail, FALLBACK_TEXT, JSON.stringify({ place, ...s.dimensions }));
                    assert.notEqual(detail, PROTECTED_TEXT, JSON.stringify({ place, ...s.dimensions }));
                  } else {
                    assert.equal(detail, FALLBACK_TEXT, JSON.stringify({ place, ...s.dimensions }));
                  }
                }
                combos += 1;
              }
            }
          }
        }
      }
    }
  }
  assert.equal(combos, 4 * 4 * 5 * 3 * 5 * 3 * 3);
});

test('each definite-failure cause gets its own truthful detail', () => {
  const missingAccess = snap({}, { hostAccess: 'missing' });
  assert.equal(missingAccess.summary, 'not_protecting');
  assert.match(summaryDetail(missingAccess, 'popup'), /Grant it in settings/);
  assert.match(summaryDetail(missingAccess, 'options'), /Grant it below/);

  const revoked = snap({ deviceAuthorization: 'revoked' });
  assert.equal(revoked.summary, 'not_protecting');
  assert.equal(
    summaryDetail(revoked, 'popup'),
    'This browser was removed from your account. Pair it again to turn blocking back on.',
  );

  const recovery = snap({ deviceAuthorization: 'recovery_required' });
  assert.match(summaryDetail(recovery, 'popup'), /needs pairing again/);

  const unpaired = snap({ deviceAuthorization: 'unpaired' });
  assert.match(summaryDetail(unpaired, 'popup'), /not paired yet/);

  const partial = snap({ enforcement: 'partial' });
  assert.equal(partial.summary, 'not_protecting');
  assert.match(summaryDetail(partial, 'popup'), /only partly active/);
  assert.match(summaryDetail(partial, 'options'), /only partly active/);

  const selfTestFailed = snap({ enforcementSelfTest: 'failed' });
  assert.equal(selfTestFailed.summary, 'not_protecting');
  assert.match(summaryDetail(selfTestFailed, 'popup'), /not applying MyExodus rules/);

  const datasetWaiting = snap({ datasetFreshness: 'update_available' });
  assert.equal(datasetWaiting.summary, 'not_protecting');
  assert.equal(summaryDetail(datasetWaiting, 'popup'), 'A newer site list is waiting to be applied.');

  const datasetStale = snap({ datasetFreshness: 'stale' });
  assert.match(summaryDetail(datasetStale, 'popup'), /site list needs attention/);

  const policyStale = snap({ policyFreshness: 'stale' });
  assert.match(summaryDetail(policyStale, 'popup'), /policy is out of date/);

  const privateWindows = snap({}, { privateWindowAccessEnabled: false });
  assert.equal(privateWindows.summary, 'not_protecting');
  assert.match(summaryDetail(privateWindows, 'popup'), /Private windows are not covered/);

  const unknownSelfTest = snap({ enforcementSelfTest: 'unknown' });
  assert.equal(unknownSelfTest.summary, 'unknown');
  assert.equal(summaryDetail(unknownSelfTest, 'popup'), FALLBACK_TEXT);
});
