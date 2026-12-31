# Browser Extension Block Page, Telemetry and Partner Summary (Step 13)

*Status 2026-12-28 — IMPLEMENTED (ADR #372). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 13, §4.13, §8.12, §8.9, §6.5, FR-23.*

This step adds approximate, category-only block-page display reporting end to end: the block page
asks the background for the committed policy revision and reports a display event, the background
validates the sender/frame/URL and the committed category, dedupes and aggregates into a bounded
IndexedDB outbox, freezes immutable canonical batch bytes before the first send, and retries the
exact same batch ID / request ID / bytes until the VPS accepts it. The VPS side
(`functions/browser-extension/routes-telemetry.js`, `routes-partner.js`) was already built at
Step 3; this step wires the extension client and the Android partner UI
(`GET /api/v1/partner/browser-summary`). Telemetry never changes recovery state and never blocks
filtering or policy sync. Browser consent (Firefox `websiteActivity`) gates reporting and
batching; declining leaves filtering and policy sync intact.

## 1. Files (created / changed in Step 13)

```text
browser-extension/
  src/core/telemetry/blockPageMessage.ts   NEW: fixed TELEMETRY_CATEGORIES enum, strict
                                                parseBlockPageMessage, envelope match, top-frame
                                                extension-sender check, dedupe key derivation,
                                                committed-policy category check
  src/core/telemetry/blockPageHandler.ts   NEW: handleBlockPageMessage — validation, committed
                                                policy lookup, consent gate, dedupe/attribution
                                                and outbox recording; bounded diagnostic counter
  src/core/telemetry/outbox.ts             NEW: bounded telemetryOutbox aggregates + frozen
                                                pending batch, 60 s dedupe, 20/hour client cap,
                                                500-entry / 1 MiB / 30-day bounds, degraded marker
                                                written before any drop, diagnostic counter
  src/core/telemetry/batcher.ts            NEW: createTelemetryBatcher — single-flight flush,
                                                immutable-batch integrity check, signed POST
                                                /events, outcome mapping, max 16 batches/flush
  src/core/telemetry/consent.ts            NEW: readTelemetryConsent (Firefox websiteActivity),
                                                deriveTelemetryDimension
  src/core/api/client.ts                   CHANGED: + sendEventsRequest (normal device ticket,
                                                exact events body)
  src/core/api/schemas.ts                  CHANGED: + parseEventsResponse (strict exact-key parse)
  src/core/browser.ts                      CHANGED: PermissionsRequest / PermissionsApiLike
                                                data_collection support
  src/core/persistence/repositories.ts     CHANGED: + META_KEYS telemetryDedupe, telemetryHourly,
                                                telemetryDegraded, telemetryDiagnostics
  src/core/sync/state.ts                   CHANGED: + estimateServerTimeMs (trusted server-time
                                                anchor advanced by local elapsed; never upgrades
                                                freshness/expiry)
  src/core/sync/coordinator.ts             CHANGED: + telemetryFlush after verified sync (not on
                                                recovery_required); failures contained
  src/core/pairing/flow.ts                 CHANGED: pin transaction clears telemetryOutbox and
                                                the four telemetry meta keys
  src/core/runtime.ts                      CHANGED: block-page message routing, default batcher,
                                                telemetry dimension in buildStatus, flush on
                                                counted report
  src/ui/blocked/blocked.ts                CHANGED: reportDisplay — GET_BLOCK_PAGE_CONTEXT then
                                                BLOCK_PAGE_VIEW (best effort, never touches UI)
  tests/unit/telemetry.test.mjs            NEW: 26 tests
  tests/unit/runtime.test.mjs              CHANGED: +3 tests (telemetry dimension, block-page
                                                routing, counted-report flush)

app/
  src/main/java/com/example/myexodus/browser/api/BrowserApi.kt          CHANGED: BrowserCategoryCount,
                                                                              BrowserSummary, browserSummary()
  src/main/java/com/example/myexodus/browser/api/BrowserApiClient.kt    CHANGED: + browserSummary strict
                                                                              parser and client
  src/main/java/com/example/myexodus/browser/summary/BrowserSummaryRepository.kt  NEW: null-returning
                                                                              summary load + diagnostics
  src/main/java/com/example/myexodus/MainActivity.kt                   CHANGED: inject repository,
                                                                              pass onLoadBrowserSummary
  src/main/java/com/example/myexodus/ui/AppShell.kt                    CHANGED: onLoadBrowserSummary param
  src/main/java/com/example/myexodus/ui/partner/PartnerScreen.kt       CHANGED: onLoadBrowserSummary param
  src/main/java/com/example/myexodus/ui/partner/CategoryReportsView.kt CHANGED: + BrowserSummaryCard
                                                                              (+ BrowserCategoryBar)
  src/main/res/values/strings.xml                                      CHANGED: + partner_reports_browser_*
  src/test/.../browser/api/BrowserApiClientTest.kt                     CHANGED: +3 tests
  src/test/.../browser/summary/BrowserSummaryRepositoryTest.kt         NEW: 3 tests
  src/test/.../browser/{devices,pairing,policy}/*Test.kt               CHANGED: FakeBrowserApi
                                                                              implements browserSummary
  src/androidTest/.../ui/partner/CategoryReportsViewTest.kt            CHANGED: +1 UI test (compiled)
```

## 2. Block-page message contract (§4.13, §8.12)

- **Page side.** `blocked.ts` runs only in the top frame (`window.top !== window` returns before
  init) and only calls `reportDisplay(category)` when the query category is a fixed
  `TelemetryCategory` (`adult | gambling | social | personal_rule`). Unknown/missing categories
  render the existing generic page and emit nothing. The page never reads `document.referrer`,
  destination URLs, tab URLs or history, and never sends a policy revision.
- **Messages.** `GET_BLOCK_PAGE_CONTEXT { type, category }` → background reads the committed policy
  record (`readVerifiedPolicyRecord(db, POLICY_CURRENT_ID)`) and returns
  `{ ok: true, policyRevision: record.revision }` for an active category.
  `BLOCK_PAGE_VIEW { type, category, clientEventId }` carries a fresh UUID `clientEventId`.
  The page sends a view only after `GET_BLOCK_PAGE_CONTEXT` answered `ok: true`.
- **Validation order in `handleBlockPageMessage`:**
  1. `parseBlockPageMessage` — fixed category enum; view requires UUID `clientEventId`; failure →
     `invalid_message` and one bump of the local `invalidMessage` counter.
  2. `isBlockPageSender` — `sender.id === runtime.id`, `sender.frameId === 0`, and `sender.url`
     with query/hash stripped equals `runtime.getURL('blocked.html')`; failure → `invalid_sender`
     and `invalidMessage`. (The runtime listener already rejects foreign `sender.id` with
     `unauthorized_sender` before this handler.)
  3. Committed policy must exist — else `policy_not_committed`.
  4. Category active in the committed policy (`isCategoryActiveInPolicy`): category toggle true;
     `personal_rule` requires at least one personal restriction unexpired against
     `estimateServerTimeMs` (or no trusted server anchor yet). Else `category_inactive`.
  5. Consent gate (`readTelemetryConsent`): Chromium always true; Firefox requires
     `permissions.getAll().data_collection` to include `websiteActivity`. Else `consent_disabled`.
  6. Dedupe/attribution key (`blockPageDedupeKey`): `tab:<tabId>:<category>:<revision>` when
     `sender.tab.id` is a non-negative safe integer, else `doc:<documentId>:<category>:<revision>`
     when `sender.documentId` is non-empty, else `null` → `attribution_unavailable` and one bump of
     `unsupportedAttribution` (the event is discarded, never sent).
  7. `recordBlockPageView` → `counted` (`{ ok: true, counted: true }`), `duplicate`
     (`{ ok: true, counted: false, reason: 'duplicate' }`), `rate_limited`
     (`{ ok: true, counted: false, reason: 'rate_limited' }`) or `storage_unavailable`.
- No `tabs` permission is requested for attribution; the sender URL check and the
  `tabId`/`documentId` dedupe work without it.

## 3. Bounded outbox (`telemetryOutbox` store)

- **Aggregates** are one record per `(policyRevision, categoryId)` (`agg:<revision>:<category>`)
  with `count`, `firstRecordedLocalMs`, `lastRecordedLocalMs`. New events coalesce only into the
  same revision/category aggregate; revisions are never merged.
- **Pending batch** is one record (`id: 'pending'`, `kind: 'pending'`) holding immutable
  `batchId`, `requestId`, `policyRevision`, `body` (canonical JSON text), `bodyDigest` (SHA-256
  hex of the UTF-8 body) and `createdAtLocalMs`.
- **Limits (constants):** `OUTBOX_MAX_ENTRIES = 500`, `OUTBOX_MAX_BYTES = 1_048_576` (1 MiB),
  `OUTBOX_MAX_RETENTION_MS = 30 days`, `BATCH_MAX_COUNT_DELTA = 500`, `CLIENT_HOURLY_REPORT_CAP =
  20` (hour bucket from the trusted server-time estimate, local clock fallback),
  `DEDUPE_WINDOW_MS = 60_000` (dedupe map bounded to 256 keys), `TELEMETRY_DIAGNOSTIC_MAX = 9999`.
- **Degraded marker first.** Any drop, expiry, corrupt record or rejected batch writes
  `META_KEYS.telemetryDegraded { degraded: true, reason, atLocalMs }` before the drop, with closed
  reasons `retention_expired | outbox_overflow | outbox_corrupt | batch_rejected`. The first
  marker is kept (it stays until the outbox is cleared by pairing/revocation).
- **All outbox mutations** run through one module-level serialized queue so read-check-write
  steps never interleave across concurrent block-page messages.
- **Diagnostics counter.** `META_KEYS.telemetryDiagnostics { invalidMessage, unsupportedAttribution }`
  (capped, best-effort) never leaves the extension.

## 4. Frozen batch, idempotent retry and flush outcomes

- **`freezeNextBatch`** returns the existing pending batch if one exists; otherwise takes the
  oldest aggregate's `policyRevision`, selects only aggregates of that revision (category order
  `TELEMETRY_CATEGORIES`), builds `counts` with `countDelta = min(count, 500)`, subtracts the
  delta from each aggregate (deleting exhausted ones), mints fresh UUID `batchId` and
  `requestId`, canonicalizes `{ batchId, policyRevision, counts }` with JCS, digests it and writes
  the single pending record in one transaction.
