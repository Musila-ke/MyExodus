# App Update Channel (plan v1.1, implemented 2026-11-06)

MyExodus updates itself from a dedicated public, releases-only GitHub repository. GitHub is
transport only: trust comes from a signed release policy pinned inside the APK, and Android's
package manager enforces signing continuity at install time.

Checks are automatic. Downloads and install initiation are user-driven. There is no Google Play
distribution (ADR #15), no GitHub REST call, no API token, no custom update server and no custom
foreground transfer service.

This document describes implementation plan v1.1
(`app/plans/direct-apk-self-updater-plan.md`). It supersedes the v1 updater shipped earlier on
2026-11-06 (ADR #171 revision that day). The v1 files `update/UpdateManifest.kt`,
`update/ApkDownloader.kt` and their tests are deleted, not retained.

## 1. Repositories and release types

The source repository is public (`Musila-ke/MyExodus`) but is never fetched by the app; the app only reads the releases-only repository below.

The update channel uses a separate public releases-only repository, supplied at build time:

```bash
./gradlew :app:assembleRelease -Pmyexodus.updateRepository=<owner>/<releases-repo>
```

`app/build.gradle.kts` writes that value into `BuildConfig.UPDATE_RELEASE_REPOSITORY`. With no
property the value is empty and the channel is fail-closed: `UpdateConfig.configured` is false,
no worker is enqueued, and Settings shows `NOT_CONFIGURED`.

Two release types exist in that repository:

| Release | Tag | Contents | Visibility |
|---|---|---|---|
| Artifact | `artifact-v<versionCode>` | the exact signed universal APK | immutable **prerelease** |
| Policy | `policy-<six-digit sequence>` | `update-manifest.json` **plus the four `dataset-*.json` metadata assets** re-attached from the previous policy | immutable **latest** |

Omitting the four dataset assets from a new policy release breaks the signed dataset channel —
the app fetches them through `latest/download/dataset-*.json` (established with policy-000032,
2026-12-11). The envelope asset must be named exactly `update-manifest.json`; GitHub immutable
releases refuse asset renames after upload (policy-000033 incident).

**Current head (2027-01-02):** `policy-000076` (sequence 76, OFFER 103/1.1.101, rollout 100,
sequence-5 dataset metadata) is latest, `artifact-v103` is the matching APK; publisher state
`{highestPolicySequence: 76, highestVersionCode: 103}`. Burned policy tags:
`policy-000058` (wrong asset name, see the v87 record) and `policy-000073` (manifest-only
publish deleted after the immutable-release 422 on asset upload; the tag name is
permanently burned by GitHub immutable releases — see the v101 record). Dated publication
records appear inline below and in
`app/docs/device-evidence-2026-12-11-domain-intelligence.md`.

**Publication record, 2027-01-02 (v103/1.1.101).** Carries ADR #396 (VPN upstream DNS
sockets rebound on network change — ConnectivityManager callback INTERNET+NOT_VPN plus one
self-heal rebind per upstream-exhaustion episode; fixes the all-app DNS outage after a
Wi-Fi switch) and ADR #397 (`push_registration` failure rows flip-guarded per distinct
detail — the outage's 26-row first hour becomes one episode row). Release notes "v103
(1.1.101): Fixed an issue where apps could not load anything after the phone changed
Wi-Fi networks. The VPN's DNS filter now rebinds itself automatically when the network
changes, so the internet recovers on its own. A repeated diagnostic entry no longer fills
the app's event log while offline. No action needed." Gates before publish (all on the
final tree): full JVM suite BUILD SUCCESSFUL (3,345 tests / 0 failures / 0 errors, 345
classes, 8m 40s); `:app:lintDebug` alone "No issues found." (16m 8s); Opengrep 0 findings
(677 files); Gitleaks 0 leaks (372 commits; dir flags only the gitignored
`functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C baseline), functions 0,
browser-extension 0; Cloudflare security-audit diff-review base 81e336f→WORKTREE (16
changed files, both production files diffed full, coverage complete) 0 findings / 0
blocking exit 0 (`security-scans-2027-01-02-v103.md`). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 103 / versionName
1.1.101, APK 56,146,314 bytes, SHA-256
`48543337771a8903a96009ea80377839387af5080a37296ec5a349ee1ea67191`. `artifact-v103`
published as an immutable prerelease (`app-release.apk`, 56,146,314 B); `policy-000076`
published as latest with all five assets attached in the create call —
`update-manifest.json` (1,322 B, SHA-256
`fb694734c4309b1764502965b0e8cda7c0c73ef07cb0c89288cea28fec6d5f79`, payload `policySequence`
76, mode OFFER, cohort salt `001492751361ec1ea0c0719decb7ba52`, rollout 100,
issuedAtEpochSeconds 1798884314) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000075 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously:
the live `/releases/latest/download/update-manifest.json` is policy-000076 and
byte-identical to the local envelope (decode: sequence 76, OFFER 103/1.1.101, rollout
100); the anonymous `artifact-v103` download is 56,146,314 bytes with SHA-256
`48543337…7191`; the four dataset assets download byte-identical. **X6532 device leg
(pre-publish, on the exact artifact):** `install -r` 2027-01-02 12:50:18 EAT (data
preserved) → VPN auto-restart 12:50:35 → `dns_sockets_rebound (network)` 12:50:37 →
`active`; Wi-Fi off/on toggle 12:57:11 `dns_upstream_exhausted (v4)` →
`dns_sockets_rebound (exhausted)` → 12:57:49 `dns_sockets_rebound (network)` → 12:58:19
`active`; 3-cycle stress 13:00:00–13:01:26: one exhausted rebound (episode latch held) +
one network rebound per reconnection (13:00:04 / 13:00:27 / 13:00:50) → `active`; hostnames
resolved after every cycle (example.com / whatsapp.com / google.com / github.com /
wikipedia.org); exactly one `partner: push_registration (ok_eligible)` row at 12:50:53
after the 26-row pre-install failure spam; zero crashes (crash buffer empty);
rotation-guard 0/0. Ledger: `security-scans-2027-01-02-v103.md`.

**Publication record, 2027-01-02 (v102/1.1.100).** Carries ADR #392 (backdated streak
starts credit whole days; existing streaks retro-credited once on update; crossed
milestones quiet-stamped), ADR #393 (15 Cloud Scheduler jobs → one every-minute
`schedulerDispatcher`, deployed 2027-01-02), ADR #394 (milestone celebration dialog
shell-hosted across every habit, names the streak), ADR #395 (VPN flow rows become 6 h
clamped counters; push_registration ok rows flip-guarded), plus the two unpublished
2027-01-01 evening ADRs now shipping (#390 relapse `endedDays` scale fix; #391 partner
Rules & blocks "Current rules" fold + details sheet). Release notes "v102 (1.1.100):
Streaks you date in the past now count every day since that day, and your existing
streaks are credited automatically on this update. A milestone celebration now shows up
whichever streak reached it, and names that streak. Partner rules show their current
state, with a tap for full details. Fixed the relapse history scale. No action needed."
Gates before publish (all on the final tree): full JVM suite BUILD SUCCESSFUL (3,343
tests / 0 failures / 0 errors / 0 skipped, 344 classes, 4m 25s); `:app:lintDebug` alone
"No issues found." (10m 59s); Opengrep 0 findings (677 files, 7 rules, 34 partial);
Gitleaks 0 leaks (370 commits / 27.76 MB; dir flags only the gitignored
`functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C baseline), functions 0,
browser-extension 0; Cloudflare security-audit diff-review base e21aef7→WORKTREE (56
changed files, 29 diffed, coverage complete) 0 findings / 0 blocking exit 0
(`security-scans-2027-01-02.md`). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 102 / versionName
1.1.100, APK 56,129,930 bytes, SHA-256
`5286c8edaf1fd6bb6438e44aeb8db5bbf193597849245fc9989f4b3e6e5c4c1a`. `artifact-v102`
published as an immutable prerelease (`app-release.apk`, 56,129,930 B); `policy-000075`
published as latest with all five assets attached in the create call —
`update-manifest.json` (1,374 B, SHA-256
`63ffb17af7d2c82f56ae576321c8c44a062f26c40be9d2567f4252b05be075f8`, payload `policySequence`
75, mode OFFER, cohort salt `6f1bba43b6ce1afa833d8baa04164233`, rollout 100,
issuedAtEpochSeconds 1798841299) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000074 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously:
the live `/releases/latest/download/update-manifest.json` is policy-000075 and
byte-identical to the local envelope (decode: sequence 75, OFFER 102/1.1.100, rollout
100); the anonymous `artifact-v102` download is 56,129,930 bytes with SHA-256
`5286c8ed…5c4c1a`; the four dataset assets download byte-identical. **X6532 device leg
(pre-publish, on the exact artifact):** fold-fix 1.1.99 build → `install -r` v102
(lastUpdateTime 2027-01-02 00:50:41 EAT, data preserved, firstInstallTime 2026-11-15
17:13:06) → Home "Good evening", momentum card "3 days, Free since Dec 30, 2026, Next
milestone: 7-day mark. 4 days to go."; Streaks switcher 3 habits; testing "1 day, Free
since Jan 2, Best run: 40 days"; ADR #392 backdated onboard "legtest" (Free since
Dec 1, 2026) → "32 days", 7 days ✓ Reached, 30 days ✓ Reached, 90 days 58 days away,
NO milestone dialog and NO milestone notification (dumpsys notification: channel
definition only) — quiet stamping verified; Support report 00:53:45 App 1.1.100 (102)
500 rows: post-update window holds exactly ONE `partner: push_registration
(ok_eligible)` (00:51:02) and ZERO new `flow_unknown_rst` rows (old build: 323
`flow_unknown_rst` + 66 `ok_eligible` in the same window); legtest deleted, focus
restored to momentum; rotation-guard `accelerometer_rotation=0`; end-of-leg health pid
alive, a11y bound, tun0 UP 192.0.2.1/32, crash buffer empty. Ledger:
`security-scans-2027-01-02.md`.

**Publication record, 2027-01-01 (v101/1.1.99).** Carries ADR #388 (account-deletion
worker purge extended to the post-§6.8.6 feature stores) and ADR #389 (streak creation
form multi-select accountability partners), plus the CLAUDE.md adaptive-UI rule bullet.
Release notes "v101 (1.1.99): Share a new streak with more than one partner at once. When
you create a streak you can now pick several partners, and each one you pick shares the
new streak automatically — disconnect anyone anytime in What you share. Account deletion
now also clears the newer data stores (partner device status, category reports, telemetry
and browser-extension records), so nothing of a deleted account is left behind. No action
needed." Gates before publish: full JVM suite BUILD SUCCESSFUL (3,328 tests / 0 failures /
0 errors / 0 skipped, 344 classes, 10m 27s, includes
`StreaksViewModelTest.onboardWithSeveralPartners_sharesTheNewStreakWithAll`);
`:app:lintDebug` alone "No issues found." (11m 37s); Opengrep 0 findings (677 files, 7
rules); Gitleaks 0 leaks (367 commits / 27.70 MB; dir flags only the gitignored
`functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C, baseline identical), functions 0,
browser-extension 0; Cloudflare security-audit diff-review 0 findings / 0 blocking (exit
0) (`security-scans-2027-01-01-v101.md`). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 101 / versionName
1.1.99, APK 56,109,650 bytes, SHA-256
`b1074ac7999308e119ae0bd99578aaabede2521264c975b9481a76dc26f753ca`. `artifact-v101`
published as an immutable prerelease (`app-release.apk`, 56,109,650 B); `policy-000074`
published as latest with all five assets attached in the create call —
`update-manifest.json` (1,486 B, SHA-256
`71c95aa0ceb1f9dfdb8a89a9a795145bd97130e8a9d8faee9589612e03af3669`, payload `policySequence`
74, mode OFFER, cohort salt `f3286898955dcff15248f56a684f36a5`, rollout 100,
issuedAtEpochSeconds 1798823457) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000072 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Incident: the first
signing (sequence 73, envelope SHA-256 `8934ec6d…`) was published as `policy-000073`
manifest-only; the dataset upload got HTTP 422 "Cannot upload assets to an immutable
release", the release was deleted and the tag name could not be reused (GitHub immutable
releases permanently burn a published tag name), so the same offer was re-signed as
sequence 74 and published as `policy-000074`; the brief seq-73 envelope named the same
`artifact-v101` offer (no client impact). Verified anonymously: the live
`/releases/latest/download/update-manifest.json` is policy-000074 and byte-identical to
the local envelope (decode: sequence 74, OFFER 101/1.1.99, rollout 100); the anonymous
`artifact-v101` download is 56,109,650 bytes with SHA-256 `b1074ac7…53ca`; the four
dataset assets download byte-identical. **X6532 device leg (pre-publish, on the exact
artifact):** v100/1.1.98 → `install -r` v101 (lastUpdateTime 2027-01-01 20:00:30 EAT,
data preserved) → post-update dialog 1.1.99; Streaks → "Switch habit" → "Add habit" →
setup form "Share with" shows toggle chips Ceo Arsene + Alpha — tap one, tap the other →
both checked=true simultaneously (screenshot), tap again → deselects only that chip;
KEYCODE_BACK cancels with no habit created; protection state FGS `authority=FULL` ticks
(20:07:23/20:07:53/20:08:23), appops USAGE/OVERLAY/VPN allow, tun0 up, Home chip
"Protecting" (screencap; uiautomator dump showed the known transient "Limited");
rotation-guard `accelerometer_rotation=0`. Ledger:
`security-scans-2027-01-01-v101.md`.

**Publication record, 2027-01-01 (v100/1.1.98).** Carries ADR #387 (owner report: the
automatic phone-status notice read like a requested check-in): availability notice copy —
title "Partner phone status", bodies "…has not reported to the server recently…" /
"…is reporting to the server again.", channel label "MyExodus partner phone status" — and
the same "report to the server" wording on the "Their phone" page ("Phone status" /
"Reporting" / "Not reporting"); wire unchanged (data-only push). The channel id is bumped
`availability_alerts_v2` → `availability_alerts_v3` with `_v1` and `_v2` deleted at startup
so existing installs get the new system-settings label (create-only channel). Release notes
"v100 (1.1.98): Clearer wording for your partner's phone status. The automatic status
notices and the "Their phone" page now say the phone reported to the server instead of
"checked in", so they are no longer confused with an accountability check-in request. No
action needed." Gates before publish: full JVM suite BUILD SUCCESSFUL (3,327 tests / 0
failures / 0 errors / 0 skipped, 344 classes, 4m 41s); `:app:lintDebug` alone "No issues
found." (13m 24s); Opengrep 0 findings (677 files, 7 rules); Gitleaks 0 leaks (362 commits;
dir flags only the gitignored `functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C,
baseline identical), functions 0, browser-extension 0; Cloudflare security-audit
diff-review 0 findings / 0 blocking (exit 0) (`security-scans-2027-01-01-v100.md`). Built
with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 100 /
versionName 1.1.98, APK 56,110,054 bytes, SHA-256
`82b56a0062380513357217838c43939cc74a29a1fa7173f7c8f67eb49a6e1b5b`. `artifact-v100`
published as an immutable prerelease (`app-release.apk`, 56,110,054 B); `policy-000072`
published as latest with `update-manifest.json` (1,270 B, SHA-256
`f7df89a8ab1bd7ba9c254cf225a7db245d87705ce3a9a81bb8e1fe4314c2d8c0`, payload `policySequence`
72, mode OFFER, cohort salt `f1eb1305d5bf3fea471735fd6d39b7d5`, rollout 100,
issuedAtEpochSeconds 1798806266) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000071 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously: the
live `/releases/latest/download/update-manifest.json` redirects to policy-000072 and is
byte-identical to the local envelope (decode: sequence 72, OFFER 100/1.1.98, rollout 100);
the anonymous `artifact-v100` download is 56,110,054 bytes with SHA-256
`82b56a00…9b5b`; the four dataset assets download byte-identical. **X6532 device leg
(pre-publish, on the exact artifact):** pre-state v99/1.1.97 with the live channel
`availability_alerts_v2`; `install -r` v100 → after first launch **v2 deleted** and
**v3 live** ("MyExodus partner phone status", importance 4, vibration on), v1 deleted —
existing-install label migration proven; crafted production-shape FCM
`PARTNER_AVAILABILITY` RECOVERY push renders on `availability_alerts_v3` title "Partner
phone status" + "Ceo Arsene’s phone is reporting to the server again." with the generic
lockscreen public version; on-device copy: post-update dialog 1.1.98, Partner hub
website-blocking line, "Their phone" page "Phone status | Reporting"; protection state
FGS `authority=FULL` ticks, heartbeat ACTIVE accepted, `tun0` up, Home chip "Protecting"
(owner-confirmed; uiautomator dump showed the known transient "Limited" only right after
the install relaunch). Clean-install leg on the disposable API 37 AVD (exact artifact,
fresh uninstall→install): first launch creates only `availability_alerts_v3` ("MyExodus
partner phone status", importance 4, vibration on), zero v1/v2 channels. Ledger:
`security-scans-2027-01-01-v100.md`.

**Publication record, 2027-01-01 (v99/1.1.97).** Carries ADR #386 (owner connectivity
report: any app's TCP traffic could stall when one connection's upstream write blocked the
single TUN pump thread): per-flow `OutboundQueue` + `vpn-write-$key` UpstreamWriter thread
take the upstream write off the pump (a full queue refuses the chunk without ACKing — TCP
backpressure on that flow only), flows the relay sweeps/resets now send RST (`flow_swept`,
`flow_relay_reset`+class, `flow_write_reset`+class) so the device fails fast instead of
hanging ESTABLISHED, orphaned-flow segments get an RFC 793 §3.2 RST (`flow_unknown_rst`),
and the device's FIN is accepted only at the stream head. Release notes "v99 (1.1.97): Fixed
a VPN issue where one slow or stuck connection could freeze the whole tunnel and slow your
internet: a stalled connection now only pauses itself, and connections the VPN resets fail
fast so apps reconnect right away. No action needed." Gates before publish: full JVM suite
BUILD SUCCESSFUL (3,327 tests / 0 failures / 0 errors / 0 skipped, 344 classes, 11m 18s;
+4 `OutboundQueueTest`); `:app:lintDebug` alone "No issues found." (13m 35s); Opengrep 0
findings (677 files, 7 rules); Gitleaks 0 leaks (56.37 MB, 360 commits; dir flags only the
gitignored `functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C, baseline identical),
functions 0, browser-extension 0 (`security-scans-2027-01-01.md`). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 99 / versionName
1.1.97, APK 56,109,894 bytes, SHA-256
`fefcb0a0a82498dad1ccf23398e11c71391c12266c76786e620d471c4c647409`. `artifact-v99` published
as an immutable prerelease (`app-release.apk`, 56,109,894 B); `policy-000071` published as
latest with `update-manifest.json` (1,234 B, SHA-256
`54f1b76dee2a726302d0fb9b0f27f6d8ef1ddb5eb91c767eaf381daf2b40c01b`, payload `policySequence`
71, mode OFFER, cohort salt `b0f24cdf3be017b2e9ac96af5fe3ddda`, rollout 100,
issuedAtEpochSeconds 1798802431) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000070 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously: the
live `/releases/latest/download/update-manifest.json` redirects to policy-000071 and is
byte-identical to the local envelope (decode: sequence 71, OFFER 99/1.1.97, rollout 100); the
anonymous `artifact-v99` download is 56,109,894 bytes with SHA-256 `fefcb0a0…7409`; the
four dataset assets download byte-identical. **X6532 device leg (pre-publish, on the exact
artifact):** installed -r v99/1.1.97 → update dialog for 1.1.97; with the VPN ON and a Mac
repro listener flooding a never-read socket through the tunnel, DNS still resolved
(`example.com` → 172.66.147.243) and a fresh connection to a second Mac port completed while
the flood was stalled (pre-fix both timed out — D1); a 450 s-idle flow was reset by the
idle sweep (device socket closed, `FLOOD_EXIT=1` at 14:16:47; pre-fix it stayed ESTABLISHED
forever and the late segment was dropped — D2); telemetry on Firestore showed `vpn
flow_swept` ×2 (14:16:47) and `vpn flow_unknown_rst` ×11; `vpn active` at 14:10:47 and
14:19:04. Post-leg protection restore: the `install -r` + telemetry-flush force-stop dropped
the a11y binding and pinned `APP_STOPPED` (notification 1002 "Protection is paused"); a11y
re-bound (`accessibility_enabled=1`, `enabled_accessibility_services` set, Bound services
shows MyExodus blocker), Re-enable tapped (14:26:29 `protection APP_STOPPED -> OK
authority=FULL cause=path_a`), 1002 cancelled, Home chip screencap-verified "Protecting".
`scripts/rotation-guard.sh` clean (accelerometer_rotation=0). Details: ADR #386,
`security-scans-2027-01-01.md`.

**Publication record, 2026-12-31 (v98/1.1.96).** Carries ADR #385 (owner complaint on the
Category reports page): the separate "Reported block-page displays received on this date"
section is removed; laptop-browser blocked-category counts show in the same day card beside
the phone's, each labelled by source (`Phone: %1$s` on the digest counters, `Laptop browser:`
on browser lines and a browser-only hero); personal-rule laptop-browser blocks notify the
partner directly via the shipped #220 SITE_BLOCKED push. Release notes "v98 (1.1.96): The
partner's Category reports page now shows laptop-browser block counts beside the phone's in
the same day card, each labelled by source ("Phone:" and "Laptop browser:"). The separate
"Reported block-page displays received on this date" section is gone; personal-rule blocks on
the laptop browser notify the partner directly. No action needed." Gates before publish: full
JVM suite BUILD SUCCESSFUL (3,323 tests / 0 failures / 0 errors / 0 skipped, 343 classes,
11m 32s); `:app:lintDebug` alone "No issues found." (16m 3s, 0 issue elements in the XML);
Opengrep 0 findings (676 files, 7 rules); Gitleaks 0 leaks (56.34 MB, flags only the
gitignored `functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C, baseline identical),
functions 0, browser-extension 0; instrumented `CategoryReportsViewTest` OK (14 tests) on the
MyExodus_API37 AVD; Cloudflare security-audit guidance diff review 0 findings
(`security-scans-2026-12-31.md`). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 98 / versionName
1.1.96, APK 56,109,894 bytes, SHA-256
`2ce54f090fa2aa0dd03f860317a06bbfe5113303b3a6f94ee939c6c3d3e6cff0`. `artifact-v98` published as
an immutable prerelease (`app-release.apk`, 56,109,894 B); `policy-000070` published as latest
with `update-manifest.json` (1,382 B, SHA-256
`260fccaae80d4572088f424a62c741add77a0c021612cde3601892476072c0e4`, payload `policySequence`
70, mode OFFER, cohort salt `c15cb8f5832407e46fcfbe5afc3ac4b6`, rollout 100,
issuedAtEpochSeconds 1798733084) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000069 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously: the
live `/releases/latest/download/update-manifest.json` is byte-identical to the local envelope
and decodes to sequence 70, OFFER 98/1.1.96 at rollout 100; the anonymous `artifact-v98`
download is 56,109,894 bytes with SHA-256 `2ce54f09…6cff0`; the four dataset assets download
byte-identical. **X6532 device leg (pre-publish, on the exact artifact):** installed -r
v98/1.1.96 → launch shows the update dialog for 1.1.96; Partner → Category reports → the old
"Reported block-page displays received on this date" card is gone, the day card shows "28 /
Phone: 28 blocked requests" and "Adult content / Phone: 28 blocked requests" (no Laptop
browser line: the pair summary is the partner's own daily doc, Arsene `aE9Ai…` doc 404 →
all-zero summary; the owner's account daily doc holds {adult: 3, personal_rule: 5}); Settings →
About "Version 1.1.96"; Settings → Updates → "You're on version 1.1.96, the latest version.",
"Last verified update check: 0 minutes ago" (in-app check against policy-000070 live).
`scripts/rotation-guard.sh` clean (accelerometer_rotation=0). Details: ADR #385,
`security-scans-2026-12-31.md`.

