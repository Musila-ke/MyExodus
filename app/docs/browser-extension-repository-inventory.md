# Browser Extension — Step 1 Repository Inventory

Plan: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 1
("Repository inventory and source verification"), Rev 2.0 as amended by
`app/plans/myexodus-desktop-browser-accountability-revision-2.1-2026-12-27.md` (ADR #360) and
owner decisions D1–D11 (`app/plans/myexodus-desktop-browser-accountability-owner-decisions-2026-12-27.md`).
Verified 2026-12-27 against source on `dev`.

## 1. Authoritative Android domain catalogue

- **Database:** `tools/domain-dataset/out/domain_dataset_5.db` (sequence 5), 35,999,744 bytes,
  sha256 `df62be5c9bb7700068bf0b1d01efd807e99d5fd22cbb58da07978c866a579abf`; gzip
  `domain_dataset_5.db.gz` 14,154,844 bytes, sha256
  `afa74f160cbe23256d12939dbaa6ead9e1746eab4470d4a9badead1bb23f2b61` (the Step 0 baseline).
- **Schema (user_version 1):** `category(category_id INTEGER PRIMARY KEY, stable_key TEXT UNIQUE)`,
  `domain_category(reversed_domain TEXT, category_id INTEGER)` with unique index
  `(reversed_domain, category_id)`, `source_provenance(source_id, licence, fetched_at_utc,
  accepted_records, rejected_records)`. Domains are stored reversed (labels joined in reverse).
- **Categories and row counts (read from the DB):** social = 817; adult = 508,204;
  betting = 131,782; video = 2,785; shopping = 30,102; news = 0 rows. The Step 0 export maps
  plan categories `adult|gambling|social` with Android `stable_key` `betting` → `gambling`
  (`browser-extension/step0/export-catalogue.mjs`), giving the 640,803-row browser catalogue.
- **Taxonomy mirror:** `tools/domain-dataset/compile.mjs` `CATEGORY_IDS` must mirror
  `app/src/main/java/com/example/myexodus/domainintel/CategoryTaxonomy.kt` (schema version 1,
  MAX_ROWS 3,000,000).
- **Normalization pipeline:** `tools/domain-dataset/normalize.mjs` (UTS #46 non-transitional
  profile + STD3/LDH checks; mirrors `app/src/main/java/com/example/myexodus/domainintel/DomainNormalizer.kt`);
  golden corpus `tools/domain-dataset/verify-vectors.mjs` + `DomainNormalizerTest`. Pinned PSL:
  `app/src/main/assets/public_suffix_list.dat`. Compile-time quality lists:
  `tools/domain-dataset/shared_hosting_roots.txt`, `critical_infrastructure.txt`,
  `third_party_infrastructure.txt` (`verify-tenant-root-guard.mjs` proves the guard).
- **Source data + licence:** `tools/domain-dataset/fetch-sources.mjs` (`LICENSE_ID = 'CC-BY-SA-4.0'`;
  attribution notice includes "Bon-Appetit/porn-domains is licensed under CC BY-SA 4.0" and
  "The compiled dataset is a derivative work of these sources and is distributed under CC BY-SA
  4.0"). `source_provenance` rows in sequence 5, all `CC-BY-SA-4.0`: ipfire-dbl-social
  817 accepted / 73 rejected; ipfire-dbl-porn 236,039 / 1,474; ipfire-dbl-gambling 131,782 / 155;
  ipfire-dbl-streaming 2,785 / 21; ipfire-dbl-shopping 30,102 / 6; bon-appetit-block
  272,170 / 11,713. D9 approves redistribution of the compiled pack with these notices.
- **Signed metadata (reuse the format):** `tools/domain-dataset/sign-metadata.mjs` emits
  envelopes `{format:"myexodus-dataset-metadata-v1", payloadBase64, signatures:[{keyId,
  signatureBase64}]}` (SHA-256 over payload bytes; `keyId` = sha256 of SPKI DER; keys at
  `$DATASET_KEY_DIR`, default `~/.myexodus-dataset-key`, files `root1.pem`, `root2.pem`,
  `release.pem`; private halves never in the repo). Current outputs:
  `tools/domain-dataset/out/dataset-root.json` (role root, 2-of-2 threshold), `dataset-targets.json`
  (role targets, version 5, dataset URL
  `https://github.com/Musila-ke/MyExodus-Releases/releases/download/dataset-v5/domain_dataset_5.db.gz`),
  `dataset-snapshot.json`, `dataset-timestamp.json`.
- **Android consumer:** `app/src/main/java/com/example/myexodus/domainintel/` —
  `DatasetUpdateConfig.kt` (release URL pattern `dataset-v<sequence>/domain_dataset_<sequence>.db.gz`,
  key pin), `DatasetMetadata.kt` (envelope verifier, `SHA256withECDSA`, distinct keys +
  threshold), `DatasetUpdater.kt`, `DatasetDownloader.kt`, `DatasetChain.kt`, `DomainDataset.kt`.
- **Step 0 exporter (reference for Step 4):** `browser-extension/step0/export-catalogue.mjs`
  (gzip NDJSON `{categoryId, domain}`, hard limits compressed 64 MiB / uncompressed 256 MiB /
  records 1,500,000 / line 1,024 B / hostname 253 B, canary host `myexodus-53804.web.app`
  excluded); PSL loader `browser-extension/step0/lib/psl.mjs`.

## 2. Android authentication / account model

`app/src/main/java/com/example/myexodus/account/`:

- `AuthState.kt` — immutable identity states `Initializing`, `SignedOut`, `GuestActive(uid)`,
  `PersistentActive(uid, email, emailVerified, providers)`, plus transient `Authenticating`,
  `ReauthRequired`, `AuthError`; `AuthProvider { PASSWORD, GOOGLE }`; `AccountOperation` enum.
- `AuthCoordinator.kt` — guest-first: anonymous Firebase UID exists first (`GuestActive`); a
  new credential is **linked** in place (UID + local DB kept); signing into a different account
  from a guest is refused unless the guest-transition coordinator prepared the switch.
- `FirebaseAuthOperations.kt`, `AuthOperations.kt`, `LocalSessionManager.kt`,
  `GoogleCredentialProvider.kt`, `SessionCloud.kt`, `SessionFence.kt`, `GuestTransition*.kt`,
  `Deletion*.kt`. Authenticated callable transport attaches App Check via
  `accountability/sync/AppCheckInstaller.install(context)` (`FirebasePartnerDeliveryTransport.kt`).
- Account design doc: `app/docs/MyExodus Identity & Account Transition.md`.

## 3. Existing partner authorization

- **Firestore rules** (`firestore.rules`): `pairings/{pairId}` readable only when
  `request.auth.uid in resource.data.members` and no `deletionJobs/{uid}` tombstone; all client
  writes denied (callables/Admin SDK are the only writers). `mailboxes/{recipientUid}/messages`
  readable by recipient (plus author for relay status); writes denied. Partner delivery
  collections (`partnerDeviceSigningRegistrations`, `partnerDeviceChallenges`,
  `partnerRecipientKeys`, `partnerEvents`, `partnerNotificationOutbox`,
  `partnerNotificationWindows`, `partnerFanoutTasks`, `partnerDeviceLiveness`) are Admin-only in
  both directions; `partnerMailboxes/{recipientUid}/messages` is recipient-read only.
  `users/{uid}` profile and `users/{uid}/push_installations/{installationId}` are the push
  registration paths; `idempotency`, `rate-limits`, `telemetryEvents` are Admin-only.
- **Pair identity:** `functions/pair-ids.js` — `pairIdOf(uidA, uidB)` = lexical min uid + `_` +
  max uid (server-computed, never trusted from clients).
- **Authorization proof:** `functions/proof.js` (signed transcript) + `functions/attestation.js`
  (hardware attestation) used by `registerPairing`; `functions/pairing-guards.js` holds request
  size/shape checks, `requestHashOf`, idempotency replay shape and the pairing rate window.
- **Existing partner callables** (`functions/index.js`): `registerPairing`,
  `registerDeviceChallenge`, `registerOrRotateDevice`, `refreshRecipientKeys`,
  `ingestPartnerEvents`, `submitDeviceContact`, `appendUserEvent`, `initializeUserProfile`,
  `createPairInvitation`, `respondToPairInvitation`, `terminatePair`, `getClientCompatibility`,
  guest-transition callables, backup callables, `sendNudge`, `submitHeartbeat`,
  `setAvailabilityConsent`, `readPartnerStatus`, `recordIngestionOutage`, `setCategoryConsent`,
  `submitCategoryEvents`, `getCategoryInbox`, `deleteMyCategoryData`,
  `submitProtectionHeartbeat`, `ingestTelemetry`, account-deletion callables.
- **No browser-specific collections, keys, pairing or policy documents exist yet.**

## 4. Backend runtime (D1)

- **Firebase Functions v2 (Node 22)** in `functions/` (single entry `functions/index.js`,
  project `myexodus-53804`, all functions `region: 'us-central1'`; Firestore is in the same
  region). D1: the plan's "VPS API" routes (`/api/v1/...` contracts unchanged) are implemented as
  HTTP endpoints here on Firestore + the existing FCM sender; transport host
  `*.cloudfunctions.net` or the `myexodus-53804.web.app` rewrite.
- **Callable pattern:** `onCall({ region, memory, timeoutSeconds, minInstances, maxInstances,
  enforceAppCheck: true }, handler)`; `request.auth` is the Firebase ID token identity;
  failures are `HttpsError(code, CLOSED_TOKEN)`. Examples: `functions/category-inbox.js:339,557,749,820`,
  `functions/telemetry-ingest.js:66`, `functions/partner-registration.js:447,465,695`.
- **HTTP request pattern:** `onRequest` exists only in `functions/canary.js`
  (`mxCanaryHealth` 200 echo at `/_mx/health`, `mxCanaryProbe` 204 at `/_mx/dnr-probe`), served
  through `firebase.json` hosting rewrites (`hosting/` public dir). CORS helper in `canary.js`
  (`Cache-Control: no-store`, `Access-Control-Allow-Origin: *`).
- **Handler-seam test pattern:** exported `_create<Name>Handler` with injected `db`/clock for
  `node --test` / Firestore-emulator suites (`functions/emulator-test/`), `npm test` =
  `node --test`; `firebase.json` emulators: auth 9099, firestore 8080, storage 9199, functions 5001.
- **Idempotency / rate-limit stores:** `idempotency/{requestId}` (requestHash + committed
  result, replay returns cached result), `rate-limits/{key}` (sliding window helpers in
  `functions/rate-window.js`, `pairing-guards.js`). `functions/index-build-guard.js` wraps
  Firestore writes that can race an index build.

## 5. Firestore metadata (existing collections)

From `firestore.rules`: `pairings/{pairId}` (+ `system_events`, `nudges`, `nudgeState`,
`nudgeSettings`), `mailboxes/{uid}/messages` (+ `acks`), partner delivery collections (§3),
`users/{uid}` (+ `push_installations`, `backupControl`, `backupManifests`), `pairing_tokens`,
`clientCompatibility`, `deletionJobs`, `eventRateLimits`, `relay-dispatch`, `rate-limits`,
`idempotency`, `dms_*`, `nudgePushQueue`, `config/features`, `config/dms`, `guestTransitions`,
`guestTransitionLeases`, `serverFeatureGates`, `backupReservations`, `categoryDeviceEvents`,
`categoryDailyAggregates`, `categorySharingConsent`, `categoryConsentAudit`,
`partnerCategoryDigests`, `categoryNotifyOutbox`, `protectionStatus`, `telemetryEvents`.
Client reads are gated on auth identity + pair membership + deletion tombstone; everything else
is Admin-only. `config/*` is denied to clients (feature gates go through callables).

## 6. FCM sender

- `functions/fcm-transport.js`: `getMessaging().send(buildWakeMessage(installation, data))` —
  data-only wake (no `notification` block), `android.priority: 'high'`, `ttl: 30 min`,
  `collapseKey: 'sync'`, `restrictedPackageName: 'com.example.myexodus'`; registers
  `registerTransport('fcm', { send, isTokenInvalid })` with `functions/dispatch.js` (provider
  registry) and `functions/dispatch-record.js` (outbox/attempt records); `ANDROID_PACKAGE`,
  `WAKE_TTL_MS`, `WAKE_COLLAPSE_KEY` exported. Android receiver: `PartnerMessagingService.kt`
  (`accountability/sync/`); push tokens live at `users/{uid}/push_installations/{installationId}`.

## 7. CI and deployment

- `/.github/workflows/verify.yml`: on push to `dev`/`main` (paths-ignore `**.md`) and PRs —
  checkout, Java 25 (temurin), gradle, writes `app/google-services.json` from
  `secrets.GOOGLE_SERVICES_JSON_B64`, runs `./gradlew :app:testDebugUnitTest`, then
  `./gradlew :app:lintDebug` alone (ADR #208). No functions or browser-extension job exists.
- Deploy is manual, owner-approved: `firebase deploy --only functions:<name> --project
  myexodus-53804` (and `--only firestore:rules` / `functions` / hosting as needed) — see ADRs
  #203/#210/#238 and the update-channel records in `app/docs/MyExodus Architecture Decisions.md`.
- Release artefacts live in `Musila-ke/MyExodus-Releases`: `update-manifest.json` (signed P-256
  ECDSA), `artifact-v<versionCode>`, `dataset-v<sequence>` assets.
- Local key custody pattern (D10): `~/.myexodus-update-key/update-manifest-key.pem` +
  `publisher-state.json` (`scripts/update-channel-keygen.sh`, `scripts/update-manifest-sign.sh`);
  `~/.myexodus-dataset-key/{root1,root2,release}.pem`. The extension's dataset-manifest signing
  key and server control key follow the same local protected file pattern; public keys are
  pinned into the extension build.

## 8. Repository mapping (plan §8.1 → this repo)

| Plan §8.1 | This repository |
|---|---|
| `browser-extension/src/{core,chromium,firefox,ui}` | new `browser-extension/src/...` (Step 5) |
| `browser-extension/scripts/...` | new `browser-extension/scripts/...`; reusable Step 0 code: `export-catalogue.mjs`, `compile-rules.mjs`, `lib/psl.mjs`, `lib/fixtures.mjs` |
| `browser-extension/tests/...` | new `browser-extension/tests/...`; existing browser harness in `browser-extension/step0/lib/` |
| `backend/browser-extension/{pairing,devices,policy,datasets,revocation,telemetry,presence,notifications,middleware,schemas}` | `functions/browser-extension/...` (D1: same Functions project, exported from `functions/index.js`) |
| `android-app/...` | existing `app/src/main/java/com/example/myexodus/` — extend `accounting/`, `domainintel/`, `accountability/` as the plan's Android steps direct |

Boundary rules from §8.1 stay: the rule manager is the only caller of `updateDynamicRules()`; the
API client is the only module performing network requests; UI modules never hold private keys or
call backend routes directly.

## 9. Existing patterns to reuse

- UTS #46 normalizer + shared golden vectors (`tools/domain-dataset/normalize.mjs`,
  `verify-vectors.mjs`, `DomainNormalizer.kt`), PSL loader (`browser-extension/step0/lib/psl.mjs`).
- Signed-envelope format `myexodus-dataset-metadata-v1` (`sign-metadata.mjs`,
  `DatasetMetadata.kt`) and its keyId = sha256(SPKI DER) convention.
- DNR compile reference: `browser-extension/step0/compile-rules.mjs` (priority table, rule-ID
  ranges, budget formulas, canonical digest) and the Step 0 harness `browser-extension/step0/lib/`
  (Chrome CDP launcher, harness server). Step 0 measured K=500.
- Callable + `_create*Handler` seam, closed `HttpsError` tokens, `idempotency/{requestId}`
  replay, rate-limit windows, App Check (`enforceAppCheck: true`), closed-vocabulary telemetry
  (`functions/telemetry-ingest.js`).
- Key-file custody pattern (`~/.myexodus-dataset-key`, `~/.myexodus-update-key`).