- **Send.** `sendEventsRequest` posts `POST /api/v1/browser/devices/{deviceId}/events` with the
  normal device ticket, `requestId = pending.requestId` and the exact frozen body; the response is
  strict-parsed (`parseEventsResponse`: exact keys, `batchId` match, `accepted === true`, boolean
  `duplicate`, `receivedDay` `YYYY-MM-DD`, `acceptedCounts` matching the body counts).
- **Integrity.** Before each send the batcher re-hashes the body against `bodyDigest` and
  re-validates the canonical exact-key body (1–4 unique categories, deltas 1–500, matching
  `batchId`/`policyRevision`); a corrupt pending record marks `outbox_corrupt` and is dropped so a
  tampered body is never transmitted.
- **Retry.** On a retryable/unknown failure the pending record is kept and the next flush resends
  the exact original `batchId`, `requestId` and bytes. A pending batch older than 30 days is
  marked `retention_expired` and deleted.
- **Flush outcomes** (`TelemetryFlushStatus`, single-flight via `inFlight`, max
  `MAX_BATCHES_PER_FLUSH = 16` batches per flush): `sent | idle | not_paired | recovery_required |
  consent_disabled | revoked | retryable | daily_cap | storage_unavailable`.
  `DEVICE_REVOKED` → `revoked`; `TICKET_INVALID`/`TICKET_MISMATCH`/`DEVICE_STATE_CONFLICT` →
  `recovery_required`; `TELEMETRY_DAILY_CAP` → `daily_cap` (batch kept); `VALIDATION_FAILED`/
  `TELEMETRY_BATCH_TOO_LARGE`/`IDEMPOTENCY_CONFLICT` → `dropRejectedBatch` (marks `batch_rejected`,
  deletes the pending batch and all aggregates of that revision) and continues; other errors →
  `retryable`.
