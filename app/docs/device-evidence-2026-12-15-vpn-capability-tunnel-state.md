# Device evidence — VPN capability follows the tunnel, v72 (MyExodus_API37 AVD + X6532, 2026-12-15)

The partner capability probe now follows the real website-filter tunnel (ADR #336): consent on
file no longer claims the filter while the tunnel is down, and a tunnel resting off with no
live website rule and no enabled category set is reported held.

## Instrumented proof — PASSED (MyExodus_API37 AVD)

`app/src/androidTest/java/com/example/myexodus/vpn/VpnCapabilityInstrumentedTest.kt` drives the
production `DnsSinkholeVpnService`, `VpnLifecycle.isWebsiteFilterAvailable`, and the
DI-wired `MonitoringSnapshotRecorder` on a fresh rig (`pm clear com.example.myexodus`;
`appops set com.example.myexodus ACTIVATE_VPN allow` makes `VpnService.prepare()` return null,
asserted via `VpnLifecycle.consented(context)`). Run:

    adb shell pm clear com.example.myexodus
    adb shell appops set com.example.myexodus ACTIVATE_VPN allow
    adb shell am instrument -w -e class com.example.myexodus.vpn.VpnCapabilityInstrumentedTest \
      com.example.myexodus.test/androidx.test.runner.AndroidJUnitRunner

Result: `OK (2 tests)` in 58.602 s on MyExodus_API37 (API 37) against the debug build of the
same commit (the release-only `DOMAIN_USAGE_MODE=OFF` does not affect these paths).

1. `productionProbe_followsTheRealTunnel_notJustConsent`: consent on file + state STOPPED →
   `isWebsiteFilterAvailable` false; `VpnLifecycle.start` → tunnel ACTIVE → true, state stamp
   fresh; STOP → state stamp advances and available false. Logcat:
   `RESULT vpn=PROBE state=ACTIVE available=true`; `RESULT vpn=PROBE state=STOPPED available=false`.
2. `productionRecorder_journalsTheWebsiteFilterFromTheRealTunnel`: fresh rig (categories off,
   no live website rule) → resting-off tunnel reported held; insert a live WEBSITE rule while
   the tunnel is down → capability drops and `lost_vpn` is written to the diagnostics ledger;
   tunnel up → capability returns and `restored_vpn` is written; tunnel stopped again → drops
   and one more `lost_vpn`. Logcat:
   `RESULT vpn=RECORDER liveness=Confirmed(authority=DEGRADED_NO_DETECTION)`
   `RESULT vpn=RECORDER resting_off_caps=[WEBSITE_FILTER]`
   `RESULT vpn=RECORDER rule_down_caps=[]`
   `RESULT vpn=RECORDER live_caps=[WEBSITE_FILTER]`
   `RESULT vpn=RECORDER drop_caps=[]`
   `RESULT vpn=PASS`

(An earlier run against the pre-fix debug APK failed step 2 with
`a live website rule with the tunnel down must not claim WEBSITE_FILTER: [WEBSITE_FILTER]` —
the old consent-probe defect reproduced by the same test.)

## X6532 — release v72 installed (no tunnel-off test on the live pair)

v72/1.1.70 installed over v71 with `install -r` at 18:49 EAT (18:49:01 lastUpdateTime):
`versionCode=72`, `versionName=1.1.70`, `firstInstallTime=2026-11-15 17:13:06` preserved.
Post-install state (no injected input): app process alive (`pid 17465`),
`EnforcementForegroundService` foreground, `DnsSinkholeVpnService` up with `tun0` in
`/proc/net/dev`, `BlockerAccessibilityService` enabled and bound, `ACTIVATE_VPN: allow`;
logcat `MyExodusVpnLifecycle: starting website tunnel (live website rules present)` (18:49:23),
`MyExodusVpn: MARKER: vpn-state ACTIVE` (18:49:24),
`MyExodusProtectionHeartbeat: heartbeat state=ACTIVE accepted=true` (18:49:34),
`MyExodusDomainIntel: policy v1 ds=3 enabled=1 status=ACTIVE_UDP_DNS_ONLY`, push installation
registered; no FATAL/AndroidRuntime exception in the app log since install. The tunnel-off gap
path was not exercised on the X6532 because the live Arsene pair would have received a real
partner gap notification; it is proven on the AVD above.

## Gates (v72)

- Full JVM suite 3,043 tests, 0 failures, 0 errors, 0 skipped (includes `VpnLifecycleTest`
  10/10 and `MonitoringSnapshotRecorderTest` 17/17); Android lint alone 0 issues.
- Final scans (2026-12-15): Opengrep 7 rules / 624 files / 0 findings (32 partially analyzed);
  Gitleaks history 278 commits ~22.96 MB and tree ~19.72 MB 0 leaks; Trivy app lockfile 46
  HIGH/CRITICAL (42H/4C, unchanged baseline), functions lockfile 0.
- Published `artifact-v72` (53,430,009 bytes, SHA-256
  `95fcbed084de5150f311bc17247129a7fa397a17660901cc7346fd8fa762f294`) and `policy-000045`
  (sequence 45, OFFER 72/1.1.70, rollout 100, cohort salt `a76443db33c4d7e186efdb39890b3052`,
  manifest 1,290 B SHA-256 `8b96bb422d6a46b542a8a2afb6448c723b77897d6e114a82dcb175743b2f4998`);
  anonymous downloads byte-exact; four dataset assets byte-identical to `policy-000044`'s;
  `/releases/latest` redirects to `policy-000045`; publisher state {45, 72}.

## Honest limits

- The X6532 tunnel-off gap path was deliberately not fired (live partner pair would be
  notified); the AVD instrumented test covers probe, journal, gap-drop and restore paths.
- The AVD rig grants consent with `appops set ... ACTIVATE_VPN allow` (asserted
  `VpnLifecycle.consented(context)` true) rather than the system consent dialog.
- The v71 → v72 in-app self-update leg was not driven (the device already ran v72 via
  `install -r`); channel/manifest/artifact integrity is verified anonymously and the update
  path is unchanged from v71.
- A phone still on 1.1.61 (or any pre-v72 build) sends caps from the old consent probe until
  it updates.
