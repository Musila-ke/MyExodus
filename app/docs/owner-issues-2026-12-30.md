# Owner issues — 2026-12-30 (owner-reported)

Source: owner messages 2026-12-30 (~13:1x EAT). Read-only investigation: production
Firestore REST (token minted per command, never printed), X6532 `dumpsys notification
--noredact` + logcat, Mac `dig`, and the app/functions source. Nothing written. All
timestamps EAT (UTC+3) unless a `Z` suffix.

| # | Reported issue | Status | Evidence | Verdict |
|---|---|---|---|---|
| 2 | "what is up with my extension?? ... i added instagram.com ... i expect it to be blocked in my browser and arsene ... to be informed" + "i just apired 2s and it didnt even stop me ... i can still use instagram.com" + "when i click pair browser it takes me to actually pair instead of saying that i am already paired" (owner's authenticated Chrome profile, ext id `jnknjkgdibopfhomjcmijmmnegnmciop`) | **INVESTIGATED AND ANSWERED 2026-12-30 — root cause PROVEN: the phone saves the website-rule domain verbatim — the rule is `Instagram.com` (capital I); the extension DNR compiler accepts lowercase labels only → `DnrCompileError('policy_invalid')` → compile_failed → no activation, no ack → extension keeps its last-good 2,103-rule baseline (no instagram). Re-pairing re-sends a snapshot containing the same domain → same failure. No code change.** | **Extension IDB (owner Chrome Default profile):** pairing-1 snapshot (device `2c8d66fc…`, rev 1, 13:33:42 EAT, digest `c806b83b…`) = 30 adult-preset domains only, no instagram → compiled and acked 13:34:44.919 (`acknowledgedPolicyRevision "1"`, activeRuleCount 2103, digest `48002688…`). Phone published rev 26 13:36:13 EAT (`policyDigestHex 01ce295f…`); pairing-3 snapshot (device `67a13100…`, 13:41:52 EAT) — **both contain ruleId `10944298-d0ea-4469-82c5-dbfda69ca903` → `domain "Instagram.com"` (capital I), expiresAtUtc null.** Extension verified both records (present in IDB) but never acked: server `browserDevices/67a13100…` acknowledgedPolicyRevision null, lastAckAtServerMs null, activeRuleCount 2103; `2c8d66fc…` ack stays rev 1 (13:34:44.919). **Code:** `browser-extension/src/core/filtering/ruleCompiler.ts:92` `DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/`; `validateDomain(restriction.domain, 'policy_invalid')` (~296) throws → compile_failed → no `ruleManager.activate`, no ack (`coordinator.ts` performSync). Phone: no lowercasing/validation of website domains on save (grep: only WebsitePresets doc comment + UrlPattern runtime). **Not a setup error** — pairing-1 compiled 2,103 rules fine; one invalid domain invalidates the whole policy (fail-closed). **Arsene:** block-page counts are not pushed; they reach the partner browser report (`GET /api/v1/partner/browser-summary` → `reported_block_page_displays`) only from extension telemetry batches. On Chrome there is no consent gate (`consent.ts` `readTelemetryConsent` returns true for non-Firefox; the `consent_disabled` status value seen pre-ack is `deriveTelemetryDimension` after the re-pair put the old device record in `recovery_required`) — the count uploaded 13:57:14 EAT → `browserTelemetryAccountDaily/WRtLqZ…__2026-12-30` `{personal_rule: 1}`. **Already-paired:** extension pairing page has no already-paired guard — `flow.ts start()` unconditional, page never reads DeviceKeyRecord (`state:'active'`), `onboarding.html:67` always shows the Pair link; phone Idle always shows PairingIntroCard on purpose (multiple browsers). **Unblock now (owner action, no code):** edit the rule on the phone to lowercase `instagram.com` → new revision published → extension popup "Sync now" (or ≤15 min `mx-sync` alarm) → compiles → blocks. | **Verdict: real defect (phone-side domain validation gap; extension fails closed on an invalid policy), not a setup error. Fix proposals below — NOT implemented (owner budget).** |
| 1 | "well moments ago i got a notification of alphas dns having an issue, so u still havent found the root cause? for the other devices too ? with our current telemetry and data?" | **INVESTIGATED AND ANSWERED 2026-12-30 — the notification is the protection-heartbeat path working as designed: Alpha's phone itself reported DEGRADED / DNS_UPSTREAM_UNREACHABLE on every heartbeat since 11:11:30 EAT (still DEGRADED at the 13:13:27 beat). It was built 11:43:21 EAT and first made visible on the owner phone 12:49:07 EAT. No code change.** | **Notification record (X6532 tray):** `id=2011 tag=partner:protection-update:b3ede791-6fa9-46b5-b69c-9141c44d11a0`, `when=1798620201656` (11:43:21.656), `mCreationTimeMs=1798620201659`, title "Website blocking update", text "Alpha's phone last reported website blocking is limited because its DNS is failing. Some blocks may not run; this usually clears by itself. Tap to review.", `mVisibleSinceMs=1798624147667` (12:49:07.667). `PartnerNotifications.post()` never calls `setWhen` → `when` = build/post time. **Same 12:49 cluster:** every morning notification on the tray has `mVisibleSinceMs` 12:49:07–12:49:13 (RECOVERED d51fea16 12:49:12.418; WhatsApp removal 10:25:01 posted → visible 12:49:10.344; blocks 10:37:47 → visible 12:49:07.668; re-add 12:44:55 → visible 12:49:07.081) — the phone surfaced the whole backlog when unlocked. **Server rule** (`functions/protection-heartbeat-logic.js`): DEGRADED notifies once per sustained episode (≥15 min, `DEGRADED_NOTIFY_AFTER_MS`, `degradedNotified` latch); `decideHeartbeat`/`decideProtectionNotification` called on each beat; `protection-heartbeat.js` stores `state: heartbeat.state` (phone-reported) and writes `categoryNotifyOutbox` `kind:'protection'` (deleted after dispatch → no history). **Alpha `protectionStatus`** (read 13:21 EAT): state DEGRADED, cause DNS_UPSTREAM_UNREACHABLE, `degradedSinceMs` 11:11:30.833, `degradedNotified=true`, `lastReceivedAtMs` 13:13:27, `challengeIssuedAtMs` 12:43:23 (30-min beat grid: 11:11:30 → 11:43:21 → … → 13:13:27), appVersion 1.1.90, FRESH. Beat at 11:43:21 crossed the 15-min mark → push → posted same second (.656). Previous episode: RECOVERED "back on" posted 10:08:30.469 (d51fea16; also visible 12:49) — server saw ACTIVE on a beat at 10:08:30, then DEGRADED again on the 11:11:30 beat (degradedSince reset because prev state was ACTIVE). **Owner telemetry:** `partner/protection_push DEGRADED` 09:11:29 (earlier DEGRADED push today; its tray record no longer present — dismissed; pair not attributable from the closed state token); latest uploaded owner row 09:13:38 (`telemetry/upload_recovered`; upload is a 6-hour periodic pass — `TelemetryUploadWorker.kt:155-171`). **Device-side meaning** (`DnsSinkholeVpnService.kt`): DEGRADED DNS_UPSTREAM_UNREACHABLE is set only when the DNS retry chain exhausts — primary 8.8.8.8 / 2001:4860:4860::8888 → up to 2 network resolvers → 1.1.1.1 / 9.9.9.9 (1 s per attempt, `maxAttempts = candidates + 1`); recovery = accepted answer + 30 s hold. X6532 chain today (dumpsys connectivity: Wi-Fi MUSLA608, DNS 192.168.0.1, LTE SIMs IMS-only): [8.8.8.8, 192.168.0.1, 1.1.1.1, 9.9.9.9] → 5 attempts — matches logcat `dns upstream retry v4 attempt=2/5` (7 lines today: 10:33:05, 10:48:57, 10:50:18, 11:01:45, 13:06:43, 13:16:33, 13:16:35). **Telemetry all three devices, today:** (a) whole-device connectivity loss 06:43–09:19: owner 07:07:32 exhausted v4 + degraded → 51 failure rows 07:07:33–08:53:42 (`partner/contact_failed ExecutionException`, `push_registration exception_TimeoutCancellationException`, `telemetry/upload_failed`, `domain_intel/category_sync_skipped`) → active 08:55:17; Alpha `contact_failed INTERNAL` 06:43:47+, `push_registration` timeouts, exhausted v4 07:05:02 + v6 07:05:04 → timeouts till 07:24:42, `upload_recovered` 07:53:38 (last uploaded Alpha row); Arsene 07:11:11 exhausted → active 07:11:41; 07:32:23 exhausted + degraded → timeouts 07:28–09:18 → active 09:19:13 → push ok 09:19:47. (b) brief blips while network alive: owner 03:37:40→03:38:14 (34 s), 06:09:38→06:10:30 (52 s), 09:06:06→09:07:28 (82 s); a single query misses 8.8.8.8's 1 s window and attempt 2 (192.168.0.1) answers — Mac on same Wi-Fi dig: all five resolvers answer (13:0x). **dns_counters:** owner window ending 08:11 `q3957_ok1462_rt6828_ex2237_avg101_ch23208_cm599_lt5`; Arsene ending 09:43 `q29428_ok2977_rt43327_ex14385_avg136_ch99999_cm1123_lt8`. **Status now:** Arsene ACTIVE (13:18:43), owner X6532 ACTIVE (13:20:54), Alpha DEGRADED since 11:11:30 (13:13:27 beat). | **Notification was correct, and the root cause is proven only at the level the app can see.** (1) The phone-side flag means the VPN DNS chain couldn't get an answer in time; this morning's long episodes are the first symptom of whole-device internet loss (every outbound call timed out in the same windows, all three phones), not a DNS-specific fault; the short blips are 8.8.8.8 missing the 1 s retry window with the fallback answering right after. (2) NOT proven: why the phones lost internet in the 06:43–09:19 window (router/ISP/carrier — outside app visibility). (3) NOT proven yet: what Alpha's phone is hitting now (since 11:11:30) — its telemetry after 07:53:38 has not uploaded (6-hour periodic pass, next ≈13:53 EAT); heartbeats are arriving, so the phone has internet while its VPN health says DNS is still failing. |

### Extension: uppercase domain in a personal rule kills the whole policy (PROVEN 2026-12-30)
- **Issue:** the phone saves website-rule domains verbatim; `Instagram.com` → extension compiler
  rejects (`policy_invalid`) → compile_failed → extension stays on the old 2,103-rule baseline,
  never acks the new revision. Re-pairing carries the same invalid domain → same failure.
- **Proposed fix (phone, root):** lowercase + hostname-validate website domains at save
  (website-rule save path) so the phone never emits a domain the extension must reject.
  Extension is deliberately strict (hostile-domain rejection is covered by the Step 15e stress
  probe) — optionally normalize at policy ingestion as defence in depth, but the phone-side
  fix is the root.
- **Status:** proposed 2026-12-30, awaiting owner go.

### Extension: "Pair this browser" shows pairing instead of "already paired"
- **Issue:** extension pairing page has no already-paired guard — `flow.ts start()` is
  unconditional, the page never reads the local DeviceKeyRecord store, `onboarding.html:67`
  always shows the pair link. Phone Idle always shows PairingIntroCard because multiple
  browsers are supported by design.
- **Proposed fix:** on pairing-page boot read the local DeviceKeyRecord store; if an active
  record exists show an "Already paired" phase (device name, Open settings, explicit
  "Pair again (replaces this pairing)"); `MESSAGE_PAIRING_START` refuses with closed code
  `already_paired` unless re-pair was chosen; hide the onboarding link when paired. Optional
  phone copy: "Pair another browser".
- **Status:** proposed 2026-12-30, awaiting owner go.

### Browser block categories and what the partner sees (2026-12-30, explained to owner)
- Rule sources in the extension: 3 signed-dataset category lists — adult (508,204 rows in the
  dataset DB), gambling (from `betting`, 131,782), social (817, incl. `com.instagram` =
  instagram.com) — gated by the phone's category toggles, PLUS personal website rules
  (priority 500 > category redirects 110–130, so a personal rule wins a tie). Current policy
  rev 27 toggles: adult T, gambling F, social F → instagram.com blocked only by the personal
  rule → block page category `personal_rule` → count `{personal_rule: 1}`.
- On Chrome the telemetry consent gate is a no-op (`consent.ts`: returns true for non-Firefox;
  the Firefox-only `websiteActivity` permission is the gate). Block-page display → `recordBlockPageView`
  (dedupe per sender+category+revision, rate-limited) → batch upload → account daily — no
  consent switch to turn on.
- What Arsene sees: Reports → category page → `BrowserSummaryCard` "Reported block-page
  displays received on this date" — today (EAT day, server-received): Adult 0, Gambling 0,
  Social 0, Personal blocks 1, with the note that counts are approximate, not a site list,
  never change recovery progress. No domain, URL or time; fetched on page open only (no push).

## Open fix proposals — 2026-12-30 (owner asked "any fix u have in mind"; NOT approved, no code changed)

### DNS "Limited" blips (app-side, small)
- **Issue:** brief DEGRADED / DNS_UPSTREAM_UNREACHABLE flips (34–82 s: owner 03:37:40→03:38:14,
  06:09:38→06:10:30, 09:06:06→09:07:28 EAT) when 8.8.8.8 misses the 1 s retry window
  (`DnsUpstreamPolicy.RETRY_INTERVAL_MS = 1000`; X6532 logcat `dns upstream retry v4
  attempt=2/5` ×7 on 2026-12-30). One exhausted query sets `upstreamDown4` → `evaluateHealth`
  DEGRADED until an accepted answer + 30 s `recoveryHold`.
- **Proposed fix:** hedge the first retry — send the query to the next candidate after ~300 ms
  instead of 1 000 ms. Safe because late answers are already accepted (`pending.sentTo` +
  `DnsUpstreamPolicy.acceptsAnswer`). Optional second change: require 2 consecutive exhaustions
  before DEGRADED so a single slow query no longer flaps the card.
- **Not fixable app-side:** the 06:43–09:19 EAT episode = whole-device internet loss on all
  three phones (see row 1 verdict).
- **Files if approved:** `vpn/DnsUpstreamPolicy.kt`, `vpn/DnsSinkholeVpnService.kt`.
- **Status:** proposed 2026-12-30, awaiting owner go.

### Rules & blocks feed — "removed → block updates → re-added" order
- **Issue:** owner saw "removed from WhatsApp" then blocked-app updates then "re-added" — order
  made no sense.
- **Root cause:** two independent streams share one feed, newest-first
  (`PartnerDashboardSource.kt:253` — `ruleHistory = (ruleAlerts +
  receivedAlerts.filterIsInstance<PartnerAlert.AppActivity>()).sortedByDescending {
  it.atEpochMillis }`; day-grouped in `PartnerScreen.kt` `RulesView`): rule lifecycle events
  (assigned / unassigned) and app-block check-ins ("%1$s tried to open a blocked app" —
  `partner_activity_blocked_title_named`). Blocked-app check-ins follow the pair-level
  `shareCheckins` consent, not the rule assignment — unassigning WhatsApp never stops them
  (2026-12-16 ruling: by design, no code fix). True sequence: unshare 10:24:54 → BLOCK_ATTEMPT
  ×2 10:37:35 → re-assign (overnight schedule) 12:35:29 EAT.
- **Proposed fix (copy-only, smallest):** one clarifying line on the unassign / block rows that
  blocked-app check-ins are a separate setting. **Alternative (behavior, reverses the
  2026-12-16 ruling):** stop showing block rows for an unassigned app — needs owner call.
- **Open gap:** re-add notification seen ~17 min after push sent 12:35:44 EAT [Likely] the
  15-min `PartnerSyncWorker` periodic; push-wake arrival writes no diagnostics row
  (`PartnerMessagingService` sync branch has `Log.i` only, `PartnerSyncTelemetry` is
  Crashlytics-only) — a wake-received row would be an ADR #349 closed-token addition.

## Session log
- 2026-12-31 13:50 EAT: Alpha's overdue telemetry pass landed (newest row 08:55:43 EAT, 400 rows back to 07:53:38 12-30). **12-30 11:11:30 episode = DNS-only:** `vpn/degraded DNS_UPSTREAM_UNREACHABLE` 10:14:20 → `vpn/active` 14:21:34 EAT (4h07m), `dns_upstream_exhausted v4` at 10:14:20, counters window to 14:26:01 `q7709_ok1525_ex3393_avg259`; during 11:00–13:40 all 23 `partner/push_registration` rows `ok_eligible` (internet fine) → not whole-device loss. Flapped again 21:11→23:59 and this morning (05:15, 06:37, 06:45, 07:31–08:07, 08:07). **Status 13:50 12-31:** Alpha ACTIVE (13:35:24 beat, 1.1.90); Arsene DEGRADED DNS_UPSTREAM_UNREACHABLE since 13:28:30 (13:38:19 beat, 1.1.92); Owner DEGRADED since 13:26:53 (13:28:12 beat, 1.1.94); owner Chrome ext `67a13100…` acked rev 27 (2,105 rules), last seen 13:50:39 → healthy. **Extension scheduling question (owner, no code):** browser policy carries only category toggles + personal domains + optional `expiresAtUtc`; `BrowserPolicyProjection` ignores `timeRangeStart/End`, `activeDaysOfWeek`, `dailyLimitMs`, `isAlwaysOn` → windowed/daily-limit website rules project as always-block. Chrome DNR has no time-of-day condition; extension has no usage meter. Not impossible: phone (policy authority) could publish revisions at window boundaries (pull-only sync, 15-min `mx-sync` alarm → boundary lag); daily limits would need new usage accounting in the extension. Desktop needs no VPN (VPN is the phone's DNS path).
- 2026-12-30 13:59 EAT close-out check: Alpha's 6 h telemetry pass (due ≈13:53 after the 07:53:38 upload) had NOT uploaded — newest `telemetryEvents` row for install `dY2StYzdQhuscjNgloHlqX` (all areas) is still 07:53:38 EAT `telemetry/upload_recovered`. `protectionStatus` Alpha: still DEGRADED / DNS_UPSTREAM_UNREACHABLE, degradedSinceMs 11:11:30 unchanged, degradedNotified true, lastReceivedAtMs 13:44:30 EAT (beats keep arriving, 30-min grid), appVersion 1.1.90 FRESH. Owner ACTIVE 13:33:33 (1.1.94), Arsene ACTIVE 13:48:47 (1.1.92). 11:11:30 episode cause remains unproven (needs Alpha's next upload).
- 2026-12-30 (later): owner lowercased the rule to `instagram.com`, synced → **block worked**. Server confirms: device `67a13100…` acked rev 27 at 13:57:09 EAT, activeRuleCount 2105, digest `080c96f7…`; the block display uploaded at 13:57:14 EAT → `browserTelemetryAccountDaily/WRtLqZ…__2026-12-30` counts `{personal_rule: 1}`. Owner: "it was my own mistake, nothing to fix" — the phone-side lowercase proposal stays recorded as optional hardening. **Partner notification for a browser block attempt: none by design** — no push path for block-page displays (`browser-alerts.js` pushes only alert kinds); Arsene sees it as an approximate count in the `BrowserSummaryCard` on his Reports → category page, which fetches `GET /api/v1/partner/browser-summary` (`reported_block_page_displays`, reads the account daily doc above → `personal_rule: 1` today) on page load.
- 2026-12-30: extension "instagram.com not blocked after (re)pairing" investigated read-only (Firestore device/policy records, extension IndexedDB in the owner's authenticated Chrome profile, source) → root cause: rule saved as `Instagram.com` → compiler `policy_invalid` → compile_failed → no ack; also "pair browser" no already-paired guard; proposals recorded, no code changed. Owner action to unblock: lowercase `instagram.com` on the phone + extension popup "Sync now".
- 2026-12-30: owner messages; DNS-degraded notification investigation (read-only; sources above). Earlier same day: WhatsApp remove/block/re-add notification-order item answered (order of events: unshare 10:24:54 EAT → BLOCK_ATTEMPT ×2 10:37:35 → re-assign with overnight schedule 12:35:29; push SENT_TO_FCM 12:35:44; notification posted 12:44:55, visible 12:49). Same day: fix proposals recorded above (DNS hedge first-retry; Rules & blocks copy clarification) — proposed only, no code changed; recurring health-check crons cancelled to save token budget (owner).

