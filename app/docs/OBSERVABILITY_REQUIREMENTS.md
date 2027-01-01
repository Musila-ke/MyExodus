# Observability Requirements — Permanent Engineering Rule

*Owner directive 2026-12-22: "WE MUST HAVE EYES EVERYWHERE ACROSS MYEXODUS." This file is the
standing requirement every future feature, fix, worker, service and backend integration must
satisfy. It survives context compression, new sessions and new agents because project
`CLAUDE.md` carries a pointer to it and the engineering-decision system lists it as Required.*

## The ten standing requirements

1. **App-wide observability is permanent.** Every feature area of MyExodus has a diagnostics
   surface — never "the VPN feature only", never "what we fixed this week". The current
   coverage is tracked in `app/docs/diagnostics-coverage.md`.
2. **Every new feature ships with observability at build time.** Not a follow-up ticket, not
   after a user complains. A feature without its outcome rows is not done.
3. **Every critical operation is traceable through its lifecycle** — attempt, success,
   failure, retry, terminal state — as closed-vocabulary rows, so a remote tester's "it
   doesn't work" resolves to the exact stage that broke.
4. **New background services / workers / scheduled jobs include operational monitoring**:
   start, outcome, failure with closed reason, and a bounded row (flip guard / once per
   episode) so the ledger cannot cycle itself out.
5. **New backend integrations include request + failure instrumentation** (callable /
   Firestore / provider calls), with auth, rate-limit and rejection reasons recorded as
   tokens the client can forward into the ledger.
6. **Meaningful state transitions are observable** — state machine edges (engine health,
   degradation level, permission gaps, pairing lifecycle, session transitions) record on
   transition, not on every pass.
7. **Important failures generate actionable diagnostic evidence** — what failed, at which
   stage, with what closed reason token, and enough state (counts, revisions, durations when
   captured in `PERF`-style numeric detail) to establish a root cause remotely.
8. **Telemetry is privacy-preserving and performance-conscious.** Closed vocabulary only —
   never labels, names, targets, domains, URLs, message text, tokens or user content
   (`DiagnosticsRecorder.clean()` enforces `[A-Za-z0-9_.:+-]`, 64-char cap; server validation
   refuses free text rather than sanitizing it). Honors the Settings "Crash reports" opt-out
   (`CrashReporting.enabled`) everywhere — Firebase Analytics collection, Crashlytics,
   `ingestTelemetry` uploads. Bounded storage (500 rows / 30 days local; 30-day server TTL;
   100 events/call; 30 uploads / 10 min per uid server-side).
9. **New features update the coverage matrix.** `app/docs/diagnostics-coverage.md` gains the
   new area row or code list in the same change that adds the instrumentation.
10. **No feature is production-ready without observability verification** — the completion
    gate below is run and its answers can be pointed at concrete code/tests.

## The completion gate (10 questions, answer for every feature or modification)

1. Are the meaningful operations of this change instrumented with at least one diagnostic row?
2. Do success and failure produce distinct, closed-vocabulary outcomes?
3. Are the state transitions it introduces or changes recorded (on transition, not per pass)?
4. Are exceptions caught or reported as closed tokens (enum/code/class name, never `getMessage()`)?
5. Can a failure on a remote device be investigated from the ledger rows + Crashlytics +
   `telemetryEvents` alone — without logcat, a cable, or the user retyping the story?
6. Does the instrumentation survive offline (local ledger kept, retried by the worker)?
7. Is it transmitted and retrievable remotely when opt-in and authenticated (`ingestTelemetry`
   → `telemetryEvents`, or Crashlytics `diag/<area>` / feature-outcome)?
8. Is the privacy contract respected (Decision 12: closed tokens only; no user text; dynamic
   remote-controlled values mapped through a closed set)?
9. Do tests cover the instrumentation (unit test of the row/outcome, or a host test that
   asserts the emitted code)?
10. Is `app/docs/diagnostics-coverage.md` updated for any new area/code, and does the change
    keep the existing area's site list accurate?

## Architecture map (single rail, multiple exits)

One writer path feeds every exits — do not add a second sink:

`DiagnosticsRecorder.record(area, code, detail)` →
- **Local ledger** — SharedPreferences `diagnostics_ledger`, JSON rows `{t,a,c,d,i,u}`
  (time, area, code, detail, upload id, uploaded flag), 500-row cap, 30-day retention pruned
  on write and filtered on read. `entries()` is the read model; `exportText(nowMs, snapshot)`
  is the Support report body (`ui/settings/SupportReportScreen.kt`, shared as a `.txt`
  attachment via FileProvider `${applicationId}.support`).
- **Crashlytics remote hop** — every `record()` also calls
  `CrashReporting.featureOutcome("diag/<area>", code, detail)` (metadata only, opt-out
  gated). Crashlytics keeps only the most recent ~8 non-fatals per issue, so this path is a
  recent-slice signal, not a complete history.
- **`ingestTelemetry` remote pipeline** — `TelemetryUploadWorker` (`@HiltWorker`, periodic
  6 h + process-start one-shot, `NetworkType.CONNECTED`, 60 s pass timeout, ≤5 calls/pass,
  ≤100 events/call) uploads unuploaded ledger rows via the `ingestTelemetry` callable
  (`TelemetryUploadClient.payload`). Server: App Check enforced + auth required; per-event
  validation (one invalid row is rejected + counted without sinking its batch of valid rows);
  rate limit 30 calls / 10 min per uid; account-deletion tombstone rejects; documents land in
  `telemetryEvents/{installId}__{eventId}` (deterministic id = idempotent retry) with a
  30-day `expiresAtMs`; daily `cleanupTelemetryEvents` pass (inside `schedulerDispatcher`, ADR #393) deletes expired rows;
  `firestore.rules` denies all client reads/writes. Worker self-observation rows live in the
  `telemetry` area (`upload_timeout`, `upload_failed`, `no_install_id`, `upload_deferred`,
  `batch_rejected`, `upload_recovered`) with a once-per-episode latch.

Other observability systems with distinct jobs (keep, don't merge):

- **CrashReporting** — crashlytics `recordException` / `log` for fatals + non-fatals.
- **ProductAnalytics** — 15 closed-vocabulary user/behaviour analytics events via Firebase
  Analytics (`logEvent`), same opt-out (also disables SDK collection) — product analytics is
  not operational monitoring.
- **UpdateDiagnostics** — updater-only bounded JSON (`at/api/policy/mode/version/bytes/ms/inst`)
  with `summary()` for the one-tap "Copy diagnostics" button; forwards every event into the
  ledger too (`update` area) — deliberate complement (numeric fields the 64-char detail
  cannot hold), not a duplicate sink.
- **StreakAnomalyLog** — local rotating text file for human manual-review of streak anomalies;
  never networked, never uploaded.
- **StartupTrace** — app startup timings.
- **Support report + Copy diagnostics** — the two user-initiated manual surfaces; both stay
  (see the retirement decision in `observability-audit-2026-12-22.md`):
  Support report works offline, signed-out and opted-out (installation/pre-init coverage);
  Copy diagnostics is the updater-specific numeric summary shown only on updater failure.

## Maintenance instructions for future agents

- Before inventing a new logging path, grep `DiagnosticArea` and `DiagnosticsRecorder.record`
  — extend the existing rail. A new area is a one-line enum addition plus `AREAS` in
  `functions/telemetry-ingest-logic.js` (server refuses unknown areas).
- `code` and `detail` are closed-vocabulary tokens; never pass `e.message`, user input,
  package names, hostnames, labels, partner names or any remote-controlled string that is
  not mapped through a closed set (e.g. `PartnerEventKind.fromWire(...) ?: "unknown"`,
  `(e as? FirebaseFirestoreException)?.code?.name ?: e.javaClass.simpleName`).
- Transition-gated, not per-pass: flip guards for persistent conditions, once-per-episode
  latches for outages, numeric clamped details for counters (see `VPN/dns_counters`).
- Run the relevant unit tests (`./gradlew :app:testDebugUnitTest -q --tests "..."`), server
  `npm --prefix functions test`, and for pipeline changes the emulator suite
  `PATH="/Users/musila/.nvm/versions/node/v24.22.1/bin:$PATH" npm --prefix functions run test:telemetry`.
- Update `app/docs/diagnostics-coverage.md` (area table + codes) in the same change; the
  dated audit `observability-audit-2026-12-22.md` records the last full triple-verification.
