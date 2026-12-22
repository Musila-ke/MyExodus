# Observability Triple-Verification Audit — 2026-12-22

*Owner directive: "WE MUST HAVE EYES EVERYWHERE ACROSS MYEXODUS." This file records the
independent re-audit (Pass 1), the end-to-end telemetry pipeline verification (Pass 2), the
root-cause diagnostic quality check (Pass 3), the privacy re-audit, the manual-diagnostics
retirement decision, the redundancy review and the remaining gaps. Everything below was
re-verified against the source on this date; nothing is carried over from earlier notes.*

## Method and counts (source as of this date)

- 569 main Kotlin files; 44 files call `DiagnosticsRecorder` (186 `DiagnosticArea.` call sites).
- 20 `DiagnosticArea` wire names: vpn, app_lock, backup, partner, plan, recovery, update,
  accessibility, permissions, database, notifications, sos, blocking, domain_usage,
  domain_intel, widget, account, streaks, perf, telemetry.
- 565 `Log.*` call sites — logcat only, never the evidence path.
- Remote telemetry pipeline: `telemetry/TelemetryUploadClient.kt`, `telemetry/TelemetryUploadWorker.kt`,
  `functions/telemetry-ingest-logic.js`, `functions/telemetry-ingest.js`, `functions/cleanup.js`
  (`cleanupTelemetryEvents`, daily 17:04 UTC), `functions/index.js` (exports), `firestore.rules`
  (`telemetryEvents` read/write false).
- Product analytics: 15 `EVENT_*` constants in `telemetry/ProductAnalytics.kt`.
- Test evidence: app JVM (Robolectric) suites for telemetry, accountability, blocking, streaks,
  account; functions `npm --prefix functions test` (27 test files, 313 pass / 0 fail);
  functions emulator suite `npm --prefix functions run test:telemetry` (7/7 pass).

---

## 1. Pass 1 — Architecture re-audit and component coverage matrix

Every architectural layer was walked: UI/ViewModels, repositories, services, workers/receivers,
DB/DAOs, network clients, backend callables, auth flows, permission-dependent operations,
background and scheduled work, state machines, external dependencies. Statuses:

- **FULLY COVERED** — success + failure paths and transitions observable through the ledger,
  forwardable to Crashlytics `diag/<area>`, and (when opt-in + online) to `telemetryEvents`.
- **PARTIALLY COVERED** — main boundary observable; named sub-path open.
- **NOT TECHNICALLY OBSERVABLE** — no signal exists on the device or server (evidence cannot
  be created).

