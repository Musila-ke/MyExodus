# Device evidence 2026-12-22 — Remote telemetry pipeline live proof + YouTube Strict switch (X6532 release, API-37 AVD release)

ADR #349 (observability triple-verify). Release artifact: v85 / 1.1.83, 53,498,545 bytes,
SHA-256 `b77c5399b1ccb3d5820a5b2057349b90e56417e669b13e7275e559c752331bc6`.

## 1. X6532 physical — live `ingestTelemetry` upload (2026-12-22)

Device: Infinix X6532, Android 14 (API 34), wireless adb `192.168.0.106:5555`.

- `install -r` of the built v85 release APK over v84: `lastUpdateTime` 2026-12-22 17:05:42,
  `firstInstallTime` 2026-11-15 17:13:06 preserved. MainActivity launched.
- Firestore `telemetryEvents` queried with the owner's access token (`documents:runQuery`,
  `receivedAtMs DESC`): **500 rows** arrived in 5 call batches of 100 (`receivedAtMs`
  1797948372353 / 1797948373863 / 1797948374867 / 1797948375923 / 1797948377467 — the
  entire 500-row ledger cap drained in ~5 s), all with `appVersionCode` 85,
  `appVersionName` 1.1.83, `oem` INFINIX, `api` 34.
- 8 areas present: vpn 157, blocking 78, domain_usage 46, domain_intel 10, permissions 4,
  update 3, backup 1, partner 1; 22 distinct codes; `atMs` span 1797781657126 →
  1797948362663 (the retained 30-day window of the device ledger).
- Doc id sample `telemetryEvents/elH36jDzTQSEEYDqBzaug0__fe6b0c2cadb64268` (deterministic
  `${installId}__${eventId}`; `installId` = Firebase Installations id). `expiresAtMs −
  receivedAtMs` = 2,592,000,000 ms (30 days exactly), cleaned by daily `cleanupTelemetryEvents`.
- Every `detail` token is closed vocabulary (e.g. `usage_access+overlay_degraded_no_detection`,
  `unauthenticated`, `seq_4`, `exception_FirebaseFirestoreException` — no free text, no
  exception message, no hostname).
- The device's own ledger row `telemetry/upload_deferred (unauthenticated)` (guest mode on
  the X6532) is the worker self-observation path; signed-in upload succeeded instead.

## 2. API-37 AVD — YouTube Strict switch (2026-12-22)

Device: `MyExodus_API37` (emulator-5554), fresh release v85/1.1.83 install (old v81 debug
uninstalled first, `cmd package compile -m speed -f com.example.myexodus`), guest mode,
VPN consent granted via Rules → Add website → Turn on → Connection request OK; then backed
out to Settings → Category blocking (screens driven by on-device `screencap`, no uiautomator).

- **Baseline:** header "Off", "Site list version 4", all four category switches off.
- **Adult content ON:** tap Adult content switch → dialog "Turn on Adult content blocking?"
  → Turn on. Header flips to "On for plain DNS only"; the Adult card expands showing
  "Share with partner" (off) and "Restrict YouTube" (default ON).
- **Tunnel start:** opening the Rules tab triggered
  `MyExodusVpnLifecycle: starting website tunnel (live website rules present)`
  (17:24:13.606); `tun0` up `192.0.2.1/32`.
- **ON (default) mapping:** `ping www.youtube.com` → `restrict.youtube.com (216.239.38.120)`;
  `www.google.com` → `forcesafesearch.google.com (216.239.38.120)`. Ledger rows recorded
  on the first queries: `vpn/safesearch_on (udp53_only)` 17:24:21,
  `vpn/safesearch_hit (youtube_strict_cname_udp53)`, `vpn/safesearch_hit
  (google_search_cname_udp53)`.
- **Restrict YouTube OFF:** switch off (screenshot); cached answers held briefly, then
  `www.youtube.com` → 142.251.153.4 (normal), `m.youtube.com` → 142.251.47.46,
  `youtube.com` → 142.251.154.4, `music.youtube.com` → 142.251.154.4, `youtu.be` →
  142.251.216.14, `www.youtube-nocookie.com` → youtube-ui.l.google.com (142.251.47.238);
  `www.google.com` stayed `forcesafesearch.google.com` (other SafeSearch sites stay
  restricted, matching the row copy). No `safesearch_off` ledger row is expected: the
  latch keys on `safeSearchActive` (Adult category), which stayed on.
- **Restrict YouTube ON again:** mapping returned after the resolver cache expired
  (17:28:46): `www.youtube.com` → `restrict.youtube.com (216.239.38.120)`;
  `www.google.com` → `forcesafesearch.google.com`; `safe.duckduckgo.com` mapped.
- Left ON. Rotation guard `emulator-5554 accelerometer_rotation=0 user_rotation=0`.

No physical-device input was injected on the X6532 in this leg (install + `am start` only),
so its rotation setting was not touched.