- **Runtime wiring.** The listener routes block-page envelopes through
  `handleRuntimeMessage` → `handleBlockPageMessage`; only a `counted: true` response triggers
  `telemetryBatcher.flush()` then status refresh. The sync coordinator calls `telemetryFlush`
  after a verified sync (skipped while `recovery_required`), catching failures so telemetry can
  never block policy sync or filtering. `buildStatus` derives the `telemetry` dimension
  (`deriveTelemetryDimension`): no consent or unpaired/revoked/recovery → `consent_disabled`;
  degraded outbox → `degraded`; disconnected or pending/queued data → `delayed`; else
  `enabled_healthy`.
- **Clearing.** A new pairing's pin transaction calls `clearTelemetryInTransaction` (clears the
  `telemetryOutbox` store and deletes the four telemetry meta keys). Revocation cleanup clears
  every V1 store including `telemetryOutbox` (Step 12).

## 5. Backend ingest and partner summary (already built at Step 3, now used end to end)

- **`POST /api/v1/browser/devices/{deviceId}/events`** (`routes-telemetry.js` `ingestEvents`):
  normal-scope device request verification; exact body keys `batchId`, `policyRevision`,
  `counts: [{ categoryId, countDelta }]`; UUID `batchId`, uint64 `policyRevision`, 1–4 unique
  known categories, `countDelta` ≥ 1 integer, > 500 → `TELEMETRY_BATCH_TOO_LARGE`; batch-ID
  dedupe and request idempotency retained 35 days (replay returns the original result, logged
  `telemetry_replayed`; fresh accept logged `telemetry_ingested`); server caps 20 per
  device/category/hour and 2,000 per device/category/received day (`TELEMETRY_DAILY_CAP`);
  account-timezone received-day bucket; the per-account daily aggregate marks
  `telemetryIncomplete: true` when a batch is incomplete/dropped.