| Area | Status | Evidence surface (source-verified) |
|---|---|---|
| VPN / DNS engine | FULLY COVERED | engine states `stopped/starting/active/degraded/failed/revoked` + detail; start/stop/start_failed/stop_failed/ensure_skipped (`class`/`revoked_hold`)/start_raced_stop; `dns_upstream_exhausted` (v4/v6, episode-only); `safesearch_on` (`udp53_only`)/`safesearch_off`/`safesearch_hit` (`<provider>_<cname|nodata>_udp53`); `dns_counters` numeric row `q/ok/rt/ex/avg/ch/cm` clamped 0..99999 (`DnsSinkholeVpnService.kt:845-863`); `cname_over_depth`; `revoked`; `failed`+why |
| App Lock | FULLY COVERED | enroll_ok/refused/failed+reason; disable_ok/refused/failed+reason; reset_failed; unlock_failed+reason |
| Backup | FULLY COVERED | worker outcomes (not_signed_in, not_configured, device_key_missing, unchanged, uploaded+rev, failed_retryable, failed_terminal, vault_locked) + manual upload/restore codes |
| Partner delivery / sync | FULLY COVERED | pair_slice_failed; consent_unacked; drained; drain_permission_denied; drain_failed (now closed token: Firestore code name or class simple name — never `getMessage()`); mailbox_not_enrolled; signing_init_failed; monitoring/rule/event create failures; staged_no_pair + payload_decode_refused + monitoring_missing_install + monitoring_decode_refused + store_unavailable; ceremony_<outcome>; push_registration; push_ignored (`invalid_nudge_id`/`unrecognized`); push_token_rotated; push_deleted_messages; pairing_denied/pairing_reachable/identity_rotated; partner_drain_failed/partner_drain_rejected; partner_registration_blocked; contact_failed/contact_stale/contact_invalid_probe; wipe_detected; heartbeat_failed/heartbeat_resynced; bilateral-deletion unpair_* rows |
| Plan | FULLY COVERED | published/progress_sent/publish_applied/progress_applied + rev |
| Recovery | FULLY COVERED | store_locked |
| Update / installer | FULLY COVERED | check_ok, check_failed, policy_rejected, download_enqueued, download_verified, download_failed, transfer_started, transfer_retry, install_committed, install_failed, install_status (seq/mode/ver/bytes/inst) via `UpdateDiagnostics` forwarding into the ledger; updater numeric store for `summary()` |
| Accessibility + permissions | FULLY COVERED | cause_<wire>; probe_failed; lost_/restored_<capability>; gap_raised_<capability>+cause; gap_store_failed |
| Database | FULLY COVERED | open_failed + health state (once per outage) |
| Notifications | FULLY COVERED | post_denied/post_allowed transitions |
| SOS | FULLY COVERED | sent; rate_limited+reason; unavailable+stage(pair/uid/cek/server); could_not_confirm; offline |
| Blocking / enforcement | FULLY COVERED | degradation_<level>+<cause>_<authority>; a11y_connected/destroyed; overlay_show_failed (dialog_/addview_<category>); tick_timeout; fgs_start_refused; `url_scan_noop`+reason (fail-open URL scanner path); rule_create/update/delete/expire(+n<count>)/batch_create/batch_update/batch_delete/assign with closed failure reasons |
| Domain usage metering | FULLY COVERED | clock_anomaly; reboot_boundary+unobserved_ms; measurement_gap+gap_ms/source (+sleep_ms); engine `breaker_tripped`, `fatal_vm_error`+className, `db_degraded` |
| Domain intelligence | FULLY COVERED | dataset_metadata_ok/activated + seq; repair_needed; state_tamper; commit_refused; dataset_invalid + closed reason; signed-chain fail codes; kill switch dataset_remote_blocked/target_revoked; category_sync_skipped (vault_locked/timed_out/registration_unavailable/no_installation/store_locked), category_sync_failed (class / verdict_count_mismatch), consent_synced, upload_ok/upload_expired; queue_expired |
| Widget | FULLY COVERED | render_failed/snapshot_failed + class |
| Account / auth / session | FULLY COVERED | auth_<operation>+ok/failure-enum/unknown; auth_reauth_required; auth_sign_out ok/failed-reason/pause_notice_failed; auth_verify_email quiet_failed; deletion_* rows; local_removal/retained_removal; transition_completed/failed; guest_import_* (failed reasons, imported counts, pending_restore); recovery_stage_failed/recovery_staged; retained_local_restore_failed/retained_local_restored; session_* events (session_cloud_blocked, session_pending_writes_blocked, session_signout_reconciled, session_scope_recovery_offered, session_guest_recovery_offered, session_push_unregister_deferred) |
| Streaks / milestones | FULLY COVERED | streak_create/relapse_log + outcome/reason; streak_anomaly type:resolution; alarm_invalid; alarm_received+day; alarm_failed; milestone_skipped + 7 closed reasons (no_streak, relapsed, no_milestone, not_achieved, habit_missing, post_denied, claim_taken); milestone_posted+day; boot_reconcile ok / boot_reconcile_failed+class |
| Perf | FULLY COVERED | `cpu_daily` numeric row (`cpu_ms:<delta>_span_ms:<span>`) |
| Telemetry pipeline itself | FULLY COVERED (added this audit) | `telemetry` area: upload_timeout, upload_failed+class, no_install_id, upload_deferred+code, batch_rejected+reason, upload_recovered — once-per-episode latch, cleared on next success |

### Blind spots found and closed in this pass

1. Rules lifecycle below create had no outcome rows (update/delete/expire/batch/assign) — the
   editor's "rules not saving" could not be distinguished from a silent expire. Closed with
   `RulesRepository` tracked seams emitting closed reasons.
