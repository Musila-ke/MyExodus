# Browser Extension Android Pairing and Policy Key (Step 7)

*Status 2026-12-28 — IMPLEMENTED (ADR #365). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 7, §8.5, §8.6, §8.9, §4.11, §8.13.*

This step implements the Android side of the browser-pairing protocol: the Android Keystore
policy-signing key lifecycle, proof-of-possession public-key registration, QR scan, the exact
eight-digit SAS calculation + comparison + explicit approval, the encrypted initial policy
envelope, the enrolled-browser list with revoke and pending unpair decisions, and key-epoch
recovery. It is unit-verified only — no physical X6532 leg yet (Step 15). The browser half of
pairing (poll → SAS recompute → pin) is built separately in ADR #370
(`app/docs/browser-extension-pairing-flow.md`); Step 8 (ADR #366,
`app/docs/browser-extension-policy-envelope.md`) adds the policy publisher and the browser
envelope verification module on top of this step's snapshot and envelope builders.

## 1. Files (created / changed in Step 7)

```text
app/src/main/java/com/example/myexodus/browser/
  BrowserAuthProvider.kt                  Firebase ID-token seam; guests and anonymous users → null
  api/BrowserApi.kt                       request/response models + BrowserApi interface (6 routes)
  api/BrowserApiClient.kt                 HttpURLConnection client: JCS bodies, strict error contract, strict schemas
  keystore/PolicyKeyBackend.kt            PolicyKeyBackend seam + AndroidKeystorePolicyKeyBackend (P-256, signing-only)
  keystore/PolicyKeyStore.kt              per-account key record (SharedPreferences) + ensureActive/rotate/markRegistered
  pairing/PairingQrPayload.kt             10-key QR payload parser + signing-key fingerprint
  pairing/PolicyKeyRegistration.kt        proof-of-possession signing message (mirrors VPS protocol.js)
  pairing/BrowserPairingRepository.kt     prepare/approve/pollSession/verifyApprovedSnapshot + key registration
  policy/PolicySnapshotBuilder.kt         local policy projection → PolicySnapshot (revision "1" at pairing, any revision after; renamed from InitialPolicySnapshotBuilder in Step 8)
  policy/PolicyEnvelopeBuilder.kt         per-device envelope: ephemeral ECDH → HKDF → AES-256-GCM
  devices/BrowserDevicesRepository.kt     device list (cursor paging), revoke, unpair decision
  notifications/BrowserDeviceNotifications.kt  new-device notification (channel browser_devices)
  di/BrowserModule.kt                     Hilt bindings
app/src/main/java/com/example/myexodus/ui/settings/
  BrowserProtectionPane.kt                pairing cards, device list, revoke confirm, unpair decision
  BrowserProtectionViewModel.kt           pairing state machine, polling loop, device actions
  BrowserQrScanner.kt                     CameraX preview + zxing QR decode
app/src/main/res/values/strings.xml       +107 browser_* strings
app/src/main/AndroidManifest.xml          + CAMERA permission, <uses-feature camera.any required="false">
app/build.gradle.kts, gradle/libs.versions.toml, app/gradle.lockfile
                                          CameraX 1.7.0 (core/camera2/lifecycle/view) + zxing core 3.6.0 (pure-Java decode)
MainActivity.kt, ui/AppShell.kt, ui/settings/SettingsScreen.kt
                                          Settings → Browser protection row + pane wiring
telemetry/DiagnosticsRecorder.kt          + DiagnosticArea.BROWSER("browser")
functions/telemetry-ingest-logic.js, functions/test/telemetry-ingest-logic.test.js
                                          AREAS + 'browser' (21 areas)
app/src/test/java/com/example/myexodus/browser/
  SoftwarePolicyKeyBackend.kt             JVM software key-pair backend for the tests
  api/BrowserApiClientTest.kt             15 tests (Step 8 adds the publish route)
  devices/BrowserDevicesRepositoryTest.kt 10 tests (Step 8 adds enrollment prune)
  keystore/PolicyKeyStoreTest.kt          5 tests
  pairing/BrowserPairingRepositoryTest.kt 11 tests (Step 8 adds recordCompletedEnrollment)
  pairing/PairingQrPayloadTest.kt         3 tests
  pairing/PolicyKeyRegistrationTest.kt    1 test
  policy/BrowserPolicyPublisherTest.kt    10 tests (Step 8, ADR #366)
```

## 2. Android policy key lifecycle (plan §8.5)

- `PolicyKeyBackend` is the hardware seam (`hasKey`, `ensureKey`, `publicPoint`, `signP1363`,
  `deleteKey`); `AndroidKeystorePolicyKeyBackend` generates a P-256 key pair in
  `AndroidKeyStore` with `PURPOSE_SIGN` only, `DIGEST_SHA256`, `setUserAuthenticationRequired(false)`
  — no export API exists on the backend. Signing is `SHA256withECDSA` through the default
  provider chain (no explicit provider name: XOS `AndroidKeyStoreBCWorkaround` breaks
  provider-name lookup, same reason as `AccountabilitySigner`), DER converted to the 64-byte
  P1363 form by `P1363.derToP1363`. The public point is derived locally from the Keystore
  certificate (`Ecdh.uncompressedPoint`).
- `PolicyKeyStore` keeps one `PolicyKeyRecord` per account (`keyId`, `policyEpoch`, `alias`,
  `accountUid`, `createdAtMs`, `registeredAtServerMs`) in SharedPreferences `browser_policy_key`
  under key `acct:<uid>`; the Keystore alias is `browser_policy_key_<policyEpoch>`. `keyId` is
  16 random bytes base64url; `policyEpoch` is a UUID. `active(uid)` returns null when the
  Keystore key is gone (reinstall / cleared keystore); `ensureActive` = active ?: rotate;
  `rotate` deletes the prior alias (best effort) and mints a fresh key ID + epoch with
  `registeredAtServerMs = null`; `markRegistered` persists the server timestamp. The plan's
  one-designated-installation rule is realized as one active key record per account.

## 3. Proof-of-possession key registration (plan §8.5, §4.11)

`PolicyKeyRegistration.signingMessage` = `MYEXODUS-ANDROID-POLICY-KEY-REGISTER-V1\n` + UTF-8
JCS bytes of `{accountUid, algorithm, keyId, policyEpoch, publicKey, requestId}` (algorithm
`ES256-P256`) — byte-for-byte identical to the VPS `keyRegisterSigningMessage` in
`functions/browser-extension/protocol.js` (pinned by a literal in `PolicyKeyRegistrationTest`).
`BrowserPairingRepository.register` signs that message with the Keystore key (P1363 →
base64url) and sends `POST /api/v1/android/browser-policy-key` with a UUID `requestId`.
Outcomes: success → `key_registered` (detail = server `status`: `registered` |
`already_registered`) and `markRegistered`; `REAUTH_REQUIRED` → `key_register_reauth_required`
→ `NeedsReauth`; `POLICY_KEY_CONFLICT` on the first attempt → `key_rotated` (detail
`conflict`) and one retry with a freshly rotated key ID + epoch (§8.5: never accept a
different public key under the existing epoch); a second conflict → `Failed("POLICY_KEY_CONFLICT")`;
signing failure → `key_register_failed` (detail `code:SIGN_FAILED`); any other API error →
`key_register_failed` (detail `code:<closed code>`).

## 4. QR payload and scanner (plan §4.11, §8.5, §8.13)

`PairingQrPayload.parse` requires the exact 10-key JSON object: `protocolVersion`
(`myexodus-browser-v1`), `sessionId` (base64url, 24 bytes), `pairingCapability` (32 bytes),
`serverNonce` (32 bytes), `deviceId` (lowercase UUID), `browserFamily` (`chromium` |
`firefox`), `browserLabel` (1–80 chars, no control characters), `browserEcdhPublicKey` and
`browserSigningPublicKey` (65-byte uncompressed P-256 points with an explicit on-curve
check), `expiresAtServerMs` (positive integer). Missing/unknown fields, non-canonical
base64url and malformed values → `CryptoFormatException`. `signingKeyFingerprintHex` is the
lowercase hex SHA-256 of the decoded signing public point (64 chars, shown chunked by 4).

`BrowserQrScanner` (CameraX `Preview` + `ImageAnalysis` with
`STRATEGY_KEEP_ONLY_LATEST`, `DEFAULT_BACK_CAMERA`, `PreviewView` `FILL_CENTER`) decodes with
the pure-Java zxing `MultiFormatReader` (`QR_CODE`, `TRY_HARDER`, `UTF-8`) from the Y-plane
luminance source — at most one decode attempt per second, one delivery, decode only on device.
`CAMERA` is a runtime permission: the inline card requests it; after a denial the action opens
the app's system settings page (`appInfoSettingsIntent` via `startExpectedExternal`). Camera
errors show an inline error line; nothing is uploaded or stored.

## 5. SAS calculation, comparison and approval (plan §8.5, §8.9, §8.13)

`BrowserPairingRepository.prepare(qrText, nowMs)`:

1. Parse the QR → `pairing_qr_rejected` (detail `invalid`) → `Rejected("qr_invalid")`;
   `qr.expiresAtServerMs <= nowMs` → `pairing_qr_rejected` (detail `expired`) →
   `Rejected("qr_expired")`.
2. `BrowserAuth.current()` null → `pairing_sign_in_required` → `Failed("NOT_SIGNED_IN")`.
3. `ensureActive(uid)` + register (§3); `NeedsReauth` → `pairing_reauth_required`.
4. Load the phone's local policy (`RoomBrowserPolicySource`: `ADULT`/`BETTING`/`SOCIAL`
   category toggles + enabled, unexpired `WEBSITE` rules sorted by `ruleId`; an unreadable
   store yields an empty policy) and build `PolicySnapshot` revision `"1"` via
   `PolicySnapshotBuilder` (expiry truncated to seconds, `allowList` empty).
