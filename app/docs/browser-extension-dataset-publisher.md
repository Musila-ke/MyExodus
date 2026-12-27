# Browser Extension — Step 4 Dataset Exporter and Publisher

Plan: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 4
("Dataset exporter and publisher"), with §4.12 (pack format and activation), §8.2 (domain
exporter and normalization), §8.8 (current-manifest API and publication) and §13.4 (dataset
and signing-key deployment); Rev 2.0 as amended by Revision 2.1 (ADR #360); owner decisions
D9 (CC-BY-SA-4.0 redistribution + attribution), D10 (dataset signing key in local protected
files, no CI/KMS). ADR #362. Verified 2026-12-27 on `dev`:

- `browser-extension/` `npm test` 29/29 (11 crypto vectors + `manifest.test.mjs` 9 +
  `publisher.test.mjs` 8 + `catalogue-real.test.mjs` 1 on the real 640,803-row catalogue).
- `functions/` `npm run test:dataset-publisher` 3/3 (Firestore emulator, end-to-end: build
  CLI → publish CLI → HTTP manifest/pack routes → rollback); `npm test` 334/334;
  `npm run test:browser-extension` 32/32 (no regressions).
- Real catalogue v1 staged and signed with the D10 key on 2026-12-27 (packet record below).
- Step 0 CLI re-run after the shared-lib extraction is identical to the pre-refactor report
  except `generatedAtUtc`.

## 1. Code map

| File | Responsibility |
|---|---|
| `browser-extension/scripts/lib/catalogue.mjs` | Shared export/normalize/validate pipeline extracted from the Step 0 exporter: reads the SQLite catalogue read-only, runs the pinned UTS #46 normalizer (`tools/domain-dataset/normalize.mjs`) and the pinned PSL (`app/src/main/assets/public_suffix_list.dat`), produces the deterministic report, quarantine rows and gzip NDJSON pack bytes. `DEFAULT_DB_PATH`, `DEFAULT_PSL_PATH`, `DEFAULT_ATTRIBUTION_PATH`, `CANARY_HOST`, `CATEGORY_MAP` (`social→social, adult→adult, betting→gambling`), `CATEGORY_ORDER` (`adult, gambling, social`), `HARD_LIMITS`, `sha256Hex`, `exportCatalogue`. |
| `browser-extension/step0/export-catalogue.mjs` | Thin Step 0 CLI over `catalogue.mjs` (same output files as before the extraction; exit 1 when quarantine > 0 or hard limits exceeded). |
| `browser-extension/scripts/lib/manifest.mjs` | Signed manifest contract: `DATASET_MANIFEST_PROTOCOL='myexodus-browser-dataset-v1'`, `DATASET_SCHEMA_VERSION=1`, the 19 `MANIFEST_KEYS`, `validateManifestContent`, `buildManifest`, `signManifest`, `verifySignedManifest`, `verifyPackAgainstManifest`, `quarantineReviewGate`, `buildRollbackManifest`, `loadSigningKey`, `publicKeySpkiBase64`/`publicKeyFromSpkiBase64`, `etagFor`, `packPathFor`, `zeroCounts`, `DatasetError`. |
| `browser-extension/scripts/lib/publisher.mjs` | Zero-dependency Firestore REST client (`createFirestoreClient`) and `publishDataset`: immutable chunk/meta writes first, preconditioned current-doc switch last, idempotent republish, monotonicity and previous-count linkage, rollback-safe history. |
| `browser-extension/scripts/lib/cli.mjs` | `parseFlags` (`--flag value` only; unknown/duplicate/missing → USAGE) and `writeCliFailure` (single JSON line `{ok:false,code,detail}` on stderr, exit 1). |
| `browser-extension/scripts/build-dataset.mjs` | `npm run build:dataset` — export, hard-limit and quarantine gate, build + sign the manifest, write the immutable build directory. |
| `browser-extension/scripts/publish-dataset.mjs` | `npm run publish:dataset` — publish a staged build directory, or rollback (a new higher version pointing at an older approved pack). |
| `scripts/dataset-manifest-keygen.sh` | D10 key tool: creates `~/.myexodus-dataset-manifest-key/dataset-manifest-key.pem` (dir 700, file 600), refuses overwrite, prints the SPKI public key base64. Mirrors `scripts/update-channel-keygen.sh`. |
| `browser-extension/tests/dataset/helpers.mjs` | Test fixture DB builder (real schema incl. the `(reversed_domain, category_id)` unique index), temp dir, throwaway P-256 key, attribution fixture. |
| `browser-extension/tests/dataset/manifest.test.mjs` | Export pipeline on a fixture DB, determinism, manifest validation rules, shrink rules, pack digest, key loading, quarantine gate, rollback manifest. |
| `browser-extension/tests/dataset/publisher.test.mjs` | Firestore value codec, publish ordering, idempotency, conflicts, malformed current doc, race, partial-resume, rollback. |
| `browser-extension/tests/dataset/catalogue-real.test.mjs` | Real-catalogue build assertions (skips when the DB is absent). |
| `functions/emulator-test/dataset-publisher.emulator.mjs` | End-to-end on the Firestore emulator: real CLIs + the real HTTP routes from `functions/browser-extension/` (manifest 200/304, pack 200/304/404, immutable headers, byte identity). |
| `browser-extension/package.json` | Adds `build:dataset`, `publish:dataset`, `test:dataset`; `test` = `node --test` (all 29). |
| `functions/package.json` | Adds `test:dataset-publisher` (emulators:exec, project `demo-myexodus-dataset-publisher`). |

## 2. Export pipeline (§8.2)

`exportCatalogue({dbPath, pslPath, step, generatedAtUtc})` (read-only on
`tools/domain-dataset/out/domain_dataset_5.db`) produces:

- Normalization: UTS #46 non-transitional with STD3/Bidi/ContextJ (`tools/domain-dataset/normalize.mjs`,
  pinned), remove one terminal dot, ASCII lowercase, 1–63 bytes per label, 1–253 bytes total,
  reject URLs/schemes/ports/paths/IP literals/localhost/exact PSL entries (incl. the private
  section), reject `myexodus-53804.web.app` as the reserved canary host; never collapse a
  child into a parent or add `www`.
