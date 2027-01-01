# Security scans and final gates — 2027-01-01 evening (post-v101 session: ADR #390 endedDays + Day-1 note removal, ADR #391 Current rules block)

Final-wrap ledger for the 2027-01-01 evening session on top of the published v101/1.1.99
(commit 278701c): ADR #390 (relapse `endedDays` scale fix; the Day-1 counting note was
added then removed the same evening per owner direction) and ADR #391 (partner Rules &
blocks "Current rules" block + per-rule details sheet). Every tool ran against this
working tree on 2027-01-01 (EAT). Tool versions unchanged: Trivy 0.77.0, Opengrep 2.2.0,
Gitleaks 8.30.1. SonarQube was **not** re-run (2026-12-05 scan stands as baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **677 files, 0 findings** (same file count as v100/v101).

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` — **2 flags, both the gitignored
  `functions/.env.*`** production env files (identical to the 2026-12-29 → v101 baseline;
  deliberately NOT allowlisted).
- **History:** `gitleaks git . --redact -v` — **368 commits, 0 leaks**.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29/30/31 and
  v99/v100/v101 (no dependency change). Env: `TRIVY_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-db`,
  `TRIVY_JAVA_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-java-db`,
  `DOCKER_CONFIG=/tmp/trivy-dockercfg`; one target per invocation, sequential.
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## Cloudflare security-audit skill — diff review (base 278701c → WORKTREE)

- `diff-review/build-packet.cjs --base 278701c --head WORKTREE` → packet 78,243 B,
  24 changed files: 14 tracked modified (10 source/resource diffed full —
  `PartnerActivityJournal.kt`, `EventPayload.kt`, `PartnerActivityAlert.kt`,
  `PartnerActivityOutbox.kt`, `HabitRepository.kt`, `ScheduleFormat.kt`,
  `PartnerDashboardSource.kt`, `PartnerPresentation.kt`, `PartnerScreen.kt`,
  `strings.xml`; 2 tests listed without diff — `HabitRepositoryTest.kt`,
  `PartnerPresentationTest.kt`; 2 docs listed without diff — ADR file, `owner-issues-2027-01-01.md`)
  plus 10 untracked `app/plans/*.md` listed without diff. No threat-model file exists in
  the repo. Coverage complete (missing_files 0, missing_lines 0).
- Reviewer verdict: **findings []** — Android app-only, UI presentation + a pure fold
  (`currentRuleSummaries`) over locally stored `PartnerRuleChange` rows, a
  `RuleSchedule.facts` formatter, new string resources, and the `endedDays` value fix in
  `HabitRepository.logRelapse` (`maxOf(1, dayOf(elapsed))` matching `daysFree`). No new
  trust boundary, IPC, network, permission, storage, or input-handling path; the sheet
  renders strings derived from the same local rows the existing history renders. Assumed
  attacker set: another installed app on the same device / a paired partner account —
  nothing in the change gives either new capability.
- `diff-review/gate.cjs`: **0 findings, 0 blocking — exit 0**. Artifacts:
  `/tmp/security-audit-20270101-evening/` (review-packet.md, review-meta.json,
  review-output.txt, review-result.json, review-comment.md).

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 5m 54s**;
  **3,335 tests / 0 failures / 0 errors / 0 skipped** (344 classes; result XML aggregate).
  +7 over v101's 3,328: the 7 `currentRuleSummaries` fold tests in
  `PartnerPresentationTest` (39/39, incl. `currentRuleSummaries_enablePastTheSharedEnd_dropsTheLapsedEnd`);
  the `endedDays == 5` assertion extends the existing `HabitRepositoryTest` case.

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 13m 30s**;
  `app/build/reports/lint-results-debug.txt`: **"No issues found."** — 0 errors / 0
  warnings / 0 hints. Run alone (no tests in the same Gradle invocation).

## X6532 device leg (fold-fix build, pre-commit)

- Build: `./gradlew :app:assembleRelease` 20:58 — `app-release.apk` **56,129,974 B**,
  SHA-256 `bc7ff39011a4dab97a2e98ca73385b5aa0e49b8ae0ef64a13eaae11a9fb69868`
  (versionCode 101 / versionName 1.1.99 — the uncommitted fold-fix build; published
  artifact-v101 is 56,109,650 B `b1074ac7…53ca`, same version code, older content).
- `install -r` on 192.168.0.106:5555 at 21:00:40 → Success; `firstInstallTime`
  2026-11-15 17:13:06 preserved (data kept). End-of-session device check: installed
  `base.apk` sha256sum == `bc7ff390…9868` exactly; versionCode 101, versionName 1.1.99,
  lastUpdateTime 2027-01-01 21:00:40.
- **ADR #391 on device — Current rules block** (Partner → Rules & blocks, 5 rows):
  Chrome "10:00 PM–9:00 AM (overnight)", DLS27 "Schedule not shared", Instagram
  "10:00 PM–10:00 AM (overnight)" (the stale "until Dec 18, 2026, 3:46 AM" from the first
  build is gone after the lapsed-end fold fix), NFS No Limits "Schedule not shared",
  WhatsApp "Paused · 10:00 PM–7:00 AM (overnight)"; the 214-updates history intact below.
  Instagram sheet: "Instagram / App rule / Active", Block "10:00 PM–10:00 AM (overnight)",
  Days "every day", Daily limit "Off", Ends "Never", Last change "Rule turned on · 2d ago".
  WhatsApp sheet: "Paused", Block "10:00 PM–7:00 AM (overnight)", Last change
  "Rule turned off · 2d ago". Screenshots `/tmp/x6532_*.png` (ig_sheet, wa_sheet, rows).
- **ADR #390 removal on device:** Home hero renders without the Day-1 note on this build
  (`/tmp/x6532_v101_day1_home.png` was the pre-removal build; post-removal Home captured).
- **Protection health (session end, fresh):** FGS
  `MyExodusBlockerFgs: tick 840: usage=true authority=FULL degradation=null` 21:33:26;
  `tun0` UP `192.0.2.1/32`; a11y bound `BlockerAccessibilityService` ("MyExodus blocker");
  appops GET_USAGE_STATS / SYSTEM_ALERT_WINDOW / ACTIVATE_VPN all allow; Home chip
  "Protecting" (screencap).
- **Settings → Updates live check:** "You're on version 1.1.99, the latest version." /
  "Last verified update check: 0 minutes ago" — the update channel is live and reads the
  published policy-000074.
- Rotation guard: `scripts/rotation-guard.sh 192.168.0.106:5555` →
  `accelerometer_rotation=0 user_rotation=0` (re-run at session end after injected input).

## Owner-requested state verification (2027-01-01 evening)

Owner message: "ensure my device has the correct clean accurate version with an update
channel anything that needs deploying deployed app is healthy and releases has the correct
version". All four verified:

- **Releases:** GitHub `/releases/latest` = `policy-000074` (2027-01-01T17:11:22Z) +
  prerelease `artifact-v101`. Anonymous manifest
  (`/releases/latest/download/update-manifest.json`, 1,486 B) byte-matches the v101 ledger
  record: sequence 74, OFFER, rollout 100, versionCode 101 / 1.1.99, apkSizeBytes
  56,109,650, apkSha256Hex `b1074ac7999308e119ae0bd99578aaabede2521264c975b9481a76dc26f753ca`.
- **Deploy:** `git log 578994a..HEAD -- functions/` empty — no functions change since the
  ADR #388 deploy; nothing pending.
- **Device:** on the fold-fix build `bc7ff390…9868` (same versionCode/Name 101/1.1.99 as
  the published artifact — the update check compares version codes, so it correctly
  reports "latest version"; the fold fix and note removal reach the device through the
  next release bump).
- **Health:** FGS authority=FULL tick, tun0 UP, a11y bound, appops allow — see above.

## Code review (self-review of the change)

- `currentRuleSummaries` fold: newest effective time wins (`occurredAtMs ?: occurredAtMinute * 60_000L`,
  `receivedAtMs` desc tie-break), unknown verbs dropped, REMOVED_RULE_CHANGES excluded,
  identity/schedule inherited from the newest row carrying one; the lapsed-end clearing
  (`latestChange == ENABLED && latestAt > expiresAtMs > 0 → expiresAtMs = 0`) matches the
  sender's #18 resume ruling and the engine's `isExpiredAt` boundary
  (`RestrictionRule.kt:58-59` — strict `>`), verified in this wrap.
- `endedDays = maxOf(1, dayOf(streak.currentStreakElapsedMs))` — `dayOf` (HabitRepository)
  is `(elapsedMs / StreakTimer.DAY_MS).toInt()`, identical to `habitDays`
  (StreaksPresentation.kt:16) behind `daysFree = maxOf(1, habitDays(elapsed))`; the wire
  field type/semantics unchanged.
- Cloudflare security diff review: 0 findings (see above). No findings to fix.

## Plan-fidelity sweep (every plan in app/plans/)

- No plan file was advanced by this session: ADR #390/#391 are owner-directive items, not
  plan steps. The only `endedDays` mention in plans (partner-visible-activity-layer plan
  :2258) is wire-schema level and unchanged. Untracked plan files in `app/plans/` (10)
  are pre-existing owner material, not part of this change and not staged.

## Cleanup

- No version bump — v101/1.1.99 is already published; this session's changes are
  uncommitted work that rides the next release.
- Temporary evidence kept outside the repo (`/tmp/x6532_*.png`,
  `/tmp/security-audit-20270101-evening/`); nothing staged from `/tmp`.
- Untracked `app/plans/*.md` deliberately not staged.
- Rotation guard re-run after the last injected input (0/0).
