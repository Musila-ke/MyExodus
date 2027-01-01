# Domain Intelligence and Accountability — implementation record

*Status: PARTIAL per plan, one gap left. Enforcement engine, consent path, partner backend,
production source adapters/ETL, the compiled dataset, and the signed TUF-style dataset updater
with the remote kill switch are implemented; the backend is deployed (us-central1) and
device-verified; v67/1.1.65 published (artifact-v67, policy-000039, 2026-12-13: the partner
protection card echoes device check-ins). Dataset sequence 5 is live on the signed OTA channel
(2026-12-23): release `dataset-v5` (prerelease, `domain_dataset_5.db.gz`, 14,154,844 bytes,
SHA-256 `afa74f16…2b61`) and `policy-000057` (latest) carrying the sequence-5 metadata —
673,690 rows, DB SHA-256 `df62be5c…9abf`, minimumAppVersionCode 61, expires 2027-01-22.
Sequence 5 is sequence 4's input recompiled with the tenant-root guard (ADR #351): a bare
registrable root is dropped when the compiled set enumerates ≥50 hosts under it or ≥10 hosts
spanning ≥2 categories, while every tenant host row stays blocked. Five bare roots were
dropped — `com.ahcdn`, `com.xnxx-cdn`, `net.b-cdn`, `org.zproxy`, `us.adtech` — fixing the
owner-reported false positive where sites CNAMEd into BunnyCDN (`*.b-cdn.net`, e.g.
`motivating-amazing.nextmeeting.org`) were blocked as adult through Bon-Appetit's bare
`b-cdn.net` row. Rejected counts are unchanged (third_party_infrastructure 161,
shared_hosting_root 13,261, invalid_hostname 6, public_suffix 14; allowlistExcluded 43;
144,295 duplicates); accepted per category social 817, adult 508,204, betting 131,782,
video 2,785, shopping 30,102. Sequence 4 (release `dataset-v4`, 2026-12-21, 673,695 rows,
`policy-000052`) was compiled from freshly fetched IPFire lists (2026-12-20/21) and
Bon-Appetit pinned commit `a2a9695d`; 831,475 rows before compile, adult 508,209. It
replaces sequence 3 (release `dataset-v3`, 2026-12-14, 645,617 rows, `policy-000040`). The
bundled APK asset is still `domain_dataset_2.db` (sequence 2, 645,773 rows, CC-BY-SA-4.0);
sequences 3–5 ship OTA only. Sequence 3 subtracts third-party infrastructure roots
(ad/analytics/tracking/CDN/tag infrastructure, `tools/domain-dataset/third_party_infrastructure.txt`,
106 roots; the sequence-3 compile report rejected 161 feed entries as
`third_party_infrastructure`, a 3-rejection/1-accept self-check confirmed the subtraction in
isolation); sequences 4 and 5 apply the same subtraction. The §8.4
validation gate is NOT_RUN — it
requires an independently reviewed held-out corpus (99% precision) and none exists; the
compile report records that explicitly (`validationGate`). v68/1.1.66 (published 2026-12-14,
policy-000041) fixes the FR-17 client state: the heartbeat state joins the runtime status with
the live tunnel state so a stopped/failed/revoked tunnel never reports ACTIVE, and engine
transitions beat immediately (unit-tested; device-confirmed beat
`heartbeat state=ACTIVE accepted=true` on the X6532; v67 and earlier keep checking in only
through the old gate).
v66/1.1.64 published 2026-12-12 (the X6532 self-updated v65 → v66 through the in-app updater
and kept `ACCESS_RESTRICTED_SETTINGS` allowed plus the accessibility service bound — the #37
`PACKAGE_SOURCE_OTHER` proof; v63/1.1.61's artifact is channel-less). v65 scopes the category
reports page to the partner the hub has selected: the inbox read takes the pairing, a switched
partner refetches the whole report, and a scoped pairing that has ended fails with couldn't-load
+ Retry rather than an empty page (ADR #333); the Recent sharing changes card was redesigned
for clarity (title behind a divider, on/off glyph, roomier rows; text still scales through the
theme). v64 added the share-toggle partner notifications with named copy: a category or
protection-status consent change wakes only the active partner, the wake carries scope and
taxonomy ids (no names, counts or uid), and the reports page shows the live sharing state and
the recent changes (ADR #332). Since v59 the app bundles the compiled production dataset and
upgrades an existing activation on a higher sequence. The signed dataset channel is live
(`dataset-root/timestamp/snapshot/targets.json` in latest policy releases); sequence 2 was
device-proven 2026-12-11 on the MyExodus_API37 emulator (`domain_intel` ledger
`dataset_metadata_ok seq=2` → `dataset_activated seq=2`, floors root 1/timestamp 2/snapshot
2/targets 2, next check +24 h, server Date recorded). FR-17 protection-status heartbeat
(§8.15/§4.12) is built, deployed (`submitProtectionHeartbeat`) and rig-proven (two-AVD LOCAL
RIG, 2026-12-11: consent gate, accepted beat, partner-visible state and the 75-minute unknown
transition); what stays BLOCKED is physical-partner-handset FCM and the pub/sub sweep, listed
in the evidence doc.
Dataset
coverage is the compiled feeds (IPFire + Bon-Appetit, critical-infrastructure allowlisted),
not every commercial category: matching is exact-list, so a site absent from the feeds loads
unblocked (device-proven 2026-12-11: porntrex.com, betway120.com). Plan: `app/plans/MyExodus
Domain Intelligence and Accountability -implementation-plan.md`. Device proof:
`device-evidence-2026-12-11-domain-intelligence.md`. Decisions: ADR #331.*

**v71/1.1.69 (published 2026-12-15, policy-000044): reports count distinct blocked websites,
and recipients follow rule assignment** (owner directives 2026-12-15).
- *Website counting (schema 2).* The daily count is now **distinct blocked websites** per
  category per UTC day, not raw DNS requests ("if I visit five websites I should see five
  websites — not 518 blocked requests"). A site counts only when the browser's page host
  itself matched the blocked category (the v70 page-host confirmation point), deduped by PSL
  registrable domain (eTLD+1) in the new local `device_daily_category_site` ledger (SHA-256
  site hash, never uploaded, pruned with the 30-day sweep). Request counting at the DNS
  QNAME is gone from `DnsSinkholeVpnService`. The server accepts schema 2
  (`blockedWebsiteCount`) alongside legacy schema-1 request-basis events, never mixes bases
  in one event or digest, and returns `countBasis` per digest so each day renders in its own
  unit (website plurals, basis-specific source note, mixed note when days differ).
- *Partner scoping.* Category reports and the protection status reach only the partners
  assigned enabled, unexpired WEBSITE rules of that category: `CategoryRecipients.compute`
  maps category → live pairings of assigned rules and rides the consent mirror as
  `categoryRecipients` + `protectionPairIds` (optional; omitted when classification is
  unavailable so the server keeps its stored map). The server scopes digest reads/creation,
  sharing events, the protection status and the live sharing state per pairing (legacy
  docs without the fields keep the all-active-partners visibility), scrubs digests/events a
  partner may no longer see, and treats a recipient-map-only change (rule reassignment) as
  silent — no toggle wake — while an explicit toggle wakes only the assigned pairs.
  ADR #335; device proof `device-evidence-2026-12-15-category-website-counting.md`.

## What ships

Global category blocking for plain DNS (UDP port 53) on top of the existing DNS sinkhole, plus
the partner-accountability path: per-category opt-in, per-category partner sharing behind an
18+ gate, closed-day daily-blocked-count uploads, and a server-authoritative partner inbox.

Categories: Social media (1), Adult content (2), Betting (3), Video (4), News (5), Shopping (6);
99 is the fixture's verification category and is never offered. `CategoryTaxonomy.isSensitive`
(Adult, Betting) drives the age-gate copy.

## Client architecture

- `vpn/DnsSinkholeVpnService.kt` — one service, unchanged declaration. The DNS decision order is
  **local rule block → usage shaper → global category → forward**; the category stage only runs
  after local rules returned NO_MATCH, and runs on the bounded `domainintel-dns` executor
  (2 threads), never on the TUN pump thread. TCP DNS, DoT/853, DoH, QUIC and TLS are untouched.
  DNS upstream chain (ADR #350, shipped v86/1.1.84): `DnsUpstreamPolicy.candidates` = primary → up to
  `MAX_NETWORK_RESOLVERS` (2) network resolvers → public fallbacks (v4 1.1.1.1 / 9.9.9.9; v6
  2606:4700:4700::1111 / 2620:fe::fe), family-matched, deduplicated, sinkhole-advertised
  resolvers excluded; `maxAttempts(candidates) = candidates.size + 1` at
  `RETRY_INTERVAL_MS` 1 s with `pick` clamped at the last candidate (longest chain: primary +
  2 network + 2 fallbacks = 6 sends ≈ 6 s to SERVFAIL, the last candidate retried once).
  `sendPending`/`dnsRetryLoop` use both; a single-resolver network now has real fallbacks
  instead of retrying one dead address.
- `vpn/DnsCategoryFilter.kt` — CNAME chain walk for answer sections: only the linked chain from
  the QNAME (≤ 8 links), cycles/malformed sections fail closed with SERVFAIL, over-depth valid
  chains pass through with a diagnostic, SVCB/HTTPS targets are never walked.
- `domainintel/DomainIntelRuntime.kt` — serialized, generation-aware policy publication; the
  60 s decision cache keyed by qname+qtype+policy/dataset/local-rule generations; the daily
  aggregate writer; consent/preference writes; `DomainIntelGate` publication. Since v71 the
  count is written by `noteCategorySite(pageHost)` — called by `BlockerAccessibilityService`
  only at the two page-host-confirmed points (card match and deferred URL-scan match) — which
  normalises the host, takes its PSL registrable domain, hashes it and runs the
  `recordCategorySite` transaction (duplicate site or closed day → null; first site of a day
  replaces an OPEN schema-1 row and starts a schema-2 day at 1; legacy schema-1 rows keep
  their request basis and upload as `blockedDnsRequestCount`).
- `domainintel/CategoryRecipients.kt` — `compute(rules, nowUtcMs, livePairIds, classifyAny)`:
  enabled, unexpired `targetType == "WEBSITE"` rules assigned to a live pairing contribute
  their host's dataset categories (verification excluded) to `categoryPairIds` and their
  pairing to `protectionPairIds`. App rules never contribute.
- `domainintel/DomainDataset.kt` — read-only SQLite dataset (reversed-domain indexed), lease
  based so a rebuild cannot close a handle mid-query. No native code.
- `domainintel/DomainPolicySnapshot.kt` — UTS #46 normalization → reversed suffix candidates →
  one indexed query → opt-in intersection.
- `domainintel/FixtureDatasetInstaller.kt` — installs the bundled dataset (SHA-256 verified,
  atomic rename, activation committed in one transaction). A bundle with a strictly higher
  sequence upgrades an existing activation; a bundle at or below the activated sequence and
  the anti-rollback high-water are no-ops.
- `domainintel/CategorySync*.kt` / `CategoryInboxClient.kt` — consent mirror + closed-day
  uploads (batches ≤ 50, per-event verdicts, 30-day retention sweep) and the inbox client.
- `domainintel/ProtectionHeartbeat.kt` + `ProtectionHeartbeatWorker.kt` — FR-17 client: a
  30-minute periodic beat plus an immediate best-effort beat on every published status change,
  on every tunnel engine-state change (`DnsSinkholeVpnService.evaluateHealth` / `fail`) and
  on VPN stop/revoke (`stateOverride=STOPPED`). The wire state joins the runtime status with
  the live tunnel state (`ProtectionHeartbeatWire.stateOf(status, engine)`): a claim of
  running protection is lowered by the engine — ACTIVE only while the tunnel is ACTIVE,
  DEGRADED when the engine runs degraded, STOPPED when the tunnel is down/failed/revoked;
  while the engine is STARTING an active claim beats nothing, and reported STOPPED/DISABLED
  pass through. The worker is consent-gated on the local `protection_sharing_preference` row
  (a server `PERMISSION_DENIED/CONSENT_REQUIRED` reply is terminal — no retry storm), reads
  dataset facts from `DomainIntelRuntime`, sends the closed §4.12 wire set (no
  hostnames/URLs/domains, AR-07), persists the server challenge in prefs, and recovers once
  from a `CHALLENGE_MISMATCH` details payload.
- `domainintel/DatasetUpdater.kt` + `DatasetChain.kt` + `DatasetMetadata.kt` +
  `DatasetDownloader.kt` + `DatasetUpdateState.kt` — the signed dataset channel (§8.9/§8.10/
  §8.11/DR-07): one shared 24-hour slot (app start, screen open, and `UpdateCheckWorker` all
  funnel through `checkIfDue()`), pinned 2-of-2 root (network copy may delegate role keys but
  never rolls back), exact timestamp→snapshot→targets payload-hash binding, expiry and
  anti-rollback floors, kill switch (`disabled` / `revokedSequences`), full artifact download
  with double SHA-256 + DR-06 caps, atomic immutable-name activation with the §4.8 Keystore
  MAC (`updateActivationMetadata` re-seal on same-sequence refresh), repair of a missing/
  corrupt committed file at the same sequence with a persisted `repair_pending` flag that
  overrides the 24 h slot (a process death mid-repair must not strand the device
  datasetless for a day; device-proven 2026-12-11), superseded-file cleanup, and exponential
  backoff 6→12→24→48→72 h + jitter with TIME_UNTRUSTED clock observation. `nowUtc =
  max(wall, server Date)` makes expiry checks never less conservative than the server's own
  clock. **Scar (2026-12-11, emulator-caught): every live fetch died `metadata_unreachable`
  because the hop guard rejected the signed query on GitHub's redirect to
  `release-assets.githubusercontent.com`; redirect hops now allow the short-lived signed
  query while still pinning the initial github.com URL and banning user-info/fragments.**
  `DatasetRedirectTest` pins the hop policy. **Offline checks (2026-12-21, ADR #345):** a due
  check with no DNS/network now returns the closed `metadata_unreachable` failure — the
  connect throw at `responseCode` is caught in `DatasetDownloader.open` and the
  fire-and-forget ViewModel trigger's scope carries a `CoroutineExceptionHandler`; the
  2026-12-15 v67 FATAL was an uncaught `UnknownHostException` from the pre-fix `open()`.
  Device-proven 2026-12-21 (API-37 AVD, ADR #345 Device proof): v79 FATAL at 16:42:08.553 on
  the offline Settings → Category blocking screen; v81 returns `metadata_unreachable` with
  the process alive and the failure recorded in the ledger.
- UI: `ui/settings/CategorySettingsScreen.kt` (+ `DomainIntelViewModel`), status row in
  Settings, partner inbox in `ui/partner/CategoryReportsView.kt`.
- **Category block card:** a blocked DNS answer calls
  `BlockerAccessibilityService.showCategoryBlock(qname, categoryIds)`. The card is bound to
  the browser's **page host**, not merely to a discovered browser being foreground (v70,
  owner report 2026-12-14: Jumia's ad-tech subresources — pubmatic, tapad, 360yield,
  media.net, rubiconproject, agkn — are classified Adult in the dataset and raised the Adult
  card over unrelated pages). `BrowserUrlScanner.pageHost(root, viewId)` reads the address
  bar (null while mid-edit or non-page text; tree reads run off the main thread through
  `inspectForeground`, ADR #345) and `sameSite(blockedHost, pageHost)` accepts
  only equal or dot-boundary suffix hosts either way (Chrome's `www.` elision); a mismatch
  logs `category card skip … reason=not-page-host` and shows nothing. Because the address
  bar may still show the previous page when the QNAME lookup fires, the blocked host is
  kept pending for 5 s (max 64, deduped) and the navigation's own URL scan raises the card
  once the bar commits to it (`reason=page-match`); a bar that never commits lets the entry
  expire. The card lifts when the browser navigates away to a different page (URL-scan
  Allow branch hides a `CategoryBlocked` whose host no longer matches) or via "Go to a
  different site" (about:blank in the same browser) and Close. The shared path serves all
  categories and any discovered browser (Chrome/Brave `url_bar`, Firefox `url_bar_text`).
  A null-package window event (cold-start Chrome) must not hide it — only a real foreground
  transition does (device-caught 2026-12-11: the card vanished 445 ms after appearing). The
  view pre-applies its type scale at construction because the process's first font-variation
  instantiation costs ~770 ms of native font work — paid at the service prewarm, not the
  first block (device-measured: first card 925 ms → 71 ms). Device proof:
  `device-evidence-2026-12-14-category-card-scoping.md`.

## Data model (Room v37, additive)

`global_category_preference`, `protection_sharing_preference`,
`domain_intel_consent_audit` (local consent audit), `device_daily_category_event`
(PK device+category+utc_date; only whole, closed UTC days upload; a past day never mutates),
`device_daily_category_site` (PK device+category+utc_date+site_hash — the schema-v2
distinct-site dedupe ledger; SHA-256 of the registrable domain, local only, never uploaded,
pruned with the 30-day sweep; a deliberate deviation from plan §4.10's no-domain-HMAC rule),
`domain_dataset_activation` (pointer + anti-rollback high-water in one transaction).
Migration `MIGRATION_34_35` is create-only; `MIGRATION_35_36` adds the activation row's
`state_mac` Keystore-MAC column (blank default, re-sealed by the first successful signed
check); `MIGRATION_35_34` (D-33) drops only these five tables; `MIGRATION_36_37` creates
`device_daily_category_site` (additive) and `MIGRATION_37_36` drops it. Both directions
pinned by `AppRulesStoreMigrationTest` and the coverage guard.

## Backend (Firebase us-central1 / Firestore — owner rescission recorded below)

Eight functions (callables all App Check enforced, auth-derived uid, server-side relationship
+ consent revalidation on ingest AND inbox read): `setCategoryConsent` (mirrors consent,
  audits, scrubs revoked categories, and emits a consent-change `partnerSharingEvents` row +
  wake per active partner — owner directive 2026-12-11: the partner hears every toggle flip),
`submitCategoryEvents` (validation, aggregates, ≥3 threshold, digest creation),
`getCategoryInbox` (also returns the per-relationship protection status, the live per-subject
sharing state and the recent sharing changes, filtered to live pairs; owner decision
2026-12-12: an optional `pairId` scopes every section to the partner the hub has selected —
the app always sends it — and a scoped pairing that is gone or inactive fails with
`permission-denied`/`PAIRING_INACTIVE` so the page says "couldn't load" instead of implying
"nothing is shared"; an absent `pairId` keeps the legacy all-pairs read for older builds),
`deleteMyCategoryData`
(account-owner purge of their category rows, including sharing events and their wakes),
`submitProtectionHeartbeat` (FR-17: consent check,
registered-installation check, server-stamped receipt time, challenge/echo with a 75-minute
self-heal and a 5 s minimum accept interval) — callables; `categoryNotifyTrigger`
(onDocumentCreated) + `categoryNotifySweep` (every 5 min, retry) carry the FCM wake
(`{v,type,id,pairId}` for digests; `{v,type,id,change,scope,categoryIds?,pairId}` for sharing
updates since the owner directive 2026-12-12 — taxonomy ids and the routing pairing id only,
never names/counts/subject names; the app renders the category label locally, including on
the lock screen by explicit owner override). Owner report 2026-12-19: both wakes carry the
routing `pairId` so the tap opens that pair's reports page and the unlocked digest copy names
the partner from the local pairing label (lockscreen copy stays generic); backend deployed
2026-12-19 (`categoryNotifyTrigger`, `categoryNotifySweep`).
`categoryRetentionSweep` (daily 02:23 UTC) enforces the 30-day server retention. (Since ADR #393, 2027-01-01, both sweeps run as passes inside the every-minute `schedulerDispatcher` on their original cadences — the pass names and cadences are unchanged; they are no longer separate deployed functions.)

**v71 server changes (deployed 2026-12-15, byte-diffed identical from the GCS source bucket).**
*Schema 2 dual basis.* `validateEvent` accepts schema 1 (`blockedDnsRequestCount`) and
schema 2 (`blockedWebsiteCount`), refuses an event carrying the other basis's field
(`SCHEMA_MISMATCH`), and records `countBasis` on the event/aggregate/digest (`categoryBasis`
map per category); `getCategoryInbox` returns `countBasis: 'websites'` for a digest only when
every visible category is website-basis, `'requests'` otherwise. *Recipient scoping.*
`validateConsentInput` accepts optional `categoryRecipients` (`[{categoryId, pairIds[]}]`)
and `protectionPairIds`; `visibleCategoriesForPair` = shared ∩ pair assigned to that
category; `protectionVisibleForPair` = protectionSharing on and pair in the stored map
(legacy consent docs without either field keep the old all-active-partners visibility).
Applied on digest creation, inbox reads (digests, protection status, live sharing state,
sharing events), and outbox dispatch. `setCategoryConsent` computes `protectionChanged` from
the explicit flag (not the map), emits sharing events only when added/revoked/category or
protection visibility actually changed for the pair, scrubs digests and sharing events the
map no longer covers (`scrubInvisibleDigestCategories`, `scrubInvisibleSharingEvents`, which
also deletes the paired outbox rows), so a rule reassignment is silent and the losing partner
keeps nothing while an explicit toggle still wakes only the assigned pairs.

Collections are Admin-SDK-only per `firestore.rules`: `categoryDeviceEvents`,
`categoryDailyAggregates`, `categoryConsentAudit`, `categorySharingConsent`,
`partnerCategoryDigests`, `partnerSharingEvents`, `categoryNotifyOutbox`, `protectionStatus`
(indexes in `firestore.indexes.json`; sharing events index partnerUid+atMs).
Sharing wakes revalidate the pairing is still active at dispatch (a removed partner never
hears a post-split change); wake vocabulary mirrors the client parser:
`PARTNER_SHARING_UPDATE` carries `change` ON/OFF plus `scope` CATEGORY|PROTECTION and, for
CATEGORY, the comma-joined taxonomy ids — the partner app renders the local category label
and fetches the detail over the authenticated inbox callable. Legacy payloads without
specifics keep the generic copy.
Logic lives in `functions/category-inbox-logic.js` (20 `node --test` cases),
`functions/category-inbox.js`, and for FR-17 `functions/protection-heartbeat-logic.js`
(9 `node --test` cases) + `functions/protection-heartbeat.js`. Deployed source was proven
byte-identical to the repo by downloading each function's deployed zip from the GCS source
bucket and diffing (re-proven for the partner-pipeline deploy, 2026-12-11, and for the
share-toggle deploy, 2026-12-12: all seven category functions — `setCategoryConsent`,
`submitCategoryEvents`, `getCategoryInbox`, `deleteMyCategoryData`, `categoryNotifyTrigger`,
`categoryNotifySweep`, `categoryRetentionSweep` — whole file set identical; the new
`partnerSharingEvents` composite index (partnerUid ASC, atMs DESC) deployed and READY; the
v71 deploy re-proven the same way for `setCategoryConsent`, `getCategoryInbox` and
`categoryNotifyTrigger`).

Consent rules: sharing is independent of blocking and never implied; sensitive categories
(Adult/Betting) require the 18+ acknowledgement; revocation syncs immediately (expedited
worker) and the server authorizes every event and inbox read against its own current consent
row — a revoked category can never render in the inbox even from a cached app state.
AR-09 pair-start gate: `submitCategoryEvents` skips partners whose `startedOn` (Africa/Nairobi
date) is later than the event's utcDate — queued history from before a new partnership never
transfers to a newly linked partner. Retention: 30 days server-side; the client sweeps rows
past that window and records a count-only `queue_expired` diagnostic (never category ids).

## Protection-status heartbeat (FR-17 · §4.12/§8.15)

A separate consent flag (`protectionSharing`) on the same consent document, independent of
category sharing. With it on, the device sends state-only beats (payload key set pinned by
`ProtectionHeartbeatWireTest`: installationId, state, freshness, datasetSequence,
policyGeneration, appVersion, pairingVersion, optional challenge — never category activity,
hostnames or domains, AR-07). The server stamps its own receipt time under
`protectionStatus/{uid}` and computes the partner-visible reading on every inbox read:
`visibleProtectionStatus` returns nothing without live `protectionSharing === true`, the last
reported state within the 75-minute window, and otherwise `NO_RECENT_CHECK_IN` — silence is
never rendered as deliberate disabling. Revoking the consent deletes the status row in the
same consent transaction. The partner card is `ui/partner/CategoryReportsView.kt`
(`ProtectionCard`, strings `partner_protection_*`). Wire/logic contract:
`functions/test/protection-heartbeat-logic.test.js` (14 cases) + `ProtectionHeartbeatWireTest`.

**Partner wake on protection state change and the hub card (ADR #350, 2026-12-22; shipped v86/1.1.84).**
An accepted heartbeat now runs `decideProtectionNotification(previous, next, nowMs)`:
STOPPED announces once on the transition from another reported state (a first report ever
is baseline silent; repeated STOPPED stays silent), DEGRADED announces once per continuous
episode only after 15 minutes (`DEGRADED_NOTIFY_AFTER_MS`; continuity breaks on another
state or a gap past `NO_CHECK_IN_AFTER_MS` = 75 min); `degradedSinceMs`/`degradedNotified`
persist on `protectionStatus/{uid}`. On a notify decision `submitProtectionHeartbeat`
writes a `categoryNotifyOutbox/{randomUUID()}` row (`kind: 'protection'`, notificationId,
state, PENDING) inside the same transaction for each active pair the consent makes
protection visible to; the shared trigger/sweep dispatches it through
`dispatchProtectionEntry`, which revalidates the active pairing (else CANCELLED
`RELATION_REVOKED`) and `protectionVisibleForPair` (else CANCELLED `CONSENT_REVOKED`) before
sending the wake `{v:'1', type:'PARTNER_PROTECTION_UPDATE', id, state, pairId?}` (state is
the closed set `STOPPED`/`DEGRADED`; never names, counts or uid). Client:
`PartnerPushParser` emits `PartnerPushWake.ProtectionUpdate` (malformed id/state → Ignored,
never repaired; unusable pairId only costs routing) and `PartnerNotifications.
notifyProtectionUpdate` posts notification 2011 on the accountability-events channel with
the `partnerTag("protection-update", id)` replace tag, named unlocked text and the reports
page routing. The partner hub main page (`PartnerScreen.kt`) now reads the selected pair's
`protectionStatus` inside `reload()` (after a paired state lands, `reloadEpoch`-guarded),
clears on pair switch, re-reads at most every 60 s (`PROTECTION_REFRESH_MS`), and renders
nothing on a failed read; the same `ProtectionCard` (now `internal`) appears before the
progress group. Tests: `protection-heartbeat-logic.test.js` 14/14 (`decideProtectionNotification`
×4), `category-inbox-logic.test.js` 20/20, emulator `test:category-inbox` (STOPPED
transition writes one wake and dispatches it; repeated STOPPED silent; DEGRADED notifies once
after a continuous 15-minute episode; flapping DEGRADED/ACTIVE writes no wake), JVM
`PartnerPushParserTest` (23; `protectionUpdateWake_*` ×2) and `PartnerNotificationsTest`
(49). Deployed 2026-12-22 (`getCategoryInbox`, `categoryNotifyTrigger`, `categoryNotifySweep`,
`submitProtectionHeartbeat` — zips byte-diffed identical to the repo).

**Cause-aware DEGRADED wake and the RECOVERED close-out (ADR #355, 2026-12-24; shipped v89/1.1.87).**
The 2026-12-24 DEGRADED wake for Arsene's phone (heartbeat DEGRADED since 14:39:14 EAT,
missing capability VPN, app 1.1.85) read only "protection is limited, so some blocks may not
run" — the partner asked what changed and nothing had. The wire now carries a closed `cause`
only when the state is DEGRADED, from `PROTECTION_CAUSES` = `DNS_UPSTREAM_UNREACHABLE`,
`PRIVATE_DNS_ACTIVE`, `DNS_LOOP_DOWN`, `FILTER_DATA` (unknown/free-text dropped to null,
never a rejection). Client source: `ProtectionHeartbeatWire.causeOf(status, engine,
healthCode)` — the engine's own `EngineHealth` code when the engine is DEGRADED
(`DNS_UPSTREAM_UNREACHABLE`/`PRIVATE_DNS_ACTIVE`/`DNS_LOOP_DOWN`/`FAILED_POLICY_LOAD` →
`FILTER_DATA`), else the runtime status (`DEGRADED_PRIVATE_DNS` → `PRIVATE_DNS_ACTIVE`;
`DEGRADED_POLICY_UNAVAILABLE`/`DEGRADED_DATASET_*` → `FILTER_DATA`); `DnsSinkholeVpnService.
healthCode` moved to the companion to be readable; the worker puts `cause` in the payload
only for DEGRADED and logs `heartbeat state=… cause=… accepted=…`. Server: `validateHeartbeatInput`
normalizes the cause (`state === 'DEGRADED' && isProtectionCause(cause) ? cause : null`),
`submitProtectionHeartbeat` stores `cause` on `protectionStatus/{uid}` and on the
`categoryNotifyOutbox` row, `buildProtectionWakeData(id, state, pairId, cause)` adds
`cause` when non-empty. `decideProtectionNotification` adds `notifyState: 'RECOVERED'` when
the next beat is ACTIVE and the previous row had `degradedNotified === true` (an announced
episode ended; unannounced flaps stay silent; STOPPED in between is its own transition).
Client: `PartnerPushParser` accepts `RECOVERED` and a closed `cause` on DEGRADED only;
`PartnerNotifications.notifyProtectionUpdate(…, cause)` picks the cause-specific copy
(`partner_protection_update_text_degraded_{dns,private_dns,loop,filter_data}` + `_named`,
unknown/no cause keeps `_degraded`) and `partner_protection_update_text_recovered(_named)`;
public text stays the generic cause line without the name. Wake payload is
`{v, type, id, state, cause?, pairId?}` — never names, counts, uid or device data. Tests:
`protection-heartbeat-logic.test.js` 16/16 (cause validation + RECOVERED), emulator
`test:category-inbox` (DEGRADED cause reaches row + payload; RECOVERED once on ACTIVE),
JVM `ProtectionHeartbeatWireTest` (causeOf matrix + payload cause), `PartnerPushParserTest`
(`protectionUpdateWake_carriesTheClosedCauseOnlyForDegraded`), `PartnerNotificationsTest`
(`protectionUpdate_causeSpecificDegradedAndRecoveredCopies`).

**Check-in context, added 2026-12-13 (owner incident: "arsenes phone checked in but clearly
the protection status didnt get the memo").** The "phone has checked in again" notices ride
the liveness channels (`dms_install_state` from `submitHeartbeat` / the legacy bridge, and
`partnerDeviceLiveness` from signed contacts), while this entry only knew protection beats —
so a partner told the phone was alive could still read "No recent device check-in; protection
status is unknown" on the card. `getCategoryInbox` now also reads the subject's latest
`last_received_at_ms` / `lastAcceptedContactAtMs` (both channels, max) and returns it as an
additive `lastCheckInAtMs` (null when neither exists; only inside a consenting entry). The
state machinery is unchanged: liveness never lifts `NO_RECENT_CHECK_IN` (FR-16/AR-18), the
card just tells the complete truth — `partner_protection_checkin_only` ("Checked in %s; no
protection status has been reported yet"), `partner_protection_checkin_and_report` (both
timestamps), `partner_protection_report_only` (protection reported, no check-in on record),
with the plan's original copy kept for the no-information case. Server deploy: `getCategoryInbox`
2026-12-13; shipped in v67/1.1.65.

**Copy revised 2026-12-21 (owner report; ADR #343).** The 2026-12-20/21 "website filter is
off" gaps for Arsene traced to the app's own tunnel being down after an overnight process
restart (the 60 s settle window hides the restart snapshot; the app re-ensures the tunnel at
boot/package-replaced or on app open) — nobody switched a filter off. Owner directive: the
card, notification, Recent activity and Rules & blocks copy must say what the phone reported
and what is not running instead of "off". Revised strings: `partner_protection_active/
degraded/stopped` now lead with "The phone's last report says…"; `partner_protection_unknown`
is "No recent check-in from the phone; protection status is unknown." (owner-directed
deviation from the plan's verbatim "No recent device check-in; protection status is
unknown." — the operative clause is unchanged); `partner_permission_lost_vpn(_past)` is
"Website blocking isn't/wasn't running on their phone, so website rules aren't/weren't
enforced"; `partner_monitoring_body_limited` is "Some protection checks aren't running on
their phone, so it may miss things." No logic change; string ids and call sites unchanged.
Carried by v80/1.1.78.

**Copy and Limited-card revision 2026-12-27 (owner reports #158/#159; ADR #358).** Owner
complaints: "Status unknown" right after "checked in two minutes ago"; Asen's "protection
status off" didn't say what was off; the check-ins card showed "website blocking isn't
running" beside "5d ago" under a fresh Limited pill. Source findings: the protection
heartbeat is the website-blocking tunnel only (`ProtectionHeartbeatWire.stateOf`:
DomainIntelStatus + VpnEngineState) — the card is now titled "Website blocking" with
bodies that say the phone's last report is about website blocking; the unknown branch
strings name the two ages separately (`partner_protection_checkin_and_report`: checked in
%1$s, last website-blocking report %2$s, too old to say whether it is on;
`_checkin_only`; `_report_only`); the phone-page card is "Protection checks"
(`partner_monitoring_title`) covering app + website blocking, distinct from the phone
check-ins card (`partner_connection_title`). The Limited card no longer cites the stored
gap row (its timestamp read "5d ago" under a fresh pill): `PartnerMonitoringUi` carries
`missingCapabilities` computed in `PartnerDashboardSource.load` from the snapshot's own
`capabilities` set (missing = `MonitoringCapability.entries` minus held) with rule names
from the live rule feed via `rulesNeeding(ruleRows, missing)`; the v4 accessibility cause
is still read from the newest stored gap row for that capability; a pre-v3 sender whose
snapshot states no held set keeps `currentProtectionGap(history, held = null)` as the
fallback. Missing grants with no live rule render the effect line without rule names.
`PartnerPermissionLossReporter` now records `PERMISSIONS` / `gap_skipped_no_rules_
<capability>` when a lost grant has no live rule needing it (previously a silent skip —
the 2026-12-27 Asen incident could not show whether the alert was skipped for lack of a
rule or never evaluated). Share-toggle copy: `categories_protection_share_title` "Share
website blocking status", subtitle, Switch contentDescription reads the same title
resource, `partner_reports_protection_sharing_row` "Website blocking status", wake/event
strings likewise. Tests: `PartnerDashboardSourceTest` (`missingCapabilities_*`,
`missingCapabilities_fallBackToTheNewestGapRow_forAPreV3Sender`),
`PartnerObservationProjectionTest.lostGrantWithNoLiveRule_recordsTheSkip_andRaisesNoGap`.
Status: published in v92/1.1.90 (policy-000064, 2026-12-27).

**Fixed the never-reports status, 2026-12-14 (owner incident: an account with
`protectionSharing=true` since 12-12 and no `protectionStatus/{uid}` document — the partner
card read "Unknown; checked in 9h ago" forever).** Root cause was client-side: the worker
returned `Result.success()` before submitting whenever the pass had no override and
`DnsSinkholeVpnService.state` was not ACTIVE/DEGRADED, so a consented phone whose tunnel was
off never sent a beat (the server logic was verified deployed and sound — no beats arrived).
Fix (shipped in v68/1.1.66, 2026-12-14, policy-000041): the worker derives the wire state from
`ProtectionHeartbeatWire.stateOf(runtime.status.value, DnsSinkholeVpnService.state)` and
beats on schedule while consented, reporting the truthful STOPPED/DEGRADED state instead of
silence; the VPN service enqueues an immediate beat on every engine state change
(`evaluateHealth`) and on `fail()`. Unit proof:
`ProtectionHeartbeatWireTest.stateOf_joinsRuntimeStatusWithTheLiveEngineState`; device proof
on the X6532 after the in-app v67 → v68 update: logcat
`MyExodusProtectionHeartbeat: heartbeat state=ACTIVE accepted=true` (2026-12-14 16:44:45).
The STOPPED beat was not exercised on device (needs the live site rules removed or VPN
consent revoked); the status × engine matrix test pins it.

## Privacy invariants (AR-07 and the plan's §10.3)

- No hostname, URL, IP, SNI, DNS packet or domain HMAC ever leaves the device. The wire event
  carries categoryId, taxonomy/schema versions, utcDate, counts, timestamps, policy/dataset
  generations, appVersion. Verified by the payload shape (`CategoryInboxClient.wireEvent`) and
  the backend sources (grep: no host/domain fields).
- FCM payloads never carry category names, counts or subject names. Digest wakes are a
  generic marker plus the routing `pairId` (`{v,type,id,pairId}`); sharing wakes carry
  taxonomy ids and the routing `pairId`, and the receiving app renders the label locally.
  Owner report 2026-12-19: the digest notification names the partner in the unlocked copy
  (local pairing label, the D16 pattern) and both digest and sharing-update taps switch the
  app to that pair's reports page; the digest lockscreen copy stays generic.
  Owner override 2026-12-12: the share-toggle notification may show that label on the lock
  screen ("Adult content sharing turned on"); the inbox callable remains the only place
  counts and detail are returned.
  Protection-state wakes (ADR #350) carry only `{v, type, id, state, pairId?}` — `state` is
  the closed set STOPPED/DEGRADED, `id` an opaque outbox-generated id; the client renders
  the named copy from its local pairing label and public text stays generic.
- Every partner-visible row is labelled device-reported — schema-v2 days count distinct
  blocked websites, legacy schema-1 days keep "blocked DNS requests", never intent.
- Diagnostics are a closed vocabulary (`DiagnosticsRecorder`), sanitized, 30-day local ledger;
  no category values in `domain_intel` diagnostics (counts and codes only).

## Status truthfulness (FR-16) incl. the live Private DNS fix

`DomainIntelStatus`: STARTING / OFF / ACTIVE_UDP_DNS_ONLY / DEGRADED_PRIVATE_DNS /
DEGRADED_STALE_DATASET / DEGRADED_DATASET_MISSING / DEGRADED_DATASET_INVALID /
DEGRADED_POLICY_UNAVAILABLE. Strict Private DNS (`private_dns_mode=hostname`) never disables or
downgrades anything; it is surfaced as "On, but Private DNS bypasses it".

**Found on the physical device 2026-12-11:** the mode was read only at start, so switching
Private DNS while the tunnel stayed up left a stale "On for plain DNS only". Fix (v58+): a
`ContentObserver` on `Settings.Global "private_dns_mode"` registered in `startSinkhole`,
unregistered in `onDestroy`, re-runs `detectPrivateDns()` + `evaluateHealth()` +
`domainIntel.requestRebuild()`. Proven live on the device in both directions with no app or
tunnel restart.

**Strict means a hostname only (ADR #348, 2026-12-22; v84+):** the engine-health
`PRIVATE_DNS_ACTIVE` signal (`DnsSinkholeVpnService.evaluateHealth`, `EngineHealth.strictPrivateDns`)
treats opportunistic ("Automatic") as non-strict, matching FR-04/D-34/§8.8 and the device
probe on the X6532: opportunistic left the sinkhole mapping working, only a hostname specifier
bypassed it. Before this, a user on Automatic was told "Limited" and the partner saw DEGRADED
while category filtering was in fact active.

**User-facing remedy (ADR #348, v84+):** when `DEGRADED_PRIVATE_DNS` is active the Category
blocking status card shows written instructions (Private DNS is set to a hostname, where to
find it, choose Off or Automatic) plus an "Open settings" button; the Rules engine banner
shows the same wording with the same button. The button opens the closest system screen via
`ProtectionChecks.privateDnsSettingsIntents()` — OEM-private-dns component, then
`ACTION_AIRPLANE_MODE_SETTINGS`, then `ACTION_WIRELESS_SETTINGS`, then `ACTION_SETTINGS` —
because Android exposes no public Private DNS settings action and the screen's location
varies per OEM. Stock AOSP 14 resolves both actions to Settings$NetworkDashboardActivity
(Network & internet, which holds Private DNS); on the X6532 (XOS) there is no Private DNS
activity at all — the mode dialog opens inside More Connections
(Settings$ConnectedDeviceDashboardActivity), which `ACTION_AIRPLANE_MODE_SETTINGS` resolves
to, while `ACTION_WIRELESS_SETTINGS` lands on a NetworkDashboardActivity with no Private DNS
row. The instruction copy names Network & internet, Connections, or More Connections (plus
Settings search). The app never writes the setting.

## Performance (plan §11 budgets) — measured on the reference physical device

Budget: warm P95 ≤ 10 ms, P99 ≤ 50 ms, cold first query < 200 ms (lowest-memory physical
device). Release build, release-signed instrumentation, fixture dataset (8 rows); numbers are
the shipping v59 run (v58 measured p50 355 / p95 611 / p99 904 / cold 880):

| Metric | Measured (µs) | Budget |
|---|---|---|
| warm P50 (n=1000, full path) | 383 | — |
| warm P95 | 930 | 10,000 |
| warm P99 | 1,426 | 50,000 |
| warm max | 7,183 | — |
| cold first query (open + lookup) | 806 | 200,000 |

Device: INFINIX X6532, SoC MT6769, Android 14 (API 34), armeabi-v7a, 3,721 MiB RAM. PSS during
the run 125 MB (v59). `shortcut:` the "cold" span starts after the fixture file copy, so the page
cache is warm; process-cold page-cache state cannot be forced without root — the number that
matters (first query after policy load in a live process) is what is measured. Re-run:
`DomainDatasetDeviceBenchmarkTest` (androidTest; same-cert instrumentation of the release build).

## Deviations from the plan (recorded, with the owner's direction)

1. **Residency: Firebase us-central1/Firestore instead of the Kenya-resident backend.**
   Owner override, 2026-12-11: "no its okay use Firebase us-central1/Firestore no forbiding
   anything right?" This knowingly overrides plan §13.2/§17 (no Firestore as a second
   persistence layer; Kenya residency) for V1. The privacy properties above still hold.
2. **New functions in us-central1** despite §13.2's "do not add a new function solely for this
   feature" — the owner authorized deployment of what the feature needs ("at the end of it all
   u have permission to deploy what needs deploying"). Eight functions deployed and
   currency-proven 2026-12-11 (every deployed zip re-downloaded and byte-diffed identical to
   the repo sources, whole file set; `submitProtectionHeartbeat` deployed 2026-12-11T13:51:47Z;
   `submitCategoryEvents` redeployed after the FR-17 handler changes). The v62 policy sequence
   is 34: `policy-000033` was created first with a misnamed manifest asset (``update-manifest-v62.json``)
   and immutable releases prevented an asset fix; `policy-000034` carries the correctly named
   envelope and all four dataset metadata assets and is latest. Sequence 33 was never served as
   ``update-manifest.json`` to any client.
3. **Signed updater / kill switch: SHIPPED (was the deviation).** Production feeds, ETL and
   compiler run in `tools/domain-dataset/` (IPFire + Bon-Appetit adapters with licence
   pinning, PSL/shared-hosting/critical-infrastructure controls, the §8.4 fail conditions);
   the compiled `domain_dataset_2.db` ships as the bundled snapshot AND as release asset
   `dataset-v2`. `sign-metadata.mjs` signs and publishes the four metadata envelopes into the
   latest policy release; its `check` mode verifies the exact live bytes end-to-end. Client
   fetch/verify/activate/kill-switch/backoff/TIME_UNTRUSTED ship as described above, with
   `DatasetChainTest`/`DatasetMetadataTest`/`DatasetRedirectTest` covering binding, rollback,
   expiry, schema/app gates, threshold and hop-policy rules. Live device proof on the
   emulator 2026-12-11 (see status header). A stale/expired dataset degrades status
   visibility only; enforcement of the already-activated data continues, per plan.
4. **Clock edge:** a device clock set backwards across a UTC boundary can leave a day's row
   open (DAY_NOT_CLOSED) or produce an INVALID verdict at the server for a row whose times
   disagree; INVALID is terminal client-side (no retry can change it) — recorded, accepted.
5. **Partner digest/inbox render on a real partner handset** was not reachable before the next
   UTC day close (2026-12-12 00:00Z) and requires a partner device; the handler output, the
   two-AVD rig (new partnership → ≥3 blocks → partner notified), and the emulator E2E cover
   the path. On 2026-12-11 the full partner scenario matrix ran on the two-AVD LOCAL RIG with
   server-truth dumps (consent gate, accepted heartbeat, protection card, digest numbers 4 and
   3, revocation scrub, AR-09 both directions, no-partner leg). Physical-partner-handset FCM
   and the pub/sub sweep stay BLOCKED-with-reason, tracked in the evidence doc, never claimed
   as device-tested on hardware.
6. **Rollout:** release ships DOMAIN_USAGE_MODE=OFF (usage metering); category blocking ships
   available with every category default-off, matching the plan's §13.4 step 3.

## Monitoring / where to look

- On-device: Diagnostics ledger (`DiagnosticsRecorder`), area `DOMAIN_INTEL`/`VPN`; support
  export via Settings → support report. Closed codes include dataset install/hash failures,
  `queue_expired` (count only), policy publish, and VPN health transitions.
- Firestore (owner console): `categoryDeviceEvents` (per-event verdicts), `categoryConsentAudit`
  (real consent changes with added/removed/shared/ageVerified), `partnerCategoryDigests`
  (generated digests), `categoryNotifyOutbox` (status/attempts — the FCM retry backlog).
- FCM failures surface as outbox rows with incremented attempts; digests are server-authored,
  so a phone-side failure never fabricates partner visibility.
- Crashlytics: the sync worker and DNS paths log exception CLASS names only (AR-07).