5. Build the 13-field `SasTranscript` from the QR (`sessionId`, `serverNonce`, `deviceId`,
   `browserFamily`, both browser public keys), the account UID, the locally derived
   `androidPolicyKeyId` / `androidPolicyPublicKey` / `policyEpoch` and the initial policy
   revision + JCS SHA-256 digest. The VPS is never the source of the Android side's inputs.
6. `Sas.compute(transcript)` — `SHA-256(UTF8("MYEXODUS-PAIR-SAS-V1\n") || UTF8(JCS(transcript)))`,
   `digest[0..3]` unsigned big-endian mod 100,000,000 → 8 zero-padded digits.
7. `PolicyEnvelopeBuilder.build` — sign the JCS policy bytes with the Keystore key (64-byte
   P1363), fresh ephemeral P-256 ECDH key pair against the browser ECDH point, HKDF policy
   key, AES-256-GCM with 12-byte nonce and AAD = JCS(header), plaintext JCS
   `{policy, signature}`, cap 512 KiB → `{header, ciphertext}`. Failure →
   `pairing_envelope_failed` → `Failed("ENVELOPE_FAILED")`.
8. `PairingApprovalRequest` (`deviceId`, `androidPolicyKeyId`, `androidPolicyPublicKey`,
   `policyEpoch`, `sasConfirmed = true`, `initialPolicyEnvelope`, `initialPolicyDigest`,
   fixed UUID `requestId`) — held in memory with the transcript and SAS. `pairing_prepared`.

