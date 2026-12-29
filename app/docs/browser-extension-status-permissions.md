# Browser Extension Permission and Status UI (Step 14)

*Status 2026-12-28 — IMPLEMENTED (ADR #373), as amended by Revision 2.2 (ADR #374: private windows are covered while the user enables the browser's own private-window toggle) and by #198 status truthfulness (ADR #379, 2026-12-29: shared `summaryDetail`, popup sync transient, options live refresh and unpair transient, Android device card removal-signal and stale-presence states — see §10). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 14, §4.7, §4.8, §4.8.1, FR-20, FR-21, §8.13; Revision 2.1 §2.6, §2.8, §3; Revision 2.2 §2.1–§2.8; owner decision D8 (canary host), D12 (honest coverage gaps), D13 (private windows covered via the browser toggle).*

This step adds the optional host-access onboarding page, the site-access checks and permission-change
listeners, the protection-unavailable status semantics (a failed canary reports enforcement
`unavailable`, an incomplete health control reports `unknown`), the enforcement canary that runs
against the D8 canary host and persists `enforcementSelfTest` + its observation time, the six-hour
self-test freshness bound, the options-page repair/coverage/pending-unpair/request-unpair UI, and —
as superseded by Revision 2.2 — private-window coverage as the independent closed dimension
`privateWindowCoverage` (`covered` / `not_covered` / `unknown`), with private windows covered while
the user enables the browser's own toggle (see §6). The backend canary endpoints
(`functions/canary.js`, Step 3) and the DNR canary rule (Step 9) are reused unchanged; no new
network route exists.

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

**Revision 2.2 changes (ADR #374):**

```text
browser-extension/
  src/core/status/dimensions.ts          CHANGED: PRIVATE_WINDOW_COVERAGE_VALUES =
                                              ['covered','not_covered','unknown'],
                                              privateWindowCoverageFromAccess(enabled: boolean|null)
  src/core/status/deriveSummary.ts       CHANGED: not_covered is a definite failure;
                                              protected now requires privateWindowCoverage 'covered'
  src/core/status/snapshot.ts            CHANGED: privateWindowCoverage composed from
                                              privateWindowAccessEnabled (was the 'unsupported' literal)
  src/core/status/permissionHealth.ts    CHANGED: readPrivateWindowAccess comment (browser toggle)
  src/core/sync/coordinator.ts           CHANGED: + optional readPrivateWindowCoverage dep; observed
                                              closed-set value in the /sync body ('unknown' default)
  src/core/runtime.ts                    CHANGED: default coordinator readPrivateWindowCoverage
  src/core/api/client.ts                 CHANGED: SyncRequestBody.privateWindowCoverage:
                                              PrivateWindowCoverage (was 'unsupported')
  src/core/telemetry/blockPageHandler.ts CHANGED: removed the private_window counting refusal —
                                              private windows count like normal when covered
  src/ui/shared/privateWindow.ts         NEW: PRIVATE_WINDOW_TEXT + privateWindowGuide(family, coverage)
  src/ui/{popup,options,onboarding}/*    CHANGED: private-windows row/guide, summaryDetail for
                                              not_covered, coverage-limits wording
  src/firefox/manifest.json              CHANGED: incognito "not_allowed" → "spanning"
  scripts/lib/extension-manifest.mjs     CHANGED: chromium default spanning, firefox spanning,
                                              never "split"
  step0/lib/cdp.mjs                      CHANGED: send() rejects on a dead socket
functions/browser-extension/
  validators.js                          CHANGED: + PRIVATE_WINDOW_COVERAGE closed set
  routes-device.js                       CHANGED: /sync validates the closed set
  routes-public.js                       CHANGED: paired device init privateWindowCoverage 'unknown'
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
- **Private-window coverage card (Revision 2.2)** — a "Current coverage" row showing
  Covered / Not covered / Unknown and a guide line from `privateWindowGuide(family, coverage)`
  with the exact steps for the browser family (Chromium: extensions page → Details → "Allow in
  Incognito"/"Allow in InPrivate"; Firefox: `about:addons` → MyExodus → Permissions → "Run in
  Private Windows"). MyExodus never asks for this access itself; the page says so.
- **Coverage limits card** (plan §4.8 / line 41, D12; Rev 2.2 wording) — listed identically in
  onboarding and the options page: browser profile + pairing; private/incognito windows until
  your browser allows MyExodus there, guest sessions and other browser profiles; browser-internal
  pages and traffic outside the browser; other devices, VPN/proxy, remote desktop; tabs already
  open before a policy change and same-document page changes; content served entirely from a
  site's offline cache without a network request.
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
  paired, `enforcement active`, `enforcementSelfTest passed`, `datasetFreshness current`,
  `policyFreshness current` and (Revision 2.2) `privateWindowCoverage covered` all hold;
  `privateWindowCoverage not_covered` is a definite failure (`not_protecting`).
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

## 6. Private-window coverage (FR-20, §4.8 as replaced by Revision 2.2 / D13)

- **Coverage is an independent closed dimension** — `PRIVATE_WINDOW_COVERAGE_VALUES = ['covered',
  'not_covered','unknown']`; `privateWindowCoverageFromAccess(enabled: boolean | null)` maps
  `true → covered`, `false → not_covered`, `null → unknown`. `readPrivateWindowAccess` calls
  `extension.isAllowedIncognitoAccess()` and returns `null` when the check is absent or throws;
  `composeStatusSnapshot` maps `privateWindowAccessEnabled` to the coverage value. `not_covered` is
  a definite failure and `protected` requires `covered` (see §4).
- **The user enables it via the browser's own toggle — never programmatically.** Chromium keeps
  the default `spanning` manifest behavior (validator: `undefined` or `"spanning"`); Firefox sets
  `incognito: "spanning"` (validator requires it). `"split"` is rejected everywhere. Permission set
  unchanged.
- **UI shows the state and the enable steps** — popup and options show a Private windows row
  (Covered / Not covered / Unknown); options and onboarding show the per-family guide from
  `src/ui/shared/privateWindow.ts` (`privateWindowGuide`); popup/options `summaryDetail` explain
  `not_covered`. Copy never claims protection while coverage is not `covered`.
- **Private windows are counted when covered** — the Step 14 `private_window` refusal was removed
  from `handleBlockPageMessage`; when the extension runs in a private window (only possible once
  coverage is `covered`), block-page displays count like normal windows (category-only, no URLs).
  The unused-refusal reason set is now `'duplicate' | 'rate_limited'`.
- **Sync transport** — the coordinator reads coverage via the optional `readPrivateWindowCoverage`
  dep (missing/throwing/non-closed → `'unknown'`) and sends `privateWindowCoverage` in the `/sync`
  body; the backend validates it against the closed set and stores `'unknown'` on a newly paired
  device record.
- **Chrome landing limitation (recorded, not a defect)** — with Chrome 150 spanning a DNR redirect
  of an incognito main frame fires (the matched domain never loads) but Chrome renders no
  extension-package page there (`chrome-error://chromewebdata/`); Firefox renders the block page in
  the private window. The block-page message handler's incognito counting path is unit-tested;
  packed evidence: `browser-extension-release-validation.md` §3.

## 7. Options / device page additions (§8.13)

- **Site access card** — current access, explanation, `HOST_ACCESS_REPAIR` hint, **Grant site
  access** (disabled when on), **Setup guide** link to `onboarding.html`.
- **Privacy scope (Rev 2.2 wording)** — private-window bullet: "Private windows are covered only
  while your browser allows MyExodus in private windows. Block-page counts there are category-only,
  exactly like normal windows." The private-window row shows Covered / Not covered / Unknown and
  the guide line (`private-window-guide`).
- **Coverage limits card** — the six plan line 41 limits (same list as onboarding).
- **Device card** — `Pending unpair` shows "None" or `Requested <local time>` from
  `snapshot.pendingUnpair` (`META_KEYS.unpairRequest`); **Request unpair** is enabled only when
  device authorization is `paired` or `disconnected` and no request is pending; clicking sends
  `MX_UNPAIR_REQUEST`, maps the result via `UNPAIR_ERROR_TEXT` (`not_paired`, `revoked`,
  `recovery_required`, `retryable_failure`, `permanent_failure`, `not_available`,
  `storage_unavailable`), then reloads status. Hints explain each device-authorization state.
- The page never edits policy: category toggles stay read-only in the popup, set on the phone.

## 8. Verification (2026-12-28)

- `npm test` 304/304 — includes the full 86,400-combination summary sweep (private-window coverage
  added as a swept dimension; every `not_covered` combination → `not_protecting`, `unknown` never
  protects), `privateWindowCoverageFromAccess` + `readPrivateWindowAccess` mapping, canary
  classification per family, health/probe/health order and fetch flags, 6 h expiry boundary
  (exactly 6 h stays `passed`, +1 ms → `unknown`), coalescing, every canary trigger, onboarding
  open only on `reason: 'install'`, pending-unpair + private-window snapshot fields, and
  private-window block-page views counted like normal windows (`telemetry.test.mjs`).
- `npm run typecheck` exit 0; `npm run test:crypto-vectors` 11/11; `npm run test:dataset` 18/18.
- `npm run lint` → `lint ok: 71 TypeScript files, 5 HTML pages, 2 manifests` (onboarding page
  passes the CSP/inline checks; canary fetches live only in `client.ts`).
- `npm run build` → chromium + firefox v1.0.0, both builds contain `onboarding.{html,css,js}`.
- functions `npm test` 334/334; emulator `test:browser-extension` 32/32 +
  `test:browser-extension-step6` 6/6 (closed-set `/sync` validation, paired device init
  `'unknown'`).
- Packed-browser evidence on the 1.0.0 zips (ADR #375,
  `browser-extension-release-validation.md` §3): Chrome 150 / Edge / Brave / Opera 68/68 and
  Firefox 162 41/41, including the Rev 2.2 flow — fresh install `isAllowedIncognitoAccess` false →
  toggle on (Chromium: `chrome.developerPrivate.updateExtensionConfiguration`; Firefox: `about:addons`
  "Run in Private Windows") → coverage Covered → block in private window → toggle off → Not covered
  → normal blocking remains.

## 9. Open / honest limits

- **Chrome incognito landing limitation** — see §6 and `browser-extension-release-validation.md`
  §3: enforced but the block-page display is not rendered/counted on Chrome incognito.
- **Canary skipped when no DNR API exists** — `registerRuntime` only runs the canary when a
  coordinator (DNR-capable browser) exists; a browser where `browserDnrApi` throws reports
  `enforcementSelfTest: unknown` (never `passed`).
- **No extension diagnostics rows yet** — the extension still has only closed-token console
  warnings and the bounded local telemetry counter; the device-side diagnostics rail described at
  §7 Steps 12–14 has not been added (`diagnostics-coverage.md` notes this step adds no new rows).
- **D5 SafeSearch shipped 2026-12-28/29** (ADR #376 search-engine rewrite rules; ADR #377
  YouTube Restricted Mode) — not referenced by this step; see
  `browser-extension-safesearch-addendum.md`.

## 10. Status truthfulness (#198, 2026-12-29; ADR #379)

Owner directive: every status surface shows the state that actually holds at that instant —
protected when protected, the real cause when not, a checking state while a check runs, never a
stale or contradictory label.

- **Shared summary detail** — `src/ui/shared/summaryDetail.ts` (`summaryDetail(snapshot, place)`)
  replaces the two page-local copies in `popup.ts` and `options.ts`. Branch order mirrors
  `deriveSummary`'s definite-failure order: protected → host access not `all_sites` → revoked →
  `recovery_required` → `disconnected` → unpaired → enforcement `unavailable` → `partial` →
  self-test `failed` → private windows `not_covered` → dataset `update_available` →
  dataset `stale`/`invalid` → policy `stale` → fallback. A `not_protecting` summary always gets a
  cause-specific detail (the `partial` branch was previously missing); the "cannot confirm
  protection yet" fallback appears only when the summary is `unknown`. Popup and options differ
  only in the pointer wording ("in settings" vs "below"). (`disconnected` is a legacy type value
  current source never assigns; the branch is kept for the closed type.)
- **Popup "Sync now" checking transient** — clicking Sync immediately sets the summary card to
  `data-summary="unknown"` + label "Checking…" (detail cleared) and the action status to
  "Syncing…" with the button disabled, then always re-renders the truthful snapshot via `load()`
  in `finally`. A not-paired click ends at "Pair this browser before syncing." with the real
  summary. A `syncInFlight` flag prevents double sends.
- **Options "Request unpair" transient + live refresh** — the button is disabled while the
  request is in flight (`unpairInFlight` is respected by `render()`), the status reads "Sending
  the unpair request…", then the page reloads status. The options page refreshes while open:
  `visibilitychange` (visible) and `focus` reload immediately, and a 15 s interval reloads while
  the page is visible, so an open page never keeps a stale label.
- **Android device card truthfulness** — `DeviceCard` in `BrowserProtectionPane.kt` reads
  `uninstallSignalReceivedAtServerMs` (18-key device list item, Step 12 contract). A `paired`
  device with a removal signal shows a NEGATIVE "Removed" pill (`browser_device_status_removed`)
  and the summary `browser_device_summary_uninstalled` ("This browser reported that MyExodus was
  removed. Revoke it to remove it from your account."), never green "Paired"; details add
  "Removal signal reported <relative time>" (`browser_device_uninstall_line`). `deviceSummaryRes`
  order: revoked → removed signal → never connected → host access missing → host access
  restricted → enforcement active with `presence == not_recently_connected`
  (`browser_device_summary_active_stale`: "Protection was active the last time this browser
  connected. It hasn't connected recently.") → active → partial → unavailable → pending. A stale
  check-in never claims present-tense protection.
- **Tests** — `tests/unit/summaryDetail.test.mjs` (3 tests: healthy both pages; a
  10,800-combination composed cross-product invariant over hostAccess × enforcement ×
  deviceAuthorization × selfTest × dataset × policy × privateWindowAccess — protected → protected
  text, `not_protecting` → never the fallback and never the protected text, `unknown` → fallback;
  each cause's exact copy); `app/src/test/java/com/example/myexodus/ui/settings/BrowserDeviceSummaryTest.kt`
  (6 tests). Extension suite 312/312; Android test class passes.
- **Live CDP check (e2e Chrome 150, unpacked build)** — popup rendered "Not protecting / This
  browser is not paired yet…" before and after a sync click, with the observed
  "Checking…"/"Syncing…"/disabled transient in between; options rendered the same summary with
  "Not paired", a focus event triggered one status reload, and a visible 15 s interval tick
  reloaded the panel.
- **X6532 device render leg (2026-12-29, release APK installed -r at 93/1.1.91, Settings →
  Desktop browsers)** — the `paired` + removal-signal device card rendered the NEGATIVE "Removed"
  pill, "This browser reported that MyExodus was removed. Revoke it to remove it from your
  account.", "Revoke browser", and the expanded "Removal signal reported 39m ago" line with
  "Host access: missing · Enforcement: unavailable"; revoked cards rendered "Revoked" (revoked
  wins) with "Removal signal reported 17h ago" where present. Rotation guard run afterwards.