2. Milestone notification path (alarm received → eligibility → denied grant → post) was silent
   except failures; "didn't receive my milestone notification" was undiagnosable. Closed with
   `alarm_received`/`alarm_invalid`/`milestone_skipped`/`milestone_posted`/`boot_reconcile*`.
3. Category sync worker had no outcome row (skipped/failed were invisible). Closed with
   `category_sync_skipped`/`category_sync_failed`/`consent_synced`/`upload_ok`/`upload_expired`,
   deduplicated via `recordOnce`.
4. Account/session transitions (auth operations, deletion, guest import, scope recovery,
   retained restore) had no rows. Closed across `AuthCoordinator`, `DeletionCoordinator`,
   `GuestImportCoordinator`, `ScopeRecovery`, `LocalSessionManager`, `BilateralDeletion`.
5. URL scanner fail-open path (`BrowserUrlScanner`) had no row. Closed with `url_scan_noop`.
6. Partner lifecycle (push ignored/rotated, registration blocked, contact outcomes, pairing
   reachability, heartbeat resync, wipe detect) had no rows. Closed.
7. Domain-usage engine protection events (breaker trip, fatal VM error, DB degrade) had no
   rows. Closed.
8. VPN had no latency/volume numbers — `dns_counters` numeric row added (clamped, so
   `clean()` charset holds).
9. No process-CPU row — `PERF/cpu_daily` added (CpuHealthSampler).
10. Product analytics was 4 stub events — extended to 15 (update staged/installed,
    toggle_changed, gap_alert_shown, rule_created/updated/deleted/expired, batch_created/
    updated/deleted, rule_partner_changed, habit_onboarded, relapse_logged, streak_anomaly).
11. Support report lacked a state snapshot header — `settings/SupportSnapshot.kt` added so
    the export opens with the device state (version, VPN engine, a11y, partner, backup, etc.).
12. The telemetry pipeline itself was invisible — `telemetry` area + worker latch added.

### NOT TECHNICALLY OBSERVABLE (evidence cannot exist on the device)

- **Notification display on the partner's phone (T3)** — would require the receiver clock;
  cross-device clock skew makes it dishonest (existing plan ruling, `MyExodus Monitoring.md`
  §2). Send acceptance is explicitly not delivery.
- **FCM delivery receipts** — the server holds provider acceptance only; no read receipt.
- **OS-initiated installer abort cause** — e.g. Alpha's 12-18 `inst=3` 0.22–0.35 s after
  commit carried no `EXTRA_STATUS_MESSAGE`; the AOSP status producers and timeouts make an
  auto-abort in that window unexplained from held evidence (`app-update-channel.md`).
- **Why Android killed a service/process** (LMK vs OEM cleaner vs user) — the app records its
  own side (fgs_start_refused, boot_reconcile, re-ensure rows, engine state transitions) but
  the system side is not exposed to the app.

---

## 2. Pass 2 — End-to-end telemetry pipeline verification

Chain: `DiagnosticsRecorder.record()` → local ledger (prefs `diagnostics_ledger`, 500 rows /
30 days, rows `{t,a,c,d,i,u}`) → `CrashReporting.featureOutcome("diag/<area>", …)` (recent-slice,
Crashlytics) and `TelemetryUploadWorker` → `ingestTelemetry` callable (App Check + auth,
per-event validation, rate limit 30/10 min per uid, deletion tombstone) → Firestore
`telemetryEvents/{installId}__{eventId}` (30-day `expiresAtMs`) → `cleanupTelemetryEvents`
daily deletion. Retrieval: Firestore console/API read (server-only access per `firestore.rules`),
Crashlytics issue view, or the user's Support report export.

Fixes made in this pass:

- **One invalid event no longer sinks a batch.** `functions/telemetry-ingest-logic.js`
  partitions per event: valid rows are written, invalid rows increment `rejected` (first
  reason returned when all are invalid). `functions/telemetry-ingest.js` logs a warning and
  returns `{accepted, rejected}`. The client treats an accepted batch as acknowledged; the
  local ledger keeps the original row for export.
