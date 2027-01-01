# Security scans and final gates — 2027-01-01 (VPN relay root-cause fix wrap, v99/1.1.97)

Final-wrap ledger for the 2027-01-01 VPN connectivity fix (ADR #386): per-flow
`OutboundQueue` + `UpstreamWriter` off the TUN pump, RST on relay-side teardown
(`flow_swept` / `flow_relay_reset` / `flow_write_reset`), RFC 793 unknown-flow RST
(`flow_unknown_rst`), FIN at stream head only. Every tool ran against this working tree on
2027-01-01 ~12:00–14:20 EAT. Tool versions unchanged: Trivy 0.77.0, Opengrep 2.2.0,
Gitleaks 8.30.1. SonarQube was **not** re-run (2026-12-05 scan stands as baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **677 files, 0 findings**; 34 files partially analyzed, 3 dirs skipped (known
  Kotlin-parser limitation). New files `OutboundQueue.kt` / `OutboundQueueTest.kt` were
  `git add`-ed first (opengrep scans git-tracked files only) and are covered.

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` (56.37 MB scanned) — **2 flags, both
  `functions/.env.myexodus-53804`** (the gitignored local production env file; deliberately
  NOT allowlisted). Identical to the 2026-12-29/30/31 baseline.
- **History:** `gitleaks git . --redact -v` — 360 commits / 27.57 MB, **0 leaks**.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29/30/31 (no
  dependency change; accepted-risk posture unchanged, see `security-scans-2026-12-29.md`).
  Env: `TRIVY_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-db`,
  `TRIVY_JAVA_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-java-db`,
  `DOCKER_CONFIG=/tmp/trivy-dockercfg`; one target per invocation, sequential.
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 11m 18s**;
  **3,327 tests / 0 failures / 0 errors / 0 skipped** (result XML aggregate; last wrap
  3,323/343 + 4 new `OutboundQueueTest`: capacity+FIFO order, FIN after queued chunks then
  refuses more, close wakes and refuses offers, cross-thread take wake).

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 13m 35s**;
  `app/build/reports/lint-results-debug.txt`: **"No issues found."** — 0 errors / 0
  warnings / 0 hints (`lint-results-debug.xml` has 0 `<issue>`). Run alone (no tests in the
  same Gradle invocation).

## Scope of scan coverage

- Changed files this session: `app/src/main/java/com/example/myexodus/vpn/DnsSinkholeVpnService.kt`,
  `app/src/main/java/com/example/myexodus/vpn/OutboundQueue.kt` (new),
  `app/src/test/java/com/example/myexodus/vpn/OutboundQueueTest.kt` (new),
  `app/build.gradle.kts` (versionCode 99 / versionName 1.1.97), docs.
- `functions/` and `browser-extension/` sources unchanged this session — their 2026-12-31
  suites (functions 335/335; extension unit 322/322; Firestore emulator 38 pass;
  typecheck; lint) stand; not re-run.

## Build and publish (v99/1.1.97)

- `./gradlew :app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
  — BUILD SUCCESSFUL 6m 28s; `app-release.apk` **56,109,894 B**, SHA-256
  `fefcb0a0a82498dad1ccf23398e11c71391c12266c76786e620d471c4c647409`; badging versionCode
  99, versionName 1.1.97, minSdk 26, targetSdk 36.
- Sign: `RELEASE_REPOSITORY=Musila-ke/MyExodus-Releases scripts/update-manifest-sign.sh
  offer <apk> 99 1.1.97 71 100 /tmp/v99-release-notes.txt` — envelope
  `update-manifest.json` 1,234 B, SHA-256
  `54f1b76dee2a726302d0fb9b0f27f6d8ef1ddb5eb91c767eaf381daf2b40c01b`; publisher state
  `{highestPolicySequence: 71, highestVersionCode: 99}`.
- `artifact-v99` (prerelease, `app-release.apk` 56,109,894 B) + `policy-000071` (latest,
  `update-manifest.json` + 4 dataset assets byte-identical from policy-000070: root 2,187 B
  `fd6ae602…`, snapshot 551 B `abe622c0…`, targets 1,115 B `c7253a3b…`, timestamp 555 B
  `aead84ca…`).
- Anonymous verify: `/releases/latest/download/update-manifest.json` → 302 to
  policy-000071, byte-identical hash; anonymous APK 56,109,894 B hash match; dataset assets
  byte-identical.

## X6532 device leg (pre-publish, on the exact artifact)

- install -r v99/1.1.97 (lastUpdateTime 2027-01-01 14:10:36 EAT); update dialog 1.1.97;
  tun0 up `192.0.2.1/32` + `fd00:14:14::1/128`; control probe HELLO_BEFORE_VPN_OK (Mac
  14:11:02).
- **D1 proof (14:11:12–36):** during a stalled flood to a never-read Mac listener (:7789),
  `ping example.com` resolved (172.66.147.243) and a fresh connection to :7790 completed
  (`NCPROBE_EXIT=0`; Mac line HELLO_DURING_FLOOD 14:11:36). Pre-fix both timed out (exit
  124, no ACCEPT). `/proc/net/tcp` 14:11:46: both sockets ESTABLISHED.
- **D2 proof:** idle flow started 14:11:12 (sleep 450 → LATE_450S): poll 14:15:36–14:16:37
  = 2 sockets, from 14:16:47 = 0; `d1_flood.log` `nc: xwrite: Connection reset by peer` /
  `FLOOD_EXIT=1 AT=14:16:47`; Mac `[14:16:47] port=7788 EOF/close`, no LATE_450S ever
  received; `d2_idle.log` BANNER / `IDLE_EXIT=0 AT=14:18:42`.
- **Telemetry (Firestore `telemetryEvents`, vc99/1.1.97, X6532):** `vpn flow_swept` ×2 at
  14:16:47 (atMs 1798802207175 / 1798802207205); `vpn flow_unknown_rst` ×11 between
  14:10:58–14:18:19; `vpn active` 14:10:47 and 14:19:04; `vpn degraded DNS_LOOP_DOWN`
  14:10:47/14:19:04; `dns_upstream_exhausted v4` 13:13:19; safesearch_hit 13:23:17/33;
  `permissions lost_a11y` + `accessibility cause_off` at 14:11:46 (install -r quirk).
- **Post-leg protection restore:** a11y re-bound via dummy→real cycle
  (`accessibility_enabled=1`, `enabled_accessibility_services` =
  `com.example.myexodus/com.example.myexodus.blocking.BlockerAccessibilityService`,
  `dumpsys accessibility` Bound services shows "MyExodus blocker"); Home banner "Protection
  is paused" → Re-enable tapped → logcat `protection APP_STOPPED -> OK (authority=FULL
  cause=path_a oem=INFINIX api=34)` 14:26:29, `re-enable requirement cleared`; tick
  `usage=true authority=FULL degradation=null` 14:26:53; notification 1002 cancelled;
  Home chip screencap-verified **"Protecting"** (uiautomator dump showed stale "Limited" —
  the known dump-trap, screencap is authoritative); EnforcementForegroundService
  `isForeground=true`; `settings get secure enabled_accessibility_services` set.
- `scripts/rotation-guard.sh 192.168.0.106:5555` — clean (`accelerometer_rotation=0`).

## Code review (self-review of the fix)

- `OutboundQueue`: lock-guarded synchronized on private `lock`; `offer` copies the range
  (`copyOfRange`), checks closed/finQueued/capacity before mutation; `take` waits only when
  empty && !closed && !finQueued; FIN is a single token after payload (queued bytes drained
  first); close drops queued bytes and wakes consumer. Matches `OutboundQueueTest` 4/4.
- `UpstreamWriter`: one per flow, drains queue → socket output; FIN → `shutdownOutput()`
  after drain; IOException → `resetFlow(flow, "flow_write_reset", class)` only when
  `running && !flow.closed`. Writer created before `connected.set(true)` in `connectUpstream`.
- Pump path: only `offer` (non-blocking); refused chunk → no ACK → device retransmits;
  FIN accepted only at stream head (`compareUnsigned(seq + payloadLength, ackToDevice) ==
  0`); `offerFin()` failure → teardown.
- `resetFlow`: guards `closed.get()` before RST; RST + teardown + diagnostics row; both
  relay-loop and sweep call it — double call benign (`closed` CAS in teardown prevents
  double teardown; RST re-sent at worst duplicate, diagnostics row at most twice).
- Unknown-flow RST: RFC 793 §3.2 — ACK → RST-only seq=tcp.ack ack=0; otherwise RST|ACK
  seq=0 ack=seq+segLen (`buildTcpSegment` defaults ackFlag=false → ACK branch is RST-only);
  `onRstNudge(written)`; diagnostics only when written.
- `teardown`: `closed.getAndSet(true)` CAS → writer.close(), tap.onClosed(),
  socket.closeQuietly(), flows.remove; stopAll closes writers.
- No other callers of `teardown`/`resetFlow` left un-audited (`grep` over DnsSinkholeVpnService).

## Plan-fidelity sweep (every plan in app/plans/)

- Plans reference read (feature-plan vs code): `My Exodus Reliable Partner Event Delivery`,
  `My-Exodus-App-Lock`, `MyExodus Domain Intelligence and Accountability`,
  `content-level-image-gif-protection-engine`, `myexodus-desktop-browser-accountability`
  (+ owner-decisions, rev 2.1–2.3, safesearch addendum), plus the VPN/DNS plan docs in
  `app/docs/`.
- No plan requirement conflicts with this fix: the VPN plan / Domain-Intelligence plan
  describe the baseline sinkhole and DNS/TCP relay behavior — this change preserves the
  behavior and only fixes stalls/reset signaling (no requirement contradicted, nothing
  partially implemented, no duplication with shipped code). Untracked plan files in
  `app/plans/` left untouched (owner decision 2026-12-31 to record in ADR rather than edit
  plans).

## Cleanup

- Killed Mac repro server (`pid 9317`, `/tmp/relay_repro_server.py`);
  removed `/tmp/v99-anon.apk`, `/tmp/v99-policy-assets/`, `/tmp/home_check.png`, device
  `/data/local/tmp/d1_flood.log`, `/data/local/tmp/d2_idle.log`, `/data/local/tmp/ui*.xml`,
  `/data/local/tmp/home_check.png`; kept the scan-log artifacts under `/tmp/`.
