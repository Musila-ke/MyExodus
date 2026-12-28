# Browser Extension Policy Envelope and Publisher (Step 8)

*Status 2026-12-28 — IMPLEMENTED (ADR #366). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 8, §8.6, §8.9, §4.11.*

This step implements the Android policy publisher — the single account-wide revision allocator,
persisted pending publications for idempotent replay, per-device envelope building from the
enrolled browsers loop — and the browser-side ordered verification pipeline that turns a
`{header, ciphertext}` envelope into an `activate` / `idempotent_refresh` decision. The
envelope encoding itself (`PolicyEnvelopeBuilder`, `EnvelopeHeader`, `PolicyEnvelope`,
`Hkdf`, `Ecdh`, `Ecdsa` and the TS `crypto/envelope.ts`, `hkdf.ts`, `policy.ts`) was built in
Step 2/7 and is reused unchanged; both languages passed the shared cross-language vectors
before this step (`CryptoVectorsTest` 11, `npm run test:crypto-vectors` 11).

## 1. Files (created / changed in Step 8)

```text
app/src/main/java/com/example/myexodus/browser/
  policy/PolicySnapshotBuilder.kt         renamed from InitialPolicySnapshotBuilder.kt:
                                          BrowserPolicyInput/BrowserPolicySource/RoomBrowserPolicySource,
                                          PolicySnapshotBuilder.build(revision), contentDigestHex(input|snapshot)
  policy/EnrolledBrowserDeviceStore.kt    NEW: per-device browser ECDH key + label from the scanned QR
                                          (the device list route carries no browser key)
  policy/PolicyPublishStore.kt            NEW: persisted allocator state + pending publication replay
  policy/BrowserPolicyPublisher.kt        NEW: §8.9 publisher (mutex, revision allocator, drain)
  policy/BrowserPolicyPublishWorker.kt    NEW: WorkManager one-shot worker + enqueue helper
  crypto/Hkdf.kt                          + nextRevision(revision): String? (BigInteger, null at uint64 max)
  api/BrowserApi.kt                       + DevicePolicyPublishRequest/Result + publishDevicePolicy
  api/BrowserApiClient.kt                 + POST /api/v1/android/browser-devices/{deviceId}/policy
  pairing/BrowserPairingRepository.kt     + recordCompletedEnrollment(prepared) (enroll + digest + row)
  devices/BrowserDevicesRepository.kt     revoke / approved unpair drop the local enrollment
app/src/main/java/com/example/myexodus/
  ui/settings/BrowserProtectionViewModel.kt   completed pairing → recordCompletedEnrollment + enqueue publish
  blocking/RulesRepository.kt             + onBrowserPolicyChanged callback (10 write methods)
  di/DatabaseModule.kt                    wires onBrowserPolicyChanged → enqueueBrowserPolicyPublishNow
  domainintel/DomainIntelRuntime.kt       setCategoryBlockEnabled enqueues a publish pass
browser-extension/
  src/core/policy/verify.ts               NEW: verifyPolicyEnvelope ordered pipeline
  tests/unit/policyVerify.test.mjs        NEW: 10 tests (vectors + synthetic signed envelopes)
app/src/test/java/com/example/myexodus/browser/
  api/BrowserApiClientTest.kt             +1 (15)  publish route body/echo/INVALID_RESPONSE
  devices/BrowserDevicesRepositoryTest.kt +1 (10)  enrollment prune on revoke/approve, kept on deny/failure
  pairing/BrowserPairingRepositoryTest.kt +1 (11)  recordCompletedEnrollment stores device + initial digest
  policy/BrowserPolicyPublisherTest.kt    NEW 10 tests
```

## 2. Revision allocator and pending publication (plan §8.9)

`BrowserPolicyPublisher.publishPolicyChange(nowMs)` runs inside a `Mutex` (`publishPolicyChange`
is the only public entry point, so concurrent passes serialize on the one allocator):

1. `BrowserAuth.current()` null → `NotSignedIn` (no API call, no diagnostic row).
2. `PolicyKeyStore.active(uid)` null → `Failed("POLICY_KEY_MISSING")` (`policy_publish_failed
   code:POLICY_KEY_MISSING`).
3. Read `PolicyPublishStore.read(uid)`; a stored record whose `policyEpoch` or
   `androidPolicyKeyId` no longer matches the active key is discarded (fresh record with null
   fields → allocation restarts from `INITIAL_REVISION` `"1"`, next `"2"`).
4. Enrollments with a different `policyEpoch` are pruned (`EnrolledBrowserDeviceStore.remove`)
   before recipient selection — an old-epoch browser can never receive a valid envelope again.
5. If a pending publication exists, drain it first (§3). A completed drain sets
   `lastRevision` to the pending revision and clears `pending`; the pass then continues so a
   content change that arrived while the pending publication was in flight allocates the next
   revision in the same pass.
6. Load `BrowserPolicySource.load(nowMs)` and compute
   `PolicySnapshotBuilder.contentDigestHex(input)` — SHA-256 hex over the JCS of
   `{categoryToggles, youtubeRestricted, personalRestrictions, allowList}` only (no device,
   revision or time fields). Equal to the stored `lastContentDigest` → `UpToDate` (or the
   drained outcome). `youtubeRestricted` was added to the snapshot and the digest by ADR
   #377; a stored digest from a pre-#377 install therefore differs once and the first pass
   republishes (ADDITIVE field, schemaVersion stays 1; `RoomBrowserPolicySource.load` reads
   `SafeSearchSettings.youtubeRestricted` with the phone default `true` when prefs are not
   readable yet — `DomainIntelRuntime.youtubeRestricted`'s setter enqueues a publish pass).
7. Recipients are the enrolled devices still on the active epoch; none → `NoDevices` (no
   write).
8. `Hkdf.nextRevision(lastRevision ?: "1")` uses `BigInteger` decimal strings; `null` at the
   unsigned 64-bit ceiling (after `18446744073709551615`) → `Failed("REVISION_EXHAUSTED")`
   with no API call.
9. For each device: `PolicySnapshotBuilder.build(...)` with the next revision and one shared
   `issuedAtUtc` (seconds precision), then `PolicyEnvelopeBuilder.build(...)` — fresh
   ephemeral P-256 ECDH key pair, HKDF policy key, AES-256-GCM, AAD = JCS(header),
   plaintext JCS `{policy, signature}` (§8.6). A `CryptoFormatException` → `Failed("ENVELOPE_FAILED")`.
10. The `PendingPolicyPublication` (revision, epoch, key id, issuedAtUtc, per-device
    `PendingDevicePolicyRequest(deviceId, requestId, envelope)`, each request a fresh UUID) is
    persisted to `PolicyPublishStore` **before the first send** — a crash, cancellation or lost
    response still replays the exact request IDs and envelope bytes on the next pass.

`PolicyPublishStore` keeps one record per account (`acct:<uid>`) in SharedPreferences
`browser_policy_publish` (JCS JSON), exact-key parsed with `Hkdf.parseRevision`, RFC 3339 UTC,
UUID and SHA-256 hex checks; a pending envelope header must bind to its device/epoch/revision/
key and its ciphertext must be at least the 16-byte GCM tag. A corrupt record reads as absent.
`noteInitialContent(uid, epoch, keyId, digest)` records what a newly paired browser holds as
its revision-1 snapshot (skipped while a publication is pending).

## 3. Drain and idempotent replay (plan §8.9)

Each request is sent through `BrowserApi.publishDevicePolicy`. Outcomes per request:

| Answer | Handling |
|---|---|
| Success | remove from remaining, add to `publishedDeviceIds` |
| `POLICY_KEY_CONFLICT` | clear pending, `Failed("POLICY_KEY_CONFLICT")` — the server's key/epoch authority wins; a fresh key registration (Step 7 recovery) is the only recovery |
| `REAUTH_REQUIRED` | keep remaining pending, `policy_publish_failed code:REAUTH_REQUIRED`, `NeedsReauth` |
| retryable error (`retryable == true`) | keep remaining pending (including the failing device), `policy_publish_failed code:<code>`, `Incomplete(..., retryable = true)` → worker `Result.retry()` |
| other error (terminal for that device) | `policy_publish_failed code:<code>`, drop that device's request, continue with the others; `NOT_FOUND` / `FORBIDDEN` / `DEVICE_STATE_CONFLICT` also drop the local enrollment |

A complete drain records `policy_published rev:<revision>` once when at least one device was
delivered and returns `Published(revision, deviceIds)`. A retry replays the persisted
request bodies byte-for-byte (`assertEquals(api.publishCalls[1].third, api.publishCalls[2].third)`
in the publisher test); the VPS returns the original result for the same request ID (§8.9), so
no second revision is allocated for the same logical change. Only `Incomplete(retryable=true)`
asks WorkManager to retry; every other outcome completes the job.

`BrowserPolicyPublishWorker` (`@HiltWorker`, network-constrained, expedited when
`canExpediteWork()` with `RUN_AS_NON_EXPEDITED_WORK_REQUEST`) runs one pass.
`enqueueBrowserPolicyPublishNow(context)` enqueues unique work `browser-policy-publish-now`
with `ExistingWorkPolicy.REPLACE` — safe because the pending publication is persisted before
the first send.

## 4. Enrollment, triggers and the write paths

- `BrowserPairingRepository.recordCompletedEnrollment(prepared, nowMs)` is called by the
  ViewModel's `completed` branch after `verifyApprovedSnapshot` succeeds: it records
  `EnrolledBrowserDevice(deviceId, browserEcdhPublicKey, browserFamily, browserLabel,
  policyEpoch, pairedAtMs)` (the QR's ECDH key is the only source — the device list route
  carries no browser key), notes the initial snapshot's content digest, and records
  `device_enrolled` with the browser family as detail. Re-pairing the same device replaces its
  record. The ViewModel then enqueues a publish pass before the notification/finish/refresh so
  policy that changed while pairing was in flight is published if it drifted.
- `BrowserDevicesRepository.revoke` and an approved `decideUnpair` remove the local enrollment
  after the API succeeds; a denied unpair and any failure keep it.
- `RulesRepository` gains `onBrowserPolicyChanged: () -> Unit = {}` (wrapped in `runCatching`
  so it never throws into a write), called after `publisher.loadFromDb()` in all 10 write
  methods: `insertRule`, `updateRule`, `deleteRule`, `deleteRules`, `insertBatch`,
  `setBatchEnabled`, `removeBatchPartner`, `assignBatchPartner`, `updateBatch`, `deleteBatch`.
  `sweepExpired` is intentionally not a trigger: the browser evaluates the signed
  `expiresAtUtc` against verified VPS server time (Step 11) and is the expiry authority.
- `DomainIntelRuntime.setCategoryBlockEnabled` (the only category-toggle writer) enqueues a
  pass after a successful write.
- `DatabaseModule.provideRulesRepository` wires `onBrowserPolicyChanged =
  { enqueueBrowserPolicyPublishNow(context) }`.

Any rule write triggers a pass, but the content-digest check allocates a revision only when
the projected browser policy actually changed (e.g. a non-`WEBSITE` rule or a disabled rule
leaves the digest unchanged → `UpToDate`).

## 5. Publish route contract (plan §4.11, line 441)

`BrowserApiClient.publishDevicePolicy` posts the exact 6-key JCS body
`{androidPolicyKeyId, envelope, issuedAtUtc, policyEpoch, policyRevision, requestId}` to
`POST /api/v1/android/browser-devices/{deviceId}/policy` with the Firebase bearer token and
`X-MX-Request-ID` = `requestId`. The response must be the exact 5-key
`{deviceId, policyEpoch, policyRevision, envelopeStored, requestId}` with
`envelopeStored == true`, a canonical revision (`Hkdf.parseRevision`), and `deviceId`,
`policyEpoch`, `policyRevision` and `requestId` echoing the request — anything else is
`INVALID_RESPONSE`. The route itself was implemented and emulator-tested in Step 3
(`functions/browser-extension/routes-android-devices.js` `publishPolicy`;
`functions/emulator-test/browser-extension.emulator.js` "publish policy: stores revisions,
replays, rejects stale/conflicting/integrity/capacity"); it was not modified in Step 8.

## 6. Browser envelope verification (plan §8.6 validation order)

`browser-extension/src/core/policy/verify.ts` — `verifyPolicyEnvelope({envelope, enrollment,
browserEcdhPrivateKey, anchor})` returns either `{ok: false, code}` (one of 9 closed codes)
or `{ok: true, decision: 'activate' | 'idempotent_refresh', header, policy, revision,
policyDigestHex}`. Order:

1. Exact `{header, ciphertext}` field set, `parseEnvelopeHeader` (protocol
   `myexodus-browser-v1`, exact 10-field header), base64url ciphertext length ≥ 16 (GCM tag)
   and ≤ 512 KiB → `envelope_malformed`.
2. Header protocol/deviceId/accountUid/policyEpoch/androidPolicyKeyId equal the pinned
   enrollment → `enrollment_mismatch`.
3. Import the ephemeral ECDH public key, derive the fixed-width shared secret and the HKDF
   policy key (`derivePolicyKey(sharedSecret, deviceId, policyEpoch, revision)`) →
   `decrypt_failed`.
4. AES-GCM decrypt with `envelopeHeaderAad(header)`, header nonce and full ciphertext+tag →
   `decrypt_failed`.
5. `parseStrictJson` + `parseSignedPolicyPayload` (duplicate/unknown fields rejected) →
   `plaintext_invalid`.
6. Verify the 64-byte P1363 Android signature with the enrollment's pinned
   `androidPolicyPublicKey` over the JCS policy bytes → `signature_invalid`.
7. Policy `accountUid`, `deviceId`, `policyEpoch`, `revision`, `issuedAtUtc` equal the header
   → `policy_binding_mismatch`.
8. Trust anchor: `initial_pairing` requires exact revision and digest equal to the anchor
   (`initial_policy_mismatch` otherwise; decision `activate`); `current` runs `decideRevision`
   with `BigInt` — lower revision → `revision_lower_rejected`, equal revision with a
   different digest → `revision_integrity_failure`, equal revision with the same digest →
   `idempotent_refresh`, higher → `activate`.

Only one anchor applies per verification: the SAS transcript binding for the initial pairing
envelope or the currently active verified policy for later envelopes. Runtime integration
(sync, storage, activation journal, expiry evaluator) is Step 11.

## 7. Observability (ADR #349 gate)

All rows on the existing `DiagnosticArea.BROWSER` rail, closed tokens only:
`device_enrolled` (detail = browser family), `policy_published` (detail `rev:<n>`, recorded
once per pass when ≥ 1 device was delivered), `policy_publish_failed` (detail
`code:<CODE>` — for API codes, `REAUTH_REQUIRED`, `POLICY_KEY_CONFLICT`, `POLICY_KEY_MISSING`,
`REVISION_EXHAUSTED`, `ENVELOPE_FAILED`; one row per failing device or failing pass).
Per-device terminal failures record one row each and the pass continues. No envelope bytes,
public keys, labels or request IDs are recorded.

## 8. Verification evidence (2026-12-28)

- `./gradlew :app:testDebugUnitTest --tests "com.example.myexodus.browser.*"` — **66/66 pass**
  (8 classes): `BrowserApiClientTest` 15, `CryptoVectorsTest` 11, `BrowserDevicesRepositoryTest`
  10, `PolicyKeyStoreTest` 5, `BrowserPairingRepositoryTest` 11, `PairingQrPayloadTest` 3,
  `PolicyKeyRegistrationTest` 1, `BrowserPolicyPublisherTest` 10.
  - `BrowserPolicyPublisherTest` decrypts and signature-verifies every produced envelope with
    the vector browser private JWK (`crypto_vectors.json` `envelope.browserPrivateJwk.d`):
    revision allocation + both devices + second-pass `UpToDate`; content change → revision 3;
    `BigInteger` precision above 2^53 (`9007199254740992` → `9007199254740993`) and
    `REVISION_EXHAUSTED` at `18446744073709551615`; retryable failure keeps pending and the
    retry replays the identical `DevicePolicyPublishRequest` with no new revision; terminal
    device errors drop only that device, prune vanished enrollments and still publish the
    rest; `REAUTH_REQUIRED` keeps pending for replay while `POLICY_KEY_CONFLICT` clears it;
    epoch rotation discards the stale allocator record, prunes old-epoch enrollments and
    restarts at `"2"`; not-signed-in / missing-key / no-devices short-circuits; two
    concurrent passes serialize (revisions `"2"` then `"3"`); the SharedPreferences round trip
    and a corrupt record (`"02"`) reading as absent.
  - `BrowserApiClientTest` add: exact JCS body, URL, auth header and every echo rejection for
    the publish route. `BrowserPairingRepositoryTest` add: enrollment fields, digest noting,
    `device_enrolled` row, re-pair replacement, relabel. `BrowserDevicesRepositoryTest` add:
    revoke and approved unpair remove the enrollment; deny and failure keep it.
- `./gradlew :app:testDebugUnitTest --tests "com.example.myexodus.blocking.*"` — BUILD
  SUCCESSFUL, 0 failures (RulesRepository callback addition).
- `browser-extension`: `npm test` **89/89** (`policyVerify.test.mjs` 10 new);
  `npm run test:crypto-vectors` 11/11; `npm run typecheck` exit 0; `npm run lint` →
  `lint ok: 34 TypeScript files, 4 HTML pages, 2 manifests`.
  - `policyVerify.test.mjs` covers the 512 KiB bound, the baseline vector activating under
    the `initial_pairing` anchor, anchor revision/digest mismatch, frozen decision cases
    (replay, integrity conflict, lower revision), tampered and cross-device vectors failing
    closed, a wrong pinned Android policy key, malformed envelope shapes, synthetic signed
    envelopes across the full revision decision table with `BigInt` precision, a
    binding-mismatched policy, and malformed plaintext / invalid signatures.

## 9. Honest limits

- **No physical X6532 leg yet.** All publisher tests run on the JVM (Robolectric + software
  key backend); the Android Keystore signing key, the real network route and the WorkManager
  worker on-device are proven at the Step 15 device leg (owner rule: physical-device proof
  before publish).
- **Browser verification is a pure module, not yet wired into the runtime.** Storage of the
  verified policy, the trust anchor lifecycle, expiry evaluation against verified VPS server
  time and the activation journal are Step 11 (#167); the DNR compiler is Step 9 (#175).
- **WorkManager is best-effort and inexact.** The enqueue triggers cover all rule writes,
  category toggles and pairing completion while signed in; the browser itself evaluates the
  signed `expiresAtUtc` against verified server time, so Android's timed cleanup is never the
  expiry authority (§8.9).
- **`allowList` is always empty** in the projected snapshot (same as Step 7); no allow-list UI
  exists to populate it.
- **`youtubeRestricted` policy field (ADR #377, 2026-12-29).** Additive boolean in the
  snapshot (Android `PolicySnapshot.youtubeRestricted` required and always emitted; the
  extension parse accepts legacy 9-key snapshots and treats absence as the phone default
  `true`); mirrored from `SafeSearchSettings.youtubeRestricted`, included in
  `contentDigestHex`, and verified live on the X6532 → Chrome 150 pairing
  (`browser-extension-safesearch-addendum.md` §6).
- **The VPS publish route was not re-run against the emulator in Step 8** — its emulator
  proof is Step 3's; Step 8's client contract test pins the request/response shape.
- **A device revoked on the server out-of-band** is pruned only when a publish pass receives
  `NOT_FOUND` / `FORBIDDEN` / `DEVICE_STATE_CONFLICT` for it, or on epoch rotation; the local
  enrollment store is not refreshed from the device list.