- **`GET /api/v1/partner/browser-summary`** (`routes-partner.js`, Android partner auth):
  optional `?pairId=` (validated; non-member/foreign → `FORBIDDEN`; no pairId with more than one
  active pairing → `VALIDATION_FAILED`); exact response `{ timeZone, receivedDay,
  metric: "reported_block_page_displays", approximate: true, categories: [{ categoryId, count }]
  in CATEGORY_ORDER, telemetryIncomplete }`.

## 6. Android partner summary (client, repository, UI)

- **API client.** `BrowserApi.browserSummary(token, requestId, pairId: String? = null)` returns
  `BrowserSummary(timeZone, receivedDay, metric, approximate, categories: List<BrowserCategoryCount>,
  sites: List<BrowserSummarySite>, telemetryIncomplete)` (the `sites` field arrived with #217).
  `BrowserApiClient` calls `GET /api/v1/partner/browser-summary` with
  `?pairId=` URL-encoded when supplied (query omitted when null), exact-key parsing:
  `timeZone` non-empty bounded string, `receivedDay` `YYYY-MM-DD`, `metric` must equal
  `reported_block_page_displays`, `approximate` must be `true`, categories exact keys with
  enum `adult|gambling|social|personal_rule`, non-negative integer count, no duplicate category,
  `sites` rows `{host, count, lastReceivedAtMs}` validated with the host contract, and
  boolean `telemetryIncomplete`. Anything else → `BrowserApiException("INVALID_RESPONSE")`.
- **Repository.** `BrowserSummaryRepository.summary(pairId)` returns `null` on any failure and
  records closed rows on the Android diagnostics ledger under the `browser` area:
  `browser_summary_loaded` with detail `complete`/`incomplete` and `browser_summary_failed` with
  detail `code:<CODE>` (`code:NOT_SIGNED_IN` without touching the network when no auth token
  exists).
- **Wiring.** `MainActivity` injects `BrowserSummaryRepository`, passes
  `onLoadBrowserSummary = { pairId -> browserSummaryRepository.summary(pairId) }` through
  `AppShell` → `PartnerScreen` → `CategoryReportsView`.
- **UI (owner directive 2026-12-31, ADR #385).** `CategoryReportsView` keeps
  `browserSummary: BrowserSummary?`; each attempt/pair change clears it and refetches for the
  current pair after the inbox resolves, so a slow summary never delays the digests and a
  partner switch never shows the previous partner's summary. There is no separate "Reported
  block-page displays received on this date" card (removed 2026-12-31); the browser counters
  merge into the `DigestHero` counters and render only when a summary is non-null (failures
  hide them, never block the page):
  - `adult`/`gambling`/`social` map onto the phone taxonomy ids (`CategoryTaxonomy.ADULT`/
    `BETTING`/`SOCIAL`) and render as `partner_reports_browser_counter` "Laptop browser: %1$s"
    under the matching phone category row (the `%1$s` is
    `plurals.partner_reports_browser_displays`: "N reported block-page display(s)").
  - Every digest counter names its source: the hero total and each `CategoryBar` count carry
    the `partner_reports_phone_counter` "Phone: %1$s" prefix (owner directive 2026-12-31),
    so phone and browser numbers are never read as merged. Earlier-day rows are phone-only
    digests and stay unlabeled.
  - A browser category with a positive count that the phone digest has no row for gets its own
    `BrowserCategoryRow` (localized category name + the same counter line).
  - `personal_rule` is never mapped — no counter, and `sites` is not displayed on this page
    (the API field stays parsed); personal-rule blocks arrive only as SITE_BLOCKED partner
    notifications (§7 above, ADR #383).
  - A day with browser counters but no phone digest still gets the hero: date =
    `receivedDay` (localized with `digestDay`), total = the mapped counter sum labelled
    "Laptop browser: %1$s" (`partner_reports_browser_counter` over
    `plurals.partner_reports_browser_displays`).
  - Note `partner_reports_browser_note` (with the formatted `receivedDay`) keeps the plan
    §4.13 metric wording ("reported block-page displays received … on this date"), says the
    counts are approximate and received-day based (reports uploaded later count on arrival),
    that no sites/URLs/page content are shared here (personal-rule blocks notify directly),
    and that the numbers never change recovery progress.
  - `telemetryIncomplete` adds `partner_reports_browser_incomplete` in `error` color.
  Uses the existing `PartnerSurface` card language, typography roles and theme color tokens;
  no new colors, icons, emoji or em dashes.

## 7. Verification and honest coverage

- **Extension:** `npm test` 274/274 pass (29 new: `telemetry.test.mjs` 26, `runtime.test.mjs` 3),
  `npm run typecheck` exit 0, `npm run lint` `lint ok: 68 TypeScript files, 4 HTML pages, 2
  manifests`, `npm run build` chromium + firefox v0.1.0. Unit tests use Node + fake-indexeddb and
  an in-process fake API reproducing the backend contract.
- **Android unit tests:** `BrowserApiClientTest` 18, `BrowserSummaryRepositoryTest` 3,
  `BrowserDevicesRepositoryTest` 10, `BrowserPairingRepositoryTest` 11,
  `BrowserPolicyPublisherTest` 10 — all 0 failures (Robolectric + MockWebServer style fakes).
  `:app:compileDebugAndroidTestKotlin` succeeds; `CategoryReportsViewTest` adds one UI test.
- **Observability:** Android rows `browser_summary_loaded`/`browser_summary_failed` are recorded
  on the ledger; the extension's block-page diagnostics counter stays local (bounded, never
  transmitted). `diagnostics-coverage.md` updated (Step 13 paragraph + BROWSER row).
- **Not yet proven (Step 15 / owner gates):**
  - No real-browser packed-build leg yet: Chrome 150 and Firefox 162 packed builds, real
    `blocked.html` rendering, `permissions.getAll().data_collection` consent in real Firefox,
    live VPS `/events` ingest and partner-summary round trip are Step 15 (D7) under the
    physical-device-proof-before-publish rule.
  - No X6532 physical-device leg yet: the `CategoryReportsViewTest` summary card test is compiled
    but not executed, and the partner summary is not yet seen on device.
  - The extension-side `telemetry` status dimension is surfaced in the options Status card
    ("Category reporting") from Step 14 (ADR #373, `browser-extension-status-permissions.md`);
    the popup does not show it.
  - D5 SafeSearch shipped 2026-12-28/29 (ADR #376 search-engine rewrite rules; ADR #377
    YouTube Restricted Mode) — not referenced by this step; see
    `browser-extension-safesearch-addendum.md`.
