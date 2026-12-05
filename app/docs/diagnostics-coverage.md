# Diagnostics Coverage Checklist

*Owner direction 2026-12-05: a device kilometers away must be diagnosable without logcat or a cable — "my VPN makes sites not load", "my App Lock doesn't work", "my backup doesn't work", "my partner's info is not there", "my partnership ended unexpectedly" must all be answerable from one shared support report.*

## The rail

- **Local ledger:** `DiagnosticsRecorder` (telemetry/) — bounded JSON prefs (`diagnostics_ledger`, 500 entries, 30-day retention, pruned on write and filtered on read). `entries()` is the read model; `exportText(nowMs)` is the plain-text support bundle (header: version/device; then `time area: code (detail)`, newest last).
- **Remote hop:** every `record(...)` also calls `CrashReporting.featureOutcome("diag/<area>", code, detail)` — metadata only, honors the Settings Crashlytics opt-out. The local ledger is read only by the user's own export.
- **Privacy contract (Decision 12):** `code` and `detail` are closed-vocabulary tokens — recorded booleans, enum names, counts, revisions, hex/uuid prefixes, exception class names. Never labels, package names, partner names, rule names, domains, or any user text. `DiagnosticsRecorder.clean()` enforces the charset `[A-Za-z0-9_.:+-]` and caps fields at 64 chars.
- **Flood control:** persistent conditions record on transition, not per pass (flip guards), high-cadence successes record only when non-trivial, per-process anomalies record once (volatile latch). The ledger must never cycle itself out within its 30-day window.

## Area coverage (every `DiagnosticArea` has at least one live site)

| Area | Sites | Codes | Answers the report |
|---|---|---|---|
| VPN | `vpn/DnsSinkholeVpnService.kt`, `vpn/VpnLifecycle.kt` | engine states (`stopped/starting/active/degraded/failed/revoked`) + detail; `start`, `stop`, `ensure_skipped`, `start_failed`, `stop_failed`, `start_raced_stop`, `dns_upstream_exhausted` (v4/v6), `revoked`, `failed`+why | "VPN keeps dropping / sites don't load" — was it active, degraded, revoked by the OS, or was DNS upstream dead? |
| APP_LOCK | `applock/AppLockController.kt` | `enroll_ok`, `enroll_refused`, `enroll_failed`+reason, `disable_ok`, `disable_refused`, `disable_failed`+reason, `reset_failed`, `unlock_failed`+reason | "App Lock doesn't work" — did enrollment, unlock, or disable fail, and with what failure |
| BACKUP | `backup/BackupAutoWorker.kt`, `ui/settings/BackupKeyViewModel.kt` | worker: `not_signed_in`, `not_configured`, `device_key_missing`, `unchanged`, `uploaded`+rev, `failed_retryable`, `failed_terminal`, `vault_locked`; manual: `upload_ok`+rev, `upload_failed`+reason, `upload_replace_required`, `upload_sign_in_required`, `restore_applied`, `restore_apply_failed`+reason, `restore_preview_ready`+rev, `restore_prepare_failed`+reason, `restore_sign_in_required` | "My backup doesn't work" — did the daily pass run, and did it stop on sign-in, config, or upload |
| PARTNER | `accountability/sync/PartnerSyncCoordinator.kt`, `accountability/delivery/PartnerObservationProjection.kt`, `MainActivity.kt` (ceremony) | `pair_slice_failed`, `consent_unacked` (flip), `drained`+count (only >0), `drain_permission_denied`, `drain_failed`+reason, `mailbox_not_enrolled` (flip), `signing_init_failed`, `monitoring_create_failed`+reason, `rule_create_failed`+reason, `event_create_failed`+reason, projection `staged_no_pair`, `payload_decode_refused`, `monitoring_missing_install`, `monitoring_decode_refused`, `store_unavailable`, ceremony `ceremony_<outcome>` | "My partner's info is not there / updates don't arrive" — which stage broke: consent, signing, mailbox, drain, decode, or pairing ceremony |
| PLAN | `accountability/plan/PartnerPlanReceiver.kt`, `accountability/sync/PartnerSyncCoordinator.kt` | `published`+rev, `progress_sent`+rev, `publish_applied`+rev, `progress_applied`+rev (receiver rows only when a write happened) | "Partner didn't see the plan change" — was it sent, and was it applied on the other side |
| RECOVERY | `recovery/RecoverySessionRepository.kt` | `store_locked` | "Recovery history is missing a session" — skipped because the vault was locked at the time |
| UPDATE | `update/UpdateDiagnostics.kt` (forwards all `UpdateCoordinator`/worker/receiver events) | `check_ok`, `check_failed`, `policy_rejected`, `download_enqueued`, `download_verified`, `download_failed`, `transfer_started`, `transfer_retry`, `install_committed`, `install_failed`, `install_status` (+seq/mode/ver/bytes/inst detail) | "The update didn't arrive/install" — check → policy → transfer → verify → install, each stage on the ledger |
| ACCESSIBILITY | `accountability/monitoring/MonitoringSnapshotRecorder.kt` | `cause_<wire>` on cause transitions (toggle off vs service down vs probe unknown) | "Partner gets 'accessibility off' alerts" — the recorded cause at snapshot time |
| PERMISSIONS | `MonitoringSnapshotRecorder.kt`, `accountability/monitoring/PartnerPermissionLossReporter.kt` | `probe_failed` (flip), `lost_<capability>` / `restored_<capability>` on transitions, `gap_raised_<capability>` (+accessibility cause) | "Partner saw a permission gap" — which capability, when it flipped, and whether a gap alert was raised |
| DATABASE | `data/db/AppRulesStoreFactory.kt` | `open_failed`+health state (once per outage; success clears the latch) | "Rules/usage history is empty" — the vault failed to open and in which recovery state |
| NOTIFICATIONS | `notifications/NotificationAccess.kt` | `post_denied` / `post_allowed` on transitions | "I never got an alert" — POST_NOTIFICATIONS or channel notification toggle was off the whole time |
| SOS | `accountability/sos/NudgeRepository.kt` | `sent`, `rate_limited`+reason, `unavailable`+stage (pair/uid/cek/server), `could_not_confirm`, `offline` | "My SOS nudge didn't reach my partner" — where the send stopped |
| BLOCKING | `blocking/ProtectionStatusMonitor.kt`, `blocking/BlockerAccessibilityService.kt`, `blocking/OverlayController.kt`, `blocking/EnforcementForegroundService.kt`, `blocking/RulesRepository.kt` (via telemetry seam), `di/DatabaseModule.kt` | `degradation_<level>`+`<cause>_<authority>` on transitions, `a11y_connected`/`a11y_destroyed` (edge-triggered), `overlay_show_failed`+`dialog_/addview_<category>`, `tick_timeout`+tick (once per service), `fgs_start_refused`, `rule_create`+outcome/reason | "Blocking isn't working" — degradation level and cause, whether the a11y service was even bound, whether the overlay could be shown, whether enforcement ticks hung |
| DOMAIN_USAGE | `blocking/usage/UsageDiagnosticsRecorder.kt` | `clock_anomaly` (boot count unreadable), `reboot_boundary`+unobserved_ms, `measurement_gap`+gap_ms/source | "Usage numbers look wrong" — clock anomaly, reboot gap, or measurement gap with source |
| WIDGET | `widget/ProtectionSnapshotWriter.kt` | `render_failed`, `snapshot_failed` (+exception class) | "The widget is stale" — snapshot render vs write failure |
| ACCOUNT | `account/GuestTransitionCoordinator.kt` | `transition_completed`+terminated count, `transition_failed`+step_failure | "The guest→account switch failed" — which step (prepare/finalize/cancel) and failure |
| STREAKS | `di/StreaksModule.kt` (HabitRepository seam), `streaks/MilestoneAlarmReceiver.kt` | `streak_create`/`relapse_log` + outcome:reason, `alarm_failed`+exception | "My streak didn't count / milestone didn't fire" — repository rejections and alarm-handler failures |

