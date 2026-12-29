# Browser Extension Revocation, Unpair, Presence and Uninstall Signal (Step 12)

*Status 2026-12-28 — IMPLEMENTED (ADR #371). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 12, §4.14, §8.10, §8.11, §12.5.*

This step adds the browser half of device revocation and unpair to the background runtime:
strict revocation-receipt verification against the pinned VPS control key, the
revocation-scope ticket path (`GET /revocation-receipt`, `POST /revocation-ack` only),
destructive local cleanup gated on a valid signed receipt for the enrolled device/epoch,
a cleanup-pending tombstone that retries the identical ack after a failed acknowledgement,
the Android-approved unpair request, and the `runtime.setUninstallURL()` capability issued
by `/sync`. Presence check-in itself is the existing combined `/sync` call with the
90-minute `not_recently_connected` local-elapsed downgrade from Step 11 — there is no
separate presence route.

## 1. Files (created / changed in Step 12)

```text
browser-extension/
  src/core/revocation/receipt.ts     NEW: parseRevocationReceipt (exact 9-key shape, closed reason
                                          codes), verifyRevocationReceipt (pinned control key over
                                          JCS of the 8 unsigned fields)
  src/core/revocation/cleanup.ts     NEW: cleanupPending tombstone (parse/read/write/delete,
                                          isRevocationPending), wipeRevokedLocalState (one transaction
                                          over all V1 stores + status reset)
  src/core/revocation/flow.ts        NEW: createRevocationCleanup state machine — receipt fetch,
                                          verify, remove owned rules, tombstone, ack, wipe; retry
                                          with the same ackRequestId; stale-tombstone replacement
  src/core/sync/uninstall.ts         NEW: parseUninstallSignal, validateUninstallSignal (pinned-base
                                          URL prefix + 24-byte base64url capability)
  src/core/api/client.ts             + sendRevocationReceiptRequest, sendRevocationAckRequest,
                                          sendUnpairRequest
  src/core/api/schemas.ts            + parseRevocationAckResponse, parseUnpairRequestResponse
  src/core/filtering/ruleManager.ts  + removeAllOwnedRules (dynamic-rule removal + readback verify)
  src/core/persistence/repositories.ts  + META_KEYS.uninstallSignal, unpairRequest
  src/core/browser.ts                + optional RuntimeApiLike.setUninstallURL
  src/core/messages.ts               + MESSAGE_UNPAIR_REQUEST
  src/core/sync/coordinator.ts       + revocation cleanup wiring (DEVICE_REVOKED branch, pending
                                          check in sync, startup skip), uninstall signal store and
                                          re-apply, requestUnpair
  src/core/pairing/flow.ts           CHANGED: pin transaction clears the cleanupPending store and
                                          deletes unpairRequest/uninstallSignal meta on a new pairing
  src/core/runtime.ts                + MX_UNPAIR_REQUEST routing; setUninstallURL wired into the
                                          default coordinator
  tests/unit/revocation.test.mjs     NEW: 15 tests against an in-process protocol peer
  tests/unit/runtime.test.mjs        CHANGED: +2 unpair-routing tests
```

## 2. Receiver side: receipt format and verification

`receipt.ts` mirrors backend `buildRevocationReceipt` (`functions/browser-extension/protocol.js`):
protocol `myexodus-revocation-v1`, signed JSON with exactly nine keys — `protocol`,
`receiptId` (UUID), `deviceId`, `accountUid`, `policyEpoch` (UUID), `revokedAtServerMs`
(non-negative safe integer), `reasonCode` (`android_revoked`,
`android_key_epoch_rotated`, `approved_unpair`), `controlKeyId`, and `signature`
(base64url P-1363 P-256 over the JCS of the eight unsigned fields). `parseRevocationReceipt`
is strict on shape and bindings; `verifyRevocationReceipt` checks `controlKeyId`, re-checks
the bindings (`deviceId`, `accountUid`, `policyEpoch`), decodes the 64-byte signature and
verifies it against the pinned control key (`PUBLIC_CONFIG.controlKey`). Any parse throw
or failed verify is the closed cleanup code `receipt_invalid` — destructive cleanup never
starts from an unverified receipt.

## 3. Revocation-scope tickets and cleanup flow (§4.14, §8.10)

- **Ticket scope guard (client side).** `performSignedRequest` refuses a `revocation`-scope
  ticket for any route other than the exact `GET /api/v1/browser/devices/{id}/revocation-receipt`
  and `POST /api/v1/browser/devices/{id}/revocation-ack` (`isRevocationScopeRoute`) with
  `BrowserApiError('REVOCATION_SCOPE_NOT_PERMITTED')` before any network call.
- **Trigger.** A `/sync` receiving HTTP 410 `DEVICE_REVOKED` patches status
  `deviceAuthorization: 'revoked'`, clears retry state, calls the cleanup flow, and returns
  `{status: 'revoked', code: 'DEVICE_REVOKED'}`. Invalid signature, expired ticket,
  unknown device, disabled account and temporary API failure stay distinct API error codes
  elsewhere; only `DEVICE_REVOKED` enters the cleanup path.
- **Cleanup sequence (`createRevocationCleanup`).** Fresh attempt: load usable device keys
  → enrollment must match device ID and policy epoch → request the revocation receipt with
  a `revocation`-scope ticket → parse + verify against pinned control key + expected
  `{deviceId, policyEpoch, accountUid}` → `ruleManager.removeAllOwnedRules()` (dynamic
  rule removal + readback verifying zero owned rules remain) → write the tombstone
  (`receiptId`, device/account/epoch, `revokedAtServerMs`, `reasonCode`, a new
  `ackRequestId`, `recordedAtLocalMs`) → send `revocation-ack` with
  `{receiptId, cleanupVerified: true, remainingOwnedDynamicRuleCount: 0, requestId}` →
  on success `wipeRevokedLocalState` (one transaction clearing all nine V1 stores and
  resetting the stored status to the initial unpaired snapshot) → `completed`.
- **Tombstone retry.** If the ack fails after rule removal, the tombstone survives and the
  outcome is `ack_pending`. Every later `sync()` and `startup()` sees
  `isRevocationPending` (tombstone present, or stored status `deviceAuthorization === 'revoked'`
  with no active keys) and retries cleanup instead of syncing: it re-removes owned rules,
  resends the identical ack (`ackRequestId` + `receiptId`), and only wipes after success.
  Rules are never re-enabled while cleanup is pending; startup skips
  `ruleManager.recoverOnStartup()` in that state.
- **Stale tombstone.** `RECEIPT_MISMATCH` or `NOT_FOUND` on ack (or a tombstone whose
  device ID no longer matches the active keys) discards the tombstone and runs the fresh
  path, re-fetching the current receipt.
- **Closed cleanup codes.** `completed`, `ack_pending`, `receipt_unavailable`,
  `receipt_invalid`, `rule_removal_failed`, `keys_unusable`, `not_paired`, `not_revoked`,
  `storage_unavailable`, `unexpected`. `SCOPE_NOT_PERMITTED` on the receipt request means
  the device is not actually revoked → `not_revoked` with no local damage. While pending,
  `sync()` returns `{status: 'revoked', code: <cleanup code>}`; after a completed wipe the
  next sync returns `not_paired` with no network traffic.

## 4. Unpair request (§8.10)

`coordinator.requestUnpair()` sends the normal-scope `POST /unpair-request` signed with the
active device key (`{requestId, reasonCode: 'user_requested'}`; backend validates the UUID
and reason code and returns `{status: 'pending_android_approval', requestId}`). It does not
revoke locally and never deletes keys or rules — Android approval and the signed receipt
remain the only path to revocation. On success it stores
`META_KEYS.unpairRequest = {requestId, requestedAtLocalMs}` (best effort); the Step 14
options page surfaces it and wires the Request unpair button
(`browser-extension-status-permissions.md` §7, ADR #373). Failure mapping: `DEVICE_REVOKED` → patch status revoked +
`{ok:false, reason:'revoked'}`; `DEVICE_STATE_CONFLICT` → `not_paired`; `TICKET_INVALID` /
`NOT_FOUND` → `recovery_required`; retryable → `retryable_failure`; other API code → that
code as reason; non-API failure → `permanent_failure`. Not paired, recovery-required keys
or a pending revocation cleanup short-circuit before any network call. The runtime routes
`MX_UNPAIR_REQUEST` to `coordinator.requestUnpair()` (a coordinator without the method
answers `{ok:false, reason:'not_available'}`).

A phone decision (deny or approve) does not clear the extension's local `unpairRequest` meta: the
`/sync` response carries no pending-unpair field, so after a deny the options page keeps showing
the pending state ("Pending unpair / Unpair request sent…") and its Request unpair button stays
disabled until a new pairing clears the meta; the runtime message `MX_UNPAIR_REQUEST` still sends
a fresh request (live #186 deny leg, `browser-extension-release-validation.md` §6.1).

## 5. Uninstall signal (§4.14)

`/sync` returns `uninstallSignalUrl` + `uninstallSignalExpiresAtServerMs` only when the VPS
issues or rotates the 192-bit capability (absent or within 14 days of expiry; rotation and
expiry are server-side). The extension accepts a pair only when the URL starts with the
pinned `apiBaseUrl` + `/api/v1/browser/uninstall-signal/` and the suffix decodes to exactly
24 base64url bytes (`validateUninstallSignal`); invalid or half-null values are ignored.
On a valid signal the coordinator stores it in `META_KEYS.uninstallSignal` and calls
`runtime.setUninstallURL(url)` only when the browser implements it (optional in
`RuntimeApiLike`; wrapped in try/catch). Each sync re-applies the stored URL first
(`reapplyStoredUninstallUrl`) so a worker restart keeps the capability, and a pairing pin
clears both meta keys along with the cleanup tombstone.

#187 (ADR #378, Rev 2.3): on the server the consumed signal now queues its closed wake
`{v:'1', type:'PARTNER_UNINSTALL_SIGNAL', id, pairId}` only to active pairs
protection-visible to the account (`protectionVisibleForPair` on
`categorySharingConsent/{uid}` — the browser-rule partner selection, ADR #286); no active
pair → job `CANCELLED` (`RELATION_REVOKED`), active pairs but none protection-visible →
`CANCELLED` (`NO_BROWSER_PARTNER`). The extension side is unchanged. The Android phone
renders the wake locally with the fixed sentence "The browser on the laptop reported a
removal signal." (owner directive 2026-12-30 supersedes the plan §14.3 "A desktop browser …"
wording, ADR #382) and persists a feed row so the alert also shows in Recent activity and
Rules & blocks. Production deploy of this backend change is owner-gated.

## 6. Presence

No new route or field: presence is updated by the combined `/sync` request (the 15-minute
`mx-sync` alarm, startup/installed, online listener and `MX_SYNC_NOW`). On every verified
sync the coordinator writes `presence: 'active_recently_seen'` and the local check-in
anchor; `applyLocalElapsedDowngrades` flips it to `not_recently_connected` after 90 minutes
of local elapsed time without a successful sync (`PRESENCE_SILENCE_MS`, Step 11). The
VPS-side `lastSeenAt` coalescing, 90-minute partner-UI threshold and "no partner alert on
silence" rule are backend behavior (functions/browser-extension, ADR #360-era backend work).

## 7. Tests and verification (2026-12-28)

`npm test` 245/245 (17 new: 15 in `revocation.test.mjs`, 2 in `runtime.test.mjs`),
`npm run test:crypto-vectors` 11/11, `npm run test:dataset` 18/18, `npm run typecheck`
exit 0, `npm run lint` `lint ok: 63 TypeScript files, 4 HTML pages, 2 manifests`,
`npm run build` chromium + firefox v0.1.0.

- Receipt parse/verify bindings, tamper and 12 malformed shapes — `revocation.test.mjs` 1.
- Uninstall signal validation and `parseUninstallSignal` — test 2.
- `removeAllOwnedRules` removal + readback failure codes — test 3.
- Client refuses revocation-scope tickets outside receipt/ack — test 4.
- Full cleanup sequence + wipe + second attempt `not_paired` — test 5.
- Foreign-signed or wrong-device receipt → `receipt_invalid`, nothing changed — test 6.
- Ack failure keeps tombstone, retries identical ack, then wipes — test 7.
- Stale tombstone (`RECEIPT_MISMATCH`) replaced with fresh receipt; mismatched-device
  tombstone replaced — test 8.
- `not_revoked` (scope denied) and `receipt_unavailable` (404/503/network) leave local
  state intact — test 9.
- Rule-removal failure → no ack, no tombstone, keys intact — test 10.
- Revoked `/sync` runs one cleanup (challenge scopes: normal sync → revocation receipt →
  revocation ack), leaves extension unpaired, next sync zero traffic — test 11.
- Failed ack across syncs: identical retry body/requestId, then wipe — test 12.
- `startup()` skips rule recovery while pending, then recovers after wipe — test 13.
- Uninstall signal store/re-apply/ignore-invalid/no-hook behavior — test 14.
- `requestUnpair` success + local meta + all failure mappings — test 15.
- `MX_UNPAIR_REQUEST` routing: handleRuntimeMessage outcomes and sender-gated listener —
  `runtime.test.mjs` 12–13.

§12.5 (revoked-while-offline receipt-only cleanup, normal tickets denied, idempotent retry)
is a backend/E2E requirement; the unit tests mirror it against an in-process peer that
reproduces the backend challenge/route contract (`routes-device.js`).

## Open / honest limits

- **No diagnostics rows yet** — cleanup codes are returned as closed tokens; the extension
  telemetry rail lands at Steps 13–14 (`diagnostics-coverage.md`).
- **No real-browser or live-VPS leg yet** — all coverage is Node + fake-indexeddb +
  in-process protocol peer; packed Chrome 150 / Firefox 162 (D7) and the Android-initiated
  revoke leg on the X6532 are Step 15 (physical-device-proof gate). Live #186 legs (unpair deny,
  approve → revoked cleanup + ack, uninstall signal + replay) passed 2026-12-28/29 —
  `browser-extension-release-validation.md` §6.1.
- **Unpair pending state UI shipped in Step 14** — the options page shows `pendingUnpair` and
  sends `MX_UNPAIR_REQUEST` (ADR #373); live-browser coverage is Step 15. A phone deny does not
  clear the local `pendingUnpair` meta (see §4) — the requested-unpair state stays visible until
  a new pairing.
- **`setUninstallURL`** is applied only where the browser API exists and only while the
  worker is alive; the VPS consumes the capability atomically (backend). Absence of a
  callback proves nothing (plan §4.14) — the extension makes no claim about it.
- **Re-pair wipes revocation leftovers** — the pairing pin transaction clears the
  cleanupPending store and the unpair/uninstall meta keys so a re-paired browser starts
  with no stale tombstone.
- D5 SafeSearch shipped 2026-12-28/29 (ADR #376 search-engine rewrite rules; ADR #377 YouTube
  Restricted Mode) — `app/docs/browser-extension-safesearch-addendum.md`.
