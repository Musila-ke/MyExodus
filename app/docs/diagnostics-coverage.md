# Diagnostics Coverage Checklist

*Owner direction 2026-12-05: a device kilometers away must be diagnosable without logcat or a cable — "my VPN makes sites not load", "my App Lock doesn't work", "my backup doesn't work", "my partner's info is not there", "my partnership ended unexpectedly" must all be answerable from one shared support report.*
*Owner directive 2026-12-22 ("eyes everywhere"): this file is the live coverage matrix — every new feature is required to add its row here when it adds instrumentation (see `OBSERVABILITY_REQUIREMENTS.md`, gate question 10).*

## The rail

- **Local ledger:** `DiagnosticsRecorder` (telemetry/) — bounded JSON prefs (`diagnostics_ledger`, 500 entries, 30-day retention, pruned on write and filtered on read). `entries()` is the read model; `exportText(nowMs, snapshot)` is the plain-text support bundle (header: version/device; optional state snapshot; then `time area: code (detail)`, newest last). Pending-upload rows carry a persisted 16-hex id.
- **Crashlytics hop:** every `record(...)` also calls `CrashReporting.featureOutcome("diag/<area>", code, detail)` — metadata only, honors the Settings Crashlytics opt-out. Crashlytics keeps only the most recent ~8 non-fatals per issue, so this is a recent-slice signal.
- **Remote pipeline:** `TelemetryUploadWorker` (`@HiltWorker`, periodic 6 h + process-start one-shot, `NetworkType.CONNECTED`, 60 s pass timeout, ≤5 calls/pass) uploads unuploaded rows in batches ≤100 via the `ingestTelemetry` callable (`TelemetryUploadClient.payload`: installId, app metadata, events `{id, area, code, detail, atMs}`). Server: App Check enforced + auth required, per-event validation (one bad row is rejected+counted without sinking its batch), rate limit 30 calls / 10 min per uid, deletion tombstone refuses, documents land at `telemetryEvents/{installId}__{eventId}` (deterministic id → idempotent retry) with a 30-day `expiresAtMs`; daily `cleanupTelemetryEvents` pass (inside `schedulerDispatcher`, ADR #393) deletes expired rows; `firestore.rules` denies client access. Gated by the same Crash reports opt-out.
- **Privacy contract (Decision 12):** `code` and `detail` are closed-vocabulary tokens — recorded booleans, enum names, counts, revisions, hex/uuid prefixes, exception class names, closed reason tokens. Never labels, package names, partner names, rule names, domains, URLs, or any user text. `DiagnosticsRecorder.clean()` enforces the charset `[A-Za-z0-9_.:+-]` and caps fields at 64 chars; the server refuses free text (validation, not sanitization).
- **Flood control:** persistent conditions record on transition, not per pass (flip guards), high-cadence successes record only when non-trivial, per-process anomalies record once (volatile latch / `recordOnce`), per-episode failure latches (telemetry worker) clear on the next success. The ledger must never cycle itself out within its 30-day window.

## Server-side browser extension API logs (outside the device ledger)

The browser extension backend (`functions/browser-extension/`, ADR #361) logs to Cloud
Logging through `observe.js` `logEvent` with `area: 'browserApi'` — a separate rail from the
Android ledger because that API has no Android diagnostics recorder on the request path.
Event catalogue, hashed-ID rule and redaction (no paths/capabilities/tickets/tokens) are in
`app/docs/browser-extension-backend.md` §10; emulator test 32 asserts the tokens. The
Step 5 extension foundation (ADR #363, `app/docs/browser-extension-foundation.md`) logs
only a closed-token console warning on background status-refresh failure (error class
name); the Step 6 device request client (ADR #364, `app/docs/browser-extension-device-auth.md`)
logs one closed-token warning per failed signed request
(`console.warn('[myexodus] device request failed', code)` — `BrowserApiError.code` or
`UNEXPECTED`); the extension's own device-side diagnostics and telemetry rail are added at
the extension UI/state steps (§7 Steps 12–14), not here yet. The Step 7 Android
browser-management flow (ADR #365, `app/docs/browser-extension-android-pairing.md`) records
on the Android device ledger under the `browser` area (`DiagnosticArea.BROWSER`) — see the
BROWSER row below. The Step 8 policy publisher (ADR #366,
`app/docs/browser-extension-policy-envelope.md`) adds `device_enrolled`, `policy_published`
and `policy_publish_failed` to the same `browser` area — see the BROWSER row below.
The Step 9 DNR compiler and activation journal (ADR #367,
`app/docs/browser-extension-dnr-compiler.md`) is a pure module with no diagnostics rows yet
(its closed result tokens map onto the extension rail when Step 11 wires it into the
runtime).
The Step 10 dataset staging and activation layer (ADR #368,
`app/docs/browser-extension-dataset-staging.md`) is likewise a pure module with no
diagnostics rows yet (its closed updater result codes map onto the extension rail at
Steps 13–14).
The Step 11 sync coordinator and background runtime (ADR #369,
`app/docs/browser-extension-policy-sync.md`) return closed `SyncOutcome` codes and log one
closed-token warning per failed background task (`[myexodus] runtime task failed` +
error class name) — no diagnostics rows are recorded yet; the extension telemetry rail
still lands at Steps 13–14.
The Step 13 block page, telemetry outbox and partner summary (ADR #372,
`app/docs/browser-extension-telemetry.md`) add an extension-local bounded counter in
IndexedDB `meta` (`telemetryDiagnostics`, two kinds: `invalidMessage`,
`unsupportedAttribution`, capped) bumped by the block-page handler; it never leaves the
extension. The Android partner summary read (`browser/summary/BrowserSummaryRepository.kt`)
records on the Android ledger under the `browser` area — see the BROWSER row below.
The Step 14 permission and status UI (ADR #373,
`app/docs/browser-extension-status-permissions.md`) adds no new ledger rows: the canary
stores its closed result locally (`StoredStatus.enforcementSelfTest` /
`enforcementSelfTestAtMs`) and never sends telemetry; failures remain closed-token console
warnings; the onboarding/options/popup pages read `MX_GET_STATUS` only. The extension has
no remote diagnostics rail through Step 14.
The Step 4 dataset publisher (`browser-extension/scripts/publish-dataset.mjs`, ADR #362)
logs one JSON line per state change to stderr — `dataset_published` /
`dataset_publish_noop` with dataset version, previous version, chunks, sizes, sha256 and
etag (closed tokens; never key material or the access token). It is a local build-host CLI,
not a server rail.

## Area coverage (21 areas — every `DiagnosticArea` has at least one live site)

| Area | Sites | Codes | Answers the report |
|---|---|---|---|
| VPN | `vpn/DnsSinkholeVpnService.kt`, `vpn/VpnLifecycle.kt` | engine states (`stopped/starting/active/degraded/failed/revoked`) + detail; `start`, `stop`, `ensure_skipped` (detail: exception class, or `revoked_hold` — ADR #344), `start_failed`+class, `stop_failed`+class, `start_raced_stop`, `dns_upstream_exhausted` (v4/v6, episode entry only — ADR #339), `dns_counters` (`q<n>_ok<n>_rt<n>_ex<n>_avg<n>_ch<n>_cm<n>_lt<n>`, each clamped 0..99999; skipped when all zero; `_lt` = late answers accepted from an earlier upstream candidate — ADR #356), `dns_sockets_rebound` / `dns_sockets_rebind_failed` (detail: closed trigger `network` | `exhausted` — ADR #396: upstream DNS sockets rebound after a network change or an exhaustion trip), `revoked`, `failed`+why, `cname_over_depth`; `flow_counters` (`ur<n>_sw<n>_rr<n>_rw<n>`, each clamped 0..99999; emitted on the 6 h `dns_counters` tick, skipped when all zero — unknown-flow RSTs, idle sweeps, relay resets, writer resets; ADR #395), first occurrence per reset code per process only: `flow_swept` (idle-sweep reset of a connected flow — RST sent to the device), `flow_relay_reset`+exception class, `flow_write_reset`+exception class (per-flow upstream writer — off the pump thread — write failed); `flow_unknown_rst` is counted in `flow_counters` only (RST sent for a segment of a flow the relay no longer knows — RFC 793 §3.2; ADR #386); `safesearch_on` (`udp53_only`) / `safesearch_off`, `safesearch_hit`+`<provider>_<cname\|nodata>_udp53` (once per provider×kind per process) | "VPN keeps dropping / sites don't load / slows browsing" — engine state, revoke, upstream exhaustion, retry/latency counters, filter hit/miss; "an app's traffic stalls under the VPN" — which TCP flow was reset and why (sweep/relay/write/unknown); "is SafeSearch on?" — gate state + which provider answered |
| APP_LOCK | `applock/AppLockController.kt` | `enroll_ok`, `enroll_refused`, `enroll_failed`+reason, `disable_ok`, `disable_refused`, `disable_failed`+reason, `reset_failed`, `unlock_failed`+reason | "App Lock doesn't work" — did enrollment, unlock, or disable fail, and with what failure |
| BACKUP | `backup/BackupAutoWorker.kt`, `ui/settings/BackupKeyViewModel.kt` | worker: `not_signed_in`, `not_configured`, `device_key_missing`, `unchanged`, `uploaded`+rev, `failed_retryable`, `failed_terminal`, `vault_locked`; manual: `upload_ok`+rev, `upload_failed`+reason, `upload_replace_required`, `upload_sign_in_required`, `restore_applied`, `restore_apply_failed`+reason, `restore_preview_ready`+rev, `restore_prepare_failed`+reason, `restore_sign_in_required` | "My backup doesn't work" — did the daily pass run, and where did it stop |
| PARTNER | `accountability/sync/PartnerSyncCoordinator.kt`, `accountability/delivery/PartnerObservationProjection.kt`, `accountability/rulecontrol/PartnerRuleChangeProjection.kt`, `PushInstallationRegistrar.kt`, `PartnerMessagingService.kt`, `PairingReachabilityStore.kt`, `LocalWipeDetector.kt`, `BilateralDeletion.kt`, `MainActivity.kt` (ceremony) | `pair_slice_failed`+class, `consent_unacked` (flip), `drained`+count (only >0), `drain_permission_denied`, `drain_failed`+closed token (Firestore code name or class simple name), `mailbox_not_enrolled` (flip), `signing_init_failed`+class, `monitoring_create_failed`+reason, `rule_create_failed`+reason, `event_create_failed`+reason, projection `staged_no_pair`/`payload_decode_refused` (mapped kind token), `monitoring_missing_install`, `monitoring_decode_refused`, `store_unavailable`; rule-change projection `rule_change_history_superseded`+live verb (ADR #357); `push_registration`+detail (failure rows flip-guarded per distinct detail — one row per failure episode, cleared by a successful registration, ADR #397; ok rows flip-guarded — first success, eligibility flip, or recovery after a failed pass; ADR #395), `push_ignored` (`invalid_nudge_id`/`unrecognized`), `push_token_rotated`, `push_deleted_messages`, `push_wake_received`+detail (`with_id`/`generic`), `protection_push`+state (`STOPPED`/`DEGRADED`/`RECOVERED`), `browser_alert_push`+kind (`UNINSTALL`/`HOST_ACCESS_LOST`/`PRIVATE_WINDOW_LOST`, #187; `SITE_BLOCKED`, #220), `browser_alert_stored`+kind / `browser_alert_store_failed`+kind (feed-row write outcome, ADR #382); `pairing_denied`, `pairing_reachable`, `identity_rotated`; `partner_drain_failed`+class, `partner_drain_rejected`+count, `partner_registration_blocked`+enum; `contact_failed`+closed code, `contact_stale`, `contact_invalid_probe`; `wipe_detected`; `heartbeat_failed`, `heartbeat_resynced`; bilateral deletion `unpair_initiated`+resumed/reachable/unreachable, `unpair_failed`+not_enrolled, `unpair_received`, `unpair_server_terminated`, `unpair_terminated`; ceremony `ceremony_<outcome>` (closed reason tokens) | "My partner's info is not there / updates don't arrive / partnership ended" — which stage broke: consent, signing, mailbox, drain, push, contact, heartbeat, unpair, or pairing ceremony |
| PLAN | `accountability/plan/PartnerPlanReceiver.kt`, `accountability/sync/PartnerSyncCoordinator.kt` | `published`+rev, `progress_sent`+rev, `publish_applied`+rev, `progress_applied`+rev (receiver rows only when a write happened) | "Partner didn't see the plan change" — was it sent, and was it applied on the other side |
| RECOVERY | `recovery/RecoverySessionRepository.kt` | `store_locked` | "Recovery history is missing a session" — skipped because the vault was locked at the time |
| UPDATE | `update/UpdateDiagnostics.kt` (forwards all `UpdateCoordinator`/worker/receiver events), `UpdateInstallReceiver.kt` | `check_ok`, `check_failed` (+closed `AttemptError` reason token), `policy_rejected`, `download_enqueued`, `download_verified`, `download_failed`, `transfer_started`, `transfer_retry`, `install_committed`, `install_failed`, `install_status`, `install_deferred`, `install_superseded`, `attempt_reconciled` (+reason `<from>><to>`) (+seq/mode/ver/bytes/inst/reason detail; `install_deferred` reason = AttemptError name or `HALT`/`VERSION_BEHIND`/`VERSION_SUPERSEDED`/`RELEASE_MISMATCH`/`SEQUENCE_STALE`/`NOT_ELIGIBLE`) | "The update didn't arrive/install" — check → policy → transfer → verify → install, each stage on the ledger; a stale staged attempt superseded by a newer offer is its own row (ADR #380); a lost-step reconcile transition is its own row (ADR #381) |
| ACCESSIBILITY | `accountability/monitoring/MonitoringSnapshotRecorder.kt` | `cause_<wire>` on cause transitions (toggle off vs service down vs probe unknown) | "Partner gets 'accessibility off' alerts" — the recorded cause at snapshot time |
| PERMISSIONS | `MonitoringSnapshotRecorder.kt`, `accountability/monitoring/PartnerPermissionLossReporter.kt` | `probe_failed` (flip), `lost_<capability>` / `restored_<capability>` on transitions, `gap_raised_<capability>` (+accessibility cause), `gap_skipped_no_rules_<capability>` (loss with no live rule needing the grant — no gap row, no alert; ADR #358), `gap_store_failed`, `a11y_update_swap_waived` (once per process — the update-swap grace kept ACCESSIBILITY claimed, ADR #354) | "Partner saw a permission gap" — which capability, when it flipped, whether a gap alert was raised or skipped for lack of a live rule, whether its feed row stored |
| DATABASE | `data/db/AppRulesStoreFactory.kt` | `open_failed`+health state (once per outage; success clears the latch) | "Rules/usage history is empty" — the vault failed to open and in which recovery state |
| NOTIFICATIONS | `notifications/NotificationAccess.kt` | `post_denied` / `post_allowed` on transitions | "I never got an alert" — POST_NOTIFICATIONS or channel toggle was off the whole time |
| SOS | `accountability/sos/NudgeRepository.kt` | `sent`, `rate_limited`+reason, `unavailable`+stage (pair/uid/cek/server), `could_not_confirm`, `offline` | "My SOS nudge didn't reach my partner" — where the send stopped |
| BLOCKING | `blocking/ProtectionStatusMonitor.kt`, `BlockerAccessibilityService.kt`, `OverlayController.kt`, `EnforcementForegroundService.kt`, `BrowserUrlScanner.kt`, `blocking/RulesRepository.kt` (telemetry seam), `di/DatabaseModule.kt` | `degradation_<level>`+`<cause>_<authority>` on transitions, `a11y_connected`/`a11y_destroyed`, `overlay_show_failed`+`dialog_/addview_<category>`, `tick_timeout`+`tick:<n>` (once per service), `fgs_start_refused`, `wall_kept_protected` (a persistent wall kept over a non-displacing protected surface, once per wall), `url_scan_noop`+reason, `rule_create`/`rule_update`/`rule_delete`/`rule_expire` (`+n<count>`)/`rule_batch_create`/`rule_batch_update`/`rule_batch_delete`/`rule_assign` with outcome + closed reason | "Blocking isn't working" — degradation level and cause, a11y service bound, overlay failures, hung ticks, URL scanner fail-open, rule write outcomes |
| DOMAIN_USAGE | `blocking/usage/UsageDiagnosticsRecorder.kt`, `domainusage/DomainUsageEngine.kt` | `clock_anomaly`+`boot_count_unreadable`, `reboot_boundary`+`unobserved_ms`, `measurement_gap`+`gap_ms/source` (`_sleep_ms:<n>` — ADR #149 RC-1), engine `breaker_tripped`, `fatal_vm_error`+className, `db_degraded`+bool | "Usage numbers look wrong / engine stopped" — clock anomaly, reboot gap, measurement gap with source, breaker/system fault |
| DOMAIN_INTEL | `domainintel/DatasetUpdater.kt`, `DnsCategoryFilter.kt`, `domainintel/*Sync*`, `CategorySyncWorker.kt`, `MainActivity.kt` | `dataset_metadata_ok`+seq, `dataset_activated`+seq, `dataset_repair_needed`, `dataset_state_tamper`, `dataset_commit_refused`, `dataset_invalid`+closed reason (`open_failed`/`rows_mismatch`/`categories_unreadable`/`categories_invalid`/`index_missing`/`rename_failed`), kill switch `dataset_remote_blocked`/`dataset_target_revoked`+seq; signed-chain failures `root_keys_invalid`, `root_unavailable`, `root_rollback`, `root_expired`, `metadata_unreachable`, `dataset_sequence_regression`, `storage_insufficient`, `artifact_download_failed` + related closed codes; `queue_expired`+lost count, `consent_synced`, `upload_ok`+accepted, `upload_expired`+expired, `heartbeat_failed`+class, `category_sync_skipped` (`vault_locked`/`timed_out`/`registration_unavailable`/`no_installation`/`store_locked`), `category_sync_failed`+class/`verdict_count_mismatch`, `category_inbox_ok`/`category_inbox_failed` | "Category blocking isn't updating / stopped" — which signed-chain stage broke, dataset health, kill switch, queue/upload outcome, sync skip reason |
| WIDGET | `widget/ProtectionSnapshotWriter.kt` | `render_failed`+class, `snapshot_failed`+class | "The widget is stale" — snapshot render vs write failure |
| ACCOUNT | `account/AuthCoordinator.kt`, `DeletionCoordinator.kt`, `GuestImportCoordinator.kt`, `LocalSessionManager.kt`, `ScopeRecovery.kt`, `accountability/state/LocalSessionManager` (session events) | `auth_<operation>`+`ok`/failure enum/`unknown`, `auth_reauth_required`, `auth_sign_out`+`ok`/failure/`pause_notice_failed`, `auth_verify_email`+`quiet_failed`; `deletion_account`+`reauth_failed`, `local_removal`+`ok`/`pending_writes`, `retained_removal`+`ok`, code+failed enum/`unknown`/`ok`/`sign_out_blocked`; `transition_completed`+terminated count, `transition_failed`+step_failure; `guest_imported`+counts, `guest_import_failed`+closed reason (`store_unavailable`/`import_failed`/`journal_write_failed`/`cloud_conflict`/`cloud_unavailable`), `guest_import_dryrun_failed`+class, `guest_import_pending_restore`; `local_snapshot_capture_failed`+class, `retained_scope_read_failed`+class, `recovery_stage_failed`+reason, `recovery_staged`, `retained_local_restore_failed`+reason, `retained_local_restored`+counts; session events `session_cloud_blocked`, `session_pending_writes_blocked`, `session_signout_reconciled`, `session_scope_recovery_offered`, `session_guest_recovery_offered`, `session_push_unregister_deferred` | "Auth keeps signing me out / guest→account switch failed / progress disappeared" — which auth op, which transition step, which recovery/restore stage |
| STREAKS | `di/StreaksModule.kt` (HabitRepository seam), `streaks/MilestoneAlarmReceiver.kt`, `MilestoneAlerter.kt`, `MilestoneBootReceiver.kt` | `streak_create` ok/rejected+reason, `relapse_log` outcome+reason, `streak_anomaly` type:resolution, `alarm_invalid`, `alarm_received`+day, `alarm_failed`+class, `milestone_skipped` (`no_streak`/`relapsed`/`no_milestone`/`not_achieved`/`habit_missing`/`post_denied`/`claim_taken`), `milestone_posted`+day, `boot_reconcile`+`ok`, `boot_reconcile_failed`+class | "My streak didn't count / milestone didn't fire" — create/relapse rejections, anomalies, alarm handling, every skip reason, posted confirmation, boot reconcile |
| PERF | `telemetry/CpuHealthSampler.kt` | `cpu_daily` (`cpu_ms:<delta>_span_ms:<span>`, one row per 24 h from the FGS poll; negative delta = process restart → re-baseline, no row) | "Is MyExodus draining battery?" — the process-CPU number (ADR #347) |
| TELEMETRY | `telemetry/TelemetryUploadWorker.kt` | `upload_timeout`, `upload_failed`+class, `no_install_id`, `upload_deferred`+code, `batch_rejected`+reason (sanitized ≤32-char token or `unknown`), `upload_recovered` — one row per failure episode (latch clears on success) | "Is the remote pipeline itself healthy?" — upload failures, refusals, and recovery without retry-noise flood |
| BROWSER | `browser/pairing/BrowserPairingRepository.kt`, `browser/devices/BrowserDevicesRepository.kt`, `browser/policy/BrowserPolicyPublisher.kt`, `browser/summary/BrowserSummaryRepository.kt` | `pairing_qr_rejected`+`invalid`/`expired`, `pairing_sign_in_required`, `pairing_reauth_required`, `pairing_envelope_failed`, `pairing_prepared`, `key_registered`+status, `key_register_reauth_required`, `key_rotated` (`conflict`), `key_register_failed`+code, `pairing_approved`, `pairing_approve_failed`+code, `pairing_completed`, `pairing_session_expired`, `pairing_session_cancelled`, `pairing_poll_failed`+code (terminal/poll-failure rows once per session), `devices_loaded`+count, `devices_load_failed`+code, `device_revoked`, `device_revoke_failed`+code, `unpair_decided`+decision, `unpair_decision_failed`+code, `device_dismissed`+`revoked`/`removed` (#221), `device_enrolled`+browserFamily, `policy_published`+`rev:<n>`, `policy_publish_failed`+`code:<CODE>` (per failing device/pass), `browser_summary_loaded`+`complete`/`incomplete`, `browser_summary_failed`+`code:<CODE>` | "Browser pairing didn't complete / a browser is still listed / revoke, unpair or delete didn't work / enrolled browser didn't get a policy revision / the browser block-page summary didn't load" — QR rejection or expiry, sign-in/reauth, key registration + epoch rotation, SAS preparation, approval, session terminal state, device list and per-device actions, policy revision publication and its failure code, partner summary load and its telemetry-incomplete flag |

## Product analytics events (owner go 2026-12-22)

`telemetry/ProductAnalytics.kt` — `FirebaseAnalytics.logEvent` with a closed vocabulary; the
same Settings "Crash reports" opt-out gates it and also calls `setAnalyticsCollectionEnabled(false)`.
15 events: `update_staged`, `update_installed`, `toggle_changed` (params `toggle`, `enabled`),
`gap_alert_shown` (param `capability`), `rule_created`, `rule_updated`, `rule_deleted`,
`rule_expired`, `batch_created`, `batch_updated`, `batch_deleted`, `rule_partner_changed`,
`habit_onboarded`, `relapse_logged`, `streak_anomaly` (anomaly type + resolution).

## Deliberate exclusions (and why)

- **`VaultLockedException` in `AppRulesStoreFactory.open()`** — normal App Lock operation; the
  user-visible consequence is recorded at its own site instead.
- **Overlay hide failures** — cosmetic teardown path.
- **High-cadence successes** — drain rows only when `eventsDelivered > 0`; unchanged backup
  records once per daily pass.
- **`PartnerPlanRepository` internals** — store-null is covered centrally by `DATABASE/open_failed`.
- **User content anywhere** — Decision 12 forbids it; codes reference enum/state names only.
- **Notification display on the partner phone (T3) / FCM delivery receipts** — not technically
  observable without the receiver's clock or provider receipt (plan ruling; `MyExodus Monitoring.md` §2).

## Verification

- `telemetry/DiagnosticsRecorderTest` — bound at 500, 30-day prune on write + filter on read,
  charset sanitization, 64-char cap, blank detail → null, export header/order, pending-upload
  id assignment and markUploaded.
- `telemetry/TelemetryUploadClientTest` — payload carries closed-vocabulary fields and
  sanitized OEM; `MAX_EVENTS_PER_CALL = 100`; callable name `ingestTelemetry`.
- `telemetry/CpuHealthSamplerTest` — daily row cadence and re-baseline on negative delta.
- Server: `functions/test/telemetry-ingest-logic.test.js` (11 tests — closed field set, area
  set, free-text refusal, per-event drop, all-invalid refusal, detail rules, installId,
  batch bound, timestamp window, app metadata, deterministic doc) + emulator
  `functions/emulator-test/telemetry-ingest.emulator.js` (7 tests — auth write, idempotent
  re-upload, mixed batch, missing auth, invalid payload, deletion tombstone, rate window).
- Instrumentation sites are covered by their hosts' tests (sync coordinator, plan receiver,
  recovery, usage recorder, protection monitors, backup view model, streak/rule seams).
- Support export surface: Settings → Support report (`ui/settings/SupportReportScreen.kt`)
  renders `exportText(nowMs, supportSnapshotLines(context))` — header rows from
  `settings/SupportSnapshot.kt` (closed-vocabulary `key=value`: vpn, private_dns,
  youtube_strict, usage_access, battery_exempt, overlay, integrity, accessibility,
  notifications) — and shares it as a `.txt` attachment through a `FileProvider`
  (`${applicationId}.support`, cache `support-reports/myexodus-support-report.txt`,
  `ACTION_SEND` `text/plain` + `EXTRA_STREAM` with a read grant; `EXTRA_TEXT` fallback only
  when the cache file cannot be written because receiving apps cut it at 20,000 chars —
  `SupportReportShareTest`).
- **Device leg PASSED 2026-12-05 (X6532, v53):** preview + header + live rows + share chooser.
- **Remote pipeline device leg:** pending deploy of `ingestTelemetry`/`cleanupTelemetryEvents`
  and the physical-device upload proof (task #111/#112).
