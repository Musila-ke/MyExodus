# Browser Extension Policy Sync, Server Time and Expiry (Step 11)

*Status 2026-12-28 — IMPLEMENTED (ADR #369). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 11, §4.6, §4.7, §8.11, FR-15, FR-17, FR-24.*

This step wires the background runtime to the VPS `/sync` contract: one coalesced
check-in per trigger, the pinned-control-key server-time proof gate, policy envelope
verification/commit through `applyPolicyEnvelope`, dataset manifest activation through the
Step 10 updater, DNR drift repair through the Step 9 rule manager, timed-rule expiry
evaluated only against verified server time, durable acknowledgement with journal retry,
retry backoff, and the local-elapsed freshness/presence downgrades. Presence check-in and
the 15-minute alarm live here; revocation cleanup, unpair and the uninstall signal are
Step 12.

## 1. Files (created / changed in Step 11)

```text
browser-extension/
  src/core/sync/state.ts             NEW: durable sync state (server-time anchor, local check-in
                                          stamps, retry, drift) + parse + local-elapsed downgrades
  src/core/sync/retry.ts             NEW: computeRetryDelayMs (2 s base, ×2, jitter, Retry-After floor, 6 h cap)
  src/core/sync/policy.ts            NEW: applyPolicyEnvelope — verify + revision decision + current/previous
                                          commit + integrity marker + recovery codes
  src/core/sync/ack.ts               NEW: ack body build, canonical digest, prepareAcknowledgement,
                                          ackBodyFromJournal (journal retry without recomputing)
  src/core/sync/recompile.ts         NEW: recompileActiveDataset — server-time recompile of the active dataset
  src/core/sync/coordinator.ts       NEW: createSyncCoordinator — sync/startup/cheapCheck/fullReadback/
                                          acknowledgeActivation, in-flight coalescing, outcome mapping
  src/core/api/timeProof.ts          NEW: verifyServerTimeProof against the pinned VPS control key
  src/core/policy/store.ts           NEW: policy store (enrollment / current / previous records)
  src/core/persistence/repositories.ts  + META_KEYS.syncState, policyIntegrity, read/write helpers
  src/core/api/client.ts             + sendSyncRequest, sendAckRequest, protocol constants
  src/core/api/schemas.ts            + parseSyncResponse (11 keys), parseAckResponse (6 keys)
  src/core/crypto/{ecdsa,encoding}.ts  + P-1363 verify / encoding helpers used by the proof + envelope
  src/core/dataset/updater.ts        + policy-aware activation context (statusUpdate, commitExtra)
  src/core/filtering/ruleManager.ts  + acknowledgePending, settleAcknowledgement phases
  src/core/browser.ts, config.ts, messages.ts, scripts/lib/public-config.mjs
  src/core/runtime.ts                CHANGED: listener registration, alarm management, retry timer/alarm,
                                          message routing, status build
  src/ui/popup/popup.ts              CHANGED: Sync Now error copy per outcome reason
  tests/unit/policySync.test.mjs     NEW: 5 tests (retry math, state parse, downgrades, time proof)
  tests/unit/runtime.test.mjs        NEW: 10 tests (listeners, alarms, alarm routing, messages, status)
  tests/unit/syncCoordinator.test.mjs NEW: 14 tests (end-to-end coordinator against in-process peer)
```

## 2. Sync request: one coalesced check-in (plan §4.6)

`POST /api/v1/browser/devices/{deviceId}/sync` is sent by `sendSyncRequest` with the exact
10-key body: `lastPolicyEpoch`, `lastPolicyRevision`, `activeDatasetVersion`,
`activeRuleDigest`, `activeRuleCount`, `browserVersion`, `extensionVersion`, `hostAccess`,
`privateWindowCoverage` (`covered` | `not_covered` | `unknown`, Revision 2.2 — the value
observed from `extension.isAllowedIncognitoAccess()`, `'unknown'` when the reader is absent or
throws), `enforcement`. The last epoch/revision come from
the committed `activeRuleState` only when they are a valid UUID / u64 decimal; `enforcement`
reports `unavailable` when host access is not `all_sites`. Concurrent `sync()` calls share
one in-flight promise (`coordinator.ts` `inFlight`) — one request per trigger burst.

Triggers wired in `runtime.ts`: `runtime.onInstalled` and `runtime.onStartup` (startup
recovery then sync), the `mx-sync` alarm (15 min), `permissions.onAdded` / `onRemoved`,
the worker `online` event (sync) / `offline` event (status refresh), `MX_SYNC_NOW` (Sync
Now), and the `mx-retry` alarm or short timer scheduled by backoff. Alarms are periodic,
persist across worker suspension, and are not used via `setInterval`.

The response is HTTP 200 with 11 exact keys: `deviceId`, nullable `policyEnvelope`,
nullable `datasetManifest`, `presence`, `policyFreshness`, `lastSuccessfulSyncAtServerMs`,
`uninstallSignalUrl`, `uninstallSignalExpiresAtServerMs`, `serverTimeMs`, `serverTimeProof`,
`correlationId`. There is no 304 path; `null`/`null` still advances trusted time and presence.

## 3. Server-time proof gate (plan §4.6, FR-17)

`verifyServerTimeProof(proof, pinnedControlKey, {deviceId, requestId, serverTimeMs})`
verifies the ECDSA P-256 (P-1363) signature over the JCS proof payload with the pinned VPS
control public key and checks exact protocol/deviceId/requestId/serverTimeMs/controlKeyId
bindings. **Any failure stops the sync before anything is trusted or written**: outcome
`time_proof_invalid`, the sync state is written with anchors unchanged and `retry: null`,
the retry timer is cleared, and no policy/dataset/status change occurs. The local wall
clock is never used as an expiry authority or to upgrade freshness; it is used only for
the local-elapsed downgrades (§7) and the retry next-attempt timestamp.

On a valid proof the coordinator writes the durable `syncState`: `lastServerTimeMs` =
verified `serverTimeMs`, `lastSyncLocalMs` = local observation time, `retry: null`, and
patches stored status `presence: 'active_recently_seen'`, `deviceAuthorization: 'paired'`,
`lastSyncAtServerMs`. `lastManifestCheckLocalMs` advances only when the manifest was
verified or absent while an active dataset exists.

## 4. Policy verification, revision decision and commit

`applyPolicyEnvelope` wraps the Step 8 `verifyPolicyEnvelope` and the Step 7 trust anchors
(`policy` store: `enrollment` / `current` / `previous`):

- **No active policy** + `initial_pairing` anchor: the envelope must match the enrollment's
  `initialRevision`/`initialPolicyDigestHex` exactly (`initial_policy_mismatch` otherwise),
  then decision `activate`.
- **Active policy**: `decideRevision` → `activate` (newer), `idempotent_refresh` (same
  revision + digest → no store change), `revision_lower_rejected` (lower revision →
  rejected, no marker), or `revision_integrity_failure` (same revision different digest →
  rejected + integrity marker).
- **Integrity markers** (`META_KEYS.policyIntegrity`, closed code + envelope revision +
  `observedAtMs`): `signature_invalid` / `policy_binding_mismatch` / `plaintext_invalid` →
  `policy_integrity_failed`; `revision_integrity_failure` → `policy_revision_integrity_conflict`;
  `envelope_malformed` → `envelope_malformed`; `decrypt_failed` → `policy_decrypt_failed`.
  A verified envelope clears the marker.
- **Recovery failures** (`enrollment_mismatch`, `initial_policy_mismatch`) set
  `deviceAuthorization: 'recovery_required'` and end the sync as `recovery_required`.

Commit is atomic with the activation that compiles the policy: the verified record is
written inside the rule manager's commit transaction through `commitExtra` (previous slot
← old current, current ← new). A verified policy that does not trigger a dataset
activation is persisted by a standalone transaction so the trust anchor is never lost; the
next sync re-verifies the same envelope. A rejected policy always sets
`policyFreshness: 'stale'` — the status can never read `current` off a rejected/envelope
mismatch.