**Publication record, 2026-12-31 (v97/1.1.95).** Carries the #214–#221 fix wave (ADR #383
#214–#220, ADR #384 #221): DNS first-retry hedge + exhaustion debounce (#214), canonical website
domains + already-paired guard + push-wake diagnostics (#215), Rules & blocks copy (#216),
per-host block reporting for personal-rule sites (#217), extension sync 1 min (#219), partner
push on personal-rule site blocked (#220), and the Delete control for revoked/removed browser
devices (#221). Release notes "v97 (1.1.95): The Desktop browsers list now has a Delete button
for revoked and removed browsers. When the browser on the laptop blocks a site you added as a
personal rule, your partner gets a notification right away. DNS retry handling is more
reliable, and the desktop extension now syncs about a minute after a rule change. No action
needed." Gates before publish: full JVM suite BUILD SUCCESSFUL (3,323 tests / 0 failures / 0
errors / 0 skipped, 21 new); `:app:lintDebug` alone "No issues found." (13m 6s); Opengrep 0
findings (676 files, 7 rules); Gitleaks 0 leaks (history + worktree flags only the gitignored
`functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C, baseline identical), functions 0,
browser-extension 0; `UpdatePolicyTest` 27/27 after signing (`security-scans-2026-12-31.md`).
Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 97 /
versionName 1.1.95, APK 56,110,330 bytes, SHA-256
`52291f7878b214734277e41586f1ac2a1f78ef5eb64e6478f7c7d70739ba7230`. `artifact-v97` published as
an immutable prerelease (`app-release.apk`, 56,110,330 B); `policy-000069` published as latest
with `update-manifest.json` (1,354 B, SHA-256
`e3add72ec0f8751afd8008ce64fa0673033a3b04ffa5a1d6e706eb8ea05576bb`, payload `policySequence`
69, mode OFFER, cohort salt `3dfcd94c41367bfba93b3053de753399`, rollout 100,
issuedAtEpochSeconds 1798725821) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000068 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously: the
live `/releases/latest/download/update-manifest.json` is byte-identical to the local envelope
and decodes to sequence 69, OFFER 97/1.1.95 at rollout 100; the anonymous `artifact-v97`
download is 56,110,330 bytes with SHA-256 `52291f78…`; the four dataset assets download
byte-identical. **X6532 device leg (pre-publish, on the exact artifact):** installed -r
v97/1.1.95; Desktop browsers → the revoked e2e browser device shows the **Delete** button →
confirm dialog → "Browser removed from your list." → device gone from the list (owner's
paired Chrome `67a13100…` remains); the revoked device's ack (`revocation.ack`, remaining
owned dynamic rules 0, receipt `80117e89-…`) arrived 28 s later via the 1-minute sync; browser
telemetry `browser/devices_loaded count:2` landed in `telemetryEvents` (installId
`elH36jDzTQSEEYDqBzaug0`, vc97, 16:56:51 EAT, received 16:57:39 EAT) proving the
`ingestTelemetry` browser-area validator fix live; `browser/device_dismissed` recorded locally
at delete time, upload pending at publish (next periodic pass). `scripts/rotation-guard.sh`
clean (accelerometer_rotation=0). Functions deployed the same day: browser functions 12:24 UTC,
full `functions` deploy 13:50:59–13:52:10 UTC (all 61 functions, incl. `ingestTelemetry`
13:52:00 UTC). Details: ADR #383, #384, `security-scans-2026-12-31.md`.

**Publication record, 2026-12-30 (v96/1.1.94).** Carries ADR #382 (owner directive:
extension browser alerts — uninstall removal signal, host access lost, private-window lost —
must appear in the partner's Recent activity and Rules & blocks, be clickable to Rules &
blocks, and say "browser on the laptop"). Fix: new `partner_browser_alert` table (Room 38→39,
`PartnerBrowserAlert` entity + DAO, PK `(pair_id, event_id)` dedup on the push id, 30-day
expiry, unpair prune), written by `PartnerMessagingService.recordBrowserAlert` on the
`PARTNER_BROWSER_ALERT` branch (`browser_alert_stored` / `browser_alert_store_failed` + closed
kind); `PartnerAlert.BrowserAlert` rows flow through `PartnerDashboardSource.ruleAlerts`
(feeds Recent activity + Rules & blocks); browser rows and the browser-alert notification tap
route to `VIEW_RULES` (was `VIEW_REPORTS`); copy says "The browser on the laptop…". Release
notes "v96 (1.1.94): Browser protection alerts now show in the partner's Recent activity and
Rules & blocks, …". Gates before publish: full JVM suite BUILD SUCCESSFUL (341 classes, 3,302
tests, 0 failures, incl. `migration38to39AndBack_createsBrowserAlertTable_andKeepsEveryRow`);
`:app:lintDebug` alone "No issues found." (14m44s); Opengrep 0 findings (673 files, 7 rules);
Gitleaks 0 leaks (history 353 commits / 27.08 MB + raw-dir flags only the gitignored
`functions/.env.*` ×2); Trivy app lockfile 47 (43H/4C, 23 unique CVEs, baseline identical),
functions 0, browser-extension 0; `UpdatePolicyTest` 27/27 after signing. Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`: versionCode 96 / versionName 1.1.94,
APK 56,105,122 bytes, SHA-256
`b66f6502312caf2acf3eb44dbadb28b714644fa1ddcfe90d4a0b794693f1024d`. `artifact-v96` published as
an immutable prerelease (`app-release.apk`, 56,105,122 B); `policy-000068` published as latest
with `update-manifest.json` (1,398 B, SHA-256
`c588ad77719d529db862c4acc8f1a4d28b084dd08af94e4758224ecc6afb07c4`, payload `policySequence`
68, mode OFFER, cohort salt `c922b43275ab7f8a72e61d02cf26ba45`, rollout 100,
issuedAtEpochSeconds 1798587182) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000067 (`dataset-root.json` 2,187 B `fd6ae602…`,
`dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
`dataset-timestamp.json` 555 B `aead84ca…`; sequence-5 envelopes). Verified anonymously: the
live `/releases/latest/download/update-manifest.json` is byte-identical to the local envelope
and decodes to sequence 68, OFFER 96/1.1.94 at rollout 100; the anonymous `artifact-v96`
download is 56,105,122 bytes with SHA-256 `b66f6502…1024d`; the four dataset assets download
byte-identical. **X6532 device leg (pre-publish, on the exact artifact):** installed -r
v96/1.1.94 (firstInstallTime 2026-11-15 17:13:06 preserved; installed `base.apk` SHA-256
`b66f6502…1024d`), crafted production-shape FCM wakes HOST_ACCESS_LOST
(`fa1fed70-a488-4019-b965-ef75d4ed2ff2`) and PRIVATE_WINDOW_LOST
(`cf01e01e-6f21-419d-b6f2-92cb9b4605a7`, sent with the app on the Home tab) → notifications on
`partner_accountability_events_v2` (id 2012, named copy) → tap → Rules & blocks (208 → 209
updates, row "Website access turned off · just now" / "Private-window blocking turned off ·
just now"); Recent activity row tap → Rules & blocks; telemetry `browser_alert_push` +
`browser_alert_stored` per kind in `telemetryEvents` (area `partner`, installId
`elH36jDzTQSEEYDqBzaug0`, v96) 02:05:42 / 02:07:09 EAT; `scripts/rotation-guard.sh` clean
(accelerometer_rotation=0). Details: ADR #382.

**Publication record, 2026-12-30 (v95/1.1.93).** Carries ADR #381 (#204 directive: "we need to
ensure that things like this don't happen again" after the direct-APK accessibility incident):
lost-step attempt reconciliation. `UPDATE_STATUS_UNKNOWN` (active + committed, so `install()`
rejected, `supersedeIfOutdated` skipped it and no Cancel existed) and a `STAGING` attempt left
by process death or cancelled staging had no exit and blocked every later update. Fix: pure
`reconciledAttempt(attempt, session, nowMs)` table (`SessionState {MISSING, OPEN, COMMITTED}`
from `UpdateInstaller.sessionState`, `SessionInfo.isCommitted()` API 29+): STAGING+COMMITTED →
INSTALLING; STAGING+OPEN/MISSING → READY_TO_INSTALL (open leftover session abandoned);
INSTALLING/AWAITING+missing → UPDATE_STATUS_UNKNOWN; UPDATE_STATUS_UNKNOWN → FAILED; live
sessions untouched. Applied by `applyReconciled` from `reconcileAfterReplace()` (relayed from
`UpdateViewModel.reload()` on every dialog touch, `retry()`, `UpdatePackageReplacedReceiver`)
and from `reconcileOwnedAttempt()` at process start; `attempt_reconciled` diagnostic records
`<from>><to>`; `check_failed` now carries the closed `AttemptError` reason token. Release notes
"v95 (1.1.93): Fixes updates that got stuck. If an update was left waiting after the download
finished (for example after a phone restart), opening Settings, Updates now restores it so you
can install or cancel instead of staying stuck. Update checks that fail now record the reason
so problems are diagnosed faster. No action needed." Gates before publish: full JVM suite
BUILD SUCCESSFUL (341 classes, 3,299 tests, 0 failures, incl. `UpdateAttemptReconcileTest`
11/11 and the 36-combination convergence stress test); `:app:lintDebug` alone "No issues
found." (10m43s); Opengrep 0 findings; Gitleaks 0 leaks (history 352 commits / 27.05 MB +
tracked export 22.47 MB); Trivy app lockfile 47 (43H/4C, 23 unique CVEs, baseline identical),
functions 0, browser-extension 0; `UpdatePolicyTest` 27/27 after signing. Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` (4m05s): versionCode 95 /
versionName 1.1.93, APK 56,086,934 bytes, SHA-256
`4f2b261565299f416d22840ecfc2dcedb831580f35bf8a4b154562a1b58d2648`. `artifact-v95` published
as an immutable prerelease (`app-release.apk`, 56,086,934 B); `policy-000067` published as
latest with `update-manifest.json` (1,338 B, SHA-256
`7ab233ee484ff407a1b1ac8349dd99424b7c496895d54bcfb21197bec74ca7d0`, payload `policySequence`
67, mode OFFER, cohort salt `7a7584cdcba44c8125257ba537318865`, rollout 100,
issuedAtEpochSeconds 1798578523) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000066 (`dataset-root.json` 2,187 B `fd6ae602…`, `dataset-snapshot.json`
551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`, `dataset-timestamp.json` 555 B
`aead84ca…`; sequence-5 envelopes). Verified anonymously: the live
`/releases/latest/download/update-manifest.json` is byte-identical to the local envelope and
decodes to sequence 67, OFFER 95/1.1.93 at rollout 100; the anonymous `artifact-v95` download
is 56,086,934 bytes with SHA-256 `4f2b26…d2648`; the four dataset assets download
byte-identical.

**X6532 in-app leg (2026-12-30, AFTER publish — owner-directed order).** Published first on
the owner's instruction ("don't directly install. Go to settings, go to updates, check for
updates, then download and install") so the real in-app updater path was what got proven
instead of `install -r`. Phone started on 94/1.1.92 (firstInstallTime 2026-11-15 17:13:06,
lastUpdateTime 2026-12-29 19:31:01 EAT). Settings → Updates opened via
`am start -n com.example.myexodus/.MainActivity --ez extra_open_update true`: dialog showed
"You're on version 1.1.92, the latest version." → tapped "Check again" → "Version 1.1.93 is
available. Download size: 53.5 MB." → "Download" → progress → "Waiting for the system
installer. Follow its prompt to finish." → Google Play Protect "This app looks safe" prompt →
install confirmed 2026-12-30 00:15:26 EAT: versionCode 95, versionName 1.1.93, firstInstallTime
preserved; pulled installed `base.apk` SHA-256 `4f2b26…d2648` identical to the built/published
artifact. Telemetry proof in `telemetryEvents` (owner UID, installId `elH36jDzTQSEEYDqBzaug0`,
area `update`): `check_ok` `seq:67_OFFER_ver:95` 21:13:07Z → `download_enqueued`
`seq:67_ver:95_bytes:56086934` 21:13:18Z → `transfer_started` → `download_verified`
21:14:48Z → `install_committed` 21:14:51Z → `install_status`
`seq:67_ver:95_0_message_INSTALL_SUCCEEDED:_Session_installed` 21:15:38Z (uploaded
21:16:18Z). `scripts/rotation-guard.sh` clean (accelerometer_rotation=0).

**Publication record, 2026-12-29 (v94/1.1.92).** Carries ADR #380 (Arsene incident): a stale
uncommitted staged update attempt is superseded when a freshly verified policy is OFFER with
a newer versionCode (`attemptSupersededBy`, `InstallResult.Superseded`, two supersede sites
in `install()` and `check()`, `install_deferred`/`install_superseded` diagnostics with closed
reason tokens). Release notes "v94 (1.1.92): Fixes a stuck update. If a newer version is
published while an older update is waiting to be confirmed, the app now discards the old
download and offers the newest version instead of repeating the confirmation error. No
action needed unless your update was stuck; it will now offer the new version." Gates
before publish: full JVM suite BUILD SUCCESSFUL (3,288 tests green, incl.
`UpdateInstallSupersedeTest` 6/6); `:app:lintDebug` alone "No issues found." (11m40s);
Opengrep 0 findings; Gitleaks 0 leaks (history); Trivy app lockfile 47 (43H/4C, 23 unique
CVEs, baseline identical), functions 0, browser-extension 0; `UpdatePolicyTest` 27/27 after
signing. Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` (6m30s):
versionCode 94 / versionName 1.1.92, APK 56,086,934 bytes, SHA-256
`8ac0e4f2c6160dd4133d635d26260e7427452c37b7ae6997e60ed8e39c74355c`. `artifact-v94` published
as an immutable prerelease (`app-release.apk`, 56,086,934 B); `policy-000066` published as
latest with `update-manifest.json` (1,310 B, SHA-256
`22f598d5d33d57a50b73c203310ef6682cedde2d7c489c79bbb0fda0bf3b9173`, payload
`policySequence` 66, mode OFFER, cohort salt `c66d2a7ef6b117792865dcbe8cccc8e8`, rollout 100,
issuedAtEpochSeconds 1798562333) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000065 (`dataset-root.json` 2,187 B
`fd6ae60270fc0da64eecaf19a765e75ce59543384b12657328a7345d84a452d6`, `dataset-snapshot.json`
551 B `abe622c032a33e628fa70d4cacd51753a7a6c7bd1e8e02d24a4f86bc06637f38`,
`dataset-targets.json` 1,115 B
`c7253a3bc67e3e474b491011ae5f3d16b8786887ecd03dcd9402062470a2e2d9`, `dataset-timestamp.json`
555 B `aead84cad4254d0231f79d15896a51c818b2b224829e7889b21cc5ed964ee2ba`; sequence-5
envelopes). Verified anonymously: the live `/releases/latest/download/update-manifest.json`
is byte-identical to the local envelope and decodes to sequence 66, OFFER 94/1.1.92 at
rollout 100; the anonymous `artifact-v94` download is 56,086,934 bytes with SHA-256
`8ac0e4f2…4355c`; the four dataset assets download byte-identical. **X6532 physical leg
PASSED (before publish):** `install -r` over the previous 93/1.1.91 build (firstInstallTime
2026-11-15 17:13:06 preserved; lastUpdateTime 2026-12-29 19:31:01 EAT); pulled `base.apk`
SHA-256 `8ac0e4f2…4355c` identical to the built APK; Settings → About "Version 1.1.92";
Updates dialog "You're on version 1.1.92, the latest version." and "Last installation
succeeded."; services healthy (tun0 192.0.2.1/32 UP); `scripts/rotation-guard.sh` clean
(accelerometer_rotation=0). Post-install finding: the update check right after install
failed (`update: check_failed` ledger rows 19:31:36 and 19:33:25 EAT; a manual Check again
also failed) because the phone had no working internet — Wi-Fi MUSLA608 (192.168.100.16/24,
DNS 192.168.100.1) `EVER_VALIDATED` without `IS_VALIDATED`, mobile network IMS-only (no
INTERNET capability), `mDataConnectionState=0`, VPN log `dns upstream exhausted v4
attempts=5 servfail-written=true`, Firestore `UnknownHostException`, `ping github.com` →
unknown host. Not a v94 defect: `UpdateCoordinator.check()` recorded `check_failed` and
`checkError` keeps "Copy diagnostic summary" visible (`UpdateSettingsSection.kt:266`). The
post-publish successful check (expected `check_ok seq:66`) is not yet re-proven on the X6532
because the phone is still offline — repeat "Check again" when internet returns.

**Publication record, 2026-12-29 (v93/1.1.91).** Desktop browser protection release: carries
the desktop browser extension Android half (ADR #365 policy key + QR pairing SAS approval +
device management, #366 per-device policy envelope verification, #369 policy sync, #371
revocation/unpair/presence/uninstall signal, #372 partner summary, #373 permission and
status UI, #374 private-window coverage, #376 D5 SafeSearch, #377 YouTube Restricted Mode)
and ADR #378 (#187): `PartnerPushParser`/`PartnerNotifications`/`PartnerMessagingService`
handle `PARTNER_UNINSTALL_SIGNAL` and `PARTNER_BROWSER_ALERT` (kinds `BROWSER_UNINSTALL`,
`HOST_ACCESS_LOST`, `PRIVATE_WINDOW_LOST`) routed to the browser-rule partner; plus #188
pairing clarity and #189 Desktop browsers pane fixes. Release notes "v93 (1.1.91): Desktop
browser protection. Settings now has a Desktop browsers page where you pair Chrome, Edge,
Brave, Opera or Firefox by scanning a QR code with the phone. Paired browsers block the same
categories you chose here, follow the SafeSearch and YouTube restricted settings, and report
blocked-page counts your partner can see in Reports. Partners receive an alert if a browser's
site access is turned off, private-window blocking is turned off, or the browser extension is
removed. No action needed unless you want to pair a desktop browser." Gates before publish:
full JVM suite BUILD SUCCESSFUL (338 classes, 3,276 tests / 0 failures / 0 errors / 0
skipped); `:app:lintDebug` alone "No issues found." (13m13s); Opengrep 7 rules / 671 files /
0 findings (35 partially analyzed); Gitleaks 0 leaks (history 343 commits / 26.92 MB, export
22.37 MB); Trivy app lockfile 47 (43H/4C, 23 unique CVEs, baseline identical), functions 0,
browser-extension 0; `UpdatePolicyTest` 27/27 after signing. Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` (6m18s): versionCode 93 /
versionName 1.1.91, APK 56,085,082 bytes, SHA-256
`ec213b372d9c44010cc66cda3f0760b1d8daeafcdff2e86f8539c0343f78bfd3`. `artifact-v93`
published as an immutable prerelease (`app-release.apk`, 56,085,082 B); `policy-000065`
published as latest with `update-manifest.json` (1,634 B, SHA-256
`8f9a8958d558132c94c29a17338c782ccd0f1c08d3594d57b87e2b17b23fa2bd`, payload
`policySequence` 65, cohort salt `4b81312ccf72a6e3aa7c44790611cf90`, rollout 100,
issuedAtEpochSeconds 1798542260) plus the four `dataset-*.json` assets re-attached
byte-identical from policy-000064 (`dataset-root.json` 2,187 B
`fd6ae60270fc0da64eecaf19a765e75ce59543384b12657328a7345d84a452d6`, `dataset-snapshot.json`
551 B `abe622c032a33e628fa70d4cacd51753a7a6c7bd1e8e02d24a4f86bc06637f38`,
`dataset-targets.json` 1,115 B
`c7253a3bc67e3e474b491011ae5f3d16b8786887ecd03dcd9402062470a2e2d9`, `dataset-timestamp.json`
555 B `aead84cad4254d0231f79d15896a51c818b2b224829e7889b21cc5ed964ee2ba`; sequence-5
envelopes). Verified anonymously: the live `/releases/latest/download/update-manifest.json`
is byte-identical to the local envelope and decodes to sequence 65, OFFER 93/1.1.91 at
rollout 100; the anonymous `artifact-v93` download is 56,085,082 bytes with SHA-256
`ec213b37…bfd3`; the four dataset assets download byte-identical. **X6532 physical leg
PASSED (before publish):** `install -r` over the previous 93/1.1.91 pre-#187 build
(firstInstallTime 2026-11-15 17:13:06 preserved; lastUpdateTime 2026-12-29 13:59:21 EAT =
10:59:21Z); pulled `base.apk` SHA-256 `ec213b37…bfd3` identical to the built APK; home chip
"Protecting" (screenshot — uiautomator dump text lagged "Limited"); no upgrade dialog
expected and none shown (versionCode stayed 93 over the prior 1.1.91 build — `recordLaunch`
only flags an upgrade notice when versionCode changes); `protectionStatus` doc ACTIVE at
2026-12-29T10:59:36.572Z (`appVersion` 1.1.91, `datasetSequence` 5, `policyGeneration` 1,
`installationId` `elH36jDzTQSEEYDqBzaug0`); services healthy (EnforcementForegroundService
foreground, tun0 192.0.2.1/32 UP, BlockerAccessibilityService bound); post-install telemetry
row landed 2026-12-29T11:00:07.003Z (`domain_intel|heartbeat_failed`,
FirebaseFunctionsException, appVersion 1.1.91 / 93). `scripts/rotation-guard.sh` clean
(accelerometer_rotation=0). See ADR #365–#378.

**Publication record, 2026-12-27 (v92/1.1.90).** Carries ADR #358 (owner reports
#158/#159): the partner protection copy names the website-blocking channel
(`partner_protection_*` → "Website blocking"; the unknown branch splits check-in vs
report ages; the phone-page card is "Protection checks"); the Limited card reads
`missingCapabilities` off the latest snapshot's held set instead of citing the stored
gap row's timestamp; `PartnerPermissionLossReporter` records `PERMISSIONS` /
`gap_skipped_no_rules_<capability>` when a lost grant has no live rule needing it
(previously a silent skip); the share-toggle switch contentDescription reads the new
title. Release notes "v92 (1.1.90): Clearer partner status wording. \"Website blocking\"
now names the website-blocking channel in alerts, cards and sharing toggles, so \"off\"
or \"limited\" says what is affected. When protection is limited, the partner card now
explains which permission is missing and which rule it affects, instead of showing an
old timestamp. No action needed." Two extra JVM tests added on top of the committed fix
(`PartnerDashboardSourceTest.missingCapabilities_fallBackWhenASenderNamesAnUnknownGrant`,
`missingCapabilities_readsTheEmptyHeldSetAsEveryGrantMissing`; 46/46). Gates before
publish: full JVM suite BUILD SUCCESSFUL (329 classes, 3,197 tests / 0 failures / 0
errors / 0 skipped; 6m27s); `:app:lintDebug` alone "No issues found." (9m01s); Opengrep
7 rules / 636 files / 0 findings (32 partially analyzed); Gitleaks 0 leaks (tree 53.18
MB, history 324 commits / 24.08 MB); Trivy app lockfile 47 (43H/4C, baseline identical),
functions 0; `UpdatePolicyTest` 27/27 after signing. Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` (6m08s): versionCode 92 /
versionName 1.1.90, APK 53,523,205 bytes, SHA-256
`d898e83c74e0af5e32d1bdac580952c2e6fb616471126049c2dbaa667e29f8a3`. `artifact-v92`
published as an immutable prerelease (`app-release.apk`, 53,523,205 B); `policy-000064`
published as latest with `update-manifest.json` (1,374 B, SHA-256
`ddccd8d56411a4877859f6407daa9baac066434c23762efded98dbb164ef15e4`, payload
`policySequence` 64, cohort salt `a6771125db37c3fd46018420d3d866bb`, rollout 100) plus
the four `dataset-*.json` assets re-attached byte-identical from policy-000063
(sequence-5 envelopes). Verified anonymously: the live
`/releases/latest/download/update-manifest.json` is byte-identical to the local envelope
and decodes to sequence 64, OFFER 92/1.1.90 at rollout 100; the anonymous `artifact-v92`
download is 53,523,205 bytes with SHA-256 `d898e83c…f8a3`. **The X6532 physical leg ran
AFTER publication** — the owner's standing rule "physical-device proof BEFORE publish"
arrived while publication was in flight; the leg was then run immediately on the exact
published artifact. **X6532 physical leg PASSED (wireless adb `192.168.0.106:5555`):**
`install -r` over the live v91/1.1.89 install (firstInstallTime 2026-11-15 17:13:06
preserved; lastUpdateTime 2026-12-27 22:03:48 EAT = 19:03:48Z); upgrade dialog "MyExodus
is now on version 1.1.90"; home chip "Protecting"; Partner page shows the "Website
blocking" card badge "On" — "The phone's last report says website blocking is on.";
"Their phone" page shows the new intro "Protection checks are what their app last
reported: app blocking and website blocking. Check-ins show whether the app is still
reaching the server.", card "Protection checks" Active — "Their phone is checking apps
and websites now. Updated 3m ago", card "Phone check-ins" Checking in — "Their phone
checked in with the server recently. Last check-in: within the hour"; services healthy
(EnforcementForegroundService foreground, DnsSinkholeVpnService tun0 UP 192.0.2.1/32,
BlockerAccessibilityService bound, rules snapshot v229 = 3 app + 32 url rules). v92
telemetry rows landed in Firestore (installId `elH36jDzTQSEEYDqBzaug0`, 54 rows with
appVersionCode 92; genuine v92-recorded rows from 19:03:57.792Z `blocking|a11y_connected`
→ 19:03:59.124Z `vpn|start` → 19:03:59.479Z `vpn|degraded DNS_LOOP_DOWN` → 19:03:59.487Z
`vpn|active` → 19:04:02.555Z `vpn|safesearch_on udp53_only` → 19:04:10-15Z
`partner|push_registration ok_eligible` ×4 → 19:04:30.242Z
`domain_intel|category_inbox_ok digests_1_sharing_1` → 19:04:34.662Z
`telemetry|upload_recovered`; rows stamped 18:24-19:00Z are v91-era ledger rows flushed
in the first v92 upload batch — `functions/telemetry-ingest-logic.js documentFor()`
stamps `appVersionCode`/`appVersionName` from the batch at upload time, not per record).
The DEGRADED/"Limited" card branch could not be reproduced live (Arsene's snapshot is
ACTIVE); it is JVM-covered (`PartnerDashboardSourceTest` `missingCapabilities_*`, incl.
the two new tests). `scripts/rotation-guard.sh` clean (accelerometer_rotation=0). See
ADR #358.

**Publication record, 2026-12-27 (v91/1.1.89).** Carries ADR #357 (partner feed duplicate:
a backfill history restatement that lands ahead of a rule's live event in the same mailbox
batch is now superseded by the live row — `PartnerRuleChangeProjection` deletes the
deterministic backfill row on inserting a live row, before the redelivery no-op return, with
diagnostic `rule_change_history_superseded`). Release notes "v91 (1.1.89): Fixed a duplicate
entry in the partner feed where a newly created rule could show both \"Rule assigned to you\"
and \"Rule created\" for the same rule. The rule's live event now replaces the backfill
restatement. No action needed." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 91 / versionName
1.1.89, APK 53,506,489 bytes, SHA-256
`ef963f8f08015cd535b167a4946a42bb44fa5877d6372326be78e4aba459cab6`. Gates before publish:
full JVM suite BUILD SUCCESSFUL (329 suites, 3,193 tests / 0 failures / 0 errors / 0
skipped; 9m07s); targeted `PartnerRuleChangeProjectionTest` 10/10 after adding the
crash-window test; `:app:lintDebug` alone "No issues found."; Opengrep 7 rules / 633 files /
0 findings (32 partially analyzed); Gitleaks 0 leaks (tree 20.67 MB, history 322 commits /
23.86 MB); Trivy app lockfile 47 (43H/4C, v90-baseline identical), functions 0;
`UpdatePolicyTest` 27/27 after signing. `artifact-v91` published as an immutable prerelease
(`app-release.apk`, 53,506,489 B); `policy-000063` published as latest with
`update-manifest.json` (1,218 B, SHA-256
`5d004735f9385835d0ad4bfd648dd4af4c3ce5760f813fc384e358bf64f67536`, payload
`policySequence` 63, cohort salt `8aeabe531c96477b493d54186bde4413`, rollout 100) plus the
four `dataset-*.json` assets re-attached byte-identical from policy-000062 (sequence-5
envelopes). Verified anonymously: the live `/releases/latest/download/update-manifest.json`
is byte-identical to the local envelope and decodes to sequence 63, OFFER 91/1.1.89 at
rollout 100; the anonymous `artifact-v91` download is 53,506,489 bytes with SHA-256
`ef963f8f…cab6`. **X6532 physical leg PASSED (2026-12-27, USB serial
`12637704AA018447`):** `install -r` of the built release APK over the live v90/1.1.88
install (firstInstallTime 2026-11-15 17:13:06 preserved; lastUpdateTime 2026-12-27
13:14:07); upgrade dialog "MyExodus is now on version 1.1.89"; Settings → About "Version
1.1.89", Protection "Everything we can check is on"; home chip "Protecting" (screenshot;
uiautomator text lagged "Limited"); Support report export `App: 1.1.89 (91)`, state at
export vpn=active, private_dns=off, youtube_strict=off, usage_access=true,
battery_exempt=true, overlay=true, integrity=unverified, accessibility=true,
notifications=true; ledger 13:14:17 `permissions: a11y_update_swap_waived` → `vpn: start` →
`vpn: degraded (DNS_LOOP_DOWN)` → `blocking: a11y_connected` → `vpn: active` → 13:14:18
`vpn: safesearch_on (udp53_only)` → `partner: push_registration (ok_eligible)`;
EnforcementForegroundService foreground, DnsSinkholeVpnService tun0 UP,
BlockerAccessibilityService bound; no 13:xx crash rows (crash buffer's last entry 05:58:13
is a pre-existing boot-before-unlock `DatasetUpdateState` CE SharedPreferences crash from
the 05:57 reboot). `scripts/rotation-guard.sh` clean (accelerometer_rotation=0). See ADR
#357.

**Publication record, 2026-12-24 (v90/1.1.88).** Carries ADR #356 (permanent DNS engine
fixes: accept a valid answer from any candidate the query was sent to, path-aware transport
family for v6-addressed client queries, retransmission reuse instead of same-key overwrite,
and `@Synchronized` on `evaluateHealth()` for the observed startup ACTIVE→DEGRADED race).
Release notes "v90 (1.1.88): Fixed the repeated \"protection is limited — DNS is failing\"
alerts. The DNS forwarding engine could discard a valid answer that arrived just after it
retried another server, sent IPv6 queries over an IPv6 path the network didn't have, and
restarted a query's retry chain when the phone already retried it. Each of these could end
in a failed lookup and a false \"limited\" report. No action needed." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 90 / versionName
1.1.88, APK 53,506,489 bytes, SHA-256
`d021b37c1defd3b5cf240c41b06e5e88ff14fc13c6924973e583a2251b049871`. Gates before publish:
full JVM suite BUILD SUCCESSFUL (329 suites, 3,192 tests / 0 failures / 0 errors / 0
skipped; 4m37s pre-sync + 7m09s post-sync runs); `:app:lintDebug` alone "No issues found.";
Opengrep 7 rules / 636 files / 0 findings (32 partially analyzed); Gitleaks 0 leaks (tree
20.66 MB, history 321 commits / 23.84 MB); Trivy app lockfile 47 (43H/4C, v89-baseline
identical), functions 0; `UpdatePolicyTest` 27/27 after signing. `artifact-v90` published as
an immutable prerelease (`app-release.apk`, 53,506,489 B); `policy-000062` published as
latest with `update-manifest.json` (1,450 B, SHA-256
`84d3db0e33cfd7ec0125300b1b98aa57747340c3ad93ef203fc03b8eda453119`, payload `policySequence`
62, cohort salt `584c000faf2c302272887f7a174698c1`, rollout 100) plus the four
`dataset-*.json` assets re-attached from policy-000061 (sequence-5 envelopes). Verified
anonymously: the live `/releases/latest/download/update-manifest.json` is byte-identical to
the local envelope and decodes to sequence 62, OFFER 90/1.1.88 at rollout 100; the anonymous
`artifact-v90` download is 53,506,489 bytes with SHA-256 `d021b37c…9871`. **X6532 physical
leg PASSED (2026-12-24, wireless adb `192.168.0.106:5555`):** `install -r` of the built
release APK over the pre-sync v90 build (versionCode 90 / versionName 1.1.88,
firstInstallTime 2026-11-15 17:13:06 preserved); first v90 launch showed the pre-existing
`evaluateHealth` race (ledger `vpn active` ...764848 then phantom `vpn degraded
DNS_LOOP_DOWN` ...764849 while heartbeat read ACTIVE) → fixed with `@Synchronized` and
rebuilt; relaunch ledger read `vpn start` → `vpn degraded DNS_LOOP_DOWN` → `vpn active`
(80 ms apart, correct serialized order), `vpn safesearch_on udp53_only`, heartbeat
`state=ACTIVE cause=null accepted=true` 17:11:17, DNS resolving (`ping example.com` →
172.66.147.243). `scripts/rotation-guard.sh` clean (accelerometer_rotation=0). See ADR #356.

**Publication record, 2026-12-24 (v89/1.1.87).** Carries ADR #355 (cause-aware protection

**Publication record, 2026-12-24 (v89/1.1.87).** Carries ADR #355 (cause-aware protection
wake: closed DEGRADED cause vocabulary, RECOVERED close-out). Functions deployed
2026-12-24T12:39Z: `submitProtectionHeartbeat`, `getCategoryInbox`,
`categoryNotifyTrigger`, `categoryNotifySweep` (deployed source zips byte-diffed identical
to repo). Release notes "v89 (1.1.87): The partner \"protection is limited\" notification
now says why: whether the phone's DNS is failing (usually clears by itself), Private DNS
is bypassing the filter (setting Private DNS to Off or Automatic fixes that), the DNS
filter stopped running, or the filter data isn't ready yet. When a limited episode you
were told about ends, a new notification says protection is back to normal. No action
needed." Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode
89 / versionName 1.1.87, APK 53,506,489 bytes, SHA-256
`31e439d1bbe60807cdfd8dec0a2ff82e9397f52050b99bc4a25ac743f62ac009`, signed by the release
identity (certificate SHA-256 `8f881880…854b`). Gates before publish: full JVM suite
BUILD SUCCESSFUL (3,190 tests / 0 failures / 0 errors / 0 skipped); `:app:lintDebug` alone
"No issues found."; Opengrep 7 rules / 636 files / 0 findings (32 partially analyzed);
Gitleaks 0 leaks (tree 20.65 MB, history 320 commits / 23.80 MB); Trivy app lockfile 47
HIGH/CRITICAL (43H/4C, v88-baseline identical), functions 0; `UpdatePolicyTest` 27/27
after signing. `artifact-v89` published as an immutable prerelease (`app-release.apk`,
53,506,489 B); `policy-000061` published as latest with `update-manifest.json` (1,454 B,
SHA-256 `77580a4605a35e7481cb6165298057696799a1e98db1d130a6a8301718eb986d`, payload
`policySequence` 61, cohort salt `753dc57dace23bd6e8b17d9b29f1485d`, rollout 100) plus the
four `dataset-*.json` assets re-attached from policy-000060 (sequence-5 envelopes).
Verified anonymously: the live `/releases/latest/download/update-manifest.json` is
byte-identical to the local envelope and decodes to sequence 61, OFFER 89/1.1.87 at
rollout 100; the anonymous `artifact-v89` download is 53,506,489 bytes with SHA-256
`31e439d1…c009`. **X6532 physical leg PASSED (2026-12-24, wireless adb
`192.168.0.106:5555`):** `install -r` of the built release APK over v88 (versionCode 89 /
versionName 1.1.87, firstInstallTime 2026-11-15 17:13:06 preserved); heartbeat accepted
(appVersion 1.1.87, ACTIVE, cause null); `settings put global private_dns_mode hostname` →
logcat `MARKER: vpn-state DEGRADED PRIVATE_DNS_ACTIVE` 15:44:23 and `heartbeat
state=DEGRADED cause=PRIVATE_DNS_ACTIVE accepted=true` 15:44:27; restore off → `MARKER:
vpn-state ACTIVE` 15:44:34 and `heartbeat state=ACTIVE cause=null accepted=true`
15:44:38; server doc after: ACTIVE, cause null, degradedNotified false, degradedSinceMs
null, no new outbox row (debounce held); FCM render proofs on X6532 for DEGRADED
DNS_UPSTREAM_UNREACHABLE, DEGRADED PRIVATE_DNS_ACTIVE and RECOVERED (named + public
copy each); test notifications dismissed; `scripts/rotation-guard.sh` clean
(accelerometer_rotation=0, user_rotation=0). See ADR #355.

**Publication record, 2026-12-24 (v88/1.1.86).** Carries ADR #354 (the in-place update's
package swap is a rebind window: the post-update accessibility grant read-off is waived
inside the 60 s grace; `permissions: a11y_update_swap_waived` ledger row once per process).
No server deploy. Release notes "v88 (1.1.86): Fixed a false alert right after an in-app
update that said the accessibility service was revoked. The update itself makes the system
briefly re-bind the service; the app now treats that moment as the expected rebind window,
so the partner is no longer told protection was limited when it never was. No action
needed." Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode
88 / versionName 1.1.86, APK 53,500,909 bytes, SHA-256
`c899b38cd4b5a9269903ab7fb95be308fb87969d00bea7f68a654ef0279cbb66`, signed by the release
identity (certificate SHA-256 `8f881880…854b`). Gates before publish: full JVM suite
BUILD SUCCESSFUL (4m 28s, exit 0 — 329 suites / 3,186 tests / 0 failures / 0 errors / 0
skipped); `:app:lintDebug` alone "No issues found."; Opengrep 7 rules / 636 files / 0
findings (32 partially analyzed); Gitleaks 0 leaks (tree 20.61 MB, history 319 commits /
23.78 MB); Trivy app lockfile 47 HIGH/CRITICAL (43H/4C = prior 46 baseline + 1 HIGH from
CVE-DB drift, guava CVE-2026-102554), functions 0; `UpdatePolicyTest` 27/27 after signing.
`artifact-v88` published as an immutable prerelease (`app-release.apk`, 53,500,909 B);
`policy-000060` published as latest with `update-manifest.json` (1,334 B, SHA-256
`e56865a186c76152e8a6d54da75a24d8638f095c755fd3c0ef3775d2c78d4819`, payload
`policySequence` 60, cohort salt `13ac13de20d7d63eb2e31d6bbc528af9`, rollout 100) plus the
four `dataset-*.json` assets re-attached from policy-000059 (sequence-5 envelopes:
`dataset-root.json` 2,187 B; `dataset-timestamp.json` 555 B; `dataset-snapshot.json` 551 B;
`dataset-targets.json` 1,115 B). Verified anonymously: `/releases/latest` redirects to
`policy-000060`; the live manifest hashes to `e56865a1…d4819`, its signature verifies
against the update key, and it decodes to sequence 60, OFFER 88/1.1.86 at rollout 100;
`sign-metadata.mjs check` reports sequence 5, versions {root 1, timestamp 5, snapshot 5,
targets 5}; the anonymous `artifact-v88` download is 53,500,909 bytes with SHA-256
`c899b38c…cbb66`. **X6532 physical leg PASSED (2026-12-24, USB adb `12637704AA018447`):**
`install -r` of the built release APK over v87 (versionCode 88 / versionName 1.1.86,
`lastUpdateTime` 2026-12-24 13:56:13; upgrade dialog "MyExodus is now on version 1.1.86";
Settings → About 1.1.86; Protection "Everything we can check is on"); post-upgrade restart
healthy (EnforcementForegroundService foreground, DnsSinkholeVpnService running, tun0 UP,
a11y enabled + bound, crash buffer empty); ledger `vpn: start` 13:56:33 → `blocking:
a11y_connected` 13:56:34 → `vpn: active` 13:56:36 → `vpn: safesearch_on (udp53_only)`
13:56:38, no `gap_raised_a11y` row (the waiver row itself did not fire — the probe read
enabled after a ~1 s re-bind; covered by JVM tests); `scripts/rotation-guard.sh` clean
(accelerometer_rotation=0, user_rotation=0). See
`device-evidence-2026-12-24-update-swap-a11y-waiver.md`.

**Publication record, 2026-12-23 (v87/1.1.85).** Carries ADR #352 (rule-change rows carry
the sender's ms instant inside the wire minute — Rules & blocks ordering) and ADR #353
(persistent walls stay over non-displacing protected surfaces — the notification shade no
longer dismisses the card; `wall_kept_protected` ledger row). No server deploy needed
(partner-ingest already copies `deviceOccurredAtMs`). Release notes "v87 (1.1.85): The block
card now stays up when you pull down the notification shade — a blocked app or site can no
longer be dismissed that way; it still yields to calls and the lock screen. In Rules &
blocks, rule changes from your partner now appear in the order they actually happened, even
when several arrive together. No action needed." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 87 / versionName
1.1.85, APK 53,500,909 bytes, SHA-256
`2103009b2371b291bdb5ca3c9fad6c7756940352d6a09be167277bce55519128`, signed by the release
identity (certificate SHA-256 `8f881880…854b`). Gates before publish: full JVM suite
BUILD SUCCESSFUL (17m 31s, exit 0, 0 failures); `:app:lintDebug` alone "No issues found.";
Opengrep 7 rules / 636 files / 0 findings (32 partially analyzed); Gitleaks 0 leaks (tree
20.58 MB, history 23.63 MB); Trivy app lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical),
functions 0; `UpdatePolicyTest` 27/27 after signing. `artifact-v87` published as an immutable
prerelease (`app-release.apk`, 53,500,909 B); `policy-000059` published as latest with
`update-manifest.json` (1,350 B, SHA-256
`0321243a58e6ab4c7149a0a6b676f2b41c02ca0b006ac35a265e845a5abfe96d`, payload `policySequence`
59, cohort salt `cbdf9d2110bed9c136fb6b091ad13cfd`, rollout 100) plus the four
`dataset-*.json` assets re-attached from policy-000057 (sequence-5 envelopes:
`dataset-root.json` 2,187 B `fd6ae602…`; `dataset-timestamp.json` 555 B `aead84ca…`;
`dataset-snapshot.json` 551 B `abe622c0…`; `dataset-targets.json` 1,115 B `c7253a3b…`).
**Burned policy-000058:** its manifest asset uploaded as `update-manifest-v87.json` (gh
uses the local file basename) — the client reads only `update-manifest.json`; the release
is immutable, so it was superseded by policy-000059 (same text, same class as
policy-000023). Verified anonymously: `/releases/latest` redirects to `policy-000059`; the
live manifest hashes to `0321243a…e96d` and decodes to sequence 59, OFFER 87/1.1.85 at
rollout 100 with the signed notes; `sign-metadata.mjs check` on the live downloads reports
sequence 5, versions {root 1, timestamp 5, snapshot 5, targets 5}; the anonymous
`artifact-v87` download is 53,500,909 bytes with SHA-256 `2103009b…9128`. **X6532 physical
leg PASSED (2026-12-23, wireless adb `192.168.0.106:5555`):** `install -r` of the built
release APK (versionCode 87 / versionName 1.1.85; upgrade dialog "MyExodus is now on version
1.1.85"), card raised on `4hu31v.com` in Chrome, `cmd statusbar expand-notifications` (focus
NotificationShade) kept the wall, ledger `blocking: wall_kept_protected` at 15:14:37, shade
collapse left the card standing, Home→return re-raised it, Back exited Chrome to the
launcher; `scripts/rotation-guard.sh` clean. See
`device-evidence-2026-12-23-block-card-shade-fix.md`.

**Publication record, 2026-12-23 (dataset sequence 5, policy-000057).** Release `dataset-v5`
published as an immutable prerelease with `domain_dataset_5.db.gz` (14,154,844 bytes,
SHA-256 `afa74f160cbe23256d12939dbaa6ead9e1746eab4470d4a9badead1bb23f2b61`; uncompressed DB
35,999,744 bytes, SHA-256 `df62be5c9bb7700068bf0b1d01efd807e99d5fd22cbb58da07978c866a579abf`,
673,690 rows, minimumAppVersionCode 61, expiresAtUtc 1800614200942 = 2027-01-22; kill switch
clear; `validationGate` NOT_RUN). Same input as sequence 4 (`sources.json`, generated
2026-12-21) recompiled with the tenant-root guard (ADR #351): 5 bare shared-platform roots
dropped — `com.ahcdn`, `com.xnxx-cdn`, `net.b-cdn`, `org.zproxy`, `us.adtech` — tenant rows
kept; fixes the false-positive block of sites CNAMEd into BunnyCDN (`*.b-cdn.net`, e.g.
`motivating-amazing.nextmeeting.org`). `policy-000057` published as latest re-offering
`artifact-v86` at rollout 100 (no new app build; payload `policySequence` 57, cohort salt
`33b3e122ab049b51b96d1da605e21401`; `update-manifest.json` 1,462 B SHA-256
`f303741e56617a7e33db3248a80d4bd351e2e61fed5ea587f8b6ac7a7c0b4418`) with the sequence-5
metadata assets (`dataset-root.json` 2,187 B `fd6ae602…` unchanged; `dataset-timestamp.json`
555 B `aead84ca…`; `dataset-snapshot.json` 551 B `abe622c0…`; `dataset-targets.json` 1,115 B
`c7253a3b…`). Verified anonymously after publication: `/releases/latest` redirects to
`policy-000057`; the live manifest decodes to sequence 57, OFFER 86/1.1.84 at rollout 100;
`sign-metadata.mjs check` on the live downloads reports sequence 5, versions {root 1,
timestamp 5, snapshot 5, targets 5}; the `dataset-v5` asset size and SHA-256 match targets.
X6532 device activation of sequence 5 is pending the next 24 h check slot (device carried
sequence 4 at publication).

**Publication record, 2026-12-22 (v86/1.1.84).** Carries ADR #350 (Arsene investigation:
protection-state partner wake on STOPPED transition and a debounced one-shot DEGRADED after a
continuous 15-minute episode via a server-decided notification written to the existing
`categoryNotifyOutbox` rail inside the heartbeat transaction and dispatched with pairing +
consent revalidation as `PARTNER_PROTECTION_UPDATE`; client parser/notification 2011; the
protection card now also rendered on the partner hub main page, refreshed at most once a
minute; DNS upstream fallback chain — primary → up to 2 network resolvers → public fallbacks
1.1.1.1/9.9.9.9 (v4) and 2606:4700:4700::1111/2620:fe::fe (v6), family-matched deduped
sinkhole-excluded, `maxAttempts = candidates + 1`). Server side deployed to `myexodus-53804`
on 2026-12-22 (`submitProtectionHeartbeat`, `categoryNotifyTrigger`, `categoryNotifySweep`,
`getCategoryInbox`; deployed zips byte-diffed identical to the repo). Release notes "v86
(1.1.84): Partners are now told when a phone's protection turns off, or stays limited for a
sustained period. The protection status is also shown on the partner dashboard's main page,
not only inside Reports. When the phone's network DNS server fails, the app now tries public
DNS resolvers before giving up, so sites load more reliably and protection no longer flips
between Active and Limited as often. No action needed." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 86 / versionName
1.1.84, APK 53,500,905 bytes, SHA-256
`bf28106aa99a82c95e76f6f3c16540775191ff8bd8b162e86dfd2185f1525247`, `UPDATE_RELEASE_REPOSITORY`
value `Musila-ke/MyExodus-Releases` present in the classes dex (classes4.dex), signed by the
release identity (certificate SHA-256 `8f881880…854b`). Gates before publish: JVM full suite
329 result files / 3,174 tests / 0 failures / 0 errors / 0 skipped (fresh `--rerun` on the
final tree after the version bump); functions 317/317 + `test:category-inbox` emulator 39/39;
:app:lintDebug alone "No issues found."; Opengrep 2.2.0 0 findings (7 rules / 636 files / 32
partially analyzed); Gitleaks 8.30.1 history 316 commits (23.58 MB) + worktree (20.44 MB) 0
leaks; Trivy 0.77.0 app lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical), functions 0;
`UpdatePolicyTest` 27/27 after signing. `artifact-v86` published as an immutable prerelease
(`app-release.apk`, 53,500,905 B); `policy-000056` published as latest with
`update-manifest.json` (1,462 B, SHA-256
`7c59d3c3cb9de7abf4cff9deb286ff4753d3010818c8271256ed8eba78d834dd`, payload `policySequence`
56, cohort salt `7f08ff4249e08dca55a7db2d51d9ee3b`, rollout 100) plus the four
`dataset-*.json` assets re-attached from policy-000055 (sequence-4 envelopes:
`dataset-root.json` 2,187 B `fd6ae602…`; `dataset-timestamp.json` 555 B `140a9601…`;
`dataset-snapshot.json` 551 B `eea5fb88…`; `dataset-targets.json` 1,115 B `9fe81dde…`).
Verified anonymously: `/releases/latest` redirects to `policy-000056`; the live manifest
hashes to `7c59d3c3…34dd` and decodes to sequence 56, OFFER 86/1.1.84 at rollout 100 with
the signed notes; the anonymous APK download is 53,500,905 bytes with SHA-256
`bf28106a…5247`; all four dataset assets match byte-for-byte. **X6532 physical leg PASSED
(2026-12-22, wireless adb `192.168.0.106:5555`):** `install -r` of the built release APK
(versionCode 86 / versionName 1.1.84; `firstInstallTime` 2026-11-15 17:13:06 preserved;
`lastUpdateTime` 2026-12-22 21:42:15), upgrade dialog "MyExodus is now on version 1.1.84",
VPN + enforcement + accessibility services up, crash buffer empty, Partner hub main page
rendered the new "Protection status — On — The phone's last report says protection is on."
card beside "Their phone — Checking in", heartbeat log `state=ACTIVE accepted=true`,
rotation guard `accelerometer_rotation=0 user_rotation=0`.

