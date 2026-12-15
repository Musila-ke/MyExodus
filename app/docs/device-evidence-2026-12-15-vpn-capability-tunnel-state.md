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

## X6532 — release v72 installed, live tunnel-off test PASSED (owner-authorized, 2026-12-15 evening)

v72/1.1.70 installed over v71 with `install -r` at 18:49 EAT (18:49:01 lastUpdateTime):
`versionCode=72`, `versionName=1.1.70`, `firstInstallTime=2026-11-15 17:13:06` preserved.
Post-install state (no injected input): app process alive (`pid 17465`),
`EnforcementForegroundService` foreground, `DnsSinkholeVpnService` up with `tun0` in
`/proc/net/dev`, `BlockerAccessibilityService` enabled and bound, `ACTIVATE_VPN: allow`;
logcat `MyExodusVpnLifecycle: starting website tunnel (live website rules present)` (18:49:23),
`MyExodusVpn: MARKER: vpn-state ACTIVE` (18:49:24),
`MyExodusProtectionHeartbeat: heartbeat state=ACTIVE accepted=true` (18:49:34),
`MyExodusDomainIntel: policy v1 ds=3 enabled=1 status=ACTIVE_UDP_DNS_ONLY`, push installation
registered; no FATAL/AndroidRuntime exception in the app log since install.

### Live tunnel-off leg (owner authorized the real partner notification)

**Trigger — system Settings → VPN → MyExodus → Forget VPN (18:56:59 EAT).** The only
user-facing disconnect the X6532 offers (`am startservice ... ACTION_STOP` is denied:
`Requires permission android.permission.BIND_VPN_SERVICE`; `cmd vpn_management` has no shell
command). Forget VPN disconnected the tunnel and **also cleared the appop consent**
(`ACTIVATE_VPN: ignore`, tun0 gone), and fired `onRevoke()`:
`12-15 18:56:59.587 W/MyExodusVpn(17465): MARKER: vpn-state REVOKED`.

**Gap journaled and delivered (28 s after revoke; hourly snapshot was due 19:49):**

| Time (EAT) | Event | Source |
|---|---|---|
| 18:57:27.339 | New monitoring snapshot journaled (`deviceOccurredAtMs`), owner installation `1c0db12d…`, sequence 963, eventId `8e83177d-4b64-4048-9910-f758150d772c`, kind `MONITORING_UPDATE` | `partnerEvents/WRtLqZ96…/installations/1c0db12d…/events/8e83177d…` |
| 18:57:28.552 | Server ACCEPTED (+1.2 s) | same doc `status: ACCEPTED`, `receivedAt 1797350248552`, logcat `MyExodusPartnerEvents(17465): drain: Result(claimed=1, accepted=1, retried=0, rejected=0, …)` (18:57:28.652) |
| 18:57:28.552 | Mailbox row created for Arsene: `partnerMailboxes/aE9Ai9k6…/messages/8e83177d-…__60690478-0814-449f-8730-9640d49e282e` (recipientKeyId `UwUO74…`, `recipientKeyRevision: 2`, sequence 963) | mailbox doc |
| 18:57:30.119 | Outbox job to Arsene's installation `60690478…`: `status: SENT_TO_FCM`, `attempts: 1`, `sentAt 1797350250119` | `partnerNotificationOutbox/8e83177d-…__60690478…` |

Owner-side UI during the gap: Home pill **Limited** and the needs-attention card "Website
blocks are off — Website blocks need the connection you approved with Android. Turn it back on
to keep them enforced."; Rules showed "Website blocking is off … Tap to turn it on" and the
batch "Things I'm trying to quit" (32 items, Watched by Ceo Arsene).