## 5. Dataset manifest integration (plan §4.6)

After the policy step the coordinator passes the response `datasetManifest` (when present
and recovery is not required) to `datasetUpdater.updateFromManifestValue` with the
effective policy, verified `serverTimeMs`, the dataset acknowledgement preparer, and
`statusUpdate: {policyFreshness: 'current'}` (only when the policy was not rejected). The
outcome maps to `dataset`: `activated`, `up_to_date`, `no_policy`, `rejected` (invalid
manifest → `datasetFreshness: 'invalid'`, active dataset kept), or `failed` with a closed
code prefix (`download_…`, `compile_…`, `blocked_…`, `rejected_…`, `apply_…`, `compensated_…`,
`rollback_…`, `storage_…`). An invalidating dataset failure also marks policy freshness
ineligible so status cannot claim `protected`.

## 6. Reconciliation and drift repair (plan §4.5)

When the sync activates a dataset or `driftDetected` was set, the coordinator runs
`recompileActiveDataset` against the effective policy and verified `serverTimeMs`, prepares
its acknowledgement, and activates it through `ruleManager.activate` (force reinstall on
drift). On no change it runs a cheap owned-rule check; a mismatch or missing/unexpected
owned rules triggers a forced reinstall through the journal; a verified cheap check marks
the reconcile `unchanged`. Drift state (`META_KEYS.syncState.driftDetected`) is set by
`fullReadback` (6-hourly `mx-readback` alarm and startup recovery) and by `cheapCheck` on
mismatch/orphaned rules, and cleared when a reconcile lands `activated`/`unchanged`.
A missing active dataset during reconcile leaves the reconcile as `none` (no failure
noise).

