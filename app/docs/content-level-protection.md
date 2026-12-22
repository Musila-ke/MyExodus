# Content-Level Image & GIF Protection — foundation and go/no-go record

Source plan: `app/plans/content-level-image-gif-protection-engine-implementation-plan.md`
(owner-provided 2026-12-18). Owner direction: build the pure-logic, device-independent
pieces now; **keep the visual classifier disabled**; emulator testing sanctioned; do not
break existing protection; reports must count **logical viewing attempts**, not raw
request/frame counts.

## Status (2026-12-18)

**Network SafeSearch tier is WIRED (plan FR-02 / §8.3) behind the user's explicit Adult
category opt-in; everything else stays foundation-only. Stage 0 has not been run, so the
visual capture, overlay, model, and accountability paths are NOT implemented and the
classifier stays disabled per plan §7 ("Do not begin the production capture/enforcement
implementation until Stage 0 has produced a written go/no-go").**

The §3.1 repository reconnaissance map and the §8.1 Stage 0 written decision (**NO-GO** —
Stage 0 not yet executable) are recorded in the two sections below.

### What is wired (2026-12-18, v76/1.1.74; YouTube Strict switch added 2026-12-21, v83/1.1.81)

- **Gate:** `DomainIntelRuntime.safeSearchActive` = `snapshot?.isCategoryEnabled(ADULT) == true`
  — active only while the user's explicit Adult category opt-in is on (an existing snapshot is
  required; until the first snapshot loads, queries forward unchanged). Owner directive
  2026-12-21 (ADR #346): inside that gate the YouTube Strict provider has its own default-on
  **Restrict YouTube** switch — `SafeSearchSettings` (`safe_search_settings/youtube_restricted`,
  absent = true) exposed as `DomainIntelRuntime.youtubeRestricted`; off leaves the other four
  providers enforced. The switch row lives on the Adult category card (only while Adult is on).
- **Hook:** `DnsSinkholeVpnService.handleDns` — after the policy blocklist and engine shape, a
  mapped exact-QNAME `A/AAAA` query is **chased**, `CNAME` gets a synthesized CNAME, and
  `SVCB(64)/HTTPS(65)` gets NODATA (NODATA hides the type-65 address hints). The blocklist stays
  authoritative; unmapped names and other QTYPEs fall through byte-for-byte unchanged. Both
  controller calls receive `domainIntel.youtubeRestricted`.
- **Chase (why):** Bionic's `getaddrinfo` never follows a CNAME-only reply (`getanswer()` sets
  `canonname`, no target re-query → `h_errno=NO_RECOVERY` → `EAI_FAIL`; Chrome showed
  `DNS_PROBE_FINISHED_NXDOMAIN` for mapped names on the first wiring). So A/AAAA is resolved
  through the existing pending/retry machinery under a fresh txid against the canonical target,
  then `DnsMessages.buildSafeSearchChase` composes the reply for the client's original query:
  question echoed verbatim, CNAME to the canonical target, followed by the upstream's real
  CNAME/A/AAAA records (owner/rdata re-encoded uncompressed), every TTL clamped ≤60 s, at most
  8 relayed records / 512 bytes, EDNS OPT echoed (DO preserved). **No address is synthesized or
  pinned** — relayed records are the upstream's own. Upstream error RCODE relays with an empty
  answer; exhaustion answers SERVFAIL for the original query (existing path). The chase skips
  `engine.onDnsResponse` and the category CNAME filter (the client query already passed the
  blocklist/engine/SafeSearch gate).
- **Ledger (§14.1):** `vpn: safesearch_on (udp53_only)` / `safesearch_off` on transition;
  `vpn: safesearch_hit (<provider>_cname|nodata_udp53)` once per provider+kind per process —
  provider token only, never the queried hostname.
- **Support report device proof (X6532, 2026-12-18, v75; Yandex manifest extension v76):** after install the ledger showed
  `safesearch_on (udp53_only)` at 22:27:14 and hits for `google_search_cname_udp53`,
  `bing_search_cname_udp53`, `duckduckgo_cname_udp53`, `youtube_strict_cname_udp53` (A/AAAA
  chase) and `google_search_nodata_udp53`, `bing_search_nodata_udp53`,
  `duckduckgo_nodata_udp53`, `youtube_strict_nodata_udp53` (type 65). Ping: `www.google.com →
  forcesafesearch.google.com (216.239.38.120)`, `www.bing.com → ax-0007.ax-msedge.net
  (150.171.27.16)`, `duckduckgo.com → safe.duckduckgo.com (20.207.72.188)`, all five YouTube
  hostnames → `restrict.youtube.com`; `youtu.be` and `google.com` excluded/unchanged;
  `example.com` unchanged.
