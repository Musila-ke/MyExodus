# Device evidence — ADR #345 live repro: offline dataset check, URL-scanner off-main tree reads, residual main-thread reads (AVD, 2026-12-21)

Device: AVD `MyExodus_API37` (`android-37.0/google_apis/x86_64`, API 37, userdebug, serial
`emulator-5554`; `adb root` active; cold boot on the 8 GB host, no Gradle concurrent). The
offline-crash pair ran on release builds (v79/1.1.77 then v81/1.1.79 `install -r`); the
scanner evidence ran on the v81 debug build of dev HEAD `3de3d6a` (versionCode 81 /
versionName 1.1.79, debuggable, pid 7612). `uiautomator dump` destroys/rebinds the
accessibility service on this AVD (two early service destroys coincided with dumps; recovered
by clearing and re-setting `enabled_accessibility_services`) — no dump was used during these
runs. Every input session ended with `scripts/rotation-guard.sh emulator-5554`
(`accelerometer_rotation=0`, `user_rotation=0`). The X6532 stress leg (release v81) was run
earlier the same day (6 rapid Chrome URL opens: pid unchanged, 0 `am_anr`, crash buffer
empty).

## Part 1 — offline dataset check: v79 FATAL reproduced, v81 closed failure

**v79/1.1.77 (fresh install, release).** Network cut (`cmd connectivity airplane-mode
enable`; `airplane_mode_on=1`, ping fails). Opened Settings → Category blocking with the
dataset check due → process died at 16:42:08.553:

- `logcat -b events`: `am_crash: [5198,0,com.example.myexodus,552091204,android.system.GaiException,android_getaddrinfo failed: EAI_NODATA (No address associated with hostname),Linux.java,-2,0]`
- dropbox `data_app_crash` stack: `java.net.UnknownHostException` ←
  `DatasetDownloader.open(DatasetDownloader.kt:201)` ← `fetchEnvelope(29)` ←
  `DatasetUpdater.check(72)` ← `checkIfDue(58)` ← `requestCheckIfDue$1.invokeSuspend(50)`

**v81/1.1.79 (`install -r` over v79, still offline).** Same screen, same state:

- `12-21 16:48:20.001  5668  5753 W MyExodusDatasetUpdater: dataset check failed: metadata_unreachable`
- pid alive; crash buffer empty; no new `am_crash`; screen renders "No site list installed yet".
- `domain_intel_update.xml`: `failures=1`, `last_failure=metadata_unreachable`,
  `observed_elapsed_ms=953701`, `observed_wall_utc=1797860899858`,
  `next_check_utc=1797885395199` (6 h backoff + jitter armed).
- `diagnostics_ledger.xml`: `{"t":1797860900000,"a":"domain_intel","c":"metadata_unreachable"}`.

## Part 2 — URL-scanner tree reads off the main thread (v81 debug build)

**Live discovery and scans (Chrome, pid 7612):**

- 17:06:57.556 `D MyExodusUrlScan: address bar discovered: com.android.chrome -> com.android.chrome:id/url_bar`
- 17:07:01.531 `I MyExodusUrlScan: url scan gen=3 focused=false 'example.com' -> Allow`
  (repeat 17:07:02.215)
- 17:07:43.824 `url scan gen=3 focused=false 'wikipedia.org' -> Allow`
- 17:08:05.623–17:09:22.663 `url scan gen=3 focused=false 'en.wikipedia.org/wiki/Android_(operating_system)' -> Allow`
- Collapsed-toolbar scroll (expected fail-open no-op): 17:07:21.424 `url scan no-op: no
  address-bar text for com.android.chrome (com.android.chrome:id/url_bar) root=com.android.chrome`

**SIGQUIT captures (`kill -3 7612`; traces in `/data/anr/`):**

- `trace_03` (17:07:58.225): `MyExodusUrlTree` tid=68 blocked in `BinderProxy.transactNative`
  inside `IAccessibilityServiceConnection$Stub$Proxy.findAccessibilityNodeInfosByViewId` ←
  `AccessibilityInteractionClient.findAccessibilityNodeInfosByViewId` (line 773) ←
  `AccessibilityNodeInfo.findAccessibilityNodeInfosByViewId` (line 2295) ←
  `BrowserUrlScanner.defaultExtractUrlField(BrowserUrlScanner.kt:360)` ←
  `onContentChanged$…(BrowserUrlScanner.kt:179)`; `DumpLatencyMs: 6875.86`. `main` in the
  same dump idles in `MessageQueue.nativePollOnce`/`Looper.loop` (`DumpLatencyMs: 0.45`).
- `trace_05` (17:12:29.598): the same blocked stack on `MyExodusUrlTree` tid=13,
  `DumpLatencyMs: 8313.51`; `main` idle in `Looper.loop`, `DumpLatencyMs: 0.454969`.
- `trace_04` (17:08:10.160): cached `MyExodusUrlTree` pool at 4 threads during the blocked
  burst (tid 13/14/27/68), all TimedWaiting in `ThreadPoolExecutor.getTask`;
  `trace_06` (17:12:38.940): back to 1 `MyExodusUrlTree`.