## 7. Timed-rule expiry and local-elapsed downgrades

The rule compiler evaluates a personal restriction's `expiresAtUtc` against the verified
`serverTimeMs` (never the local clock): an expired rule is dropped from the compiled
active set through the normal journaled activation. If the browser is offline when expiry
passes, the rule stays compiled and installed; the next successful sync with a verified
proof recompiles and removes it. Reconcile runs on every sync when an active policy and
dataset exist, so an expired rule is re-evaluated on the next successful check-in
(15-minute poll + bounded retry).

`applyLocalElapsedDowngrades(stored, syncState, localNow)` computes the status dimensions
from the durable anchors and can only downgrade (`>` thresholds, strict):
- `active_recently_seen` → `not_recently_connected` after 90 minutes without a sync;
- `current` → `stale` for policy and/or dataset after 24 hours since the matching local
  anchor (policy uses `lastSyncLocalMs`, dataset uses `lastManifestCheckLocalMs`).
It never upgrades freshness or presence and never removes rules. `buildStatus` in
`runtime.ts` applies it on every `MX_GET_STATUS`.

## 8. Acknowledgement journal (plan §4.6)

Every activation carries an ack body built from the activation's target
(`policyEpoch`, `policyRevision`, `datasetVersion`, `activeRuleDigest`, `activeRuleCount`,
`activationId`) and its JCS SHA-256 digest. `ruleManager` settles it through the
`committed_ack_pending` → `acknowledged` journal phases: `coordinator.acknowledgeActivation`
re-derives the body from the journal record, rejects a digest mismatch or invalid IDs
without a network call, and sends `/ack` with the device signing key; only
`acknowledged === true` clears the journal. A failed ack leaves the journal at
`committed_ack_pending`; the next sync's activate wrapper settles the identical stored
request (same requestId and body) before anything new runs — ack retry never allocates a
new activation ID. `acknowledgeActivation` returns false when the device keys are not
usable or the request throws.