- **The uploader observes itself.** New `DiagnosticArea.TELEMETRY`; `TelemetryUploadWorker`
  records `upload_timeout`, `upload_failed`+class, `no_install_id`, `upload_deferred`+code,
  `batch_rejected`+sanitized server reason (≤32 chars, closed charset; else `unknown`),
  `upload_recovered`. A `@Volatile failureRecorded` latch writes one row per failure episode
  so an outage cannot fill the 500-row ledger.

| Scenario | Behavior (source-verified) | Evidence |
|---|---|---|
| Offline / network lost | WorkManager constraint `NetworkType.CONNECTED` holds the job; ledger rows stay pending until then | `TelemetryUploadWorker` enqueue + constraints; ledger persistence test |
| Process death mid-upload | Rows are marked uploaded only after the server call returns; unmarked rows upload next pass; server doc id deterministic → idempotent | `DiagnosticsRecorderTest` pending/ markUploaded; emulator "re-uploading the same batch is idempotent" |
| Duplicate delivery | deterministic doc id `${installId}__${eventId}`; second write overwrites the same doc | emulator idempotency test |
| Backend unavailable / callable throws | `Result.retry()`; one `upload_deferred`/`upload_failed` row per episode; recovers next success | worker code; `Functions` error branch |
| Auth signed-out / transitioning | `uidResolver.ensureUid() ?: return success` — next periodic pass rechecks, no retry storm | worker code |
| Account deletion in progress | server tombstone → `PERMISSION_DENIED`; client returns success and stops (data going away) | emulator tombstone test; worker branch |
| Rate limit | 30 calls / 10 min per uid (`rate-limits/telemetryUpload_${uid}`), `resource-exhausted RATE_LIMITED`, retry later | emulator rate-window test |
| Invalid payload / invalid batch | `invalid-argument` + closed reason; client records `batch_rejected`, marks the batch uploaded (remote drop, local ledger keeps rows) | logic tests + emulator "invalid payloads are rejected with invalid-argument and write nothing" |
| Mixed batch (one bad row) | valid rows stored, `rejected` counted; client marks the accepted batch uploaded | logic tests + emulator mixed-batch test |
| Clock skew / stale rows | server rejects rows > 10 min in the future or older than 30 d + 1 d; row-level so valid rows still land | logic timestamp test |
| Local ledger full | 500-row cap, 30-day prune on write and filter on read; telemetry rows count against the cap and are the ones that get evicted under volume | `DiagnosticsRecorderTest` |
| App upgrade | ledger is prefs JSON (CE storage); pending rows survive update; schema is forward-compatible (unknown keys ignored) | `DiagnosticsRecorderTest` |
| Telemetry failures themselves | `telemetry` area rows (above) | worker code; `DiagnosticsRecorderTest` |
| Migration / ordering | ledger oldest-first; pending ids assigned+persisted at read; upload order preserved | `DiagnosticsRecorderTest` |

Test evidence: functions `npm --prefix functions test` 313 pass / 0 fail (incl. 11
telemetry-ingest-logic tests); functions emulator `test:telemetry` 7/7 pass (auth required,
deterministic ids, idempotent re-upload, mixed batch, invalid payload, tombstone, rate window);
app JVM `TelemetryUploadClientTest`, `DiagnosticsRecorderTest`, `CpuHealthSamplerTest` and the
accountability suites (1023 tests, 0 failures/0 errors).

**Remaining weaknesses (honest):**

- `TelemetryUploadWorker`'s error-branch glue is not unit-tested directly (no mock/HTTP fake
  for `FirebaseFunctions` in the suite); its pure pieces (payload builder, server validation,
  emulator round-trip) are tested. A regression in the worker branch would be caught by the
  `telemetry` area rows on a device, not by JVM tests.
- On a batch that the server accepts with `rejected > 0` (or refuses with `invalid-argument`),
  the client marks every row uploaded — the refused rows are dropped remotely and only survive
  in the local ledger export. Server reasons are logged (`ingestTelemetry rejected events`).
