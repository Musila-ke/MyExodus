# Browser Extension — Step 3 Backend API Contract and Database Model

Plan: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 3
("API contracts and database model"), Rev 2.0 as amended by Revision 2.1 (ADR #360), owner
decisions D1–D12 (`app/plans/myexodus-desktop-browser-accountability-owner-decisions-2026-12-27.md`).
Implementation: `functions/browser-extension/` (D1 — Firebase Functions project `myexodus-53804`,
HTTP rewrite `/api/v1/**` → `mxBrowserApi`, see `firebase.json`). Verified 2026-12-27 on `dev`:

- `functions/`: `npm test` 334/334; `npm run test:browser-extension` 32/32 (Firestore emulator,
  `functions/emulator-test/browser-extension.emulator.js`); `npm run test:rules` 18/18.
- No challenge-nonce collection and no per-poll durable nonce record exist (asserted by exact
  `listCollections` in emulator test 1; challenge is stateless — same `requestId` twice succeeds,
  test 20).
- #187 browser partner alerts (ADR #378, Rev 2.3), verified 2026-12-29: `npm test` 335/335,
  `npm run test:browser-extension` 35/35 (uninstall recipient routing + cancel reasons, /sync
  loss-transition matrix, permission-alert dispatch + sweep); **deployed 2026-12-29** —
  `browserPermissionNotifyTrigger` + `browserPermissionNotifySweep` created,
  `browserUninstallNotifyTrigger`/`browserUninstallNotifySweep`/`mxBrowserApi` (and the other
  exported functions) updated, `firestore.indexes.json` composite index deployed; live legs
  PASSED same day (`browser-extension-release-validation.md` §6.2).

## 1. Code map

| File | Responsibility |
|---|---|
| `http.js` | Strict route table (20 routes), CORS transport policy, exact-JCS body parsing, request-ID rules, response shaping, error contract, central request/rejection logging |
| `index.js` | Env-derived deps (`MX_BROWSER_CONTROL_KEY_*`, `MX_BROWSER_TICKET_KEYS`, `MX_BROWSER_CHROMIUM_EXTENSION_IDS`, `MX_PUBLIC_BASE_URL`), Cloud Functions adapter, uninstall + permission-alert trigger/sweep wiring |
| `errors.js` | Closed error catalogue `{ code → [status, message] }`, `retryable = status 429/503` |
| `auth.js` | `authenticateAndroid` (Firebase ID token, revocation check, active profile), `verifyDeviceRequest` (ticket + device signature), fixed-window rate limits, time proofs |
| `protocol.js` / `crypto.js` | HMAC tickets, signing messages, time proofs, revocation receipts, P-256/JCS helpers (Step 2 — Android + extension mirrors share the same vectors) |
| `store.js` | Collections, constants, idempotency doc-id/record/replay, account-timezone day/hour buckets, device list item, cursor codec, revocation builder |
| `routes-public.js` | Pairing create/poll/complete, dataset manifest/pack, uninstall landing callback |
| `routes-device.js` | Device challenge, sync (queues browser permission-loss alert jobs, #187), ack, unpair-request, revocation-receipt, revocation-ack |
| `routes-telemetry.js` | Approximate block-page telemetry ingestion (+ #217 per-host `sites` rows for `personal_rule`, #220 SITE_BLOCKED alert jobs) |
| `routes-android-pairing.js` | Policy-key registration/rotation, pairing approval |
| `routes-android-devices.js` | Device list, policy publish, revoke, unpair decision |
| `routes-partner.js` | Partner category summary (+ #217 `sites` hosts with counts) |
| `browser-alerts.js` | #187 browser partner alerts: recipient selection (`eligiblePartnersOf` via `protectionVisibleForPair`), `permissionLossKinds` transition matrix, shared `dispatchToPartners`, permission-alert job notify/sweep (kinds `HOST_ACCESS_LOST`/`PRIVATE_WINDOW_LOST`/`SITE_BLOCKED`), trigger/sweep wiring |
| `uninstall.js` | Uninstall capability issue/consume, notify job (routed through `browser-alerts`), sweep, triggers |
| `observe.js` | `hashForLog` (sha256 hex slice 0..12) and `logEvent` (structured closed-token logs; `deps.log` injectable) |
| `validators.js` / `json.js` | Exact-key set checks, JCS canonicalization, strict JSON parser |

## 2. Route table (20 routes)

Every route except `GET /api/v1/browser/uninstall-signal/:capability` requires a UUID
`x-mx-request-id` header (invalid/missing → 400 `VALIDATION_FAILED`). JSON routes require
`content-type: application/json`, fatal UTF-8, strict JSON, plain object and
`canonicalize(body) === text` (JCS exact) — otherwise 400 `MALFORMED_REQUEST`. When
`body.requestId` is present it must equal the header request ID. Non-JSON routes reject a
non-empty body (`MALFORMED_REQUEST`). Default body cap 64 KiB (`MALFORMED_REQUEST` above);
approve and publishPolicy cap 2 MiB.

| Method + path | Auth | Handler |
|---|---|---|
| `POST /api/v1/browser/pairing-sessions` | public | `createPairingSession` |
| `GET /api/v1/browser/pairing-sessions/:sessionId` | `x-mx-pairing-capability` | `pollPairingSession` |
| `POST /api/v1/browser/pairing-sessions/:sessionId/complete` | `x-mx-pairing-capability` | `completePairing` |
| `GET /api/v1/browser/datasets/current/manifest` | public | `getCurrentManifest` |
| `GET /api/v1/browser/datasets/:version/pack.ndjson.gz` | public | `getDatasetPack` |
| `GET /api/v1/browser/uninstall-signal/:capability` | capability in path; `skipRequestId` | `uninstallSignal` |
| `POST /api/v1/browser/devices/:deviceId/challenge` | `x-mx-challenge-signature` over the challenge body | `issueChallenge` |
| `POST /api/v1/browser/devices/:deviceId/sync` | ticket (`normal`) + `x-mx-device-signature` | `syncDevice` |
| `POST /api/v1/browser/devices/:deviceId/ack` | ticket (`normal`) + device signature | `ackActivation` |
| `POST /api/v1/browser/devices/:deviceId/events` | ticket (`normal`) + device signature | `ingestEvents` |
| `POST /api/v1/browser/devices/:deviceId/unpair-request` | ticket (`normal`) + device signature | `requestUnpair` |
| `GET /api/v1/browser/devices/:deviceId/revocation-receipt` | ticket (`revocation`) + device signature | `getRevocationReceipt` |
| `POST /api/v1/browser/devices/:deviceId/revocation-ack` | ticket (`revocation`) + device signature | `ackRevocation` |
| `POST /api/v1/android/browser-policy-key` | Firebase Bearer | `registerPolicyKey` |
| `POST /api/v1/android/browser-pairing-sessions/:sessionId/approve` | Firebase Bearer | `approvePairing` |
| `GET /api/v1/android/browser-devices` | Firebase Bearer | `listDevices` |
| `POST /api/v1/android/browser-devices/:deviceId/policy` | Firebase Bearer | `publishPolicy` |
| `POST /api/v1/android/browser-devices/:deviceId/revoke` | Firebase Bearer | `revokeDevice` |
| `POST /api/v1/android/browser-devices/:deviceId/unpair-decision` | Firebase Bearer | `unpairDecision` |
| `GET /api/v1/partner/browser-summary` | Firebase Bearer | `partnerSummary` |

Path params are pattern-validated (`deviceId` lowercase UUID, `sessionId` 32 base64url chars,
`version` u64 decimal, `capability` `[A-Za-z0-9_-]{1,128}`). Unknown path → 404 `NOT_FOUND`;
wrong method → 405 `METHOD_NOT_ALLOWED` + `allow: <methods>, OPTIONS`.

## 3. Authentication layers

- **Android routes.** `Bearer` Firebase ID token, `verifyIdToken(token, true)` (revocation
  check). `deletionJobs/{uid}` exists → 403 `ACCOUNT_DELETING`; profile `users/{uid}` missing or
  `status !== 'ACTIVE'` → 403 `PROFILE_NOT_ACTIVE`. The account UID comes only from the token;
  the device ID comes from the route and must belong to that account (`FORBIDDEN` otherwise).
- **Pairing capability.** 256-bit random capability returned once at create; only its
  sha256 is stored on the session; poll/complete compare with `timingSafeEqual`.
- **Device request (stateless ticket).** Challenge (`POST .../challenge`) verifies
  `x-mx-challenge-signature` = P-256 P1363 signature over
  `challengeSigningMessage(deviceId, sha256Hex(JCS(challengeBody)), requestId)` with the
  device's registered `browserSigningPublicKey`. The response ticket (`ticketKeyId.payload.mac`)
  is an HMAC-SHA-256 over the 11-key payload `{protocol, keyId, deviceId, method, path,
  bodySha256, requestId, clientNonce, challengeNonce, expiresAtServerMs, scope}`; lifetime
  120 s (`TICKET_LIFETIME_MS`). No server-side nonce record is written — the ticket is
  self-authenticating and stateless.
  `verifyDeviceRequest` checks the ticket HMAC + expiry (a key with
  `retireAtServerMs <= now` is refused), then the bindings (device, request ID, method,
  canonical path + sorted query, body sha256, scope; a binding mismatch on
  method/path/body is 409 `IDEMPOTENCY_CONFLICT`, scope mismatch 403 `SCOPE_NOT_PERMITTED`),
  then the device signature over `requestSigningMessage(method, canonicalPath, bodySha256,
  deviceId, requestId, ticket)`. `normal` scope needs `deviceStatus === 'paired'` (revoked →
  410 `DEVICE_REVOKED`); `revocation` scope is permitted only on `revocation-receipt`/`revocation-ack`
  for a revoked device. The challenge route allows only the route table for the scope it grants.
- **Signed server time.** Every pairing/device response that carries `serverTimeMs` also carries
  `serverTimeProof` (`myexodus-browser-time-v1`, signed by the control P-256 key).
- **Revocation receipt.** `myexodus-revocation-v1`, control-key signed, closed reason set
  `android_revoked | android_key_epoch_rotated | approved_unpair` (see §13.2).

## 4. Error contract

All errors are `{ "error": { "code", "message", "retryable", "correlationId" } }` where
`correlationId` is the request ID (header when valid, else a server UUID); `retryable` is
`true` only for 429 and 503. A `RATE_LIMITED` response also carries `retry-after` (seconds,
when > 0). An unexpected handler exception returns 503 `SERVICE_UNAVAILABLE` and logs
`request_failed` (exception class name only, never the message).

Closed code set (`errors.js`): 400 `MALFORMED_REQUEST`, `VALIDATION_FAILED`,
`SAS_NOT_CONFIRMED`; 401 `UNAUTHENTICATED`, `TOKEN_INVALID`, `TICKET_INVALID`,
`TICKET_EXPIRED`, `DEVICE_PROOF_INVALID`, `KEY_PROOF_INVALID`, `PAIRING_CAPABILITY_INVALID`;
403 `FORBIDDEN`, `SCOPE_NOT_PERMITTED`, `REAUTH_REQUIRED`, `ACCOUNT_DELETING`,
`PROFILE_NOT_ACTIVE`; 404 `NOT_FOUND`; 405 `METHOD_NOT_ALLOWED`; 409 `IDEMPOTENCY_CONFLICT`,
`POLICY_REVISION_CONFLICT`, `PAIRING_CONSUMED`, `PAIRING_EXPIRED`, `PAIRING_STATE_INVALID`,
`POLICY_KEY_CONFLICT`, `UNPAIR_REQUEST_INVALID`, `DEVICE_STATE_CONFLICT`, `RECEIPT_MISMATCH`,
`REPLAY_DETECTED`, `POLICY_REVISION_INTEGRITY_CONFLICT`; 410 `DEVICE_REVOKED`; 422
`POLICY_ENVELOPE_INVALID`, `POLICY_CAPACITY_EXCEEDED`, `TELEMETRY_BATCH_TOO_LARGE`,
`TELEMETRY_DAILY_CAP`; 429 `RATE_LIMITED`; 503 `SERVICE_UNAVAILABLE`.

Response headers: `cache-control: no-store` everywhere except the dataset manifest
(`no-cache`) and pack (`public, max-age=31536000, immutable`, with `etag`).

## 5. CORS

CORS is transport policy, never authorization. Allowed origins: any `moz-extension://<uuid>`
(Firefox regex) or `chrome-extension://<id>` with `<id>` in `MX_BROWSER_CHROMIUM_EXTENSION_IDS`.
Allowed origins get `access-control-allow-origin: <origin>` echoed and
`access-control-expose-headers: etag, retry-after`; every response carries `vary: Origin`;
`access-control-allow-credentials` is never set. `OPTIONS` on a known path → 204 (allowed
origin also gets `allow-methods: GET, POST, OPTIONS`, `allow-headers` for the eight
`x-mx-*`/`authorization`/`content-type` headers, `max-age: 600`); unknown path → 404.

## 6. Rate limits

Fixed-window counters in `rate-limits/*` (shared `consumeLimit` in `functions/rate-window.js`);
IP buckets key on `sha256Hex(ip).slice(0, 24)` (raw IP never stored). All return 429
`RATE_LIMITED` with `retry-after` seconds to window end.

| Bucket | Limit / window |
|---|---|
| `browserPairingCreate_<ip>` | 60 / h |
| `browserPairingPoll_<ip>` | 600 / h |
| `browserPairingComplete_<ip>` | 600 / h |
| `browserPairingApprove_<uid>` | 120 / h |
| `browserPairingApproveIp_<ip>` | 600 / h |
| `browserChallengeIp_<ip>` | 600 / h |
| `browserChallengeDevice_<deviceId>` | 120 / h |

## 7. Database model (Firestore)

`firestore.rules` denies all client access to every `browser*` collection; only the Admin SDK
(Functions) reads/writes. Indexes are in `firestore.indexes.json`.

| Collection | Doc ID | Purpose / key fields |
|---|---|---|
| `browserAccounts` | `<uid>` | Policy key binding: `accountUid`, `policyKeyId`, `policyEpoch`, `policyPublicKey`, `policyKeyAlgorithm`, `keyRegisteredAtServerMs`, `createdAtServerMs`, `updatedAtServerMs`; optional `timeZone` (validated IANA, default `Africa/Nairobi`) |
| `browserPairingSessions` | `<sessionId>` (32 b64u) | `sessionId`, `deviceId`, `capabilityHash`, `serverNonce`, `protocolVersion`, browser fields + browser ECDH/signing public keys, `state` (`waiting_for_android` → `approved` → `completed`, or `cancelled`), `invalidAttempts`, `createdAtServerMs`, `expiresAtServerMs` (5 min); approval adds `androidUid`, `androidPolicyKeyId`, `androidPolicyPublicKey`, `policyEpoch`, `initialPolicyRevision`, `initialPolicyDigest`, `initialPolicyEnvelope`, `sasTranscript` (13 fields), `approvedAtServerMs`; completion adds `completedAtServerMs`, `completionRequestId`, `completionResult`; cancellation adds `cancelledAtServerMs`, `cancelReason: 'too_many_invalid_attempts'` |
| `browserDevices` | `<deviceId>` (UUID assigned at create) | Device record: `accountUid`, browser identity + public keys, `policyEpoch`, `androidPolicyKeyId`, `androidPolicyPublicKey`, `deviceStatus` (`paired` \| `revoked`), `activePolicyRevision`, `acknowledgedPolicyRevision`, `activeDatasetVersion`, `acknowledgedDatasetVersion`, `activeRuleDigest`, `activeRuleCount`, `lastActivationId`, `hostAccess`, `enforcement`, `privateWindowCoverage`, `createdAtServerMs`, `lastSeenAtServerMs`, `lastAckAtServerMs`, `pendingUnpairRequest` (`null` or `{unpairRequestId, requestId, reasonCode, requestedAtServerMs}`), `uninstallCapability` (`null` or `{hash, issuedAtServerMs, expiresAtServerMs}`), `revocation` (`null` or `{receiptId, revokedAtServerMs, reasonCode, receipt, ack}`), `uninstallSignalReceivedAtServerMs`, `pairingSessionId` |
| `browserDevicePolicies` | `<deviceId>` | Current envelope: `deviceId`, `policyEpoch`, `policyRevision`, `issuedAtUtc`, `envelope` (`{header, ciphertext}`), `storedAtServerMs` |
| `browserIdempotency` | `sha256Hex(principal).slice(0,24) + '__' + requestId` | `{method, path, bodyDigest, status, body, createdAtServerMs, expiresAtServerMs}` (35-day retention); replay returns stored `status`/`body`; method/path/bodyDigest mismatch → 409 `IDEMPOTENCY_CONFLICT` |
| `browserTelemetryBatches` | `<deviceId>__<batchId>` | Batch record: `batchId`, `deviceId`, `accountUid`, `policyRevision`, `bodyDigest`, `counts`, `response`, `receivedDay`, `createdAtServerMs`, `expiresAtServerMs` (35 days) |
| `browserTelemetryHourly` | `<deviceId>__<day>__<hour>` | `{deviceId, day, hour, counts, updatedAtServerMs}` (cap 20 per category per device-hour) |
| `browserTelemetryDeviceDaily` | `<deviceId>__<day>` | `{deviceId, accountUid, day, counts, updatedAtServerMs}` (cap 2,000 per category per device-day) |
| `browserTelemetryAccountDaily` | `<accountUid>__<day>` | `{accountUid, day, counts, updatedAtServerMs}` + `telemetryIncomplete: true` when a daily cap was hit — the partner summary reads this doc |
| `browserBlockSites` | `<accountUid>__<day>` | #217 (Decision 12 amendment 2026-12-31): `{accountUid, day, sites: {host: {count, lastReceivedAtServerMs}}, updatedAtServerMs}` — personal-rule block hosts per account-local received day, ≤50 distinct hosts/day; the partner summary reads this doc |
| `browserBlockAlertCooldowns` | `<accountUid>` | #220 `{accountUid, hosts: {host: lastQueuedMs}, updatedAtServerMs}` — 10-minute per-host quiet window for SITE_BLOCKED alert jobs; expired entries pruned on each write (full doc replace, never `merge: true` — merge deep-merges the nested map and resurrects pruned hosts) |
| `browserUninstallCapabilities` | `<sha256(capability)>` | `{deviceId, accountUid, createdAtServerMs, expiresAtServerMs, consumedAtServerMs}` (90-day lifetime, rotated by sync below 14 days; raw capability never stored) |
| `browserUninstallNotifications` | `<deviceId>` (one job per device) | `{deviceId, accountUid, notificationId, status: PENDING\|SENT\|FAILED\|CANCELLED, attempts, createdAtServerMs, updatedAtMs, lastSentAtMs?, cancelReason?}`; recipients = active pairs protection-visible to this account (#187) |
| `browserPermissionNotifications` | `<uuid>` (one job per loss kind per transition, #187; one per host per cooldown window for #220) | `{deviceId, accountUid, kind: HOST_ACCESS_LOST\|PRIVATE_WINDOW_LOST\|SITE_BLOCKED, host? (SITE_BLOCKED only), status: PENDING\|SENT\|FAILED\|CANCELLED, attempts, createdAtServerMs, updatedAtMs, lastSentAtMs?, cancelReason?}` |
| `browserDatasetCurrent` | `current` | `{manifest, datasetVersion, manifestText, etag}` |
| `browserDatasetPacks` | `<version>` | `{chunks, compressedBytes, sha256}` |
| `browserDatasetPackChunks` | `<version>__<index>` | `{dataBase64}` |
| `rate-limits` | `browserPairing*_*`, `browserChallenge*_*` | fixed-window counters |

`browserDevices` has index `(accountUid ASC, createdAtServerMs ASC, deviceId ASC)` for the
opaque cursor pagination (50/page). `browserUninstallNotifications` and
`browserPermissionNotifications` each have index `(status ASC, attempts ASC)` for the sweep.
The three `browserDataset*` documents are
written only by the Step 4 dataset publisher (`app/docs/browser-extension-dataset-publisher.md`);
the API only reads them for the manifest and pack routes.

### 7.1 Presence and derived fields

- `presenceCache` is an in-memory per-instance `Map(deviceId → lastSyncMs)`; sync updates it
  and writes `lastSeenAtServerMs` durably at most once per hour (`PRESENCE_WRITE_COALESCE_MS`).
- `deviceListItem` returns 18 fields: `deviceId, browserFamily, browserLabel, browserVersion,
  createdAtServerMs, lastSeenAtServerMs, presence, policyFreshness, deviceStatus, policyEpoch,
  activePolicyRevision, acknowledgedPolicyRevision, activeDatasetVersion,
  acknowledgedDatasetVersion, hostAccess, enforcement, pendingUnpairRequestId,
  uninstallSignalReceivedAtServerMs`.
- `presence` = `active_recently_seen` when last seen ≤ 90 min ago, else
  `not_recently_connected`; `policyFreshness` = `current` within 24 h, else `stale`.

## 8. Route behaviour notes

- **Pairing.** Create stores only the capability hash; invalid completions are counted only
  while `approved`; the 5th invalid completion cancels the session. Complete verifies the
  device proof over the transcript digest + request ID + server nonce; the transaction is
  exactly-once per `sessionId`: same `completionRequestId` replays the stored 201 body, a
  different request ID after completion → 409 `PAIRING_CONSUMED`; completion creates the
  device doc (paired, `activePolicyRevision = initialPolicyRevision`, ack fields `null`,
  host/access `unknown`, `privateWindowCoverage: 'unknown'`) and the initial policy doc
  in the same transaction.
- **Policy key.** `registered` (fresh), `already_registered` (same epoch, same key → 200),
  409 `POLICY_KEY_CONFLICT` (same epoch, different key), or a new epoch rotation: requires
  recent authentication (`auth_time` within 300 s via `isRecentAuthentication`) → 403
  `REAUTH_REQUIRED`; revokes every other non-revoked device of the account with reason
  `android_key_epoch_rotated` and clears their presence cache entries.
- **Approve.** Requires `sasConfirmed === true`, valid `initialPolicyEnvelope` whose header
  matches `uid/deviceId/policyEpoch/androidPolicyKeyId`, account policy epoch/key match, and
  the 512 KiB ciphertext cap. Re-approval of an already-approved session with identical
  fields is idempotent 200; differing fields → 409 `PAIRING_STATE_INVALID`.
- **Publish.** Revision must be ≥ stored (`POLICY_REVISION_CONFLICT` below; equal revision
  with a byte-different envelope → 409 `POLICY_REVISION_INTEGRITY_CONFLICT`; equal with an
  identical envelope is idempotent 200). Revoked device → 409 `DEVICE_STATE_CONFLICT`.
- **Sync.** Updates changed browser/permission/active fields, coalesces durable last-seen to
  1 h, rotates the uninstall capability when missing/under 14 days, returns the stored policy
  envelope when the browser is behind the current epoch/revision, returns the dataset manifest
  when the browser is behind the current dataset version, and returns `serverTimeProof`.
  #187: a real permission-loss transition (`hostAccess` `all_sites` → `restricted`|`missing`
  = `HOST_ACCESS_LOST`; `privateWindowCoverage` `covered` → `not_covered` =
  `PRIVATE_WINDOW_LOST`) writes one `browserPermissionNotifications/{uuid}` job per kind in
  the same transaction as the device patch. `unknown` on either side never fires; regain,
  `restricted` → `missing`, unchanged values and enforcement changes never fire.
- **Telemetry.** One batch = 1–4 unique categories with `countDelta` 1..500
  (> 500 → 422 `TELEMETRY_BATCH_TOO_LARGE`). Buckets are account-local (`timeZone` on the
  account doc): hourly cap 20 per device/category → 429 + `retry-after` seconds to the next
  local hour; daily cap 2,000 per device/category → 422 `TELEMETRY_DAILY_CAP` and
  `telemetryIncomplete: true` merged on the account-day doc. Duplicate `batchId` with the
  same body digest returns the stored 200 with `duplicate: true`.
  #217: the body may also carry `sites` (`[{host, countDelta}]`, 1–50 unique rows,
  `countDelta` 1..500, host validated by `isSiteHost` — the same lowercase-label contract as
  the extension compiler) only when `counts` includes `personal_rule`. Sites accumulate on
  the account-day `browserBlockSites` doc (new hosts skipped once 50 distinct hosts exist for
  the day). Inside the same transaction #220 queues one `SITE_BLOCKED` job per host not in
  `browserBlockAlertCooldowns` and refreshes that doc (10-minute per-host quiet window);
  a `permission_alert_queued` log line per queued job carries `device` (hashed) and `kind`
  only — the host is never logged server-side.
- **Revocation.** Revoke records a signed receipt and clears the presence entry; repeat
  revoke returns `alreadyRevoked: true`. Unpair decision: `deny` clears the pending request;
  `approve` revokes with receipt reason `approved_unpair`. Revocation-scope receipt fetch
  returns the signed receipt; revocation-ack requires `cleanupVerified === true` and the
  matching `receiptId` (`RECEIPT_MISMATCH` otherwise), stores `{ack}`, and is idempotent.
- **Partner summary.** `GET /api/v1/partner/browser-summary[?pairId=]` resolves the subject
  from `pairings` (active pair containing the caller): explicit `pairId` must be active and
  include the caller (403 otherwise); without it exactly one active pair is required (0 → 403
  `FORBIDDEN`, > 1 → 400 `VALIDATION_FAILED`). Returns account-timezone `receivedDay`, the
  fixed four-category list `adult, gambling, social, personal_rule` (count 0 when absent),
  `metric: 'reported_block_page_displays'`, `approximate: true`, `telemetryIncomplete`.
  #217: also `sites` — up to 20 `{host, count, lastReceivedAtMs}` entries from the day's
  `browserBlockSites` doc, newest-received first (`lastReceivedAtMs` desc, then host asc);
  hosts with count ≤ 0 are omitted. The field stays in the response; the Android category
  report no longer renders it (owner directive 2026-12-31, ADR #385 — personal-rule blocks
  arrive as SITE_BLOCKED notifications and the browser counters merge into the phone digest
  hero counters).
- **Dataset.** Manifest: 304 on `if-none-match === etag`, 200 `application/json` otherwise;
  missing doc → 404; malformed doc → 503. Pack: `etag = "<sha256>"`, 304 on match, else the
  concatenated chunk bytes verified for length + sha256 (mismatch/missing chunk → 503).
- **Uninstall callback.** Always 200 with the static landing HTML (no scripts/redirects);
  outcome is `consumed | already_consumed | expired | invalid`. Consumed atomically marks the
  capability, records `uninstallSignalReceivedAtServerMs` (first time), and creates one
  notification job (`browserUninstallNotifications/<deviceId>`). The `onDocumentCreated`
  trigger and the 5-minute sweep dispatch a closed wake `{v:'1', type:
  'PARTNER_UNINSTALL_SIGNAL', id, pairId}` to each **protection-visible** active partner's
  eligible FCM installations (#187: filtered by `protectionVisibleForPair` on
  `categorySharingConsent/{accountUid}` — `protectionSharing === true` and pairId in
  `protectionPairIds`; a legacy doc without the array keeps all active pairs; ≤20
  installations checked per partner; failed sends increment attempts, invalid tokens are
  marked stale); no active pair → `CANCELLED` (`RELATION_REVOKED`); active pairs but none
  protection-visible → `CANCELLED` (`NO_BROWSER_PARTNER`); 5 attempts without a send →
  `FAILED`.
- **Browser permission alerts (#187).** `browserPermissionNotifications/{uuid}` jobs use the
  same `eligiblePartnersOf` filter, trigger and 5-minute sweep; wake `{v:'1', type:
  'PARTNER_BROWSER_ALERT', id, kind, pairId}` (`kind` closed set `HOST_ACCESS_LOST` |
  `PRIVATE_WINDOW_LOST`); same cancel reasons and attempt limit as uninstall.
  #220 adds kind `SITE_BLOCKED`, queued from the telemetry ingest transaction (see Telemetry):
  the wake is `{v:'1', type:'PARTNER_BROWSER_ALERT', id, kind:'SITE_BLOCKED', host, pairId}` —
  `host` is carried only for this kind and permission-loss wakes never include it. Job doc
  adds `host` for this kind only.
  **Decision 12 amendment (owner directive 2026-12-31):** the personal-rule host is the one
  and only user content the browser rail shares with the partner — it appears in the partner
  summary `sites` list and in the SITE_BLOCKED wake/notification, with its block count and
  last-received time. Category-list blocks never carry a host; URLs, paths, page titles and
  referrers are still never collected or sent.

## 9. Idempotency

- Request-level: every mutating authenticated route computes
  `bodyDigest = sha256Hex(rawBody)` and an idempotency doc keyed by
  `principal` (Android uid / device ID) + `requestId`; same request + byte-identical body
  replays the stored status/body; same request ID with a different method/path/body →
  409 `IDEMPOTENCY_CONFLICT`. Because bodies are JCS-canonical and the digest is over the raw
  bytes, an ECDSA-randomized proof means a re-signed retry is a different body — the retry
  path for clients is a fresh `requestId` (see §13.4).
- Telemetry additionally dedupes by `batchId` for 35 days independent of the request ID.

## 10. Observability (ADR #349 gate #5, plan §14.2)

Structured logs via `observe.js` `logEvent(deps, level, event, fields)` — payload always
carries `area: 'browserApi'`; tests inject `deps.log` (`{info, warn, error}`), production
falls back to the firebase-functions `logger`. Account/device/session identifiers are hashed
(`hashForLog` = sha256 hex slice 0..12). Never logged: request paths (the uninstall route
carries its capability in the URL), capabilities, tickets, tokens, nonces or request IDs.

| Event | Level | Fields |
|---|---|---|
| `request` | info | `route` (`METHOD /template`, or `unmatched`), `status` |
| `request_rejected` | warn | `route`, `status`, `code` (closed error code) |
| `request_failed` | error | `route`, `name` (exception class) |
| `pairing_session_created` | info | `device` |
| `pairing_cancelled` | info | `session` |
| `pairing_completed` / `pairing_complete_replay` | info | `device` |
| `pairing_approved` | info | `account`, `device` |
| `pairing_approve_replay` | info | `account` |
| `policy_key_registered` | info | `account`, `status`, `rotated`, `replayed`, `revokedDevices` |
| `policy_published` | info | `device`, `revision`, `stored`, `replayed` |
| `device_revoked` | info | `device`, `reason`, `alreadyRevoked`, `replayed` |
| `unpair_decision` | info | `device`, `decision`, `replayed` |
| `activation_acked` | info | `device` |
| `unpair_requested` | info | `device` |
| `revocation_acked` | info | `device` |
| `device_permission_changed` | info | `device`, `hostAccess`, `enforcement`, `privateWindowCoverage` |
| `telemetry_ingested` | info | `device`, `duplicate` |
| `telemetry_replayed` | info | `device` |
| `uninstall_signal` | info | `outcome` (`consumed \| already_consumed \| expired \| invalid`) |
| `uninstall_notify` | info | `device`, `status`, `sent` |
| `uninstall_wake_failed` | warn | `reason` (closed token) |
| `uninstall_sweep` | info | `examined`, `sent` |
| `uninstall_sweep_entry_failed` | warn | `reason` (class name) |
| `permission_alert_queued` | info | `device`, `kind` (#187: one per loss job written on /sync; #220: one per SITE_BLOCKED job queued in telemetry ingest — host never logged) |
| `permission_alert_notify` | info | `device`, `kind`, `status`, `sent` |
| `permission_alert_wake_failed` | warn | `reason` (closed token) |
| `permission_alert_sweep` | info | `examined`, `sent` |
| `permission_alert_sweep_entry_failed` | warn | `reason` (class name) |

Rate limits and rejections surface through `request_rejected` (`code` + `route`); the
unexpected-exception path is `request_failed`. Emulator test 32 asserts these tokens, the
hashed identifiers and the absence of secrets in logs; the #187 permission-alert tests assert
`permission_alert_queued` / `permission_alert_notify`.

## 11. Configuration

`depsFromEnv` requires: `MX_BROWSER_CONTROL_KEY_ID` (key id) +
`MX_BROWSER_CONTROL_KEY_PKCS8_B64` (strict base64 PKCS8 EC prime256v1);
`MX_BROWSER_TICKET_KEYS` (JSON array of `{keyId, secret (base64url ≥32 bytes),
retireAtServerMs?}`, unique key IDs, first entry signs new tickets); optional
`MX_BROWSER_CHROMIUM_EXTENSION_IDS` (comma-separated `[a-p]{32}`) and `MX_PUBLIC_BASE_URL`
(https, default `https://myexodus-53804.web.app`). Missing/invalid config logs
`mxBrowserApi configuration missing or invalid` once and returns 503.

## 12. Where the plan's requirements are verified (Step 3 line)

Routes: tests 1–30 cover every route (pairing, approve, key register/rotate, list, publish,
revoke, unpair, sync, challenge, ack, events, partner summary, dataset manifest/pack,
uninstall signal/notify/sweep, revocation scope). Stateless HMAC tickets + no durable nonce:
tests 1, 20, 30. Idempotency: tests 6, 7, 12, 16, 21, 22. Strict schemas: tests 3, 4, 12,
13, 19, 22. Route authorization: tests 2, 9, 11, 13, 14, 15, 19, 30. CORS: test 31. Rate
limits: tests 5, 20, 23, 29. Error contract: `assertError` in every test. Observability: test 32.

## 13. Recorded decisions, deviations and open items

1. **Approve body requires `initialPolicyDigest`.** Plan §8.7's approve sample body omits the
   field, but the same section's SAS transcript and session fields include it; per the
   plan's definition it is the lowercase hex sha256 of the JCS initial policy object (not
   the envelope digest). The server validates the format, stores and transcribes it; the
   browser verifies it after decrypting the envelope (§8.6). Recorded as a contract detail,
   not a plan change.
2. **Receipt reason mapping.** The revoke request accepts `reasonCode` from
   `REVOKE_REASONS` including `account_recovery`, but the signed receipt's closed reason set
   is `android_revoked | android_key_epoch_rotated | approved_unpair`; `account_recovery`
   maps to `android_key_epoch_rotated` in both the stored revocation and the signed receipt.
3. **Epoch-rotation gate.** The plan's "existing account-recovery authorization" is
   implemented as the repo's recent-authentication gate (`auth_time` within 300 s,
   `guest-transition-logic`); stale auth → 403 `REAUTH_REQUIRED`.
4. **Byte-identical idempotent replay.** The plan's `bodyDigest` is `sha256Hex(rawBody)`.
   ECDSA proofs are randomized, so re-signing the same logical request yields a different raw
   body and therefore 409 `IDEMPOTENCY_CONFLICT`; clients retry with a fresh `requestId` (the
   policy-key route answers `already_registered` 200 for the same key on a new request ID).
5. **Envelope size cap.** Ciphertext ≤ 512 KiB → 422 `POLICY_CAPACITY_EXCEEDED`; request body
   cap 2 MiB on approve/publish.
6. **Same-revision integrity.** Equal revision with a different canonical envelope → 409
   `POLICY_REVISION_INTEGRITY_CONFLICT`; identical envelope is idempotent 200.
7. **Telemetry hourly cap semantics — OPEN for Step 13.** §8.12's "reject count deltas above
   20 per category/device/hour" is enforced against the receive-hour bucket in the account
   time zone (429 + `Retry-After` to the next local hour). Consequence: an offline coalesced
   batch carrying `countDelta > 20` for a category can never be accepted (the receive-hour
   bucket always fails the cap; retrying after the hour rollover still fails because the
   batch itself exceeds 20). The Step 13 outbox must either flush in ≤20-per-category chunks
   or this route rule must be revisited; recorded here so Step 13 decides it with evidence.
8. **`uninstall-signal` has no request-ID requirement** (`skipRequestId`): the browser opens
   the URL on uninstall, where custom headers cannot be sent.
9. **Registration returns 200** for `registered`, `already_registered` and idempotent replays
   (the plan does not mandate 201).
10. **Partner summary count metric** is `reported_block_page_displays` with `approximate:
    true`; the account time zone defaults to `Africa/Nairobi` when the account doc has no
    valid IANA zone.
11. **Browser partner alerts (#187, ADR #378, Rev 2.3).** Recipient selection reuses the
    existing protection-sharing selection instead of a new client flag: active pairs
    protection-visible via `protectionVisibleForPair(categorySharingConsent/{uid}, pairId)`
    (published by Android `CategoryRecipients.compute`, ADR #286). Cancel reasons are
    distinguished (`RELATION_REVOKED` = no active pairs; `NO_BROWSER_PARTNER` = active pairs
    but none protection-visible). Permission alerts fire only on real loss transitions
    (`HOST_ACCESS_LOST`, `PRIVATE_WINDOW_LOST`); `unknown` sides, regain and enforcement
    changes never fire (plan §14.3). Both alert families share `browser-alerts.js`
    (`eligiblePartnersOf`, `dispatchToPartners`). Deployed 2026-12-29 (functions + composite
    index); live legs PASSED same day (`browser-extension-release-validation.md` §6.2).