- Deduplicate within category (preserve cross-category membership).
- Deterministic `report`: `source` (path, sha256, `sourceCounts`), `acceptedCounts`,
  `outOfScope` (`video`, `news`, `shopping`), `duplicatesWithinCategory`, `rejectedCounts`
  (every rejected row has a reason), `crossCategory` (`domainsInMultipleCategories`,
  `pairCounts`, `tripleCount`), `pack` (records, uncompressedBytes, compressedBytes,
  ndjsonSha256, gzipSha256, maxLineBytes), `normalizer` (sha256), `publicSuffixList`
  (version, sha256), `hardLimits` (`withinLimits` + per-limit detail), `reservedHosts`.
- `quarantine` rows: `{sourceCategory, reversedDomain, reason, ...}` — one per rejected row.
- Pack bytes: gzip NDJSON, exactly `{"categoryId":"adult|gambling|social","domain":"canonical-ascii-hostname"}`,
  records sorted by category order then domain. Hard limits (§4.12): compressed ≤ 64 MiB,
  uncompressed ≤ 256 MiB, ≤ 1,500,000 records, line ≤ 1 KiB, hostname ≤ 253 bytes.
  Build fails `HARD_LIMITS` when `withinLimits` is false.

Real catalogue (seq 5) export: `sourceCounts` `{social:817, adult:508204, betting:131782,
video:2785, news:0, shopping:30102}`; accepted `{adult:508204, gambling:131782, social:817}`
= 640,803 records; duplicates 0; rejected 0; quarantine 0; cross-category 307 domains
(adult+gambling 285, adult+social 22, triple 0); pack 31,972,213 bytes uncompressed /
3,165,998 compressed, gzip sha256
`42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed`, NDJSON sha256
`b1ef0e3361b9486c94b2096cf72032b4c6d5d72afb34a519b5e3308f2d664d81`, max line 108 bytes.

## 3. Signed manifest contract (§4.12, §8.8)

Exact key set (19) + `signature` (20th, the only field excluded from the signed object):