- Live device proof PASSED 2026-12-22: `ingestTelemetry` + `cleanupTelemetryEvents` deployed;
  the X6532 (v85/1.1.83) drained its full 500-row ledger in 5 calls (~5 s) into
  `telemetryEvents` with 30-day `expiresAtMs` and closed-vocabulary details; the API-37 AVD
  leg verified the YouTube Strict switch end-to-end
  (`app/docs/device-evidence-2026-12-22-observability-remote-telemetry.md`).
- Crashlytics keeps only the most recent ~8 non-fatals per issue, so the Crashlytics path is
  a recent slice; the ledger + Firestore pipeline is the complete history.

---

## 3. Pass 3 — Root-cause diagnostic quality (complaint → evidence)

For each realistic remote complaint, the path a developer can follow from
`telemetryEvents`/Crashlytics/Support report — verified from the source rows in §1:

| Complaint | First rows to read | What they establish |
|---|---|---|
| "My streak unexpectedly reset" | `streaks/relapse_log` (ok/rejected/ignored + reason), `streak_anomaly` type:resolution, `streak_create` rejected+reason, `boot_reconcile`/`boot_reconcile_failed`, `streak_anomaly` events (VERSION_CONFLICT, RELAPSE_ROLLBACK_REJECTED, FIRST_ANCHOR_IMPLAUSIBLE), `perf/cpu_daily` | Whether a relapse was logged (and when), whether a rollback/conflict/anomaly was detected, whether the boot reconcile ran, and whether the clock was anomalous |
| "Protection is on but blocking isn't working" | `blocking/degradation_<level>+<cause>_<authority>`, `a11y_connected`/`a11y_destroyed`, `overlay_show_failed`, `tick_timeout`, `fgs_start_refused`, `rule_*`, `domain_intel/dataset_*`, `domain_usage/breaker_tripped` + engine events, `database/open_failed`, `vpn` engine state | Degradation level and cause, whether the a11y service was bound, overlay failures, hung ticks, rule write failures, dataset health |
| "VPN slows my browsing" | `vpn/dns_counters` (q, ok, rt, ex, avg, ch, cm), `dns_upstream_exhausted`, `safesearch_hit` rate (provider×kind, once per process), `cname_over_depth`, `perf/cpu_daily`, engine state | Upstream failures, retry/avg latency numbers, filter hit/miss counts, process CPU |
| "Partner stopped receiving notifications" | `partner/push_registration`, `push_ignored`, `push_token_rotated`, `push_deleted_messages`, `partner_drain_failed`/`partner_drain_rejected`, `partner_registration_blocked`, `heartbeat_failed`/`heartbeat_resynced`, `contact_failed`/`contact_stale`/`contact_invalid_probe`, `consent_unacked`, `mailbox_not_enrolled`, `signing_init_failed`, `notifications/post_denied` | Which stage: registration, push handling, drain, heartbeat, consent, or notification permission. (Delivery/display truth is not observable — see §1 limits; the server outbox is the acceptance record) |
| "My rules aren't saving" | `blocking/rule_create/update/delete/expire/batch_*/assign` + closed reason, `database/open_failed`, `account/auth_*` | Whether the write failed (and why: limit, self_block, store) or was never attempted |
| "Permissions keep disappearing" | `permissions/probe_failed`, `lost_<capability>`, `restored_<capability>`, `gap_raised_<capability>`+cause, `accessibility/cause_<wire>` | Which capability flipped, when, the recorded cause (toggle off vs service down vs probe unknown), and whether a gap alert was raised |
| "My recovery progress disappeared" | `recovery/store_locked`, `database/open_failed`, `account/retained_local_restore_failed`/`retained_local_restored`, `recovery_stage_failed`, `guest_import_*` | Whether the store was locked/unavailable at the time, or a restore failed, and with what closed reason |
| "Auth keeps signing me out" | `account/auth_<op>+ok/failure/unknown`, `auth_reauth_required`, `auth_sign_out`, `session_*` events, `deletion_*`, `transition_*` | Which auth operation ran and failed, whether a sign-out reconcile/scope-recovery/guest-recovery was offered, whether a transition failed and at which step |
| "Backup failed" | `backup/<worker codes>` + `upload_failed`+reason / `restore_apply_failed`+reason, `database/open_failed`, `account/auth_*` | Worker vs manual outcome, whether it stopped on sign-in/config/upload/restore and the reason token |
| "Background operations stopped" | per-worker rows (`backup/*`, `partner/*`, `domain_intel/category_sync_*`, `telemetry/*`, `streaks/boot_reconcile*`, `streaks/alarm_failed`), `blocking/fgs_start_refused`, `vpn/ensure_skipped`+class/revoked_hold, `vpn` engine transitions | Which worker stopped, where, and whether the OS refused a foreground service start |
| "I can access blocked material" | `domain_intel/dataset_*` (activated seq, repair_needed, state_tamper, invalid), `vpn/safesearch_on/off/hit`, `vpn` engine state (DEGRADED causes incl. PRIVATE_DNS), `domain_usage` rows | Whether filtering was active, the dataset state, whether Private DNS/upstream bypass was detected |
| "The installer doesn't work" | `update/install_status` (seq/mode/ver/bytes/inst), `install_committed`, `install_failed`, `download_failed`, `policy_rejected`, `transfer_retry`, `check_failed` | Stage-by-stage: check → policy → transfer → verify → install, with installer status code and mode |