**Restore (18:59:43 EAT — "bring it back"):** Rules → tap the turn-on row → system
`com.android.vpndialogs/.ConfirmDialog` "Connection request — MyExodus wants to set up a VPN
connection…" → OK (re-granted consent, `ACTIVATE_VPN: allow`). Logcat:
`18:59:43.674 MyExodusVpnLifecycle: starting website tunnel (live website rules present)`,
`policy blocklist: 32 host rules (snapshot v214)`,
`18:59:43.932 MyExodusVpn: MARKER: vpn-state DEGRADED DNS_LOOP_DOWN`,
`18:59:43.941 MyExodusVpn: MARKER: vpn-state ACTIVE`; tun0 back.

| Time (EAT) | Event | Source |
|---|---|---|
| 18:59:46.741 | Restore snapshot journaled (`deviceOccurredAtMs`), sequence 964, eventId `c549e337-c32b-489d-8a86-d84c0854a383` | `partnerEvents/WRtLqZ96…/…/events/c549e337…` |
| 18:59:47.929 | Server ACCEPTED; logcat `MyExodusPartnerEvents(17465): drain: Result(claimed=1, accepted=1, …)` (18:59:47.869) | same doc `status: ACCEPTED`, `receivedAt 1797350387929` |
| 18:59:49.826 | Outbox job to Arsene's installation `60690478…`: `status: SENT_TO_FCM`, `attempts: 1`, `sentAt 1797350389826` | `partnerNotificationOutbox/c549e337-…__60690478…` |

After restore: Home pill **Protecting** (screenshot verified); rotation guard run
(`accelerometer_rotation=0`, `user_rotation=0`).

**Arsene's handset is on 1.1.61 (v63)** — his `users/aE9Ai9k6…/push_installations/60690478…`
reported `appVersion: '1.1.61'`, `pushEligible: true`, `updatedAt 2026-12-15T15:55:13.647Z`
(18:55 EAT, two minutes before the revoke; live). v63 already carries the receiver half:
`MonitoringSnapshotReceiver.lostCapabilities` and
`PartnerNotifications.notifyPermissionLost` with `WEBSITE_FILTER →
partner_permission_lost_vpn` ("The website filter is off, so website rules aren't
enforced") exist at f8c1cb7; commit 73210d3 (ADR #336) changed only sender-side files
(`MonitoringSnapshotRecorder`, `AccountabilityModule` probe wiring, `DnsSinkholeVpnService`
state stamp, `VpnLifecycle`). So his old build can render this alert without updating.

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

- The live X6532 trigger was Settings **Forget VPN**, which also cleared consent
  (`ACTIVATE_VPN: ignore`). The live gap therefore proves the tunnel-down end-to-end path
  (tunnel down + consent cleared: revoke → journal → sync → ACCEPTED → `SENT_TO_FCM` for
  Arsene), the same class as S34d; the **tunnel-off with consent still on file** distinction
  is proven by the AVD instrumented test above (`STOPPED`/`REVOKED` probe false with consent
  on file; `VpnLifecycleTest` + `MonitoringSnapshotRecorderTest` JVM-pinned).
- Arsene's handset is not attached, so the final hop (his app decrypting the mailbox row and
  posting the tray entry) is not directly observed; the proof stops at FCM acceptance
  (`SENT_TO_FCM`) plus the mailbox row, and the receiver path is verified in v63 source above.
  The live event payload is E2EE, so its content (lost `WEBSITE_FILTER`, DEGRADED) is inferred
  from the recorder source and the 28 s timing, not read off the server record.
- The AVD rig grants consent with `appops set ... ACTIVATE_VPN allow` (asserted
  `VpnLifecycle.consented(context)` true) rather than the system consent dialog.
- The v71 → v72 in-app self-update leg was not driven (the device already ran v72 via
  `install -r`); channel/manifest/artifact integrity is verified anonymously and the update
  path is unchanged from v71.
- A phone still on 1.1.61 (or any pre-v72 build) sends caps from the old consent probe until
  it updates; Arsene is on 1.1.61 (the channel-less v63 build, so he needs a manual update —
  the receiver alert itself does not depend on v72).