`protocol`, `schemaVersion`, `datasetVersion`, `generatedAtUtc`, `sourceRevision`,
`normalizerVersion`, `publicSuffixListVersion`, `categoryCounts`, `previousDatasetVersion`,
`previousCategoryCounts`, `quarantineCounts`, `shrinkReasons`, `shrinkApprovals`,
`compressedBytes`, `uncompressedBytes`, `sha256`, `packPath`, `signingKeyId`, `licence`,
`signature`.

- `protocol = 'myexodus-browser-dataset-v1'`, `schemaVersion = 1`.
- `datasetVersion` is a u64 decimal string ≥ 1 (`0` and leading zeros rejected).
- `generatedAtUtc` RFC3339 UTC (`...Z`); `sourceRevision` = `<db file>@sha256:<hex>`;
  `normalizerVersion` = `ut46-nt-std3-v1@sha256:<normalizer sha>`; `publicSuffixListVersion`
  = the pinned PSL version string. Each ≤ 256 chars.
- `categoryCounts` keyed `adult|gambling|social`; every category must be ≥ 1 (zero-count
  or empty pack rejected); total ≤ 1,500,000. `quarantineCounts` is the same shape (0
  allowed), filled by the quarantine gate.
- `previousDatasetVersion` / `previousCategoryCounts` are `null` for v1 together, else a
  lower u64 version with the matching previous counts (both or neither, never ≥ the
  current version). When the publisher/previous manifest is known, linkage is enforced
  exactly (`MANIFEST_PREVIOUS`, `MANIFEST_MONOTONIC`).
- Shrink gate: any category whose count decreased requires a `shrinkReasons[category]`
  (≤ 500 chars) and must not carry a reason when it did not decrease; a decrease greater
  than 10 percent (`(prev-cur)*100 > prev*10`; exactly 10 percent does not trigger it)
  also requires `shrinkApprovals[category] = {approvers, approvedAtUtc}` with 2–10
  distinct approver names (≤ 80 chars) and an RFC3339 UTC timestamp. Codes:
  `MANIFEST_SHRINK_REASON`, `MANIFEST_SHRINK_APPROVAL`.
- `compressedBytes` 1..64 MiB, `uncompressedBytes` 1..256 MiB, `sha256` lowercase hex of
  the gzip pack bytes, `packPath` = `/api/v1/browser/datasets/<datasetVersion>/pack.ndjson.gz`.
- `licence` = `{id:'CC-BY-SA-4.0', url:'https://creativecommons.org/licenses/by-sa/4.0/', attribution}`
  — attribution ≤ 4096 chars read verbatim from `tools/domain-dataset/.cache/out/ATTRIBUTION.txt`
  and must contain `IPFire`, `Bon-Appetit` and `CC BY-SA 4.0` (D9).
- Signature: JCS(manifest without `signature`) signed with P-256 ECDSA/SHA-256, raw 64-byte
  IEEE-P1363, base64url without padding (86 chars). `verifySignedManifest` enforces the
  exact 20-key shape, the 86-char canonical base64url form and the signature.
- `etag` = `"<sha256 hex of manifestText>"` where `manifestText = canonicalize(signed manifest)`
  (the exact JCS text stored in `browserDatasetCurrent/current.manifestText`).
- `validateManifestContent` accepts the unsigned 19-key object or the signed 20-key object and
  enforces the content rules independent of storage (the extension reuses the same rules at
  Step 10).

## 4. Quarantine review gate (§4.12)

`quarantineReviewGate({quarantine, sourceCounts, dispositions})`:

- Every quarantined source row (`key = "<sourceCategory>|<reversedDomain>"`) needs a
  disposition entry `{key, disposition, reviewedBy, reviewedAtUtc}`; the closed disposition
  set for V1 is `['excluded_invalid']`. Missing → `QUARANTINE_DISPOSITION_MISSING`; unknown
  or extra → `QUARANTINE_DISPOSITION_UNKNOWN`; duplicate/shape → `QUARANTINE_DISPOSITION_INVALID`.
