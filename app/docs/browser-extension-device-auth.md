# Browser Extension Device Authentication (Step 6)

*Status 2026-12-28 — IMPLEMENTED (ADR #364). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 6, §4.10, §8.5, §8.7, §10.2, §8.14.*

This step implements the browser-side device identity and the authenticated device request
flow: non-extractable browser key generation and persistence, stateless ticket
verification/signing and the signed challenge + request client — verified against the real
VPS handler (`functions/browser-extension/http.js`) on the Firestore emulator. It does not
yet wire the client into the background/sync runtime (Step 11) and does not verify the
server time-proof signature (Step 11, once the VPS control public key is pinned in public
config).

## 1. Files (created / changed in Step 6)

```text
browser-extension/
  src/core/crypto/
    deviceKeys.ts            key generation, record schema, usability, recovery_required lifecycle
    requestSigner.ts         CHALLENGE/REQUEST signing messages, canonicalPath, P1363 signing, sha256HexOf
    schema.ts                + UUID_RE, KEY_ID_RE, SHA256_HEX_RE (mirrored from VPS validators.js)
  src/core/api/
    errors.ts                BrowserApiError + CLIENT_ERROR_CODES
    requestTicket.ts         verifyTicket, createClientNonce, createRequestId, isRevocationScopeRoute
    schemas.ts               challenge response / server time proof / error contract parsers
    client.ts                the only network module: fetchJson + sendSignedRequest
  src/core/persistence/
    repositories.ts          + generic store helpers (read/write/delete/readAllStoreRecords)
  tests/unit/
    deviceKeys.test.mjs      10 tests
    requestSigner.test.mjs    5 tests
    requestTicket.test.mjs    7 tests
    apiClient.test.mjs       11 tests
functions/
  emulator-test/browser-extension-step6.emulator.mjs   6 tests (real handler + Firestore emulator)
  package.json               + "test:browser-extension-step6"
```

## 2. Browser key lifecycle (plan §8.5, §10.2, §8.14)

`deviceKeys.ts` — `DeviceKeyRecord` exact 10 fields: `id` (= `deviceId`), `deviceId`,
`androidPolicyKeyId`, `policyEpoch`, `ecdhPublicKey`, `signingPublicKey`,
`ecdhPrivateKey: CryptoKey`, `signingPrivateKey: CryptoKey`, `createdAtMs`, `state`
(`active` | `recovery_required`). Stored in the IndexedDB `deviceKeys` store keyed by
`deviceId`.

- `createDeviceKeyRecord({deviceId, androidPolicyKeyId, policyEpoch, createdAtMs?})` validates
  the binding fields (lowercase UUID device ID and epoch, `KEY_ID_RE` key id, non-negative
  integer timestamp), then generates **two independent non-extractable P-256 Web Crypto
  key pairs**: ECDH (`deriveBits`) and ECDSA (`sign`/`verify`). Only the 65-byte
  uncompressed public points (`0x04 || X || Y`) are exported, as base64url.
- `isUsableDeviceKeyRecord(record)` requires `instanceof CryptoKey` for both private keys —
  not a duck-typed shape check — plus `type === 'private'`, `extractable === false`,
  algorithm P-256 ECDH/ECDSA and the required usage.
- `parseDeviceKeyRecord` is an exact-10-key schema check (extra/missing fields, uppercase
  UUIDs, malformed or compressed points, negative/fractional timestamps, unknown state or
  non-object private key material → `null`); `listDeviceKeyRecords` drops unparsable rows.
- `loadActiveDeviceKeys(db)` returns `{state:'usable', record}`, `{state:'unpaired'}` or
  `{state:'recovery_required'}`. It **never generates a replacement key**: when no usable
  `active` record exists but the stored status shows an enrolled device (`paired`,
  `disconnected` or `recovery_required`), it persists `state:'recovery_required'` on every
  stored record, writes `deviceAuthorization:'recovery_required'` to `meta.status`, and
  returns `recovery_required` (§8.5: re-pair and revoke the old device; §10.2 table).

## 3. Signed device request flow (plan §4.10, §8.7)

`sendSignedRequest(input)` in `src/core/api/client.ts` (the sole module permitted to call
`fetch`, enforced by `scripts/lint.mjs`):

1. **Input guards before any network call** — `scope` is `normal` (default) or `revocation`;
   `revocation` scope is accepted only for `GET …/revocation-receipt` or
   `POST …/revocation-ack` (`isRevocationScopeRoute`), else `REVOCATION_SCOPE_NOT_PERMITTED`;
   base URL must be `https://`; path must start `/api/v1/` with no `?`/`#`; GET with a body
   is rejected; `requestId` defaults to `crypto.randomUUID()` and must match `UUID_RE`.
   Callers pass an explicit `requestId` for body-carrying routes because the VPS requires
   `body.requestId === X-MX-Request-ID` (e.g. `unpair-request`, `revocation-ack`).
2. **Body bytes** — `canonicalize(body)` (RFC 8785 JCS) → UTF-8 bytes; SHA-256 hex of those
   exact bytes; GET/absent body hashes the empty byte string.
3. **Challenge** — body is the exact 6-key object `{method, path, requestId, bodySha256,
   scope, clientNonce}` (`clientNonce` = 32 random bytes base64url); challenge signature is
   P-256 ECDSA/SHA-256 P1363 (64 bytes, base64url) over the 6-line
   `MYEXODUS-BROWSER-CHALLENGE-V1` message; `POST /api/v1/browser/devices/{deviceId}/challenge`
   with `content-type`, `x-mx-device-id`, `x-mx-request-id`, `x-mx-challenge-signature`.
4. **Response schema** — `parseChallengeResponse` requires the exact 4-key envelope and a
   `serverTimeProof` bound to `{deviceId, requestId, serverTimeMs}` with a 64-byte P1363
   signature (structure only — signature verification against the pinned control key is
   Step 11). Any violation → `INVALID_RESPONSE`.
5. **Ticket verification** (`verifyTicket`, stateless, client-side) — exactly three
   dot-separated segments; key id matches `KEY_ID_RE` and the payload's `keyId`; MAC decodes
   to 32 bytes; payload decodes as strict UTF-8 JSON that is canonical JCS and an object
   with the exact 11 ticket keys; `protocol === 'myexodus-browser-request-v1'`; every
   binding matches the expectation (deviceId, method, canonical path, bodySha256, requestId,
   clientNonce, 32-byte challengeNonce, expiry, scope). Expiry must equal the challenge
   response's `expiresAtServerMs` and is **never compared against the browser clock**
   (only VPS time decides expiry). Failure → `TICKET_MISMATCH` with the challenge HTTP
   status, and no device request is sent.
6. **Device request** — signature over the 7-line `MYEXODUS-BROWSER-REQUEST-V1` message
   (last line is `sha256Hex(ASCII(ticket))`); headers `x-mx-device-id`, `x-mx-request-id`,
   `x-mx-request-ticket`, `x-mx-device-signature`, plus `content-type: application/json`
   only when a body is present; exact JCS body bytes.
7. **Transport** — every call uses `credentials: 'omit'`, `redirect: 'error'` and an
   `AbortController` timeout (default 10 000 ms; `TIMEOUT` is retryable).

`canonicalPath(path, query)` mirrors the VPS byte for byte: query keys sorted
lexicographically, RFC 3986 percent-encoding (`encodeURIComponent` plus `!'()*` escaped
as uppercase `%XX`), repeated keys for array values.

## 4. Error contract

`BrowserApiError` carries `code`, `status` (number or `null`), `retryable`,
`correlationId`, `retryAfterSeconds`. Closed client codes: `NETWORK_FAILURE`, `TIMEOUT`,
`INVALID_RESPONSE`, `TICKET_MISMATCH`, `REVOCATION_SCOPE_NOT_PERMITTED`, `INVALID_REQUEST`.
The VPS error body (`{error:{code,message,retryable,correlationId}}`, exact keys) is parsed
strictly: `retryable` must equal `status === 429 || status === 503`, `correlationId` must
be a UUID, message 1–300 chars; a `retry-after` header on 429 becomes `retryAfterSeconds`.
Malformed bodies → `INVALID_RESPONSE`. On failure `sendSignedRequest` logs one closed-token
warning: `console.warn('[myexodus] device request failed', code)` — code is the
`BrowserApiError.code` or `UNEXPECTED`, never response text or identifiers.

## 5. Verification evidence (2026-12-28)

- `cd browser-extension && npm test` — **79/79** (33 new Step 6 tests: `deviceKeys` 10,
  `requestSigner` 5, `requestTicket` 7, `apiClient` 11).
  - `requestSigner` / `requestTicket` tests compare the extension modules against the real
    VPS `functions/browser-extension/{protocol,crypto,json}.js` byte for byte (signing
    messages, canonical path cases, `sha256HexOf`, device signatures verified by
    `serverCrypto.verifyP256P1363`).
  - `apiClient` tests run the client against an in-process protocol peer built from the VPS
    helpers (verifies challenge body JCS + exact keys, challenge/request signatures, ticket
    issuance/bindings, 429/410/503 mapping, malformed responses, network/timeout failures,
    input guards with zero fetch calls).
- `cd functions && npm run test:browser-extension-step6` — **6/6** on the Firestore emulator
  against the real `createBrowserApiHandler`: signed sync succeeds (ticket bindings,
  time-proof signature verified with the control key, device doc patched, uninstall
  capability issued), wrong signing key → 401 `DEVICE_PROOF_INVALID` at the challenge,
  unknown device → 404 `NOT_FOUND`, revoked device → 410 `DEVICE_REVOKED` then revocation
  scope receipt GET + ack POST (receipt signature verified; `revocation.ack` persisted),
  revocation-scope `/sync` never leaves the client, tampered ticket clientNonce →
  `TICKET_MISMATCH` with a single network call.
- `cd functions && npm run test:browser-extension` — **32/32** (Step 3 suite unchanged).
- `npm run typecheck` exit 0; `npm run lint` — `lint ok: 33 TypeScript files, 4 HTML pages,
  2 manifests`; `npm run build` both families.

## 6. Honest limits

- **Server time-proof signature is not verified yet.** `parseServerTimeProof` checks the
  structure and all bindings; cryptographic verification needs the pinned VPS control
  public key in public config — Step 11 (§7 Step 11 line 612).
- **Not wired into the runtime yet.** `sendSignedRequest` / `loadActiveDeviceKeys` are
  modules with tests only; background sync wiring and the 15-minute alarm are Step 11.
- **No real-browser IndexedDB leg yet.** Non-extractable `CryptoKey` persistence is proven
  in Node's Web Crypto with a Map-backed IndexedDB stand-in; the packed-extension run in
  Chrome 150 / Firefox 162 (D7) is Step 15.
- **No pairing yet.** Device records are created directly in tests; pairing completion
  (Step 7) will create the device record and keys together.