## Deliberate exclusions (and why)

- **`VaultLockedException` in `AppRulesStoreFactory.open()`** — the pre-unlock gate refusing is normal App Lock operation; recording it would flood the ledger on every pre-unlock pass. The user-visible consequence (a skipped recovery session) is recorded at its own site instead.
- **Overlay hide failures** — cosmetic teardown path; no user-visible feature depends on `hide()` succeeding.
- **High-cadence successes** — e.g. drain rows only when `eventsDelivered > 0`; unchanged backups record `unchanged` once per daily pass (bounded), not per check.
- **`PartnerPlanRepository` internals** — store-null is covered centrally by `DATABASE/open_failed`; blank titles are user input, not failure.
- **User content anywhere** — Decision 12 forbids it; codes reference enum/state names only.

## Verification

- `telemetry/DiagnosticsRecorderTest` — bound at 500, 30-day prune on write + filter on read, charset sanitization, 64-char cap, blank detail → null, export header/order.
- Instrumentation sites are covered by their hosts' existing tests (sync coordinator, plan receiver, recovery, usage recorder, protection monitors, backup view model, notification-free by design).
- Support export surface: Settings → Support report (task #14) renders `exportText()` with a plain-text `ACTION_SEND` share; the user sends it over any messenger — no cable, no remote pull.
- **Device leg PASSED 2026-12-05 (physical X6532, signed release, `install -r` over v53, data intact):** Settings → Support report rendered the preview with the header (1.1.51 (53), INFINIX X6532, Android 34) and live rows recorded by the same session — `blocking: a11y_connected`, `vpn: start/degraded (DNS_LOOP_DOWN)/active`, `update: check_ok (seq:27_OFFER_ver:53)` after a manual check; "Share report" opened the system chooser with the text preview. No FATAL / VaultLocked / crash-buffer entries during the drive.
