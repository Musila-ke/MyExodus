# Security scans and final gates — 2027-01-02 (v103: ADR #396 VPN DNS socket rebind, ADR #397 push_registration failure latch)

Final-wrap ledger for the 2027-01-02 daytime session on top of the published v102/1.1.100
(base commit 81e336f): ADR #396 (VPN upstream DNS sockets rebound on network change — a
ConnectivityManager callback for INTERNET+NOT_VPN plus one self-heal rebind per exhaustion
episode; owner report: all-app DNS outage after a Wi-Fi switch), ADR #397 (`push_registration`
failure rows flip-guarded per distinct detail — the outage wrote 26 identical rows in its
first hour). Every tool ran against the final working tree on 2027-01-02 (EAT). Tool
versions unchanged: Trivy 0.77.0, Opengrep 2.2.0, Gitleaks 8.30.1. SonarQube was **not**
re-run (2026-12-05 scan stands as baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **677 files, 0 findings**.

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` — **2 flags, both the gitignored
  `functions/.env.*`** production env files (identical to the 2026-12-29 → v102 baseline;
  deliberately NOT allowlisted).
- **History:** `gitleaks git . --redact -v` — **372 commits, 0 leaks**.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29 → 2027-01-02
  v102 (no dependency change). Env: `TRIVY_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-db`,
  `TRIVY_JAVA_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-java-db`,
  `DOCKER_CONFIG=/tmp/trivy-dockercfg`; one target per invocation, sequential.
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## Cloudflare security-audit skill — diff review (base 81e336f → WORKTREE)

- `diff-review/build-packet.cjs --base 81e336f --head WORKTREE` → **16 changed files, both
  production files diffed full in the packet** (`DnsSinkholeVpnService.kt` +92 −4,
  `PushInstallationRegistrar.kt` +21 −3); the rest are docs/tests/untracked plan files.
  Coverage complete (no threat-model file exists in the repo).
- Reviewer verdict: **findings []** — ADR #396 rebind creates sockets with the same
  `DatagramSocket().also { protect(it) }` pattern as the startup sockets, the
  NetworkCallback is registered only with INTERNET+NOT_VPN, triggers are closed tokens
  (`network`|`exhausted`), and the stopAll/register handshake releases the callback on
  either interleaving. ADR #397 latches only suppress repeated identical diagnostics ledger
  rows; no control path changes. Assumed attacker set: another installed app on the same
  device and a paired partner account — nothing in the change gives either a new
  capability.
- `diff-review/gate.cjs`: **0 findings, 0 blocking — exit 0**. Artifacts:
  `/tmp/diffreview-v103/` (review-packet.md, review-meta.json, review-output.txt,
  review-result.json, review-comment.md).

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 8m 40s**;
  **3,345 tests / 0 failures / 0 errors** (345 classes; result XML aggregate). Up from
  v102's 3,343: `DnsSocketRebindTest.receiveLoopSurvivesOnlyWhenARebindSwappedTheSocket`
  (new class) and
  `PushInstallationRegistrarTest.register_repeatedIdenticalFailure_emitsOncePerEpisode`.

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 16m 8s**;
  `app/build/reports/lint-results-debug.txt`: **"No issues found."** — 0 errors / 0
  warnings / 0 hints. Run alone (no tests in the same Gradle invocation).

## X6532 device leg — final v103 artifact (pre-publish)

- Build: `./gradlew :app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
  — `app-release.apk` **56,146,314 B**, SHA-256
  `48543337771a8903a96009ea80377839387af5080a37296ec5a349ee1ea67191`
  (versionCode 103 / versionName 1.1.101). This exact artifact is the one signed and
  published.
- `install -r` on 192.168.0.106:5555 at 2027-01-02 12:50:18 → Success; data kept
  (firstInstallTime 2026-11-15 preserved), versionCode 103 / versionName 1.1.101.
- Pre-install baseline on the old build: `ping example.com` → unknown host (the outage,
  exactly as the owner reported it); support report showed the failure flood.
- **ADR #396 on device — auto-restart path:** 12:50:35 `vpn: start` → 12:50:37
  `degraded` (DNS_LOOP_DOWN) → **`dns_sockets_rebound (network)` 12:50:37** → `active`
  12:50:37 → 12:50:41 `safesearch_on` (udp53_only).
- **ADR #396 on device — owner-requested Wi-Fi off/on toggle:** wifi off ~12:56:5x →
  12:57:11 `dns_upstream_exhausted (v4)` → `degraded` (DNS_UPSTREAM_UNREACHABLE) →
  **`dns_sockets_rebound (exhausted)`**; wifi on ~12:57:35 → **`dns_sockets_rebound
  (network)` 12:57:49** → `active` 12:58:19. Hostnames resolved after the cycle.
- **ADR #396 on device — 3-cycle stress (off 5 s / on 10 s):** 13:00:00 exhausted →
  degraded → rebound (exhausted) — **one** exhausted rebound (episode latch held);
  13:00:04 / 13:00:27 / 13:00:50 `dns_sockets_rebound (network)` — one per reconnection;
  13:01:26 `active`. Hostnames resolved after every cycle (example.com 172.66.147.243,
  google.com 142.251.38.14, github.com 20.87.245.0, wikipedia.org 185.15.58.224).
- **ADR #396 on device — subnet flip:** the phone's Wi-Fi moved between subnets during
  the session (192.168.100.16 → 192.168.0.106, extender → main router) and DNS kept
  resolving with zero exhaustion rows.
- **ADR #397 on device:** exactly one `partner: push_registration (ok_eligible)` row at
  12:50:53 after install — no repeat per sync pass (pre-install: 26 failure rows in the
  outage's first hour).
- 12:51:07 `update: check_ok` (seq:75_OFFER_ver:102) — correct pre-publish; 12:53:36
  `safesearch_hit`; 12:54:00 `flow_relay_reset`.
- Zero crashes: `logcat -b crash` empty.
- Rotation guard: `scripts/rotation-guard.sh 12637704AA018447` →
  `accelerometer_rotation=0 user_rotation=0`; `/sdcard/ui.xml` removed after the support
  report pulls.

## Code review (self-review of the change)

- ADR #396: `rebindDnsSockets` is `@Synchronized`, swaps volatile refs then closes the old
  sockets, invalidates `networkDnsCache`, and catches `Exception` (the callback thread must
  not crash the process — same broad-catch posture as `startSinkhole`); ledger rows carry
  closed-token triggers only. `dnsReceiveLoop(isV6)` re-reads the volatile socket ref per
  iteration and continues only when the failed socket was swapped out
  (`dnsReceiveLoopContinues(running, failed, current) = running && current != null &&
  failed !== current`); no loop-alive flag flips during a swap (no DEGRADED flap, no
  partner noise). The exhaustion-trip rebind fires once per outage episode (`!wasDown &&
  tripped`), re-armed only after an accepted answer. Callback unregistered in `stopAll`
  with a stop-race check.
- ADR #397: `@Volatile lastFailureDetail`; `emitFailed(detail)` and `emitSideFailed(detail)`
  (`recipient_resolve_failed`, `recipient_write_failed`, `legacy_cleanup_failed`) emit
  only when the detail differs from the last emitted failure detail; ok-row emission
  (first success, eligibility flip, recovery) clears the latch; a different detail opens
  a new episode row.
- Cloudflare security diff review: 0 findings (see above). No findings to fix.

## Plan-fidelity sweep (every plan in app/plans/)

- No plan file was advanced by this session: ADR #396/#397 are owner-directive fixes, not
  plan steps. Untracked plan files in `app/plans/` (10) are pre-existing owner material,
  not part of this change and not staged.

## Cleanup

- Version bump: versionCode 103 / versionName 1.1.101 in `app/build.gradle.kts` (single
  bump after all work).
- Temporary evidence kept outside the repo (`/tmp/diffreview-v103/`,
  `/tmp/x6532_v103_support_report*.txt`, `/tmp/ui_v103*.xml`); nothing staged from /tmp.
- Untracked `app/plans/*.md` deliberately not staged.
- Rotation guard re-run after the last injected input (0/0).
