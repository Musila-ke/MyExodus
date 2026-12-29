# Security scans and final gates — 2026-12-29 (browser extension V1, Step 15e wrap)

Final-wrap ledger for the desktop browser extension V1 change set (commit `b3e52e4`: Step 15
release validation, D5 SafeSearch, YouTube Restricted Mode, pairing clarity, Desktop browsers
pane) plus the `.gitleaks.toml` allowlist update made during this wrap. Every tool ran against
this working tree on 2026-12-29 ~01:00–01:45 EAT. Tool versions: Trivy 0.77.0, Opengrep 2.2.0,
Gitleaks 8.30.1 (unchanged from the 2026-12-19 tool check). SonarQube was **not** re-run: the
change is extension TypeScript + backend routes + Android browser UI/policy-builder deltas; the
2026-12-05 scan (0 bugs, 3 bidi-test text vulnerabilities, 4 code smells) stands as the baseline.

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **671 files, 0 findings**; 35 files partially analyzed, 3 dirs skipped (known Kotlin-parser
  limitation, same class of files as before). Covers the extension TypeScript, functions JS and
  Android Kotlin changes in `b3e52e4`.

## Gitleaks (secrets)

- **History:** `gitleaks git . --redact --config .gitleaks.toml` — **339 commits / 26.85 MB:
  0 leaks** (after the allowlist update below).
- **Tracked tree at HEAD:** `git archive HEAD` export + `gitleaks dir` — **22.31 MB: 0 leaks**.
- **Raw worktree:** `gitleaks dir .` over the live working tree (55.76 MB) flags only
  `functions/.env.myexodus-53804` (2, `gcp-api-key`) — the gitignored local production env file
  (`.env.*` is gitignored; never committed). **Deliberately NOT allowlisted** so a future
  accidental commit stays visible; the committed-content gate is history + tracked export.
- **First run of the wrap surfaced 177 raw-dir findings** — all in gitignored build/profile
  state plus the committed test-vector fixture:
  - `browser-extension/build/e2e/profile/**` — the packed-build e2e Chrome profile (Chrome's own
    service-worker/DNR rule blobs, cached Google API keys, Preferences). Gitignored build output;
    **allowlist added** for `browser-extension/build/` (same category as `app/build/`).
  - `app/src/main/assets/browser_extension/crypto_vectors.json` — **54 history hits**
    (generic-api-key on `sharedSecretHex` / `keyHex` / `wrongSaltKeyHex` / `wrongInfoKeyHex`,
    lines 192–451 across commits `03066fe` + `b3e52e4`). A generated cross-language test-vector
    fixture (`browser-extension/tests/crypto-vectors/generate.mjs`, fixed sample inputs —
    `DEVICE_ID`, `ACCOUNT_UID` constants), never real credentials; **allowlist added** for this
    exact path.
  - `functions/.env.myexodus-53804` — see raw-worktree line above.

## Trivy (dependencies)

- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL** (new runtime dep
  `qrcode-generator@2.0.4` clean).
- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL), 23 unique CVEs** — CVE-DB drift +1 from the 2026-11-27
  baseline (46 / 42H 4C) with the same package families. Configuration attribution unchanged:
  - netty 4.1.93/4.1.110 entries resolve only under `unified-test-platform-*` classpaths;
  - `bcprov-jdk18on@1.79` (5 findings incl. 2 CRITICAL: CVE-2025-14813, CVE-2026-8763) resolves
    only under `androidLintTool` + `unified-test-platform-android-test-plugin-result-listener-gradle`;
    runtime classpaths carry bcprov **1.85.2** (not flagged);
  - `guava` CVE-2026-102554 on 7 locked versions — incl. the shipped runtime `33.3.1-android`
    (`debugRuntimeClasspath`/`releaseRuntimeClasspath`) and compile `32.0.1-android`. **Accepted
    risk stands** per `MyExodus Build & Dependencies.md` (2026-11-14 disposition): the CVE is a
    memory-exhaustion DoS reachable only through Java deserialization (`ObjectInputStream` /
    `readObject` / `getSerializable`) — 0 hits in `app/src/main/java` (re-grep 2026-12-29), and
    0 files import `com.google.common`. No dependency change.
  - The 4 CRITICAL entries: CVE-2026-75595 netty-handler 4.1.93 + 4.1.110, CVE-2025-14813 and
    CVE-2026-8763 bcprov 1.79 — all tooling-classpath only.