**Publication record, 2026-12-22 (v85/1.1.83).** Carries ADR #349 (observability
triple-verification: one rail `DiagnosticsRecorder` ledger → Crashlytics + `ingestTelemetry`
→ Firestore `telemetryEvents` with 30-day TTL cleaned daily, 20 areas incl. `telemetry`
worker self-observation and 15 ProductAnalytics events, closed blind spots across rules
lifecycle, milestone notifications, category sync, account/session, partner lifecycle,
domain-usage faults, URL scanner fail-open, VPN 6 h DNS counters, daily `cpu_daily`;
privacy leak fixes; Support report state snapshot; permanent 10-question completion gate in
`app/docs/OBSERVABILITY_REQUIREMENTS.md` + project CLAUDE.md). Server side deployed to
`myexodus-53804` (`ingestTelemetry` callable + `cleanupTelemetryEvents` scheduled, both
us-central1, verified via `firebase functions:list`). Release notes "v85 (1.1.83): App-wide
monitoring is live. Every feature now records privacy-safe, closed-vocabulary outcome rows
(the same rows in your Support report - never browsing history, URLs, or personal data) and
uploads them to a server-only store when signed in, so problems can be diagnosed remotely.
The Support report now opens with a state snapshot; milestone notifications, category sync,
partner sync, the URL scanner and the VPN's DNS path are no longer silent; a 6-hour DNS
traffic summary and a daily CPU-health row watch for anomalies; and a Cloud Monitoring alert
fires on crashes and ANRs. No action needed." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 85 / versionName
1.1.83, APK 53,498,545 bytes, SHA-256
`b77c5399b1ccb3d5820a5b2057349b90e56417e669b13e7275e559c752331bc6`, `UPDATE_RELEASE_REPOSITORY`
value `Musila-ke/MyExodus-Releases` present in the classes dex (classes4.dex), signed by the
release identity (certificate SHA-256 `8f881880…854b`). Gates before publish: JVM full suite
329 result files / 3,167 tests / 0 failures / 0 errors / 0 skipped; functions 313 pass / 0
fail + telemetry emulator 7/7 (deploy inputs); `:app:lintDebug` alone "No issues found.";
Opengrep 2.2.0 0 findings (7 rules / 633 files / 32 partially analyzed); Gitleaks 8.30.1
history 312 commits (23.40 MB) + worktree (20.39 MB) 0 leaks; Trivy 0.77.0 app lockfile 46
HIGH/CRITICAL (42H/4C, baseline-identical), functions 0; `UpdatePolicyTest` 27/27 after
signing. `artifact-v85` published as an immutable prerelease (`app-release.apk`,
53,498,545 B); `policy-000055` published as latest with `update-manifest.json` (1,714 B,
SHA-256 `22045c9f6f8c5418566854311acddc147c135733cb3bdf9d30d6166fdb790742`, payload
`policySequence` 55, cohort salt `38d68c316578d5f8eae1cb9bbb05afac`, rollout 100) plus the
four `dataset-*.json` assets re-attached from policy-000054 (sequence-4 envelopes:
`dataset-root.json` 2,187 B `fd6ae602…`; `dataset-timestamp.json` 555 B `140a9601…`;
`dataset-snapshot.json` 551 B `eea5fb88…`; `dataset-targets.json` 1,115 B `9fe81dde…`).
Verified anonymously: `/releases/latest` redirects to `policy-000055`; the live manifest
hashes to `22045c9f…0742` and decodes to sequence 55, OFFER 85/1.1.83 at rollout 100 with
the signed notes; the anonymous APK download is 53,498,545 bytes with SHA-256
`b77c5399…1bc6`; all four dataset assets match byte-for-byte. **X6532 physical leg PASSED
(2026-12-22, wireless adb `192.168.0.106:5555`):** `install -r` of the built release APK
(versionCode 85 / versionName 1.1.83; `firstInstallTime` 2026-11-15 17:13:06 preserved),
MainActivity launched, and the device drained its full 500-row ledger in 5 `ingestTelemetry`
calls into `telemetryEvents` (8 areas, 22 codes, `expiresAtMs` = received + 30 days exactly,
closed-vocabulary details only). **API-37 AVD leg PASSED:** Adult category ON starts the
tunnel; Restrict YouTube ON maps `www.youtube.com` → `restrict.youtube.com (216.239.38.120)`
with `safesearch_on`/`safesearch_hit` ledger rows; OFF resolves all YouTube hosts normally
while `www.google.com` stays mapped; ON again restores the mapping after resolver cache
expiry; rotation guard `accelerometer_rotation=0 user_rotation=0`
(`app/docs/device-evidence-2026-12-22-observability-remote-telemetry.md`).

**Publication record, 2026-12-22 (v84/1.1.82).** Carries ADR #348 (Private DNS strict
predicate: only a configured hostname marks protection Limited — opportunistic ("Automatic")
and API < 28's `unsupported(<28)` no longer do; the Category blocking card and the Rules
engine banner explain the fix and carry an "Open settings" button that lands on the screen
holding the Private DNS row; chain MIUI-family component → `ACTION_AIRPLANE_MODE_SETTINGS` →
`ACTION_WIRELESS_SETTINGS` → `ACTION_SETTINGS`; device evidence in
`app/docs/device-evidence-2026-12-22-private-dns-engine-and-deeplink.md`). Release notes
"v84 (1.1.82): Private DNS set to Automatic no longer marks protection as Limited while
category blocking is still working; only a Private DNS hostname bypasses it. When a hostname
is set, the Category blocking card and the Rules banner now explain the fix and include an
Open settings button that goes to the screen with the Private DNS setting." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 84 / versionName
1.1.82, APK 53,465,701 bytes, SHA-256
`e704161bf6d7cf07dfce38edc4ff85e991451f84cf777e4e943386278719db06`, `UPDATE_RELEASE_REPOSITORY`
value `Musila-ke/MyExodus-Releases` present in the classes dex (classes4.dex), signed by the
release identity (certificate SHA-256 `8f881880…854b`). Gates before publish: JVM suite 327
suites / 3,145 tests / 0 failures / 0 errors / 0 skipped; no functions or rules changes
since the 2026-12-19 deploy (nothing else to deploy); `:app:lintDebug` alone "No issues
found."; Opengrep 2.2.0 0 findings (7 rules / 628 files / 32 partially analyzed); Gitleaks
8.30.1 history 311 commits (23.37 MB) + worktree (20.23 MB) 0 leaks; Trivy 0.77.0 app
lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical), functions 0; `UpdatePolicyTest` 27/27
after signing. `artifact-v84` published as an immutable prerelease (`app-release.apk`,
53,465,701 B); `policy-000054` published as latest with `update-manifest.json` (1,354 B,
SHA-256 `1bf9eb05259cc1085936844836a4760cba14d84fb4630b04c72337a1a5c2d10d`, payload
`policySequence` 54, cohort salt `bc398c5fabd299440c8c4b9a56bb27e4`, rollout 100) plus the
four `dataset-*.json` assets re-attached from policy-000053 (sequence-4 envelopes:
`dataset-root.json` 2,187 B `fd6ae602…`; `dataset-timestamp.json` 555 B `140a9601…`;
`dataset-snapshot.json` 551 B `eea5fb88…`; `dataset-targets.json` 1,115 B `9fe81dde…`).
Verified anonymously: `/releases/latest` redirects to `policy-000054`; the live manifest
hashes to `1bf9eb05…d10d` and decodes to sequence 54, OFFER 84/1.1.82 at rollout 100 with
the signed notes; the anonymous APK download is 53,465,701 bytes with SHA-256 `e704161b…db06`;
all four dataset assets match byte-for-byte. **X6532 physical leg PASSED (2026-12-22,
wireless adb `192.168.0.106:5555`):** `install -r` of the built release APK — `versionCode 84
/ versionName 1.1.82`, `lastUpdateTime` 2026-12-22 14:36:47, `firstInstallTime` 2026-11-15
17:13:06 preserved; installed `base.apk` SHA-256 `e704161b…db06` equals the published
artifact byte-for-byte; process pid 24806 alive; crash buffer empty; with
`private_dns_mode=hostname` (`one.one.one.one`) the Category blocking card showed the new fix
copy and an "Open settings" button (content-desc "Open settings, Private DNS") and tapping
it landed on `com.android.settings/.Settings$ConnectedDeviceDashboardActivity` ("More
Connections") with the Private DNS row visible (value `one.one.one.one`; the row opens the
"Select Private DNS Mode" dialog); switching to `opportunistic` logged `MARKER: vpn-state
ACTIVE` 14:38:26.686, the card/row read "On for plain DNS only" with no fix copy or button,
and mapping kept working (duckduckgo.com → safe.duckduckgo.com, www.yandex.com →
familysearch.yandex.ru, www.google.com → forcesafesearch.google.com); restoring `off` kept
ACTIVE and mapping; rotation guard `accelerometer_rotation=0 user_rotation=0`; phone left
with `private_dns_mode=off`.

**Publication record, 2026-12-22 (v83/1.1.81).** Carries ADR #346 (YouTube Strict switch,
owner directive 2026-12-21: per-provider default-on toggle inside the Adult opt-in; off
leaves the other four SafeSearch providers enforced) and ADR #347 (`vpn-tun` pump spin fix:
`Os.poll` on API ≥ 28 + 10 ms zero-read backoff — a non-blocking TUN fd on the X6532 kept one
core at 100% for hours, pre-existing since before v81; device evidence + battery re-check in
`app/docs/device-evidence-2026-12-21-youtube-toggle-battery.md`). v82 was built and
device-tested (toggle leg) but never published. Release notes "v83 (1.1.81): YouTube
restricted mode is now its own switch — on by default; turn it off in Settings → Category
blocking → Adult content → Restrict YouTube to use YouTube normally while the other SafeSearch
sites stay restricted. Also fixed a background CPU loop in the VPN tunnel that could drain
battery on some phones." Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`;
versionCode 83 / versionName 1.1.81, APK 53,464,725 bytes, SHA-256
`5dd4b959feeadc8881aaac4342448b7097b6c94e009897ea799ca16989b0764e`, `UPDATE_RELEASE_REPOSITORY`
value `Musila-ke/MyExodus-Releases` present in the classes dex (BuildConfig, classes4.dex),
signed by the release identity (certificate SHA-256 `8f881880…854b`). Gates before publish:
JVM suite 327 suites / 3,143 tests / 0 failures / 0 errors / 0 skipped; no functions or rules
changes since the 2026-12-19 deploy (nothing else to deploy); `:app:lintDebug` alone "No
issues found."; Opengrep 2.2.0 0 findings (7 rules / 628 files / 32 partially analyzed);
Gitleaks 8.30.1 history 310 commits (23.33 MB) + worktree (20.21 MB) 0 leaks; Trivy 0.77.0 app
lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical), functions 0; `UpdatePolicyTest` 27/27
after signing. `artifact-v83` published as an immutable prerelease (`app-release.apk`,
53,464,725 B); `policy-000053` published as latest with `update-manifest.json` (1,334 B,
SHA-256 `36881df279afeb15ae0549357b5b482d9f85f091aa52b694043db8837a794cd3`, payload
`policySequence` 53, cohort salt `fea5fa2a50c796b3553cb14e9429bb64`, rollout 100) plus the
four `dataset-*.json` assets re-attached from policy-000052 (sequence-4 envelopes:
`dataset-root.json` 2,187 B `fd6ae602…`; `dataset-timestamp.json` 555 B `140a9601…`;
`dataset-snapshot.json` 551 B `eea5fb88…`; `dataset-targets.json` 1,115 B `9fe81dde…`).
Verified anonymously: `/releases/latest` redirects to `policy-000053`; the live manifest
hashes to `36881df2…4cd3` and decodes to sequence 53, OFFER 83/1.1.81 at rollout 100 with the
signed notes; the anonymous APK download is 53,464,725 bytes with SHA-256 `5dd4b959…07e4e`;
all four dataset assets match byte-for-byte. **X6532 physical leg PASSED (2026-12-22,
wireless adb `192.168.0.106:5555`):** `install -r` of the built release APK — `versionCode 83
/ versionName 1.1.81`, `lastUpdateTime` 2026-12-21 23:35:08, `firstInstallTime` 2026-11-15
17:13:06 preserved; installed `base.apk` SHA-256 `5dd4b959…07e4e` equals the published
artifact byte-for-byte; process pid 17638 alive; `tun0` up; crash buffer empty; all five
YouTube hostnames → `restrict.youtube.com` (216.239.38.120) after the switch was confirmed ON
in the UI (it was found OFF at 00:02 and restored — evidence doc §6); rotation guard
`accelerometer_rotation=0 user_rotation=0`.

