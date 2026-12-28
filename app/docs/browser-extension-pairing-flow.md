# Browser Extension Pairing Flow (browser-side initial pairing)

*Status 2026-12-28 — IMPLEMENTED (ADR #370). Plan reference:
`app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §6.1 steps 1–11,
§8.5, §8.7 (Pairing session creation / Browser pairing completion), §8.13, FR-10, FR-12.*

This is the browser half of initial pairing (the Android half shipped in Step 7, ADR #365).
The background runtime creates a pairing session, displays the QR payload that the Android app
scans directly, polls until Android approves, recomputes the eight-digit SAS from the relayed
transcript against its own locally generated keys, rejects any mismatch, signs the
`MYEXODUS-PAIR-COMPLETE-V1` completion challenge, and pins the enrollment, device keys and
verified initial policy in one IndexedDB transaction. The pairing capability and private keys
live in memory only for the duration of the session.

## 1. Files (created / changed)

```text
browser-extension/
  src/core/pairing/protocol.ts       NEW: QR payload contract (10 keys, canonical JSON), label and
                                          version sanitizers, PAIR_COMPLETE_LABEL signing message,
                                          signing-key fingerprint (SHA-256 of the public point)
  src/core/pairing/flow.ts           NEW: createPairingFlow — start/poll/confirm/cancel/snapshot state
                                          machine, time-proof gates, SAS recompute, one-transaction pin
  src/core/crypto/deviceKeys.ts      + generateBrowserKeyMaterial (non-extractable P-256 ECDH + ECDSA)
  src/core/api/client.ts             + createPairingSession, pollPairingSession, completePairingSession
  src/core/api/schemas.ts            + parsePairingCreateResponse (7 keys), parsePairingPollResponse
                                          (13 keys), parsePairingCompleteResponse (7 keys), PAIRING_POLL_STATES
  src/core/messages.ts               + MX_PAIRING_STATE/START/POLL/CONFIRM/CANCEL, isRuntimeMessage
  src/core/runtime.ts                + pairing routing in handleRuntimeMessage; default flow in
                                          registerRuntime with onPaired → coordinator.sync()
  src/ui/pairing/pairing.ts          NEW: pairing page view (QR render, phase blocks, poll loop, copy)
  src/ui/pairing/pairing.html        REWRITTEN: phase blocks, CSP unchanged, QR canvas, SAS display
  src/ui/pairing/pairing.css         + phase/text-input/qr-canvas/sas-code/mono styles
  scripts/lib/build.mjs              CHANGED: pairing page script now built (script: true)
  package.json, package-lock.json    + qrcode-generator 2.0.4 (only new runtime dependency)
  tests/unit/pairingFlow.test.mjs    NEW: 10 tests against an in-process protocol peer
  tests/unit/runtime.test.mjs        CHANGED: +1 pairing-routing test; sender-id test covers MX_PAIRING_STATE
```

## 2. Session creation and QR payload (§6.1 steps 1–3)

1. `start(browserLabel)` trims the label and validates it with `isSafeBrowserLabel` (1–80 chars,
   no control characters) before generating anything; invalid → `idle` + `browser_label_invalid`.
2. `generateBrowserKeyMaterial()` creates a P-256 ECDH key pair (`deriveBits`) and a P-256
   ECDSA key pair (`sign`, `verify`) with `extractable: false`; only the uncompressed public
   points leave the module. The fingerprint shown next to the QR is
   `SHA-256(raw signing public point)` lowercase hex, chunked in fours for display like Android
   (`BrowserProtectionPane.kt` `fingerprintHex.chunked(4)`).
3. `POST /api/v1/browser/pairing-sessions` sends exactly the six plan fields
   (`protocolVersion` = `myexodus-browser-v1`, `browserFamily`, `browserVersion` sanitized to
   64 control-free chars, `browserLabel`, both public points). The exact 7-key response
   (session ID 24 bytes, capability 32 bytes, nonce 32 bytes, device ID UUID, expiry, server
   time, proof) is schema-checked, and the server-time proof is verified against the pinned
   VPS control key bound to `deviceId`, the create request ID and `serverTimeMs` before the
   session is exposed (`time_proof_invalid` otherwise).
4. The QR payload is the canonical JSON of ten keys: `protocolVersion`, `sessionId`,
   `pairingCapability`, `serverNonce`, `deviceId`, `browserFamily`, `browserLabel`,
   `browserEcdhPublicKey`, `browserSigningPublicKey`, `expiresAtServerMs` — the same contract
   Android parses in `PairingQrPayload.kt`. The capability stays in memory only; the flow has
   no persistence path for it.
5. `remainingSeconds` is derived from the verified server-time anchor (`serverTimeMs` + local
   elapsed), never from the local wall clock alone.

## 3. Poll, transcript checks and SAS recompute (§6.1 steps 4–7)

- `GET /api/v1/browser/pairing-sessions/{sessionId}` with `X-MX-Pairing-Capability` and a
  fresh request ID; the exact 13-key response is parsed against the expected session ID and
  device ID. Every poll passes the server-time proof gate before use (`time_proof_invalid`
  keeps the session pending, state untouched).
- `expiresAtServerMs` must equal the created value (`session_mismatch`); `expired` →
  `expired`/`PAIRING_EXPIRED`; `cancelled` → `cancelled`; `completed` with no completion
  attempt → `failed`/`PAIRING_CONSUMED` (another browser key consumed the session); `approved`
  and `completed` require all seven approval fields, partial fields reject the response.
- The relayed `sasTranscript` must match the locally generated session: protocol, session
  ID, nonce, device ID, browser family and both browser public keys. The response's top-level
  `androidPolicyKeyId`, `androidPolicyPublicKey`, `policyEpoch`, `initialPolicyRevision` and
  `initialPolicyDigest` must equal the transcript's own values — any disagreement is
  `sas_mismatch` and finishes the session without writing anything.
- The SAS is computed locally with `computeSasResult` over the JCS transcript
  (`SHA-256("MYEXODUS-PAIR-SAS-V1\n" || JCS)`, first 4 bytes big-endian mod 100,000,000,
  left-padded to 8 digits, §8.5). The browser never trusts a server-computed code.
- Once `approved`, later polls compare the canonical transcript and envelope JSON against the
  first approved values; any change → `sas_mismatch` (a server replay of a different approval
  cannot silently replace the shown code).

## 4. Completion, idempotent retry and the pin transaction (§6.1 steps 8–11)

- `confirm()` runs only from `approved`. It builds one `CompletionAttempt`
  (`requestId` + body `{requestId, sasConfirmed: true, deviceProof}`) and reuses the same
  request ID and body on every retry, so a lost completion response or a storage failure
  replays idempotently against the VPS. `deviceProof` is a P-1363 ECDSA signature over
  `MYEXODUS-PAIR-COMPLETE-V1\n<sessionId>\n<deviceId>\n<SHA-256 hex of JCS transcript>\n<requestId>\n<serverNonce>`
  (LF separators, no trailing LF, §8.7); the digest is computed from the JCS bytes only.
- Retryable API failures keep the session `approved` with the error code; `PAIRING_EXPIRED`
  finishes `expired`; any other non-retryable API error finishes `failed`.
- After a valid completion response and its server-time proof, the response's `policyEpoch`
  and `androidPolicyKeyId` must equal the transcript-bound values (`completion_mismatch`).
- `verifyPolicyEnvelope` then runs with the `initial_pairing` anchor — revision and JCS digest
  must equal the transcript's bound values, and header account/device/epoch/key ID must match
  the transcript — before anything is persisted. Every failure finishes `failed` with the
  verify code (`enrollment_mismatch`, `decrypt_failed`, `signature_invalid`,
  `policy_binding_mismatch`, `initial_policy_mismatch`, …) and leaves the database untouched.
- `pinRecords` writes, in ONE readwrite transaction over `policy`, `deviceKeys`, `meta` and
  `cleanupPending` (Step 12, ADR #371): the enrollment record (`accountUid`, `deviceId`,
  `policyEpoch`, `androidPolicyKeyId`, `androidPolicyPublicKey`, `initialRevision`,
  `initialPolicyDigestHex`, `pinnedAtMs`), the
  verified current policy record (previous/current cleared first), clears
  `meta.policyIntegrity` to `null`, patches the stored status `deviceAuthorization: 'paired'`,
  clears any stale `cleanupPending` revocation tombstone and deletes the
  `unpairRequest`/`uninstallSignal` meta keys, demotes any other `active` device key record to
  `recovery_required`, and stores the new active `DeviceKeyRecord` (private `CryptoKey`s
  included). `storage_unavailable` keeps the session pending so the next `confirm()` replays
  the same completion and re-attempts the pin.
- On success the phase is `completed`; `onPaired` runs the sync coordinator and its
  `SyncStatus` is exposed on the snapshot (`syncStatus`).

## 5. Pairing page (`src/ui/pairing/`)

- `pairing.html` keeps the exact page CSP (`default-src 'none'; script-src 'self'; …;
  connect-src 'none'`) — the page has no network access and talks to the background only.
  Phase blocks: idle (browser label input `maxlength=80`, Start, four guidance items),
  awaiting scan (QR canvas 560×560 backing store rendered at 280px CSS, fingerprint and
  countdown rows, Cancel), approved (the eight-digit SAS in 4-char chunks matching Android's
  display, Confirm and Cancel), completed (sync text + next-step line + Open settings),
  terminal (error copy + Start again). No private key material or account tokens are ever
  displayed. On every render the status lines of the inactive phases (`idle-status`,
  `scan-status`, `confirm-status`) are cleared so stale text never survives a phase switch.
  In the completed phase `renderCompletedNextStep` reads host access (same `readHostAccess`
  as the options page) and fills `completed-next` — "Next step: open settings and allow site
  access so MyExodus can block sites." for `missing`, "Next step: open settings and set site
  access to all sites." for `restricted`, empty otherwise — only while the phase is still
  `completed`. (Owner-reported 2026-12-28, #188: the completed state was not obvious and the
  approved phase looked like it was hanging.)
- `pairing.ts` round-trips `MX_PAIRING_*` messages through a serialized promise chain so a
  stale poll response cannot overwrite a newer snapshot; polls every 2 s only while the phase
  is `awaiting_scan` or `approved`; phase title/detail and button enablement derive from the
  snapshot; `remainingSeconds` drives the countdown between polls. Every flow, API-client and
  policy-verify error code maps to a closed user-facing string (unknown codes fall back to a
  generic failure message that says nothing was saved).
- QR rendering uses `qrcode-generator` (error correction M, 4-module quiet zone) with
  `stringToBytes` overridden to `TextEncoder` UTF-8 so non-ASCII labels encode correctly.
  Browser label prefill comes from the user agent (`Chrome on macOS`, `Firefox on Windows`, …).
- `scripts/lib/build.mjs` now builds `pairing.js`; `qrcode-generator@2.0.4` is the only added
  runtime dependency.

## 6. Runtime wiring

- `runtime.ts` `handleRuntimeMessage` routes `MX_PAIRING_STATE`, `MX_PAIRING_START`
  (requires string `browserLabel`), `MX_PAIRING_POLL`, `MX_PAIRING_CONFIRM` and
  `MX_PAIRING_CANCEL` to the flow; without an injected flow they return `null`. The
  extension-sender-ID gate is unchanged.
- `registerRuntime` builds the default flow with `PUBLIC_CONFIG` (family, API base, control
  key), the parsed browser version, `getDatabase`, and `onPaired` → `coordinator.sync()` →
  `SyncStatus`. The flow instance is in-memory per worker lifetime: a worker suspension during
  pairing discards the session and the user starts again.

## 7. Verified requirements (plan §6.1 steps 1–11)

Verified 2026-12-28: `npm test` **228/228** (11 new: 10 in `pairingFlow.test.mjs`, 1 in
`runtime.test.mjs`), `npm run test:crypto-vectors` 11/11, `npm run test:dataset` 18/18,
`npm run typecheck` exit 0, `npm run lint` `lint ok: 59 TypeScript files, 4 HTML pages, 2
manifests`, `npm run build` chromium + firefox v0.1.0.

What the tests prove against the in-process protocol peer (mirrors the VPS contract —
strict canonical create body, capability equality on poll/complete, independent P-1363
re-verification of the device proof over the JCS-only transcript digest, replay semantics):

- **Steps 1–3** — create body has exactly the six fields; the QR canonical JSON has exactly
  the ten agreed keys; the key fingerprint is SHA-256 of the signing point; `remainingSeconds`
  is 300 at start and 290 after a 10 s local elapsed tick; invalid label (whitespace, 81
  chars) never calls create; a foreign control key for the time proof → `time_proof_invalid`
  with no session; create 400 → `idle`/`VALIDATION_FAILED`.
- **Steps 4–7** — the browser-computed SAS equals the server protocol's
  `sasFromTranscript(...).code`; a transcript mismatch (swapped `browserEcdhPublicKey` or
  changed `initialPolicyDigest` in the transcript or in top-level response fields) fails with
  `sas_mismatch` and leaves the database unpaired; poll 503 stays `awaiting_scan` and
  recovers; `expired` → `expired`/`PAIRING_EXPIRED` and stops polling; `cancelled` →
  `cancelled`; `completed` without a completion attempt → `failed`/`PAIRING_CONSUMED`.
- **Steps 8–11** — the completion proof is independently re-verified by the peer
  (`pairCompleteSigningMessage` + `verifyP256P1363`); after `completed`, the database has the
  enrollment (account UID, device ID, epoch, key ID, Android public key, initial revision +
  digest), a verified current policy with matching revision/digest/header device ID, no
  previous policy, the new active device key plus a seeded other active key demoted to
  `recovery_required`, status `deviceAuthorization: 'paired'`, and the pairing capability
  appears in no store dump; a retryable 503 on complete keeps `approved` with
  `SERVICE_UNAVAILABLE`, repeated polls stay `approved`, and retries send the identical
  request ID and body (third confirm after success is a no-op); an initial envelope whose
  revision differs from the transcript-bound revision fails `initial_policy_mismatch` after
  complete and pins nothing; a storage failure keeps the session pending with
  `storage_unavailable` and the next confirm replays the same request ID/body and completes;
  cancel discards the pending session so later poll/confirm are no-ops; confirm is a no-op
  from idle/awaiting scan.
- **Runtime wiring** — the five pairing messages route to the flow (`MX_PAIRING_STATE`
  returns the snapshot; `MX_PAIRING_START` passes the label; poll/confirm/cancel reach their
  methods), `MX_PAIRING_START` without a string label is `unknown_message`, and the
  sender-ID-gated listener answers `MX_PAIRING_STATE` for the extension itself.

## Open / honest limits

- **No real-browser leg yet.** The pairing page was typechecked, linted and built into both
  CRX/MV3 targets, and the flow is proven over injected fetch + fake-indexeddb; it has NOT
  been exercised in packed Chrome 150 / Firefox 162 or against the live VPS — D7 browser legs
  are Step 15 and the owner's physical/real-device proof gate stands before publish.
- **No joint Android↔VPS↔browser handshake leg.** The Android half was unit-verified in
  Step 7; the real two-screen pairing is the Step 15 X6532 leg.
- **Worker suspension loses the in-memory session.** Capability and private keys are
  deliberately never persisted; if the MV3 worker is suspended or the browser closed mid-pair,
  the 5-minute server session simply expires and pairing starts again.
- **A crash between a successful complete and the pin loses the browser side.** The server
  device record exists but the browser has no keys/enrollment; the user re-pairs and the
  orphaned device record is revoked from the Android device list (§8.5 key lifecycle). No
  partial pin can occur — the pin is one transaction.
- **Polling is page-driven.** The pairing page polls every 2 s only while open
  (`awaiting_scan`/`approved`); closing the page leaves the session to expire. No background
  poll alarm exists.
- **No diagnostics rows yet.** Pairing outcomes are returned as closed error codes but are not
  recorded on the extension telemetry rail (Steps 13–14).
- **`uninstallSignalUrl` / `uninstallSignalExpiresAtServerMs`** were parsed-and-ignored at this
  step; Step 12 (ADR #371) now validates, stores and applies them, and the pin transaction
  clears `cleanupPending` + the `unpairRequest`/`uninstallSignal` meta keys.
- D5 SafeSearch addendum implemented 2026-12-28 (ADR #376) via the existing signed
  `categoryToggles.adult` — `browser-extension-safesearch-addendum.md`.
