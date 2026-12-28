# Browser Extension Dataset Staging and Activation (Step 10)

*Status 2026-12-28 — IMPLEMENTED (ADR #368). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 10, §4.12.*

This step implements the extension-side dataset pipeline: signed current-manifest fetch
and verification, bounded streaming pack download, streaming gzip NDJSON import into
IndexedDB staging with a resume cursor, monotonic version decisions, category-only DNR
activation through the Step 9 rule manager (active pointer committed only inside the
rule manager's commit transaction, after DNR readback), and previous-pack rollback state.
The modules are pure TypeScript over injectable fetch implementations and the existing
`openDb`/`ruleManager` interfaces; nothing is wired into the background runtime yet
(Step 11).

## 1. Files (created / changed in Step 10)

```text
browser-extension/
  src/core/api/client.ts                    + dataset manifest/pack fetch, parseJsonResponse extraction
  src/core/persistence/repositories.ts      + META_KEYS.activeDataset
  src/core/dataset/manifest.ts       NEW: manifest schema mirror + parseDatasetManifest (publisher parity)
  src/core/dataset/verify.ts         NEW: pinned-signature verification, digest/etag, version decisions
  src/core/dataset/download.ts       NEW: closed-code download wrappers over client.ts
  src/core/dataset/streamImport.ts   NEW: bounded streaming gzip NDJSON import + cursor resume
  src/core/dataset/staging.ts        NEW: datasetStaging/datasets store records, resume revalidation,
                                           active pointer, in-transaction commit
  src/core/dataset/updater.ts        NEW: createDatasetUpdater — coalesce/serialize, stage, compile,
                                           activate via ruleManager, refreshFromServer
  tests/unit/datasetManifest.test.mjs NEW: 5 tests (schema, signature, version decisions, u64, real key)
  tests/unit/datasetImport.test.mjs   NEW: 7 tests (streaming import, resume, limits, multi-chunk)
  tests/unit/datasetDownload.test.mjs NEW: 4 tests (manifest/pack fetch contracts, closed failure map)
  tests/unit/datasetStaging.test.mjs  NEW: 17 tests (updater end-to-end over fake-indexeddb + fake DNR)
  tests/unit/datasetReal.test.mjs     NEW: 1 test (real staged v1 manifest + full 640,803-record import)
```

## 2. Manifest schema mirror (plan §4.12)

`manifest.ts` mirrors the Step 4 publisher (`scripts/lib/manifest.mjs`) validation order and
failure codes: `manifest_shape` (exact 20 keys incl. `signature`), `manifest_protocol`,
`manifest_schema`, `manifest_version` (u64 decimal, ≥ 1), `manifest_generated_at` (RFC 3339
`Z`), `manifest_field`, `manifest_category_counts`, `manifest_empty_pack`,
`manifest_zero_category` (any category with 0 records is rejected), `manifest_limits`
(record total ≤ 1,500,000; compressed 1..64 MiB; uncompressed 1..256 MiB),
`manifest_quarantine_counts`, `manifest_previous` / `manifest_monotonic` (previous
version + counts pairing; previous must be lower than current), `manifest_shrink_reason`
(every decrease needs a signed reason; a reason on a non-decrease fails), and
`manifest_shrink_approval` (a decrease greater than 10 percent needs 2..10 distinct
approvers + `approvedAtUtc`), `manifest_pack_path` (exact
`/api/v1/browser/datasets/<version>/pack.ndjson.gz`), `manifest_licence` (exact
`CC-BY-SA-4.0` id/url and the attribution text contract). `DATASET_HARD_LIMITS` carries the
§4.12 numbers (64 MiB / 256 MiB / 1,500,000 / 1024-byte line / 253-byte hostname).

## 3. Manifest verification and monotonic decisions

- **Signature** (`verify.ts`): the pinned production key (`DEFAULT_PUBLIC_CONFIG.datasetManifestKey`,
  keyId `dataset-manifest-2026-12-27`) must match the manifest's `signingKeyId`
  (`manifest_key_mismatch` otherwise); the 86-char base64url P-1363 signature and the
  pinned SPKI key must parse (`manifest_key_invalid`); ECDSA P-256 must verify over the
  JCS canonicalization of the 19 unsigned keys (`manifest_signature_invalid`). The manifest
  digest is SHA-256 over the JCS of the full 20-key signed manifest; its `"<hex>"` form is
  the HTTP etag used for conditional manifest fetch.
- **Version decision** (`compareDatasetManifestToActive`): no active pointer → `new`; lower
  version → `manifest_downgrade_rejected`; equal version same digest → `up_to_date`, different
  digest → `manifest_version_conflict`; higher version must carry a previous pointer that
  is ≥ the active version, and when it equals the active version its per-category counts
  must equal the active counts → otherwise `manifest_previous_mismatch`. A rollback is thus
  only accepted as a new signed higher manifest that chains back to the active version;
  a lower version is never accepted.

## 4. Download client (`client.ts` + `download.ts`)

- `fetchDatasetCurrentManifest({datasetBaseUrl, etag?, fetchImpl?, timeoutMs?})` — GET
  `<base>/api/v1/browser/datasets/current/manifest`, `credentials: 'omit'`, `redirect: 'error'`,
  optional `if-none-match`; `304` → `{status: 'not_modified'}` (only when an etag was sent,
  else `INVALID_RESPONSE`); JSON content-type required; returns raw manifest text.
- `fetchDatasetPack({datasetBaseUrl, packPath, maxBytes, ...})` — `packPath` must match
  `/api/v1/browser/datasets/...` without query/fragment/`..`; `application/gzip` content-type
  required; the byte cap is enforced in three places: `content-length` pre-check (cancels the
  body), streamed reader loop (cancels on first overrun), and the `arrayBuffer()` fallback for
  responses without a body stream — overrun returns `{status: 'too_large'}`. Default timeouts
  `DATASET_MANIFEST_TIMEOUT_MS` 10 s / `DATASET_DOWNLOAD_TIMEOUT_MS` 60 s.
- `download.ts` maps `BrowserApiError` onto the closed `DatasetDownloadFailure` codes
  `dataset_timeout`, `dataset_network_failure`, `dataset_invalid_response`,
  `dataset_http_error` (with `httpStatus`/`retryable`/`retryAfterSeconds`/`apiCode`),
  `dataset_pack_too_large` — carrying `ok: false`, never throwing.

## 5. Streaming import (`streamImport.ts`)

- Decompresses the pack through `DecompressionStream('gzip')` fed by 256 KiB source chunks,
  parses one NDJSON line at a time (never materialises the uncompressed pack), and emits
  records in bounded `onBatch` calls (default `DATASET_IMPORT_BATCH_SIZE = 5000`).
- Per line: 1 KiB limit counting the trailing newline (`content + 1 > lineBytes` →
  `line_too_long`; a final line without a trailing newline is accepted), strict JSON with
  exactly `{categoryId, domain}`, category in `adult|gambling|social`, hostname validity
  (lowercase labels, 2+ labels, not all-numeric, ≤ 253 bytes), canonical publisher order
  (category order, then strictly ascending domain inside a category), duplicate detection
  (`duplicate_record` / `record_order_invalid`).
- Cumulative gates: `record_limit_exceeded`, `uncompressed_limit_exceeded`,
  `uncompressed_size_mismatch`, `category_count_mismatch` (against the signed counts),
  `empty_pack`, `pack_decompress_failed`, `staging_write_failed` (onBatch threw), and
  `staging_cursor_mismatch` (resume prefix does not match the recorded counts, or any
  error occurs before the committed cursor).
- Resume: `startRecordIndex` + `startCounts`; records up to the cursor are re-validated
  (order, duplicates, counts) but not re-emitted; the per-category counts crossing the
  cursor must equal `startCounts`.

## 6. Staging and active-dataset stores (`staging.ts`)

`datasetStaging` store: `state` record (`stagingVersion`, `manifestDigestHex`,
`compressedSha256`, `compressedBytes`, `stage: downloaded|importing|imported`,
`cursor: {recordCount, chunkCount, counts}`), `pack` record (raw gzip bytes), and
`chunk:NNNNNN` records (imported record arrays). `datasets` store: `active` and `previous`
records (`datasetVersion`, `manifestDigestHex`, `sha256`, `categoryCounts`, `packBytes`,
`verifiedAtMs`); `meta.activeDataset` holds the small pointer mirror.

- Resume revalidation: the downloaded pack is re-hashed against
  `compressedSha256`/`compressedBytes`; the committed chunks are shape-checked against the
  cursor (`recordCount ≤ chunkCount × batchSize`, chunk ids/lengths/versions); an
  `imported` stage re-reads staged domains and re-validates totals + per-category counts
  against the signed manifest. Any mismatch discards the staging version and restarts the
  bounded download.
- `commitActiveDatasetInTransaction(tx, …)` runs inside the rule manager's commit
  transaction (the same readwrite tx spanning all stores): writes the `meta.activeDataset`
  pointer, moves `active` → `previous`, stores the new `active` record, and clears
  `datasetStaging`. On error the transaction aborts.

## 7. Updater (`updater.ts`)

`createDatasetUpdater({openDb, ruleManager, family, manifestKey, datasetBaseUrl, …})`:

1. **Coalesce + serialize** — requests key on `${datasetVersion}:${manifestDigestHex}`; a
   second in-flight request for the same key waits on the same result (one download). All
   update tasks run through one in-memory promise queue so the newest verified manifest wins
   deterministically.
2. **Verify** — `updateFromManifestText` parses JSON (`manifest_json_invalid`), then
   `verifyDatasetManifestValue` against the active pointer; rejection is returned as
   `rejected {code}` without touching state. Invalid-signature/invalid-shape rejections
   best-effort mark dataset freshness `invalid`; `up_to_date` marks it `current`; a new
   manifest marks it `update_available` before the policy check (a null policy then returns
   `no_policy` leaving staging untouched).
3. **Stage** — resumable path first (matching version+digest+sha+length → `imported` stage
   revalidates and compiles; `downloaded`/`importing` revalidates the pack + chunk cursor and
   resumes from the committed cursor); fresh path clears staging, downloads with
   `maxBytes = manifest.compressedBytes`, checks byte length (`pack_length_mismatch`) and
   SHA-256 (`pack_digest_mismatch`), writes the pack record, marks `importing`, and imports
   from cursor 0. Staging import failures clear staging and return `rejected` without
   touching the active dataset.
4. **Compile + activate** — reads the staged domains, calls `compileDnrRules`, then
   `ruleManager.activate({report, datasetVersion, statusUpdate: {datasetFreshness: 'current'},
   commitExtra: tx => commitActiveDatasetInTransaction(tx, …)})`. The active pointer and the
   previous-pack move therefore commit atomically with the rule-manager commit — after DNR
   readback. `compile_failed`, `activation_blocked`, `activation_rejected`, `apply_failed`,
   `compensated`, `rollback_failed`, `storage_failed {stage}` are mapped through unchanged
   (staging is kept after a compile failure so a retry activates without re-downloading).
5. **`refreshFromServer`** — conditional GET with the active digest as `if-none-match`;
   `304` → `up_to_date` + freshness `current` when the etag matches the active digest, or
   `download_failed {dataset_invalid_response, httpStatus: 304}` when there is no active
   dataset or the etag differs; `200` → `updateFromManifestText`. No active policy →
   `no_policy` with staging untouched.

## 8. Tests and verification

- `npm test` — **188/188** (34 new: manifest 5, import 7, download 4, staging/updater 17,
  real dataset 1; previously 154/154).
- `npm run test:crypto-vectors` — 11/11; `npm run typecheck` clean; `npm run lint` —
  `lint ok: 48 TypeScript files, 4 HTML pages, 2 manifests`.
- `datasetStaging.test.mjs` drives `createDatasetUpdater` end-to-end against real
  fake-indexeddb and the real Step 9 `createRuleManager` with a fake DNR API: fresh v1
  activation; v2 activation keeps v1 as the `previous` record; idempotent re-feed;
  downgrade/same-version-conflict/previous-mismatch rejections; invalid signature + malformed
  JSON mark freshness invalid; pack digest/length/too-large/network rejections leave state
  untouched; import-order rejection clears staging; crash mid-import resumes from the
  committed cursor without re-download; a corrupted staged pack forces a fresh bounded
  download; compile failure keeps imported staging and retries without re-download; no
  policy; concurrent same-manifest coalescing into 1 pack fetch; different-version
  serialization; zero-delta new version commits the pointer with `dnrMutations: 0`; etag/304
  handling in `refreshFromServer`; outcome mapping for 7 activation results; all 8
  `storage_failed` stage codes.
- `datasetReal.test.mjs` verifies the real staged v1 manifest (`build/dataset/v1/`,
  identical to the `datasetManifest.test.mjs` real-key case) and stream-imports the real
  3,165,998-byte gzip pack completely: 640,803 records, counts `{adult: 508204, gambling:
  131782, social: 817}`, 31,972,213 uncompressed bytes, pack SHA-256
  `42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed`, manifest digest
  `68d795c76120280c6b731be790d4c272c332c3102d72e080f043381b26c85aa0`. Both tests skip if
  `build/dataset/v1/` is absent (it is gitignored; rebuild with `npm run build:dataset`).

## 9. Honest limits

- **Not wired into the background runtime.** `createDatasetUpdater` is a pure module; the
  background service worker calls it at Step 11 (#167) — sync-triggered manifest refresh,
  policy compile input from the synced policy, and the freshness/status mapping.
- **Telemetry rail lands later.** No rows are emitted here; the closed result codes
  (`activated`/`rejected {code}`/`download_failed {code}`/`storage_failed {stage}`/…) map
  onto the extension rail at Steps 13–14.
- **Browser legs not yet run.** Download/import are proven over injected fetch + Node
  `DecompressionStream` + fake-indexeddb; real Chrome 150 / Firefox 162 `DecompressionStream`
  and real IndexedDB are proven at the Step 15 packed-browser leg (D7).
- **Rollback publication is the publisher's job.** The extension enforces monotonic
  versions, chains the previous pointer, keeps the previous verified pack/record, and never
  accepts a lower version; producing a higher rollback manifest pointing at the previous
  validated pack is a publisher/release operation (owner-gated).
- **D5 SafeSearch rule group is still pending the owner addendum** (same as Step 9).
- **Pack transport has no Range/resume.** A resumed import re-validates the pack record
  persisted in IndexedDB (`revalidateStagingPack`); when that record is missing or corrupt
  the staging version is discarded and the bounded download restarts from byte 0 (plan §4.12
  allows deleting an invalid staging version and restarting).
