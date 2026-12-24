# Device evidence — update-swap a11y waiver, v88 (X6532, 2026-12-24)

Device: Infinix X6532, Android 14 (API 34), USB ADB serial `12637704AA018447`.
Release build only (v88/1.1.86, versionCode 88, installed over v87 with `install -r`).
Every input session ended with `scripts/rotation-guard.sh 12637704AA018447`
(`accelerometer_rotation=0`, `user_rotation=0`).

## Defect (owner report 2026-12-24)

Arsene's partner card went Limited with an "accessibility isn't running" alert 8 s after
an in-app update finished and returned to Active seconds later, with no user toggle.
The fresh post-update process's first monitoring snapshot read the accessibility grant
FALSE during the package swap, the ADR #323 rebind grace was skipped (`platformEnabled`
false), and the snapshot claimed ACCESSIBILITY lost. Fix: ADR #354 — the update swap is
a third rebind transient; `justUpdated` (`PackageInfo.lastUpdateTime` inside 60 s) waives
the grant read inside the same monotonic rebind window, and
`permissions: a11y_update_swap_waived` records a waiver once per process.

## PASSED — physical device

APK: `app-release.apk` 53,500,909 B, SHA-256
`c899b38cd4b5a9269903ab7fb95be308fb87969d00bea7f68a654ef0279cbb66` (the digest signed in
`policy-000060`; anonymous download byte-exact), installed with `install -r`.

1. **Install + read-off premises.** `dumpsys package com.example.myexodus` →
   `versionCode=88`, `versionName=1.1.86`, `lastUpdateTime=2026-12-24 13:56:13` (fresh
   install stamp — the `packageJustUpdated` input on a real device). Upgrade dialog
   "MyExodus is now on version 1.1.86" (`evidence/2026-12-24-v88-upgrade-dialog-x6532.png`);
   Settings → About "Version 1.1.86" and Protection "Everything we can check is on"
   (`evidence/2026-12-24-v88-settings-protection-about-x6532.png`); home chip "Protecting"
   (`evidence/2026-12-24-v88-home-protecting-x6532.png`).
2. **Post-upgrade restart + health.** `EnforcementForegroundService isForeground=true`
   (notification channel `protection_status`); `DnsSinkholeVpnService` running; `tun0`
   `<POINTOPOINT,UP,LOWER_UP>`; `BlockerAccessibilityService` enabled + bound
   (`dumpsys accessibility`); `logcat -b crash -d` empty.
3. **Ledger after upgrade** (support report, 2026-12-24 local):
   `13:56:33 vpn: start` → `13:56:34 blocking: a11y_connected` → `13:56:36 vpn: active` →
   `13:56:38 vpn: safesearch_on (udp53_only)` → `13:56:43–53 partner: push_registration
   (ok_eligible)` (`evidence/2026-12-24-v88-ledger-post-upgrade-x6532.png`). No
   `permissions: gap_raised_a11y` row; no partner gap raised. No
   `permissions: a11y_update_swap_waived` row on this leg: the service re-bound ~1 s after
   the restart and the grant probe read enabled, so the waiver condition did not fire.

## Honest limits

- `adb install -r` is not the in-app updater path; the waiver itself (probe reading false
  during the swap) is proven by JVM tests only (`ProtectionChecksTest` 12/12,
  `MonitoringSnapshotRecorderTest` 18/18). What this leg proves: the fixed build installs
  over v87, restarts clean, re-binds accessibility, and raises no false gap around the
  update.
- `permissions: a11y_update_swap_waived` logging was not exercised on the device (its
  trigger condition did not occur); covered by the recorder test.
