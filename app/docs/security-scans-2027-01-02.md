# Security scans and final gates — 2027-01-02 (v102 overnight session: ADR #392 streak backdating, ADR #393 scheduler consolidation, ADR #394 shell-hosted milestone dialog, ADR #395 ledger-flood counters)

Final-wrap ledger for the 2027-01-01 late-evening → 2027-01-02 overnight session on top of
the published v101/1.1.99 (base commit e21aef7): ADR #392 (backdated streak starts credit
whole days; existing streaks retro-credited once on update; crossed milestones quiet-stamped),
ADR #393 (15 Cloud Scheduler jobs → one every-minute `schedulerDispatcher`, deployed
2027-01-02), ADR #394 (milestone dialog shell-hosted across every habit, names the streak),
ADR #395 (VPN flow rows become 6 h clamped counters; push_registration ok rows flip-guarded).
Every tool ran against the final working tree on 2027-01-02 (EAT). Tool versions unchanged:
Trivy 0.77.0, Opengrep 2.2.0, Gitleaks 8.30.1. SonarQube was **not** re-run (2026-12-05
scan stands as baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **677 files, 0 findings** (34 partially analyzed, same parser shapes as before).

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` — **2 flags, both the gitignored
  `functions/.env.*`** production env files (identical to the 2026-12-29 → v101 baseline;
  deliberately NOT allowlisted).
- **History:** `gitleaks git . --redact -v` — **370 commits / 27.76 MB, 0 leaks**.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29/30/31 and
  v99/v100/v101 (no dependency change). Env: `TRIVY_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-db`,
  `TRIVY_JAVA_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-java-db`,
  `DOCKER_CONFIG=/tmp/trivy-dockercfg`; one target per invocation, sequential.
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## Cloudflare security-audit skill — diff review (base e21aef7 → WORKTREE)

- `diff-review/build-packet.cjs --base e21aef7 --head WORKTREE` → **56 changed files, 29
  diffed full in the packet**, coverage complete (no threat-model file exists in the repo).
  Full-review files: `app/build.gradle.kts`; `PushInstallationRegistrar.kt`;
  `MilestoneEventDao.kt`; `StreaksModule.kt`; `HabitRepository.kt` (+162 −17);
  `MilestoneScheduler.kt`; `StreakTimer.kt`; `AppShell.kt`; `HomeScreen.kt`;
  `MilestoneReachedDialog.kt`; `StreakCards.kt`; `StreaksPresentation.kt`;
  `StreaksViewModel.kt`; `DnsSinkholeVpnService.kt` (+40 −10); `strings.xml`;
  `functions/{account-deletion, backup-manifest, browser-extension/browser-alerts,
  browser-extension/index, browser-extension/uninstall, category-inbox, cleanup,
  device-contact, dms-processor, index, partner-notify, partner-sos-scheduler,
  scheduler-dispatcher, sweep}.js`.
- Reviewer verdict: **findings []** — (1) ADR #392 is Android-local data only
  (`StreakTimer.backdateCreditMs` pure date compare; Room transactions under the existing
  evaluation mutex; `markAchievedQuietly` guarded `achieved_at IS NULL`; partner journal
  emission stays inside `PartnerActivityJournal.emitForHabit` with its consent gates).
  (2) ADR #393 is a mechanical conversion of 15 `onSchedule` wrappers into plain handlers
  run by one new every-minute dispatcher (UTC minute-bucket gating with a 10-minute daily
  window, maxInstances 1, `Promise.allSettled`, closed-token error logging); same
  Google-managed invoker model; every removed export replaced by the dispatcher entry;
  four `deferWhileIndexBuilds` wraps preserved; every pass idempotent. (3) ADR #394 delta is
  local UI/data plumbing (`pendingMilestoneDialogs` read + `acknowledgeMilestone` republish
  guard + `pendingMilestones` StateFlow + AppShell host; DAO guard kept). (4) ADR #395 delta
  replaces per-event diagnostics with AtomicLong counters flushed on the existing 6 h tick
  as one `flow_counters` row (clamped 0..99999, closed tokens), first-occurrence detail row
  per reset code per process kept (exception class via `javaClass.simpleName`), push
  registrar ok row flip-guarded via `@Volatile` latch cleared on terminal failure; what is
  written to Firestore is unchanged. Assumed attacker set: another installed app on the
  same device and a paired partner account — nothing in the change gives either a new
  capability.
- `diff-review/gate.cjs`: **0 findings, 0 blocking (fail on high, confidence medium) —
  exit 0**. Artifacts: `/tmp/security-audit-20270102/` (review-packet.md, review-meta.json,
  review-output.txt, review-result.json, review-comment.md).

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 4m 25s**;
  **3,343 tests / 0 failures / 0 errors / 0 skipped** (344 classes; result XML aggregate).
  Up from the evening's 3,335: ADR #392 cases (`StreakTimerTest.backdateCredit_creditsOnlyEarlierLocalDays_byLocalDate`;
  `HabitRepositoryTest` onboard same-day / backdated, logRelapse backdated, three
  `refreshActive_migration_*` cases), `MilestoneSchedulerTest.reconcile_projectsTriggerTimesFromTheAccumulator_includingTheBackdateCredit`,
  `HabitRepositoryTest.pendingMilestoneDialogs_coverEveryHabit_andAcknowledgeOfAnUnfocusedOneNeverSwapsDisplay`,
  `PushInstallationRegistrarTest.register_successRow_emitsOnFirstSuccess_flipAndRecoveryOnly`;
  `StreaksPresentationTest` `splashMilestones` case deleted.

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 10m 59s**;
  `app/build/reports/lint-results-debug.txt`: **"No issues found."** — 0 errors / 0
  warnings / 0 hints. Run alone (no tests in the same Gradle invocation).

## X6532 device leg — final v102 artifact (pre-publish)

- Build: `./gradlew :app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
  — `app-release.apk` **56,129,930 B**, SHA-256
  `5286c8edaf1fd6bb6438e44aeb8db5bbf193597849245fc9989f4b3e6e5c4c1a`
  (versionCode 102 / versionName 1.1.100). This exact artifact is the one signed and
  published.
- `install -r` on 192.168.0.106:5555 at 2027-01-02 00:50:41 → Success; `firstInstallTime`
  2026-11-15 17:13:06 preserved (data kept); `lastUpdateTime` 00:50:41; versionCode 102 /
  versionName 1.1.100.
- Home after launch: "Good evening", momentum card "3 days, Free since Dec 30, 2026, Next
  milestone: 7-day mark. 4 days to go.", "Protecting" chip. No stray dialog.
- Streaks tab: momentum focused (3 days); switcher Adult content / momentum (selected) /
  testing / + Add habit. Selected testing → "1 day, Free since Jan 2, Best run: 40 days"
  (post-relapse Day-1 intact).
- **ADR #392 on device — backdated onboard:** new habit "legtest", Under a year, Mild, Free
  since Dec 1, 2026 (date picker) → "Days free from legtest — 32 days", "Free since
  Dec 1, 2026"; 7 days ✓ Reached, 30 days ✓ Reached, 90 days 58 days away. **No milestone
  dialog and no milestone notification** (`dumpsys notification`: only the
  `streak_milestones_v2` channel definition and the protection FGS record — no
  `streak_milestone` NotificationRecord). Setup form note reads: "Pick today and your count
  runs from this moment. Pick an earlier day and it counts from that day."
- **ADR #395 on device — Support report 2027-01-02 00:53:45, App 1.1.100 (102), Infinix
  X6532 · Android 34:** 500 rows spanning 2027-01-01 21:46:02 → 2027-01-02 00:53:08.
  Post-update rows (≥00:50): 00:50:27 `vpn: flow_unknown_rst` (pre-install, old build),
  00:50:54 `blocking: a11y_connected`, 00:50:55 `vpn: start`, 00:50:56 `vpn: degraded`
  (DNS_LOOP_DOWN), 00:50:56 `vpn: active`, 00:50:57 `vpn: safesearch_on` (udp53_only),
  **00:51:02 `partner: push_registration` (ok_eligible) — exactly ONE**, 00:53:08
  `streaks: streak_create` (ok). Old-build totals in the same window: 323
  `flow_unknown_rst`, 66 `ok_eligible`, 44 `flow_swept`, 12 `push_wake_received`, 11
  `flow_relay_reset`, 10 `category_inbox_ok`, 7 `a11y_connected`, 5 `active`, 5
  `a11y_destroyed`, 3 `dns_upstream_exhausted`, 3 `degraded`, 2 `start`. The 6 h
  `flow_counters` row first lands on a tick after the update (same emit path as
  `dns_counters`).
- **Cleanup on device:** "legtest" deleted via Streaks → Manage streak → Delete streak →
  confirm; focus restored to momentum (3 days); switcher back to 3 habits; Home tab.
- **ADR #394 device status:** the quiet-stamp path (no dialog after the backdated credit)
  verified on this artifact; a live focus-independent milestone dialog could NOT be seeded
  in a release build (no debug harness; a milestone needs 7 elapsed days or a quiet-stamp;
  no root for a clock change) — pinned by the JVM test; AppShell hosting is a thin
  `firstOrNull()` render.
- Rotation guard: `scripts/rotation-guard.sh 192.168.0.106:5555` →
  `accelerometer_rotation=0 user_rotation=0`. End-of-leg health: pid alive, a11y bound
  (`BlockerAccessibilityService`, `accessibility_enabled=1`), `tun0` UP 192.0.2.1/32,
  crash buffer empty.

## Code review (self-review of the change)

- ADR #392: credit formula wall-clock `nowWallMillis − recoveryStartAt` for earlier LOCAL
  calendar days only, same-day pick credits 0 and stores the exact setup moment; migration
  discriminator is anchor-derived (`tWallLastObserved − elapsed − recoveryStartAt >= DAY_MS`)
  so a timezone change cannot misread it and a re-run after credit is a no-op; the
  SharedPreferences flag `backdate_credit_v1` gates the sweep; quiet stamping sets
  `achieved_at` + `notification_sent_at` + `acknowledged_at` together under
  `achieved_at IS NULL`; the migration emits exactly one notification-silent
  `STREAK_UPDATED` journal row per credited habit.
- ADR #394: `pendingMilestoneDialogs()` returns `achievedAt != null && acknowledgedAt == null`
  in display order (`target_identifier COLLATE NOCASE`); `acknowledgeMilestone` republishes
  the displayed snapshot only when `_state.value?.habitId == habitId`; the DAO acknowledge
  guard `achieved_at IS NOT NULL AND acknowledged_at IS NULL` retained.
- ADR #395: counters are `AtomicLong`, clamped `coerceIn(0, 99_999)` into closed-token
  `ur.._sw.._rr.._rw..` detail; detail rows only on first occurrence per reset code per
  process; `PushInstallationRegistrar` latch is `@Volatile`, cleared on terminal failures
  only (partial-failure rows stay per event).
- Cloudflare security diff review: 0 findings (see above). No findings to fix.

## Plan-fidelity sweep (every plan in app/plans/)

- No plan file was advanced by this session: ADR #392–#395 are owner-directive / overnight
  items, not plan steps. `habit-streaks-implementation-plan.md` §6.2's "never credit" rule
  is superseded by ADR #392 and the ADR records the supersession. Untracked plan files in
  `app/plans/` (10) are pre-existing owner material, not part of this change and not
  staged.

## Cleanup

- Version bump: versionCode 102 / versionName 1.1.100 in `app/build.gradle.kts` (single bump
  after all work).
- Temporary evidence kept outside the repo (`/tmp/security-audit-20270102/`,
  `/tmp/x6532_v102_*.png`, `/tmp/x6532_v102_support_report.txt`,
  `/tmp/x6532_v102_support_dump.xml`); nothing staged from `/tmp`.
- Untracked `app/plans/*.md` deliberately not staged.
- Rotation guard re-run after the last injected input (0/0).