## Cloudflare security-audit skill (guidance mode)

Diff-scoped review of the `b3e52e4` trust-boundary surfaces: DNR compiler additions
(`safeSearchRules.ts`, `ruleCompiler.ts`, `ruleModel.ts`, `ruleIds.ts`, `priorities.ts`), policy
dual-shape parse (`policy.ts`), backend validators/routes (`validators.js`, `routes-device.js`,
`routes-public.js`), extension API client (`client.ts`), manifests/incognito
(`extension-manifest.mjs`, firefox manifest), pairing page DOM writes (`pairing.ts`), Android
policy snapshot/publisher (`PolicySnapshot.kt`, `PolicySnapshotBuilder.kt`, `BrowserModule.kt`),
`BrowserApiClient.kt` threading, `install-chromium-helper.mjs`, dev harness (`auto-allow.*`,
`cdp.mjs`). **0 confirmed findings.** Observations (not findings): SafeSearch/YouTube rules are
compile-time templates gated only by signed-policy booleans and strictly validated
(`validateSafeSearchRule` pins priority, header/operation/value, host list, resource types);
`normalizeRedirectTransform`/`normalizeHeaderOperations` reject unknown shapes; `parsePolicySnapshot`
uses `hasOwnProperty` + exact-key sets and round-trips legacy 9-key shapes; the new
`x-mx-request-id` on public dataset GETs is a fixed format with `credentials: 'omit'` and
redirects errored; the install helper validates `--browser` against a closed map and spawns fixed
browser paths with a fixed URL argument (no shell). Guidance mode — not a full six-phase audit;
the extension was audited step-by-step in each step's ADR wrap.

## Stress probe (Step 15e wrap, adversarial — not a re-run of the suites)

One-off probe against the extension core modules (policy parse, DNR compiler, DNR readback
normalizer): **33/33 PASS, 0 defects found.** Two probe expectations were corrected during the
run (both probe errors, not product defects): an empty `safesearch` group is emitted when adult
is off (`ruleCount: 0`) like other empty groups; 20,000 adult domains compile to 40 chunks
(80 rules + 4 safesearch + canary = 85) which legitimately fits the 4,500 app cap.

- **Boundary/edge (policy parse):** legacy 9-key vs 10-key `youtubeRestricted` shapes round-trip
  exactly; `youtubeRestricted` non-boolean (number/string/null/array/object) rejected; own
  `__proto__` key, unknown extra key, non-bool toggle, revision `2^64`, `-1`, `+1`, `01`, `1.0`,
  empty all rejected; `2^64-1` accepted; duplicate JSON key resolves last-wins within the exact
  shape.
- **Boundary/exhaustion (compiler):** adult off → empty safesearch group, no rule in
  1090000–1090999; legacy absent → 5 rules incl. `1090004` `modifyHeaders`; `youtubeRestricted`
  false → 4, true → 5; priority 100 and owned-ID band boundaries (disjoint from neighbours);
  compile determinism (same digest twice); hostile domains (`*`, URL, uppercase, trailing dot,
  space, single label, empty) all rejected as `DnrCompileError`; 20,000-domain category covers
  every domain across 40 chunks with no truncation; capacity fail-closed
  (`dnr_capacity_exceeded`, nothing emitted) at 501 personal, 1,001 allow and a narrowed runtime
  quota; expired personal restriction compiles nothing.
- **Hostile readback shapes:** `modifyHeaders` remove-with-value, non-empty `responseHeaders`,
  transform with both host and queryTransform, double-target redirect, unknown action type,
  empty param key/value all rejected.
- **Not probed by this script** (covered by the step unit suites): journal fault injection
  (`ruleManager.test.mjs`), stale-trigger races (`syncCoordinator.test.mjs`), pairing/revocation
  state machines (`pairingFlow.test.mjs`, `revocation.test.mjs`), telemetry outbox caps
  (`telemetry.test.mjs`), live browser legs (§3 + live E2E).

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 10m 45s**; `app/build/reports/lint-results-debug.txt`
  (regenerated 01:19 EAT): **"No issues found."** — 0 errors / 0 warnings / 0 hints
  (`lint-results-debug.xml` empty `<issues>`). Run alone (no tests in the same Gradle invocation).

