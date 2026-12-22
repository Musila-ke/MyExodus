# Device evidence 2026-12-22 — Private DNS strict predicate + settings deeplink (X6532, release builds)

Owner requests 2026-12-22: (1) explain why Arsene's partner card flips between Limited and
Active without him toggling Private DNS; (2) when a Private DNS hostname really bypasses
filtering, warn the user and send them straight to the screen that holds the Private DNS
setting — different per OEM. ADR #348. Device: Infinix X6532, Android 14, wireless adb
`192.168.0.106:5555`.

## 1. Arsene support-report trace (samsung SM-A135F, Android 34, app 1.1.79 (81))

Report `myexodus-support-report (1).txt`, generated 2026-12-22 10:22:57 (Africa/Nairobi).

- **Phase 1 — upstream-DNS cycles (2026-12-18 21:23:45 → 2026-12-21 15:21:52 EAT).**
  Repeated `vpn: dns_upstream_exhausted (v4)` → `vpn: degraded (DNS_UPSTREAM_UNREACHABLE)`
  → `vpn: active` rows (first at line 6, last `vpn: active` 15:21:52). Each state change
  enqueues an immediate protection heartbeat (`evaluateHealth` →
  `enqueueProtectionHeartbeatNow`), so the partner card flips Limited ↔ Active with no
  user action — this is the flapping the owner asked about.
- **Phase 2 — persistent PRIVATE_DNS_ACTIVE (2026-12-21 16:49:31 → 2026-12-22 09:24:31 EAT).**
  `vpn: degraded (PRIVATE_DNS_ACTIVE)` at report lines 476 (16:49:31), 483 (20:53:26,
  after `vpn: start` 20:53:24), 493 (23:22:40, after `vpn: start` 23:22:38 and a
  `DNS_LOOP_DOWN` row), 498 (00:59:23, after `vpn: start` 00:59:22), 504 (09:24:31, after
  `dns_upstream_exhausted (v4)` 09:14:38 and `(v6)` 09:14:41). Also
  `vpn: safesearch_on (udp53_only)` at 20:53:26, 23:22:42, 03:55:23.
  Under the v81 predicate (any non-empty mode other than `off`/`unknown` ⇒
  PRIVATE_DNS_ACTIVE) this says the phone's `private_dns_mode` was a non-off mode — either
  Automatic (opportunistic) or a hostname; the report does not record which.
- **Install rows.** 2026-12-21 23:21:51 `update: install_committed (seq:52_ver:81)` →
  23:22:36 `update: install_status (seq:52_ver:81_0_message_INSTALL_SUCCEEDED:_Session_installed)`
  — the in-app update to v81/1.1.79 installed. Report tail: 2026-12-22 10:22:37
  `domain_intel: dataset_metadata_ok (seq_4)`.
- **Firestore read after the report (2026-12-22).** protectionStatus doc
  `aE9Ai9k6KgdsFIqnH0A17R7zwnr2`: state ACTIVE, appVersion 1.1.81 (v83), freshness FRESH,
  datasetSequence 4, updateTime 2026-12-22 10:08:06Z (13:08 EAT), lastReceivedAtMs
  1797934085919 (10:08:05Z). Partner doc "Ceo Arsene" `WRtLqZ96fTYXmu32qZDMkzwq6MH2`
  (installationId elH36jDzTQSEEYDqBzaug0): state ACTIVE, appVersion 1.1.81, FRESH,
  datasetSequence 3, updateTime 10:29:24Z, lastReceivedAtMs 1797935363991 (10:29:23Z).
  The v84 hostname-only predicate was not yet published, so v83's predicate still flagged
  any non-off mode — engine ACTIVE on 1.1.81 therefore means the phone's mode was
  off/unknown by 13:08 EAT, i.e. the phone had updated to v83 and the Private DNS mode had
  been switched off.

## 2. X6532 pre-fix probe (v83/1.1.81)

- Hostname (`one.one.one.one`): lookups bypass the sinkhole — `www.yandex.com` 5.255.255.77,
  `www.google.com` 142.251.150.119, `www.youtube.com` 142.251.154.4.
- Switching `off` → `opportunistic` logged `MARKER: vpn-state DEGRADED PRIVATE_DNS_ACTIVE`
  at 13:16:49.474 EAT — v83's predicate flagged Automatic as a bypass (the false "Limited").
- Under opportunistic the sinkhole mapping stayed in force: `duckduckgo.com` →
  `safe.duckduckgo.com`; `bing.com` → `ax-0007.ax-msedge.net` (150.171.28.16);
  `www.yandex.com` → `familysearch.yandex.ru` (213.180.193.56); `www.google.com` →
  142.250.75.110.
- Restoring `off` → `forcesafesearch.google.com` again.

## 3. v84/1.1.82 device leg (2026-12-22, rebuilt APK with the deeplink chain)

