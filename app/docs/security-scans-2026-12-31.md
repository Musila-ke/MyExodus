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