No root cause is fabricated in this matrix — each row names the token(s) that must be present
for a conclusion; absent tokens narrow the search to "never reached that stage".

---

## 4. Privacy and security re-audit

Payloads re-verified field by field:

- `TelemetryUploadClient.payload`: `installId`, `versionCode`, `versionName`, `api`, `oem`
  (sanitized ≤32, "unknown" if blank), `events[]` = `{id, area, code, detail, atMs}` — closed
  tokens only. No uid, no account email, no names, no domains, no message text.
- Server document: adds `uid` (from auth), `receivedAtMs`, `expiresAtMs`, app metadata.
  `firestore.rules` denies all client read/write on `telemetryEvents`.
- Auth: `enforceAppCheck`, Firebase auth required; deletion tombstone refuses; rate limit per uid.
- Retention: server TTL 30 days (`cleanupTelemetryEvents` daily); local ledger 30 days / 500 rows.
- Opt-out: `CrashReporting.enabled` gates Crashlytics, ProductAnalytics (also disables SDK
  collection), and the telemetry worker (returns success without uploading).

**Leak vectors found and fixed in this pass (all were dynamic strings reaching the ledger):**

1. `MailboxOutboxDrainer` — `drain_failed` detail was `e.message` for Firestore/other
   exceptions. Now `FirebaseFirestoreException.code.name` or `e.javaClass.simpleName`.
2. `DeviceContactClient` — `contact_failed` detail was the exception message. Now the
   `FirebaseFunctionsException` code name or class simple name.
3. `TelemetryUploadWorker` — `batch_rejected` detail could echo arbitrary server text. Now
   only a ≤32-char `[A-Za-z0-9_.:+-]+` token, else `unknown`.
4. `PartnerObservationProjection` — `staged_no_pair` / `payload_decode_refused` passthrough
   of the remote-controlled document kind. Now `PartnerEventKind.fromWire(kind)?.wire ?: "unknown"`.

Tests updated/added to pin the closed-token behavior (`MailboxOutboxDrainerTest`,
`MailboxOutboxDrainerCrashWindowTest` now expect `UNAVAILABLE`, `IllegalStateException`,
etc.). All other dynamic details were audited and confirmed to be closed tokens, enums,
integer counts, or class names.

---

## 5. Retirement decision — Support report and Copy diagnostics

**OUTCOME B (partial replacement) → both RETAIN.**

| Capability | Support report | Copy diagnostics | Remote pipeline |
|---|---|---|---|
| Works offline | Yes | Yes | No |
| Works signed-out / pre-auth | Yes | No (updater context) | No |
| Works with Crash reports opt-out | Yes (local) | Yes (local) | No (opted out) |
| Covers installation / pre-init state | Yes (state snapshot header) | Updater only | Only after init + upload |
| Full 30-day ledger | Yes | No | Yes (server TTL) |
| Numeric detail beyond 64-char ledger | No | Yes (policy/mode/version/bytes/ms/inst) | No |
| Push-based (no user action) | No | No | Yes |
| User-initiated share | Yes | Clipboard copy | — |

