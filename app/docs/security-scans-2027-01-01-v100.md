# Security scans and final gates — 2027-01-01 (v100/1.1.98 partner phone-status wording wrap)

Final-wrap ledger for the v100/1.1.98 batch (ADR #387): partner phone-status wording in the
availability notice + "Their phone" page, and the availability channel id bump
`availability_alerts_v2` → `availability_alerts_v3` (v1/v2 deleted at startup). Every tool
ran against this working tree on 2027-01-01 (EAT). Tool versions unchanged: Trivy 0.77.0,
Opengrep 2.2.0, Gitleaks 8.30.1. SonarQube was **not** re-run (2026-12-05 scan stands as
baseline).

## Opengrep (SAST)

- `opengrep scan --config scripts/myexodus-opengrep-rules.yml --timeout 0 .` — 7 rules,
  **677 files, 0 findings**; no new source files this change (edits to tracked files only).

## Gitleaks (secrets)

- **Raw worktree:** `gitleaks dir . --redact -v` — **2 flags, both the gitignored
  `functions/.env.*`** production env files; identical to the 2026-12-29/30/31 and v99
  baseline (deliberately NOT allowlisted).
- **History:** `gitleaks git . --redact -v` — 362 commits, **0 leaks**.

## Trivy (dependencies)

- **App** — `trivy fs --scanners vuln --severity HIGH,CRITICAL app/gradle.lockfile`:
  **47 findings (43 HIGH, 4 CRITICAL)** — baseline identical to 2026-12-29/30/31 and v99
  (no dependency change; accepted-risk posture unchanged, see `security-scans-2026-12-29.md`).
  Env: `TRIVY_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-db`,
  `TRIVY_JAVA_DB_REPOSITORY=ghcr.io/aquasecurity/trivy-java-db`,
  `DOCKER_CONFIG=/tmp/trivy-dockercfg`; one target per invocation, sequential.
- **Functions** — `functions/package-lock.json`: **0 HIGH/CRITICAL**.
- **Extension** — `browser-extension/package-lock.json`: **0 HIGH/CRITICAL**.

## Cloudflare security-audit skill — diff review (owner directive 2027-01-01)

- `diff-review/build-packet.cjs --base 0e234d9 --head WORKTREE` (base = the v99 publish
  commit) → packet 71,016 B, 21 changed files; full-diff review covers the 4 code/resource
  files (`PartnerNotifications.kt` +6-3, `CategoryReportsView.kt` +4-4,
  `PartnerScreen.kt` +12-12, `strings.xml` +47-35), docs/tests listed without diff.
  Coverage complete (missing_files 0, missing_lines 0).
- Reviewer verdict: **findings []** — the change is user-facing copy and code comments plus
  a notification-channel id bump with `deleteNotificationChannel` of the two old constant
  ids; no attacker-controlled input introduced; channel ids are compile-time constants;
  `NotificationManager` affects only this app's own package; string format placeholders
  unchanged. Assumed attacker: another installed app on the same device (no changed surface
  reachable from it). No threat-model file exists in the repo (noted by the reviewer).
- `diff-review/gate.cjs --input review-output.txt --meta review-meta.json`:
  **0 findings, 0 blocking (fail on high, confidence medium) — exit 0**. Comment saved at
  `/tmp/security-audit-v100/review-comment.md`.

## JVM unit suite

- `./gradlew :app:testDebugUnitTest` — **BUILD SUCCESSFUL in 4m 41s**;
  **3,327 tests / 0 failures / 0 errors / 0 skipped** (344 classes; result XML aggregate;
  includes the renamed `PartnerNotificationsTest.ensureAvailabilityAlertsChannel_isHigh_
  vibrates_andRetiresV1AndV2` — seeds v1+v2, asserts HIGH, vibration, the "MyExodus partner
  phone status" label, and both legacy ids deleted).

## Android lint (ADR #208, run ALONE)

- `./gradlew :app:lintDebug` — **BUILD SUCCESSFUL in 13m 24s**;
  `app/build/reports/lint-results-debug.txt`: **"No issues found."** — 0 errors / 0
  warnings / 0 hints. Run alone (no tests in the same Gradle invocation).

## Scope of scan coverage

- Changed files this session: `app/build.gradle.kts` (versionCode 100 / versionName
  1.1.98), `app/src/main/res/values/strings.xml`, `PartnerNotifications.kt`,
  `PartnerScreen.kt`, `CategoryReportsView.kt`, tests (`PartnerNotificationsTest.kt`,
  `PartnerDmsInstrumentedTest.kt` comment), docs (ADR #387, build docs, system tour,
  `partner-notification-scenarios.md`, `owner-issues-2027-01-01.md`).
- `functions/` sources unchanged this session — its 2026-12-31 suite (335/335; Firestore
  emulator 38 pass) stands; not re-run. `browser-extension/` unchanged (unit 322/322).

## Build and publish (v100/1.1.98)

- `./gradlew :app:assembleRelease -Pmyexodus.updateRepository=Musila-ke/MyExodus-Releases`
  — BUILD SUCCESSFUL 5m 15s; `app-release.apk` **56,110,054 B**, SHA-256
  `82b56a0062380513357217838c43939cc74a29a1fa7173f7c8f67eb49a6e1b5b`; aapt2 badging
  versionCode 100, versionName 1.1.98, compileSdk 37, minSdk 26, targetSdk 36; apksigner
  verify exit 0.
- Sign: `RELEASE_REPOSITORY=Musila-ke/MyExodus-Releases scripts/update-manifest-sign.sh
  offer <apk> 100 1.1.98 72 100 /tmp/v100-release-notes.txt` — envelope
  `update-manifest.json` 1,270 B, SHA-256
  `f7df89a8ab1bd7ba9c254cf225a7db245d87705ce3a9a81bb8e1fe4314c2d8c0`; payload
  policySequence 72, mode OFFER, cohortSalt `f1eb1305d5bf3fea471735fd6d39b7d5`, rollout 100,
  issuedAtEpochSeconds 1798806266; publisher state `{highestPolicySequence: 72,
  highestVersionCode: 100}`.
- `artifact-v100` (immutable prerelease, `app-release.apk` 56,110,054 B) +
  `policy-000072` (immutable latest, `update-manifest.json` + 4 dataset assets re-attached
  byte-identical from policy-000071: `dataset-root.json` 2,187 B `fd6ae602…`,
  `dataset-snapshot.json` 551 B `abe622c0…`, `dataset-targets.json` 1,115 B `c7253a3b…`,
  `dataset-timestamp.json` 555 B `aead84ca…`).
- Anonymous verify: `/releases/latest/download/update-manifest.json` → 302 to
  policy-000072, byte-identical to local envelope; decode: sequence 72, OFFER 100/1.1.98,
  rollout 100, minSdk 26, targetSdk 36; anonymous `artifact-v100` download 56,110,054 B
  SHA-256 `82b56a00…9b5b`; all four dataset assets download byte-identical.

## X6532 device leg (pre-publish, on the exact artifact)

- Pre-state v99/1.1.97 with the live channel `availability_alerts_v2` ("MyExodus partner
  check-ins"). `install -r` the v100 APK (lastUpdateTime 2027-01-01 15:08 EAT) → after
  first launch: **v2 deleted** (`mDeleted=true`, mDeletedTimeMs 1798805410293), **v3 live**
  `availability_alerts_v3` `mName=MyExodus partner phone status` `mImportance=4`
  `mVibrationEnabled=true`, v1 deleted → existing-install label migration PROVEN.
- Crafted production-shape data-only FCM push (`PARTNER_AVAILABILITY`, noticeType
  RECOVERY; sent via FCM v1 for the owner's registered token, message
  `projects/myexodus-53804/messages/0:1798805424499487%53a6dfe3f70dbe1a`) → NotificationRecord
  id=-699997396 tag `partner:availability:WRtLq…_aE9Ai9k6…` channel
  `availability_alerts_v3` importance=4, extras title **"Partner phone status"**, text
  **"Ceo Arsene’s phone is reporting to the server again."**, generic lockscreen public
  version present; logcat `01-01 15:10:24.336 … MyExodusPush: availability notice —
  RECOVERY`.
- UI copy on device: post-update dialog "MyExodus is now on version 1.1.98"; Partner hub
  "Website blocking | On | The phone’s last report says website blocking is on." and
  "Their phone | Reporting"; "Their phone" page (dump saved at
  `/tmp/v100-evidence/their-phone-page-ui.xml`, screencap `their-phone-page.png`):
  "Phone status | Reporting | Their phone reported to the server recently." / "Last report:
  within the hour" / intro "…Phone status shows whether the app is still reaching the
  server." / "Protection checks | Active | Their phone is checking apps and websites now."
- Protection state on the phone at leg end: FGS tick `tick 20: usage=true authority=FULL
  degradation=null` 15:15:31, tick 60 same 15:16:31; appops USAGE +
  SYSTEM_ALERT_WINDOW + ACTIVATE_VPN allow; heartbeat `MyExodusProtectionHeartbeat:
  heartbeat state=ACTIVE cause=null accepted=true` 15:17:27; a11y bound; tun0 up;
  notification 1001 "Protection active". Home chip: uiautomator dumps read "Limited"
  transiently right after the install relaunch (readiness read right after process start);
  FGS ticks + appops show authority=FULL and the owner confirmed the chip reads
  **"Protecting"**. (v99 ledger records the same uiautomator dump-trap; screencap/owner
  confirmation authoritative.)
- No "protection stopped" notification in the tray at any point (only 1001 protection
  status + the availability notice).

## Clean-install leg (API 37 AVD, 2027-01-01, post-publish follow-up)

The X6532 holds the owner's live install (`install -r` only — never uninstalled), so the
clean-install path ran on the disposable `MyExodus_API37` AVD (`emulator-5554`) with the
exact v100 artifact (`/tmp/v100-release/app-release.apk`, sha256 `82b56a00…9b5b`, the same
bytes as `artifact-v100`): previous copy (v97/1.1.95) uninstalled → fresh `adb install` →
`firstInstallTime == lastUpdateTime` 2027-01-01 15:38:52 EAT, versionCode 100 /
versionName 1.1.98 → first launch → `MainActivity` topResumedActivity, no crash in the
crash buffer. `dumpsys notification --noredact`: exactly one availability channel —
`NotificationChannel{mId='availability_alerts_v3', mName=MyExodus partner phone status,
mImportance=4, mVibrationEnabled=true, mDeleted=false}`; **zero**
`availability_alerts_v1`/`_v2` references (a fresh state never had them; the startup
deletions are no-ops). Clean-install channel state proven alongside the X6532 upgrade leg.

## Post-publish check (owner request): false "protection is down" notification audit

Owner asked (2027-01-01 ~15:20 EAT) whether a false "protection is down" notice reached the
partner. Checked production Firestore (`dms_notification_outbox`, `partnerDeviceLiveness`,
pairing doc, `config/features`):

- **0 ENFORCEMENT_DEGRADED notices ever SENT to the partner** (`aE9Ai9k6…`): all 265 such
  rows for the owner's phone (old install `1c0db12d…`) are SUPPRESSED; the current install
  (`elH36jD…`) has zero enforcement rows. A global query for ENFORCEMENT_DEGRADED with
  status in {SENT, DISPATCHING, PENDING} returned 4 rows — none addressed to the partner
  (3 other users; 1 addressed to the owner about the partner's device — see below).
- What the partner actually received (recipient_uid = partner, status SENT): 12 rows, all
  AVAILABILITY_6H / RECOVERY phone-status notices (6 + 6): today one AVAILABILITY_6H at
  08:35 EAT and one RECOVERY at 10:36 EAT — the six-hour silence + return notices, not
  "protection is down".
- Owner's device liveness (`partnerDeviceLiveness/WRtLqZ96…:1c0db12d…`): enforcementState
  **HEALTHY** (accessibility true, vpn true; observed 15:15:03 EAT 2027-01-01).
- One ENFORCEMENT_DEGRADED row addressed **to the owner** (about the partner's device
  `aE9Ai9k6…:60690478…`) was created PENDING at 15:20:38 EAT (partner reported degraded for
  ~24 s, HEALTHY again 15:21:01) — the 5-minute worker **SUPPRESSED it at 12:25:01 UTC**
  with `suppressed_reason = MONITORING_PAUSED` (`config/features
  device_liveness_alerts_v1_enabled = false`; the partner liveness row reads
  MONITORING_UNAVAILABLE). Never dispatched.

## Code review (self-review of the change)

- Copy-only change: `PartnerNotifications.notifyAvailabilityNotice` renders the same
  R.string ids with new text; `ensureAvailabilityAlertsChannel` creates `_v3` (create-only,
  HIGH, vibration) then deletes `_v1`/`_v2` — no duplicate settings entry; wire unchanged
  (data-only push `{v, type: PARTNER_AVAILABILITY, pairId, noticeType}`); tap routing,
  tag/id, name-on-unlock and generic lockscreen public version unchanged. "Their phone"
  state strings map the same `CHECKING_IN`/`NOT_CHECKING_IN` states to "Reporting"/"Not
  reporting"; resource names keep the `checkin` vocabulary (wire unchanged). Personal
  Accountability Check-in / nudge strings untouched. Placeholders (%1$s) unchanged in all
  edited strings.
- Cloudflare security-audit diff review: 0 findings (see above).

## Plan-fidelity sweep (every plan in app/plans/)

- No plan file was advanced by this batch: ADR #387 is an owner-report copy fix, not a plan
  step. Untracked plan files in `app/plans/` (10) are pre-existing owner material, not part
  of this change and not staged.

## Cleanup

- Version bump was applied once, after all source changes (owner rule: bump last).
- Temporary evidence kept outside the repo (`/tmp/v100-evidence/`, `/tmp/v100-release/`,
  `/tmp/security-audit-v100/`); nothing staged from `/tmp`.
- Untracked `app/plans/*.md` deliberately not staged.
