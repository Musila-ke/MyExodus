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
