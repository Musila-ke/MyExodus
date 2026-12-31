# Security scans and final gates — 2026-12-31 (fix wave #214–#221 wrap)

Final-wrap ledger for the 2026-12-31 fix wave (working tree on `dev`, commit at wrap):
DNS retry hedge + exhaustion debounce (#214), canonical website domains + already-paired
guard + push-wake diagnostics (#215), Rules & blocks copy clarification (#216), per-host
block reporting (#217), schedules/daily-limits research note (#218), 1-minute extension
sync (#219), site-blocked partner push (#220), delete control for revoked/removed browser
devices (#221). Every tool ran against this working tree on 2026-12-31
~14:30–15:30 EAT. Tool versions unchanged: Trivy 0.77.0, Opengrep 2.2.0, Gitleaks 8.30.1.
SonarQube was **not** re-run (the 2026-12-05 scan stands as the baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **676 files, 0 findings**; 34 files partially analyzed, 3 dirs skipped (known
  Kotlin-parser limitation, same class as before). Covers the extension TypeScript,
  functions JS and Android Kotlin changes of the wave.

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` (56.31 MB scanned, 8.4 s) — **2 flags,
  both `functions/.env.myexodus-53804`** (the gitignored local production env file;
  deliberately NOT allowlisted). Identical to the 2026-12-29/30 baseline.
- History unchanged since the last commit (the wave is uncommitted); the 2026-12-30
  history scan (353 commits / 27.08 MB) stands with 0 leaks.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29/30 (no
  dependency change; accepted-risk posture unchanged, see
  `security-scans-2026-12-29.md`).
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 5m 14s**;
  **3,323 tests / 0 failures / 0 errors / 0 skipped** (result XML aggregate; last wrap
  3,302 + 21 new tests: `BrowserDevicesRepositoryTest` 6, `BrowserRuleDomainsTest`,
  `UpstreamExhaustionGateTest`, `DnsUpstreamPolicyTest`, `PartnerPushParserTest`,
  `PartnerNotificationsTest`, `PartnerPresentationTest`, `PartnerDashboardSourceTest`,
  `BrowserApiClientTest`, `BrowserSummaryRepositoryTest`, `AppRulesStoreMigrationTest`).

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 13m 6s**;
  `app/build/reports/lint-results-debug.txt` (regenerated 15:21 EAT):
  **"No issues found."** — 0 errors / 0 warnings / 0 hints (`lint-results-debug.xml`
  has 0 `<issue>`). Run alone (no tests in the same Gradle invocation).

## Functions and emulator suites (re-confirmed on the pre-deploy tree)

- `npm test` (functions): **335 / 335 pass**.
- `npm run test:browser-extension` (Firestore emulator, `demo-myexodus-browser-extension`):
  exit 0, all tests pass (38 tests incl. the 3 new: sites rows + 50-host cap + validation,
  SITE_BLOCKED cooldown/prune/wake payload, partner-summary sites).
- Extension unit gates in `browser-extension`: `npm test` **322 / 322 pass**;
  `npm run typecheck` exit 0; `npm run lint` ok (73 TypeScript files, 5 HTML pages,
  2 manifests).

## Cloudflare security-audit skill (guidance mode) — diff review of the wave

Reviewed trust-boundary surfaces in the wave diff: DNS hedge/gate (`DnsUpstreamPolicy`,
`UpstreamExhaustionGate`, `DnsSinkholeVpnService`), editor canonicalization
(`BrowserRuleDomains`, `RuleEditor`, `BatchEditor`, `PolicySnapshotBuilder`), extension
`already_paired` guard and pairing UI (`flow.ts`, `pairing.ts`, `messages.ts`), host
reporting path (`blockPageMessage.ts`, `outbox.ts`, `batcher.ts`, `ruleCompiler.ts`,
`blocked.ts`, server `routes-telemetry.js`/`routes-partner.js`/`validators.js`/`store.js`),
site-blocked push (`browser-alerts.js`, `PartnerPushParser`, `PartnerMessagingService`,
`PartnerNotifications`), device dismiss (#221 `BrowserDevicesRepository`,
`DismissedBrowserDeviceStore`, `BrowserProtectionPane`). **0 confirmed findings.**
Observations (not findings): the host crosses to the partner only for `personal_rule`
reports (Decision 12 amendment; validated both ends with the same label/punycode contract,
other categories reject a host); the cooldown doc is full-doc replace (no `merge: true`);
the SITE_BLOCKED job is queued inside the ingest transaction; replayed/duplicate batches
do not re-queue alerts; dismiss is local-only per account and refuses active devices
(`DEVICE_STATE_CONFLICT`); new diagnostics carry closed tokens only (ADR #349).

## Plan fidelity (wave sweep)

- The wave covers owner-approved issues #214–#221 from `owner-issues-2026-12-30.md`;
  ADR #383 records #214–#220, ADR #384 records #221; #218 is a research note only
  (`browser-extension-policy-sync.md` §12). No plan file was edited (untracked plans
  stay untouched). Device legs, Firebase deploy, extension 1.0.2 and app v97
  publication are recorded in `owner-issues-2026-12-30.md` / `app-update-channel.md`
  at wrap.

---

# v98/1.1.96 wrap (ADR #385 — Category reports source labels)

Second wrap of the day on top of the #214–#221 commit: ADR #385 reworks the partner's
Category reports page per the owner's complaint — the "Reported block-page displays
received on this date" section is removed, laptop-browser blocked-category counts sit in
the same day card beside the phone's with source labels (`Phone: %1$s` via
`partner_reports_phone_counter`; `Laptop browser:` on browser lines and browser-only hero).
Tools re-run in the v98 working tree (version bumped to 98 / 1.1.96, otherwise the same
diff). Tool versions unchanged: Trivy 0.77.0, Opengrep 2.2.0, Gitleaks 8.30.1.

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **676 files, 0 findings**; 34 partially analyzed, 3 dirs skipped (same Kotlin-parser
  limitation as v97 wrap).

## Gitleaks (secrets)

- `gitleaks dir . --redact -v` — **56.34 MB, 2 flags, both `functions/.env.myexodus-53804`**
  (gitignored local production env, deliberately NOT allowlisted). Baseline identical.

## Trivy (dependencies)

- **App** — `app/gradle.lockfile`: **47 findings (43 HIGH, 4 CRITICAL)** — baseline
  identical to the v97 wrap above (no dependency change).
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 11m 32s**;
  **3,323 tests / 0 failures / 0 errors / 0 skipped**, 343 classes. New in this wrap:
  `CategoryReportsViewTest.browserSummaryFailure_hidesBrowserCounters_keepsThePhoneHero`
  and `browserSummaryWithOnlyPersonalRuleCounts_showsTheEmptyState` (+ the `phoneCount()`
  helper; the rendered default test asserts "Phone: 28 blocked requests").

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 16m 3s**; `lint-results-debug.txt`:
  **"No issues found."** — 0 errors / 0 warnings / 0 hints (`lint-results-debug.xml` has
  0 `<issue>` elements; the 1 grep hit was the `<issues>` root tag). Run alone.

## Instrumented suite (API-37 AVD, MyExodus_API37)

- `:app:compileDebugAndroidTestKotlin` OK; `adb shell am instrument` leg for
  `CategoryReportsViewTest` — **OK (14 tests)** on `emulator-5554`. First attempt after
  boot hit the documented post-boot ANR rig flake ("Process crashed"); re-run after the
  AOT compile settled passed cleanly.

## Cloudflare security-audit skill (guidance mode) — diff review of ADR #385

Reviewed the changed surfaces: `CategoryReportsView.kt` (source-labelled counter rows,
browser-only hero branch, removed old card), `strings.xml` (4 strings deleted, zero
remaining references; `partner_reports_phone_counter` added), `BrowserSummaryRepository`
unchanged boundary (still reads the partner's `browserTelemetryAccountDaily` doc via
`partnerSummary`, other-member resolution enforced server-side). **0 confirmed findings.**

## Plan fidelity (v98 sweep)

- ADR #385 is the owner-approved rework; no plan file edited (untracked `app/plans/*.md`
  untouched). Source/docs checked: `browser-extension-policy-sync.md` and
  `app-update-channel.md` agree with the shipped behavior; ADR #385 Status = PUBLISHED,
  Open = None. Publication facts: `artifact-v98` + `policy-000070`; device leg + in-app
  update check ("0 minutes ago") recorded in `app-update-channel.md`.

## Distribution folder (browser extension 1.0.2)

- `~/Documents/MyExodus Extension/` audited and cleaned at this wrap: stale 1.0.1 files
  (`chromium-1.0.1/`, both 1.0.1 zips, `.DS_Store`) moved to
  `/tmp/mx-ext-stale-backup-2026-12-31/`; upload subfolder
  `MyExodus Browser Extension v1.0.2/` created with `README.txt` (SHA-256
  `5370f9591e93da90d7c6487920904f264349b397619a4bea6df7da11c520a051`) + both 1.0.2 zips +
  `install-chromium-helper.mjs`, hashes matching the GitHub release assets byte-for-byte.
- The live-loaded `myexodus-chromium-1.0.1/` folder (content 1.0.2, owner Chrome extension
  ID `jnknjkgdibopfhomjcmijmmnegnmciop`) stays at its exact path: unpacked extension IDs
  derive from the path, so a rename would drop the pairing. Chrome loads the unpacked
  extension from this folder at runtime — it is not a copy, deleting it breaks the extension.
- Root cleanup (same day): Chromium-family prefs scanned (Chrome Default, Profile 1–3; Brave
  Default, Profile 1–3; Edge Default, Profile 1–3; Opera Default, Profile 1–3) — only Chrome
  Default references `~/Documents/MyExodus Extension/`, and only `myexodus-chromium-1.0.1/`;
  no Firefox profile has a MyExodus add-on. The unpacked spare `chromium-1.0.2/` and the loose
  root copies of both 1.0.2 zips + helper (duplicates of the upload folder, hashes identical)
  were moved to `/tmp/mx-ext-stale-backup-2026-12-31/`. Root now holds exactly two items:
  `MyExodus Browser Extension v1.0.2/` (upload set) and `myexodus-chromium-1.0.1/` (live-loaded).