The remote pipeline requires opt-in, auth and network, and only covers what was uploaded; it
cannot replace an on-device export that works in every condition including before sign-in.
Copy diagnostics is the one-tap updater summary shown only when the updater errored or
stalled, carrying numbers the ledger detail cannot hold. Neither is obsolete; do not remove.

## 6. Redundancy review

Six observability systems exist with distinct jobs; no duplicate sink:

- `DiagnosticsRecorder` ledger (operational outcomes; local + Crashlytics + `ingestTelemetry`).
- `CrashReporting` (fatals/non-fatals, `featureOutcome`).
- `ProductAnalytics` (15 product/behaviour events via Firebase Analytics).
- `UpdateDiagnostics` (updater numeric store + `summary()`; forwards to ledger).
- `StreakAnomalyLog` (local rotating file for manual review; never networked).
- `StartupTrace` (startup timings).
- Seams (`PartnerSyncTelemetry`, `PairingCeremonyTelemetry`, `SessionTelemetry`,
  `UsageDiagnosticsRecorder`, `UpdateDiagnostics`) all forward into the single ledger/Crashlytics
  rail — no parallel sinks. Nothing obsolete found; nothing deleted.

## 7. Standing requirement and documentation

- `app/docs/OBSERVABILITY_REQUIREMENTS.md` — the 10 standing requirements, the 10-question
  completion gate, architecture map and maintenance instructions.
- Project `CLAUDE.md` — updated to point new agents at the requirement and gate.
- ADR **#349** — records the triple-verification, the fixes and the permanent rule.
- `app/docs/diagnostics-coverage.md` — re-synced to the 20 areas and current codes.
- `app/docs/MyExodus Monitoring.md` §1b — updated for 20 areas and the remote pipeline.

## 8. Outstanding

- **Shipped 2026-12-22 as v85/1.1.83 (policy-000055, seq 55):** `ingestTelemetry` +
  `cleanupTelemetryEvents` deployed to `myexodus-53804`; live upload proven on the X6532
  (500 rows / 5 calls / 8 areas / 22 codes) and the API-37 AVD YouTube Strict leg passed
  (`app/docs/device-evidence-2026-12-22-observability-remote-telemetry.md`).
- **Skipped-items resolution:** the ADR #345 live-repro doc exists
  (`app/docs/device-evidence-2026-12-21-adr345-live-repro.md`); the PATH_A
  `measurement_gap` assessment is the ADR #339 amendment (RC-1 sleep-fabricated gap
  signature, not a defect); the remaining items are BLOCKED, not silent: partner-handset
  FCM legs, kill-switch live-fire, dataset ad-tech recompile (needs
  `sources.json`), precision gate NOT_RUN, Samsung deeplink landing, and Alpha's 12-18
  installer abort cause (OS-initiated, not technically observable). **Owner decision
  2026-12-22:** no second device is available; these items stay accepted-BLOCKED and
  will be field-validated with real users as they take the update.
- **pub/sub sweep CLOSED 2026-12-22 (read-only production check):** Cloud Scheduler job
  `firebase-schedule-categoryNotifySweep-us-central1` is ENABLED, schedule "every 5
  minutes", last attempt status success, lastAttemptTime advanced 14:50:10Z to
  14:55:11Z UTC; Cloud Run `run.googleapis.com/request_count` for service
  `categorynotifysweep` over 24 h: 288 requests, 12 per hourly bucket in all 24 hours,
  response_code 200 only; function log lines for 7 consecutive runs 14:25:05Z to
  14:55:11Z; Firestore `categoryNotifyOutbox` 0 PENDING (10 sampled docs all SENT on
  attempt 1; latest lastSentAtMs 2026-12-18 09:42 UTC).
- `TelemetryUploadWorker` branch glue unit test (no FirebaseFunctions fake in the suite);
  currently covered by device rows + pure-part tests.
- T3 / display truth and FCM read receipts remain not technically observable (existing ruling).
- Crashlytics ~8 non-fatal slice limit; the ledger + Firestore pipeline is the complete record.