- Publication fails `QUARANTINE_LIMIT_EXCEEDED` when a category's reviewed quarantine exceeds
  50 rows OR 0.01 percent of that category's source rows (`count > 50 || count*10000 >
  sourceCount` in source-`stable_key` terms, i.e. whichever is lower).
- Returns `{reviewedCount, quarantineCounts}` with counts mapped to the pack categories
  (`betting → gambling`).
- `quarantine.ndjson` in the build directory records every quarantined row merged with its
  disposition, reviewer and review time.

## 5. Key custody (D10, §13.4)

- Key: P-256 (`prime256v1`) private key in the owner's local protected file store, created
  2026-12-27 by `scripts/dataset-manifest-keygen.sh`:
  `~/.myexodus-dataset-manifest-key/dataset-manifest-key.pem` (directory 700, file 600).
  The key never enters the repo, the VPS, logs or the build output.
- Key ID: `dataset-manifest-2026-12-27` (pattern `^[A-Za-z0-9_-]{8,64}$`).
- Pinned public key (SPKI DER, base64):
  `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaa1aZ+jWHEFes9uwb5BNq3i5HGhTsym2XlQZaVAZ5l76Bu+i045aTm0/Slb7tyPUJUqqyQFZvNF5w0boRzuWAw==`
- Activation: 2026-12-27, dataset v1 (`dataset-manifest-2026-12-27` is the only key in V1).
- Rotation: generate a new key with `scripts/dataset-manifest-keygen.sh` under a new key ID
  (e.g. `dataset-manifest-<YYYY-MM-DD>`) into a new directory (`KEY_DIR=...`), record the new
  key ID + SPKI here, add it to the extension's pinned dataset public keys and ship an
  extension release that trusts both keys, then publish new manifests signed with the new
  key. Old manifests remain verifiable with the old pinned key; never overwrite the key file.
- This is the owner-approved deviation from §13.4's protected CI/KMS (D10: local protected
  files, no CI, no KMS; "key IDs/dates recorded in docs"). The VPS only stores and serves the
  signed manifest and immutable pack bytes; it never signs.

## 6. CLI usage

### build-dataset (`npm run build:dataset -- ...`)

Required: `--version <u64>`, `--key-id <id>`, `--key-file <pem>`. Optional: `--out <dir>`
(default `browser-extension/build/dataset/v<version>`, gitignored), `--db`, `--psl`,
`--attribution`, `--previous-manifest <manifest.json>` (for v2+; enforces linkage and shrink
rules), `--review <review.json>` (`quarantineDispositions`, `shrinkReasons`,
`shrinkApprovals` — unknown keys → `REVIEW_INVALID`), `--generated-at <RFC3339 UTC>`.

Writes into the build directory: `pack.ndjson.gz`, `manifest.jcs.txt`, `manifest.json`
(pretty), `attribution.txt`, `quarantine.ndjson`, `build-report.json` (full report + manifest
summary, quarantine review result, `publicKeySpkiBase64`). Prints one JSON summary on stdout
(`ok, datasetVersion, etag, signingKeyId, publicKeySpkiBase64, categoryCounts,
previousDatasetVersion, quarantineCounts, reviewedQuarantine, records, compressedBytes,
uncompressedBytes, sha256, packPath, packSha256OfFile, outDir, manifestPath, manifestJcsPath,
packFilePath`). Rebuilding the same version is allowed only when the existing
`manifest.jcs.txt` and `pack.ndjson.gz` are byte-identical; otherwise `OUTPUT_CONFLICT`.
Before signing it self-checks the signature (`SIGNATURE_SELF_CHECK`) and re-validates content.
Failures: single JSON line `{ok:false,code,detail}` on stderr, exit 1 (codes include `USAGE`,
`ATTRIBUTION_MISSING`, `REVIEW_INVALID`, `PREVIOUS_MANIFEST_INVALID`, `HARD_LIMITS`,
`QUARANTINE_*`, `KEY_INVALID`, `MANIFEST_*`, `OUTPUT_CONFLICT`).

### publish-dataset (`npm run publish:dataset -- ...`)

Required: `--key-id`, `--key-file`, and exactly one of `--build-dir <dir>` or
`--rollback-from <dir>`. Optional: `--project` (default `myexodus-53804`), `--access-token`
(production only; minted per command, never persisted), `--chunk-bytes` (default 512 KiB),
`--generated-at` / `--version` (rollback only), `--review <review.json>` (rollback only:
`shrinkReasons`, `shrinkApprovals`). `FIRESTORE_EMULATOR_HOST` selects the emulator endpoint
with `Bearer owner`; otherwise `--access-token` is required (`ACCESS_TOKEN_REQUIRED`).
Stderr emits one JSON log line per state change (`dataset_published` /
`dataset_publish_noop` with version, previous version, chunks, sizes, sha). Stdout: one JSON
summary `{ok, project, emulator, mode:'publish'|'rollback', datasetVersion, etag, chunks,
compressedBytes, sha256, packPath, writes, status:'published'|'already_current'}` plus, for
rollback, `rollbackFrom`, `replacedDatasetVersion`.

- Publish mode reads `manifest.jcs.txt` (exact signed text), `manifest.json` and
  `pack.ndjson.gz` from the build dir and requires `manifest.signingKeyId === --key-id`
  (`SIGNING_KEY_MISMATCH`).
- Rollback mode reads an older build dir (`manifest.json` + `pack.ndjson.gz`), validates its
  content (`ROLLBACK_SOURCE_INVALID`), verifies its signature when its key matches `--key-id`,
  requires an existing current doc (`NO_CURRENT_MANIFEST`), builds a new higher manifest
  (`--version` or current+1) with `buildRollbackManifest` (content fields copied from the old
  manifest, `previousDatasetVersion`/`previousCategoryCounts` = the manifest being replaced,
  shrink rules evaluated against the current counts — a rollback to a smaller pack therefore
  needs reasons and, above 10 percent, two-person approvals), signs it with `--key-id`, and
  publishes it with the old pack bytes.

## 7. Storage contract and publish order (§4.12, §8.8)

Documents (all admin-only in `firestore.rules`; written only by this tool; the API only
reads them — see `browser-extension-backend.md` §7):

| Path | Data |
|---|---|
| `browserDatasetCurrent/current` | `{manifest, datasetVersion, manifestText, etag}` — `manifestText` is the exact JCS text, `etag` its sha256 in quotes, `datasetVersion` a u64 decimal string (the value `/sync` compares) |
| `browserDatasetPacks/<version>` | `{chunks, compressedBytes, sha256}` |
| `browserDatasetPackChunks/<version>__<index>` | `{dataBase64}` (default 512 KiB raw per chunk → ~699 KB base64, under the 1 MiB document limit) |

`publishDataset` order and checks:

1. Offline prechecks: `canonicalize(manifest) === manifestText` (`MANIFEST_TEXT_MISMATCH`),
   signature (`MANIFEST_SIGNATURE_INVALID`), key-id binding (`SIGNING_KEY_MISMATCH`),
   `validateManifestContent`, pack length + sha256 (`PACK_MISMATCH`), chunk count 1..200,000
   (`PACK_CHUNKING`). Nothing is written when a precheck fails.
2. Read the current doc. Absent → validate as first version (`previousDatasetVersion: null`),
   publish is a create-under-`exists=false` (a concurrent create → `CURRENT_CONFLICT` drifts
   fail). Present → `parseCurrentDoc` (`CURRENT_DOC_MALFORMED` on shape or inconsistency);
   equal version with identical text → idempotent `already_current` (ensures the pack assets
   exist, writes only missing ones, logs `dataset_publish_noop`); equal version with different
   text → `VERSION_CONFLICT`; lower → `VERSION_NOT_MONOTONIC`; higher → re-validate against
   the current manifest (linkage, shrink gates).
3. Ensure immutable assets first: every chunk and the meta doc are create-only
   (`PATCH ?currentDocument.exists=false`); an existing doc with identical bytes is accepted
   (resumable partial upload), a differing one is `PACK_CONFLICT`. Old versions' assets are
   never deleted — the current and previous packs remain served on the VPS, which is what
   makes rollback-by-new-version possible.
4. Only then switch the mutable pointer: replace `browserDatasetCurrent/current` under its
   `updateTime` precondition via `POST documents:commit` with
   `writes:[{update:{name, fields}, currentDocument:{updateTime}}]`; stale precondition
   (409 or 400 `FAILED_PRECONDITION`/`ABORTED`) → `CURRENT_CONFLICT`. On the Firestore
   emulator the same precondition via `PATCH` is ignored (verified by probe: PATCH with
   `currentDocument.updateTime` returns 400 FAILED_PRECONDITION "stored version … does not
   match the required base version (0)"), so `:commit` is used — it is the canonical REST
   write on production as well.
5. `writes` counts chunk/meta creations plus the final current-doc write. Result summary:
   `{status, datasetVersion, etag, chunks, compressedBytes, sha256, packPath, writes}`.

Serving is the Step 3 API (`functions/browser-extension/routes-public.js`): manifest route
returns `manifestText` with `application/json; charset=utf-8`, `cache-control: no-cache` and
the quoted etag (304 on `if-none-match`); pack route returns the reassembled gzip bytes with
`etag: "<sha256>"`, `cache-control: public, max-age=31536000, immutable`, and 503 when the
stored length/sha does not verify.

## 8. Real catalogue v1 (staged 2026-12-27)

`npm run build:dataset -- --version 1 --key-id dataset-manifest-2026-12-27 --key-file
~/.myexodus-dataset-manifest-key/dataset-manifest-key.pem`:

- out dir `browser-extension/build/dataset/v1/` (gitignored): `pack.ndjson.gz` 3,165,998 B,
  `manifest.jcs.txt`, `manifest.json`, `attribution.txt` 656 B, `quarantine.ndjson` (empty),
  `build-report.json`.
- `categoryCounts {adult:508204, gambling:131782, social:817}`, `quarantineCounts` all 0,
  `previousDatasetVersion: null`, `records: 640803`, `sha256` =
  `42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed`,
  `packPath /api/v1/browser/datasets/1/pack.ndjson.gz`,
  `etag "68d795c76120280c6b731be790d4c272c332c3102d72e080f043381b26c85aa0"`.
- Independent re-check: `verifySignedManifest` with the pinned SPKI → true;
  `canonicalize(manifest.json)` equals `manifest.jcs.txt`; signature 86 chars; 20 keys.
- Not published to production: production publish is a release operation (Step 15, §13.5)
  and requires the owner go. The emulator run proves the same CLI path including the real
  640,803-row pack (7 chunks).

## 9. Verification evidence (what proves the Step 4 line)

| Requirement (plan) | Proof |
|---|---|
| Export authoritative Android catalogue, normalize, validate (§8.2) | `manifest.test.mjs` export test (fixture reasons: `url_or_scheme_syntax`, `ip_literal`, `normalization_rejected`, `public_suffix`, `reserved_canary_host`; dedupe; cross-category; determinism); `catalogue-real.test.mjs` (exact report values on `domain_dataset_5.db`); Step 0 CLI re-run identical except timestamp |
| Stage gzip NDJSON pack, exact two fields, hard limits (§4.12) | `catalogue-real.test.mjs` (gzip/NDJSON lengths, sha, max line); `verifyPackAgainstManifest` tests; emulator test 3 gunzips 640,803 lines and checks first/last record; `validateManifestContent` limits tests |
| Sign JCS manifest; verify signature (§4.12) | `manifest.test.mjs` signed-manifest test (shape, canonical text, etag, verify, tampered counts rejected); signature self-check in the build CLI; real v1 staged + independently verified |
| Monotonic version; previous linkage (§4.12, §8.8) | `validateManifestContent` tests (`MANIFEST_MONOTONIC`, `MANIFEST_PREVIOUS`); `publisher.test.mjs` v2 linked → published, v1 → `VERSION_NOT_MONOTONIC`, unlinked v3 → `MANIFEST_PREVIOUS`; emulator test 2 stale republish v1/v2 rejected |
| Shrink reason for every decrease; two-person approval > 10 percent (§4.12) | `manifest.test.mjs` shrink-rules test (exact 10 percent needs reason only; 11 percent needs approval; approver shape/distinctness/RFC3339; unexpected reason/approval rejected); emulator test 2 rollback without review → `MANIFEST_SHRINK_REASON`, reasons only → `MANIFEST_SHRINK_APPROVAL`, 1 approver → rejected, 2 approvers → published |
| Reject empty pack / zero-count category / missing counts (§4.12) | `validateManifestContent` tests (`MANIFEST_EMPTY_PACK`, `MANIFEST_ZERO_CATEGORY`, `MANIFEST_CATEGORY_COUNTS`) |
| Quarantine reviewed dispositions; fail > 50 rows or > 0.01 percent (§4.12) | `quarantineReviewGate` tests (empty, missing, pass with `betting→gambling`, unknown, invalid, 51 rows → `QUARANTINE_LIMIT_EXCEEDED`, 1-in-10,000 passes vs 2-in-10,000 fails) |
| Publish immutable pack assets before the current manifest (§8.8, §13.4) | `publisher.test.mjs` publish-order test (chunks 0–3, meta, then current; writes count); emulator tests assert the served manifest and pack |
| Idempotent publish, conflicts, resume (§13.4/§8.8) | `publisher.test.mjs` republish (`already_current`, 0 writes), same-version different text → `VERSION_CONFLICT`, partial resume, `PACK_CONFLICT`, malformed current doc, race → `CURRENT_CONFLICT`; emulator test 1 republish |
| Rollback = new higher version pointing to older approved pack bytes; keep current+previous packs (§4.12, §13.4) | `buildRollbackManifest` tests; `publisher.test.mjs` rollback test; emulator test 2 (v3 rollback to v1 bytes, manifests for versions 3/1/2 all still served, v3 meta doc) |
| D9 licence notice in the manifest | `manifest.test.mjs` licence test (`MANIFEST_LICENCE`); real v1 manifest `licence` from `ATTRIBUTION.txt`; emulator test 3 checks licence fields |
| D10 local protected key | `dataset-manifest-keygen.sh` run; `loadSigningKey` tests (valid, SPKI round-trip, bad key id, missing file, RSA → `KEY_INVALID`); key file perms verified 600/700 |

## 10. Recorded decisions, deviations and open items

1. **D10 supersedes §13.4 KMS for V1** — local protected key files (owner decision
   2026-12-27); key ID, dates and rotation recorded in §5.
2. **`:commit` for the current-doc precondition** — the Firestore emulator ignores
   `currentDocument.updateTime` on `PATCH` (probe: 400 FAILED_PRECONDITION base version (0) );
   `POST documents:commit` enforces it on the emulator and is the canonical production REST
   write. Recorded because a future maintainer might "simplify" it back to PATCH on the
   basis that it works.
3. **"Signed shrinkApproval record" interpretation** — the approvals are fields inside the
   signed manifest (`shrinkApprovals[category]`), covered by the dataset key signature; no
   separate signature per approver is required by §4.12. Two distinct approver names + UTC
   time are enforced.
4. **Quarantine dispositions closed set** — V1 accepts only `excluded_invalid`; the
   manifest carries only per-category counts (`quarantineCounts`), the per-row reviewed
   record stays in `quarantine.ndjson` / `build-report.json` in the build directory.
5. **Pack sort order** — records sorted by category order (`adult, gambling, social`) then
   domain; the plan does not dictate an order, and a fixed order keeps the pack bytes
   deterministic across rebuilds.
6. **Build determinism guard** — rebuilding the same `--version` is allowed only when the
   existing `manifest.jcs.txt` and `pack.ndjson.gz` are byte-identical (`OUTPUT_CONFLICT`
   otherwise), so a staged version is effectively immutable.
7. **OPEN (Step 15 / release):** production publish has not been run — requires owner go;
   the production Firestore REST endpoint path (`--access-token`) is the standard Google
   Firestore REST API but has only been exercised against the emulator so far. Extension
   Step 10 (dataset staging/activation) will consume the manifest schema above via the
   Step 3 manifest route.
8. **Note for Step 10/15:** `datasetVersion` is carried as a decimal string everywhere
   (`manifest.datasetVersion`, current doc `datasetVersion`, `/sync` comparison); never
   parse it as a JS number.