## 9. Failure handling, retry backoff and outcomes

`SyncOutcome` = `{status, code, policy, policyCode, dataset, datasetCode, reconcile,
reconcileCode}`. `status` is one of `synced`, `not_paired`, `recovery_required`, `revoked`,
`time_proof_invalid`, `retryable_failure`, `permanent_failure`.

- `DEVICE_REVOKED` (410): status `deviceAuthorization: 'revoked'`, retry cleared,
  outcome `revoked` (cleanup itself is Step 12, ADR #371, `browser-extension-revocation-unpair.md`).
- `TICKET_INVALID` / `DEVICE_STATE_CONFLICT`: `deviceAuthorization: 'recovery_required'`,
  retry cleared, outcome `recovery_required`.
- Retryable transport/5xx (`retryable: true` — 429/503, network, timeout): attempt =
  previous + 1; `computeRetryDelayMs(attempt, retryAfterSeconds, random)` = exponential
  from 2 s (×2 per attempt, capped 6 h) with 50–100 % jitter, `Retry-After` as a floor
  inside the same 6 h cap; persisted `retry {attempt, nextRetryAtMs}` and
  `scheduleRetry(delayMs)`. Under 60 s the runtime uses one `setTimeout`; 60 s and above a
  one-shot `mx-retry` alarm (alarms have a 1-minute minimum).
- Non-retryable API error: retry cleared, outcome `permanent_failure` with the server code.
- No device keys / no enrollment record → `not_paired` with no network call; enrollment
  whose deviceId/policyEpoch/androidPolicyKeyId does not match the device → patched
  `recovery_required`, outcome `recovery_required` code `enrollment_mismatch`.

## 10. Runtime wiring (plan §8.11)

`registerRuntime` registers `onInstalled`, `onStartup`, `onMessage`, `alarms.onAlarm`,
`permissions.onAdded`, `permissions.onRemoved` synchronously, plus `online`/`offline` on
the worker global. Alarms: `mx-sync` (15 min), `mx-readback` (6 h) created when absent or
with the wrong period; `mx-retry` one-shot created on backoff ≥ 60 s and cleared on the
next success/recovery outcome. Alarm routing: `mx-sync` → `cheapCheck` then `sync()` (full
readback before sync only on cheap-check drift); `mx-readback` → `fullReadback()` only;
`mx-retry` → `sync()` only; unknown alarms do nothing. Message handling requires
`sender.id === runtime.id` (`unauthorized_sender` otherwise): `MX_GET_STATUS` → fresh
`buildStatus` snapshot; `MX_SYNC_NOW` → `{ok: true}` or `{ok: false, reason}` mapping the
outcome status; unknown messages are not answered. `buildStatus` composes the stored
status (with local-elapsed downgrades), live `permissions.contains(<all_urls>)`, version
and configured browser family into the snapshot (`not_protecting` when anything is missing).

## 11. Verified requirements (plan §7 Step 11 line)

"11. **Policy sync, server time and expiry.** Implement `/sync`, 15-minute alarm,
server-time proof, epoch/revision checks, policy/dataset acknowledgement and
stale/delayed-expiry behavior."

- `/sync` request/response and the nullable `null`/`null` refresh: §2 + coordinator tests 1–3.
- 15-minute alarm + startup recreation + all triggers + coalescing: §2, §10 + runtime tests
  `registerRuntime…`, `existing alarms… kept / wrong period recreated`, `onInstalled and
  onStartup…`, `permission changes trigger a sync`.
- server-time proof gate and no-trusted-time behavior: §3 + `policySync.test.mjs` time-proof
  test, coordinator test 5 (wrong-key proof → `time_proof_invalid`, anchors null).
- epoch/revision checks: §4 + `policyVerify.test.mjs` (Step 8) + coordinator tests 9–10
  (tampered signature marker, lower revision rejected, idempotent refresh).
- policy/dataset acknowledgement + journal retry: §8 + coordinator tests 1–3, 12, 13, 14.
- stale/delayed-expiry behavior: §7 + coordinator test 4 (expiry only against verified
  server time; local clock far future does not expire rules), `policySync.test.mjs`
  downgrade test, runtime `buildStatus` test.
- retry backoff and revoked/recovery/permanent outcomes: §9 + coordinator tests 6–8,
  `policySync.test.mjs` retry tests.
- drift repair (full readback, cheap check, unflagged drift): §6 + coordinator test 11,
  runtime alarm routing tests.
- Gates 2026-12-28: `npm test` 217/217 (29 new), `npm run test:crypto-vectors` 11/11,
  `npm run test:dataset` 18/18, `npm run typecheck`, `npm run lint` (56 TS files, 4 HTML,
  2 manifests), `npm run build` chromium + firefox v0.1.0.

## 12. Research note: schedules and daily usage limits (#218, 2026-12-31, research only)

Owner question 2026-12-30/31: phone website rules support always-on, time ranges, active
days and daily limits, but the browser policy carries only category toggles, personal
domains and `expiresAtUtc` — a windowed or daily-limit website rule projects as always-block.
The desktop browser plan (`myexodus-desktop-browser-accountability-implementation-plan.md`)
does not require schedules or daily limits for V1; this is a post-V1 design question.
No code was changed.

**What the code does today.**
- Phone: `BrowserPolicyProjection.project` (`PolicySnapshotBuilder.kt`) keeps WEBSITE rules
  that are enabled and not past `blockExpiresAt` and projects only `(ruleId, domain,
  expiresAtMs)`. `isAlwaysOn`, `timeRangeStart/End`, `activeDaysOfWeek` and `dailyLimitMs`
  are ignored, so a windowed or quota rule is enforced around the clock in the browser.
- No time-based publish trigger: `enqueueBrowserPolicyPublishNow` is called from rule
  changes (`DatabaseModule` `onBrowserPolicyChanged`), category toggles
  (`DomainIntelRuntime`) and pairing completion only.
- Envelope: `PersonalRestriction` is exact-key `{ruleId, domain, expiresAtUtc}`.
- Extension: `ruleCompiler.ts` compiles personal restrictions to DNR rules and evaluates
  `expiresAtUtc` only at compile time against verified server time (§7). Runtime has a
  1-minute `mx-sync` alarm (#219). Manifest permissions: `declarativeNetRequest`, `storage`,
  `alarms`, `unlimitedStorage`, optional `<all_urls>` host permission; no `tabs`,
  `webNavigation` or `idle`.

**Platform facts (Chrome extension docs, checked 2026-12-31).**
- `declarativeNetRequest` `RuleCondition` has no time-of-day, day-of-week or schedule
  field (fields: `urlFilter`, `regexFilter`, `requestDomains`, `initiatorDomains`,
  `resourceTypes`, `requestMethods`, `domainType`, `tabIds`, `responseHeaders` and their
  excluded/`topDomains` variants). Time-gating can only come from rules being installed and
  uninstalled.
- `chrome.alarms`: "Chrome limits alarms to at most once every second but may delay them an
  arbitrary amount more"; alarms keep running while the device sleeps but do not wake it;
  missed alarms fire at most once on wake and reschedule from the wake time. A boundary
  flip is therefore best-effort (minutes late under sleep), never exact.

**Schedules (time range + active days + always-on) — feasible on the phone alone.**
- Option A (recommended): the phone stays the single time authority (same `RuleTiming`
  logic the Android blocker uses, including the rule's `timezone` and overnight windows —
  `firstBlockOpportunityMillis` already computes the next open instant). The projection
  includes a website rule only while its schedule is active now, and the phone schedules a
  one-off `BrowserPolicyPublishWorker` (WorkManager `OneTimeWorkRequest` with initial delay
  to the next boundary) so a revision is published when the window opens and closes. The
  extension needs no new code: it picks the revision up on the next 1-minute `mx-sync`
  tick. Boundary lag: ≤ ~1 min while awake, longer while the phone or browser sleeps.
  Fail-closed: a rule stays in the policy until the phone publishes the closing revision
  (matching Android behavior, and an offline phone cannot unblock early).
- Option B (extension evaluates the schedule): add schedule fields to
  `PersonalRestriction` and flip DNR rules on an alarm tick in the extension. Rejected as
  a first cut: two time authorities (phone clock vs browser clock), envelope/validator/
  compiler changes, and the extension still needs the same alarm-tick flip — Option A
  achieves the same visible behavior with less new surface.
- Caveat: window boundaries are wall-clock (timezone/DST) events; a phone that is off or
  dozing past a boundary leaves the previous revision in force until it wakes and publishes.

**Daily usage limits — a separate feature, not deliverable by the phone alone.**
The phone cannot see browser usage, so a quota needs extension-side accounting:
- a usage meter needs host access to the visited site (the existing optional `<all_urls>`
  grant the host-access status already surfaces) plus an activity source — `webNavigation`
  or `tabs` events are new permissions with a new permission prompt — and `chrome.idle` to
  stop counting while the user is away;
- per-rule daily accumulated ms persisted in extension storage, reset on the rule's local
  midnight;
- enforcement needs the extension to block locally when the quota is spent (it cannot wait
  for a phone round-trip per block), report quota state to the phone, and the phone keeps
  owning the limit value — new wire fields and telemetry rows;
- trust limit: a browser-local meter is user-clearable (same boundary as extension
  uninstall — the phone's protection status already reports that signal).

**Verdict.** Schedules: implementable with Option A (projection + boundary publish, no
extension changes, no new permissions) when the owner wants it. Daily limits: separate
design item with new permissions, wire fields and extension state — not scoped now.

## Open / honest limits

- **Browser-side pairing flow was NOT built at this step (#180, closed by ADR #370,
  `app/docs/browser-extension-pairing-flow.md`).** Sync requires the `policy` store's
  `enrollment` record; the pairing flow now writes it inside its pin transaction, so a
  real browser can reach `paired` (still no real-browser leg until Step 15).
- **Alarm get-guard deviation:** the plan says "recreate the 15-minute alarm at every
  runtime startup"; `ensurePeriodicAlarm` only creates when the alarm is absent or its
  period differs (an existing correct-period alarm is left in place). If the browser
  preserves an alarm across worker restarts this is equivalent; if it drifts (e.g. alarm
  was changed out-of-band) the check repairs it.
- **Short retries use a worker `setTimeout`**, which does not survive an MV3 worker
  suspension — the ≥ 60 s path uses the persistent `mx-retry` alarm. A suspended worker
  resumes on the next alarm (≤ 15 min) anyway.
- **No extension telemetry rail yet** — the coordinator returns closed outcome codes but
  records no diagnostics rows; the extension-side rail lands at Steps 13–14
  (`diagnostics-coverage.md`).
- **D5 SafeSearch addendum** — implemented 2026-12-28 (ADR #376): the SafeSearch DNR group
  rides the existing signed `categoryToggles.adult` field (the phone's `safeSearchActive`
  gate). ADR #377 (2026-12-29) adds the additive `youtubeRestricted` policy field (YouTube
  Restricted Mode header rule; absent = on) — see `browser-extension-safesearch-addendum.md`.
- **No browser leg yet** — all coverage is Node + fake-indexeddb + in-process protocol
  peer; the packed Chrome 150 / Firefox 162 legs and the X6532 leg are Step 15 (D7).
- `uninstallSignalUrl` / `uninstallSignalExpiresAtServerMs` were parsed and ignored here;
  Step 12 (ADR #371) now validates, stores and applies them
  (`app/docs/browser-extension-revocation-unpair.md`).