**Publication record, 2026-12-21 (v81/1.1.79).** Carries ADR #342 (relative-day labels count
calendar days), ADR #343 (protection copy says what the phone reported and what is not
running), ADR #344 (process-start VPN re-ensure + persisted revoke hold — a process death no
longer leaves the website tunnel down), and ADR #345 (offline dataset checks return the closed
`metadata_unreachable` failure instead of crashing; every URL-scanner tree read runs off the
main thread via the scanner's daemon executor). v80/1.1.78 was built and device-tested but
never published — owner hold pending Alpha's report, lifted 2026-12-21 ("i'm tired of waiting
for alpha ... push an update to releases ensure all that needs to be deployed is deployed
too"). Release notes "v81 (1.1.79): website blocking is more reliable — the protected tunnel
now comes back on its own after the app restarts, browser page scanning no longer freezes the
app, and checking for dataset updates while offline no longer crashes. Protection copy now
says what the phone reported, and \"days ago\" labels count calendar days." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 81 / versionName 1.1.79,
APK 53,463,785 bytes, SHA-256
`6a48a9595a81e061826ca548a0fc4b41722d93abb343557125b52573a29dde77`, `UPDATE_RELEASE_REPOSITORY`
value `Musila-ke/MyExodus-Releases` present in the classes dex (classes4.dex, 3 matches),
signed by the release identity (certificate SHA-256 `8f881880…854b`). Gates before publish:
JVM suite 326 suites / 3,137 tests / 0 failures / 0 errors / 0 skipped; functions unit suite
302/302 unchanged since the 2026-12-19 deploy (no functions or rules changes since; nothing
else to deploy); `:app:lintDebug` alone "No issues found."; Opengrep 0 findings (7 rules / 630
files / 32 partially analyzed); Gitleaks history 308 commits (23.31 MB) + worktree (20.16 MB)
0 leaks; Trivy app lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical), functions 0;
`UpdatePolicyTest` 27/27 after signing. `artifact-v81` published as an immutable prerelease
(`app-release.apk`, 53,463,785 B); `policy-000052` published as latest with
`update-manifest.json` (1,338 B, SHA-256
`58d86a9c19c9744337493784b9a4eb8616091e96613961f1b4327bb7764133d7`, payload `policySequence`
52, cohort salt `2cac2ba62c06145f9706e1fb7a6fddc0`, rollout 100) plus the four `dataset-*.json`
assets carrying the sequence-4 envelopes (`dataset-root.json` 2,187 B `fd6ae602…` unchanged;
`dataset-timestamp.json` 555 B `140a9601…`; `dataset-snapshot.json` 551 B `eea5fb88…`;
`dataset-targets.json` 1,115 B `9fe81dde…`). Verified anonymously: `/releases/latest`
redirects to `policy-000052`; the live manifest hashes to `58d86a9c…33d7` and decodes to
sequence 52, OFFER 81/1.1.79 at rollout 100 with the signed notes; the anonymous APK download
is 53,463,785 bytes with SHA-256 `6a48a959…dde77`; all four dataset assets match
byte-for-byte; `dataset-v4` serves 200 (14,154,864 B). **X6532 physical leg PASSED
(2026-12-21, wireless adb `192.168.0.106:5555`; USB detached):** `adb install -r` of the
anonymously fetched release APK — `lastUpdateTime` 2026-12-21 16:18:24, `firstInstallTime`
2026-11-15 17:13:06 preserved, `versionCode 81 / versionName 1.1.79`; process pid 14967 alive;
`DnsSinkholeVpnService` bound and VPN network CONNECTED on `tun0` owned by uid 10423 (DNS
192.0.2.53); `EnforcementForegroundService` foreground (channel `protection_status`);
`BlockerAccessibilityService` enabled + bound ("MyExodus blocker"); crash buffer empty;
rotation guard `accelerometer_rotation=0 user_rotation=0`. **v81 device proof — ADR #345
live repro (2026-12-21, AVD `MyExodus_API37` / android-37.0 google_apis x86_64, userdebug;
offline-crash pair on release builds, scanner evidence on the v81 debug build of dev
`3de3d6a`):** (1) Offline dataset check — v79/1.1.77 fresh install, network off, Settings →
Category blocking → FATAL 16:42:08.553 (`am_crash … GaiException, android_getaddrinfo failed:
EAI_NODATA`; dropbox `UnknownHostException` ← `DatasetDownloader.open(DatasetDownloader.kt:201)`
← `fetchEnvelope` ← `check` ← `checkIfDue`), process died; v81/1.1.79 `install -r` over v79
still offline, same screen → `W MyExodusDatasetUpdater: dataset check failed:
metadata_unreachable`, pid alive, crash buffer empty, `domain_intel_update.xml` failures=1 /
last_failure=metadata_unreachable, ledger `{"a":"domain_intel","c":"metadata_unreachable"}`,
screen "No site list installed yet". (2) URL-scanner off-main tree reads — Chrome discovery
17:06:57.556 `address bar discovered: com.android.chrome -> com.android.chrome:id/url_bar`;
scans 17:07:01.531 `url scan gen=3 focused=false 'example.com' -> Allow` and 17:08:05–09
`'en.wikipedia.org/wiki/Android_(operating_system)'`; SIGQUIT `trace_03` (17:07:58.225) and
`trace_05` (17:12:29.598) show `MyExodusUrlTree` blocked in
`findAccessibilityNodeInfosByViewId` (`BrowserUrlScanner.kt:360`, `DumpLatencyMs` 6875.86 /
8313.51) while `main` idles in `Looper.loop` (0.45 ms); cached pool 1→4 threads in `trace_04`,
back to 1 in `trace_06`. (3) Residual main-thread reads captured — `trace_06` (17:12:38.940)
`main` in `onAccessibilityEvent(BlockerAccessibilityService.kt:198)` →
`windowFor(BlockerAccessibilityService.kt:1375)` → `getWindows` →
`AccessibilityInteractionClient.getWindowsOnAllDisplays` → binder during an app-switch storm
(CPU pressure `some avg10=99.63`): two WSC transitions took 4.1 s / 4.7 s event→decide (calm
17:08:01.892: same ms); Chrome ANR'd (`am_anr … com.android.chrome … Waited 5025ms`,
17:13:04.735), MyExodus did not — 0 `am_anr`, crash buffer empty, no new dropbox entry, pid
7612 alive, service bound, scans continuing (`17:12:38.430 url scan gen=3 … -> Allow`). Full
evidence: `app/docs/device-evidence-2026-12-21-adr345-live-repro.md` (also ADR #345 Device
proof). (`uiautomator dump` destroys the accessibility service on
this AVD — avoided during these runs.)

**Publication record, 2026-12-19 (v79/1.1.77).** Carries ADR #341 (owner report 2026-12-19,
day-7 milestone notification only posted at app open because a background evaluation stamped
the milestone and `MilestoneScheduler.reconcile` cancelled the pending `MILESTONE_ALARM`):
`MilestoneAlerter.deliverUnclaimedFor(habitIds)` delivers a stamp in the same call chain — wired
into the partner-sync pass (`AccountabilityModule` lambda over `evaluateDueStreaks()`), the
widget writer's `refreshStreak()`, and `StreaksViewModel.selectHabit`/`deleteHabit`. Release
notes "v79 (1.1.77): milestone notifications now appear as soon as the milestone is reached,
even when the app is in the background." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 79 / versionName 1.1.77,
APK 53,447,293 bytes, SHA-256
`ea131a76fc381a9cb3987b05730f0ec11b5269793e00e664e22f6278ed059fef`, `UPDATE_RELEASE_REPOSITORY`
value `Musila-ke/MyExodus-Releases` present in the classes dex (2 matches), signed by the
release identity (certificate SHA-256 `8f881880…854b`). Gates before publish: JVM suite 324
suites / 3,120 tests / 0 failures / 0 errors / 0 skipped; functions unit suite 302/302;
`:app:lintDebug` alone "No issues found."; Opengrep 0 findings (7 rules / 630 files / 32
partially analyzed — run on 2.1.0, re-run on 2.2.0 after the tool update, 0 findings); Gitleaks
history 299 commits (23.23 MB) + worktree (20.10 MB) 0 leaks; Trivy app lockfile 46
HIGH/CRITICAL (42H/4C, baseline-identical), functions 0; `UpdatePolicyTest` 27/27 after
signing. `artifact-v79` published as an immutable prerelease (`app-release.apk`, 53,447,293 B);
`policy-000051` published as latest with `update-manifest.json` (1,066 B, SHA-256
`2cbde0aa4888bd8832b7ef6b825264ae860186188d88ae38c270d7deadeac950`, payload `policySequence`
51, cohort salt `b2c6ea6c5cba0398f84e74291d59088f`, rollout 100) plus the four `dataset-*.json`
assets byte-identical to `policy-000050`'s (`fd6ae602…`, `970202a4…`, `2ab95006…`,
`f30b5479…`). Verified anonymously: `/releases/latest` redirects to `policy-000051`; the live
manifest hashes to `2cbde0aa…` and decodes to sequence 51, OFFER 79/1.1.77 at rollout 100 with
the signed notes; the anonymous APK download is 53,447,293 bytes with SHA-256
`ea131a76…59fef`; all four dataset assets match byte-for-byte. **X6532 physical leg PASSED
(2026-12-19 late evening, USB adb; the handset was unreachable at publication time — wireless
adb `192.168.0.106:5555` offline, "No route to host", 100% ping loss, no USB device — and
reattached over USB):** owner-installed in-app self-update on the handset — `lastUpdateTime`
2026-12-19 20:48:30, `firstInstallTime` 2026-11-15 17:13:06 preserved, `versionCode 79 /
versionName 1.1.77`, installed `base.apk` SHA-256 `ea131a76…` = the published artifact;
post-upgrade dialog "MyExodus is now on version 1.1.77"; Updates pane "You're on version
1.1.77, the latest version." / "Installed version 1.1.77" / "Last installation succeeded.";
Support report header `App: 1.1.77 (79) / Device: INFINIX Infinix X6532 · Android 34`; ledger
chain `update: check_ok (seq:51_OFFER_ver:79)` 20:42:41 → `download_enqueued
(seq:51_ver:79_bytes:53447293)` 20:42:48 → `download_verified (seq:51_ver:79_bytes:53447293)`
20:47:34 → `install_committed (seq:51_ver:79)` 20:47:48 → `install_status
(seq:51_ver:79_0_message_INSTALL_SUCCEEDED:_Session_installed)` 20:48:46; rotation guard
`accelerometer_rotation=0 user_rotation=0`. **Emulator release leg PASSED (`UpdaterTest_API34`, API
34, release APK, 2026-12-19):** fresh install of the published APK (the AVD's earlier v46 build
uninstalled first) → `versionCode 79 / versionName 1.1.77`, installed `base.apk` SHA-256
`ea131a76…`; app launch enqueued `UpdateCheckWorker` exactly as a device would
(`enqueueForegroundIfDue`) → WorkManager `UpdateCheckWorker` result SUCCESS 19:50:30.142 EAT →
ledger `update: check_ok (seq:51_OFFER_ver:79)` 19:50:30.140 EAT (the signed live policy
decoded and accepted against the shipped key); dataset metadata check
`domain_intel: dataset_metadata_ok seq_3`; note `domain_intel: artifact_download_failed` — the
13.5 MB `dataset-v3` artifact download timed out on the emulator's network (the asset itself
answers 200 from the host; dataset-v3 is unchanged from v78).

**Publication record, 2026-12-19 (v78/1.1.76).** Carries the support-report share fix (owner
report 2026-12-19): Settings → Support report now shares the report as a `.txt` file attachment
through a `FileProvider` (`${applicationId}.support`, cache
`support-reports/myexodus-support-report.txt`, `ACTION_SEND` `text/plain` + `EXTRA_STREAM` with
a read grant) — the old `EXTRA_TEXT` body was cut at exactly 20,000 characters by the receiving
app (Alpha's 12-18 and 12-19 reports both cut at 20,000; the cut is in the share/paste channel,
not app code), and the text extra survives only as the fallback when the cache file cannot be
written (`SupportReportShareTest`). Release notes "v78 (1.1.76): the support report now shares
as a text file attachment, so long reports arrive complete instead of being cut off." Built
with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 78 / versionName
1.1.76, APK 53,447,293 bytes, SHA-256
`46705318398553b6d30dc8dbf84db75a0e0c014b7d547f3ecc5077b77e0ff462`, dexdump
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in classes4.dex (also
classes5.dex), signed by the release identity (certificate SHA-256 `8f881880…854b`). Gates
before publish: JVM suite 324 classes / 3,118 tests / 0 failures / 0 errors / 0 skipped;
functions unit suite 302/302; `:app:lintDebug` alone "No issues found."; Opengrep 0 findings
(32 files partially analyzed); Gitleaks history 296 commits (23.21 MB) + worktree (20.09 MB)
0 leaks; Trivy app lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical), functions 0;
`UpdatePolicyTest` 27/27 after signing. `artifact-v78` published as an immutable prerelease
(`app-release.apk`, 53,447,293 B); `policy-000050` published as latest with
`update-manifest.json` (1,066 B, SHA-256
`c305d8c450d2422765787e0b1edad0dad6ab0f95a85b4a59b4e604c1d8cf2ea3`, payload `policySequence`
50, cohort salt `f4baadbd16bac8c061af68073736cf83`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000049`'s (`fd6ae602…`, `970202a4…`,
`2ab95006…`, `f30b5479…`). Verified anonymously: `/releases/latest` redirects to
`policy-000050`; the live manifest hashes to `c305d8c4…` and decodes to sequence 50, OFFER
78/1.1.76 at rollout 100 with the signed notes; the anonymous APK download is 53,447,293 bytes
with SHA-256 `46705318…`; all four dataset assets match byte-for-byte. **X6532 device leg
PASSED (wireless adb):** v78 installed over v76 with `install -r` (versionCode 78 /
versionName 1.1.76; `firstInstallTime` 2026-11-15 17:13:06 preserved, `lastUpdateTime`
2026-12-19 14:40:59; installed base.apk hashes to `46705318…`); post-upgrade dialog "MyExodus
is now on version 1.1.76"; Updates dialog "You're on version 1.1.76, the latest version." /
"Last verified update check: 0 minutes ago" / "Last installation succeeded." after Check again
(Settings row "Up to date, checked 0 minutes ago"); support report header "App: 1.1.76 (78) /
Device: INFINIX Infinix X6532 · Android 34" with the ledger ending
`update: check_ok (seq:50_OFFER_ver:78)` 14:42:02 EAT; Share report opened the system chooser
with the `myexodus-support-report.txt` file attachment chip (the v78 fix's device proof).
`scripts/rotation-guard.sh` re-verified `accelerometer_rotation=0 user_rotation=0`.

**Publication record, 2026-12-19 (v77/1.1.75).** Carries the category-report notification fix
(owner report 2026-12-19): the digest and sharing-update wakes now carry the routing `pairId`
(`functions/category-inbox-logic.js`), the app names the partner from the local pairing label
in the unlocked digest copy (lockscreen copy stays generic) and both taps open that pair's
reports page. Backend deployed the same day: `categoryNotifyTrigger` + `categoryNotifySweep`
updated on myexodus-53804. Release notes "v77 (1.1.75): the category report notification now
names the partner who shared it and opens their reports page when tapped." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 77 / versionName 1.1.75,
APK 53,446,865 bytes, SHA-256
`1ae44d088eab142d1883a42ba056e88decd96dd605ab2c3059107afd70da83f8`, dexdump
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in classes4.dex, signed
by the release identity (certificate SHA-256 `8f881880…854b`). Gates before publish: JVM suite
323 classes / 3,117 tests / 0 failures / 0 errors / 0 skipped; functions unit suite 302/302;
category-inbox Firestore emulator suite 34/34; `:app:lintDebug` alone "No issues found.";
Opengrep 7 rules / 630 files / 0 findings; Gitleaks history 293 commits (23.19 MB) + worktree
(20.08 MB) 0 leaks; Trivy app lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical), functions
0; `UpdatePolicyTest` 27/27 after signing. `artifact-v77` published as an immutable prerelease
(`app-release.apk`, 53,446,865 B); `policy-000049` published as latest with
`update-manifest.json` (1,058 B, SHA-256
`44b184094ba02f05fa358e3a20ae4a5511f5eb3c0066e544a1e960b5630cdc42`, payload `policySequence`
49, cohort salt `8b4210e806ed4bcbf7c60d9a69cd5efa`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000048`'s (`fd6ae602…`, `970202a4…`,
`2ab95006…`, `f30b5479…`). Verified anonymously: `/releases/latest` redirects to
`policy-000049`; the live manifest hashes to `44b18409…` and decodes to sequence 49, OFFER
77/1.1.75 at rollout 100 with the signed notes; the anonymous APK download is 53,446,865 bytes
with SHA-256 `1ae44d08…`; all four dataset assets match byte-for-byte. **X6532 device leg
BLOCKED:** the handset was not attached during this session (`adb devices` showed
`192.168.0.106:5555 offline`), so neither the `install -r` nor the in-app update leg ran; the
phone last ran v76/1.1.74. The wake fix takes effect for FCM wakes only once the recipient's
app is on v77 (older builds ignore the added `pairId` key and keep the generic copy).