Build: `:app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
(BUILD SUCCESSFUL 2m 51s). `app-release.apk` 53,465,701 B, SHA-256
`e704161bf6d7cf07dfce38edc4ff85e991451f84cf777e4e943386278719db06`; aapt
`versionCode='84' versionName='1.1.82' ... compileSdkVersion='37'`; channel string
`Musila-ke/MyExodus-Releases` in classes4.dex; apksigner V2 cert SHA-256
`8f88188070952dde4c490a01ce8aa0407e9172ee4bbc035693ea795ab598854b`.

Install: `adb install -r` over the earlier v84 build (installed hash `2e6511ca…a35bf`,
lastUpdateTime 14:02:10) → Success; installed `base.apk` SHA-256
`e704161b…db06`; versionCode 84 / versionName 1.1.82; lastUpdateTime 2026-12-22 14:36:47;
firstInstallTime 2026-11-15 17:13:06 preserved.

**Hostname leg** (`private_dns_mode=hostname`, specifier `one.one.one.one`):

- Settings tab row: "Category blocking / On, but Private DNS bypasses it".
- Category blocking card header "On, but Private DNS bypasses it"; the new copy
  (`categories_private_dns_fix`): "Private DNS is set to a hostname, so lookups go to that
  resolver and category blocks are skipped. In system settings open Private DNS (usually
  under Network & internet, Connections, or More Connections; or search Settings) and
  choose Off or Automatic."; button "Open settings", content-desc "Open settings, Private
  DNS" (`bounds [80,935][273,1031]`).
- Tapped the button → `topResumedActivity=ActivityRecord{… com.android.settings/.Settings$ConnectedDeviceDashboardActivity}`.
  Screen title "More Connections"; rows: Airplane mode, VPN (MyExodus), **Private DNS
  (one.one.one.one)**, Cast, USB, Printing, Connection preferences, Quick Share.
- Tapped the Private DNS row → "Select Private DNS Mode" dialog (Off / Automatic /
  Private DNS provider hostname `one.one.one.one` / Cancel / Save). Back ×2 returned to
  the app; `private_dns_mode` unchanged (`hostname`).
- Rules tab (`am start … -e extra_start_tab Rules`): 32 website rules, all "Always on";
  no Private DNS banner — the Rules engine banner is gated on a live daily-limited
  website rule (`hasLimitedSiteRule`, S9.4; covered by `SiteLimitTest`), and this device
  has none.

**Opportunistic leg** (`settings put global private_dns_mode opportunistic`):

- `MARKER: vpn-state ACTIVE` at 14:38:26.686 (pid 24806) — the DEGRADED state cleared.
- Settings row and card header: "On for plain DNS only"; no fix copy and no Open
  settings button on the card.
- Sinkhole mapping still works: `duckduckgo.com` → `safe.duckduckgo.com` (20.207.72.188);
  `bing.com` → 150.171.28.10; `www.yandex.com` → `familysearch.yandex.ru`
  (213.180.193.56); `www.google.com` → `forcesafesearch.google.com` (216.239.38.120);
  `www.youtube.com` → 142.251.155.4 (unmapped).

**Off restore** (`settings put global private_dns_mode off`):

- mode `off`; `www.google.com` → `forcesafesearch.google.com` (216.239.38.120);
  `duckduckgo.com` → `safe.duckduckgo.com` (20.207.72.188); UI "On for plain DNS only";
  no new state marker (engine stayed ACTIVE).

**Close-out:** crash buffer empty; KEYCODE_HOME; rotation guard
`accelerometer_rotation=0 user_rotation=0`; phone left with `private_dns_mode=off`.

## 4. Deeplink research evidence (for the chain)

- AOSP 14 Settings manifest (`raw.githubusercontent.com/aosp-mirror/platform_packages_apps_settings/android14-release/AndroidManifest.xml`,
  fetched 2026-12-22): both `android.settings.WIRELESS_SETTINGS` and
  `android.settings.AIRPLANE_MODE_SETTINGS` map to `.Settings$NetworkDashboardActivity`
  (`network_dashboard_title`, `FRAGMENT_CLASS com.android.settings.network.NetworkDashboardFragment`).
- XOS (X6532) resolution (2026-12-22): no `PrivateDnsSettingsActivity` in
  `com.android.settings` (`dumpsys package com.android.settings`); `cmd package
  query-activities -a android.settings.PRIVATE_DNS_SETTINGS` → "No activities found";
  `android.settings.AIRPLANE_MODE_SETTINGS` → `com.android.settings/.Settings$ConnectedDeviceDashboardActivity`
  ("More Connections", the screen carrying the Private DNS row);
  `android.settings.WIRELESS_SETTINGS` → `com.android.settings/.Settings$NetworkDashboardActivity`
  (no Private DNS row).
- Samsung One UI: no public manifest for the action mapping was found (searches returned
  AOSP sources only); an old Galaxy device threw `ActivityNotFoundException` on settings
  actions, which the chain handles by falling through to the next entry. Not
  device-verified — no Samsung handset in hand.