## Plan fidelity (Step 15e sweep)

- Extension plan §7 Step 15 and §17/§18: executed through Step 15d; evidence in
  `browser-extension-release-validation.md` §1–§6. Remaining: owner-gated items (store listings
  / submission, Chrome/Brave GitHub Release ZIPs, packed re-run on the rebuilt 1.0.0 zips),
  D7 Windows 11 BLOCKED, 1,000-device load test NOT_RUN, #186 revoke/unpair/uninstall legs
  pending (run last per owner).
- No other `app/plans/*.md` duplicates the shipped extension work; the content-level
  image/gif plan's SafeSearch is the phone VPN DNS side (complementary, not duplicate).
  Revision 2.2 supersedes the plan §12.6 "private-window state remains unsupported" line.

## Re-run for the 93/1.1.91 release (after #187, commit `a6ceccb`) — 2026-12-29

Release gates re-run on the `a6ceccb` tree before publishing v93 (task #192):

- **Opengrep** — 7 rules, **671 files, 0 findings**, 35 partially analyzed.
- **Gitleaks** — history **343 commits / 26.92 MB: 0 leaks**; `git archive HEAD` export
  **22.37 MB: 0 leaks**.
- **Trivy** — functions 0 HIGH/CRITICAL; browser-extension 0; app `gradle.lockfile` **47
  (43H/4C, 23 unique CVEs)** — baseline identical (accepted risk unchanged).
- **Android lint (run ALONE)** — `:app:lintDebug` BUILD SUCCESSFUL in 13m13s; **"No issues
  found."**
- **JVM suite** — BUILD SUCCESSFUL: 338 classes, 3,276 tests / 0 failures / 0 errors / 0
  skipped.
- **Cloudflare security-audit skill (guidance mode)** — diff review of `a6ceccb`
  (`browser-alerts.js`, `uninstall.js`, `routes-device.js`, `index.js`,
  `PartnerPushParser`, `PartnerMessagingService`, `PartnerNotifications`): **0 confirmed
  findings**.
- **UpdatePolicyTest** 27/27 after signing; `assembleRelease` 6m18s → APK 56,085,082 B,
  SHA-256 `ec213b37…bfd3` (`artifact-v93`, `policy-000065`).

## Re-run for the 94/1.1.92 release (ADR #380 stale-attempt supersede) — 2026-12-29

Release gates re-run before publishing v94 (task #202):

- **Opengrep** — 0 findings.
- **Gitleaks** — 0 leaks (history).
- **Trivy** — functions 0 HIGH/CRITICAL; browser-extension 0; app `gradle.lockfile` 47
  (43H/4C, 23 unique CVEs) — baseline identical (accepted risk unchanged).
- **Android lint (run ALONE)** — `:app:lintDebug` BUILD SUCCESSFUL in 11m40s; **"No issues
  found."**
- **JVM suite** — BUILD SUCCESSFUL: 3,288 tests green (incl. `UpdateInstallSupersedeTest`
  6/6).
- **UpdatePolicyTest** 27/27 after signing; `assembleRelease` 6m30s → APK 56,086,934 B,
  SHA-256 `8ac0e4f2…4355c` (`artifact-v94`, `policy-000066`).

## Re-run for the extension 1.0.1 republish (after #198, ADR #379) — 2026-12-29

Extension artifacts rebuilt and republished as `browser-extension-v1.0.1` (the 1.0.0 assets predated
`b05801e`):

- **Opengrep** — 0 findings (35 partially analyzed, 3 dirs skipped).
- **Gitleaks** — history 350 commits / 27.02 MB: 0 leaks.
- **Trivy** — **not re-run**: the vulnerability DB download timed out on a network outage;
  `browser-extension/package-lock.json` has no dependency change since the prior 0 HIGH/CRITICAL
  scan (diff = two version fields).
- **Extension gates** — `npm test` 312/312; `test:crypto-vectors` 11/11; `test:dataset` 18/18;
  `typecheck` exit 0; `lint` ok (73 TypeScript files, 5 HTML pages, 2 manifests).
- **Packed validation on the 1.0.1 zips** — Firefox 41/41 PASS (`eb129f8f…7826`); Chromium 68/68
  PASS (`5b2d7dfc…e4ab`, operator Allow click in the 45 s poll).
- **Publish** — `browser-extension-v1.0.1` prerelease in `Musila-ke/MyExodus-Releases`
  (chromium zip 636,107 B, firefox zip 636,229 B, helper 5,079 B); `browser-extension-v1.0.0`
  marked superseded.

## Re-run for the 95/1.1.93 release (#204 lost-step reconciliation, ADR #381) — 2026-12-29

Release gates re-run on the ADR #381 tree (UpdateCoordinator / UpdateInstaller /
UpdateViewModel + `UpdateAttemptReconcileTest`) before publishing v95:

- **Opengrep** — 7 rules, 671 files, **0 findings** (35 partially analyzed, 3 dirs skipped —
  unchanged).
- **Gitleaks** — history 352 commits / 27.05 MB: **0 leaks**; `git archive HEAD` export
  22.47 MB: **0 leaks**.
- **Trivy** — functions 0 HIGH/CRITICAL; browser-extension 0; app `gradle.lockfile` **47
  (43H/4C)** — baseline identical (the ghcr DB re-download timed out; scanned with the
  01:03 EAT 2026-12-29 cached DB via `--skip-db-update`).
- **Android lint (run ALONE)** — `:app:lintDebug` BUILD SUCCESSFUL in 10m43s; **"No issues
  found."** (report regenerated 23:43 EAT).
- **Cloudflare security-audit skill (guidance mode)** — diff review of the #204 change
  (`reconciledAttempt` pure table, `sessionState`, `applyReconciled`, `reload()` reconcile,
  `check_failed` reason token): **0 confirmed findings**. New diagnostics carry closed enum
  tokens only (`AttemptError.name`, `<from>><to>` — ADR #349 Decision 12); `sessionState`
  queries only the app's own PackageInstaller session id from the persisted attempt.
- **Stress probe** — `everyStateAndSessionReachesAFixpointWithinTwoReconciles`: all 12
  `AttemptState` × 3 `SessionState` = 36 combinations converge (no reconcile loop can run
  forever); `UpdateAttemptReconcileTest` 11/11 green.

## Re-run for the 96/1.1.94 release (browser-alert feed rows, ADR #382) — 2026-12-30

Release gates re-run on the ADR #382 tree (`PartnerBrowserAlert` entity/DAO + Room 38→39
migration, `PartnerMessagingService.recordBrowserAlert`, `PartnerAlert.BrowserAlert`,
`PartnerDashboardSource`/presentation/notifications/UI routing) before publishing v96:

- **Opengrep** — 7 rules, 673 files, **0 findings** (35 partially analyzed, 3 dirs skipped —
  unchanged).
- **Gitleaks** — history 353 commits / 27.08 MB: **0 leaks**; raw-dir scan 56.07 MB: 2 flags
  = `functions/.env.myexodus-53804` ×2 only (gitignored, expected).
- **Trivy** — app `gradle.lockfile` **47 (43H/4C)** — baseline identical; functions 0
  HIGH/CRITICAL; browser-extension 0 (cached DB, `--skip-db-update`).
- **Android lint (run ALONE)** — `:app:lintDebug` BUILD SUCCESSFUL in 14m44s; **"No issues
  found."** (report regenerated 02:24 EAT).
- **Cloudflare security-audit skill (guidance mode)** — diff review of the #382 change: **0
  confirmed findings**. New diagnostics carry closed kind tokens only (`browser_alert_push`,
  `browser_alert_stored` / `browser_alert_store_failed` + kind — ADR #349 Decision 12);
  `recordBrowserAlert` is bounded (1 s) and writes only the pair-scoped row keyed by the
  validated push id; the migration is additive in both directions.
- **JVM suite** — BUILD SUCCESSFUL: 341 classes / 3,302 tests / 0 failures / 0 errors / 0
  skipped (incl. new `migration38to39AndBack_createsBrowserAlertTable_andKeepsEveryRow`).
- **UpdatePolicyTest** 27/27 after signing; APK 56,105,122 B, SHA-256
  `b66f6502312caf2acf3eb44dbadb28b714644fa1ddcfe90d4a0b794693f1024d` (`artifact-v96`,
  `policy-000068`).