**Publication record, 2026-12-18 (v76/1.1.74).** Carries the SafeSearch DNS tier (content-level
plan FR-02 / §8.3; ADR #340): mapped A/AAAA queries are chased through the resolver (CNAME +
relayed real A/AAAA, TTL ≤60 s), SVCB/HTTPS get NODATA, gated on the Adult category opt-in;
v75/1.1.73 was an unpublished intermediate test build (same tier, installed by `install -r` for
the v75 device proof) and v76 adds the owner-directed Yandex Search manifest entries
(`yandex.ru`/`yandex.com` + `www.` → `familysearch.yandex.ru`, 14 entries / 5 providers).
Release notes "v76 (1.1.74): browser search is now filtered when adult-content protection is
on. Google, Bing, DuckDuckGo, YouTube and Yandex image and web search are locked to their
strictest SafeSearch through the app's DNS protection." Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 76 / versionName 1.1.74,
APK 53,446,393 bytes, SHA-256
`89a49de39441b20aff30ebedd4129e7bfa74e3b1386a059b1cdb6f42b9e9b737`, dexdump
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in classes4.dex, signed
by the release identity (certificate SHA-256 `8f881880…854b`). Gates before publish: JVM suite
323 classes / 3,113 tests / 0 failures / 0 errors / 0 skipped; `:app:lintDebug` alone "No
issues found."; Opengrep 7 rules / 630 files / 0 findings; Gitleaks history 291 commits
(23.13 MB) + worktree (20.07 MB) 0 leaks; Trivy app lockfile 46 HIGH/CRITICAL (42H/4C,
baseline-identical), functions 0; `UpdatePolicyTest` 27/27 after signing. `artifact-v76`
published as an immutable prerelease (`app-release.apk`, 53,446,393 B); `policy-000048`
published as latest with `update-manifest.json` (1,190 B, SHA-256
`aa270e8a8eb879771bc06ce07470584c0887ebd251a9a277ab008c232073798d`, payload `policySequence`
48, cohort salt `8cbd20072e8b08a24893e1ae69b7d1cf`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000047`'s (`fd6ae602…`, `970202a4…`,
`2ab95006…`, `f30b5479…`). Verified anonymously: `/releases/latest` redirects to
`policy-000048`; the live manifest hashes to `aa270e8a…` and decodes to sequence 48, OFFER
76/1.1.74 at rollout 100 with the signed notes; the anonymous APK download is 53,446,393 bytes
with SHA-256 `89a49de3…`; all four dataset assets match byte-for-byte. **X6532 device leg:**
v76 was installed over v75 with `install -r` before publication for the Yandex device proof
(`lastUpdateTime` 2026-12-18 22:45:12, `firstInstallTime` 2026-11-15 17:13:06 preserved,
versionCode=76 / versionName=1.1.74); the installed base.apk hashes to `89a49de3…` — identical
to the published artifact. After publication the in-app channel check was driven on the phone:
Updates dialog "You're on version 1.1.74, the latest version." / "Last verified update check:
0 minutes ago" / "Last installation succeeded."; support report header "App: 1.1.74 (76)" with
the ledger ending `update: check_ok (seq:48_OFFER_ver:76)` at 23:18:28 EAT (and `safesearch_on
(udp53_only)` at 22:45:27 plus `safesearch_hit (yandex_search_cname_udp53)` /
`yandex_search_nodata_udp53` rows); Settings → Updates row "Up to date, checked 0 minutes ago".
Because the phone already ran v76 via `install -r`, the in-app self-update v75 → v76 transfer
leg was not run — the update path was proven v73 → v74 on this device earlier the same day
(record below). `scripts/rotation-guard.sh` re-verified `accelerometer_rotation=0
user_rotation=0`.

**Publication record, 2026-12-18 (v74/1.1.72).** Carries the vibration alert channels (ADR
#338), the DNS upstream clamp + 30-second recovery hold (ADR #339), and the installer-status
message in update diagnostics (`inst` now carries a bounded `EXTRA_STATUS_MESSAGE` text —
first on-device proof: this update's own `install_status` row below). Release notes "v74
(1.1.72): partner alerts now vibrate properly on a phone in vibrate mode, and DNS recovery
holds a clean 30-second window so a flaky network upstream no longer flickers protection
health." Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode
74 / versionName 1.1.72, APK 53,446,393 bytes, SHA-256
`6f88098f6719f2b1261d5dd90eae4405970734b3b54d1e2dc5066f1bc724b576`, dexdump
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in classes4.dex
(also classes5.dex), signed by the release identity (certificate SHA-256 `8f881880…854b`).
Gates before publish: JVM suite 321 classes / 3,094 tests / 0 failures / 0 errors / 0
skipped; `:app:lintDebug` alone "No issues found."; Opengrep 7 rules / 626 files / 0
findings; Gitleaks history 290 commits + worktree 0 leaks; Trivy app lockfile 46
HIGH/CRITICAL (42H/4C, baseline-identical), functions 0; `UpdatePolicyTest` 27/27 after
signing. `artifact-v74` published as an immutable prerelease (`app-release.apk`,
53,446,393 B); `policy-000047` published as latest with `update-manifest.json` (1,150 B,
SHA-256 `75c8c5e38d7786a97cacc90c53aea9a9cdf29843713669259e78f14f638c58e6`, payload
`policySequence` 47, cohort salt `69f5a799f879753ec98a5022927c982d`, rollout 100) plus the
four `dataset-*.json` assets byte-identical to `policy-000046`'s. Verified anonymously:
`/releases/latest` redirects to `policy-000047`; the live manifest hashes to `75c8c5e3…`
and decodes to sequence 47, OFFER 74/1.1.72 at rollout 100 with the signed notes; the
anonymous APK download is 53,446,393 bytes with SHA-256 `6f88098f…`; all four dataset
assets match byte-for-byte. **X6532 device leg:** in-app self-update v73 → v74 through the
live channel (check_ok seq:47_OFFER_ver:74 at 21:14:27 EAT; download_enqueued →
transfer_started 21:14:28; download_verified 53,446,393 B 21:17:15; install_committed
21:17:25; Install tapped; Play Protect scanned; install completed 21:18:16 with
`installerPackageName=com.example.myexodus`, versionCode=74 / versionName=1.1.72,
`firstInstallTime` 2026-11-15 17:13:06 preserved). Post-install: the post-upgrade notice
showed "MyExodus is now on version 1.1.72" with the signed v74 notes; Settings → Updates
"Up to date, checked 1 minute ago", About "Version 1.1.72"; the Updates dialog read "You're
on version 1.1.72, the latest version." / "Last installation succeeded."; the support report
(header "App: 1.1.72 (74)") recorded the ledger chain ending `update: install_status
(seq:47_ver:74_0_message_INSTALL_SUCCEEDED:Session_installed)` — the new
`EXTRA_STATUS_MESSAGE` capture proven on device; notification channels
`partner_accountability_events_v2` / `availability_alerts_v2` read `mVibrationEnabled=true`
with both `_v1` ids tombstoned (`mDeleted=true`); VPN network 697 (tun0, sinkhole DNS
192.0.2.53 / fd00:14:14::53) CONNECTED and validated, startup sequence `vpn: start →
degraded (DNS_LOOP_DOWN) → active` (the documented start transition) with no further
DEGRADED rows; blocker FGS ticks `degradation=null`; no FATAL, pid 30819 alive;
`scripts/rotation-guard.sh` re-verified `accelerometer_rotation=0 user_rotation=0`.

**Publication record, 2026-12-16 (v73/1.1.71).** The partner Rules & blocks crash fix (ADR
#337: `AppLabels.publish()` dispatches all Compose-state writes to the main looper; release
notes "v73 (1.1.71): fixed the crash when opening a partner's Rules & blocks page."). Built
with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 73 / versionName
1.1.71, APK 53,430,009 bytes, SHA-256
`61f0416fe5ac73a3822f672d93014025836979c1ac4e897d876abc1e5edc0474`, dex `BUILD_CONFIG`
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in classes4.dex,
signed by the release identity (certificate SHA-256 `8f881880…854b`). Gates before publish:
JVM suite 316 classes / 3,043 tests / 0 failures / 0 errors / 0 skipped; `:app:lintDebug`
alone "No issues found."; Opengrep 7 rules / 621 files / 0 findings; Gitleaks history +
worktree 0 leaks; Trivy app lockfile 46 HIGH/CRITICAL (42H/4C, baseline-identical guava/netty/
bcprov tooling classpaths), functions 0. `artifact-v73` published as an immutable prerelease
(`app-release.apk`); `policy-000046` published as latest with `update-manifest.json` (994 B,
SHA-256 `fdbfed6002bd23ce68b7876908515f39b8a29721226db631f183e374f6c84d7a`, payload
`policySequence` 46, cohort salt `3123cccf239d5850016a4896eaad9915`, rollout 100) plus the
four `dataset-*.json` assets byte-identical to `policy-000045`'s. Verified anonymously:
`/releases/latest` redirects to `policy-000046`; the `latest/download/update-manifest.json`
hashes to `fdbfed60…` and decodes to sequence 46, OFFER 73/1.1.71 at rollout 100 with the
signed notes; the anonymous APK download is 53,430,009 bytes with SHA-256 `61f0416f…`; all
four dataset assets match the sequence-3 record. **X6532 device leg:** in-app self-update
v72 → v73 through the live channel (Check again resolved "Version 1.1.71 is available",
51.0 MB, signed notes; the download ran to "The download is verified. Android will show its
install screen."; the Install tap showed "Waiting for the system installer. Follow its prompt
to finish."; Play Protect raised "App scan recommended" and the scan ran; the replace
completed at 15:15:35 EAT with `installerPackageName=com.example.myexodus`, versionCode=73 /
versionName=1.1.71, `firstInstallTime` 2026-11-15 17:13:06 preserved). Post-install: the
post-upgrade notice showed the signed v73 notes ("MyExodus is now on version 1.1.71");
Settings → Updates shows "Up to date, checked 3 minutes ago", About "Version 1.1.71";
Partner → Alpha → Rules & blocks opened 3× (incl. 2 open/close cycles) — 7 updates listed
(TikTok Lite, instagram.com rows), labels resolved, pid 7936 unchanged, crash buffer empty,
no FATAL/AndroidRuntime in logcat; `scripts/rotation-guard.sh` re-verified
`accelerometer_rotation=0 user_rotation=0`.

**Publication record, 2026-12-14 (v68/1.1.66).** Built with the permanent release identity
(certificate SHA-256 `8f881880…854b`, versionCode 68 / versionName 1.1.66, APK 53,428,761
bytes, SHA-256 `483a23d1a414390ef6fb7cad01bdf77b86b2e2d21b3fd0cbe529644623956b95`) with the
now fail-closed `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` flag; dexdump
confirms `BuildConfig.UPDATE_RELEASE_REPOSITORY = "Musila-ke/MyExodus-Releases"` and version
68/1.1.66 in classes4.dex. `artifact-v68` published as an immutable prerelease;
`policy-000041` published as latest with `update-manifest.json` (1,290 B, SHA-256
`74cbbeed6b31f0fb0f4d98d48c1cc099a639bed2e33a08650836b66b3854d604`, payload `policySequence`
41, cohort salt `fac80244509966901d322a282471af82`) plus the four `dataset-*.json` assets
byte-identical to `policy-000040`'s. Verified after publication: the anonymous
`latest/download/update-manifest.json` hashes to `74cbbeed…` and decodes to sequence 41,
OFFER 68/1.1.66 at rollout 100 with the signed release notes; the anonymous artifact download
is 53,428,761 bytes with SHA-256 `483a23d1…`; all four dataset asset hashes match the
sequence-3 record. Release notes: the partner protection card now reflects a phone whose DNS
tunnel is off (a consented phone checks in on schedule and on every protection state change,
so the partner sees Stopped instead of a stale Unknown); the update dialog shows progress
while the installer prepares and installs. **X6532 device leg:** in-app self-update v67 → v68
through the live channel (Check again resolved 1.1.66, 51.0 MB; download verified; the
system installer's Play Protect scan/warning prompts followed; install completed by the
in-app session, `installerPackageName=com.example.myexodus`, `firstInstallTime` 2026-11-15
17:13:06 preserved, `lastUpdateTime` 2026-12-14 16:44:05, versionCode=68/1.1.66). On v68 the
post-upgrade notice showed the signed v68 notes, the Updates dialog reads "You're on version
1.1.66, the latest version." with "Last installation succeeded.", and logcat recorded
`MyExodusProtectionHeartbeat: heartbeat state=ACTIVE accepted=true` (the new state-join path
live). The STOPPED beat was not exercised on device (it would require removing the 32 live
site rules or revoking VPN consent); the exhaustive status × engine matrix in
`ProtectionHeartbeatWireTest` covers it.

**Publication record, 2026-12-14 (v69/1.1.67).** Version-bump-only build (no app-code change
from v68; release notes "v69 (1.1.67): maintenance build with no app changes from 1.1.66.")
made with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 69 /
versionName 1.1.67, APK 53,428,761 bytes, SHA-256
`8a5fd8ebfe111fecdb80bcb8c6133fb98a8a6104a817628741b26be7367a7d3d`, dexdump confirms
`BuildConfig.UPDATE_RELEASE_REPOSITORY = "Musila-ke/MyExodus-Releases"`, signed by the
release identity (certificate SHA-256 `8f881880…854b`). `artifact-v69` published as an
immutable prerelease (`app-release.apk`); `policy-000042` published as latest with
`update-manifest.json` (978 B, SHA-256
`c7e44c303b7c04568cccf485755937f873741c5ab7ccf92ff102ea9428aecdcd`, payload `policySequence`
42, cohort salt `913582455bb1e5977909c856f72c817a`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000041`'s. Verified anonymously: the
`latest/download/update-manifest.json` hashes to `c7e44c30…` and decodes to sequence 42,
OFFER 69/1.1.67 at rollout 100 with the signed notes; the anonymous APK download is
53,428,761 bytes with SHA-256 `8a5fd8eb…`; all four dataset assets byte-identical to
`tools/domain-dataset/out/` (sequence-3 record). **X6532 device leg (task #8, update-dialog
busy-line observation):** in-app self-update v68 → v69 through the live channel. Check again
(from a Settings screen last checked before the policy published) resolved Version 1.1.67,
51.0 MB; the download ran to "The download is verified. Android will show its install
screen."; tapping Install showed the new busy line "Preparing the installer session…"
(`2026-12-14-v69-busy-preparing-x6532.png`, READY_TO_INSTALL busy), then "Waiting for the
system installer. Follow its prompt to finish."
(`2026-12-14-v69-busy-waiting-x6532.png`, INSTALLING). The system installer raised Play
Protect: the scan dialog ("App scan recommended", `2026-12-14-v69-playprotect-dialog-x6532.png`)
then scanned and showed its "Harmful app blocked / This app may be harmful / Install anyway"
verdict dialog; the in-app session still completed the replace (the dialog closed with the
relaunch). Post-install: `versionCode=69`, `versionName=1.1.67`, `lastUpdateTime=2026-12-14
17:13:23`, `installerPackageName=com.example.myexodus`, `firstInstallTime=2026-11-15 17:13:06`
preserved; `appops get … ACCESS_RESTRICTED_SETTINGS` → `allow`; `dumpsys accessibility` →
BlockerAccessibilityService enabled and bound; the post-upgrade notice showed the signed v69
notes (`2026-12-14-v69-post-update-x6532.png`); Settings → Updates shows "Up to date, checked
2 minutes ago" and About "Version 1.1.67"
(`2026-12-14-v69-settings-version-x6532.png`); `scripts/rotation-guard.sh` re-verified
`accelerometer_rotation=0 user_rotation=0`.

**Publication record, 2026-12-14 (v70/1.1.68).** Category-card page-host scoping fix (owner
report: Jumia raised the Adult card for ad subresources). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 70 / versionName 1.1.68,
APK 53,428,761 bytes, SHA-256
`cc85c728df98db5ecfe40773f5a76208eb98cbe132b0c2171e8265c76676311c`, `BUILD_CONFIG`
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in classes4.dex,
signed by the release identity (certificate SHA-256 `8f881880…854b`). `artifact-v70` published
as an immutable prerelease (`app-release.apk`); `policy-000043` published as latest with
`update-manifest.json` (1,362 B, SHA-256
`ae7ddd6a5b04408b389f4bbfc44531f6df98e1325e8ee47b2980c413a17caf53`, payload `policySequence`
43, cohort salt `983aa2dd199294a3f2dcdc2afee10e4a`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000042`'s. Verified anonymously: the
`latest/download/update-manifest.json` hashes to `ae7ddd6a…` and decodes to sequence 43,
OFFER 70/1.1.68 at rollout 100 with the signed notes; the anonymous APK download is
53,428,761 bytes with SHA-256 `cc85c728…`; all four dataset assets match the sequence-3
record. **X6532 device leg:** v70 installed over v69 with `install -r` (data preserved,
`firstInstallTime` 2026-11-15 17:13:06, versionCode=70/1.1.68) — the shipped binary itself
was device-tested (Jumia no card in Chrome and Brave with `reason=not-page-host` skip logs;
blocked category sites still raise the card and it lifts on Close/different-site/Back) —
`app/docs/device-evidence-2026-12-14-category-card-scoping.md`. The in-app self-update
v69 → v70 through the live channel was not run (the device already ran v70): the anonymous
channel verification above covers manifest/signature/artifact integrity, and the update
path itself is unchanged from v69.

**Publication record, 2026-12-15 (v71/1.1.69).** Category reports count distinct blocked
websites per day (schema 2, page-host-confirmed site ledger) and category reports/protection
status follow partner rule assignment (`app/docs/domain-intelligence.md`, ADR #335). Built with
`-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; versionCode 71 / versionName 1.1.69,
APK 53,430,009 bytes, SHA-256
`fa51bd31fb3536167f5794312414192b5d9bd4b7b21f6218401ecaf60ed4860c`, `BUILD_CONFIG`
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` present in the dex, signed by
the release identity (certificate SHA-256 `8f881880…854b`). `artifact-v71` published as an
immutable prerelease (`app-release.apk`); `policy-000044` published as latest with
`update-manifest.json` (1,226 B, SHA-256
`8b474ed4c7476cb710125905ea9a16189948050561ecf6b4f6259e160af35724`, payload `policySequence`
44, cohort salt `13f4e7fc0d279c63d671ea65b2943ced`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000043`'s. Verified anonymously: the
`latest/download/update-manifest.json` hashes to `8b474ed4…` and decodes to sequence 44,
OFFER 71/1.1.69 at rollout 100 with the signed notes ("v71 (1.1.69): category reports now
count the distinct blocked websites you visited each day instead of raw DNS requests, and
category reports and protection status now reach only the accountability partners assigned to
your rules for that category."); the anonymous APK download is 53,430,009 bytes with SHA-256
`fa51bd31…`; all four dataset assets match the sequence-3 record; `/releases/latest`
redirects to `policy-000044`. **X6532 device leg:** v71 installed over v70 with `install -r`
at 16:15 EAT (data preserved, app process stayed alive, accessibility bound, VPN up;
5 distinct Shopping hosts counted 1→5 with duplicates not incrementing; unlisted example.com
not counted; production consent sync scoped to Arsene's pair and scrubbed Alpha's digests
silently) — `app/docs/device-evidence-2026-12-15-category-website-counting.md`. The in-app
self-update v70 → v71 through the live channel was not run (the device already ran v71): the
anonymous channel verification above covers manifest/signature/artifact integrity, and the
update path itself is unchanged from v70.

**Publication record, 2026-12-15 (v72/1.1.70).** The VPN capability probe follows the tunnel
state and a resting-off tunnel is reported held when no live website rule or enabled category
needs it (ADR #336). Built with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`;
versionCode 72 / versionName 1.1.70, APK 53,430,009 bytes, SHA-256
`95fcbed084de5150f311bc17247129a7fa397a17660901cc7346fd8fa762f294`, dex `BUILD_CONFIG`
`UPDATE_RELEASE_REPOSITORY` value `Musila-ke/MyExodus-Releases` and `VERSION_CODE` 72 present
in classes4.dex, signed by the release identity (certificate SHA-256 `8f881880…854b`).
`artifact-v72` published as an immutable prerelease (`app-release.apk`); `policy-000045`
published as latest with `update-manifest.json` (1,290 B, SHA-256
`8b96bb422d6a46b542a8a2afb6448c723b77897d6e114a82dcb175743b2f4998`, payload `policySequence`
45, cohort salt `a76443db33c4d7e186efdb39890b3052`, rollout 100) plus the four
`dataset-*.json` assets byte-identical to `policy-000044`'s. Verified anonymously:
`/releases/latest` redirects to `policy-000045`; the `latest/download/update-manifest.json`
hashes to `8b96bb42…` and decodes to sequence 45, OFFER 72/1.1.70 at rollout 100 with the
signed notes; the anonymous APK download is 53,430,009 bytes with SHA-256 `95fcbed0…`; all
four dataset assets match the sequence-3 record. **X6532 device leg:** v72 installed over v71
with `install -r` at 18:49 EAT (data preserved, `firstInstallTime` 2026-11-15 17:13:06,
`lastUpdateTime` 2026-12-15 18:49:01, versionCode=72/1.1.70); app process alive (pid 17465),
`EnforcementForegroundService` foreground, `DnsSinkholeVpnService` up with tun0,
`BlockerAccessibilityService` enabled and bound, `ACTIVATE_VPN: allow`; logcat
`MyExodusVpnLifecycle: starting website tunnel (live website rules present)`,
`MyExodusVpn: MARKER: vpn-state ACTIVE`, `MyExodusProtectionHeartbeat: heartbeat
state=ACTIVE accepted=true`; no crash. The tunnel-off gap path was proven on the
MyExodus_API37 AVD (`VpnCapabilityInstrumentedTest`, OK 2 tests) rather than on the X6532,
whose live Arsene pair would have received a gap notification —
`app/docs/device-evidence-2026-12-15-vpn-capability-tunnel-state.md`. The in-app self-update
v71 → v72 through the live channel was not run (the device already ran v72 via `install -r`):
the anonymous channel verification above covers manifest/signature/artifact integrity, and
the update path itself is unchanged from v71.

**Publication record, 2026-12-21 (dataset sequence 4, policy-000052).** Release `dataset-v4`
published as an immutable prerelease with `domain_dataset_4.db.gz` (14,154,864 bytes,
SHA-256 `87bbe6008be20a3eebeaf792b7007d555f03712a75ab554ff37ee19e52bcf6ce`; uncompressed DB
35,999,744 bytes, SHA-256 `58d177c5f1511996562d72d432dada785ea729ec68541fb8fbb0e6492bfe6b63`,
673,695 rows, minimumAppVersionCode 61, expiresAtUtc 1800448422264 = 2027-01-20; kill switch
clear — `disabled=false`, `revokedSequences=[]`; `validationGate` NOT_RUN, §8.4 held-out
corpus absent). Feeds: IPFire lists fetched 2026-12-20/21 (social, porn, gambling, streaming,
shopping) and Bon-Appetit pinned commit `a2a9695db7ac0a31c1c91dba746b30934a607bdf` (428,204
blocked / 23 allowlisted entries); 831,475 rows before compile → 673,695 (+28,078 vs sequence
3's 645,617), 144,295 duplicates collapsed; accepted per category social 817, adult 508,209,
betting 131,782, video 2,785, shopping 30,102; rejected third_party_infrastructure 161,
shared_hosting_root 13,261, invalid_hostname 6, public_suffix 14; allowlistExcluded 43.
`policy-000052` carries the sequence-4 metadata assets (`dataset-root.json` 2,187 B
`fd6ae602…` unchanged; `dataset-timestamp.json` 555 B `140a9601…`; `dataset-snapshot.json`
551 B `eea5fb88…`; `dataset-targets.json` 1,115 B `9fe81dde…`) alongside the v81 offer —
see the v81 publication record above for the manifest hash and anonymous verification.

**Publication record, 2026-12-14 (dataset sequence 3, policy-000040).** Release `dataset-v3`
published as an immutable prerelease with `domain_dataset_3.db.gz` (13,559,089 bytes,
SHA-256 `7fee78e8cf2b5430f6f93a87983edd79c1d914195a9a87ba47df9e66dd6150ba`; uncompressed DB
34,562,048 bytes, SHA-256 `a5a1ac1524ab0d60113877f2c0d92c3cab381151888eae159791d5b1745e0890`,
645,617 rows, minimumAppVersionCode 61; third-party infrastructure roots subtracted —
`app/docs/domain-intelligence.md`). `policy-000040` published as latest re-offering
artifact-v67 at rollout 100 (payload `policySequence` 40, cohort salt
`d59c1990762e545b54a6e0bdf4fdc2bb`) with the four dataset metadata assets carrying the
sequence-3 envelopes (`dataset-root.json` 2,187 B `fd6ae602…`; `dataset-snapshot.json` 551 B
`970202a4…`; `dataset-targets.json` 1,115 B `2ab95006…`; `dataset-timestamp.json` 555 B
`f30b5479…`; `update-manifest.json` 1,222 B `3d341777…`). Verified after publication: the
anonymous `latest/download/update-manifest.json` hashes to `3d341777…` and the anonymous
`latest/download/dataset-targets.json` hashes to `2ab95006…`, decoding to targets version 3,
dataset sequence 3, the URL/SHA-256/size above and killSwitch clear. No new app artifact was
built for this policy (the dataset arrives over the signed dataset channel; the then-unshipped
v68 dev tree shipped the same day in policy-000041 above).

**Incident record, 2026-12-14 (artifact-v63 channel-less build).** `artifact-v63` (versionCode
63 / 1.1.61, published 2026-12-11 22:14Z) was built with `./gradlew :app:assembleRelease -q`
without `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`; its dex
`BuildConfig.UPDATE_RELEASE_REPOSITORY` value is `""` (dexdump-verified), so
`UpdateConfig.configured=false` and every install of 1.1.61 shows "This build has no update
channel" and can never check for updates. `artifact-v64` (1.1.62) through `artifact-v68` carry
`"Musila-ke/MyExodus-Releases"` (dexdump-verified). Prevention: `app/build.gradle.kts` now
throws on any release-assembly task graph (`assemble*Release`/`bundle*Release`/`package*Release`)
when the property is blank; verified with `:app:assembleRelease -m` failing without the flag,
succeeding with it, and `:app:assembleDebug -m` unaffected. Reach-out to stuck v63 installs:
`clientCompatibility/current` raised from `minimumVersionCode: 2` to `64` with the
`updateMessage` pointing at `github.com/Musila-ke/MyExodus-Releases/releases/tag/artifact-v67`
(live `getClientCompatibility` returns 64 and the message; artifact-v63 carries the gate —
`ClientCompatibility`, `getClientCompatibility`, `update_required_*` resources all present in
its dex/resources). On next launch every sub-v64 install shows the blocking "Update required"
screen with the link and a "Check again" button; v64+ unaffected.

**Publication record, 2026-12-13 (v67/1.1.65).** Built with the permanent release identity
(certificate SHA-256 `8f881880…854b`, versionCode 67 / versionName 1.1.65, APK 53,428,761
bytes, SHA-256 `8051915fc05b9ac72471a1332195d927abe203cd72e2c6e02c10b83e2ac4f7e2`).
`artifact-v67` published as an immutable prerelease; `policy-000039` published as latest with
`update-manifest.json` plus the four `dataset-*.json` assets byte-identical to
`policy-000038`'s. Verified after publication: `/releases/latest` redirects to
`policy-000039`; the anonymous `latest/download/update-manifest.json` decodes to sequence 39,
OFFER 67/1.1.65 at rollout 100, and the anonymous artifact download matches the signed size
and SHA-256 above. The X6532 was updated by direct `install -r` to 1.1.65 before publication
(versionCode=67 adb-verified), so it already runs the channel head; the in-app replacement
path itself was proven on this device with the v65 → v66 self-update (see §7). Release notes:
"the partner reports page now echoes device check-ins" (frontier: protection card shows the
liveness check-in time instead of claiming no recent check-in).

Artifact releases are prereleases so they can never become GitHub's `latest`. Each policy
release is explicitly designated latest. The app reads one URL:

```
https://github.com/<UPDATE_RELEASE_REPOSITORY>/releases/latest/download/update-manifest.json
```

That `latest` link is discovery only. APK downloads always use the immutable version-pinned URL
carried inside the signed policy.

**Live status, 2026-11-16:** the channel is live at
`https://github.com/Musila-ke/MyExodus-Releases`. Release immutability is enabled. All
artifacts are signed with the release identity (certificate SHA-256
`8f88188070952dde4c490a01ce8aa0407e9172ee4bbc035693ea795ab598854b`). Published:

- `artifact-v4` and `artifact-v5` (`myexodus-1.1.3-v5.apk`, 38,531,001 bytes, SHA-256
  `15ffc132bda5b1ec6044e66e82cafc672fcf3a377399b785743950ecef184d86`). These predate the
  updater fixes of 2026-11-07 and stay published only as history; do not rebuild them.
- `artifact-v6` (1.1.4, 38,531,977 bytes, SHA-256
  `18a334a257b605ab3297878c4680fc90d2979bacb9d9707584acd20e2aef2d7b`), the first artifact
  carrying the account-deletion local-data fix and the updater reliability fixes.
- `artifact-v24` (`MyExodus-1.1.22-v24.apk`, 39,141,321 bytes, SHA-256
  `0f0f254a152c7ba23e441e56ae0d8414e82f3984d3f8ba779afad3403daaa3fc`) and `artifact-v25`
  (`app-release.apk`, same size, SHA-256
  `c07a121cee6f8188789237eb4efbc74d85634deccd3748ecea1b85999107dd07`), the 2026-11-12
  two-tester builds.
- `policy-000010`: signed `OFFER` of versionCode 25 (`1.1.23`) at 100 percent, cohort salt
  `6c50332502c0148f04e96b26f003f286`.
- `artifact-v31` (`app-release.apk`, 39,213,401 bytes, SHA-256
  `f741d75279ce02a9d6fef1e9a2ca1506a63b46196a1d362275c7e5e83328701c`), built with
  `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` so `BuildConfig` carries the
  channel; this is the first artifact whose Settings check has a repository to read.
- `policy-000011`: signed `OFFER` of versionCode 31 (`1.1.29`) at 100 percent, cohort salt
  `6cbb216c55c003585c139ccf82bb00dc`. Carries the App Lock surface redesign (ADR #306), the
  onboarding privacy/widget/account slides, the partner reply-direction and sharing-revoke
  fixes, and the stale-key retry bound (ADR #307).
- `artifact-v35` (`app-release.apk`, 39,211,713 bytes, SHA-256
  `a4f46372f855d0585f886632d63500f54b779587d0575a6f067ca1a58f956de4`), the 1.1.33 build.
- `policy-000012`: signed `OFFER` of versionCode 35 (`1.1.33`) at 100 percent, cohort salt
  `becc95a282404bccb481c65544f40bd6`.
- `artifact-v36` (`app-release.apk`, 39,211,709 bytes, SHA-256
  `9780a193f09af70877e8c3a3ba0bc02a8ad0945aef7e7aa1a63a9b9a289b0f84`), the 1.1.34 build.
  Carries the download-completion receiver export fix (a completed transfer stayed
  `DOWNLOADING` because the non-exported receiver was skipped), the forward-window manual-check
  throttle (a clock roll must not lock "Check again"), and the backup-card refresh after
  sign-in.
- `policy-000013`: signed `OFFER` of versionCode 36 (`1.1.34`) at 100 percent, cohort salt
  `345876d79674f5f39c17e8a65e7a2382`.
- `artifact-v37` (`app-release.apk`, 39,211,709 bytes, SHA-256
  `259c981b82c34ea193e5fb4b50ba12c49ddb9aa86e8114838c389bd95d546fc1`), the 1.1.35 build.
  Carries ADR #312: the Pairing page shows the same server-derived partner connection verdict
  as the hub instead of promising routine delivery while the partner's phone is silent.
- `policy-000014`: signed `OFFER` of versionCode 37 (`1.1.35`) at 100
  percent, cohort salt `8687e498e832465e4dbdd47c2e3751a1`. Anonymous latest manifest
  SHA-256 `e7eb2454eb15facb33c59f8cf29c470c917d83f4aadbbfa0ece1a461ecb40d62`, byte-identical
  to the signed envelope; both asset digests match. Both handsets already ran 1.1.35 by
  direct `install -r` when this policy was published, so an in-app replacement *by* 1.1.35
  was not exercised — the publication is verified at the manifest and asset-digest level, and
  the in-app path itself is proven by the v34→v36 leg above.
- `artifact-v40` (`app-release.apk`, 39,251,849 bytes, SHA-256
  `219c6ea0387c455dac08ab341eb526922b39a15ff15c7e0635e150706bde7b10`), the 1.1.38 build.
  Carries the identity-crossed partner-delivery fix (receiver authorization follows the device
  registration), the guest-transition callables, ADR #313 (sign-out announces an
  accountability pause; the offline push unregister is bounded so a sign-out cannot hang),
  the partner paused-state card, and the staged-activity feed rows.
- `policy-000015`, the latest release: signed `OFFER` of versionCode 40 (`1.1.38`) at 100
  percent, cohort salt `62ac06df3dfd87557e4dc6a2f4404fe1`. Anonymous latest manifest
  SHA-256 `10ca00309d53eb37a997fcc708ecc020bbac9d8bd39edf846034c278764ba6d8`, byte-identical
  to the signed envelope; the anonymous APK download from the version-pinned URL matched
  exactly (39,251,849 bytes, signed digest). CDN lag was observed live: the previous policy
  was served for about two minutes before `/releases/latest/download/` switched. The X6532
  already ran 1.1.38 by direct `install -r` at publication, so an in-app replacement *by*
  1.1.38 was not exercised; the in-app path is proven by the v34→v36 physical leg above.
- `artifact-v41` (`app-release.apk`, 39,251,849 bytes, SHA-256
  `484fd5a7fa7974dd56ce400383c1a720b2e6cbd4202d437c567919f67d750230`), the 1.1.39 build.
  Carries ADR #314: a widget action on a locked vault degrades to its defined failure result
  instead of crashing the process (the crash could take the accessibility service down and
  with it blocking), with regression tests at both widget-reachable repositories.
- `policy-000016`, the latest release: signed `OFFER` of versionCode 41 (`1.1.39`) at 100
  percent, cohort salt `70c3a2e91b6d4f08a5c7d13e6b82f495`. Anonymous latest manifest
  SHA-256 `0a2b13fd8038b3ae3f02f096472c98e45eaba8a8b909e26316d2d0ca2e2ff283`, byte-identical
  to the locally signed envelope (decoded: sequence 16, OFFER, 1.1.39/41, 100%); the
  anonymous APK download from the version-pinned URL matched exactly (39,251,849 bytes,
  signed digest). The X6532 already ran 1.1.39 by direct `install -r` when this policy was
  published, so an in-app replacement *by* 1.1.39 was not exercised; the in-app path is
  proven by the v34→v36 physical leg above. The phone's wireless ADB (`adb tcpip`, port
  5555) did not survive the reboot done in the same session, so the on-device legs that
  remained (accessibility re-enable, locked-widget action, Path A wall Close) are **BLOCKED**
  on reconnection, not silently skipped.
- `artifact-v42` (`app-release.apk`, 39,252,881 bytes, SHA-256
  `fc63c6e8acf6adfe5130b7519b0fea43285d207f2102ceedcccca3f2e44bc569`), the 1.1.40 build.
  Carries the 2026-11-18 partner-delivery visibility fixes: every actionable partner
  registration block (reauth, attestation failure, retryable) surfaces in the tray, the
  Settings tab dot and the Account card instead of only reauth; and a foreground drain
  re-probes waiting rows inside the 900 s defer, so a partner enrolling after pairing is
  picked up on the next app open.
- `artifact-v43` (`app-release.apk`, 39,252,881 bytes, SHA-256
  `ed603200650b55bc760da51a59d78417d0b2b6aebc486de12e9df34bcf9d79f6`), the 1.1.41 build.
  Carries ADR #315: the background partner-sync pass is bounded at 90 s and retries
  instead of wedging, sign-in waits time out without ever creating a second anonymous
  account, and a timed-out pass reports `partner_sync_timeout phase=<step>` to Crashlytics.
  Fixes the 2026-11-18 incident where a partnership-end notice sat ~20 minutes until the
  app was restarted. No other behavior changes.
- `policy-000018`, the latest release: signed `OFFER` of versionCode 43 (`1.1.41`) at 100
  percent, cohort salt `41dca6402c31d7e032fbb1b82f2dd4c5`, issued 1795005730
  (2026-11-18T12:42:10Z). Anonymous latest manifest SHA-256
  `0491b26b7ee7e8e145610a1af85971407f2eed53ed562b0fefd45b5bacb59107`, decoded anonymously
  to the signed envelope (sequence 18, OFFER, 1.1.41/43, 100%); the version-pinned APK
  downloaded anonymously with the exact size and `ed6032…` digest. Both physical phones
  were updated by direct `install -r` from this artifact (`installerPackageName=null`,
  lastUpdateTime 15:43:38 / 15:44:19), not through the in-app path.
- `artifact-v44` (`app-release.apk`, 39,252,881 bytes, SHA-256
  `482a3542f15195f0a2f013e5d53a064ac983187a84ba472098fb0563112d2c99`), the 1.1.42 build.
  Carries ADR #316: a block wall's Close closes the app behind the wall before hiding
  (both wall kinds, evicting host only), a user's own Close evicts even while the FGS's
  durable-wall launch is in flight, and a close suppressed by that launch window re-runs
  once (at 5.7 s) only while the blocked app is still the active root — the XOS wedge that
  left a blocked app live and audible under the card is closed.
- `policy-000019`, the latest release: signed `OFFER` of versionCode 44 (`1.1.42`) at 100
  percent, cohort salt `994bc24ed57ca80cfd60db4627ace375`, issued 1795095697
  (2026-11-19T13:41:37Z). Anonymous latest manifest SHA-256
  `f80e3515a08d12280a73740061bec30c32d7a4e3b0d3b361def8d0ade0e1b24e`, byte-identical to
  the locally signed envelope (decoded: sequence 19, OFFER, 1.1.42/44, 100%); the
  version-pinned APK downloaded anonymously with the exact size and `482a35…2c99` digest.
  The X6532 already ran 1.1.42 by direct `install -r` at publication (16:31:02,
  `installerPackageName=null`, `firstInstallTime` 2026-11-15 preserved), so an in-app
  replacement *by* 1.1.42 was not exercised; the in-app path is proven by the v34→v36 and
  v41→v42 physical legs above.
- `policy-000017`, the previous release: signed `OFFER` of versionCode 42 (`1.1.40`) at 100
  percent, cohort salt `1cf6edd497fd97fcbaf8a87d096253f6`. Anonymous latest manifest
  SHA-256 `019406d76db1e841caa667d6b3f66f9fc089e81a84e8692feccc7ac3d24bb5ee`, byte-identical
  to the locally signed envelope (decoded: sequence 17, OFFER, 1.1.40/42, 100%). The
  X6532C (v41) discovered this offer in Settings → Updates and replaced itself in place
  through the in-app path — Download, verify, Install Unknown Apps grant, Play Protect
  scan, install; package state after read `versionCode=42 versionName=1.1.40`,
  `installerPackageName=com.example.myexodus`, `firstInstallTime` preserved (the first
  physical in-app replacement leg since v36). The X6532's in-app download stalled at 0
  percent while its default network was cellular and Wi-Fi was merely connected; the
  channel-verified artifact was installed with `adb install -r` instead. Root cause was
  not established and is recorded as observed, not explained.

- `artifact-v46` (`app-release.apk`, 39,802,474 bytes, SHA-256
  `0e0bdde1b33305381c7dabc4b906c83f3d74e9d2c396d5ecbefad1162c4af624`), the 1.1.44 build.
  Carries the v45 owner-issue sweep (partner notifications post before the App Lock vault
  with per-event tray keys, rule enable/disable and batched verbs end-to-end, mailbox
  occurrence instants, Recovery vault-lock crash guard, UI polish, ADR #318 VPN DNS fixes,
  ADR #319 non-vault streak-crossing cache) and the v46 changes (interrupted-pairing
  recovery, Firebase Analytics wired with advertising-ID permissions removed, the exact
  rule-expiry instant). versionCode 45 was built and verified on-device but never published;
  the channel goes 44 to 46.
- `policy-000020`: burned before any device could use it — the envelope asset was misnamed
  `v46-manifest.json`, so `/releases/latest/download/update-manifest.json` 404ed for about
  a minute; release immutability left the tag unrepairable and `policy-000021` superseded it.
  The §11 pitfall stands: the policy asset must be named exactly `update-manifest.json`.
- `policy-000021`, the latest release: signed `OFFER` of versionCode 46 (`1.1.44`) at 100
  percent, cohort salt `d6b196d2e8388e2b1fec5ff237b33a67`. Anonymous latest manifest SHA-256
  `41834ba5f2362b3b39083d399f3dc091641b98eda3966be13b951ee5e39a7e45`, byte-identical to the
  locally signed envelope (decoded: sequence 21, OFFER, 1.1.44/46, 100%); the version-pinned
  APK downloaded anonymously with the exact size and digest. On the X6532 (already running
  1.1.44 by direct `install -r`), Settings → Updates → Check again performed a live check
  against this policy and projected "You're on version 1.1.44, the latest version" with
  "Last verified update check: 0 minutes ago". The in-app replacement leg itself was not
  exercised (the device already ran the target), and the X6532C was unreachable — BLOCKED,
  last recorded 1.1.41/v43.

The rollout goes straight to 100 percent because the tester base is the owner and one partner:
the 5 to 25 to 100 progression has not been rehearsed and is not claimed.

**Hardware leg, 2026-11-14:** the owner's X6532 (was 1.1.28/v30, a build with no channel
repository) was updated to the published `artifact-v31` APK by direct install (exact SHA-256
`f741d752…701c` verified before install, `adb install -r`, data and pairing preserved). The
in-app path could not carry this hop because v30 predates the repository wiring — as §1 states,
v31 is the first artifact whose Settings check has a repository to read. After the install,
Settings → Updates on hardware reported "You're on version 1.1.29, the latest version" and a
forced "Check again" completed against `policy-000011` with "Last verified update check: 0
minutes ago". Every later release reaches this phone through the in-app channel.

**In-app hardware update, 2026-11-14:** the same X6532 (then 1.1.32/v34) discovered
`policy-000013` through the live channel and replaced itself in place with `artifact-v36`
(release-signed, exact signed SHA-256 verified before the install). The leg also caught two
real-world conditions: a device clock rolled three days forward had left `last_success_at` in
the future, and the pre-fix build's "Check again" silently did nothing (fixed in v36, then
re-proven on hardware after the real clock was restored); and Android's Play Protect
first-seen gate interrupted the first install attempt, so Retry re-downloaded and completed
through the verify path. Package state after the update read `versionCode=36
versionName=1.1.34` with `firstInstallTime` preserved, the one-time "now on 1.1.34" notice
appeared, and the signed-in account and local data survived. Details in §14.

**In-app hardware update, 2026-11-18:** the X6532C (then 1.1.39/v41) discovered
`policy-000017` through the live channel and replaced itself in place with `artifact-v42`
through the full user path: Download, verify, Install Unknown Apps grant, Play Protect
first-seen scan, Install. Package state after read `versionCode=42 versionName=1.1.40`,
`installerPackageName=com.example.myexodus`, `firstInstallTime` preserved (11:52:59), and
the pairing and rules survived. The in-app installer path also left
`ACCESS_RESTRICTED_SETTINGS` at `ignore` on the updated package (see the restricted-settings
note in `device-evidence-2026-11-18-partner-pairing.md`).

Publisher state: highest policy sequence 21, highest versionCode 46. Tags are immutable, so
`policy-000005` (an early test publication) and `policy-000020` (misnamed envelope asset) stay
burned and every new policy needs a higher sequence.

## 2. Trust chain

```
update-manifest.json (max 32 KiB)
  envelope keys exactly: format, keyId, payloadBase64, signatureBase64
  format = myexodus-update-envelope-v1, keyId = primary-v1
  base64 payload (max 16 KiB) and base64 DER signature
       |
       v  SHA256withECDSA over the exact decoded payload bytes,
          against one pinned ECDSA P-256 SPKI public key
  signed policy payload
       common: schemaVersion=1, packageName=runtime package, channel=stable,
               positive policySequence, positive issuedAtEpochSeconds,
               mode OFFER|HALT, rolloutPercent 0..100, 32-lowercase-hex cohortSalt
       OFFER: release {versionCode, versionName, minSdk, targetSdk, apkUrl,
                       apkSizeBytes, apkSha256Hex, releaseNotes}
       HALT:  no release, rolloutPercent must be 0
       |
       v  monotonic policy and version floors, URL validation, cohort eligibility
  in-app resumable HTTPS transfer -> app-specific external files
       |
       v  exact byte count + SHA-256 over the stored file
          archive package / versionCode / minSdk / targetSdk
       |
       v  fresh signed policy immediately before the first commit
          PackageInstaller MODE_FULL_INSTALL, hashed and fsynced session stream
       |
       v  Android package manager decides signing continuity
```

Envelope and payload key sets are exact. A missing or extra key fails verification. Base64 must
be canonical (padded, exact re-encode); malformed or non-canonical encoding is rejected before
signature use. A signature is ASN.1 DER, never raw `r || s`. Parsing, size, type and bound
failures are terminal for that response.

`apkUrl` validation (`UpdatePolicy.kt`):

- scheme `https`, authority exactly `github.com`, no user info, query, fragment or explicit port
- path exactly `/<repo>/releases/download/artifact-v<versionCode>/<safe-name>.apk`
- the tag version equals the signed `versionCode`
- one flat filename matching `[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.apk`; no `/`, `\`, `.` or `..`
- `/releases/latest/` can never authorize an APK

Release bounds: `apkSizeBytes` positive and at most `MAX_UPDATE_APK_BYTES` (250 MiB, one
compile-time constant shared by client and publisher), SHA-256 as 64 lowercase hex,
`versionName` 1 to 64 printable characters with no newlines, notes up to 4000 printable
characters where newlines are allowed, `minSdk` positive, `targetSdk` at least `minSdk`.

**Cohort.** The device generates one 128-bit `SecureRandom` installation ID on first use and
stores it in `update_state` prefs. It is never transmitted. Eligibility is
`SHA256(cohortId || UTF8(salt))`, first 8 bytes as an unsigned big-endian integer, modulo 10000,
eligible when the bucket is below `rolloutPercent * 100`. The same device and salt are stable; a
new salt can move it.

**Floors.** `UpdateStateStore` persists the highest accepted policy sequence with its payload
hash, and a highest trusted version code initialized from the installed version. A lower
sequence is `POLICY_ROLLBACK`; an equal sequence with a different payload hash is
`POLICY_CONFLICT`; an identical replay is accepted. The version floor never lowers, including
after a manual app downgrade or `ensureVersionFloor` with a lower installed version.

`issuedAtEpochSeconds` is display metadata. A wrong device clock does not reject an otherwise
valid policy. Seven days without a successful verified fetch projects `CHECK_STALE` instead of
claiming the app is current.

## 3. Where the code lives

| File | Responsibility |
|---|---|
| `update/UpdateConfig.kt` | build-time repo, pinned key, format/key id, caps, timeouts, cadence |
| `update/UpdatePolicy.kt` | envelope signature verification, strict payload validation, URL rules, cohort bucket |
| `update/UpdateCrypto.kt` | SHA-256 helpers, SPKI public-key decode |
| `update/UpdateChecker.kt` | bounded HTTPS fetch and `PolicyFetch` result |
| `update/UpdateStateStore.kt` | independent check and attempt records, floors, cohort ID, launch marker |
| `update/UpdateCoordinator.kt` | single main-process owner: check, download start, verify, install, cancel, reconciliation |
| `update/UpdateDownloadController.kt` | transfer worker start/cancel, file progress/completeness, owned-file sweep |
| `update/UpdateTransferWorker.kt` | resumable HTTPS transfer, foreground notification, completion/failure hand-off |
| `update/ApkVerifier.kt` | exact stream hash and archive identity checks |
| `update/UpdateInstaller.kt` | pre-commit gate, PackageInstaller session, dual hash, fsync, commit |
| `update/UpdateInstallReceiver.kt` | installer status mapping into the owned attempt |
| `update/UpdatePackageReplacedReceiver.kt` | post-replace reconciliation and protection marker |
| `update/UpdatePackageInfo.kt` | shared installed-versionCode read |
| `update/UpdateCheckWorker.kt` | 24 h periodic discovery and 24 h foreground join |
| `update/UpdateDiagnostics.kt` | bounded local diagnostics |
| `ui/settings/UpdateViewModel.kt` | phases, actions, truthful status projection |
| `ui/settings/UpdateSettingsSection.kt` | Settings row, update dialog, upgrade notice |

The app starts the channel only after unlock in `MyExodusApp` (the protection store is
credential-encrypted before first unlock): it enqueues periodic work and the 24 h foreground
check, then calls `UpdateCoordinator.onMainProcessStart()`. `MainActivity.onResume` also joins
`update_check_foreground` when 24 hours have elapsed.

## 4. Discovery

`UpdateCheckWorker`:

- unique periodic work `update_check`, 24 h repeat with 2 h flex, `CONNECTED`, `KEEP`
- unique one-time work `update_check_foreground`, `KEEP`, only when 24 h have elapsed
- retries only transient failures: `NETWORK_UNAVAILABLE`, `NETWORK_TIMEOUT`, `HOST_THROTTLED`,
  `HOST_UNAVAILABLE`
- the metadata fetch itself never transfers an APK and never installs

**Revision 2026-11-06 (owner-approved awareness and auto-download).** After an `UPDATED`
background check, `UpdateCoordinator.backgroundCheckFinished(foreground)` runs once:

- background checks (`foreground == false`) post the neutral "Update available" notification at
  most once per offered `versionCode`;
- when the standing `Download updates automatically` opt-in is on, and the device is connected,
  unmetered and not roaming, the same verified `startDownload` path starts the transfer; the
  pre-commit install gate is untouched.

Foreground checks do not post the notification; the one-prompt-per-version dialog covers that
surface.

Manual checks from Settings use `UpdateCoordinator.check(manual = true)`. A manual request is
throttled for five minutes after a successful check, but only inside a forward window
(`manualCheckThrottled`): when a device clock change leaves the stored success time in the
future, the throttle does not apply, so "Check again" still runs instead of silently doing
nothing. The five-minute throttle never applies to the pre-commit policy refresh.

`HttpsPolicyClient` bounds:

- HTTPS only, no cache, `Accept: application/json`, `User-Agent: MyExodus-Updater`
- 10 s connect, 15 s read, 30 s overall; each connect and read is capped to the remaining
  overall budget
- at most five redirects, each HTTPS and to `github.com` or `*.githubusercontent.com`, no user
  info; the overall deadline still applies across redirects
- body read stops as soon as it would exceed 32 KiB
- 404 -> `NO_STABLE_POLICY`; 403 or 429 -> `HOST_THROTTLED`; 5xx or any other non-200 ->
  `HOST_UNAVAILABLE`; TLS/IO -> `NETWORK_UNAVAILABLE`; timeout -> `NETWORK_TIMEOUT`

The overall deadline is computed in `Long` nanoseconds: `OVERALL_TIMEOUT_MS * 1_000_000` in Int
overflows to a negative value and fails every fetch as an instant `NETWORK_TIMEOUT`.
`HttpsPolicyClientTest.closedPortIsNetworkUnavailableNotTimeout` pins the regression by proving a
refused connection reaches the socket layer as `NETWORK_UNAVAILABLE`.

A verified policy is projected to display state in `UpdateCoordinator.project`:

| Condition | Display status |
|---|---|
| `HALT` | `HALTED` |
| `OFFER` release at or below the installed version | `UP_TO_DATE` |
| release below the trusted version floor | `NOT_IN_ROLLOUT` |
| device not in the signed cohort | `NOT_IN_ROLLOUT` |
| otherwise | `AVAILABLE` |

Discovery only changes the check record and the floors. It never overwrites an active download,
staging operation or pending install.

## 5. Durable state and attempt lifecycle

Both records live in the `update_state` SharedPreferences file. State-critical writes use
`commit()`. All updater state is excluded from backup because `data_extraction_rules.xml` and
`backup_rules.xml` exclude every shared-preference file and `allowBackup` is false.

`UpdateAttempt` states:

```
READY only after verification:
DOWNLOAD_STARTING -> DOWNLOADING -> VERIFYING -> READY_TO_INSTALL
  -> [NEEDS_INSTALL_PERMISSION -> READY_TO_INSTALL]
  -> STAGING -> INSTALLING -> [AWAITING_USER_CONFIRMATION] -> SUCCEEDED
Any active state -> CANCELLED | FAILED
INSTALLING / AWAITING_USER_CONFIRMATION -> UPDATE_STATUS_UNKNOWN when platform evidence is lost
Lost-step recovery (2026-12-29, ADR #381):
  STAGING + committed session -> INSTALLING
  STAGING otherwise -> READY_TO_INSTALL (open leftover session abandoned, session id cleared)
  UPDATE_STATUS_UNKNOWN -> FAILED (error kept as UPDATE_STATUS_UNKNOWN)
```

Only one attempt is active. The attempt is persisted before the transfer work is enqueued, so a
process death cannot leave an untracked transfer. A process-local `Mutex` serializes commands;
durable attempt and session IDs establish ownership across process death and duplicate
callbacks.

`startDownload` refuses unless: a verified cached policy exists, the mode is `OFFER`, the
release is above both the installed version and the trusted floor, the cohort is eligible, the
network is connected and not roaming, metered use has this attempt's explicit consent, the
app-specific destination exists, and free space exceeds twice the APK size plus 64 MiB.

`startDownload` has two callers: the Settings Download action and
`backgroundCheckFinished`, the latter only under the standing auto-download opt-in. Both run the
same checks; the automatic path always passes `meteredConsent = false`, so it can never start a
metered transfer. The opt-in is a preference in `update_state` (`KEY_AUTO_DOWNLOAD`, default
false). Turning it off affects future automatic starts only; it does not cancel an in-flight
attempt.

Cancellation removes only the owned transfer work, abandons only an uncommitted owned session,
deletes only that attempt's directory, and stores `CANCELLED`. Terminal leftovers from other
attempts are swept on the next main-process start.

Reconciliation sources:

- `onMainProcessStart`: initialize the version floor, re-project the display status against the
  installed version, sweep stale files, record the upgrade notice, sync the protection marker,
  reconcile the owned attempt
- `reconcileAfterReplace` and the startup path: if the installed version is at or above the
  attempt target, the attempt becomes `SUCCEEDED` and its files are deleted; otherwise the pure
  `reconciledAttempt(attempt, session, now)` maps a recorded state whose step no longer exists
  (ADR #381, 2026-12-29): `STAGING` + committed session (`SessionInfo.isCommitted`, API 29+;
  older releases report existence only) -> `INSTALLING`; `STAGING` otherwise ->
  `READY_TO_INSTALL` (an open leftover session is abandoned and the session id cleared);
  `INSTALLING` / `AWAITING_USER_CONFIRMATION` without a session -> `UPDATE_STATUS_UNKNOWN`;
  `UPDATE_STATUS_UNKNOWN` -> `FAILED` keeping the `UPDATE_STATUS_UNKNOWN` error. Every applied
  transition records an `attempt_reconciled` diagnostic with the closed reason `<from>><to>`.
  Before #381 `UPDATE_STATUS_UNKNOWN` and `STAGING` had no exit: the dialog offered no action
  (or a "Check status" button that did nothing) and the active attempt blocked every later
  update forever.
- reconcile callers: main-process start (owned attempt), `UpdatePackageReplacedReceiver`, the
  `STATUS_UNKNOWN` "Check status" action, and every `UpdateViewModel.reload()` (init, resume,
  poll) — a state the dialog has no button for (`STAGING`, `INSTALLING`) cannot outlive a
  screen visit
- `DOWNLOAD_STARTING` at process start becomes `DOWNLOAD_FAILED` (death between the durable
  attempt write and a durable worker enqueue); WorkManager itself recovers a worker whose
  process died, and the transfer resumes from the bytes on disk

## 6. Download

ADR #321 replaced Android's DownloadManager with an in-app transfer. DownloadManager binds its
JobScheduler connectivity check to the requesting app's uid, and the protection VPN excludes
the app itself from its TUN (INV-9) with the owner uid stripped from the capabilities handed to
JobScheduler; the check can therefore never be satisfied while protection is on, whatever the
network's meteredness. The in-app transfer is the app's own HTTP traffic, which INV-9 already
keeps outside the TUN.

`UpdateDownloadController.start` enqueues unique one-time work
`update_transfer_<attemptId>` (`KEEP`) with no network constraint. Constraints are deliberately
absent: WorkManager schedules through JobScheduler, so a required network would go through the
same uid-bound path. The worker:

- runs as a long-running foreground worker (`dataSync` type) where the OS allows it, with the
  neutral "MyExodus update" / "Downloading version X" notification and a progress bar; API 31+
  refuses a foreground service started from the background, so a background auto-download
  falls back to an ordinary job
- writes `updates/<attemptId>/release.apk` in app-specific external files and resumes with an
  HTTP `Range` request from the bytes already on disk; a server that ignores the range restarts
  the file
- follows up to 10 HTTPS redirects manually (never non-HTTPS), 10 s connect / 30 s read
  timeouts, 64 KiB copy chunks
- stops at the signed `apkSizeBytes`; the signer's byte count is authoritative
- checks the network before starting and retries with WorkManager backoff when it is offline,
  roaming, or metered without this attempt's consent; a metered or offline attempt projects as
  paused, and a visible Settings screen requests a fresh resumable run (throttled) rather than
  waiting on backoff
- on completion calls `UpdateCoordinator.refreshDownload()`, which verifies the file and only
  then posts the neutral "Update ready to install" notification; on a terminal failure it
  records the attempt error; transient failures retry and resume
- no public Downloads fallback, no FileProvider fallback

Success is never inferred from the worker's own count. The stored file is streamed through
`ApkVerifier.verifyBytes`, then archive checks run against the app-specific path:

- exact signed byte count and SHA-256
- installed version and trusted floor still below the target
- `minSdk` supported on this device
- archive parses, package equals the runtime package, `versionCode`, `minSdk` and `targetSdk`
  equal the signed values

No custom certificate-set equality is performed. Android decides signing continuity.

## 7. Install

`UpdateCoordinator.install` requires `READY_TO_INSTALL` or `NEEDS_INSTALL_PERMISSION`, checks the
installed version can still be replaced, and checks unknown-sources authorization. It then
fetches and verifies a **fresh** signed policy over HTTPS. The commit is authorized only when:

- mode is `OFFER`
- the release has the same `versionCode`, SHA-256, size and URL as the attempt
- the policy sequence is not below the attempt's authorized sequence
- the device is still in the signed cohort

A `HALT`, a different release, an ineligible cohort, a network failure or a floor rejection
keeps the verified artifact and stores `READY_TO_INSTALL` with
`WAITING_FOR_POLICY_CONFIRMATION`. There is no offline first commit.

**Stale-attempt supersede (2026-12-29, Arsene incident v94/1.1.92; ADR #380).** When the fresh
verified policy is `OFFER` and signs a release **newer** than the staged attempt, the attempt
can never be authorized again (the version floor is monotonic), so `install()` and an accepted
`check()` discard the uncommitted attempt (cancel, abandon session, delete files, state
`CANCELLED`, diagnostics `install_superseded` seq/mode/ver) and the dialog moves to the fresh
`AVAILABLE` offer with its Download action. The earlier build kept the stale attempt and
returned `WAITING_FOR_POLICY_CONFIRMATION` on every Retry — a permanent loop with the same
"Try again" message (observed live on Arsene's phone: staged 1.1.89 from 2026-12-27 14:14 UTC,
offer 1.1.91, no diagnostics row existed on that path). `install_deferred` is now recorded on
the remaining refusal paths with a closed `reason` token — the `AttemptError` name for a
failed fresh fetch, otherwise one of `HALT`, `OFFER`, `VERSION_BEHIND`, `VERSION_SUPERSEDED`,
`RELEASE_MISMATCH`, `SEQUENCE_STALE`, `NOT_ELIGIBLE`. A committed attempt is never superseded
(plan §8.5: the OS install prompt stays valid).

`UpdateInstaller.stageAndCommit`:

1. rechecks `canRequestPackageInstalls()`
2. creates `SessionParams(MODE_FULL_INSTALL)` with the app package and signed size
3. API 33+: `PACKAGE_SOURCE_OTHER` and the signed URL as originating URI. Deliberate
   restricted-settings preservation (2026-12-12, owner-authorized after the Android 14
   re-restriction finding): AOSP 13/14 re-restricts `ACCESS_RESTRICTED_SETTINGS` — and thereby
   the accessibility service — on every install whose session declares `LOCAL_FILE` or
   `DOWNLOADED_FILE`; the previous `DOWNLOADED_FILE` declaration was that trigger. The platform
   sideload gate still applies to the initial file-manager install. **Proof PASSED (X6532,
   2026-12-12 23:34, v65 → v66 in-app self-update):** the Updates row checked policy-000038,
   auto-downloaded and verified 1.1.64, and Install went through the system installer
   (Play Protect scan, "This app looks safe") with `installerPackageName=com.example.myexodus`,
   `versionCode=66`/`1.1.64`, and `firstInstallTime=2026-11-15 17:13:06` unchanged. After the
   replace: `appops get … ACCESS_RESTRICTED_SETTINGS` still `allow`; the accessibility service
   still enabled and re-bound ("MyExodus blocker" in Bound services; the momentary Crashed
   entry during package replace cleared itself); enforcement FGS and VPN running; no FATAL in
   the crash buffer; About reads "Version 1.1.64" and the app shows its "now on version 1.1.64"
   dialog. Evidence: `app/docs/evidence/2026-12-12-v66-update-verified-x6532.png`,
   `2026-12-12-v66-post-update-x6532.png`, `2026-12-12-v66-settings-version-x6532.png`.
   `PACKAGE_SOURCE_OTHER` stays; do not revert to `DOWNLOADED_FILE`.
4. API 31+: `USER_ACTION_NOT_REQUIRED` when supported; the OS may still return
   `STATUS_PENDING_USER_ACTION`
5. persists the returned session ID immediately
6. copies with a 64 KiB buffer into `openWrite("base.apk", 0, signedSize)`, counting and hashing
   the exact bytes written
7. calls `opened.fsync(output)` on the still-open session stream (never casts to
   `FileOutputStream`), then closes the stream
8. rejects a byte-count or digest difference without committing
9. rechecks install permission and that the installed version is still below the target;
   otherwise `INSTALL_CONFLICT`
10. commits with an explicit, non-exported `UpdateInstallReceiver` status `PendingIntent`,
    unique per attempt, mutable on API 31+ (`FLAG_UPDATE_CURRENT` plus `FLAG_MUTABLE`)

`UpdateInstallReceiver` correlates the attempt ID and session ID, ignores stale or duplicate
callbacks, and maps:

| Installer result | Stored outcome |
|---|---|
| `STATUS_SUCCESS` and installed version reached | `SUCCEEDED` |
| `STATUS_SUCCESS` but installed version not reached | `UPDATE_STATUS_UNKNOWN` |
| `STATUS_PENDING_USER_ACTION` | `AWAITING_USER_CONFIRMATION`, prompt URI stored |
| `STATUS_FAILURE_ABORTED` / `INVALID` | `INSTALL_FAILED` |
| `STATUS_FAILURE_BLOCKED` | `INSTALL_BLOCKED` |
| `STATUS_FAILURE_CONFLICT` | `INSTALL_CONFLICT` |
| `STATUS_FAILURE_INCOMPATIBLE` | `RELEASE_INCOMPATIBLE` |
| `STATUS_FAILURE_STORAGE` | `INSUFFICIENT_STORAGE` |
| `STATUS_FAILURE_TIMEOUT` (API 34+) | `INSTALL_TIMEOUT` |
| developer-verification reason extra present | `INSTALL_VERIFICATION_BLOCKED` |
| anything else | `UPDATE_STATUS_UNKNOWN` |

The developer-verification extra
(`android.content.pm.extra.DEVELOPER_VERIFICATION_FAILURE_REASON`, a String constant since API
36.1) is read by its inlined literal. Its presence signals verification failure; the accompanying
status code is not guaranteed, so the extra wins. On older releases the read is a default miss
and the normal status mapping applies.

`STATUS_PENDING_USER_ACTION` is never treated as acceptance and never launches UI from the
receiver. `Continue installation` in Settings or the notification starts the stored system
intent from a resumed activity.

## 8. Post-replace and protection continuity

`UpdatePackageReplacedReceiver` (manifest-declared, non-exported,
`ACTION_MY_PACKAGE_REPLACED`) uses `goAsync()` on IO, calls `reconcileAfterReplace()` and
`syncProtectionMarker()`, then finishes. It starts no foreground service.

Installed target version or newer wins over a lost callback. A missing result is not an
automatic failure. `protectionResumptionRequired` becomes true only when the existing
protection authority or store reports a real gap, and clears automatically once protection is
healthy again. Settings shows the neutral repair action and link to Protection; no silent
claim of health is made, and partner status keeps reporting the real state.

The upgrade is re-projected on the same startup path: a cached policy that still says
`AVAILABLE` is re-evaluated against the new installed version, so the dialog cannot keep
offering the version that is now running.

**Post-upgrade notice, 2026-11-07.** The pending-notice marker is persisted
(`upgrade_notice_pending`, `commit()`), not held in memory: the process that performs the
package replacement is usually gone before any UI reads it, and ViewModel creation can also
beat the asynchronous startup reconciliation. `UpdateViewModel.reload()` reads the durable
marker, shows the signed plain-text notes when the installed version matches the offered
release (generic copy otherwise), and the marker clears only on OK. Verified on the emulator
across a real v4 to v5 replacement: notice shown once, OK cleared it, relaunch did not repeat.

## 9. UI and diagnostics

`UpdateViewModel` projects the snapshot into these phases and actions:

| Phase | Row subtitle | Primary action |
|---|---|---|
| `IDLE` | Check for a new version | Check for updates |
| `NOT_CONFIGURED` | This build has no update channel | none |
| `CHECKING` | Checking for updates | none |
| `UP_TO_DATE` | Up to date, checked <relative time> | Check again |
| `HALTED` | Updates are temporarily paused | Check again |
| `NOT_IN_ROLLOUT` | No update offered right now | Check again |
| `CHECK_STALE` | Couldn't confirm the latest version | Check again |
| `AVAILABLE` | Version <name> is ready to download | Download (metered variant when needed) |
| `DOWNLOADING` / `PAUSED` / `VERIFYING` | progress / paused / verifying | Cancel download |
| `READY_TO_INSTALL` | Ready to install; with a refused fresh policy, the reason plus Retry | Install / Retry |
| `NEEDS_PERMISSION` | Allow app installs to continue | Allow installation from this source |
| `STAGING` / `INSTALLING` | Preparing / waiting for the system installer | none |
| `AWAITING_CONFIRMATION` | Waiting for your confirmation | Continue installation |
| `STATUS_UNKNOWN` | Update status unknown | Check status |
| `FAILED` | Update needs attention | Retry |

`READY_TO_INSTALL` normally offers Install. When the fresh pre-commit fetch was refused, the
attempt stays `READY_TO_INSTALL` with `WAITING_FOR_POLICY_CONFIRMATION`; the dialog shows that
mapped explanation and the primary action becomes Retry, so the refusal is visible and
actionable rather than a silent no-op. Verified on the emulator with a faithful injected
attempt state (2026-11-07). While an install tap is in flight (`state.busy`: fresh-policy
fetch + session write), `READY_TO_INSTALL` and `NEEDS_PERMISSION` show a spinner with
"Preparing the installer session…" instead of a frozen disabled button, and `INSTALLING`
shows "Waiting for the system installer…" with a spinner (owner report 2026-12-14).

`FAILED` retries transient download failures directly. Authority failures
(`NO_STABLE_POLICY`, `POLICY_INVALID`, `POLICY_ROLLBACK`, `POLICY_CONFLICT`, `HALTED`,
`NOT_IN_ROLLOUT`, `RELEASE_INCOMPATIBLE`) trigger a fresh check instead. A newer successful
check outranks an older failed attempt so a re-offered release cannot be shadowed permanently.
Every dialog also offers Close, the official release page in decision phases, Cancel download in
cancellable phases, and Copy diagnostic summary.

`STAGING` and `INSTALLING` show no primary action, but `UpdateViewModel.reload()` reconciles
before every snapshot (ADR #381): `STAGING` re-enters `READY_TO_INSTALL` (or `INSTALLING` when
the session was already committed) and a committed attempt whose session is gone becomes
`UPDATE_STATUS_UNKNOWN`, which the next reconcile turns into `FAILED` with its Retry action.
`STATUS_UNKNOWN`'s Check status runs the same reconcile, so the button is never a no-op.

Settings shows, per plan §14: installed version, last authenticated metadata fetch (or "No
verified update check yet"), and the last installation outcome (succeeded / failed with
mapped reason / not confirmed). The one-time post-upgrade notice uses the signed release notes
when the installed version matches the offered release, otherwise generic copy.

**Awareness surfaces (revision 2026-11-06):**

- The dialog holds a `Download updates automatically` switch bound to the standing opt-in.
  Copy states the actual limit: downloads over Wi-Fi only, install still asks.
- `UpdateAvailablePrompt` shows at most once per offered `versionCode`, on app open only, after
  the offer survives the rollout and staleness projection. Review closes the prompt, switches to
  the Settings tab and requests the update dialog through a monotonic one-shot token; Later
  dismisses that version.
- Notification taps carry `MainActivity.EXTRA_OPEN_UPDATE`. `onCreate` and `onNewIntent` both
  route it to the Settings tab and the same dialog-open token, so a cold start and a warm tap
  behave identically. The extra is removed after handling so a state restore cannot re-route.
- Channel `update_availability` (importance default) is created on first post and suppressed
  entirely when notification permission is denied (`NotificationAccess.canPost`). Copy never
  names activity, partner, account or protection state.

`UpdateDiagnostics` keeps at most 200 entries and 14 days in `update_diagnostics` prefs. Entries
hold timestamp, error/event code, API level, policy sequence, mode, version code, bytes,
coarse duration, and DownloadManager/installer status. An `install_status` row's `inst` value is
the raw installer status number plus, when the system sent them, the developer-verification
reason and a bounded (160-char) `EXTRA_STATUS_MESSAGE` text:
`inst=<status>[;verification=<n>][;message=<text>]`. They never hold cohort ID or hash,
account or partner identity, screen activity, protection events, IP address or keys. The only
egress is the user-initiated Copy diagnostic summary action. `check_failed` carries the closed
`AttemptError` reason token (`PolicyFetch.Failed.failure.name`; before ADR #381 the row held no
detail at all), and `attempt_reconciled` carries the closed `<from>><to>` state pair.

## 10. Failure mapping

| Stored error | User-facing intent |
|---|---|
| `NO_STABLE_POLICY` | No update has been published yet |
| `NETWORK_UNAVAILABLE` / `NETWORK_TIMEOUT` | Couldn't reach GitHub; check connection |
| `HOST_THROTTLED` / `HOST_UNAVAILABLE` | GitHub didn't answer as expected; try later |
| `POLICY_INVALID`, `POLICY_ROLLBACK`, `POLICY_CONFLICT` | Security check failed; nothing installed |
| `HALTED` | Updates temporarily paused; nothing new can download or install |
| `NOT_IN_ROLLOUT` | No update offered to this device |
| `WAITING_FOR_POLICY_CONFIRMATION` | Couldn't confirm against the latest policy; download kept |
| `DOWNLOAD_SERVICE_UNAVAILABLE` / `DOWNLOAD_DESTINATION_UNAVAILABLE` | Download service or storage problem |
| `DOWNLOAD_FAILED` | Transfer didn't finish |
| `APK_INTEGRITY_FAILURE` | Fingerprint mismatch; bad file deleted |
| `RELEASE_INCOMPATIBLE` | Can't install on this device; use the release page |
| `INSUFFICIENT_STORAGE` | Free space and retry |
| `NEEDS_INSTALL_PERMISSION` | Allow installs from this source |
| `INSTALL_UI_BLOCKED`, `INSTALL_BLOCKED` | Android blocked the installer; no security bypass advice |
| `INSTALL_VERIFICATION_BLOCKED` | Android couldn't verify the installer; retry or release page |
| `INSTALL_CONFLICT` | Incompatible with the installed app; no uninstall or downgrade |
| `INSTALL_TIMEOUT` | Installer timed out; retry |
| `UPDATE_STATUS_UNKNOWN` | Android didn't report the result; check what version is running |
| `PROTECTION_RESUME_REQUIRED` | Reopen Protection; partner status still reports the truth |
| `INSTALL_FAILED` | Generic installer failure; retry or use the release page |

Raw exception text and platform status numbers never reach the UI. They are stored or shown
only in the local diagnostic summary when applicable.

## 11. Publisher runbook

The publisher script is `scripts/update-manifest-sign.sh`. It produces exactly the envelope the
client verifies.

```bash
RELEASE_REPOSITORY=<owner>/<releases-repo> \
scripts/update-manifest-sign.sh offer <apk> <versionCode> <versionName> \
    <policySequence> <rolloutPercent> [notes-file]

RELEASE_REPOSITORY=<owner>/<releases-repo> \
scripts/update-manifest-sign.sh halt <policySequence>
```

Environment: `RELEASE_REPOSITORY` (required), `CHANNEL` (default `stable`), `COHORT_SALT`
(generated with `openssl rand -hex 16` when unset; exactly 32 lowercase hex), `KEY_FILE`
(default `~/.myexodus-update-key/update-manifest-key.pem`), `STATE_FILE` (default
`~/.myexodus-update-key/publisher-state.json`), `AAPT` (auto-detected from `ANDROID_HOME`,
`ANDROID_SDK_ROOT` or the macOS SDK path), `OUT` (default beside the APK, or the current
directory for `halt`).

Publisher checks:

- `versionCode`, `policySequence` and `rolloutPercent` are non-negative integers; rollout is
  0..100
- the APK filename matches the safe asset pattern and `versionName` is 1 to 64 printable
  characters
- `aapt dump badging` agrees with the supplied package, `versionCode` and `versionName`, and
  supplies `minSdk`/`targetSdk`
- APK size is at most 250 MiB
- notes are at most 4000 characters with no control characters other than newline, carriage
  return or tab
- the artifact URL is built, never supplied: `artifact-v<versionCode>/<apk filename>`
- payload is compact JSON and at most 16 KiB; the envelope is at most 32 KiB
- `openssl dgst -sha256 -sign` signs the exact payload bytes, then `openssl dgst -verify`
  self-checks the signature

The publisher state file refuses a `policySequence` at or below the highest published one and,
for `offer`, a `versionCode` below the highest published one. An equal `versionCode` is allowed
so a rollout can rise on the same artifact with a higher policy sequence. State advances only
after the envelope is written, so a failed run does not burn a sequence.

Publication steps:

1. Build and sign the exact universal APK with the permanent release identity, with a
   `versionCode` above every published or installed version. The build requires
   `-Pmyexodus.updateRepository=<owner>/<releases-repo>`; `app/build.gradle.kts` fails any
   release-assembly task graph without it (guard added after the v63 channel-less artifact
   incident, 2026-12-14).
2. Run the script for the intended cohort, for example 5 percent.
3. Publish the APK as an immutable prerelease tagged `artifact-v<versionCode>`.
4. Publish `update-manifest.json` as an immutable non-prerelease tagged
   `policy-<six-digit-sequence>`, designate it latest, and verify the public
   `/releases/latest/download/update-manifest.json` serves that envelope.
5. Confirm the APK downloads anonymously from its version-pinned URL and its SHA-256 equals the
   signed digest.
6. On a device: Settings, Updates, Check, Download, Install, and confirm the installed version.
7. Raise the cohort only through a new higher-sequence policy (5 to 25 to 100). Halt with a new
   higher-sequence `HALT`, never by editing an old release.

A policy release may reference the same artifact with a new salt or percentage. Only the policy
sequence must increase.

**Publisher pitfalls, found on the live repository:**

- The policy asset must be named exactly `update-manifest.json`. The client reads only that name
  under `/releases/latest/download/`, and anything else leaves the channel on the previous policy.
- Release immutability makes every tag permanent. Uploading a second asset to an existing
  release, or reusing a tag, fails with HTTP 422; a mis-built policy release cannot be repaired,
  only superseded by a higher `policySequence`. `policy-000005` is permanently a test tag.
- The policy release must stay a non-prerelease and be the repository's `latest`; artifact
  releases must stay prereleases so they can never take the `latest` slot.
- GitHub's `latest` CDN mapping can lag by about two minutes after publication. Verify the
  redirect target, not just the tag page, before assuming a bad publication.

## 12. Bad releases and revert semantics

**Android does not install a lower versionCode.** There is no in-place downgrade and the updater
never attempts one. The publisher also refuses to sign a lower `versionCode` than it already
published, and the client keeps both its policy-sequence floor and its version floor after any
manual downgrade.

**Recovery is fix-forward with the same signing identity:**

1. Publish a new `HALT` policy with a higher sequence to stop new downloads and new first
   commits. This is not an instant remote kill switch: a session already committed to Android
   is owned by Android and is not abandoned.
2. Build the corrected APK with the **same release signing key** and a **higher versionCode**
   than the bad release.
3. Publish its artifact and a new higher-sequence `OFFER` policy.
4. Devices still on the bad version update normally. Devices that never installed it are
   covered by the same offer.

**Do not fix a bad release by lowering the versionCode, uninstalling, or switching signing
keys.** `allowBackup` is false, so uninstall loses app data. A debug-signed build cannot
update a release-signed install in place, and the reverse is also true. Switching keys requires
uninstall and data loss, so the release identity decision must happen before tester hand-off.

A policy `HALT` blocks new downloads and new first commits only after a device fetches it.
Cached or stale CDN content can delay that, which is why the client re-verifies a fresh policy
immediately before the first commit.

## 13. Key custody

- **Policy manifest key:** `~/.myexodus-update-key/update-manifest-key.pem`, offline, never in
  the repo or CI. Public half pinned in `UpdateConfig.MANIFEST_PUBLIC_KEY_BASE64`. The publisher
  state file lives beside it. Losing the private key freezes every installed build at its
  current version; rotation requires a trusted higher-version app that pins the next key.
  Back up the private key twice in encrypted independent locations and test a restore.
- **Release APK signing key:** created 2026-11-07 at `~/.myexodus-release-key/` (keystore plus
  `signing.properties`; `CN=MyExodus Release, OU=Mobile, O=MyExodus, C=KE`). Release builds load
  it from `MYEXODUS_RELEASE_SIGNING_PROPERTIES` or that default path and fail closed when absent.
  It is permanent from now on: back it up twice in encrypted independent locations and test a
  restore before any tester APK is distributed.
- Manifest signing and APK signing are separate keys. Neither belongs on the device, in the
  public releases repo, or in ordinary CI.

## 14. Verification evidence

**PASSED (JVM, 2026-11-06):**

- `./gradlew :app:compileDebugKotlin` succeeded after the v1.1 rewrite and again after the
  2026-11-06 awareness/auto-download revision.
- `./gradlew :app:testDebugUnitTest --tests "com.example.myexodus.update.*"` succeeded: the
  policy fixture suite (OpenSSL-signed fixture verified by JCA, tampering, wrong pin, malformed
  and non-canonical base64, exact key sets, URL rejections, rollout buckets, clock independence),
  the durable-state suite (rollback/conflict/replay, version floor after manual downgrade,
  independent check/attempt records, JSON round trip, upgrade launch marker, auto-download and
  notification/prompt markers surviving a new store instance, and the legacy Int
  `last_seen_version_code` read found by the hardware rehearsal) and the install flow suite
  (mutable status PendingIntent from API 31, complete installer status mapping).
- `UpdateAutoDownloadTest` pins the truth table: transfer starts only with consent, an
  `AVAILABLE` offer, and a connected, unmetered, non-roaming network; every other display state
  and network condition refuses.
- The publisher script was exercised end to end with the production key: the envelope had
  exactly the four client keys, canonical base64, the client's payload key sets, replay and
  versionCode downgrade were refused, HALT wrote rollout 0, and the final envelope verified
  with the pinned public key (`openssl dgst -sha256 -verify`: Verified OK).

**PASSED (physical X6532, debug-signed, 2026-11-07, owner-authorised UI takeover):**

- N to N+1 rehearsal. Canonical install (versionCode 2, `1.1`) was replaced in place with a
  rehearsal build (versionCode 5, `1.1.3-rehearsal`) carrying a deliberately changed
  `settings_title`. `adb install -r` reported `Success`, package state read
  `versionCode=5 versionName=1.1.3-rehearsal`, and the app opened on Settings showing
  "Settings rehearsal A" plus the one-time "now on version 1.1.3-rehearsal" notice. Data
  carried over: the account, streak day, rules and protection state were still present.
- **Upgrade crash found and fixed during the rehearsal.** The canonical install pre-dated the
  updater rework, and that older build stored `update_state.last_seen_version_code` with
  `putInt`; the new store read it with `getLong`, so `recordLaunch` threw
  `ClassCastException: Integer cannot be cast to Long` on every launch and the process died
  before the UI appeared (logcat, 00:45, repeated per launch). `UpdateStateStore.recordLaunch`
  now reads Int or Long from the stored value and still writes Long; the regression is pinned
  by `UpdateStateStoreTest.upgradeLaunchReadsTheLegacyIntEncodingWithoutCrashing`. The fixed
  build launched cleanly and the post-upgrade notice proved the legacy value was read (2 to 5).
- Downgrade refusal. `adb install` of the older APK (versionCode 4) over versionCode 5 failed
  with `INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected: Update version code 4 is older
  than current 5`, and the installed package stayed at 5.
- Manual debug rollback. The canonical APK (versionCode 2, `1.1`, "Settings" restored) installed
  with `adb install -r -d`, package state returned to `versionCode=2 versionName=1.1`, and the
  Settings screen showed the original title and About "Version 1.1". No data was lost.
- `accelerometer_rotation=0` verified after the injected taps (`scripts/rotation-guard.sh`).

**PASSED (API 37 emulator, release-signed, live channel, 2026-11-07):**

- Discovery against the live repository: the pinned key verified `policy-000008`, projecting
  `AVAILABLE` for the installed versionCode 4 build.
- Full `AVAILABLE -> download -> verify -> install` run with the release-signed
  `myexodus-1.1.3-v5.apk`: DownloadManager transfer, exact SHA-256, PackageInstaller session,
  installed versionCode 5, app data preserved across the replacement.
- Post-upgrade notice: after the durable-flag fix, the one-time notice appeared with the exact
  signed release notes, OK cleared it, and the next launch did not repeat it.
- Deferred-commit UI: a `READY_TO_INSTALL` attempt carrying
  `WAITING_FOR_POLICY_CONFIRMATION` displayed the mapped explanation and a Retry action
  (faithful injected attempt state; the refusal itself is covered by the pre-commit path).
- Protection continuity: after the replacement, protection reported the real remaining issues
  (accessibility, then notifications) instead of a false healthy state, the Re-enable action
  cleared the explicit re-enable requirement, and once accessibility rebounded the updater's
  `protection_resume_required` marker recomputed to false on the next snapshot. The Home
  attention card and chip returned to healthy.
- The live `/releases/latest/download/update-manifest.json` was re-fetched during this sync and
  served the exact envelope described in §1.

**PASSED (publication of v31, 2026-11-13):**

- The release APK was rebuilt with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
  and the generated `BuildConfig.UPDATE_RELEASE_REPOSITORY` reads that value; every earlier
  build in this line left it empty, so Settings truthfully said the channel was unavailable.
  `aapt dump badging`: `versionCode=31`, `versionName=1.1.29`, `sdkVersion=26`,
  `targetSdkVersion=36`. `apksigner verify --print-certs`: certificate SHA-256
  `8f881880…854b`, the release identity.
- `artifact-v31` was published as a prerelease with `app-release.apk` (39,213,401 bytes); the
  GitHub asset digest equals the local SHA-256
  `f741d75279ce02a9d6fef1e9a2ca1506a63b46196a1d362275c7e5e83328701c`.
- `policy-000011` was signed with the production key (`offer`, sequence 11, rollout 100,
  cohort salt `6cbb216c55c003585c139ccf82bb00dc`) and published as the latest non-prerelease.
- The live `/releases/latest/download/update-manifest.json` decoded to `policySequence 11`,
  `OFFER`, versionCode 31 (`1.1.29`), rollout 100, apkUrl
  `…/releases/download/artifact-v31/app-release.apk`, and the exact size and SHA-256 above.
  At that time the releases API reported `policy-000011` as the latest release; it was
  superseded by policy 12 and 13 on 2026-11-14.
- `./gradlew :app:testDebugUnitTest --tests "com.example.myexodus.update.*"`: 48 tests across
  5 classes, 0 failures, 0 errors, after the publication.

**PASSED (client-side end-to-end against policy-000011, Lean_API34 AVD, release-signed v25 →
v31, live channel, 2026-11-13):**

- A fresh install of the released `v25` APK (`versionCode 25`, `1.1.23`, 39,141,321 bytes —
  an installed build at versionCode 30 or lower) completed onboarding as a guest and the Home
  banner immediately offered "Update available — Version 1.1.29 is available. Review the
  update and choose when to download it."
- The offer pane matched the signed envelope exactly: `Version 1.1.29`, `Download size:
  37.4 MB`, and the five v31 release-note lines; `update_state.xml` held the full verified
  policy-000011 envelope (`highest_version_code=31`, `highest_policy_sequence=11`).
- Download on the live artifact: 0% → 93% → "The download is verified. Android will show its
  install screen." (≈70 s). The attempt recorded the exact signed SHA-256
  `f741d752…701c` before the install action.
- Install → PackageInstaller completed the replacement in place:
  `firstInstallTime=2026-11-13 21:57:26`, `lastUpdateTime=2026-11-13 22:04:00`,
  `versionCode=31 versionName=1.1.29`. The attempt persisted `"state":"SUCCEEDED"`,
  `"committed":true`, `sessionId 463522580`; `display_status` flipped to `UP_TO_DATE`.
- Post-replace continuity: the first launch showed "MyExodus is now on version 1.1.29" with
  the exact release notes once; OK cleared it and Home rendered with guest data intact and the
  expected protection-resume prompt ("Protection needs to be turned back on after this update").
- Environment note: the same leg was attempted first on the API 37 AVD and proved the offer
  pane and a full download+verify there, but that image's system_server/input-dispatch ANR
  storm (software rendering, load average >30) killed the app before the installer hand-off;
  the Lean_API34 AVD ran the same release-signed flow without incident. Also proven there:
  a fresh install without the unknown-sources grant parks the attempt at
  `NEEDS_INSTALL_PERMISSION` and resumes correctly once
  `appops set … REQUEST_INSTALL_PACKAGES allow` is granted (test-harness grant; a real user
  grants it once through the system Settings screen the app opens).

**PASSED (physical X6532, release-signed, live channel, 2026-11-07):**

- Final gate on the shipping tree: 2,466 JVM tests / 0 failures / 0 errors / 0 skipped across
  266 classes; the standalone lint gate reported "No issues found."
- `:app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` produced
  `myexodus-1.1.4-v6.apk` (versionCode 6, versionName 1.1.4, minSdk 26, targetSdk 36), signed by
  the release identity, with the pinned repository string present in the packaged dex.
- Fresh install on the X6532: the debug build was uninstalled with owner authorisation, the
  release APK installed, `dumpsys package` reports `versionCode=6 versionName=1.1.4` with no
  DEBUGGABLE flag, and the app launched into first-run onboarding.
- Live publication: `artifact-v6` is an immutable prerelease, `policy-000009` is the
  repository's latest, `releases/latest/download/update-manifest.json` redirects to
  `policy-000009` and matches the locally signed envelope byte for byte, and the version-pinned
  APK URL downloads anonymously with SHA-256 equal to the signed digest.
- `accelerometer_rotation=0` verified after the injected input (`scripts/rotation-guard.sh`).

**PASSED (publication of v35 and v36, 2026-11-14):**

- `:app:assembleRelease` with `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` built
  `versionCode=36`, `versionName=1.1.34`, `minSdk 26`, `targetSdk 36`, signed by the release
  identity (`apksigner verify --print-certs`, certificate SHA-256 `8f881880…854b`), with the
  pinned repository string present in the packaged dex.
- `artifact-v35` (39,211,713 bytes, SHA-256 `a4f46372…de4`) and `artifact-v36` (39,211,709
  bytes, SHA-256 `9780a193…f84`) were published as immutable prereleases; the GitHub asset
  digests equal the local SHA-256 values.
- `policy-000012` (sequence 12, versionCode 35, rollout 100, cohort salt
  `becc95a282404bccb481c65544f40bd6`) and `policy-000013` (sequence 13, versionCode 36,
  rollout 100, cohort salt `345876d79674f5f39c17e8a65e7a2382`) were signed with the production
  key and published as non-prereleases, with 000013 explicitly latest.
- The live `/releases/latest/download/update-manifest.json` decoded anonymously to
  `policySequence 13`, `OFFER`, versionCode 36 (`1.1.34`), rollout 100, the pinned `apkUrl`,
  and the exact size and SHA-256 above; the downloaded envelope is byte-identical to the
  locally signed one (SHA-256 `9bb6607f4ecdbbb018834e029e82909dbd02e17d783feb0a0b34fba1e0eb920c`).
- The publisher refused a non-monotonic sequence and a versionCode downgrade during the run.
  Publisher state after publication: `{"highestPolicySequence": 13, "highestVersionCode": 36}`.
- Gate on the shipping tree: full JVM suite 2,831 tests, 0 failures; the standalone Android
  lint gate reported "No issues found."

**PASSED (physical X6532 in-app update 1.1.32/v34 → 1.1.34/v36, live channel, 2026-11-14):**

- The pre-update device read `versionCode=34 versionName=1.1.32`. A device clock rolled three
  days forward during an earlier recovery left `last_success_at` in the future; on the pre-fix
  build, Settings showed "Up to date, checked In 2 days" and "Check again" silently did
  nothing. With the clock moved past that stamp, the check ran against `policy-000013` and the
  offer pane matched the signed envelope exactly: `Version 1.1.34`, `Download size: 37.4 MB`,
  and the four v36 release-note lines.
- The transfer downloaded and verified in under a minute. The first install attempt hit
  Android's Play Protect first-seen gate ("Play Protect hasn't seen this app before"); the
  attempt recorded "Android couldn't install the update" and **Retry** re-downloaded and
  completed the replacement through the verify path (`ArtService: Dexopt`,
  `Finsky: VerifyApps: app installation complete`). This is a real user-facing step on a
  sideloaded release-signed app, not an updater failure.
- `dumpsys package` after the replacement: `versionCode=36 versionName=1.1.34`,
  `firstInstallTime=2026-11-07 14:14:43` preserved, `lastUpdateTime` recorded under the
  forced forward clock (2026-11-17).
- Post-replace: the one-time "MyExodus is now on version 1.1.34" notice appeared with the
  signed notes (owner dismissed it), Home rendered on v36 with the protection-resume prompt,
  and the app was still signed in as the same account with settings and local data intact.
- The clock was restored (`auto_time=1`), leaving the stored success time in the future
  relative to real time. The v36 build was then re-tested on the same stale state: the Updates
  pane showed "Last verified update check: In 3 days" and tapping **Check again** performed a
  real check and rewrote the line to "0 minutes ago", proving `manualCheckThrottled`'s
  forward-window behavior on hardware.
- `accelerometer_rotation=0` verified after the injected input (`scripts/rotation-guard.sh`).

**PASSED (publication of v40, 2026-11-16):**

- The release APK from the final v40 tree (`versionCode=40`, `versionName=1.1.38`, `minSdk
  26`, `targetSdk 36`, 39,251,849 bytes, SHA-256
  `219c6ea0387c455dac08ab341eb526922b39a15ff15c7e0635e150706bde7b10`) was signed elsewhere in
  this wrap by the release identity and installed on the X6532 by `install -r`.
- `artifact-v40` was published as an immutable prerelease with `app-release.apk`; the GitHub
  asset digest equals the local SHA-256.
- `policy-000015` (sequence 15, versionCode 40, rollout 100, cohort salt
  `62ac06df3dfd87557e4dc6a2f4404fe1`) was signed with the production key and published as
  the latest non-prerelease. Publisher state after publication:
  `{"highestPolicySequence": 15, "highestVersionCode": 40}`.
- The live `/releases/latest/download/update-manifest.json` decoded anonymously to
  `policySequence 15`, `OFFER`, versionCode 40 (`1.1.38`), rollout 100, the pinned `apkUrl`,
  and the exact size and SHA-256 above; the downloaded envelope is byte-identical to the
  locally signed one (SHA-256
  `10ca00309d53eb37a997fcc708ecc020bbac9d8bd39edf846034c278764ba6d8`). CDN lag was observed
  live: the previous policy envelope was served for about two minutes before the `latest`
  mapping switched.
- The version-pinned APK URL downloaded anonymously with the exact size and signed digest.
- The X6532 already ran 1.1.38 by direct install at publication, so an in-app replacement
  *by* 1.1.38 was not exercised; the in-app path is proven by the v34→v36 physical leg above.

**PASSED (publication of v42 and physical X6532C in-app update 1.1.39/v41 → 1.1.40/v42, 2026-11-18):**

- `:app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` built
  `versionCode=42`, `versionName=1.1.40`, 39,252,881 bytes, SHA-256
  `fc63c6e8acf6adfe5130b7519b0fea43285d207f2102ceedcccca3f2e44bc569`, signed by the release
  identity (certificate SHA-256 `8f881880…854b`).
- `artifact-v42` was published as an immutable prerelease; `policy-000017` (sequence 17,
  versionCode 42, rollout 100, cohort salt `1cf6edd497fd97fcbaf8a87d096253f6`) was signed and
  published as the latest release. The live manifest decoded anonymously to the signed
  envelope (SHA-256 `019406d7…bb5ee`), and the version-pinned APK downloaded anonymously with
  the exact size and digest.
- Full user path on the X6532C: Settings → Updates offered 1.1.40, Download completed and
  verified, the Install Unknown Apps grant screen was followed, Android's Play Protect
  first-seen scan appeared, and Install completed the replacement in place. `dumpsys package`
  after: `versionCode=42 versionName=1.1.40`, `installerPackageName=com.example.myexodus`,
  `firstInstallTime=2026-11-18 11:52:59` preserved; pairing and rules intact.
- The one-time post-upgrade notice appeared on the X6532 with the exact signed 1.1.40 release
  notes and was dismissed with OK.
- The same leg on the X6532 stalled at "Downloading the update: 0%" for several minutes
  (its default network was cellular while Wi-Fi was merely connected; the metered path
  consents automatically, and the attempt had already entered `DOWNLOADING`, so the gate
  was not the blocker). Root cause not established; the channel-verified artifact was
  installed with `adb install -r` instead and read back `versionCode=42`. Recorded as
  observed, not explained. (Revision 2026-11-27: the v49/v51 incident below proved a
  different unsatisfiable-job class — a METERED VPN network versus a job requiring
  NOT_METERED. That leg's job was enqueued with metered consent on cellular, so the
  mechanism does not translate; this cause remains unestablished.)
- `accelerometer_rotation=0` verified on both serials after the injected input
  (`scripts/rotation-guard.sh`).

**PASSED (publication of v44, 2026-11-19):**

- `:app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` built
  `versionCode=44`, `versionName=1.1.42`, `minSdk 26`, `targetSdk 36`, 39,252,881 bytes,
  SHA-256 `482a3542f15195f0a2f013e5d53a064ac983187a84ba472098fb0563112d2c99`, signed by the
  release identity (`apksigner verify --print-certs`, certificate SHA-256 `8f881880…854b`),
  with the pinned repository string present in the packaged dex (classes4.dex).
- The first build attempt in the interrupted session had omitted the repository property
  (a channel-less `NOT_CONFIGURED` artifact would have resulted); it was killed before
  packaging and rebuilt with the property.
- `artifact-v44` was published as an immutable prerelease with `app-release.apk`; the GitHub
  asset digest equals the local SHA-256.
- `policy-000019` (sequence 19, versionCode 44, rollout 100, cohort salt
  `994bc24ed57ca80cfd60db4627ace375`) was signed with the production key and published as
  the latest non-prerelease. Publisher state after publication:
  `{"highestPolicySequence": 19, "highestVersionCode": 44}`.
- The live `/releases/latest/download/update-manifest.json` decoded anonymously to
  `policySequence 19`, `OFFER`, versionCode 44 (`1.1.42`), rollout 100, the pinned
  `apkUrl`, and the exact size and SHA-256 above; the downloaded envelope is
  byte-identical to the locally signed one (SHA-256
  `f80e3515a08d12280a73740061bec30c32d7a4e3b0d3b361def8d0ade0e1b24e`), with no CDN lag
  observed this time.
- The version-pinned APK URL downloaded anonymously with the exact size and signed digest.
- The X6532 already ran 1.1.42 by direct install at publication, so an in-app replacement
  *by* 1.1.42 was not exercised.

**PASSED (publication of v46, 2026-11-24):**

- `:app:assembleRelease` built `versionCode=46`, `versionName=1.1.44`, `minSdk 26`,
  `targetSdk 36`, 39,802,474 bytes, SHA-256
  `0e0bdde1b33305381c7dabc4b906c83f3d74e9d2c396d5ecbefad1162c4af624`, signed by the release
  identity (`apksigner verify --print-certs`, certificate SHA-256 `8f881880…854b`).
- `artifact-v46` was published as an immutable prerelease with `app-release.apk`; the GitHub
  asset digest equals the local SHA-256.
- The first policy publication (`policy-000020`) carried its envelope under the wrong asset
  name and was superseded within the same session; `policy-000021` (sequence 21,
  versionCode 46, rollout 100, cohort salt `d6b196d2e8388e2b1fec5ff237b33a67`) was signed
  with the production key and published as the latest non-prerelease. Publisher state after
  publication: `{"highestPolicySequence": 21, "highestVersionCode": 46}`.
- The live `/releases/latest/download/update-manifest.json` decoded anonymously to
  `policySequence 21`, `OFFER`, versionCode 46 (`1.1.44`), rollout 100, the pinned `apkUrl`,
  and the exact size and SHA-256 above; the downloaded envelope is byte-identical to the
  locally signed one (SHA-256
  `41834ba5f2362b3b39083d399f3dc091641b98eda3966be13b951ee5e39a7e45`). CDN lag was observed
  again: the latest link 404ed until the new mapping took effect (~2 minutes).
- The version-pinned APK URL downloaded anonymously with the exact size and signed digest.
- On the X6532, Settings → Updates → Check again ran a live check against this policy and
  showed "You're on version 1.1.44, the latest version" with "0 minutes ago"; the device
  already ran 1.1.44 by direct install, so an in-app replacement *by* 1.1.44 was not
  exercised. The X6532C was unreachable (BLOCKED).
- `UpdatePolicyTest` was re-run against the shipping tree: passed.

**PASSED (publication of v48, 2026-11-26):**

- `:app:assembleRelease` built `versionCode=48`, `versionName=1.1.46`, `minSdk 26`,
  `targetSdk 36`, 39,821,638 bytes, SHA-256
  `d3aded879ec34a47057f5d9cc94c442776cc607f1c5ebd4a213fefecb2761df5`, signed by the release
  identity (`apksigner verify --print-certs`, certificate SHA-256 `8f881880…854b`).
- `artifact-v48` was published as an immutable prerelease with `app-release.apk` uploaded
  directly from `app/build/outputs/apk/release/app-release.apk`; the GitHub asset digest
  equals the local SHA-256.
- **Pitfall — artifact-v47 is permanently burned.** v47 (1.1.45, 39,805,250 bytes, SHA-256
  `f301af8e…b55`) was built and installed for smoke testing, but its APK asset was uploaded
  to `artifact-v47` under a renamed copy (`v47-app-release.apk`) while the policy pins
  `app-release.apk`. Immutable releases refuse asset replacement or deletion, and deleting
  the release does not free the tag — recreating it fails with "tag_name was used by an
  immutable release" even after deleting the tag ref. versionCode 47 was never offered by
  any policy (publisher state stayed at 21/46) and is skipped; the feature shipped as
  v48/1.1.46. **Rule: upload the APK from its original build path, never a renamed copy.**
- `policy-000022` (sequence 22, versionCode 48, rollout 100, cohort salt
  `5b40dafb4c941876a67faf4f6f3baf56`) was signed with the production key and published as
  the latest non-prerelease. Publisher state after publication:
  `{"highestPolicySequence": 22, "highestVersionCode": 48}`.
- The live `/releases/latest/download/update-manifest.json` decoded anonymously to
  `policySequence 22`, `OFFER`, versionCode 48 (`1.1.46`), rollout 100, the pinned `apkUrl`,
  and the exact size and SHA-256 above; the envelope's signature verified against the
  publisher public key; the downloaded envelope is byte-identical to the locally signed one
  (SHA-256 `68f9b4ec00fa12b40e95b402713fb7348008241ca845bfcfa17ad789fa6b33c6`). CDN lag:
  the latest link served the new mapping within one 15-second retry.
- The version-pinned APK URL downloaded anonymously byte-identical to the local build.
- On the X6532, v48 was installed with `adb install -r` at 16:22:05 EAT (`firstInstallTime`
  2026-11-15 17:13:06 preserved); the post-upgrade dialog showed "MyExodus is now on
  version 1.1.46", Settings → About showed Version 1.1.46, and Settings → Updates →
  Check again ran a live check against this policy: "You're on version 1.1.46, the latest
  version", "Last verified update check: 0 minutes ago".
- `UpdatePolicyTest` was re-run against the shipping tree: 27/27 passed.

**INCIDENT — in-app download frozen at 0% while the protection VPN is on (owner report
2026-11-26; root cause proven 2026-11-27; fixed in v52/1.1.50):**

- **Symptom.** A user on Wi-Fi, auto-download ON, pressed Check; the app offered 1.1.47
  (v49) and the transfer then sat at "Downloading the update: 0%" indefinitely, with no
  error and no diagnostics action. Reproduced on the X6532 and later on v51.
- **Defect 1 — the UI lie, fixed in v49/1.1.47.** Pre-v49, the progress renderer drew a
  null percent (DownloadManager reports total `-1` while PENDING) as a determinate 0%. v49
  renders an indeterminate "Starting the download…" until a real total arrives, shows a
  stall hint with the diagnostics action after 3 minutes without byte movement, and keeps
  Copy diagnostics visible whenever the attempt has an error or check failure.
- **Defect 2 — the protection VPN advertised itself as METERED, fixed in v51/1.1.49.**
  Android's `VpnService.Builder` documents that VPN apps targeting Q+ are considered
  metered by default; `DnsSinkholeVpnService` never overrode it, so on Wi-Fi the VPN
  network lacked `NOT_METERED`. `setMetered(false)` (API 29+; pre-Q has no VPN meteredness)
  makes the VPN network unmetered. This was a real defect (every allowed app's background
  traffic was charged as metered over Wi-Fi) but, as proven below, **not the cause of the
  update stall**; the v51 release notes' claim that downloads now start reliably is wrong.
- **The actual stall — the app excludes itself from its own VPN (INV-9), and
  DownloadManager's job connectivity is bound to the app's uid, proven 2026-11-27 on the
  X6532 with AOSP source and live dumps.**
  1. DownloadManager enqueues its transfer as a JobScheduler job under the requesting app's
     uid (dumpsys: `Job #1878: u0a423 pkg=com.example.myexodus`,
     `DownloadManager:com.android.providers.downloads`). JobScheduler's
     `ConnectivityController` evaluates the job's CONNECTIVITY constraint against the
     default network for that uid.
  2. `DnsSinkholeVpnService` calls `addDisallowedApplication(BuildConfig.APPLICATION_ID)`
     (INV-9: the app's own traffic never enters the TUN), so VPN network 160's `Uids` set
     excludes uid 10423 while its `AdminUids` includes it.
  3. ConnectivityService nonetheless makes the VPN owner's network the default network for
     uid 10423 (`Current default network callbacks: UID: 10423; Network: 160`), and it
     strips `OwnerUid` from the capabilities parcelled to non-owner callers — JobScheduler
     is uid 1000 — so `NetworkCapabilities.satisfiedByUids` can never satisfy a request
     that names uid 10423: the required uid range neither contains the (stripped) owner uid
     nor falls inside the VPN's allowed `Uids`. The result is a permanently unsatisfied
     CONNECTIVITY constraint, independent of meteredness.
  4. Job #1878 was enqueued about 20 minutes **after** the NOT_METERED VPN (network 160)
     was established, yet stayed `Unsatisfied constraints: CONNECTIVITY` on network 160.
     The on-device diagnostics summary (Settings → Updates → Copy diagnostic summary, 25
     entries) ends `2026-11-26T23:05:07.278Z download_enqueued policy=25 version=51 api=34
     bytes=39823010` then `…23:05:07.332Z download_status … dm=1` — DownloadManager status
     1 is STATUS_PENDING, and it never advanced. The transfer could not start on v51.
- **Fix — ADR #321, shipped in v52/1.1.50.** The updater no longer uses DownloadManager:
  a unique WorkManager long-running worker performs the transfer as the app's own HTTPS
  traffic (which INV-9 already keeps outside the TUN), writes to the same app-specific
  path, resumes with HTTP Range from the bytes on disk, verifies the signed size/hash, and
  only then posts "ready to install". No WorkManager network constraint is used, because
  WorkManager schedules through JobScheduler and would re-enter the same uid-bound check;
  the worker evaluates the network itself. See §6.
- **versionCode 50 is never offered.** v50/1.1.48 (the meteredness fix) was built and
  installed with `install -r` on the X6532 only as a proof vehicle; the published artifact
  of that fix is v51/1.1.49.
- **Burned policy `policy-000023`.** The v49 envelope was first uploaded under
  `update-manifest-000023.json` (the `OUT` basename pitfall recorded in §11 — third
  occurrence after `policy-000020`), so the `latest` mapping 404ed until `policy-000024`
  was signed (sequence 24) with the asset named exactly `update-manifest.json`.
  Immutable releases keep `policy-000023` permanently burned.
- **Impact on users on v51 and below.** Their installed transfer path still uses
  DownloadManager, so an in-app download with the protection VPN on stalls at 0%. From v52
  the condition cannot recur for the app's own downloads: they no longer pass through a job
  connectivity check at all.
- **The recovery, proven on the X6532 (v50→v52, 2026-11-27), and the order that does NOT
  work.** Tap Download once so the attempt is enqueued — a stalled 0% transfer already
  counts, the DownloadManager job exists. Then turn protection off from system VPN settings
  **without returning to MyExodus** and wait: the queued job's CONNECTIVITY constraint
  satisfies immediately and the transfer completes in the background (38 MB in under a
  minute on Wi-Fi, observed within the first 10 s poll). Re-open the app — protection
  re-establishes automatically on foreground — and Install. Turning protection off *before*
  starting the download does not work: opening MyExodus re-arms the tunnel within about a
  second (`VpnLifecycle.ensure` on resume, `VpnLifecycle.kt:90-108`), and a fresh
  DownloadManager job strands again. The published v52 release note covers the primary
  scenario (a download that already failed to start); its "turn protection off, download
  from Settings" phrasing presumes the stuck attempt exists.
- **v49 publication record (2026-11-26).** `:app:assembleRelease` built versionCode 49 /
  1.1.47, 39,823,014 bytes, SHA-256
  `dd5149d918f95cb4279c718e7ae8aeb2a97d976e373949b1d59752b9d32e811e`; `artifact-v49`
  published as an immutable prerelease with `MyExodus-1.1.47-v49.apk`; `policy-000024`
  (sequence 24, OFFER 49/1.1.47, rollout 100, cohort salt
  `71eb3643ab08a1bb6120d41ce3748f7b`) published as the latest non-prerelease and
  verified: live envelope byte-identical to the signed one (SHA-256
  `5b10fa168b3a40f1d5914776aaec4b4e815c8d168d07bfd509326ee0bbd7e135`), version-pinned
  APK downloaded anonymously byte-exact. Publisher state after publication:
  `{"highestPolicySequence": 24, "highestVersionCode": 49}`.
- **v51 publication record (2026-11-26).** `artifact-v51` is an immutable prerelease whose
  asset is `app-release.apk` (uploaded from the original build path); the APK is versionCode
  51 / 1.1.49, 39,823,010 bytes, SHA-256
  `a8df78130ff7459440dbbd69801539425742af39cc74031acb251f98cecc243e`. `policy-000025`
  (sequence 25, OFFER 51/1.1.49, rollout 100, cohort salt
  `731b427d58b0a637c0509359c076ac81`) is the latest non-prerelease; the live envelope
  SHA-256 is `6e4d9745098f3cfc2ad2d92c2b1d922cb2ca27285eab0eaee7b9c327cca9cba7`.
  Publisher state after publication:
  `{"highestPolicySequence": 25, "highestVersionCode": 51}`. Its release notes overstate
  the fix; v52's notes correct the record and carry the workaround for v47–v49 installs.
- **v52 publication record (2026-11-27).** `artifact-v52` is an immutable prerelease whose
  asset is `app-release.apk` (uploaded from the original build path); the APK is versionCode
  52 / 1.1.50, 39,824,254 bytes, SHA-256
  `eaaa0b6439381efd0c6ee4533007f5f91502f1b792af8ae0e2b1466fbe1515a6`, signed by the release
  identity (certificate SHA-256 `8f881880…854b`). `policy-000026` (sequence 26, OFFER
  52/1.1.50, rollout 100, cohort salt `73d0df7abf2bff0fcc4e00341b93f4da`) is the latest
  non-prerelease; the live envelope SHA-256 is
  `ceea2e74be840ff467db176ab872031ed4626814f55704aa8fe736874234a03a`. Publisher state after
  publication: `{"highestPolicySequence": 26, "highestVersionCode": 52}`.
- **v52 device leg (physical X6532, 2026-11-27, release builds only, `install -r` semantics
  never exercised — the replacement rode the in-app updater).** The stall was reproduced on
  the v52 offer under the installed v50 transfer path: DownloadManager jobs #1877/#1880 from
  uid 10423 sat `Unsatisfied constraints: CONNECTIVITY [0x10000000]` with `UID: 10423;
  Network: 162` (the protection VPN as the uid default; the VPN's Uids set excludes 10423).
  The recovery above then completed the exact v52 file (39,824,254 bytes) while the app
  stayed backgrounded. The Install tap ran the fresh pre-commit policy fetch successfully
  against policy 26; the system installer showed Play Protect's scan dialog ("This app looks
  safe" after Scan app) and completed: versionCode 52 / versionName 1.1.50 at 03:11:19 EAT,
  `firstInstallTime` 2026-11-15 17:13:06 preserved. Post-install: upgrade notice "MyExodus is
  now on version 1.1.50"; Settings → About "Version 1.1.50"; Updates dialog "You're on
  version 1.1.50, the latest version" + "Last installation succeeded."; the attempts
  directory was emptied (no stale APK). With the tunnel up again, "Check again" ran a fresh
  HTTPS check to the live channel ("Last verified update check: 0 minutes ago") — the app's
  own network path works under protection on v52. Screenshots: `/tmp/dev-2*.png` …
  `/tmp/dev-49-recheck.png`.
- **v53 publication record (2026-11-29).** `artifact-v53` is an immutable prerelease whose
  asset is `app-release.apk` (uploaded from the original build path); the APK is versionCode
  53 / 1.1.51, 39,824,254 bytes, SHA-256
  `b3e8ded9300f4a73d8bb0d539dc4339d1ecf15b6dc75454b6c680e3291c2a29b`, signed by the release
  identity (certificate SHA-256 `8f881880…854b`). `policy-000027` (sequence 27, OFFER
  53/1.1.51, rollout 100, cohort salt `aca7ddb0ba924f829bf63f317846dde6`) is the latest
  non-prerelease; the live envelope SHA-256 is
  `c386ffeffe5d0eb4ec77f3b8db7bd704570817ac7cc0267210f30e022e2eafbf` (byte-identical to the
  signed envelope; `/releases/latest/download/update-manifest.json` redirects to
  policy-000027), and the pinned APK downloads anonymously byte-exact (39,824,254 bytes,
  digest above). Publisher state after publication:
  `{"highestPolicySequence": 27, "highestVersionCode": 53}`. Release notes carry the
  pairing-loss fix and the one-pairing recovery instruction (ADR #322).
- **v53 device leg (physical X6532, 2026-11-29, release build).** v53 was installed by
  `adb install -r` over v52 at 16:35:16 (`firstInstallTime` 2026-11-15 17:13:06 preserved; this
  leg did not exercise the in-app transfer). Post-install: no FATAL/VaultLockedException;
  `dumpsys dbinfo` shows the scoped accountability file open; Partner tab intact with no
  pairing-loss card (detail in ADR #322). Settings → Updates was already reading "You're on
  version 1.1.51, the latest version." The forced fresh check at 16:44–16:45 could not refresh
  "Last verified update check" because the handset's DNS was failing at that moment (logcat:
  `MyExodusVpn: dns upstream exhausted v4 attempts=3 servfail-written=true`,
  `MyExodusPairUidResolver: FirebaseNetworkException`); the live channel was verified
  independently from the workstation. **The same check succeeded at 17:02** on v53: the sheet
  read "Last verified update check: 0 minutes ago" through the protection VPN, with zero DNS
  retry logs. The earlier failure was environmental, not the app: the phone had landed on a
  Wi-Fi extender whose resolver silently stopped answering it while its IP path stayed up (a
  raw probe with the protection VPN off failed identically, while ICMP to 8.8.8.8 succeeded);
  a Wi-Fi reconnect moved it to the main router and DNS worked again. The VPN's ADR #318 path
  behaved as designed (1 s bounded retries across 8.8.8.8 and the network resolver, then fast
  SERVFAIL). **The in-app download of a newer release while the protection VPN is on remains
  unexercised** (the phone was already on v53) — the next release is its first live exercise
  (ADR #321 limit 1).
- **v54 publication record (2026-12-05).** `:app:assembleRelease` with
  `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` built `versionCode=54`,
  `versionName=1.1.52`, `minSdk 26`, `targetSdk 36`, 39,843,562 bytes, SHA-256
  `0192c9f066a846d59ba70ed977ccfa6ef9e0e34d42858518f373697d268c1427`, signed by the release
  identity (`apksigner verify --print-certs`, certificate SHA-256 `8f881880…854b`), with the
  pinned repository string present in the packaged dex. `artifact-v54` is an immutable
  prerelease whose asset is `app-release.apk` (uploaded from the original build path); the
  GitHub asset digest equals the local SHA-256. `policy-000028` (sequence 28, OFFER
  54/1.1.52, rollout 100, cohort salt `6a6d2c71f59fb08ad39ca03984ec8247`) is the latest
  non-prerelease; the live envelope SHA-256 is
  `8a04de356e7c5a37d22bcfdd50e59c8d485a36206486842728ed188533e4b06f` (byte-identical to the
  signed envelope, with no CDN lag observed), and the pinned APK downloads anonymously
  byte-exact (39,843,562 bytes, digest above). Publisher state after publication:
  `{"highestPolicySequence": 28, "highestVersionCode": 54}`; `UpdatePolicyTest` passed against
  the shipping tree. Release notes carry the support report, the off-vs-not-running
  accessibility copy split, and the corrupt-ledger recovery.
- **v54 device leg (physical X6532, 2026-12-05, release build).** v54 was installed by
  `adb install -r` over the unreleased v53-branded build at 18:35:30 (`firstInstallTime`
  2026-11-15 17:13:06 preserved; this leg did not exercise the in-app transfer). Post-install:
  the one-time notice read "MyExodus is now on version 1.1.52"; no FATAL/VaultLockedException;
  Settings → About "Version 1.1.52"; Settings → Updates ran a fresh check against
  policy-000028 through the protection VPN — "You're on version 1.1.52, the latest version",
  "Last verified update check: 0 minutes ago"; the Partner tab stayed intact ("Ceo Arsene ·
  Since Nov 29, 2026 · Shared activity is verified", no pairing-loss card).
  `accelerometer_rotation=0` verified after the injected input (`scripts/rotation-guard.sh`).
  The phone already ran v54 at publication, so the first live in-app transfer of a newer
  release under the protection VPN remains unexercised (ADR #321 limit 1).
- **v55 publication record (2026-12-09).** `:app:assembleRelease` with
  `-Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases` built `versionCode=55`,
  `versionName=1.1.53`, `minSdk 26`, `targetSdk 36`, 39,862,398 bytes, SHA-256
  `9ed3b5c00c09d2ca074cd368f6d291fc3de6d131b072ded140df2b653ae54516`, signed by the release
  identity (certificate SHA-256 `8f881880…854b`), with the pinned repository string present
  in the packaged dex (classes4). `artifact-v55` is an immutable prerelease whose asset is
  `app-release.apk`; the GitHub asset digest equals the local SHA-256 and the pinned URL
  downloads anonymously byte-exact. `policy-000029` (sequence 29, OFFER 55/1.1.53, rollout
  100, cohort salt `a8a58acada764390b0d02a3accc5e07c`) is the latest non-prerelease; the
  live envelope SHA-256 is
  `455150561730fd40164ed04b58438239a72c4f293890432e68f60ce91a4af7bb` (byte-identical to the
  signed envelope, no CDN lag observed), decoded payload matches (OFFER 55, 100%, pinned
  apkUrl/size/hash, notes). Publisher state after publication:
  `{"highestPolicySequence": 29, "highestVersionCode": 55}`; `UpdatePolicyTest` passed
  against the shipping tree. Release notes carry the pairing diagnosis, the rebind
  settlement, gap-row history, and the same-minute feed ordering.
- **v55 device leg (physical X6532, 2026-12-09, release build).** v55 was installed by
  `adb install -r` over v54 at 16:53:23 (`firstInstallTime` 2026-11-15 17:13:06 preserved;
  this leg did not exercise the in-app transfer — the phone was already on v55 at
  publication). Post-install: one-time notice "MyExodus is now on version 1.1.53"; Settings
  → About "Version 1.1.53"; Settings → Support report — the Share button sits above the
  report preview (y 517–557 before the card at y 633) and opens the system share sheet; the
  report held exactly 500 rows with the new process's rebind pairs recorded
  (`a11y_destroyed`→`a11y_connected` 16:53:46/47, 16:53:57/58, 16:54:05/06, 16:54:13/14) and
  zero new `dns_upstream_exhausted` rows; Partner → Rules & blocks rendered newest-first
  (Ceo Arsene · 67 updates; same-minute tie-break itself is pinned by JVM test — a real
  partner cannot be made to produce one). Settings → Updates ran a fresh check against
  policy-000029 through the protection VPN — "You're on version 1.1.53, the latest version",
  "Last verified update check: 0 minutes ago"; the ledger row is
  `update: check_ok (seq:29_OFFER_ver:55)` (16:59:19), immediately after the pre-publication
  `seq:28_OFFER_ver:54` (13:08:13). No FATAL/VaultLocked; Partner tab intact.
  `accelerometer_rotation=0` verified after the injected input (`scripts/rotation-guard.sh`).
  The phone already ran v55 at publication, so the first live in-app transfer of a newer
  release under the protection VPN remains unexercised (ADR #321 limit 1) — Arsene's handset
  (v54) updating in-app would be the first live transfer.
- **Restricted settings after a self-update (the 2026-11-18 block, resolved on the X6532
  2026-11-27).** After the in-app replacement the accessibility service was off
  (`enabled_accessibility_services` null, `accessibility_enabled` 0) and switching it on hit
  "Restricted setting — For your security, this setting is currently unavailable";
  `appops get … ACCESS_RESTRICTED_SETTINGS` read `ignore` (my rejected tap 18 s prior).
  Writing the settings value from adb is silently reverted on XOS; `appops set … allow`
  then the in-app "Re-enable" → system Accessibility → toggle → Allow restored it:
  `Enabled services: {com.example.myexodus/…BlockerAccessibilityService}`, Home chip
  "Protecting". The ⋮ "Allow restricted settings" item in App Info is the owner-facing
  equivalent of the appop write.
- **Restricted-settings complaint follow-up (2026-12-18, Arsene + Alpha — investigation
  concluded; no new code).** Both testers' builds already carry the `PACKAGE_SOURCE_OTHER`
  fix: Arsene 1.1.65/1.1.67 (SM-A135F, Android 34), Alpha 1.1.68/1.1.70 (SM-A546E,
  Android 36) — the fix first shipped in v64/1.1.62 (commit c43ccb0), so the complaint is
  not an old-version gap. The re-restriction they hit is the manual Drive sideload
  (`LOCAL_FILE`/`DOWNLOADED_FILE` install source), which Android 13/14 AOSP re-restricts on
  every install; an in-app update declares `PACKAGE_SOURCE_OTHER` and preserves the allow
  (proof: the v65 → v66 X6532 leg at item 3 above, 2026-12-12). Next in-app update should
  not re-restrict; if a tester is still blocked, check the build's `installerPackageName`
  (Install source) rather than the version. Watch item: CVE-2026-58836 (fixed 2026-11-01
  SPL) and the Android 15/16 Enhanced Confirmation Mode path — `PACKAGE_SOURCE_OTHER` stays.
  BLOCKED: no device-side re-proof on Arsene's/Alpha's handsets (not in hand).
- **Direct-APK re-restriction recurrence (2026-12-29, Arsene — investigation concluded; no new
  code).** After the v94 stale-attempt dead-end (ADR #380) the owner sent Arsene the v94 APK
  directly; the manual install (LOCAL_FILE/DOWNLOADED_FILE session source) left the
  accessibility grant read off: `permissions a11y_update_swap_waived` 18:43:37.833Z, the
  waiver-held start snapshot 18:43:50Z (seq 1161), then the first sample after the 60 s
  window 18:44:43Z (seq 1162) went out with ACCESSIBILITY missing → DEGRADED → owner phone
  `gap_raised_accessibility` + "Accessibility is off, so app blocks start late". The waiver
  held exactly its 60 s; the service did not re-bind inside it (the owner's own X6532
  `install -r` the same day re-bound in the same second: 16:31:10Z
  `a11y_update_swap_waived` + `blocking a11y_connected`). The in-app path is unaffected
  (`PACKAGE_SOURCE_OTHER`, §7 and the 2026-12-18 bullet above). A MONITORING_UPDATE at
  18:59:11Z (seq 1163) — before the 19:44:43Z hourly due — is consistent with a restore or a
  process-restart force; the payload is E2EE and Arsene telemetry stopped 18:44:12Z, so
  recovery is not read off the server. Full record: `owner-issues-2026-12-29.md`.
- **Alpha in-app installer abort trace (2026-12-22 — investigation concluded; no app-side
  defect; the fast-abort cause is not determinable from the evidence held).** Sources: his
  support reports (12-18, 12-19, 12-21), the ledger rows they contain, the app's installer
  code, and stock AOSP `PackageManager` status producers. Evidence: (a) the app cannot abort
  a session — `cancelAttempt()` is called only from the user Cancel tap, the abandon-in-finally
  path runs only when `!committed` (`UpdateInstaller.kt`), and after `install_committed` the
  app makes no network call; (b) stock AOSP cannot auto-abort in 0.27–0.35 s — status 3
  (`STATUS_FAILURE_ABORTED`) producers are `INSTALL_FAILED_VERIFICATION_FAILURE` /
  `VERIFICATION_TIMEOUT` / `ABORTED`, verification timeout defaults are ≥ 10 s and default
  ALLOW, and the commit proves `canRequestPackageInstalls()` true; (c) the 12-14 and 12-18
  attempts ended `inst=3` 0.22–0.35 s after commit, while 12-15 08:01 (33.4 s) was followed
  by a success at 08:09:10 (40.2 s); (d) `EXTRA_STATUS_MESSAGE` capture shipped in
  v74/1.1.72 (commit 4544d92) — the 12-18 23:54:48 `install_status (seq:48_ver:76_3)` row
  carries no message, but the build that wrote it is unproven (the offer was v76, so the
  writing build was < 76; pre-v74 builds have no capture), so absence of a message does not
  prove the system sent none; (e) 12-18 23:55:14 `install_status (seq:48_ver:76_-1)` =
  `STATUS_PENDING_USER_ACTION` — the system prompt appeared on that retry, no success row
  followed; (f) 12-21 21:42:30 `install_committed (seq:52_ver:81)` → 21:43:23 `inst=0`
  `INSTALL_SUCCEEDED: Session installed` (53 s, no prompt row, matching the X6532's own
  in-app successes at 51 s / 58 s) — the same code path installs on this phone. The 12-19
  09:51 report header read 1.1.74 (76) from an owner-sent file link (manual install), not
  the in-app updater. Verdict: no app-side installer defect; the fast aborts remain
  system-side, cause unknown with the evidence held — no root cause is claimed.

**BLOCKED (owner-gated or hardware):**

- Installer-session `fsync` with a real `openWrite` stream, duplicate and stale status intents,
  fresh pre-commit `HALT`, and protection allow-window expiry are proven on the emulator; the
  physical-device equivalents need targeted fault injection. The release-signed N to N+1
  replacement itself is now proven on physical hardware (2026-11-14).
- Android 13+ restricted-settings re-enable behavior after a self-update: the in-app update
  ran on hardware and the app flagged "Protection needs to be turned back on after this
  update". The 2026-11-18 in-app replacement left `ACCESS_RESTRICTED_SETTINGS` at `ignore`
  on the X6532C (`installerPackageName=com.example.myexodus`) — the one state in which App
  Info shows the ⋮ "Allow restricted settings" item — and the owner confirms the ⋮ is now
  visible on both phones. The X6532 side is resolved (2026-11-27): after the v52 in-app
  replacement the same `ignore` state blocked the toggle; `appops set` to `allow`, then the
  in-app Re-enable path, bound the service (see the v52 device leg above). The X6532C has
  not repeated the re-grant since; no accessibility-on evidence follows for that phone.
- 5 to 25 to 100 percent cohort progression has not been rehearsed on the live repository.
  Policy 9 goes straight to 100 percent for the two-tester base; GitHub immutable-release
  settings and the public `latest` mapping are configured and verified.
- Developer verification console registration (full-distribution path) is not done.

None of the blocked items is reported as passed.