**Confirm card (`ConfirmSas`)** — browser label + family line, fingerprint, the eight-digit
code (chunked 4+4, headline, monospace), the instruction ("You don't type this code
anywhere. After you approve, the browser screen shows this same eight-digit code. Confirm it
there only if every digit matches."), a warning, and the "I started pairing on the computer
in front of me" checkbox that is required to enable Approve; Cancel is always available.
Copy clarified 2026-12-28 (#188): the code is compared on the browser screen after approval,
never typed into the phone. The QR must be scanned from the target browser screen; approving
from a screenshot or message is forbidden by the copy and the flow (no paste/photo import
exists).

**`approve(prepared)`** — sign-in and UID equality first (`ACCOUNT_CHANGED`), then
`POST /api/v1/android/browser-pairing-sessions/{sessionId}/approve`; success →
`pairing_approved`; `REAUTH_REQUIRED` → `pairing_reauth_required` → `NeedsReauth`; any other
error → `pairing_approve_failed` (detail `code:<code>`).

**Polling (ViewModel `startPolling`)** — 1 500 ms interval; local deadline
`qr.expiresAtServerMs + 5 s` grace → `Failed("session_expired")` (server expiry stays
authoritative). `completed` → `verifyApprovedSnapshot`; match →
`BrowserDeviceNotifications.notifyDevicePaired` + `Completed(label)` + device list refresh;
mismatch → `Failed("SAS_MISMATCH")`. `approved` → verify (mismatch → `SAS_MISMATCH`).
`expired` → `session_expired`; `cancelled` → `session_cancelled`; retryable poll failure →
wait `retryAfterSeconds` clamped to 10 s (or 1 500 ms); non-retryable → `Failed(code)`.
Poll events record once per session: `pairing_completed`, `pairing_session_expired`,
`pairing_session_cancelled`, `pairing_poll_failed` (detail `code:<code>`).

**`verifyApprovedSnapshot`** requires the polled snapshot to carry exactly the pairing
shown for comparison: transcript equality (all 13 fields), key ID, public key equal to the
transcript's `androidPolicyPublicKey`, policy epoch, initial revision and digest, a recomputed
SAS whose code and digest hex equal the prepared values, and `initialPolicyEnvelope` JCS-equal
to the prepared approval request's envelope. Anything else is a server-substituted session →
`SAS_MISMATCH`, never pinned.

**Cancel / mismatch** — `cancelPairing` drops the in-memory `PreparedPairing` (the pairing
capability is never persisted or logged); the server session expires on its own. On a SAS
mismatch the user cancels; nothing is pinned.

## 6. Device list, revoke, unpair decisions and key-epoch recovery (plan §8.9, §8.10)

`BrowserDevicesRepository`:

- `list()` follows `nextCursor` across `GET /api/v1/android/browser-devices` up to 40 pages
  (`Failed("PAGINATION_LIMIT")` beyond that, each call a fresh UUID request ID); devices the
  owner deleted via `dismiss` are filtered out of the visible list while they are revoked or
  removed (a dismissed ID the server reports paired-and-active again reappears); success
  records `devices_loaded` (`count:<n>`, visible count); API failure records
  `devices_load_failed` (`code:<code>`).
- `revoke(deviceId)` posts `{reasonCode: "android_revoked", requestId}` →
  `device_revoked` / `device_revoke_failed` (`code:<code>`).
- `decideUnpair(deviceId, unpairRequestId, approve)` posts `decision: "approve" | "deny"` →
  `unpair_decided` (detail = decision) / `unpair_decision_failed` (`code:<code>`).
- `dismiss(device)` deletes a revoked or removed entry from the owner's list (#221). A
  removed device is still paired server-side, so it is revoked first (`revoke` above; a
  failed revoke returns that failure and leaves it listed); a revoked device is hidden
  without any server call. The hidden ID is stored per account in
  `DismissedBrowserDeviceStore` (SharedPreferences `browser_dismissed_devices`, key
  `acct:<uid>`, never uploaded) and the action records `device_dismissed` with detail
  `removed` or `revoked`. An actively paired device is refused (`DEVICE_STATE_CONFLICT`,
  no row, nothing hidden).
- `NOT_SIGNED_IN` returns before any API call and writes no diagnostic row.

**Device card (`DeviceCard`)** — compact summary card (owner-reported 2026-12-28, #189; status
truthfulness #198, 2026-12-29): browser label + status pill (`paired` / `removed` / `revoked` —
a paired device with `uninstallSignalReceivedAtServerMs` shows a NEGATIVE "Removed" pill, never
green "Paired"), a meta line (`family · last seen`, or "never connected"), and one plain-language
summary line from `deviceSummaryRes` — revoked / removed signal ("This browser reported that
MyExodus was removed. Delete it to remove it from your account.") / open this browser to finish
setup / site access off / site access limited / protection was active the last time this browser
connected, hasn't connected recently / protection is active / partly active / protection not
running yet / waiting for the browser to report its status. Order matters: revoked wins over
everything, a removal signal wins over the host-access line, never-connected wins over stored
enforcement, lost host access beats a stored active enforcement, and a stale presence
(`not_recently_connected`) never reads present-tense. A Show details / Hide details toggle
(`expanded`, remembered per device ID) reveals the detail lines: "Removal signal reported
<relative time>" when a signal exists, policy line (active / acknowledged revision), dataset line
(active / acknowledged version), access line (host access + enforcement), presence + freshness
line. X6532 render proof 2026-12-29: the paired + removal-signal card rendered the "Removed" pill,
the uninstall summary and "Removal signal reported 39m ago"; revoked cards rendered "Revoked".
When a pending unpair exists on a paired device, an unpair request row with Approve / Deny;
paired devices without a removal signal show Revoke with a confirmation dialog
(error-colored confirm); revoked and removed devices show Delete instead (#221) with its
own confirmation dialog — the removed body says the browser is revoked and removed from the
list, the revoked body says it is removed from the list, and the confirm action calls
`viewModel.dismiss(device)` which shows the `device_deleted` notice on success. The
devices pane shows a dedicated loading card (`browser_devices_loading_body`) while the first
load runs, and the "Couldn't check your browsers" card only when there are no devices to show
(or above the list when a refresh failed). Actions run one at a time (`busyDeviceId`),
success shows a notice and refreshes the list.

**Key-epoch recovery** — `NeedsReauth` renders the reauth card; its action routes to the
Account pane (`AccountOperation.REAUTHENTICATE`). After reauthentication the next scan
registers: `POLICY_KEY_CONFLICT` rotates to a new key ID + epoch (§3) and the server revokes
the prior epoch and its browsers, which then require re-pairing. Reinstall/loss: the Keystore
key is gone → `active()` null → `ensureActive` mints a fresh key ID + epoch; the old private
key is never exported or restored.

## 7. API client contract (plan §4.11)

`BrowserApiClient` (base URL default `https://myexodus-53804.web.app`, 10 s timeouts,
`HttpURLConnection`) runs every blocking connection in `withContext(Dispatchers.IO)` (fix
#188: a blocking `HttpURLConnection` call on the caller's main thread froze the UI on
"Confirming…"; regression test `networkConnectionRunsOffTheCallingThread`) and sends exact
JCS UTF-8 bodies with `Accept: application/json`,
`X-MX-Request-ID` (UUID) and `Authorization: Bearer <Firebase ID token>`; poll adds
`X-MX-Pairing-Capability` and sends no auth/content-type; `Content-Type: application/json`
only when a body exists; redirects and caches disabled; the connection is disconnected in a
`finally`. Error bodies parse the exact `{error:{code,message,retryable,correlationId}}`
contract (`retryable == (status==429||status==503)`, code `^[A-Z][A-Z0-9_]{2,63}$`, message
1–300 chars, UUID correlationId); a `Retry-After` integer header on 429/503 becomes
`retryAfterSeconds`. Non-JSON media types, malformed JSON and schema violations →
`INVALID_RESPONSE`; `SocketTimeoutException` → `TIMEOUT`; other I/O → `NETWORK_FAILURE`.

Response schemas are exact-key: 4-key registration echo (keyId/policyEpoch must echo, status
`registered|already_registered`), 4-key approval echo (sessionId/deviceId echo, state
`approved`), 13-key session snapshot (approved fields all-null or all-present; `approved` |
`completed` require present; `waiting_for_android` | `cancelled` require absent; `expired`
may carry them; transcript cross-checked against sessionId/deviceId/keyId/publicKey/epoch/
revision/digest; 6-key server time proof with protocol `myexodus-browser-time-v1` and a
64-byte P1363 signature; envelope exact `{header, ciphertext}` checked through
`EnvelopeHeader.fromJson`), 18-key device item (closed enums, lowercase UUIDs, version ≤64
chars, label ≤80 chars, non-negative uninstall timestamp), 5-key revoke echo (status
`revoked`, receiptId UUID), 6-key approve-decision result (status `revoked`, receiptId
required) and 5-key deny-decision result (status `paired|revoked`, receiptId null).

`BrowserAuthProvider` returns null for a signed-out or anonymous (guest) user, and the raw
ID token for an active account.

## 8. UI wiring, notification and diagnostics

- Settings gains the "Browser protection" index row (`browser_settings_title`) after App
  Lock → `BrowserProtectionPane` (`PANE_BROWSER`); back returns to the index. Success
  messages: `device_revoked`, `device_deleted`, `unpair_approved`, `unpair_denied`; failures map closed codes
  to user copy (`browserErrorRes`).
- `BrowserDeviceNotifications`: channel `browser_devices` (id 4300), posts only when
  `NotificationAccess.canPost`, title/body with the browser label + family, tap opens
  `MainActivity`, `VISIBILITY_PRIVATE` with a public version.
- **Observability (ADR #349 gate).** New area `DiagnosticArea.BROWSER("browser")`, added to
  the telemetry-ingest server area list (21 areas; `functions/test/telemetry-ingest-logic.test.js`
  updated). Closed-vocabulary codes: `pairing_qr_rejected` (`invalid`/`expired`),
  `pairing_sign_in_required`, `pairing_reauth_required`, `pairing_envelope_failed`,
  `pairing_prepared`, `key_registered`, `key_register_reauth_required`, `key_rotated`,
  `key_register_failed`, `pairing_approved`, `pairing_approve_failed`, `pairing_completed`,
  `pairing_session_expired`, `pairing_session_cancelled`, `pairing_poll_failed`,
  `devices_loaded`, `devices_load_failed`, `device_revoked`, `device_revoke_failed`,
  `unpair_decided`, `unpair_decision_failed`, `device_dismissed` (detail `revoked`/`removed`,
  #221) — never a capability, token, label or key
  material; details are closed tokens (`code:…`, `count:N`, `invalid`/`expired`,
  `registered`/`already_registered`, `conflict`, `approve`/`deny`, `revoked`/`removed`).

## 9. Verification evidence (2026-12-28)

- `./gradlew :app:testDebugUnitTest --tests "com.example.myexodus.browser.*"` —
  **66/66 pass** (8 classes; Step 7 shipped 53/53 over 7 classes, Step 8 added
  `BrowserPolicyPublisherTest` 10 and one test each to the three files below):
  `BrowserApiClientTest` 15, `CryptoVectorsTest` 11 (Step 2, unchanged),
  `BrowserDevicesRepositoryTest` 10, `PolicyKeyStoreTest` 5,
  `BrowserPairingRepositoryTest` 11, `PairingQrPayloadTest` 3, `PolicyKeyRegistrationTest` 1,
  `BrowserPolicyPublisherTest` 10 (Step 8, ADR #366).
  - `BrowserApiClientTest` drives the client through an injected fake `HttpURLConnection`:
    exact JCS request bodies + headers (register/approve/revoke/decide/list/poll), the error
    contract (429 retryable + Retry-After, 400 non-retryable, bad Retry-After values,
    contract violations → `INVALID_RESPONSE`), transport failures, every snapshot envelope
    rule with 16 rejection mutations, 15 device-item mutations, cursor URL encoding and
    echo-checks on every mutation response.
  - `BrowserPairingRepositoryTest` drives the full prepare → approve → poll → verify flow
    against a fake API: QR rejection/expiry, sign-in, `POLICY_KEY_CONFLICT` rotation to a
    fresh epoch once and the repeated-conflict failure, reauth propagation, a retried
    `approve` replaying the identical request (same requestId + envelope), account-change
    rejection, poll once-only terminal diagnostics + retry metadata, the SAS-binds-every-
    field and server-substitution mismatch cases.
  - `BrowserDevicesRepositoryTest` covers cursor pagination, the 40-page cap, closed-code
    error mapping with diagnostics rows, revoke/unpair request bodies and the NOT_SIGNED_IN
    short-circuit; #221 adds dismiss of revoked/removed devices: local hide vs revoke-then-
    hide, a failed revoke keeps the device listed, paired-active refusal, per-account
    isolation and reappearance when the server reports the device paired again (16/16 pass,
    2026-12-31).
  - `PolicyKeyStoreTest` covers mint-once persistence across store instances, rotation
    deleting the prior key, missing-Keystore-key re-mint, markRegistered persistence and
    per-account isolation. `PairingQrPayloadTest` covers the 10-field parse + 12 contract
    mutations; `PolicyKeyRegistrationTest` pins the signing-message literal.
- `cd functions && node --test test/telemetry-ingest-logic.test.js` — **11/11 pass** (area
  set now 21 including `browser`).

## 10. Honest limits

- **No physical X6532 leg yet.** `AndroidKeystorePolicyKeyBackend` (KeyStore generation/sign)
  and `BrowserQrScanner` (CameraX + zxing) are exercised only through the software backend
  seam and unit tests; the hardware Keystore and real camera scan are proven at the Step 15
  device leg (and the owner rule: physical-device proof before publish).
- **§8.9 "last error" per device is PARTIAL.** The backend device-list item has no last-error
  field (exact 18-key contract); the device card shows presence, freshness, host access,
  enforcement, revisions/versions and pending-unpair state instead — there is no device last
  error to display yet.
- **§8.9 category-only block-page summary deferred to Step 13 (#168).** No Android-subject
  summary route or aggregates exist yet.
- **Subsequent policy revisions are published by Step 8, not here.** This step builds only
  the initial policy snapshot (revision `"1"`) bound into pairing;
  `BrowserPolicyPublisher` (ADR #366, `app/docs/browser-extension-policy-envelope.md`)
  allocates later revisions and publishes per-device envelopes. The browser-side sync
  runtime is Step 11.
- **A lost approve response surfaces as a failure card.** The repository replays the
  identical approval request on retry (same requestId + envelope, tested), but the UI's
  "try again" starts a new scan rather than re-attaching the in-flight session.
- **Polling deadline uses the phone clock** only as a local guard (QR expiry + 5 s grace);
  the VPS `expired` state remains authoritative.
