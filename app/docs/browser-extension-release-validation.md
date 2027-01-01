# Browser Extension Step 15 — Release Validation and Owner-Gated Release Ops

*Status 2026-12-31 — RELEASE ARTIFACTS GREEN at **extension 1.0.2** (#214–#221 fix wave; 1.0.1 was
the #198 rebuild, ADR #379); production backend deployed (functions redeployed 2026-12-31, incl. the
`ingestTelemetry` browser-area drift fix) + dataset v1 published 2026-12-28 (ADR #375); live legs and
the Chrome/Brave GitHub Release passed 2026-12-29 (§6), 1.0.2 published 2026-12-31; store listings
still owner-gated. Plan reference:
`app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 15, §12.4, §12.7,
§13.2, §13.5, §14, §17, §18; Revisions 2.1 and 2.2 (ADR #360, #374); owner decisions D2, D7, D13.*

This is the validation record for the 1.0.2 release artifacts (1.0.1/1.0.0 history kept below). Every
number below was produced on the exact zips named in §1 (`step15/results/*.json` holds the raw
packed-run output). Owner-gated deployment steps live in `browser-extension-release-runbook.md`.

## 1. Release artifacts (version bumped last — 1.0.2)

`browser-extension/package.json` is the single version source (`0.1.0` → `1.0.0` at Step 15c →
`1.0.1` after #198 → `1.0.2` 2026-12-31 after the #214–#221 fix wave). `npm run build && npm run package:chromium && npm run package:firefox` produce
deterministic zips (same inputs → byte-identical):

| Artifact | Files | Bytes | SHA-256 |
|---|---|---|---|
| `build/myexodus-chromium-1.0.2.zip` | 25 | 638,561 | `6312a860b2fd93f71f15605dfb28603e02ad585e55da16f204ef95ecf1a04b46` |
| `build/myexodus-firefox-1.0.2.zip` | 25 | 638,682 | `bf79e58c64ee18a304fb7612da3f0c8e608a00bdd3960a7473c2990f58aa6737` |

- **Bumped to 1.0.2 (2026-12-31) — the one bump for the #214–#221 fix wave.** Carries the 1.0.2
  delta: routine sync every minute (was 15 minutes), a routine sync no longer recompiles the block
  list (only when the dataset drifted, a policy record is pending, or the policy carries timed
  rules), pairing confirm no longer waits for the first policy sync, an already-paired browser
  shows "Pair again (replaces this pairing)" instead of silently restarting, blocked-site reports
  for personal rules carry the site host (other sites stay aggregated), and telemetry outbox /
  push-wake diagnostics fixes. `browser-extension-v1.0.1` is marked superseded and
  `browser-extension-v1.0.2` carries the rebuilt zips (same 25 files each, `unzip -t` clean,
  manifests 1.0.2, same permission shape; `build/e2e/ext` synced to 1.0.2 then removed; artifacts
  copied to `~/Documents/MyExodus Extension/`: both zips, the helper, unpacked `chromium-1.0.2/`,
  and the live-loaded unpacked folder contents replaced in place with 1.0.2 — Chrome picks it up
  on Reload at `chrome://extensions`, same extension id, no re-pair). The distribution folder was
  then cleaned for Google Drive (2026-12-31): upload subfolder
  `MyExodus Browser Extension v1.0.2/` = both 1.0.2 zips + helper + `README.txt` (hash-verified
  against the release assets); stale 1.0.1 files moved to `/tmp/mx-ext-stale-backup-2026-12-31/`;
  the live-loaded `myexodus-chromium-1.0.1/` folder keeps its exact path (path-derived extension
  ID; renaming would drop the pairing — Chrome loads the unpacked extension from this folder at
  runtime, it is not a copy). Root cleanup the same day moved the unpacked spare
  `chromium-1.0.2/` and the loose root zips + helper to the same backup; the root now holds only
  the upload folder and the live-loaded folder. The 1.0.1 zips appear in §3
  history only: `build/myexodus-chromium-1.0.1.zip` 636,107 B `5b2d7dfc…e4ab`,
  `build/myexodus-firefox-1.0.1.zip` 636,229 B `eb129f8f…7826`.

- **Bumped to 1.0.1 (2026-12-29) — the one bump for the #198 delta.** The 1.0.0 GitHub prerelease
  assets (`browser-extension-v1.0.0`: `a5a57e75…0714` / `702e72be…98bc`) were built before commit
  `b05801e` (#198, ADR #379 — shared `summaryDetail`, sync/unpair in-flight states, live options
  refresh), so the source moved ahead of the release. `browser-extension-v1.0.0` is marked superseded
  and `browser-extension-v1.0.1` carries the rebuilt zips: same 25 files each, `unzip -t` clean,
  manifests 1.0.1 with the same permission shape (MV3; `declarativeNetRequest`, `storage`, `alarms`,
  `unlimitedStorage`; `optional_host_permissions ["<all_urls>"]` only; Chromium no `incognito` key;
  Firefox `incognito: "spanning"` + gecko id + `strict_min_version 149.0`), `summaryDetail` present
  in both zips' `options.js`/`popup.js`, SafeSearch (`adlt`, `familysearch`), `YouTube-Restrict`,
  `blocked.html` and telemetry markers present in both `background.js` bundles. `package-lock.json`
  version fields synced 0.1.0 → 1.0.1 (no dependency change). Stale local 0.1.0/1.0.0 zips deleted;
  `build/e2e/ext` synced to the 1.0.1 build; artifacts also copied to `~/Documents/MyExodus Extension/`
  (both zips, the install helper, unpacked `chromium-1.0.1/`).
- **Rebuilt 2026-12-29 after ADR #377 (YouTube Restricted Mode header rule).** The earlier rebuild was
  2026-12-28 23:56 UTC after the D5 SafeSearch group (`8de36eaf…` / `d8da31bb…`, 634,564 / 634,684 B);
  the five packed legs in §3 ran on the Step 15c zips (`01bf9f34…` / `6923427d…`, 632,882 / 633,001 B,
  pre-SafeSearch). The 1.0.0 zips (`a5a57e75…` / `702e72be…`) were the current artifacts before the #198 bump (SafeSearch +
  YouTube header rule code present — `familysearch` and `YouTube-Restrict` strings in both
  `background.js` bundles, `unzip -t` clean). The packed checks do not compile policy/category rules
  (fresh install, unpaired, zero dynamic rules) so neither delta touches them; both are covered by the
  unit tests and the live Chrome 150 real-site probes (ADR #376, #377). Packed re-runs are recorded
  in §3: 1.0.0 Firefox 41/41 and Chromium 68/68 PASS (2026-12-29); 1.0.1 Firefox 41/41 and
  Chromium 68/68 PASS (2026-12-29); **1.0.2 Firefox 41/41 and Chrome/Edge/Brave/Opera 68/68 PASS
  (2026-12-31) on the zips in the table above**.

- Both zips pass `unzip -t`; `web-ext lint -s build/firefox` reports 0 errors / 0 warnings / 0 notices.
- Built manifests: MV3; permissions exactly `declarativeNetRequest`, `storage`, `alarms`,
  `unlimitedStorage`; `optional_host_permissions ["<all_urls>"]` only; no `content_scripts`; no debug
  permissions (`declarativeNetRequestFeedback`, `webRequest`, `scripting`, `tabs`, `webNavigation`).
  Chromium keeps the default spanning (no `incognito` key); Firefox sets `incognito: "spanning"`,
  gecko id `myexodus-browser-extension@myexodus-53804.web.app`, `strict_min_version "149.0"`,
  `data_collection_permissions { required: ["none"], optional: ["websiteActivity", "technicalAndInteraction"] }`.
- Package scan (§12.7): no Firebase config/SDK, no `PRIVATE KEY`, no `service_account`, no debug APIs
  in either build. The only `tabs` reference is the optional `api.tabs.create` onboarding open (the
  `tabs` permission is not requested).
- **Chrome/Brave install helper (D2)** — `distribution/install-chromium-helper.mjs` ships next to the
  Chromium ZIP: detects Chrome/Brave (macOS, Windows, Linux), opens `chrome://extensions/`, prints the
  Load unpacked steps (`--browser chrome|brave`, `--dir`, `--dry-run`); `tests/unit/chromiumHelper.test.mjs` 8.

## 2. Local gates (Step 15a, re-verified 2026-12-28)

| Gate | Result |
|---|---|
| `browser-extension` `npm test` | 309/309 (re-run 2026-12-29; includes `tests/unit/autoAllow.test.mjs` 2; SafeSearch + YouTube header-rule tests) |
| `npm run test:crypto-vectors` | 11/11 (vectors regenerated 2026-12-29 with `youtubeRestricted: true`) |
| `npm run test:dataset` | 18/18 |
| `npm run typecheck` | exit 0 |
| `npm run lint` | `lint ok: 72 TypeScript files, 5 HTML pages, 2 manifests` (SafeSearch module added 2026-12-28) |
| `functions` `npm test` | 334/334 |
| `functions` `npm run test:browser-extension` (Firestore emulator) | 32/32 |
| `functions` `npm run test:browser-extension-step6` (Firestore emulator) | 6/6 |
| Android `Browser*` unit tests | 73/73 (re-run 2026-12-29 after ADR #377: `PolicySnapshot` `youtubeRestricted`, digest, publisher test; includes the `Browser*` package) |

**Re-run for 1.0.1 (2026-12-29, after #198):** `npm test` 312/312 (`summaryDetail.test.mjs` added by
#198); `test:crypto-vectors` 11/11; `test:dataset` 18/18; `typecheck` exit 0; `lint` `lint ok: 73
TypeScript files, 5 HTML pages, 2 manifests`. Android side unchanged since `b05801e`
(`BrowserDeviceSummaryTest` 6/6, recorded in the commit message). Re-run security gates: opengrep 0
findings (35 partially analyzed, 3 dirs skipped); gitleaks history 350 commits / 27.02 MB 0 leaks;
trivy **not re-run** — the vulnerability DB download timed out on a network outage, and the extension
lockfile dependency set is unchanged since the prior 0 HIGH/CRITICAL scan (`package-lock.json` diff =
two version fields only). `web-ext` is not installed on this machine — the Firefox manifest is covered
by the build's `validateManifest`, the unit suite and the packed 1.0.1 load (41/41).

**Re-run for 1.0.2 (2026-12-31, after the #214–#221 fix wave):** `npm test` **322/322**;
`test:crypto-vectors` 11/11; `test:dataset` 18/18; `typecheck` exit 0; `lint` `lint ok: 73
TypeScript files, 5 HTML pages, 2 manifests`; `functions` `npm test` **335/335**;
`test:browser-extension` (Firestore emulator) **38/38** (3 new: sites rows, 50-host cap,
SITE_BLOCKED alert job); `test:browser-extension-step6` **6/6**; Android JVM **3,323/0/0/0**
(21 new tests). Full gate ledger: `security-scans-2026-12-31.md` (Opengrep 676 files 0 findings,
Gitleaks 0 in history, Trivy app 47 baseline / functions 0 / extension 0, lint alone "No issues
found.").

**Step 15e wrap security gate (2026-12-29)** — ledger: `security-scans-2026-12-29.md`.
Opengrep 7 rules / 671 files / 0 findings; Gitleaks history 339 commits / 26.85 MB and tracked
HEAD export 22.31 MB 0 leaks (allowlist adds `browser-extension/build/` e2e profile and the
generated `crypto_vectors.json` fixture); Trivy functions + extension lockfiles 0, app lockfile
47 HIGH/CRITICAL (43H/4C, same tooling-classpath attribution; accepted guava CVE-2026-102554 on
runtime 33.3.1-android stands); Cloudflare security-audit guidance pass 0 confirmed findings;
Android lint `:app:lintDebug` alone — BUILD SUCCESSFUL 10m 45s, report "No issues found."
(0 errors / 0 warnings / 0 hints, baseline restored).

## 3. Packed-browser validation (§12.4, D7) — all five browsers pass on the pre-SafeSearch 1.0.0 zips

*The legs below ran on the Step 15c 1.0.0 zips (`01bf9f34…` / `6923427d…`). The final 1.0.0 zips were
rebuilt after the D5 SafeSearch group and again after the YouTube Restricted Mode header rule
(`a5a57e75…` / `702e72be…`, §1). The re-run on those rebuilt zips is recorded under "Re-run on the
rebuilt 1.0.0 zips (2026-12-29)" below — Firefox 41/41 PASS; Chromium 68/68 PASS.*

Harness: `browser-extension/step15/run-packed-validation.mjs` — extracts the zip, loads the unpacked
package in a fresh temp profile, drives the browser over CDP/geckodriver (no Playwright), runs the
checks against the live canary host (`myexodus-53804.web.app/_mx/health`, `/_mx/dnr-probe`) and the
fixture probe domain (`step15-block-probe.mxprobe.test`), and writes `step15/results/<browser>-packed.json`
(sha of the zip, browser UA/build, every check):

| Leg | Browser build | Zip sha256 | Result | Finished (UTC) |
|---|---|---|---|---|
| Chrome | 150.0.7871.125 (`/Applications/Google Chrome.app`) | `01bf9f34…` | 68/68 | 18:30 |
| Edge | 150.0.4078.99 (`/tmp/mx-browsers/apps/Microsoft Edge.app`, D7 archived vehicle) | `01bf9f34…` | 68/68 | 18:05 |
| Brave | 150.0.7871.186 (`/tmp/mx-browsers/apps/Brave Browser.app`, archived) | `01bf9f34…` | 68/68 | 18:06 |
| Opera | 150.0.7871.230 (`/tmp/mx-browsers/apps/Opera.app`, archived) | `01bf9f34…` | 68/68 | 18:07 |
| Firefox | 162.0.2 (`/tmp/mx-browsers/apps/Firefox.app`, buildId 20261218144139) | `6923427d…` | 41/41 | 18:07 |

The archived Edge/Brave/Opera builds are test vehicles only (D7); the product support floor stays
Chrome/Chromium ≥121, Firefox ≥149 on all OSes. Windows 11 reference runs are BLOCKED (no machine).

### Re-run on the rebuilt 1.0.0 zips (2026-12-29)

- **Firefox — PASS 41/41.** `run-packed-validation.mjs --family firefox --zip build/myexodus-firefox-1.0.0.zip`
  on `702e72be…98bc`, 2026-12-29 11:21:11–11:21:39 UTC, Firefox 162.0.2 (buildId 20261218144139) +
  geckodriver 0.36.0 re-downloaded to `/tmp/mx-browsers` (archive.mozilla.org DMG + the
  mozilla/geckodriver v0.36.0 release). `step15/results/firefox-packed.json`.
- **Chromium — PASS 68/68.** `run-packed-validation.mjs --family chromium --zip build/myexodus-chromium-1.0.0.zip`
  on `a5a57e75…0714`, 2026-12-29 11:36:02–11:37:15 UTC, Chrome 150.0.7871.125
  (`/Applications/Google Chrome.app`), extension id `ligapombmlleblhbppijhfapjgojlcjp`. The host is
  not macOS Accessibility-trusted (`autoAllow: "untrusted"`), so the harness clicks `#grant-access`
  and polls 45 s for the native host-permission dialog; the operator clicked Allow in the poll and
  the grant cascade passed. An earlier run in the same window scored 62/68 with the six
  grant-cascade checks failing because no Allow click landed (2026-12-29 11:25:28–11:27:15 UTC).
  `step15/results/chromium-packed.json`.
- **Harness pairing check corrected in the same change.** The old `pairing contains "Eight-digit
  confirmation code"` check passed on the Step 15c zips only because the pre-#188 CSS did not hide
  `[data-hidden]` phases — all phase copy leaked into `document.body.innerText` (fixed by #188's
  theme.css `display: none !important`). On the rebuilt zip the idle pairing page correctly hides
  the approved phase, so the check is now `pairing hides the approved-phase code copy until
  approved`: the packaged page still contains the copy (`document.body.textContent`) and the idle
  visible text does not show it. Chromium 68/68 includes this check passing on the rebuilt zip.
- **Not re-run on the rebuilt zips:** Edge/Brave/Opera (D7 archived vehicles, `/tmp` was cleaned —
  not re-downloaded). Their delta vs the Dec 28 legs is the SafeSearch/YouTube rule templates and
  the #188 pairing UI copy/CSS, covered by the 309/309 unit tests and the live Chrome 150 legs.

### Re-run on the 1.0.1 zips (2026-12-29, post-#198) — the release artifacts in §1

- **Firefox — PASS 41/41.** `run-packed-validation.mjs --family firefox --zip build/myexodus-firefox-1.0.1.zip --out step15/results/firefox-packed.json`
  on `eb129f8f…7826`, 2026-12-29 19:28:03–19:28:38 UTC, Firefox 162.0.2
  (`/tmp/mx-browsers/apps/Firefox.app`) + geckodriver 0.36.0.
- **Chromium — PASS 68/68.** `run-packed-validation.mjs --family chromium --zip build/myexodus-chromium-1.0.1.zip --out step15/results/chromium-packed.json`
  on `5b2d7dfc…e4ab`, 19:28:42–19:29:39 UTC, Chrome 150.0.7871.125
  (`/Applications/Google Chrome.app`), extension id `bmdnoahekhjcplmmiimmejhmknbgbekb` (temp profile);
  the operator Allow click landed in the 45 s host-permission poll (AX host untrusted).
- **Not re-run on 1.0.1:** Edge/Brave/Opera (archived D7 vehicles, not re-downloaded); the delta vs
  the 1.0.0 legs is the #198 status-truthfulness UI copy/state handling and the version string,
  covered by the 312/312 unit tests and the live Chrome 150 legs (§6.5).

### Re-run on the 1.0.2 zips (2026-12-31) — the release artifacts in §1 (all five browsers)

All five packed legs re-ran on the 1.0.2 zips (`run-packed-validation.mjs`, `step15/results/*-packed.json`):

| Leg | Browser build | Zip sha256 | Result | Window (UTC) | extId / notes |
|---|---|---|---|---|---|
| Firefox | 162.0.2 (`/tmp/mx-browsers/apps/Firefox.app`, buildId 20261218144139) | `bf79e58c…6737` | 41/41 | 13:20:06–13:20:46 | gecko id `myexodus-browser-extension@myexodus-53804.web.app` |
| Chrome | 150.0.7871.125 (`/Applications/Google Chrome.app`) | `6312a860…4b46` | 68/68 | 13:22:09–13:23:28 | `lfleabemmlniehcalcnlcmkgnofcknoh`, `grantPollMs 8184`, `autoAllow: "untrusted"` |
| Edge | 150.0.4078.99 (`/tmp/mx-browsers/apps/Microsoft Edge.app`) | `6312a860…4b46` | 68/68 | 13:23:52–13:24:59 | `dabkblbicccboagneomocfjkjnglmdeb`, `grantPollMs 3038`, `autoAllow: "untrusted"` |
| Brave | 150.0.7871.186 (`/tmp/mx-browsers/apps/Brave Browser.app`) | `6312a860…4b46` | 68/68 | 13:25:29–13:26:33 | `edgodidmlpjpcadmegjiaaedhimnmeae`, `grantPollMs 5698`, `autoAllow: "untrusted"` |
| Opera | 150.0.7871.230 (`/tmp/mx-browsers/apps/Opera.app`) | `6312a860…4b46` | 68/68 | 13:26:56–13:28:26 | `cjicjgbaefbkdcbngfafikfbamandijh`, `grantPollMs 22237`, `autoAllow: "untrusted"` |

- **Harness Firefox onboarding poll fix (same change):** the onboarding coverage check read the
  page after a fixed 400 ms sleep and flaked on the first 1.0.2 run (the async permission read
  sampled mid-load); it now polls up to 12 s for "Not covered" (`run-packed-validation.mjs`
  firefoxRun). The 41/41 above is the re-run after the fix.
- Every Chromium-family leg records `autoAllow: "untrusted"` — the operator Allow click landed in
  the 45 s host-permission poll each time (the poll durations above). All five legs record the
  manifest version 1.0.2 (popup renders `MyExodus v1.0.2`).

**What the 68 Chromium-family checks cover** — manifest contract (MV3, permission set, optional host
permission shape, canary origin, no content scripts, version matches zip); extension loads unpacked;
popup/options/onboarding/blocked/pairing page copy; service worker target; background runtime id and
manifest version; fresh install has no host access and zero dynamic rules; canary health 200 + echo +
probe 204 unarmed; options/onboarding Rev 2.2 coverage lines; blocked-page render (adult + generic, no
category echo); **Rev 2.2 private-window flow**: fresh install `isAllowedIncognitoAccess` false →
"Allow in Incognito" toggled ON (via `chrome.developerPrivate.updateExtensionConfiguration` from a
`chrome://extensions` tab) → coverage flips to Covered → site access granted through the options
button → probe rule armed from the service worker → normal-window navigation redirects to the block
page → incognito window opens and the navigation is redirected (matched domain never loads) → toggle
OFF → coverage back to Not covered → incognito window refused → normal-window blocking remains.

**What the 41 Firefox checks cover** — manifest contract (gecko id, strict_min_version 149.0,
`data_collection_permissions`, no service worker, `incognito: "spanning"`); temporary addon install
returns the stable gecko id; onboarding opens on install; onboarding/options copy incl. "Not covered"
and the "Run in Private Windows" steps; blocked adult page renders; fresh profile
`isAllowedIncognitoAccess` false; site access granted through the options button (the harness sets
`extensions.webextOptionalPermissionPrompts: false` in the test profile so the grant is not a native
prompt); probe rule armed; normal navigation redirects; **Rev 2.2 private-window flow**: private
window refused before enable → `about:addons` addon detail loaded → "Run in Private Windows" switched
to Allow → coverage reads Covered → `isAllowedIncognitoAccess` true → private-window navigation
redirects to the block page.

**Chromium incognito landing — known platform limitation (recorded, not a defect).** With Chrome 150
spanning, a DNR redirect of an incognito main frame to `chrome-extension://…/blocked.html` fires (the
matched domain never loads; target URL is the block page) but Chrome does not render extension-package
pages in incognito main frames — the tab shows `chrome-error://chromewebdata/`. Firefox renders the
block page in the private window. The Chromium checks therefore assert "blocked-error page or block
page" for the landing, and the block-page message handler covers counting for both families
(unit-tested). Practical consequence on Chrome: an incognito block is enforced but the user sees the
browser's blocked-page error, and the block-page display is not counted there.

## 4. Chromium host-permission prompt — measured finding and the auto-allow helper

- **No programmatic accept path exists.** `chrome.permissions.request({origins:['<all_urls>']})`
  (called only from the options/onboarding button click) opens the native
  `ExtensionInstallDialogView` whose buttons default to **Cancel** for `PERMISSIONS_PROMPT`
  (`extension_install_dialog_view.cc`); `permissions_api.cc` resolves ACCEPTED only on a real click
  (the only auto-accept is test-only `ScopedTestDialogAutoConfirm`). `chrome.developerPrivate`
  `addHostPermission`/`updateSiteAccess` are intersected with declared `host_permissions` and cannot
  grant `optional_host_permissions` `<all_urls>` (`permissions_updater.cc`).
- **Measured on this Mac (2026-12-28):** human Allow clicks resolved 2.5–19.5 s after the click on
  `#grant-access` (4 probe runs; HID idle time resets next to each grant). The first Chromium leg
  failed 63/68 on a 20 s poll; widening the poll to 45 s passed with `grantPollMs: 18168`.
- **Firefox needs no click** in the harness: the test profile pref `extensions.webextOptionalPermissionPrompts: false`
  auto-grants the optional prompt.
- **Auto-allow helper (all Chromium-family browsers).** `step15/auto-allow.swift` (+ `auto-allow.mjs`
  wrapper) is spawned by the harness with the browser PID before the grant click; it polls the
  process's AX windows for an enabled AX button titled "Allow" and presses it. It requires the host
  process to hold macOS Accessibility trust (`AXIsProcessTrusted()`); untrusted hosts degrade to a
  no-op (`mode: 'off' | 'untrusted'`) and the operator clicks Allow (the passing Chrome run records
  `autoAllow: "untrusted"`). Unit test: `tests/unit/autoAllow.test.mjs` (2).

## 5. Package and store validation (§12.7, §13.2)

- Browser-store contract: mv3 manifests validated by `scripts/lib/extension-manifest.mjs` (unit tests
  14 validator rejections + accepted spanning), Firefox AMO validation clean (`web-ext lint` 0/0/0),
  `data_collection_permissions` declares required `none` + optional telemetry categories, stable gecko
  id and `strict_min_version: "149.0"` present.
- Distribution per D2: Edge Add-ons, Opera Add-ons, Mozilla AMO (free); Chrome and Brave ship the
  GitHub Releases ZIP + `distribution/install-chromium-helper.mjs`. **Chrome/Brave GitHub Release
  published 2026-12-31** — `browser-extension-v1.0.2` prerelease in `Musila-ke/MyExodus-Releases`
  (published 13:50:36 UTC, target main) with `myexodus-chromium-1.0.2.zip` (`6312a860…4b46`),
  `myexodus-firefox-1.0.2.zip` (`bf79e58c…6737`) and `install-chromium-helper.mjs`
  (`dc703494…6417`, byte-identical to the 1.0.0/1.0.1 asset); sha256 matches §1. It supersedes
  `browser-extension-v1.0.1` (which carries a superseded note and stays as a prerelease;
  `browser-extension-v1.0.0` also stays as a superseded prerelease from 2026-12-29). Release notes
  say "Load unpacked", not a store install; prerelease — at publication `releases/latest`
  stayed `policy-000069` (verified; latest is now `policy-000070` after the v98 policy).
  **Store listing/submission is owner-gated** (needs the store developer accounts; real
  store extension IDs come from the listings and must be added to `MX_BROWSER_CHROMIUM_EXTENSION_IDS`
  for CORS, then the functions redeployed).

## 6. §17 / §18 status at Step 15 (PASS vs owner-gated / BLOCKED)

| Acceptance area (§17) | Status | Evidence |
|---|---|---|
| Full-catalogue DNR (Step 0), compiler, journal, budget, priorities | PASS | ADR #359–#360, #367 (0.1.0 build; unchanged 1.0.0 compiler) |
| Pairing/envelope/device auth/crypto vectors, revocation/unpair/uninstall | PASS (local + emulator) | crypto vectors 11/11, functions emulator 32/32 + 6/6, extension 304/304 |
| Telemetry/privacy/consent bounds | PASS (unit + emulator; packed checks on pages/canary) | `browser-extension-telemetry.md` |
| Private-window coverage (Rev 2.2) | PASS on packed builds (Chrome 150 + Firefox 162; Edge/Brave/Opera 68/68) | §3 above, `tests/unit/status.test.mjs` |
| Host-permission dialog on Chromium | PASS with operator click; AX auto-allow when host is Accessibility-trusted | §4 above |
| Packed-build five-browser suite, signed/packed artifacts 1.0.2 | PASS on the 1.0.2 zips (2026-12-31): Firefox 41/41; Chrome/Edge/Brave/Opera 68/68 each (operator Allow click, AX host untrusted); 1.0.1 and 1.0.0 re-runs in §3 history | §3 above + re-run, `step15/results/` |
| Secret/debug scan of the production package | PASS | §1 above |
| Production backend deploy (functions + env + control key) | PASS — deployed 2026-12-28 18:49 UTC (`mxBrowserApi`, `browserUninstallNotifyTrigger`, `browserUninstallNotifySweep`, hosting; env `functions/.env.myexodus-53804`), `mxBrowserApi` redeployed 18:53 UTC with `MX_BROWSER_CHROMIUM_EXTENSION_IDS=ghcgmgjnagdklahhcfnhjecoecigdfch`; CORS allow-origin verified for the listed ID, OPTIONS 204, unlisted origin rejected | runbook §2–§3 |
| Dataset v1 production publish | PASS — published 2026-12-28 18:50 UTC: version 1, 7 chunks, 3,165,998 B, pack sha256 `42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed`, etag `"68d795c76120280c6b731be790d4c272c332c3102d72e080f043381b26c85aa0"`; manifest body byte-identical to `manifest.jcs.txt`; pack 200 `application/gzip` immutable + conditional 304 | `browser-extension-dataset-publisher.md`, runbook §5 |
| Chrome/Brave GitHub Release + Firefox ZIP (D2) | PASSED 2026-12-31 — `browser-extension-v1.0.2` prerelease (`Musila-ke/MyExodus-Releases`, published 13:50:36 UTC, target main): `myexodus-chromium-1.0.2.zip` `6312a860…4b46` 638,561 B, `myexodus-firefox-1.0.2.zip` `bf79e58c…6737` 638,682 B, `install-chromium-helper.mjs` `dc703494…6417` 5,079 B — sha256 matches §1; `browser-extension-v1.0.1` carries a superseded note; prerelease keeps `releases/latest` at `policy-000069`. Earlier: `browser-extension-v1.0.0` prerelease 2026-12-29 | §5, runbook §6.4 |
| Store listings and submission (Edge/Opera/AMO) | OWNER-GATED | §5 above; runbook §6 |
| Windows 11 reference machine / 1,000-device load test | BLOCKED / NOT_RUN | D7 (no machine); load/perf measurements recorded for this Mac only |
| X6532 Android↔browser end-to-end user scenario (#186) | PASS live (2026-12-28/29) — paired → sync → block → telemetry → summary-card render; unpair request deny + approve, revoked cleanup + ack, uninstall signal + replay idempotency (§6.1); pairing consumed — re-pair needed for further browser legs | §6.1 below, task #186 |
| Browser partner alerts (#187) — permission loss + uninstall routed to the browser-rule partner | PASS live (2026-12-29) — PRIVATE_WINDOW_LOST, HOST_ACCESS_LOST and uninstall jobs `SENT` (attempts 1), `sent: 3` dispatches to the protection-visible pair; recipient phone render not observed (§6.2; re-run on the re-paired device 3de51e26… §6.3) | §6.2–§6.3 below, tasks #196/#197 |
| Live extension behavior matrix on real websites (X6532 toggles → policies → real sites, SafeSearch, YouTube, personal-rule create/delete, telemetry, logs, alerts) | PASS live (2026-12-29) — policy revisions 8–17, real-site blocks, SafeSearch + YouTube wire capture, telemetry docs, Cloud Run logs, 0 open Cloud Monitoring alerts (§6.3) | §6.3 below, task #197 |
| Blocked ("pause") page + Go back (DNR redirect appearance, per-category copy, history back, no-history blank, back-loop guard) | PASS live (2026-12-29) — 5 checks on Chrome 150, probe rules disarmed; shows reason copy, never hostname (§6.3) | §6.3 below, task #197 |
| Android partner notification on Netflix close/pause (#179) | PASSED (server-chain + receiver-wake trace, 2026-12-28 event) — RULE_CHANGE_ATTEMPT `5fa1fe9b…` UPDATED seq 1449 ACCEPTED → mailbox → outbox `SENT_TO_FCM` 06:44:47.989Z → Arsene phone sync-pass wake 06:44:48.700Z; three BLOCK_ATTEMPT events same chain; rendered notification not directly observed (§6.4) | §6.4, task #179 |

### 6.1 Live X6532 end-to-end leg (#186) — 2026-12-28/29

Owner signed in on the X6532 as `kevinmaingi470@gmail.com` (Firebase uid `WRtLqZ96…`, app 1.1.91)
and paired the browser extension from the phone. The phone's partner is uid `T0Xos…`
("Alpha", Samsung; Arsene is `aE9Ai…`) — pairing `T0XosROZtddr8ZHX3jsHeMJihto2_WRtLqZ96…`, status active.

- **Pair (browser side, then phone approval):** browser device `64738971-6178-4309-a860-73aa99eecd0a`
  (Chrome 150, `Chrome on macOS`) created and first synced 2026-12-28 20:18:50–51 UTC, paired to
  `WRtLqZ96…`, policy epoch `2aef129e…`. Prior device `42982cb2…` was already revoked.
- **Sync:** device synced policy revision 1 + dataset `1`, `activeRuleCount 2103` (the
  SafeSearch-inclusive count).
- **Block:** live CDP probe of an adult site redirected to
  `chrome-extension://ghcgmgjnagdklahhcfnhjecoecigdfch/blocked.html?category=adult`; a
  personal-rule probe blocked as `personal_rule`.
- **Telemetry:** block-page display counted and flushed →
  `browserTelemetryAccountDaily/WRtLqZ96…__2026-12-28` = `{adult: 6, personal_rule: 5}`
  (updated 20:48:36 UTC) and `__2026-12-29` = `{adult: 1}` (updated 21:04:38 UTC).
- **YouTube Restricted Mode through the signed policy (2026-12-29, ADR #377):** the X6532
  Restrict YouTube toggle was flipped OFF → ON → OFF while the extension synced each
  revision. Extension rev 1 (legacy 9-key policy, field absent = restricted on) → DNR 2104
  incl. rule `1090004` (`modifyHeaders` `YouTube-Restrict: Strict`, 5 hosts) and the CDP
  wire capture showed `youtube-restrict: Strict` on the `https://www.youtube.com/` document
  request; phone ON → rev 4 `youtubeRestricted: true` → 2104; phone OFF → rev 5
  `youtubeRestricted: false` → DNR 2103, no `modifyHeaders`, no header on the wire. The
  status stayed `protected` throughout; details in `browser-extension-safesearch-addendum.md`
  §6.
- **Partner summary:** `GET /api/v1/partner/browser-summary` is live (401 without Firebase
  Bearer). On the X6532 Partner tab → Category reports the `BrowserSummaryCard` renders
  ("Reported block-page displays received on this date", date `Dec 29, 2026`) — zeros for
  every category. That is the correct reading: `routes-partner.js` returns the **other**
  pairing member's (`T0Xos…`) daily counts, and `T0Xos…` has no browser; the counts above
  belong to `WRtLqZ96…` and would be shown on the partner's device.
- **Not verified:** positive-count display on the partner's own device (`T0Xos…`, Alpha's
  Samsung) — no access to that device.
- **Unpair request → Android Deny (2026-12-29 01:42–01:46 local, 22:42–22:46 UTC):** the extension
  options page "Request unpair" sent `MX_UNPAIR_REQUEST` → server `pendingUnpairRequest` created
  (`unpairRequestId 7126d878-4548-4e99-9244-34602b13e844`, `requestId 69fae8fb-…`); the X6532
  Desktop browsers pane showed "This browser asked to unpair. Denying keeps its current policy and
  rules." with Approve unpair / Deny; Deny tapped → phone message "Unpair request denied. The
  browser keeps its current policy and rules.", server `pendingUnpairRequest` cleared (`null`),
  `deviceStatus` stayed `paired`; extension DNR dynamic rules still 2103; live block probes still
  redirected (youjizz.com → `blocked.html?category=adult`, pornhub.com →
  `blocked.html?category=personal_rule`); those block-page displays flushed to
  `browserTelemetryAccountDaily/WRtLqZ96…__2026-12-29` = `{adult: 2, personal_rule: 2}`
  (`updatedAtServerMs 1798497948138` = 22:45:48 UTC), and no further telemetry upload followed
  the revocation wipe.
- **Unpair request → Android Approve (22:46 UTC):** the extension's local `unpairRequest` meta is
  not cleared by a deny (see Honest limits), so the options page button stayed disabled and the
  second request was sent through the runtime message `MX_UNPAIR_REQUEST` (`requestId 0340604f-…`);
  server `pendingUnpairRequest.unpairRequestId 2c8fdfab-4be5-4d09-a433-beee035112ca`; phone
  "Approve unpair" tapped → server `deviceStatus: revoked`, revocation receipt `receiptId
  1e2b35c8-ca5a-461a-b001-f775625d2a01` (`reasonCode approved_unpair`, `revokedAtServerMs
  1798497977397`, `controlKeyId control-key-2026-12-28`), `pendingUnpairRequest` null; both cards
  on the phone show "Revoked. It removes its rules the next time it connects."; `MX_SYNC_NOW` →
  `{ok:false, reason:'revoked'}` → cleanup ran: receipt fetched and verified against the pinned
  control key, `removeAllOwnedRules` → DNR dynamic rules 0, `POST revocation-ack` recorded
  (`ack.acknowledgedAtServerMs 1798498002124`, `remainingOwnedDynamicRuleCount 0`), local stores
  wiped (options page reload shows unpaired, "Pending unpair: None"). Live block probes no longer
  redirect (youjizz.com / pornhub.com stay on the original URL); a second `MX_SYNC_NOW` returns
  `{ok:false, reason:'not_paired'}` with no network.
- **Uninstall signal (22:49 UTC):** extension removed with
  `chrome.management.uninstallSelf({showConfirmDialog:false})` from the options page (same unload
  path as the Remove button) → Chrome opened the stored uninstall URL
  (`…/api/v1/browser/uninstall-signal/sLs68D-…`, persisted in Chrome Secure Preferences from the
  paired `/sync`) → capability hash `d594632e…` consumed (`consumedAtServerMs 1798498194629`),
  device `uninstallSignalReceivedAtServerMs 1798498194629`,
  `browserUninstallNotifications/64738971…` job `{notificationId
  6cc4641b-56a5-412a-b7b9-4fd2759016cb, status SENT, attempts 1, createdAtServerMs 1798498194629,
  lastSentAtMs 1798498198736}` (trigger dispatched ~4 s after creation); replay of the same URL →
  HTTP 200 neutral landing page ("MyExodus browser protection is no longer active in this
  browser.") with the job unchanged (attempts 1, same timestamps — no second job/notification).
  Extension no longer listed on `chrome://extensions`.
- **Pairing consumed:** device revoked + extension uninstalled — re-pair (reload the unpacked
  extension, pair again) is required before any further browser leg.
- **Honest limits of these legs:** the deployed backend is pre-#187 — the uninstall wake went to
  the active partner(s) via the old `activePartnersOf` route (no pairId), and the installed phone
  app 1.1.91 has no `PARTNER_UNINSTALL_SIGNAL` parser, so the wake is ignored on the device (the
  #187 browser partner alerts live leg is owner-gated with the #187 deploy + Android build); a
  phone Deny does not clear the extension's local `pendingUnpair` meta (the `/sync` response has
  no pending-unpair field), so the options page keeps showing "Pending unpair / Unpair request
  sent…" and its button stays disabled until a new pairing — the runtime message
  `MX_UNPAIR_REQUEST` still works. *(Superseded 2026-12-29: #187 backend deployed and build
  93/1.1.91 installed — the #187 live legs are §6.2.)*

### 6.2 Live #187 browser partner alerts leg (deployed backend, X6532 build 93/1.1.91) — 2026-12-29

After the #187 backend deploy (task #194: `firebase deploy --only functions,firestore:indexes` —
`browserPermissionNotifyTrigger` + `browserPermissionNotifySweep` created,
`browserUninstallNotifyTrigger`/`browserUninstallNotifySweep`/`mxBrowserApi` updated, the
`browserPermissionNotifications (status, attempts)` composite index deployed) and a fresh pairing on
Chrome 150 (device `d48fd82d-3b4c-4836-ace7-ccbf73ac2eb1`, owner account `WRtLqZ96…`, paired with a
temporary promoted manifest `host_permissions: ["https://myexodus-53804.web.app/*", "<all_urls>"]`
so host access reads `all_sites`), the three loss legs ran end-to-end:

- **Leg 1 — PRIVATE_WINDOW_LOST:** incognito access disabled via
  `developerPrivate.updateExtensionConfiguration({extensionId, incognitoAccess:false})` (the
  extension reloaded disabled → re-enabled through `chrome.management.setEnabled`); `MX_GET_STATUS`
  → `not_protecting`, `privateWindowCoverage: not_covered`; `MX_SYNC_NOW` → job
  `browserPermissionNotifications/f108fd4a-cd57-4a7b-8784-01dc4be1baca`
  `{deviceId: d48fd82d-…, accountUid: WRtLqZ96…, kind: PRIVATE_WINDOW_LOST, status: SENT, attempts: 1,
  createdAtServerMs: 1798540254511, lastSentAtMs: 1798540259092}`; function log
  `permission_alert_notify {device: 3c0aa898d81f, kind: PRIVATE_WINDOW_LOST, status: SENT, sent: 3}`.
- **Leg 2 — HOST_ACCESS_LOST:** manifest restored to the narrow `host_permissions` (no
  `<all_urls>`) and reloaded; `chrome.permissions.remove({origins:['<all_urls>']})` returned true
  (the optional grant was held); `MX_GET_STATUS` → `hostAccess: missing`; `MX_SYNC_NOW` → job
  `browserPermissionNotifications/f21605fa-a58a-47d6-b730-645d64e69080`
  `{kind: HOST_ACCESS_LOST, status: SENT, attempts: 1, createdAtServerMs: 1798540400670,
  lastSentAtMs: 1798540401539}`; log `permission_alert_notify` sent: 3. Device doc after legs 1–2:
  `hostAccess: missing`, `privateWindowCoverage: not_covered`, `deviceStatus: paired`.
- **Leg 3 — uninstall:** `chrome.management.uninstallSelf({showConfirmDialog:false})` → Chrome
  opened the stored uninstall-signal URL (capability consumed; neutral landing "MyExodus browser
  protection is no longer active in this browser.") → job
  `browserUninstallNotifications/d48fd82d-3b4c-4836-ace7-ccbf73ac2eb1`
  `{notificationId: eedaee3c-d5c5-48ff-acf0-82345868afab, status: SENT, attempts: 1,
  createdAtServerMs: 1798540520591, lastSentAtMs: 1798540524553}`; device doc
  `uninstallSignalReceivedAtServerMs: 1798540520591`; log `uninstall_notify {device:
  3c0aa898d81f, status: SENT, sent: 3}`.
- **Recipient:** `categorySharingConsent/WRtLqZ96…` = `protectionSharing: true`,
  `protectionPairIds: ["WRtLqZ96…_aE9Ai…"]` (the Arsene account — the Alpha pair
  `T0Xos…_WRtLqZ96…` is not protection-visible, so it received nothing); `sent: 3` = Arsene's
  three eligible FCM installations in both logs.
- **Honest limits:** the rendered notification on Arsene's phone was not observed — no access to
  that device; delivery is evidenced by the dispatch logs (`sent: 3`) and the jobs' `SENT`
  status. The X6532 (owner account, now on build 93/1.1.91 carrying the #187 parser/copy) is not
  a recipient of its own browser device's alerts. The Android parser/notification path is
  JVM-tested (`PartnerPushParserTest` 26/26, `PartnerNotificationsTest` 52/52).
- **Pairing consumed:** the uninstall leg removed the extension; the e2e Chrome profile has no
  extension and needs re-pairing before any further browser leg. The e2e manifest was restored to
  the original narrow `host_permissions` (promoted copy kept at `/tmp/e2e-manifest.promoted.json`).

### 6.3 Live behavior matrix on real websites + blocked page (re-paired device `3de51e26…`) — 2026-12-29

After §6.2 consumed the `d48fd82d` pairing, the e2e Chrome 150 profile was re-paired (device
`3de51e26-84af-4eef-9917-16d224851cbd`, owner `WRtLqZ96…`, 32 personal rules from the phone, adult ON;
gambling, social, Restrict YouTube OFF → rev 7) and relaunched with real DNS (`mx-relaunch-real.mjs`).
Phone toggles were changed live on the X6532 Category blocking pane; each publish landed as a signed
policy pulled with `MX_SYNC_NOW`.

- **Gambling ON → rev 8:** DNR 2103 → 2631. `stake.com`, `betway.com` → `blocked.html?category=gambling`
  ("Betting is blocked · MyExodus") + events batch `{gambling countDelta 1, policyRevision 8}` HTTP 200.
  `bet365.com` → `category=adult`: the published dataset v1 lists bet365/1xbet in both adult and
  gambling, and adult priority 130 > gambling 120 so the label is deterministic (dataset classification
  quirk, not an extension bug).
- **Social ON → rev 9 (all toggles true):** DNR 2635. `facebook.com`, `instagram.com`, `tiktok.com` →
  `blocked.html?category=social` ("Social media is blocked · MyExodus") + `{social countDelta 1,
  policyRevision 9}` HTTP 200.
- **Adult OFF:** DNR 2635 → 597 (adult rules + SafeSearch gone; personal 32 + gambling + social stay).
  An adult-listed domain not in personal rules was not blocked; no search rewrite. `pornhub.com` still
  → `blocked.html?category=personal_rule` (the phone's 32-item personal batch). **Adult ON restored:**
  2635 (adult 1017 redirect + gambling 264 + social 2 + personal 32 + 4 SafeSearch rewrite rules).
- **SafeSearch live (real network):** Google `?q=porn` → `?q=porn&safe=active`; Bing → `adlt=strict`;
  DuckDuckGo → `kp=1`; Yandex `yandex.com/search` → `familysearch.yandex.ru/search` (host rewrite;
  captcha expected for automation).
- **YouTube Restrict ON → rev 12:** DNR 2636, +1 `modifyHeaders` rule (ID `1090004`); the real
  `https://www.youtube.com/` document request carries `YouTube-Restrict: Strict` on the wire
  (`requestWillBeSentExtraInfo`); `accounts.google.com` carries none. Toggle OFF (earlier run on the
  same pairing, rev 2 → 7) returned DNR to 2103 with the header absent.
- **Personal-rule lifecycle from the phone:** added `example.com` on the X6532 (Add website →
  "Block all day" → Save) → rev 13 → personal rules 32 → 33 (DNR 2636 → 2638) → navigation →
  `blocked.html?category=personal_rule`, title "This site is blocked · MyExodus", telemetry batch
  `personal_rule countDelta 1, policyRevision 13`; deleted on the phone → rev 14 → personal 32 →
  `example.com` loads "Example Domain".
- **Baseline restored → rev 17:** toggles back to adult ON; gambling, social, Restrict YouTube OFF;
  DNR 2103 (`block` 1050 + adult redirect 1017 + personal_rule redirect 32 + 4 SafeSearch).
- **Telemetry (Firestore, read 12:29 UTC):** `browserTelemetryAccountDaily/WRtLqZ96…__2026-12-29` =
  `{gambling: 3, personal_rule: 7, adult: 11, social: 4}`; `browserTelemetryDeviceDaily/3de51e26…__2026-12-29`
  = `{gambling: 3, adult: 6, personal_rule: 4, social: 4}`; device acked policy rev 12; events batches
  posted to `POST /api/v1/browser/devices/3de51e26…/events` HTTP 200 (17 batches).
- **Server logs (Cloud Logging REST):** 5× `POST /api/v1/android/browser-devices/:deviceId/policy`
  HTTP 200 between 12:14 and 12:24 UTC (phone-published policies); events batches 200.
- **Cloud Monitoring:** 93 alerts CLOSED, 0 OPEN.
- **#187 re-run on the re-paired device (12:56–13:02 UTC):** PRIVATE_WINDOW_LOST
  `browserPermissionNotifications/e071f062-1288-4216-be09-7ad83f271bcc` SENT attempts 1 (created
  12:56:23, sent 12:56:27), log `permission_alert_notify {"status":"SENT","sent":3,"kind":"PRIVATE_WINDOW_LOST"}`;
  HOST_ACCESS_LOST `browserPermissionNotifications/fd33eaf3-f0b8-4ac3-b15c-dc3bd8dcb42d` SENT attempts 1
  (13:01:41 → 13:01:42), `sent: 3`; uninstall
  `browserUninstallNotifications/3de51e26-84af-4eef-9917-16d224851cbd` notificationId
  `582a436a-69f9-4d3e-b588-89408890aab6` SENT attempts 1 (13:02:07 → 13:02:14), log
  `uninstall_notify {"status":"SENT","sent":3}` 13:02:15; device `uninstallSignalReceivedAtServerMs
  1798549327625`. Recipient consent `categorySharingConsent/WRtLqZ96…` = `protectionSharing: true`,
  `protectionPairIds: ["WRtLqZ96…_aE9Ai…"]` → `sent: 3`.
- **Blocked ("pause") page + Go back — live test after the uninstall leg (unpaired, promoted manifest
  for host access):** probe DNR redirect rules (IDs 990001–990004, outside the extension's owned
  rule-ID ranges) mirroring the compiler's redirect shape (adult 130, gambling 120, social 110,
  personal_rule 500; `requestDomains` `mxpause-{adult,gambling,social,personal}.test`,
  `resourceTypes: ["main_frame"]`):
  - **A (history back):** tab at `https://example.com/` → navigate `http://mxpause-adult.test/start`
    → `blocked.html?category=adult` — title "Adult content is blocked · MyExodus", h1 "Adult content
    is blocked", "Go back" visible (data-hidden removed), historyLength 2 → real mouse click on
    "Go back" → back to `https://example.com/` ("Example Domain", document visible).
  - **B (no history):** fresh tab at `blocked.html?category=social` (historyLength 1) → click →
    `about:blank`.
  - **C (back-loop guard):** blocked → Go back to example.com → re-entered a blocked page within
    1.5 s → `about:blank`.
  - **D (copy per category):** adult / gambling / social / personal_rule / unknown (`weird-value` →
    generic "Site blocked") all render the right title, message and "Go back" button.
  - Probe rules disarmed → 2103 dynamic rules remain (2107 before, 2103 after). The first attempt
    failed because the reloaded extension had the narrow manifest (no host access → redirect rules do
    not apply — the Step 0 measured fact); after the promoted manifest (`hostAccess: all_sites`) the
    redirect fired.
  - **Phone personal-rule pause screen:** after the reload the persisted rev-17 rules still held the
    32 personal rules; navigating to `https://www.pornhub.com/` (a phone personal rule) →
    `blocked.html?category=personal_rule`, title "This site is blocked · MyExodus" (screenshot
    `/tmp/mx_blocked_personal.png`; social `/tmp/mx_blocked_social.png`).
  - **Copy semantics:** the pause screen shows the reason, never the hostname — `blocked.html` reads
    only `?category=` (fixed enum); plan §4.13/§8.12 forbid reading the referrer/destination
    URL/history. Category pages name the category in the body ("…(Adult content)"); a personal rule
    says "You chose to block this website with MyExodus"; unknown categories get the generic copy
    and no telemetry.
- **Honest limits:** the recipient phone render of the #187 alerts is still not observed (no access
  to Arsene's device; delivery evidenced by `SENT` + `sent: 3`); the blocked-page tests ran unpaired
  with probe rules matching the compiler's redirect shape (pairing was consumed by the uninstall leg)
  — the phone-created-rule → pause-screen path is separately proven live at rev 13 (example.com);
  dataset v1 dual-lists some gambling domains in adult (bet365/1xbet) so their pause screen says
  "Adult content is blocked".

### 6.4 Android partner notification on Netflix close/pause (#179) — read-only 2026-12-28 trace, 2026-12-29

Read-only trace of the 2026-12-28 06:43–06:48 UTC window: owner `WRtLqZ96…` (install `1c0db12d-…`, app 1.1.90/92) → Arsene `aE9Ai9k6…` (install `60690478-…`, app 1.1.88/90).

- **Owner act:** recovery-tool unlock of the Netflix rule → `blocking rule_update "ok"` 06:44:42.383Z (owner telemetry); `unlockRule` sets `blockExpiresAt = now − 1` through `RulesRepository.updateRule` (`RecoveryScreen.kt:1082`), which journals `RuleChange.UPDATED` → `RULE_CHANGE_ATTEMPT`.
- **Signed ledger:** `partnerEvents/WRtLqZ96…/installations/1c0db12d-…/events/5fa1fe9b-9c18-451a-9ef6-db4f8f0a16b6` — kind `RULE_CHANGE_ATTEMPT`, safeMetadata `{"ruleChange":"UPDATED"}`, sequence 1449, status `ACCEPTED`, deviceOccurredAtMs 1798440282344 (06:44:42.344Z), receivedAt 1798440287168, recipientKeyIds `[UwUO74gL…]`.
- **Outbox:** `partnerNotificationOutbox/5fa1fe9b…__60690478-…` — RULE_CHANGE_ATTEMPT → aE9Ai9k6, createdAt 06:44:47.168Z, `SENT_TO_FCM` sentAt 1798440287989 (06:44:47.989Z), attempts 1, lastErrorCode null.
- **Mailbox:** `partnerMailboxes/aE9Ai9k6…/messages/5fa1fe9b…__60690478-…` — createdAt 1798440287168, kind RULE_CHANGE_ATTEMPT, payload 260 chars, pairId `WRtLqZ96…_aE9Ai9k6…`, recipientKeyId `UwUO74gL…` (key doc ACTIVE, revision 2, ownerUid aE9Ai9k6…, installationId 60690478-…).
- **Receiver wake:** Arsene device telemetry `partner push_registration "ok_eligible"` 06:44:48.700Z — 0.71 s after `SENT_TO_FCM`. `runPartnerSyncPass` registers the push installation and then runs the pass whose account-scoped mailbox pull runs every pass (`PartnerSyncCoordinator.kt:279`); `PartnerMailboxReceiver` dispatches the delivered document to `PartnerRuleChangeProjection.onDelivered` → feed row + `PartnerNotifications.notifyRuleChanged` (wiring: `PartnerDeliveryModule.kt:117`).
- **Same-window BLOCK_ATTEMPT chain (3 events, each ACCEPTED → `SENT_TO_FCM` → Arsene wake):** `cfb8a639…` mailbox 06:43:42.537Z → sent 06:43:46.962Z → wake 06:43:49.133Z; `3ce9d92a…` 06:45:16.387Z → 06:45:17.174Z → 06:45:17.354Z; `ecda0eca…` 06:48:01.553Z → 06:48:03.079Z → 06:48:04.130Z.
- **Honest limit:** no receive-side "notification displayed" diagnostic exists (`PartnerNotifications` / `PartnerRuleChangeProjection` record nothing after a successful post), and Arsene's phone screen is not observable. Delivery is evidenced by the accepted ledger event, the mailbox message, the `SENT_TO_FCM` receipt, and the phone's sync-pass wake 0.71 s after the send — the rendered notification itself was not observed.

### 6.5 Live capability matrix re-run on re-paired device `eb31ffa6…` (#205) — 2026-12-29

After §6.3's uninstall leg consumed that pairing, the e2e Chrome 150 profile was re-paired (device
`eb31ffa6-1423-42ba-b77a-39a2f4d32d40`, owner `WRtLqZ96…`, 32 personal rules from the phone, adult ON;
rev 21 baseline, DNR 2103) with an unpacked build carrying the #198 UI code and the extension matrix
was re-run end to end from the phone toggles:

- **Restrict YouTube ON → rev 22:** DNR 2104 incl. rule `1090004`; the live `https://www.youtube.com/`
  document request carries `YouTube-Restrict: Strict` on the wire (`Network.requestWillBeSentExtraInfo`);
  OFF → rev 23 → DNR 2103, rule gone.
- **SafeSearch (adult ON, real searches):** Google `/search?q=test` → `&safe=active`; Bing →
  `&adlt=strict`; DuckDuckGo → `&kp=1`; Yandex → `familysearch.yandex.ru`.
- **Incognito window (CDP browser context, incognito access toggled on the e2e profile via
  `chrome.developerPrivate.updateExtensionConfiguration`):** `porn.com` → redirect to
  `blocked.html?category=adult` (Chrome renders the landing as `chrome-error://chromewebdata/` — the
  known §3 platform limitation, the matched domain never loads); `example.com` loads; `instagram.com`
  loads (social OFF). Normal-window blocking verified in the same run; after the leg the incognito
  toggle was turned back OFF and privateWindowCoverage returned to not_covered.
- **Personal-rule lifecycle:** added `example.com` on the X6532 (Block all day, partner Ceo Arsene) →
  rev 24 → 33 `personal_rule` redirect rules (32 → 33), navigation → `blocked.html?category=personal_rule`;
  deleted on the phone → rev 25 → 32 rules, `example.com` loads. The existing 32 rules were untouched.
- **Telemetry (Firestore, 19:03–19:20 UTC):** `browserTelemetryDeviceDaily/eb31ffa6…__2026-12-29`
  snapshot `{gambling 2, personal_rule 3, adult 5, social 4}` (19:03:14Z);
  `browserTelemetryAccountDaily/WRtLqZ96…__2026-12-29` = `{adult 16, gambling 5, social 8,
  personal_rule 12}` (19:20Z). The partner summary endpoint (`GET /api/v1/partner/browser-summary`,
  `routes-partner.js` `partnerSummary`) reads the account daily row → the Android report card
  (`partner_reports_browser_title` "Reported block-page displays received on this date", approximate
  note, category rows incl. "Personal blocks") renders those counts, never domains/URLs. **Block-page
  hits do not push per-event partner alerts** — they aggregate into this daily report by design.
- **#187 alert legs on the re-paired device (19:13–19:17 UTC):** PRIVATE_WINDOW_LOST job
  `browserPermissionNotifications/b0bebfcd-64db-43d5-9038-88e600a20f5c` SENT attempts 1 (created
  19:13:03Z; log `permission_alert_notify {"status":"SENT","sent":3,"kind":"PRIVATE_WINDOW_LOST"}`
  19:13:07Z); HOST_ACCESS_LOST job `browserPermissionNotifications/a57f4aae-b05a-40d6-879e-2a215d197be2`
  SENT attempts 1 (created 19:15:05Z; log 19:15:06Z, `sent: 3`); host access restored through the
  options grant button → device doc `hostAccess all_sites` (no recovery alert job exists — none
  designed); uninstall job `browserUninstallNotifications/eb31ffa6-1423-42ba-b77a-39a2f4d32d40`
  notificationId `14f5c56f-854c-4c1c-be61-c6958c29599a` SENT attempts 1 (created 19:17:14Z; log
  `uninstall_notify {"status":"SENT","sent":3}` 19:17:20Z); device `uninstallSignalReceivedAtServerMs
  1798571834064`, `deviceStatus paired`, `activePolicyRevision 25`, `extensionVersion 1.0.0` (this leg
  ran on the pre-1.0.1 build), `browserLabel "Chrome on macOS"`. Recipient consent
  `categorySharingConsent/WRtLqZ96…` = `protectionSharing true`, `protectionPairIds ["WRtLqZ96…_aE9Ai…"]`
  → Arsene's pair only (Alpha is not in `protectionPairIds`); `sent: 3` = Arsene's 3 installations.
- **Health snapshot (19:20:59Z):** device `eb31ffa6…` paired, enforcement active, hostAccess all_sites,
  privateWindowCoverage not_covered, policy rev 25, dataset v1, `uninstallSignalReceivedAtServerMs
  1798571834064`; X6532 app events latest `blocking a11y_connected` appVersion 1.1.92; Cloud Monitoring
  alerts check not repeated in this run.
- **Cleanup:** phone toggles restored (Adult ON; Social/Betting/News/Shopping/Video/Restrict YouTube
  OFF; Share with partner ON; Share website blocking status ON); example.com rule deleted; rotation
  guard PASS on wireless `192.168.0.106:5555` (accelerometer_rotation=0); the uninstall leg uninstalled
  the e2e extension (pairing consumed again; manifest stays narrow); stale Chrome targets closed.
- **Honest limits:** the #187 recipient phone render still not observed (no access to Arsene's device;
  delivery evidenced by `SENT` + `sent: 3`); Chrome incognito block renders `chrome-error://chromewebdata/`
  (known, §3); the matrix ran on the pre-1.0.1 build (the deployed code was identical except the #198
  UI copy, which the 1.0.1 bump rebuilt and the packed 1.0.1 legs re-validated — §3).
  `browserTelemetryAccountDaily` includes earlier same-day counts from §6.3's device (account-scoped
  daily row), so the account total is not exclusive to this session.

## 7. Honest limits and open items

- **D5 SafeSearch addendum — implemented 2026-12-28 (ADR #376), YouTube Restricted Mode
  2026-12-29 (ADR #377)** — `browser-extension-safesearch-addendum.md`: 4 DNR transform rules
  (Google/Bing/DuckDuckGo query rewrite, Yandex host) plus 1 `modifyHeaders` rule (ID
  `1090004`, `YouTube-Restrict: Strict` on the 5 phone `youtube_strict` hosts), priority 100,
  IDs 1090000–1090999; rewrite group gated by `categoryToggles.adult`, header rule also by the
  additive `youtubeRestricted` policy field (phone toggle; absent = on, no extension toggle);
  verified live on Chrome 150 (real searches 2026-12-28; header on the wire 2026-12-29, X6532
  toggle ON/OFF); not mirrored: `edge_sidebar` only (documented gap); no Firefox packed leg
  for the transform / `modifyHeaders` readback shapes (unit-tested).
- **Blocked ("pause") page live test (§6.3, 2026-12-29):** five checks passed on Chrome 150 with
  probe DNR redirect rules (IDs 990001–990004) armed from the service worker in an unpaired extension
  (promoted manifest for host access); rules disarmed at the end (2103 remain). The pause screen
  shows reason copy only — never the hostname (plan §4.13/§8.12); a personal rule says "You chose to
  block this website with MyExodus", category pages name the category.
- **Chrome incognito block page renders as `chrome-error://chromewebdata/`** (enforced, not counted);
  see §3.
- **Auto-allow AX helper needs macOS Accessibility trust** for an unattended run; until granted the
  harness records `autoAllow: "untrusted"` and waits up to 45 s for an operator Allow click.
- **Packed re-run on the rebuilt 1.0.0 zips (2026-12-29):** Firefox 41/41 PASS on `702e72be…98bc`;
  Chromium 68/68 PASS on `a5a57e75…0714` after the operator clicked Allow in the 45 s poll (AX host
  untrusted). Edge/Brave/Opera were not re-downloaded; the harness pairing check was corrected for
  the #188 hidden-phase fix. Details in §3 re-run.
- **Extension 1.0.1 artifacts (2026-12-29):** the 1.0.0 GitHub prerelease assets predated commit
  `b05801e` (#198) and were superseded — `browser-extension-v1.0.1` carries the rebuilt zips
  (`5b2d7dfc…e4ab` / `eb129f8f…7826`) re-validated by the packed legs (§3) and the unit gates (§2).
  `browser-extension-v1.0.0` stays as a prerelease with a superseded note on its body. Download
  visibility is aggregate only: GitHub's asset `download_count` via the anonymous Releases API
  (`https://api.github.com/repos/Musila-ke/MyExodus-Releases/releases/tags/browser-extension-v1.0.1`)
  and the `extensionVersion` reported to `browserDevices` per paired device — there is no
  per-download identity. No in-extension self-update exists: updating is re-download + reload
  unpacked (Chromium) or the store when listings exist.
- **Extension 1.0.2 artifacts (2026-12-31):** `browser-extension-v1.0.2` (prerelease) carries the
  #214–#221 fix-wave zips (`6312a860…4b46` / `bf79e58c…6737`) re-validated by all five packed legs
  (§3) and the unit gates (§2). `browser-extension-v1.0.1` is marked superseded. The extension ID in
  an existing Chrome profile does not change (manifest `key` unchanged — the unpacked reload keeps
  its pairing; the owner replaced the folder contents and clicked Reload, no re-pair). The live
  `~/Documents/MyExodus Extension/` copy was replaced in place with the 1.0.2 zips and unpacked
  folder; the Drive-ready upload subfolder is `MyExodus Browser Extension v1.0.2/` (both zips +
  helper + README.txt, hash-verified against `browser-extension-v1.0.2`). No in-extension
  self-update: updating is re-download + reload unpacked (Chromium) or the store when listings
  exist.
- **No extension remote diagnostics rail** through Step 14 (closed-token console warnings + local
  bounded telemetry only); `diagnostics-coverage.md` notes it.
- **#187 browser partner alerts live legs (§6.2, 2026-12-29):** the three jobs (`PRIVATE_WINDOW_LOST`,
  `HOST_ACCESS_LOST`, uninstall) reached `SENT` with `sent: 3` dispatches to the protection-visible
  Arsene pair; the rendered notification on Arsene's own phone was not observed (no access to that
  device). The host-access leg required a temporary promoted manifest carrying `<all_urls>` in
  `host_permissions` to reach `all_sites` before the loss; the shipped 1.0.0 zips keep the narrow
  `optional_host_permissions` `<all_urls>` flow. The e2e Chrome pairing was consumed by the
  uninstall leg.
- **Store signing identities** (Edge/Opera/AMO listing IDs) are recorded only when the listings exist;
  never invented.
- **#179 partner notification trace (§6.4, 2026-12-29):** delivery is evidenced through the server
  chain (accepted ledger event, mailbox message, `SENT_TO_FCM`) plus Arsene's phone sync-pass wake
  0.71 s after the send; the rendered notification on his phone was not directly observed — there
  is no receive-side "notification displayed" diagnostic and no access to that device.
