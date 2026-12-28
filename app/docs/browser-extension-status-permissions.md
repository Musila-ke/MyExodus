# Browser Extension Permission and Status UI (Step 14)

*Status 2026-12-28 — IMPLEMENTED (ADR #373). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 14, §4.7, §4.8, §4.8.1, FR-20, FR-21, §8.13; Revision 2.1 §2.6, §2.8, §3; owner decision D8 (canary host), D12 (honest coverage gaps).*

This step adds the optional host-access onboarding page, the site-access checks and permission-change
listeners, the protection-unavailable status semantics (a failed canary reports enforcement
`unavailable`, an incomplete health control reports `unknown`), the enforcement canary that runs
against the D8 canary host and persists `enforcementSelfTest` + its observation time, the six-hour
self-test freshness bound, the permanent private-window limitation with an incognito telemetry guard,
and the options-page repair/coverage/pending-unpair/request-unpair UI. The popup already satisfied
§8.13 from Step 5 and is unchanged. The backend canary endpoints (`functions/canary.js`, Step 3)
and the DNR canary rule (Step 9) are reused unchanged; no new network route exists.

## 1. Files (created / changed in Step 14)

```text
browser-extension/
  src/core/status/canary.ts              NEW: createCanaryChallenge (256-bit hex),
                                              classifyCanaryOutcome, runEnforcementCanary
                                              (GET /_mx/health → /_mx/dnr-probe → /_mx/health),
                                              recordCanaryOutcome (stores result + atLocalMs),
                                              CANARY_QUALIFIED_BLOCK_ERROR per family
  src/core/status/dimensions.ts          CHANGED: + ENFORCEMENT_SELF_TEST_MAX_AGE_MS (6 h)
  src/core/status/permissionHealth.ts    CHANGED: + readPrivateWindowAccess
                                              (extension.isAllowedIncognitoAccess; null when absent/throws)
  src/core/status/snapshot.ts            CHANGED: + StoredStatus.enforcementSelfTestAtMs,
                                              PendingUnpair + parsePendingUnpair,
                                              StatusSnapshot.pendingUnpair / privateWindowAccessEnabled,
                                              enforcementForReport (failed→unavailable, unknown→unknown)
  src/core/status/deriveSummary.ts       unchanged (protected already requires selfTest passed)
  src/core/sync/state.ts                 CHANGED: applyLocalElapsedDowngrades expires a
                                              passed self-test to unknown after 6 h
  src/core/api/client.ts                 CHANGED: + fetchCanaryUrl (no-store, credentials omit,
                                              redirect error, 10 s AbortController timeout),
                                              FetchRequestInitLike.cache
  src/core/telemetry/blockPageHandler.ts CHANGED: sender.tab.incognito → {counted:false,
                                              reason:'private_window'} before consent; never counted
  src/core/browser.ts                    CHANGED: + MessageSenderLike.tab.incognito,
                                              RuntimeApiLike.onInstalled details,
                                              TabsApiLike.create, ExtensionApiLike
  src/core/runtime.ts                    CHANGED: canary runner + single-flight coalescing;
                                              triggers (startup, DNR activation sync outcomes,
                                              permission add/remove, 6 h mx-readback);
                                              buildStatus exposes pendingUnpair +
                                              privateWindowAccessEnabled; onInstalled reason
                                              install opens onboarding.html via tabs.create
  src/ui/onboarding/onboarding.{html,css,ts}  NEW: optional host-access setup page
  src/ui/options/options.{html,ts}       CHANGED: site-access repair hint, Setup guide link,
                                              Coverage limits card, private-window note,
                                              pending unpair display, Request unpair flow
  scripts/lib/build.mjs                  CHANGED: PAGES += onboarding (html/css/ts → js)
  tests/unit/canary.test.mjs             NEW: 7 tests
  tests/unit/status.test.mjs             CHANGED: +3 tests, updated sanitize fixtures
  tests/unit/runtime.test.mjs            CHANGED: +6 tests, canary: null on existing sites
  tests/unit/telemetry.test.mjs          CHANGED: +1 test (private-window never counted)
```

## 2. Optional host-access onboarding (§4.8, FR-21)

- **Install opens the page once.** `api.runtime.onInstalled` with `details.reason === 'install'`
  calls `tabs.create({url: runtime.getURL('onboarding.html')})`; updates, startup and browsers
  without `tabs.create` skip it (no `tabs` permission is requested; extension pages need none).
- **Access is requested only from a direct user gesture.** The **Grant site access** button calls
  `permissions.request({origins: ['<all_urls>']})` synchronously inside its click handler — the
  page never requests access on load and never asks for private windows. Firefox/Firefox-for-Android
  pages where `permissions.request` is absent show an honest message instead of a dead button.
- **What the page explains** — site access is optional until granted; matching website requests are
  blocked and matching top-level navigations show the local block page; browsing URLs are never
  transmitted; when `hostAccess === 'all_sites'` the button is disabled and reads
  "Site access is on".
- **Permanent private-window statement** — "Private windows are not supported. MyExodus never asks
  for access to them. If your browser lets you enable this extension in private windows manually,
  MyExodus still does not protect or count pages there."
- **Coverage limits card** (plan §4.8 / line 41, D12) — listed identically in onboarding and the
  options page: browser profile + pairing; private/incognito windows, guest sessions, other
  profiles; browser-internal pages and traffic outside the browser; other devices, VPN/proxy,
  remote desktop; tabs already open before a policy change and same-document page changes;
  content served entirely from a site's offline cache without a network request.
- **Next steps** — Pair this browser (`pairing.html`, new tab) and Open settings (`options.html`).

## 3. Site-access checks and permission listeners (§4.8)

- `readHostAccess` (Step 5) classifies live access as `all_sites` / `restricted` / `missing` /
  `unknown` from `permissions.contains({origins:['<all_urls>']})` + `permissions.getAll()`; a
  positive `contains` alone is never claimed when the browser withholds the full list.
- `permissions.onAdded` / `onRemoved` run the same handler: `refresh()`, then `sync()`, then the
  canary, then `refresh()` (failures logged as closed class names). A host-access change therefore
  re-runs the canary exactly as §4.8 requires.
- `buildStatus` still records `hostAccessObserved` on transition from the live check every time
  `MX_GET_STATUS` is read.

## 4. Protection-unavailable status and separate dimensions (§4.7, Rev 2.1 §2.6)

- `applyHostAccessConsequences` (Step 5) already forces `blockPage: 'unavailable'` and
  `enforcement: 'unavailable'` whenever host access is not positively `all_sites`; the summary is
  then `not_protecting` and the UI shows what is missing plus the repair action.
- **Self-test → enforcement mapping** in `composeStatusSnapshot` (`enforcementForReport`):
  `enforcementSelfTest: 'failed'` reports the `enforcement` dimension as `unavailable`;
  `'unknown'` reports it as `unknown`; `'passed'` reports the stored `enforcement` value.
  `protected` remains impossible unless `hostAccess all_sites`, `blockPage redirect_available`,
  paired, `enforcement active`, `enforcementSelfTest passed`, `datasetFreshness current` and
  `policyFreshness current` all hold.
- **Six-hour freshness bound.** Every stored status carries `enforcementSelfTestAtMs`.
  `applyLocalElapsedDowngrades` (local clock, downgrade only) flips a `passed` self-test to
  `unknown` when the observation is older than `ENFORCEMENT_SELF_TEST_MAX_AGE_MS` (6 h) or has no
  timestamp. A `failed` self-test is never softened by time; only a new canary result overwrites it.
- **Repair copy** — options shows `HOST_ACCESS_REPAIR[hostAccess]` (`all_sites` / `missing` /
  `restricted` / `unknown`), each naming the concrete remediation (Grant site access, browser
  settings to all sites, or reload). Popup keeps its one-line summary reason and points to settings.

## 5. Enforcement canary (§4.8.1, D8)

- **Sequence** — generate a random 256-bit hex challenge (`crypto.getRandomValues`), then
  `GET <canaryBaseUrl>/_mx/health?challenge=<c>` → `GET <canaryBaseUrl>/_mx/dnr-probe?challenge=<c>`
  → `GET <canaryBaseUrl>/_mx/health?challenge=<c>`; every fetch goes through `fetchCanaryUrl` in
  `src/core/api/client.ts` (the only network module) with `cache: 'no-store'`, `credentials: 'omit'`,
  `redirect: 'error'`, a 10 s abort timeout (a timeout is an `AbortError` outcome, never `passed`).
- **Classification** (`classifyCanaryOutcome`) — both health calls must return HTTP 200 with a body
  equal to the challenge. Probe resolves → `failed`. Probe rejects with the exact qualified
  blocked-fetch error for the family (`chromium`: `TypeError: Failed to fetch`; `firefox`:
  `TypeError: NetworkError when attempting to fetch resource.`) → `passed`; any other failure,
  including a timeout or a health mismatch → `unknown`. `passed` is never inferred from an
  arbitrary network error.
- **Canary host** — D8 `myexodus-53804.web.app` (`CANARY_HOST` in `ruleIds.ts`,
  `canaryBaseUrl` in public config), not the plan's original `dnr-canary.myexodus.app`.
- **Triggers** — after `coordinator.startup()` recovery on install/startup; after any sync outcome
  with `reconcile === 'activated'` or `dataset === 'activated'` (the wrapped coordinator sync);
  after host-access changes (`permissions.onAdded`/`onRemoved`); and on the 6 h `mx-readback` alarm.
- **Coalescing** — a single in-flight `runCanary` promise per runtime; overlapping triggers share it
  and a new run starts only after the previous one finishes recording. Results are written to
  `StoredStatus.enforcementSelfTest` + `enforcementSelfTestAtMs` via `recordCanaryOutcome`.
- **Never sends telemetry** — the canary never touches the telemetry outbox/batcher; it makes only
  the three capability-URL fetches above.

## 6. Private-window limitation and incognito guard (FR-20, §4.8)

- **Permanent UI statement** — onboarding and options state private windows are not supported and
  never requested; the popup shows "Private windows: Not supported". No browser API is called to ask
  for incognito access and the manifests keep `incognito: "not_allowed"` (no split mode).
- **Detection without claiming coverage** — `readPrivateWindowAccess` calls
  `extension.isAllowedIncognitoAccess()` when the browser exposes it (Chromium); the snapshot's
  `privateWindowAccessEnabled` is `true`/`false`, or `null` when the API is absent (Firefox) or
  throws. When `true`, options reveals a note that private windows remain outside coverage and
  nothing from them is counted or reported (the `data-hidden` attribute toggles the note).
- **No counting in private windows** — `handleBlockPageMessage` returns
  `{ok: true, counted: false, reason: 'private_window'}` when `sender.tab?.incognito === true`,
  after the context lookup (so the block page still renders) and before consent/dedupe/outbox, even
  if the user manually enabled the extension in private windows.

## 7. Options / device page additions (§8.13)

- **Site access card** — current access, explanation, `HOST_ACCESS_REPAIR` hint, **Grant site
  access** (disabled when on), **Setup guide** link to `onboarding.html`.
- **Privacy scope** — private-window bullet rewritten to "never asks for access to them, does not
  see or block pages there, and never counts pages displayed there", plus the conditional
  `privateWindowAccessEnabled` note.
- **Coverage limits card** — the six plan line 41 limits (same list as onboarding).
- **Device card** — `Pending unpair` shows "None" or `Requested <local time>` from
  `snapshot.pendingUnpair` (`META_KEYS.unpairRequest`); **Request unpair** is enabled only when
  device authorization is `paired` or `disconnected` and no request is pending; clicking sends
  `MX_UNPAIR_REQUEST`, maps the result via `UNPAIR_ERROR_TEXT` (`not_paired`, `revoked`,
  `recovery_required`, `retryable_failure`, `permanent_failure`, `not_available`,
  `storage_unavailable`), then reloads status. Hints explain each device-authorization state.
- The page never edits policy: category toggles stay read-only in the popup, set on the phone.

## 8. Verification (2026-12-28)

- `npm test` 291/291 (17 new: 7 canary, 3 status, 6 runtime, 1 telemetry) — includes the full
  28,800-combination summary sweep, canary classification per family, health/probe/health order and
  fetch flags, 6 h expiry boundary (exactly 6 h stays `passed`, +1 ms → `unknown`), coalescing,
  every canary trigger, onboarding open only on `reason: 'install'`, pending-unpair +
  private-window snapshot fields, and the incognito `private_window` refusal.
- `npm run typecheck` exit 0; `npm run test:crypto-vectors` 11/11; `npm run test:dataset` 18/18.
- `npm run lint` → `lint ok: 70 TypeScript files, 5 HTML pages, 2 manifests` (onboarding page
  passes the CSP/inline checks; canary fetches live only in `client.ts`).
- `npm run build` → chromium + firefox v0.1.0, both builds contain `onboarding.{html,css,js}`.

## 9. Open / honest limits

- **No real-browser or live-VPS leg in this step.** The canary fetch/classification, private-window
  detection, onboarding page and request-unpair flow are covered in Node with fake APIs and
  fake-indexeddb only. Packed Chrome 150 / Firefox 162 legs (D7) with the live canary host
  (`functions/canary.js`), real DNR canary-rule blocking and real `permissions.request` /
  `isAllowedIncognitoAccess` behavior are Step 15 under the physical-device-proof-before-publish
  gate.
- **Canary skipped when no DNR API exists** — `registerRuntime` only runs the canary when a
  coordinator (DNR-capable browser) exists; a browser where `browserDnrApi` throws reports
  `enforcementSelfTest: unknown` (never `passed`).
- **No extension diagnostics rows yet** — the extension still has only closed-token console
  warnings and the bounded local telemetry counter; the device-side diagnostics rail described at
  §7 Steps 12–14 has not been added (`diagnostics-coverage.md` notes this step adds no new rows).
- **D5 SafeSearch addendum still missing** — not referenced by this step; no invented constants.
