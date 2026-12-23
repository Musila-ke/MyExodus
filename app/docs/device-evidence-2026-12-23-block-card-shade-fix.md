# Device evidence — block-card shade fix, v87 (X6532, 2026-12-23)

Device: Infinix X6532, Android 14 (API 34), over wireless ADB (`192.168.0.106:5555`).
Release build only (v87/1.1.85, versionCode 87, installed over v86 with `install -r`).
Every input session ended with `scripts/rotation-guard.sh 192.168.0.106:5555`
(`accelerometer_rotation=0`, `user_rotation=0`).

## Defect (owner report 2026-12-23)

"All I had to do was bring down my notification tray… Then the rule page just
disappeared." XOS reports the notification shade as a `TYPE_SYSTEM` window of
`com.android.systemui`; the blocker's protected-surface branch hid the standing wall on
shade expand, and the card never returned after collapse without a fresh DNS query.
Fix: ADR #353 — persistent walls stay over non-displacing protected surfaces; only
displacing emergency surfaces (dialer, call UI, keyguard, overlay type) still hide them.

## PASSED — physical device

APK: `app-release.apk` 53,500,909 B, SHA-256
`2103009b2371b291bdb5ca3c9fad6c7756940352d6a09be167277bce55519128`, signed by the release
identity (certificate SHA-256 `8f881880…854b`); installed with `install -r`
(versionCode=87, versionName=1.1.85); the app's own upgrade dialog read "MyExodus is now on
version 1.1.85"; Settings → About shows Version 1.1.85.

1. **Card raises — Chrome, `4hu31v.com`.** `am start -a android.intent.action.VIEW -d
   https://4hu31v.com com.android.chrome` → `MyExodusBlocker: category card show
   host=4hu31v.com fg=com.android.chrome pageHost=4hu31v.com cats=2`; `MyExodusOverlay:
   shown display=0 gen=3 content=CategoryBlocked bind=58ms attrs=0ms window=245ms`; screen
   `evidence/2026-12-23-v87-card-before-shade-x6532.png` ("4hu31v.com is blocked … (Adult
   content)").
2. **Shade expand keeps the wall.** `adb shell cmd statusbar expand-notifications` →
   `mCurrentFocus=Window{… NotificationShade}`; NO `MyExodusOverlay: hidden …
   content=CategoryBlocked` line in the logcat window after the shade opened
   (`logcat -d -s MyExodusOverlay | grep hidden | grep CategoryBlocked` → 0); the
   diagnostics ledger recorded `2026-12-23 15:14:37 blocking: wall_kept_protected`
   (on-device support report, `evidence/2026-12-23-v87-wall-kept-protected-ledger-x6532.png`).
   (Screencap taken while the shade held focus does not include the shade layer on XOS:
   `evidence/2026-12-23-v87-during-shade-focus-x6532.png`.)
3. **Shade collapse — card still standing.** `cmd statusbar collapse` → focus back to
   `com.android.chrome/ChromeTabbedActivity`; `MyExodusOverlay` log shows no hidden event
   for the wall; screen `evidence/2026-12-23-v87-card-after-shade-x6532.png` still shows the
   4hu31v.com `CategoryBlocked` card.
4. **Home then return — card back.** `input keyevent KEYCODE_HOME` → XOSLauncher focus;
   relaunch Chrome (`am start -n com.android.chrome/com.google.android.apps.chrome.Main`) →
   ChromeTabbedActivity focus; screen `evidence/2026-12-23-v87-card-after-home-return-
   x6532.png` shows the card standing again over the same tab.
5. **Back — leaves the app.** `input keyevent KEYCODE_BACK` in Chrome → XOSLauncher focus
   (Chrome's task had no back stack — the card lifts with the app, as before; returning
   re-raises, per step 4).
6. **Rotation guard.** `rotation guard: 192.168.0.106:5555 accelerometer_rotation=0
   user_rotation=0`.

## Unit coverage (JVM suite)

- `EmergencyExclusionManagerTest.notificationShade_doesNotDisplaceOverlays`,
  `emergencySurfaces_displaceOverlays`, `displacesOverlay_fallbackDialersOnlyWhenLiveSourcesEmpty`.
- `BlockerAccessibilityServiceConstructionTest.protectedSurfaceHidesOverlay_keepsEveryPersistentWallForANonDisplacingSurface`.
- Full JVM suite BUILD SUCCESSFUL (17m 31s, 0 failures); `:app:lintDebug` alone "No issues
  found.".

## Not exercised on device (stated, not claimed)

- **Next-meeting.org unblocked (dataset sequence 5).** `policy-000057` offering the
  sequence-5 dataset published 2026-12-23; the X6532 carried sequence 4 at the time of this
  leg — activation is pending the device's 24 h dataset check slot (ADR #351).
- **Rule-change ordering with a live partner event (ADR #352).** Covered by JVM tests only;
  the X6532 leg proves the v37→v38 database migration over a live install (the app opened
  and ran normally after the upgrade), not a delivered same-minute partner event.
- **In-app self-update v86 → v87.** This install was `install -r`; the update channel is
  verified anonymously (policy-000059 live manifest byte-exact, dataset metadata check ok,
  artifact download byte-exact) and the self-update path is unchanged from prior device legs.