**`flagReportViewIds` not needed [Certain, SDK android-36 sources].** The flag only gates
`viewIdResourceName` in `View.createAccessibilityNodeInfo` (View.java:11418-11425). The
view-id lookup resolves without it via `Resources.getIdentifier` +
`findViewByPredicate(AddNodeInfosForViewId)` (AccessibilityInteractionController.java:
470-520; `AddNodeInfosForViewId.test` 1809-1815 checks id + shown +
`isVisibleToAccessibilityService`). `accessibility_service_config.xml` keeps
`flagRetrieveInteractiveWindows` only.

## Part 3 — residual main-thread reads (ADR #345 Honest limits): captured live

**Storm (17:12:21–17:13:06 EAT):** 5 rounds of `am start -a android.intent.action.VIEW -d
"https://en.wikipedia.org/wiki/Special:Random" com.android.chrome` + `KEYCODE_HOME`
(0.5 s spacing) with two `kill -3` samples. The guest CPU saturated (dropbox CPU-pressure
`some avg10=99.63 avg60=92.07`); Chrome itself ANR'd twice (`anr_2026-12-21-16-51-02-009`
and `anr_2026-12-21-17-13-05-737`, `am_anr: [0,7151,com.android.chrome,… Input dispatching
timed out … Waited 5025ms for FocusEvent(hasFocus=true))]` at 17:13:04.735).

**`trace_06` (17:12:38.940) — main inside the residual read:**

- `main`: `onAccessibilityEvent(BlockerAccessibilityService.kt:198)` →
  `windowFor(BlockerAccessibilityService.kt:1375)` → `AccessibilityService.getWindows`
  (AccessibilityService.java:1074) → `AccessibilityInteractionClient.getWindows` (line 469)
  → `getWindowsOnDisplay` (line 480) → `getWindowsOnAllDisplays` (line 521) →
  `IAccessibilityServiceConnection$Stub$Proxy.getWindows` (line 1379) →
  `BinderProxy.transactNative` (`__ioctl` / `IPCThreadState::transact`); `DumpLatencyMs:
  0.258385`.
- Consequence in the log: the WSC event line is `17:12:39.704 event
  pkg=com.google.android.apps.nexuslauncher type=32 winId=107` and its decision `17:12:43.828
  decide com.google.android.apps.nexuslauncher gen=4 -> Allow` — 4.1 s event→decision; next
  transition 17:13:15.474 → 17:13:20.173 — 4.7 s. Calm period for comparison: 17:08:01.892
  `event pkg=com.android.chrome type=32` and `decide com.android.chrome gen=3 -> Allow` in the
  same millisecond. Residual sites (code map, all per-transition/per-tick, not per
  content-changed event): WSC `windowFor` + `isActiveForeground` root fallback
  (BlockerAccessibilityService.kt:197-201, 236, 320; 1374-1377, 1414-1416), own-package
  content-changed branch (342-355), `deferredWsc` (937, 945; 6 × 400 ms), `reacquireUsageSession`
  (601, 614; 30 s watchdog), `renderUsageAction` (765; 10 s tick), `closeBlockedApp` (840-878),
  `settleCover`/`restrictedWindowBounds` (1034, 1058; 6 × 700 ms), `restrictedPaneBeside`
  (920-928), `evaluateCategoryCard` `windowFor` (1243).

**MyExodus stayed healthy through the storm:** 0 MyExodus `am_anr` (the only `am_anr` in the
events buffer is Chrome 7151), crash buffer empty, no new dropbox entry for the app (last
app dropbox entries are 16:35–16:51 from the v79/install/setup phase), pid 7612 alive,
`BlockerAccessibilityService` still bound, URL scans continuing (`17:12:38.430 url scan gen=3
focused=false 'en.wikipedia.org/wiki/Special:Random' -> Allow`; stale-gen drops at 17:12:43.851;
`17:12:59.262 url scan no-op … root=com.google.android.apps.nexuslauncher`).

## Honest limits of this leg

- Scanner evidence is from the **debug** build of the same dev tree (versionCode 81 /
  versionName 1.1.79); the release v81 build carries the identical scanner classes (the
  release X6532 stress leg was run separately: pid stable, 0 am_anr, crash buffer empty).
- `DumpLatencyMs` measures how long the thread dump waited for a thread's stack (the blocked
  tree thread: 6.9–8.3 s), not the binder call duration itself; the residual WSC block length
  is bracketed by the event→decision log gap (≥ 0.76 s for the captured WSC, 4.1–4.7 s for the
  two storm transitions across the deferred retry path).
- No end-to-end URL-block decision on this AVD (the debug install's rules store was empty —
  0 app, 0 url rules — after the setup force-stop; scanner discovery/scan/Allow and the
  stale-gen/no-op branches were exercised). The resolver's block path is unchanged and covered
  by the JVM suite and prior device legs.
- The AVD was force-stopped/restarted during setup (debug install): protection state read
  `APP_STOPPED`, expected; a11y service bound and event flow confirmed before the runs.