- **Browser device proof (Chrome, v75/v76):** Google search "nude pics" → "SafeSearch is locked to
  filter by your network or device", zero results; Bing → strict-SafeSearch country notice,
  zero results; DuckDuckGo → "No results found"; YouTube → Restricted-Mode results only
  (non-explicit art videos); **Yandex Images (owner-reported gap, v76)**: "nude pics" and
  "porn" → "No matching results.", normal query "cats" loads image results (ping: yandex.com,
  yandex.ru, www.yandex.com → `familysearch.yandex.ru (213.180.193.56)`). Normal search
  ("nairobi weather") loaded instantly and rendered — no over-blocking. Honest gaps
  observed/documented: explicit performer-name image search returns Google-SafeSearch-allowed
  clothed/suggestive photos (SafeSearch's own filter, not ours); Yandex was unfiltered before
  the owner-directed manifest extension of 2026-12-18 (below); Private DNS (DoT) was off on the
  phone but turning it on, Chrome Secure DNS, VPN/proxy or direct IP bypass port-53 DNS; TCP/53
  is relayed without DNS parsing (no `DNS_TCP53_UNSUPPORTED` ledger row yet).
- **YouTube Strict switch device proof (X6532, 2026-12-21, release v82 — identical toggle code;
  v83 adds only ADR #347):** default ON — all five YouTube hostnames → `restrict.youtube.com`
  with the other four providers still mapped; switched OFF via the Adult card
  (`uiautomator dump` checked=false) — after the resolver cache expired all five resolved
  normally while the other providers stayed mapped, and the YouTube app watch screen showed the
  "Comments 2.4M" row (unrestricted); switched back ON (checked=true) — mapping returned after
  the real-answer cache expired (~23:13:10), and after `am force-stop
  com.google.android.youtube` the watch screen showed no comments row (the "Ask" bar in its
  place) → restricted. Left ON (default). Honest limit of the switch: real upstream answers
  (when off) cache with their own TTLs, so re-enabling can take ~3 min to take effect.

What shipped in the foundation step (pure logic + unit tests):

| Module | File | Implements | Tests |
|---|---|---|---|
| Capability state | `contentprotection/ProtectionCapabilityState.kt` | Plan §4.1 I / §8.2: six independent component states (network, accessibility, capture, classifier, overlay, delivery), deterministic aggregate reducer with the plan precedence `PERMISSION_REQUIRED > UNAVAILABLE > DEGRADED > NETWORK_ONLY/VISUAL_ONLY > CONFIGURED_BEST_EFFORT` (`ProtectionCapabilityState.kt:57-92`), component reason tokens (`UNSUPPORTED_API`, `STRICT_PRIVATE_DNS_CONFLICT`, `DNS_TCP53_UNSUPPORTED`, `PRIVATE_DNS_UNOBSERVABLE`, `PARTIAL_ANIMATION`, `UNINSPECTABLE` — never aggregate values; `PARTIAL_ANIMATION` is coverage only and does not degrade), `privateDnsState()` (`:17-27`: API 26–27 `UNOBSERVABLE`, API 28+ `OFF`/`AUTOMATIC`/`STRICT`), separate `dnsRulesInstalled`/`dnsTrafficObserved` flags | `ProtectionCapabilityStateTest` 14/14 |
| SafeSearch manifest | `contentprotection/SafeSearchManifest.kt` | Plan §8.3 v1 manifest: 14 exact-QNAME mappings across 5 providers (Google Search incl. `www.google.co.ke`, Bing Search, Edge sidebar, DuckDuckGo, **Yandex Search** — owner-directed extension 2026-12-18, YouTube Strict's 5 hostnames) → canonical targets; exact lookup only, no suffix/wildcard matching (`:53`); YouTube's 5 documented exclusions (`:46-48`); `SCHEMA_VERSION=1`; per-entry documentation URL + `verifiedOn` | `SafeSearchManifestTest` 5/5 |
| Detection cooldown | `contentprotection/DetectionCooldown.kt` | Plan §8.9 / §12.1: sliding-cooldown dedupe keyed by `DetectionKey(packageName, windowId, categoryId)` (`:24` — no region coordinates or frame number), window measured from the last emitted observation (no fixed-bucket boundary duplicates), bounded map (expired entries pruned), backwards clock cannot unlock an emit | `DetectionCooldownTest` 10/10 |
| DNS synthesis builders | `vpn/DnsMessages.kt` | Plan §8.3: `buildCname` — question echoed verbatim, RCODE=0, one CNAME RR to the manifest target (never synthesized A/AAAA), TTL clamped to `MAX_SYNTHETIC_TTL_SECONDS = 60`; `buildNoData` — SVCB(64)/HTTPS(65) NODATA with negative-cache SOA, TTL+MINIMUM clamped to 60; `buildSafeSearchChase` (2026-12-18) — CNAME + relayed upstream CNAME/A/AAAA, TTLs ≤60, ≤8 records, ≤512 B; both echo an option-less EDNS OPT (DO preserved) when the request carried EDNS; `buildCategoryNxDomain` refactored onto the same header/OPT helpers with byte-identical output | `DnsSafeSearchBuildersTest` 19/19 + existing `DnsMessagesTest` 6/6 |
| SafeSearch controller | `contentprotection/NetworkSafeSearchController.kt` | Plan §8.3: `chaseMapping(query, enabled, youtubeRestricted = true)` → A/AAAA mapped entries (chase path); `answer(query, packet, offset, enabled, youtubeRestricted = true)` → CNAME query synthesized CNAME, SVCB(64)/HTTPS(65) NODATA; `lookupEnabled()` drops `youtube_strict` entries when the switch is off (ADR #346); exact IN-class manifest lookup only; other QTYPEs/classes null | `NetworkSafeSearchControllerTest` 14/14 |
| YouTube Strict switch | `contentprotection/SafeSearchSettings.kt`, `ui/settings/CategorySettingsScreen.kt` | Owner directive 2026-12-21 (ADR #346): `youtube_restricted` default true, persisted app-private; "Restrict YouTube" row on the Adult card (contentDescription "Restrict YouTube"); off leaves Google/Bing/DuckDuckGo/Yandex mapped | `SafeSearchSettingsTest` 3/3 |
| SafeSearch gate | `domainintel/DomainPolicySnapshot.kt`, `domainintel/DomainIntelRuntime.kt` | `isCategoryEnabled(id)` exact membership; `safeSearchActive = snapshot?.isCategoryEnabled(ADULT) == true` | `DomainPolicySnapshotTest` 2/2 |

Manifest provenance (provider pages re-verified 2026-12-18 via live fetch):

- Google Search — https://support.google.com/websearch/answer/186669 ("CNAME for
  `forcesafesearch.google.com`"; country/region domains enumerated explicitly)
- Bing Search + Edge sidebar — https://support.microsoft.com/en-us/bing/blocking-explicit-content-with-safesearch
  (`www.bing.com` and `edgeservices.bing.com` → `strict.bing.com`; page warns not to block
  the Bing IP)
- DuckDuckGo — https://duckduckgo.com/duckduckgo-help-pages/features/safe-search/
  ("Set the DNS entry for `duckduckgo.com` to the `safe.duckduckgo.com` CNAME")
- Yandex Search — https://yandex.com/support/search/en/schoolsearch (documents the family
  search as a hosts-file pin `213.180.193.56 yandex.ru`; that IP's PTR/A name is
  `familysearch.yandex.ru`, which the normal upstream chase resolves — same no-pinned-IP
  shape as every other entry; adult filter page:
  https://www.yandex.com/support/search/en/additional-features/adult-filter.html documents
  Family mode in settings and Yandex DNS, not a CNAME)
- YouTube Strict — https://knowledge.workspace.google.com/admin/youtube/control-youtube-content-available-to-users
  (five hostnames → `restrict.youtube.com`; do-not-CNAME list: `youtube.com`, `s.ytimg.com`,
  `youtu.be`, `googleapis.com`, `youtubeeducation.com`)

MANIFEST LIMITS (honest): the Google country/region hostname list carries only what the
plan table enumerates (`www.google.com`, `www.google.co.ke`) — the complete list is OQ #15
(owner); Yandex covers `yandex.ru`/`yandex.com` and their `www.` forms only — regional
domains (`yandex.kz`, `yandex.by`, `yandex.ua`, `yandex.com.tr`) and the Yandex Images host
`images.yandex.com` are not mapped because Yandex documents no CNAME for them; the
manifest is wired for UDP/53 only (TCP/53 still relays byte-for-byte, no DNS
parse → no `DNS_TCP53_UNSUPPORTED` ledger row yet); Private DNS strict detection reads
`Settings.Global.private_dns_mode` in the existing health path, not the upstream-network
`LinkProperties` predicate described in FR-04 (the state vocabulary exists in
`ProtectionCapabilityState` only). Strict means `private_dns_mode=hostname` only (ADR #348,
v84+): `EngineHealth.strictPrivateDns` treats opportunistic ("Automatic") as non-strict —
device-proven on the X6532 that opportunistic left the sinkhole mapping working — matching
`ProtectionCapabilityState.privateDnsState()` (`OFF`/`AUTOMATIC`/`STRICT`).

## Attempt-count reporting contract (owner mandate 2026-12-18)

Reports must show a **logical count of adult-content image/GIF viewing attempts**, never
raw request/frame counts (the 12–14 Dec Adult digests showed `518` requests from one
browsing session and alarmed the partner). Implementation shape: every `shouldEmit` true
from `DetectionCooldown` is one logical attempt for its package/window/category; repeated
detections inside the cooldown window are suppressed and do not increment any counter.
No report UI or digest field is wired yet — that lands only after the Stage 0 go/no-go.

## Repository reconnaissance map (plan §3.1, inspected 2026-12-18)

All names are the repository's actual names; line refs are against the tree at this commit.
No file was renamed or reorganized for this map.

1. **VPN entry point, DNS path, network callbacks.** `vpn/DnsSinkholeVpnService.kt`:
   class L111; `onStartCommand` L240; `establish` L296-305 (`addAddress` TUN_V4 /32 + TUN_V6
   /128, default routes `0.0.0.0/0` and `::/0`, `addDnsServer` DNS_V4/DNS_V6); protected DNS
   sockets L310-311; TUN read loop ~L437; dispatch L463-467 (PROTO_UDP / PROTO_TCP); `handleUdp`
   L488; `handleDns` L495; `sendPending` L602; DNS parse/build in `vpn/DnsMessages.kt`
   (`parseQuery`, `buildQuery`, `buildCategoryNxDomain`, new `buildCname` L226, `buildNoData`
   L259). UDP per-5-tuple flows ~L781-799; `udpReceiveLoop` L856. TCP: `handleTcp` L869 —
   TCP/53 and TCP/853 ride the byte-for-byte transparent relay (`relayLoop` L1030) with **no
   TCP-DNS parsing** (comment L103); `sweepLoop` L1138; `onDestroy` L1171. NetworkCallback
   registrations elsewhere: `domainusage/PrivateDnsMonitor.kt` L31-34 (NetworkRequest INTERNET
   + NOT_VPN, registered L64-65), `ui/partner/PartnerScreen.kt:3360-3369`,
   `MyExodusApp.kt:579-586`.
2. **Actual upstream networks, socket protection, LinkProperties difference.** Upstream DNS
   candidates come from `ConnectivityManager.allNetworks` filtered by NET_CAPABILITY_INTERNET,
   VPN transport skipped, `lp.dnsServers`, `hasGlobalV6Path` — `networkDns` L629-649 (no
   `LinkProperties` of the VPN's own network is used as upstream). Outbound sockets are bound
   with `protect(socket)` L963 (per UDP flow L799). Private DNS mode is read from
   `Settings.Global` `private_dns_mode` via a ContentObserver (fields L165-166, observer
   L231-232, registered L268-272, read L425-429; API < 28 → `unsupported(<28)`), **not** from
   `LinkProperties`; `evaluateHealth` L399-420. `domainusage/PrivateDnsMonitor.kt` separately
   reads `LinkProperties.isPrivateDnsActive && privateDnsServerName != null` per non-VPN
   network L37-43 and keeps an any-strict flag.
3. **AccessibilityService declaration and lifecycle.** Manifest L301-317: exported=false,
   `isAccessibilityTool=false`, BIND_ACCESSIBILITY_SERVICE, meta-data targetApi 31.
   `res/xml/accessibility_service_config.xml`: accessibilityEventTypes
   `typeWindowStateChanged|typeWindowContentChanged`; notificationTimeout=0;
   canRetrieveWindowContent=true; accessibilityFlags `flagRetrieveInteractiveWindows`;
   **no** `packageNames` filter; **no** `canTakeScreenshot`. `blocking/BlockerAccessibilityService.kt`:
   class L63; `onServiceConnected` L139; `onAccessibilityEvent` L190 (`windowFor(event.windowId)`
   only for TYPE_WINDOW_STATE_CHANGED, content-changed uses event displayId); `windowFor`
   L1363; `windowsOnAllDisplays` L1370; `onInterrupt` L383; `onDestroy` L385. No
   `takeScreenshot` call exists anywhere in the app.
4. **Overlay.** `blocking/OverlayController.kt`: class L43; one reused per-display window,
   TYPE_ACCESSIBILITY_OVERLAY, touch-consuming, never FLAG_NOT_TOUCHABLE (comment L29-41);
   `show` L98 (generation-gated); `refreshBounds` L140; `hide` L187; `hideAll` L196;
   `displayBounds` L204; `detachAll` L302; `showDialog` L315; window flags L388-412 (`setType`
   TYPE_ACCESSIBILITY_OVERLAY L412); `applyBounds` L419-424; OEM touch-passthrough exception
   map L580-591 and L642 (Transsion XOS uses bare addView; stock uses a Dialog subclass).
5. **Room entities, DAOs, migrations, SQLCipher.** Room 3 (`androidx.room3`).
   `data/db/AppRulesStore.kt`: `@Database` L83, `version = 37`, `exportSchema = true` (L127-128),
   abstract class L130. `data/db/AppRulesStoreFactory.kt`: Room builder + SQLCipher driver;
   raw-SQL migrations incl. `device_liveness` table L1304, drop L1345. SQLCipher: raw-key
   passphrase (`x'<hex>'`, Keystore-wrapped DEK) — `ActivityLogStore.kt` L14-18;
   `KeyFetchingSQLCipherDriver.kt`, `KeystoreWrappedDekManager.kt`, `SqlCipherVaultKeys.kt`,
   `RecoveryManager.kt`. Entities live in `data/db/entity/` (36 files) and DAOs in
   `data/db/dao/` (26 files). Partner event outbox is the Room entity `PendingPartnerEvent`
   (`pending_partner_events`, `ServiceOutboxEntities.kt` L46-71). A separate
   `accountability/state/AccountabilityDatabase.kt` holds the legacy chain (ChainEvent, Outbox,
   ProcessedEvent, SessionKeyManager).
6. **Model/runtime dependencies and process ownership.** `app/build.gradle.kts` /
   `app/gradle.lockfile` contain **no** LiteRT / TFLite / PyTorch / ONNX / ML Kit / camera
   dependency — the classifier runtime would be a new dependency (Stage 0 item 9). All
   components share the single app process (item 7).
7. **`android:process` values.** None: `AndroidManifest.xml` contains no `android:process`
   attribute, so `DnsSinkholeVpnService` (manifest ~L253-262), `BlockerAccessibilityService`
   (L301-317), `EnforcementForegroundService` (specialUse FGS subtype
   "app_blocking_and_daily_usage_limit_enforcement"), `PartnerMessagingService` and every
   receiver run in the default process. The plan-mandated `:visual_ml` process does **not**
   exist.
8. **Friction, allowlist, override, partner approval.** Friction: per-rule recovery timer in
   `blocking/recovery/RecoveryStateStore.kt` (class L16; `frictionSeconds` L26; `startRecovery`
   L43-50 writes wall + elapsed-realtime deadlines; DEFAULT_FRICTION_SECONDS=60 L66;
   DEFAULT_OVERRIDE_COOLDOWN_SECONDS=600 L67; MIN 60 L69; MAX 24h L70); UI
   `ui/recovery/FrictionTimerScreen.kt`. Partner approval: `accountability/approval/ApprovalFlow.kt`
   (class L29; `requestApproval` L58; `respond` L100; `onRequestAppended` L150; `applyResponse`
   L192; `expireDue` L223; `consume` L229; entity `accountability/state/ApprovalRequest.kt`).
   Emergency exclusions: `blocking/EmergencyExclusionManager.kt` L29, `isProtected` L76,
   `isProtectedWindowType` L104 (protected system packages, not a user allowlist). There is
   **no package allowlist** on the accessibility service — browser discovery replaced it
   (comments `BlockerAccessibilityService.kt` L363, `BrowserUrlScanner.kt` L14,
   `AccessibilityEventNormalizer.kt` L8). Partner rule-change approvals:
   `accountability/rulecontrol/PartnerRuleChangeProjection.kt` L53 (kind
   RULE_CHANGE_ATTEMPT, produced by `PartnerEventProducer.kt` L103).
9. **E2EE event schema, encrypted vs readable fields, outbox, retry, dedup, who decrypts.**
   - Outbox row: `PendingPartnerEvent` (`ServiceOutboxEntities.kt` L46-71) — event_id PK,
     installation_id, owner_uid, sequence (unique per installation), schema_version, kind,
     safe_metadata_json, recipient_envelopes_blob, temporary_local_ciphertext,
     device_occurred_at_ms, elapsed_realtime_at_capture_ms, signed_envelope, signing_signature,
     signing_key_id, status, recipient_key_revision, attempted_wire_digest, wire_outcome,
     attempts, next_attempt_at_ms, lease_until_ms, last_error_code, created_local_at_ms,
     acked_server_at_ms, terminal_at_ms, recipient_pair_id. Statuses PENDING / LEASED /
     WAITING_FOR_RECIPIENT_KEY / ACKED / OWNER_AUTH_REQUIRED / REENROLL_REQUIRED /
     PERMANENT_REJECTED; ACKED retention 7 days (L108).
   - `ServiceEventOutbox.kt`: class L21; `enqueue` L89; `claimDue` L185 (lease);
     `recordSignature` L208; `scheduleRetry` L215; `permanentReject` L225; `acknowledge`
     L256; `cleanupAcked` L280; `health` L287.
   - Protocol: `PartnerEventProtocol.kt` — `PartnerEventKind` L9-18: BLOCK_ATTEMPT, CHECK_IN,
     RULE_CHANGE_ATTEMPT, ACCOUNTABILITY_UPDATE, MONITORING_UPDATE; envelope `RecipientEnvelopeV1`
     L69; `PartnerEventV1` L77; `digest` L180; `deterministicEventId` L306; `validate` L185;
     readable metadata is range-checked per kind by `metadataIssue` L224.
   - Encryption: `ExistingE2eeRecipientEncryptor.kt` `encryptForAll` L51, AAD
     `PartnerEventEnvelopeAad` L13-14 (eventId, senderInstallationId, senderOwnerUid, kind,
     recipientKeyId); local at-rest `ServicePayloadProtector.kt` (interface L16,
     KeystoreServicePayloadProtector L29); `accountability/crypto/EventCipher.kt` AES-GCM with
     the pair CEK derived from the enrollment record.
   - **Who decrypts:** the recipient partner **device** — `PartnerMailboxDecryptor.kt` L14-20
     opens a mailbox document with the pair agreement key; the mailbox/server holds only the
     opaque ciphertext envelopes plus the readable routing envelope (kind, eventId,
     senderInstallationId, senderOwnerUid, recipientKeyId, pairId — read at L21-28 of the
     decryptor). Server cannot decrypt the payload.
   - Idempotency: `deterministicEventId` L306; wire outcomes include WIRE_ALREADY_ACCEPTED;
     receiver-side processed-event tracking (`state/ProcessedEvent.kt`) and
     `delivery/PartnerMailboxReceiver.kt` L125.
10. **Streak reset/violation semantics and authoritative event.** `streaks/HabitRepository.kt`:
    class L111; `logRelapse` L371; `RelapseResult` L256-271 (RolledOver,
    RejectedBeforeStreakStart, DuplicateIgnored, NoActiveStreak, StoreUnavailable);
    `relapseOnce` L917; `evaluate` L749; `evaluateDueStreaks` L768; milestone stamping L888.
    Callers: `ui/AppShell.kt` L601/L724, `ui/streaks/StreaksViewModel.kt` L347-358, widget.
    The authoritative shared event is `PartnerEventKind.ACCOUNTABILITY_UPDATE`, produced by
    `accountability/sync/PartnerSyncCoordinator.kt` L544/L574/L608 and
    `ui/settings/AccountViewModel.kt` L295; the partner-side projection is
    `delivery/PartnerObservationProjection.kt` `onDelivered` L54 / `onAccountabilityUpdate`
    L73. Legacy chain event creation: `accountability/EventCreator.kt` L30.
11. **Heartbeat cadence, missed check-in, Doze, recovery notification.** Partner heartbeat:
    `accountability/monitoring/PartnerHeartbeatClient.kt` — MIN_INTERVAL_MILLIS = 15 min
    (L220), JITTER_MAX_MILLIS = 2 min (L223), STANDBY_INTERVAL_MILLIS = 6 h (L226), cadence
    enforced L115, standby read L195; persisted in `data/db/entity/PartnerMonitoringCheckin.kt`
    L13-19. Domain-intel protection heartbeat: `domainintel/ProtectionHeartbeat.kt` periodic
    30 min L164 (unique work L169, WORK_NAME L104), worker `ProtectionHeartbeatWorker.kt`
    L30/PASS_TIMEOUT_MS 60 s L103. Server-side missed check-in:
    `device_liveness_alerts_v1_enabled` (Firestore `config/features`, **absent = OFF**;
    `app/docs/partner-delivery-runbooks.md` L13, L111 — evaluated every 5 min only while true;
    probe threshold 90 min stale contact, 20 min probe response window, partner-alert grace
    240 min / 360 min in sleep windows; `functions/device-contact.js` returns
    `LIVENESS_V1_OFF` when off). Recovery notification: availability alerts
    ENFORCEMENT_DEGRADED / ENFORCEMENT_RESTORED over the E2EE partner push path
    (`partner-delivery-phase-log.md` AC15).
12. **Feature flags, remote kill-switch auth/signing, rollback.** Domain intel: signed
    `KillSwitch` in the dataset metadata (`domainintel/DatasetMetadata.kt` L93, parsed
    L292-326); state persisted in `DatasetUpdateState.kt` §8.11 L52/L115-117; applied in
    `DatasetUpdater.kt` L126-138 (kill on active sequence stops enforcement now; on target
    sequence blocks activation) and `DomainIntelRuntime.kt` L220-225. Update channel: signed
    envelope `update/UpdateConfig.kt` MANIFEST_FORMAT "myexodus-update-envelope-v1" L12,
    MANIFEST_KEY_ID "primary-v1" L13, CHANNEL "stable" L14, MANIFEST_PUBLIC_KEY_BASE64 L21;
    `UpdateChecker.fetchPolicy` L125 → `verifyPolicyEnvelope` L131; APK signature
    `ApkVerifier.kt` L15-32. Rollback: bad release = signed HALT + fix-forward higher
    versionCode (Android refuses downgrade). No Firebase Remote Config usage exists
    (grep: no RemoteConfig).
13. **Logging, crash reporting, redaction, retention.** `telemetry/CrashReporting.kt`:
    Crashlytics transport, Decision-12 metadata-only contract (event name, cause, OEM, API
    level; never package names, durations or limits — header comment) and default-on opt-out;
    `telemetry/DiagnosticsRecorder.kt`: closed `DiagnosticArea` enum (18 areas, L22-43),
    retention 30 days (L183) capped at 500 entries (L181). Support export is user-initiated.
14. **Supported API levels, target SDK, release channel.** `app/build.gradle.kts`: compileSdk
    block L36, `minSdk = 26` L44, `targetSdk = 36` L45. Release channel: signed GitHub
    Releases manifest (`manifest_format myexodus-update-envelope-v1`, channel "stable") + the
    in-app update policy chain — no Play Store distribution (ADR #15); versionCode N maps to
    versionName 1.1.(N-2).

## Stage 0 feasibility gate — written decision (plan §8.1): **NO-GO (not yet run)**

The §8.1 Stage 0 spike requires physical devices ("at least three physical devices spanning
API 30–34+ ... including at least one low-cost device and one intended-market Tecno/Infinix/
itel device where available") and a written GO / NARROWED GO / NO-GO exit gate with reviewer
sign-off. No physical device is in hand for this work (owner: "testin emulators for now and
ill bring back the physical device soon"), so **all 12 spikes are BLOCKED** and the decision
is recorded now as **NO-GO**: visual classification stays disabled; no production capture,
overlay, model or accountability path is implemented. Re-checked 2026-12-22: the owner's
single physical device (X6532) incidentally exercised parts of rows 10 and 11 during other
device legs (noted in the table), but no spike has been formally run and the plan's three-
device span (API 30–34+, one low-cost, one Tecno/Infinix/itel) is unmet — the gate stays
NO-GO.

| §8.1 spike | Status | Notes (repository evidence only, no device) |
|---|---|---|
| 1. `takeScreenshot()` latency/dimensions (API 30–33) | BLOCKED — physical device | no `takeScreenshot` call exists in the app today |
| 2. `takeScreenshotOfWindow` latency/eligibility/rate-limit (API 34+) | BLOCKED — physical device | — |
| 3. Whether screenshots include `TYPE_ACCESSIBILITY_OVERLAY` (API 30–33 vs window capture 34+) | BLOCKED — physical device | existing overlay is TYPE_ACCESSIBILITY_OVERLAY (`OverlayController.kt` L412) |
| 4. Secure-window scope on both API ranges | BLOCKED — physical device | — |
| 5. Window geometry/cropping fullscreen + split-screen | BLOCKED — physical device | — |
| 6. IME/PiP/floating/secondary display capturability | BLOCKED — physical device | out of MVP unless individually validated |
| 7. Overlay touch consumption/z-order/detach, incl. TalkBack and API 34 `SurfaceControlViewHost` | BLOCKED — physical device | existing overlay proven touch-consuming without TalkBack only |
| 8. HardwareBuffer-to-tensor conversion path, memory/release | BLOCKED — physical device | — |
| 9. LiteRT CompiledModel bake-off on labelled evaluation set | BLOCKED — physical device + dataset | no ML runtime dependency in the app today |
| 10. VPN + Private DNS modes with UDP/53 and TCP/53 | BLOCKED — physical device | TCP/53 is relayed byte-for-byte, no DNS parse (`DnsSinkholeVpnService.kt` L103); incidental single-device X6532 evidence 2026-12-22 (ADR #348 leg): under `private_dns_mode` hostname every lookup bypasses the tunnel, opportunistic and off keep the UDP/53 sinkhole mapping working — TCP/53 not measured |
| 11. Mapped-name SVCB/HTTPS type 64/65 behaviour in target browsers | BLOCKED — physical device + browsers | NODATA builder exists (`buildNoData` L259); incidental single-device X6532 evidence 2026-12-18 (v75/v76): `*_nodata_udp53` (type 65) hits logged and Chrome/Bing/DuckDuckGo/YouTube/Yandex search worked — no formal type-64 test and no multi-browser matrix |
| 12. Play AccessibilityService eligibility/disclosure path | BLOCKED — no Play distribution (ADR #15 makes this a dead path unless distribution changes) | — |

Exit-gate requirements not met: working target-window isolation (none tested), mask touch
consumption (unproven for the capture overlay), bounded HardwareBuffer conversion path
(absent), viable model/localization candidate (none), VPN regression sign-off (pending the
spike 10 leg), reviewer sign-off (not yet possible). Per plan §7 the production
capture/enforcement work does not begin until Stage 0 produces a written GO or NARROWED GO.
All 19 §16 open questions remain UNRESOLVED (owner/product/device evidence).

## Honest boundaries (what this step does NOT do)

- No capture, screenshot API calls, overlay, accessibility-service changes, model, LiteRT,
  `:visual_ml` process, E2EE event, heartbeat, or settings UI exists — plan steps 4–14.
- The SafeSearch DNS tier (FR-02 / §8.3) IS wired into `DnsSinkholeVpnService` (see "What
  is wired" above): mapped A/AAAA (chased), CNAME, SVCB/HTTPS NODATA, gated on the Adult
  category opt-in. It is best-effort search-engine hardening only — it does not filter
  images/GIFs by content, does not see DoH/DoQ/Private DNS/direct-IP/VPN traffic, and only
  the five mapped providers are covered (Google, Bing/Edge, DuckDuckGo, Yandex, YouTube
  Strict — Startpage, Brave, Ecosia, Qwant, regional Yandex domains and every other engine
  are not in the manifest).
  It also shares the resolver's existing limits: TCP/53 unchecked, Private DNS strict
  detection via `Settings.Global`, API 26–27 unobservable.
- Stage 0 physical-device spikes (plan §8.1) are not run: screenshot/overlay, secure-window,
  HardwareBuffer conversion, model/localization and the multi-device matrix remain BLOCKED;
  the X6532 alone incidentally touched rows 10–11 (Private DNS modes on UDP/53, type-65
  NODATA) but those spikes still need the formal three-device run.
- All 19 §16 open questions remain UNRESOLVED (owner/product/device evidence required).
- Emulator-only rig: no device leg was needed for this step (pure JVM logic; see
  `DnsSafeSearchBuildersTest`).
