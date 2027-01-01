# Security scans and final gates — 2027-01-01 (v101/1.1.99 streaks multi-select + deletion-purge extension wrap)

Final-wrap ledger for the v101/1.1.99 batch: ADR #388 (account-deletion worker purge
extended to the post-§6.8.6 feature stores) and ADR #389 (streak creation form
multi-select accountability partners), plus the CLAUDE.md adaptive-UI rule bullet and the
version bump. Every tool ran against this working tree on 2027-01-01 (EAT). Tool versions
unchanged: Trivy 0.77.0, Opengrep 2.2.0, Gitleaks 8.30.1. SonarQube was **not** re-run
(2026-12-05 scan stands as baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **677 files, 0 findings** (same file count as v100).

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` — **2 flags, both the gitignored
  `functions/.env.*`** production env files; identical to the 2026-12-29/30/31/v99/v100
  baseline (deliberately NOT allowlisted).
- **History:** `gitleaks git . --redact -v` — **367 commits, 27.70 MB, 0 leaks**.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29/30/31 and
  v99/v100 (no dependency change; accepted-risk posture unchanged, see
  `security-scans-2026-12-29.md`). Env: `TRIVY_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-db`,
  `TRIVY_JAVA_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-java-db`,
  `DOCKER_CONFIG=/tmp/trivy-dockercfg`; one target per invocation, sequential.
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## Cloudflare security-audit skill — diff review (owner directive 2027-01-01)

- Full batch: `diff-review/build-packet.cjs --base dfb5554 --head WORKTREE` (base = the
  v100 clean-install record commit) → packet 83,626 B, 22 changed files; full-diff review
  covers the 8 code/resource files (`functions/account-deletion.js` +132,
  `functions/emulator-test/account-deletion.emulator.js` +231, `HabitSetupCard.kt`
  +15-11, `StreaksScreen.kt` +1-1, `StreaksViewModel.kt` +15-11, `strings.xml` +4-4,
  `app/build.gradle.kts` +2-2, `CLAUDE.md` +1); docs/plans listed without diff; no
  threat-model file exists in the repo. Coverage complete (missing_files 0, missing_lines
  0).
- Reviewer verdict: **findings []** — assumed attacker: an authenticated MyExodus user
  able to request deletion of their own account, or another installed app on the same
  device. (1) Every new deletion predicate is scoped by uid equality, by a doc-id prefix
  that includes the uid plus a separator (`${uid}:` partnerNotificationWindows,
  `partnerIngest_${uid}_` rate-limits, `sha256(uid|deviceId).slice(0,24)`
  browserIdempotency), by device ids enumerated from `browserDevices where accountUid==uid`
  (children deleted before the device doc so a killed run retries), or by pair ids from
  the user's own pairings; request/auth entry points unchanged; `verifyPurge` refuses
  COMPLETED while the same predicates still find a row; prefix-neighbour rows survive.
  (2) Streak multi-select is local Compose state (List<String> in rememberSaveable) and a
  loop calling `setPairStreakSharing` per picked pair on the existing local repository —
  no new entry point, permission, or trust boundary; pair ids come from the local partner
  roster. (3) Version bump + docs. Nothing in the change gives an attacker from the
  assumed set anything new.
- `diff-review/gate.cjs --input review-output.txt --meta review-meta.json`:
  **0 findings, 0 blocking (fail on high, confidence medium) — exit 0**. Artifacts:
  `/tmp/security-audit-v101/` (packet, meta, output, result, comment).
- Earlier ADR-#388-only pass (before the ADR #389 commits): base dfb5554 → HEAD 578994a
  covering `functions/account-deletion.js` + the emulator test — findings [] (artifacts
  `/tmp/sec-review-20270101/`).

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 10m 27s**;
  **3,328 tests / 0 failures / 0 errors / 0 skipped** (344 classes; result XML aggregate).
  Includes the new `StreaksViewModelTest.onboardWithSeveralPartners_sharesTheNewStreakWithAll`
  (one habit created, both picked pairs carry `shareStreak/shareRelapses/shareMilestones`
  all true).

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 11m 37s**;
  `app/build/reports/lint-results-debug.txt`: **"No issues found."** — 0 errors / 0
  warnings / 0 hints. Run alone (no tests in the same Gradle invocation).

## Scope of scan coverage

- Changed files this batch: `functions/account-deletion.js`, `functions/emulator-test/
  account-deletion.emulator.js`, `app/src/main/java/.../ui/streaks/HabitSetupCard.kt`,
  `StreaksScreen.kt`, `StreaksViewModel.kt`, `app/src/main/res/values/strings.xml`,
  `app/src/test/.../StreaksViewModelTest.kt`, `app/build.gradle.kts` (versionCode 101 /
  versionName 1.1.99), `CLAUDE.md`, docs (`MyExodus Architecture Decisions.md` ADR
  #388/#389, `app-update-channel.md`, this ledger).
- Server side (ADR #388) already verified separately: functions unit suite 335/335,
  Firestore-emulator account-deletion suite 14/14, deployed to `myexodus-53804`
  (`firebase deploy --only functions:processAccountDeletion`). `browser-extension/`
  unchanged (unit 322/322 from 2026-12-31 stands).

## Build and publish (v101/1.1.99)

- `./gradlew :app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
  — BUILD SUCCESSFUL 5m 54s; `app-release.apk` **56,109,650 B**, SHA-256
  `b1074ac7999308e119ae0bd99578aaabede2521264c975b9481a76dc26f753ca`; aapt2 badging
  versionCode 101, versionName 1.1.99, compileSdk 37, minSdk 26, targetSdk 36; apksigner
  verify exit 0.
- Sign: `RELEASE_REPOSITORY=Musila-ke/MyExodus-Releases scripts/update-manifest-sign.sh
  offer <apk> 101 1.1.99 74 100 /tmp/v101-release-notes.txt` — envelope
  `update-manifest.json` 1,486 B, SHA-256
  `71c95aa0ceb1f9dfdb8a89a9a795145bd97130e8a9d8faee9589612e03af3669`; payload
  policySequence 74, mode OFFER, cohortSalt `f3286898955dcff15248f56a684f36a5`, rollout
  100, issuedAtEpochSeconds 1798823457; publisher state `{highestPolicySequence: 74,
  highestVersionCode: 101}`.
- `artifact-v101` (immutable prerelease, `app-release.apk` 56,109,650 B) +
  `policy-000074` (immutable latest, `update-manifest.json` + 4 dataset assets attached
  at creation — byte-identical from policy-000072: `dataset-root.json` 2,187 B
  `fd6ae602…`, `dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B
  `c7253a3b…`, `dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes).
- Anonymous verify: `/releases/latest/download/update-manifest.json` → policy-000074
  (immutable, non-prerelease), byte-identical to local envelope; decode: sequence 74,
  OFFER 101/1.1.99, rollout 100, minSdk 26, targetSdk 36; anonymous `artifact-v101`
  download 56,109,650 B SHA-256 `b1074ac7…53ca`; all four dataset assets download
  byte-identical.
- **Incident — `policy-000073` burned.** The first signing (same offer, sequence 73,
  envelope 1,486 B SHA-256 `8934ec6d…`, cohortSalt `38054db04e639ed6be867d7efada5f30`,
  issuedAtEpochSeconds 1798823333) was published as `policy-000073` with only
  `update-manifest.json`; the follow-up `gh release upload` of the four dataset assets
  was rejected (**HTTP 422 "Cannot upload assets to an immutable release"** — the repo's
  immutable releases lock at publish; v100 had attached all five files in the create
  call). The release was deleted to recreate it with all assets; the recreate failed —
  GitHub's immutable-release rule permanently burns a published release's tag name
  ("tag_name was used by an immutable release"). Recovery: the same offer was re-signed
  as **sequence 74** and published as `policy-000074` with all five assets in the single
  create call. `policy-000073` is recorded burned in `app-update-channel.md`. Client
  impact: none — the brief seq-73 envelope named the same `artifact-v101` APK (already
  published) and the same 101/1.1.99 offer at rollout 100; a client that polled in the
  window would see seq 74 with the identical offer. Lesson: policy releases must be
  created with ALL assets attached in the create call (never manifest-only then upload).

## X6532 device leg (pre-publish, on the exact artifact)

- Pre-state v100/1.1.98 (lastUpdateTime 2027-01-01 15:10:02 EAT). `install -r
  /tmp/v101-release/app-release.apk` → Success; after: versionCode 101, versionName
  1.1.99, lastUpdateTime 2027-01-01 20:00:30, firstInstallTime 2026-11-15 17:13:06
  (data preserved). The phone was pattern-locked; the owner unlocked it (deviceLocked=0,
  isKeyguardShowing=false).
- Post-update dialog "MyExodus is now on version 1.1.99" → OK (dismissed).
- **ADR #389 on device:** Streaks tab → "Switch habit" header button → habit picker sheet
  (Adult content / Bad habit / testing + "Add habit") → "Add habit" → setup form "Add
  another habit" showing the "Share with" section: heading "Share with", toggle chips
  **Ceo Arsene** [64,865][286,961] and **Alpha** [302,865][446,961] (both
  checkable=true), note "Partners you pick see this streak automatically. Disconnect them
  anytime in What you share." State sequence: initial both checked=false → tap Ceo
  Arsene → checked=true (Alpha false) → tap Alpha → **both checked=true simultaneously**
  (screenshot `/tmp/v101-evidence/setup-sharewith-both-selected.png`) → tap Ceo Arsene
  again → Ceo checked=false, Alpha stays checked=true (toggle) → KEYCODE_BACK
  (BackHandler → `onCancelAddHabit`) → back on the streaks hub ("Days free from Bad
  habit"), no habit created. Evidence dir `/tmp/v101-evidence/` (screencaps
  `setup-sharewith-initial.png`, `setup-sharewith-both-selected.png`, `after-cancel.png`,
  `home-after-update.png`).
- Protection state on the phone at leg end: FGS tick `MyExodusBlockerFgs: tick 100:
  usage=true authority=FULL degradation=null` 20:07:23, tick 120 20:07:53, tick 140
  20:08:23; appops GET_USAGE_STATS + SYSTEM_ALERT_WINDOW + ACTIVATE_VPN all allow; tun0
  UP; logcat `authority changed — forcing monitoring snapshot + heartbeat` 20:07:23;
  screenshot Home chip **"Protecting"** (uiautomator dump read "Limited" — the same
  known post-relaunch dump trap recorded in the v100 ledger; the screencap is
  authoritative). The `MyExodusProtectionHeartbeat` worker log line had not landed in
  the logcat ring buffer by leg end (v100 captured it ~9 min after install); heartbeat
  cadence is owned by the WorkManager worker and the FGS authority=FULL ticks +
  appops + tun0 stand as the protection evidence for this leg.
- Rotation guard: `scripts/rotation-guard.sh 192.168.0.106:5555` →
  `accelerometer_rotation=0 user_rotation=0`.
- No clean-install leg on the API 37 AVD this batch (the v100 channel-migration leg
  covered the only fresh-install-only behavior; this batch's changes have none).

## Code review (self-review of the change)

- ADR #388 (functions/account-deletion.js): review round found and fixed four gaps
  (commit 578994a) — extended purge covers 25 collection/field pairs with uid-scoped
  predicates, browser-device children deleted before the device doc, legacy v1
  `accountability_events`/`pairs`, and verifyPurge parity; adversarial emulator suite
  14/14 + functions unit 335/335.
- ADR #389 (streak form multi-select): `HabitSetupCard` renders one FilterChip toggle per
  roster partner; all-unselected = nobody (matches Manage); state List<String> in
  rememberSaveable, Set at submit; failure contract unchanged (a failed share write never
  undoes the created habit); rules stay single-partner by design. Cloudflare security
  diff review: 0 findings (see above).

## Plan-fidelity sweep (every plan in app/plans/)

- No plan file was advanced by this batch: ADR #388/#389 are audit/owner-decision items,
  not plan steps. Untracked plan files in `app/plans/` (10) are pre-existing owner
  material, not part of this change and not staged.

## Cleanup

- Version bump was applied once, after all source changes (owner rule: bump last).
- Temporary evidence kept outside the repo (`/tmp/v101-evidence/`, `/tmp/v101-release/`,
  `/tmp/security-audit-v101/`, `/tmp/sec-review-20270101/`); nothing staged from `/tmp`.
- Untracked `app/plans/*.md` deliberately not staged.
