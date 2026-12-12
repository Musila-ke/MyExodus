# Device evidence — Domain Intelligence V1 on the X6532 (2026-12-11)

Device: Infinix X6532, Android 14 (API 34), armeabi-v7a, over wireless ADB. Release
builds only, always `adb install -r` (data preserved; `firstInstallTime` unchanged).
Every input session ended with `scripts/rotation-guard.sh <wireless-serial>`
(`accelerometer_rotation=0`).

Builds: v57/1.1.55 → v58/1.1.56 (Private DNS live-observer fix) → v59/1.1.57 (final; identical
feature behavior, carries the wrap's lint-clean source).

## PASSED — physical device

1. **Upgrade over live data.** v57 installed over v56, v58 over v57: `install -r` success,
   `versionCode` updated, post-update in-app dialog "MyExodus is now on version 1.1.55/1.1.56".
2. **Dataset activation.** Settings → Category blocking shows "Site list version 1" (fixture
   installed into the activation pointer on first VPN start).
3. **Default-off rollout.** After install every category toggle is off and sharing is off
   (§13.4 step 3 honored; the status row reflects it).
4. **Explicit opt-in with scope confirmation.** Enabling Betting shows the scope dialog
   ("Turn on Betting blocking?" … "This blocks every site on the Betting list…"), and only
   "Turn on" activates it.
5. **Category blocking A/B (UDP 53).** Betting ON: `ping bet365.com` → unknown host (synthetic
   NXDOMAIN), `ping 1xbet.com` → unknown host; Betting OFF: bet365 resolves
   (e.g. 172.64.155.195 / 5.226.179.10). `example.com` resolved throughout. The verification
   and unlisted names resolve with every category on — matching is exact-list, not wildcard.
6. **Local-rule regression.** With Adult category OFF, `pornhub.com` still NXDOMAINs from the
   pre-existing local rule/preset; no double answer, local rule wins before classification
   (plan §4.7 order).
7. **Sensitive sharing age gate.** Turning on share for Betting surfaces the 18+ dialog
   ("Share sensitive categories?" / "I am 18 or older"); sharing cannot be enabled without it.
8. **Consent reaches production Firestore and revocation is immediate.** Live production
   project `myexodus-53804`: `setCategoryConsent` wrote shared=[3]+ageVerified=true
   (00:37:48Z), then a toggle-off wrote shared=[] (00:38:13Z) — the expedited consent worker
   carries revocations immediately (AR-09). `categoryConsentAudit` entries match the changes
   exactly (added/removed/shared/ageVerified actions, no extra noise from unchanged passes).
9. **Closed-day upload discipline.** With the UTC day still open, zero events and zero digests
   existed server-side — only whole closed days upload (§4.10).
10. **Encrypted DNS stays usable and is reported truthfully (§12.6, FR-16).** Strict Private
    DNS (`private_dns_mode=hostname`, specifier one.one.one.one) does not disable or block
    anything: with it on, bet365 resolves (DoT bypasses the sinkhole) and port 853 works; the
    app says "On, but Private DNS bypasses it".
11. **§12.6 live Private DNS switch — the defect found and fixed on-device.** Pre-fix (v57):
    flipping the setting while the tunnel was up left the stale "On for plain DNS only".
    Post-fix (v58, `ContentObserver` in `DnsSinkholeVpnService`): with the VPN running and no
    restart, `settings put global private_dns_mode off` flipped the row live to
    "On for plain DNS only", and setting `hostname` again flipped it back to
    "On, but Private DNS bypasses it". After restoring `off`, bet365 NXDOMAINed again
    (enforcement resumed); with the category off it resolved.
12. **TCP 443 is not intercepted.** HTTPS request through the tunnel exit 0.
13. **Performance budgets met on the reference device** (release-signed instrumentation run of
    `DomainDatasetDeviceBenchmarkTest` against the release app; logcat
    `MyExodusDomainIntelBench`). Run on the shipping v59 build:

    ```
    bench device=INFINIX Infinix X6532 soc=MT6769 android=14 api=34 abis=armeabi-v7a,armeabi ramMiB=3721 heapMiB=128
    bench warm n=1000 p50=383us p95=930us p99=1426us max=7183us coldFirstQuery=806us pssKb=125150 rows=8
    OK (1 test)
    ```

    Warm P95 0.93 ms vs the 10 ms budget; P99 1.43 ms vs 50 ms; cold first query 0.81 ms vs
    200 ms. (The v58 run measured p50 355 µs / p95 611 µs / p99 904 µs / cold 880 µs — same
    order, both far inside budget.) Caveat: the cold span begins after the fixture copy (page
    cache warm); process-cold page-cache state cannot be forced without root.

## State restoration (same session, verified after)

- `private_dns_mode=off` restored; all category block toggles off; sharing off (server consent
  row shared=[]); the test APK (`com.example.myexodus.test`) uninstalled; `/sdcard/ui*.xml`
  dumps removed; `accelerometer_rotation=0`, `user_rotation=0`; phone on the release build.

## BLOCKED — stated, not claimed

1. **Partner digest/inbox render on a partner handset.** The first digest is generated only at
   the next UTC day close (2026-12-12 00:00Z) and needs a real partner device signed in.
   Compensating evidence: handler-output proof in production, the two-AVD rig (new partnership
   → ≥3 blocks → partner notified), and the emulator E2E. Not device-tested on hardware yet.
2. **Arsene/Alpha handsets.** Owned by the partners; the owner-directed emulator leg covered
   the new-partnership category path without touching their devices.
3. **Remote dataset updater / kill switch / TIME_UNTRUSTED.** Not in this build (see the
   deviations in `domain-intelligence.md`); expiry is device-clock based and degrades status
   only.

## Backend evidence (production)

- Seven category functions ACTIVE in us-central1 (`setCategoryConsent`, `submitCategoryEvents`,
  `getCategoryInbox`, `deleteMyCategoryData`, `categoryNotifyTrigger`, `categoryNotifySweep`,
  `categoryRetentionSweep`); all seven deployed zips downloaded from
  `gcf-v2-sources-913808045052-us-central1` and byte-diffed identical to the repo sources,
  whole file set (re-proven 2026-12-11 04:42 EAT).
- Firestore rules deny all client reads/writes for the six category collections; indexes
  deployed.
- Zero ERROR-severity log entries from any of the seven functions since deployment
  (Logging API scan 2026-12-10T20:00Z → 2026-12-11 04:42 EAT). The one open GCP alert
  ("callable rejection storm") is the known owner→Arsene `RECIPIENT_KEY_STALE` retry loop
  (installation `1c0db12d…`, 13 events per 15-min pass, by design until Arsene's client
  advertises the epoch-9 pair key — ADR #329 decision 4); it is unrelated to category
  functions and will close by itself once those rows deliver.
- `functions/test/category-inbox-logic.test.js` 14/14; full handler-level flows exercised in
  the emulator suite and the two-AVD rig.

## 2026-12-11 afternoon — category block card, production dataset, first-card latency

Build: versionCode 61 / 1.1.59 (unreleased; carries the compiled `domain_dataset_2.db`,
sequence 2, 645,773 rows). Installed `install -r` over v59 on the X6532.

1. **The card no longer vanishes on a cold browser start.** Pre-fix the card showed then hid
   445 ms later: Chrome's cold-start sequence emits TYPE_WINDOW_STATE_CHANGED events with a
   null package, and the null-package branch hid any overlay. Fix: that branch never hides a
   `CategoryBlocked` card (a real foreground transition does). Proven live — the card stayed
   up through repeated scan/block calls (`reason=scene-up` skips) and the owner confirmed the
   behavior on the device ("oh card stayed i closed it oops").
2. **The card appears in 71 ms instead of ~925 ms.** Instrumented release build split the
   first show: `bind=769ms (typeScale=766ms) attrs=0ms window=34ms` at 14:46, then after
   moving the content-independent type-scale/font-variation application to view construction
   (the service prewarm): `bind=10ms attrs=0ms window=53ms` — "category card show" 14:54:21.570
   → "shown" 14:54:21.641 (Google Chrome, `am start` cold, fresh process 13623). The ~770 ms
   is Android's first font-variation Typeface instantiation for Work Sans; warm cards stay
   ~70 ms end-to-end.
3. **The production dataset is active on-device.** Settings → Category blocking shows
   "Site list version 2". Device proof of live classification beyond the old 8-row fixture:
   `betway119.com` NXDOMAINed with cats=3 and the card read "betway119.com is blocked … (Betting)";
   `betway120.com` (not in the feeds) returned the real resolver's NXDOMAIN with no sinkhole
   answer and no card — exact-list matching, not wildcard.
4. **Restoration:** Betting toggle returned to off (owner's baseline is Adult-only on), all
   other category and sharing toggles unchanged; rotation guard verified
   `accelerometer_rotation=0 user_rotation=0` after the input session.

## Publication and live channel (2026-12-11 05:00 EAT)

- Signed envelope `policy-000031` (OFFER, rollout 100%, v59/1.1.57, sha256 `2ea2a22b…`); repo
  `Musila-ke/MyExodus-Releases`: `artifact-v59` (prerelease, asset `app-release.apk`) and
  `policy-000031` (latest, asset exactly `update-manifest.json`).
- `/releases/latest/download/update-manifest.json` redirects to `policy-000031` and serves the
  envelope whose decoded payload carries policySequence 31, OFFER, 100%, versionCode 59.
- Anonymous download of `artifact-v59/app-release.apk` is byte-exact: SHA-256
  `2ea2a22b9d22866cbda666938c80c73d7d2befd1766cf623338adc28ab24b7fe`, 39,982,791 bytes.
- X6532 live check: Settings → Updates → Check again → "Last verified update check: 0 minutes
  ago", "You're on version 1.1.57, the latest version" (client fetched the newly published
  policy 31). Protection resumed afterwards (tun0 VPN network up); rotation guard verified
  `accelerometer_rotation=0`, `user_rotation=0`.

## 2026-12-11 evening — signed dataset updater device leg (emulator)

Physical device unavailable; sanctioned MyExodus_API37 emulator (userdebug AOSP, API 37).
Debug build (`assembleDebug -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`),
`install -r` over existing data. The emulator runs network against the real published channel.

1. **Failure found and fixed on first live run.** The scheduled `UpdateCheckWorker` path ran
   `DatasetUpdater.checkIfDue()` and failed `metadata_unreachable`: GitHub redirects release
   assets to `release-assets.githubusercontent.com/...?sp=r&sv=...&sig=...` (signed,
   short-lived query), and `DatasetDownloader`'s hop guard rejected any URI with a query —
   the app-update channel already allowed it, the dataset channel did not. Fix:
   `hopAllowed(uri, hops)` pins the initial github.com URL with no query, then allows only
   allowlisted githubusercontent hosts on redirect hops with the signed query permitted,
   user-info and fragments still banned. `DatasetRedirectTest` added (3 cases). The failure
   row itself is proof the live path ran: ledger `domain_intel metadata_unreachable` at
   16:03:44, 6 h backoff armed.
2. **Live signed chain passes on-device after the fix.** Ledger (same session, after
   `install -r` of the fix, force-stop, fresh 24 h slot): `domain_intel
   dataset_metadata_ok seq_2` at 16:14:52 → `domain_intel dataset_activated seq_2` at
   16:15:04. Log: `MyExodusDatasetUpdater: dataset activated: seq=2 rows=645773`.
   `shared_prefs/domain_intel_update.xml`: failures=0; highest root/timestamp/snapshot/targets
   versions 1/2/2/2; `last_check_utc=1796994885849`, `next_check_utc=1797081285849`
   (exactly +86,400,000 ms); `server_date_utc=1796994893000` (GitHub Date header);
   remote_disabled=false; revoked_sequences empty; time_untrusted=false.
   The downloaded artifact is `dataset-v2/domain_dataset_2.db.gz` from the live channel —
   13,560,502 compressed bytes, sha256 `17ed970c…`, uncompressed sha256 `f426ebbf…` — fetched
   through the same allowlisted redirect path production uses. `sign-metadata.mjs check`
   verified the exact live bytes of all four envelopes (root v1 2-of-2; t/s/g v2; expiry
   1799583697682 ≈ 2027-01-10) from `/tmp/dataset-live-proof`.
3. **App-update channel unaffected:** the same worker run recorded `update check_ok
   seq:31_OFFER_ver:59` — emulator build versionCode 61 is correctly UP_TO_DATE against
   policy-000032 (manifest byte-identical to policy-000031).
4. **Process-death recovery (§8.10) — exercised, one gap found and fixed.** Deleted the
   committed `domain_dataset_2.db`, re-armed the slot, and killed the process (`kill -9`,
   same uid) mid-repair while a partial `.tmp.gz` sat in staging. The first kill exposed a
   real recovery gap: `recordSuccess` runs before the download, so a death mid-repair left
   the 24 h slot armed with no dataset and only an orphan staging file — the device would
   have waited a day. Fix: a persisted `repair_pending` flag (set when the committed file is
   missing/corrupt, cleared on commit or a verified re-seal) overrides the slot. Re-proven:
   killed run A left `repair_pending=true` + `next_check` +86,400,000 ms + partial tmp.gz;
   relaunch run B fired immediately through the armed slot, staging cleaned, fresh
   34,566,144-byte artifact activated, flag cleared. Ledger arc: `dataset_metadata_ok
   seq_2` → `dataset_repair_needed` → (kill) → `dataset_metadata_ok seq_2` →
   `dataset_repair_needed` → `dataset_activated seq_2`. `DatasetUpdateStateTest` pins the
   slot override.
5. **Not exercised in this leg (unit-covered, device-pending):** same-sequence expiry
   refresh with a healthy file (needs a second real 24 h check), tamper latch, kill-switch
   dispatch, TIME_UNTRUSTED. An active remote kill would disable category blocking for
   every live install until a higher sequence ships — deliberately not fired on the live
   channel; dispatcher logic is unit-covered and the kill-switch device leg is
   BLOCKED-by-design.

## 2026-12-11 night — partner scenario matrix on the LOCAL RIG (two AVDs, emulators)

Physical phone unavailable (owner away). Vehicle: the sanctioned LOCAL RIG — Firebase
emulators (auth 9099 / Firestore 8080 / functions 5001) with `ATTESTATION_STUB=1` on the
server and the debug client redirecting via `SET_BACKEND` (`DebugBackend.isLocalRig`).
**This is LOCAL-RIG evidence, not production.** Both devices run rig debug builds
(1.1.59 / versionCode 61) — release-build-only applies to physical phones, not AVDs.

Pairing ceremony (fresh, on the rig): typed Crockford code, SAS `12539` matched on both
screens, pair doc `2cGl5H2X…_q9cLrHzzTeMm27bkwpkIE8TjaLfp` active, both FIDs registered
via `registerDeviceChallenge`. Subject device uid `q9cLrHzz…` (A, 1080x2400), partner
device uid `2cGl5H2X…` (B, 1080x1920).

### Scenario matrix results (server truth + on-screen)

1. **Consent gate is enforced server-side (FR-17).** Before the local consent row existed,
   every `submitProtectionHeartbeat` was rejected `CONSENT_REQUIRED` (functions log). After
   the worker mirrored consent (shared=[3], protectionSharing=true), the next heartbeat was
   accepted: logcat `heartbeat state=ACTIVE accepted=true`; Firestore
   `protectionStatus/q9cLrHzz…` created (ACTIVE / FRESH / appVersion 1.1.59, challenge
   issued). B's Partner → Category reports rendered "Protection status — The device reports
   protection is on." (`2026-12-11-rig-partner-reports-dec8-3blocks.png`). A heartbeat
   rejected mid-race just before the consent write proves the gate; the worker's retry
   healed it (~30 s), and the toggle-off path deleted the status doc (revocation), showing
   as "No recent device check-in; protection status is unknown." until the next beat.
2. **Closed-day upload → daily aggregate → digest → outbox → push → dashboard, numbers
   accurate.** Generated NXDOMAIN blocks with Categories ON and sharing ON, closed the UTC
   day via a device-day advance, triggered `CategorySyncWorker` (toggle → sync-now).
   Firestore emulator truth:
   - `categoryDeviceEvents/…_3_2026-12-10` `blockedDnsRequestCount=4`, first/last
     observed 12:30:15Z — exactly the 4 `category nxdomain … cats=1` logcat lines;
     `…_3_2026-12-08` count=3 for 3 lines. Per-day idempotent event ids.
   - `categoryDailyAggregates/…_3_2026-12-10` count=4.
   - `partnerCategoryDigests/q9cL…_2cGl…_2026-12-10` `categories {"3":4}` with a
     same-transaction `categoryNotifyOutbox` row, which `categoryNotifyTrigger` set to
     `status=SENT attempts=1`. B received the generic heads-up ("Category report — Your
     partner shared a new category summary…" — no category, count, site, or uid;
     `2026-12-11-rig-partner-push-generic.png`).
   - B's Category reports then showed "Dec 10, 2026 / Betting / 4 blocked requests" and
     after the repeat on another day "Dec 8, 2026 / Betting / 3 blocked requests"
     (`…-dec10-4blocks.png`, `…-dec8-3blocks.png`). No site names anywhere (AR-07).
3. **AR-09 (never transfer queued history) holds in both directions.** An event dated the
   day BEFORE the pair start (Dec 9, pair startedOn Dec 10) was ACCEPTED and aggregated
   server-side but produced **no digest** — `utcDate < startedOn` skip. An event dated the
   pair's start day itself (Dec 8 vs backdated startedOn Dec 8) delivered normally —
   `utcDate < startedOn` is strictly less-than. (The earlier mobile-note claim that a
   Dec-11 event was "accepted" was re-verified against server truth: it had been rejected
   `DAY_NOT_CLOSED`, not withheld; corrected here.)
4. **Revocation is immediate and scrubs, not just hides.** Toggle Betting sharing OFF →
   `setCategoryConsent` → server consent `shared=[]`; `scrubRevokedCategories` deleted the
   single-category digest AND its outbox row (both collections empty afterwards). B's
   Category reports immediately showed "No reports yet" while the protection-status card
   remained (only category sharing was revoked). Re-enabling sharing did not resurrect the
   scrubbed digest — deletion is the design.
5. **No-partner leg.** Pair terminated from B (device-key confirm; `terminatePair` executed;
   pair doc `status=terminated`); B shows the local erase + "waiting to confirm your
   partner's device" state (`…-rig-partner-unpaired.png`). With consent still shared=[3]
   and no active pairing, a fresh day's event (Dec 7, 3 blocks) was ACCEPTED and
   aggregated — and produced **zero** digests and no outbox row. Recording continues with
   no partner; nothing is shared.
6. **News category has 0 domains by design** in the shipped dataset
   (`SELECT category_id, COUNT(*) ... GROUP BY`: news absent; social 880, adult 479,032,
   betting 132,834, video 2,791, shopping 30,236) — DR-01 gap (no approved news source),
   stated as PARTIAL coverage, not a defect.

### Share-toggle notifications — LIVE-PROVEN on the rig (owner directive 2026-12-11)

Follow-up rig session on the same LOCAL RIG (fresh A identity; A uid `xwm2eCkhpsy9s5Va2VkVkd…`,
B uid `3mDg5ooFUatcrBwOdfNn6…`; pairing doc `3mDg5oo…_xwm2eCk…` active after the device-key
ceremony, safety code 87921 matched both screens). Subject A flipped the toggles; every
transition produced one event and one wake, targeted to the active partner only:

| Toggle (A) | `partnerSharingEvents` | `categoryNotifyOutbox` | B tray | B Category reports |
|---|---|---|---|---|
| Adult share ON (18+ confirmed) | CATEGORY_ON `[2]` | change=ON, SENT, attempts=1 | "Sharing update / Your partner started sharing with you. Tap to review." | "Categories: Adult content", "Adult content sharing turned on" |
| Protection share ON | PROTECTION_ON `[]` | change=ON, SENT | (same generic copy) | "Protection status is shared with you" + protection card ("No recent device check-in; protection status is unknown.") |
| Adult share OFF | CATEGORY_OFF `[2]` | change=OFF, SENT | "Sharing update / Your partner stopped sharing something. Tap to review." | "No category reports are shared with you right now", "Adult content sharing turned off" |
| Protection share OFF | PROTECTION_OFF `[]` | change=OFF, SENT | (same generic copy) | categories + protection rows both off |

- **Relevant partner only.** Every event/outbox row carried `partnerUid=3mDg5…`; the same
  phone's stale, inactive prior pairing received nothing (`dispatchSharingEntry` cancels
  unless the pair is active with both members).
- **Tap opens the reports page.** Both tray entries deep-linked to B's Category reports
  (`VIEW_REPORTS`); the page fetch is per-composition, so a page already in front needs a
  re-entry to reload (noted, not a defect — the fresh load showed the server-authoritative
  state and the change list).
- **AR-07 (as observed under v63).** Wake data was exactly `{v, type: PARTNER_SHARING_UPDATE,
  id, change}`; the tray and lock-screen copy was category-free and short; category names
  appeared only in the authenticated inbox rendering. **Revised 2026-12-12 by owner
  directive:** live use showed the generic copy was too vague; the wake now carries `scope`
  and taxonomy ids and the app renders the label on the lock screen too. The payload still
  carries no names, counts or uid. The production cell above reflects what the phone showed
  at that time; the specific copy ships with the next release.
- Consent sync behind each toggle went through the normal worker path: emulator consent doc
  matched the switch state after each flip (`shared=[2]`→`[]`, `protectionSharing` true→false).

**Production deploy + publication (2026-12-12).** Seven category functions deployed to
us-central1 (`setCategoryConsent`, `submitCategoryEvents`, `getCategoryInbox`,
`deleteMyCategoryData`, `categoryNotifyTrigger`, `categoryNotifySweep`,
`categoryRetentionSweep`); every deployed zip re-downloaded from the GCS source bucket and
byte-diffed identical to the repo sources (whole file set). The new `partnerSharingEvents`
composite index (partnerUid ASC, atMs DESC) reached READY. Publication: `artifact-v63`
prerelease (53,406,573 bytes, SHA-256 `200d1eaa…1d01ef`, release-signed CN=MyExodus Release)
+ `policy-000035` latest (sequence 35, OFFER 63/1.1.61, rollout 100) carrying the envelope and
the four dataset metadata assets re-attached from policy-000034; anonymous APK download
byte-exact, live envelope byte-identical to the signed local copy, latest redirect verified,
all four `latest/download/dataset-*.json` assets byte-identical (the dataset channel survives
the latest-move). Publisher state {35, 63}. The deploy also warned about one project index and
two field overrides present in production but absent from `firestore.indexes.json` —
pre-existing drift, additive/inert, left untouched (no `--force`).
Live FCM to a physical partner handset, `categoryNotifySweep` under pub/sub, and the 30-day
retention sweep remain BLOCKED-with-reason (LOCAL RIG evidence only).

### Fixture caveats (what the rig cannot do)

- The functions emulator's "server today" is the host's real date; days cannot pass. Event
  days were produced by temporally shifting the AVD clock, and the pair doc's
  `activatedAt`/`createdAt` were backdated (Dec 10, then Dec 8) so real event days could
  legitimately pass DAY_NOT_CLOSED and AR-09 together. All other state — consent,
  heartbeat, events, aggregates, digests, outbox, dispatch, fetch, render — flowed through
  production code paths unmodified.
- `categoryNotifySweep` is not runnable (needs the pubsub emulator); the Firestore-trigger
  path (`categoryNotifyTrigger`) is proven end-to-end. Retention sweep and live FCM on
  physical partner handsets remain BLOCKED (stated, not claimed).
- AVD-only alterations (wipe-data on B at boot, `hide_error_dialogs=1`, `auto_time=0` +
  clock moves, adb root, disabled animations). No physical-device state touched.

## Night physical leg — v61→v62 in-app update, live check, FR-17 heartbeat (X6532, 2026-12-11)

Physical device (INFINIX X6532, Android 14/API 34, serial redacted). The installed v61 was a
channel-less build; the same versionCode was rebuilt in a throwaway worktree with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` (APK 53,381,653 bytes) so the
publication transfer itself could be exercised, then `adb install -r` (no data loss).

1. **Signed in-app update under the protection VPN — LIVE-PROVEN (ADR #321).** Settings →
   Updates → "Check again" offered "Version 1.1.60 is available. Download size: 50.9 MB."
   The APK downloaded through the active VPN, double-hash verified, Play Protect scanned and
   passed, and the system installer launched by the app
   (`installerPackageName=com.example.myexodus`, `mPackageSize=53400801` — byte-exact
   `artifact-v62`). Installed versionCode 62/1.1.60; `firstInstallTime` 2026-11-15 17:13:06
   preserved. Live channel check against `policy-000034` read back "Up to date, checked 5
   minutes ago"; Settings → About shows "Version 1.1.60".
   `shortcut:` the first fetch at process start died `UnknownHostException` (both
   `UpdateCheckWorker` RETRY and `MyExodusDatasetUpdater: dataset check threw:
   UnknownHostException` at 22:30:21 local) — a transient DNS failure through the tunnel at
   cold start; the retry at 22:33 succeeded. Consequence per design: the dataset updater's
   failed attempt armed its exponential backoff (6 h), so the physical signed-dataset
   metadata fetch moves to ~04:30; the emulator leg and the active bundled "Site list
   version 2" remain the dataset evidence for tonight.
2. **FR-17 heartbeat — LIVE-PROVEN on hardware.** The "Share protection status" flag had
   been stored locally by a pre-v62 build, so the server consent doc lacked
   `protectionSharing`; the first beats were rejected `CONSENT_REQUIRED` (19:37:17Z,
   19:37:49Z — server-side gate proven). Toggling the v62 switch off→on rewrote consent:
   `setCategoryConsent` landed 19:39:17.9Z (server doc `protectionSharing=true`
   19:39:18.8Z). **Race observed and self-healed:** the immediate beat fired at 19:39:15.9Z,
   ~2 s before the consent write landed, and was rejected; the next beat at 19:39:53.4Z was
   accepted — logcat `MyExodusProtectionHeartbeat: heartbeat state=ACTIVE accepted=true`,
   Firestore `protectionStatus/<uid>` state ACTIVE at 19:39:53.5Z. The 75-minute
   `NO_RECENT_CHECK_IN` transition stays rig-proven only (cannot be waited out on demand).
3. **Accessibility service restored; restricted-settings truth for real users.** After the
   update the a11y service was not running (Home "Needs attention — The accessibility
   service isn't running", Re-enable). On this phone the op read `ignore` (the in-app
   update's MODE_IGNORED path) but the direct enable was still refused with the framework
   "Restricted setting" dialog; `appops set com.example.myexodus ACCESS_RESTRICTED_SETTINGS
   allow` (test harness only — not available to real users) then the Settings toggle → Allow
   dialog → service bound (`dumpsys accessibility`: Bound services + Enabled services list
   `…BlockerAccessibilityService`); Home attention card cleared. For a real user the AOSP
   escape path is App Info ⋮ → "Allow restricted settings" — drawn only when the op reads
   MODE_IGNORED, which the verified 2026-11-18 sweep showed is produced by an in-app
   self-update but NOT by a fresh Drive/local-file install (MODE_ERRORED, no ⋮). The app
   already prints that hint on the Protection screen
   (`enhanced_mode_restricted_settings_hint`); a fresh sideload user may need one in-app
   update (which works without a11y) before the ⋮ appears.
4. **State restoration.** Rotation guard run: `accelerometer_rotation=0`, `user_rotation=0`.
   Worktree and temp APKs removed; device back on the launcher with the app updated and the
   service bound.
5. **Alert investigated (owner-reported).** The Google Cloud email was the RESOLUTION notice
   of the known "callable rejection storm" alert (closed 19:28:02Z), driven by the
   owner→Arsene `RECIPIENT_KEY_STALE` retry loop (installation `1c0db12d…`, ADR #329
   decision 4) — not a new fault and unrelated to the category/protection functions.

## 2026-12-12 wrap — function redeploy, v64 publication, and the v63 channel regression (X6532)

**Functions redeployed (2026-12-12 20:31 EAT).** The ADR #332 scope/categoryIds wake revision
was working-tree only; the deployed bundles were pre-revision (proven earlier by downloading
the GCS source zips and byte-diffing). Eight functions updated in us-central1:
`setCategoryConsent`, `submitCategoryEvents`, `getCategoryInbox`, `deleteMyCategoryData`,
`categoryNotifyTrigger`, `categoryNotifySweep`, `categoryRetentionSweep` and
`submitProtectionHeartbeat` (the heartbeat bundles category-inbox). Every deployed zip was
re-downloaded from `gcf-v2-sources-913808045052-us-central1` after the deploy and byte-diffed
against the repo: all three changed files identical, and a whole-bundle sweep of every
`.js`/`.json` file (node_modules excluded) showed 0 diffs.

**Published v64/1.1.62.** `artifact-v64` prerelease (53,427,353 bytes, SHA-256
`974a35681ea368bf4d954c3755e1f5bbc8ccfc8d24026728b3a0a72624b5624c`) + `policy-000036`
latest (sequence 36, OFFER 64/1.1.62, rollout 100, cohort salt `f77dac9a518522e5bebab6200db2c336`)
carrying the envelope and the four dataset metadata assets re-attached from policy-000035.
Verified: anonymous APK download byte-exact, live envelope byte-identical to the signed local
copy, `latest` redirect serves `policy-000036`, all four `latest/download/dataset-*.json`
byte-identical to the policy-000035 originals. Publisher state {36, 64}. The v64 build was
made with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`.

**Found and fixed during this wrap: artifact-v63 was channel-less.** The phone's Settings →
Updates read "This build has no update channel" on the installed v63. Proven against the
installed APK: `pm path` pull, all seven dex files scanned, zero occurrences of
`Musila-ke/MyExodus-Releases`; the installed size (53,406,573) equals artifact-v63's asset,
so the published v63 build itself shipped without the `-P` property. The v62→v63 transfer at
13:13 on 2026-12-12 was initiated by the channel-carrying v62 build, which is why the update
still worked while the resulting install could not check again. v64 restores the channel;
a channel-enabled v63 was rebuilt from HEAD `f8c1cb7` in a throwaway worktree and installed
with `install -r` so the #37 leg exercises the real in-app updater.

## v65 wrap (2026-12-12) — selected-partner scoping, recent-changes redesign, v65 publication (X6532)

**Shipped (ADR #333).** `getCategoryInbox` accepts an optional `pairId` and scopes every
section (digests, protection status, live sharing state, sharing events) to that one pairing;
a scoped pairing that is gone or inactive fails `permission-denied`/`PAIRING_INACTIVE`, so
the page shows couldn't-load + Retry instead of an empty page that implies nothing is shared.
The app always sends the hub's resolved pairing, and `CategoryReportsView` treats `pairId`
as a fetch key, so a roster switch while the reports subpage is open (#96 keeps it open)
refetches the whole report rather than repainting the old partner's data under the new
context line. The Recent sharing changes card was redesigned per the owner's clarity ask:
title behind a divider, 16dp row rhythm, leading on/off glyph (sentence still states the
direction; never tint alone), sentence in onSurfaceVariant, timestamp in labelSmall. All
text scales through the theme typography by window width class (no hardcoded sizes).

**Backend.** `getCategoryInbox` deployed to us-central1 and the deployed zip re-downloaded
from `gcf-v2-sources-913808045052-us-central1` and byte-diffed identical to the repo.
Functions `npm test` 297/297; `npm run test:category-inbox` on the real Firestore emulator
24/24 (new test: pair A vs pair B vs legacy all-pairs read vs terminated scoped pair).

**Client verification.** Full JVM unit suite exit 0 on the final sources; Android lint alone
exit 0; instrumented `CategoryReportsViewTest` 7/7 on MyExodus_API37 (API-37 AVD, BUILD
SUCCESSFUL, exit 0), including `partnerSwitch_refetchesTheReportForTheNewPair` and the three
page states, day compression, disclosure caps and sharing-state/change rendering.

**Build.** `versionCode=65`, `versionName=1.1.63`, minSdk 26, targetSdk 36, release-signed
(certificate SHA-256 `8f881880…854b`), 53,427,353 bytes, SHA-256
`b543605e599ad1701250b942aa3b58581d7abb3bf6e8730e7946cddd21e88e0e`; the pinned repository
string is present in the packaged dex. Installed on the X6532 with `install -r` over v64
(leg data preserved).

**Device legs (X6532 on 65/1.1.63).** Partner hub → Switch: with Ceo Arsene selected the
reports page showed Social media / Adult content / Betting, "Shared", the Unknown protection
card and the redesigned Recent sharing changes
(`app/docs/evidence/2026-12-12-v65-report-arsene-x6532.png`), with the digest empty state
below (`app/docs/evidence/2026-12-12-v65-report-arsene-empty-x6532.png`). Switching to Alpha
refetched to "No category reports are shared with you right now", "Not shared" and no changes
card (`app/docs/evidence/2026-12-12-v65-report-alpha-x6532.png`); switching back to Arsene
refetched the scoped report
(`app/docs/evidence/2026-12-12-v65-report-switch-back-arsene-x6532.png`). Settings → Category blocking consent repair: the toggle
flipped OFF changed nothing server-side (the stored state was already false, so by the ADR
#332 diff gate no event and no wake were emitted — the partner's page already said "Not
shared"); flipping it back ON set `categorySharingConsent/WRtLqZ96fTYXmu32qZDMkzwq6MH2`
`protectionSharing=true` (`updatedAtMs 1797102927228`) and emitted exactly one targeted
`PROTECTION_ON` event (id `32e233c7-0efd-4b0e-b87d-ff6e76c06fb4`); its wake outbox row read
`status=SENT, attempts=1, dispatchKind=sharing`. Physical delivery to Arsene's handset
remains the standing BLOCKED item (no partner handset in this window; SENT covers the
rig/dispatch path).

**Published v65/1.1.63.** `artifact-v65` prerelease (asset `app-release.apk`, 53,427,353
bytes, anonymous download SHA-256 byte-exact to the build above) + `policy-000037` latest
(sequence 37, OFFER 65/1.1.63, rollout 100, cohort salt `5f72dc57fd8afa0ea20f703e0a7adb15`)
carrying the envelope (SHA-256
`d21cd29c7fcd8c2f0a5b3535825af031d2529ab9050d91274627d2711a4b3b05`, byte-identical to the
signed local copy) and the four dataset metadata assets re-attached from policy-000036
(byte-identical). `latest/download/update-manifest.json` serves the v65 envelope; the latest
redirect resolves to `policy-000037`. Publisher state {37, 65}. The build was made with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`.

**#37 status.** The phone already ran v65 at publication (installed by `install -r`), so the
v65 build's in-app installation of the NEXT release is the first live proof that a
self-update keeps `ACCESS_RESTRICTED_SETTINGS` allowed and the accessibility service bound;
until that transfer happens the leg is recorded as pending, not passed. `accelerometer_rotation=0`
was re-verified at the end of the injected-input session (`scripts/rotation-guard.sh`).

**Published v66/1.1.64.** `artifact-v66` prerelease (asset `app-release.apk`, 53,427,353
bytes, anonymous download SHA-256 `c496c977548d973993a08ee38acdd2feb96d78fa4207454933899fc994046c94`
byte-exact to the local build) + `policy-000038` latest (sequence 38, OFFER 66/1.1.64,
rollout 100, cohort salt `3f269e95a53c4cd83921f47faf25e1a6`) carrying the envelope (SHA-256
`8e42491ccf1656172a692bfe97ad9dff2a059f7901e832a13b34bb480815e335`, byte-identical to the
signed local copy) and the four dataset metadata assets re-attached from policy-000037
(byte-identical). `latest/download/update-manifest.json` serves the v66 envelope; the latest
redirect resolves to `policy-000038`. Publisher state {38, 66}. The build was made with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`.

**#37 proof PASSED on the X6532 (2026-12-12 23:34, v65 → v66 in-app self-update).** The
Settings → Updates row → "Check again" resolved policy-000038; the on-toggle auto-download
fetched and verified 1.1.64 ("The download is verified. Android will show its install
screen.", 50.9 MB); Install entered the system installer (Play Protect scan passed — "This
app looks safe") and completed the package replace. Post-install: `versionCode=66`,
`versionName=1.1.64`, `installerPackageName=com.example.myexodus`, `firstInstallTime=2026-11-15
17:13:06` unchanged; `appops get com.example.myexodus ACCESS_RESTRICTED_SETTINGS` → `allow`;
`dumpsys accessibility` → the service enabled and bound as "MyExodus blocker" (a momentary
Crashed entry during the package replace cleared itself); `logcat -b crash` clean for the
app; EnforcementForegroundService (`isForeground=true`), DnsSinkholeVpnService and
BlockerAccessibilityService all running; the app relaunched with the "MyExodus is now on
version 1.1.64" dialog and Settings shows Updates "Up to date, checked 2 minutes ago" /
About "Version 1.1.64". Evidence:
`app/docs/evidence/2026-12-12-v66-update-verified-x6532.png`,
`2026-12-12-v66-post-update-x6532.png`, `2026-12-12-v66-settings-version-x6532.png`.
`PACKAGE_SOURCE_OTHER` is confirmed; no revert to `DOWNLOADED_FILE`. `accelerometer_rotation=0`
re-verified at the end of the injected-input session (`scripts/rotation-guard.sh`).
