# Browser Extension DNR Compiler and Activation Journal (Step 9)

*Status 2026-12-28 — IMPLEMENTED (ADR #367). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 9, §4.3–§4.6, Revision 2.1 §3, D8.*

This step implements the pure DNR compiler (priority table, deterministic rule IDs, exact
budgets, category/personal/allow-list/canary rules, per-group deltas) and the durable
activation journal with the rule manager (single-flight coordinator, journaled activation,
changed-ID readback, full readback, cheap check, compensation, crash recovery). The modules
are pure TypeScript over an injectable `DnrApi` interface; nothing is wired into the
background runtime yet (Step 11). Canary host is `myexodus-53804.web.app` per owner decision
D8, overriding the plan's `dnr-canary.myexodus.app`.

## 1. Files (created / changed in Step 9)

```text
browser-extension/
  src/core/filtering/ruleErrors.ts          NEW: DnrCompileError + closed code set
  src/core/filtering/priorities.ts          NEW: single priority table (§4.3) + category order
  src/core/filtering/ruleIds.ts             NEW: deterministic ID bases/slots, canary constants,
                                            RULE_GROUP_IDS, owned ranges, groupIdForRuleId
  src/core/filtering/ruleBudget.ts          NEW: computeRuleBudget + worstCaseBudget, family quotas
  src/core/filtering/ruleModel.ts           NEW: DnrRule canonicalization, resource types per family,
                                            normalizeReturnedDnrRule, RuleSnapshot, canonical digests,
                                            snapshotFromCompile/snapshotFromObserved, delta computation
  src/core/filtering/ruleCompiler.ts        NEW: compileDnrRules (§4.3) with exact validation
  src/core/filtering/activationJournal.ts   NEW: journal record schema/parser, ruleSnapshots store,
                                            ActiveRuleState parser, In-transaction put/delete helpers
  src/core/filtering/ruleManager.ts         NEW: createRuleManager — serialize, activate,
                                            recoverOnStartup, fullReadback, cheapRuleCheck,
                                            acknowledgePending; browserDnrApi adapter
  src/core/persistence/repositories.ts      + META_KEYS.activeRuleState, requestToPromise,
                                            transactionDone exports
  package.json / package-lock.json          + fake-indexeddb devDependency (tests)
  tests/unit/filteringCompiler.test.mjs     NEW: 27 tests (compiler, budget, IDs, deltas, model)
  tests/unit/ruleManager.test.mjs           NEW: 38 tests (journal, activation, recovery, readback,
                                            compensation, quotas, validation, serialization)
```

## 2. Rule model, priorities and deterministic IDs (plan §4.3)

One priority table (`priorities.ts`) is the only source of rule priorities: allow-list
`1000` (`allow`); personal redirect `500` / fallback `499`; adult `130`/`129`; gambling
`120`/`119`; social `110`/`109`; D5 SafeSearch rewrite `100` (`safeSearchRedirect`);
enforcement canary `2000`. No rule is ever generated with a priority outside this table
(`validateCompiledRule` rejects any drift).

- **Category chunk** (K = `500`, `ruleIds.ts`): two rules with the same `requestDomains`
  slice of the sorted, deduped category list: a `main_frame` `redirect` to
  `/blocked.html?category=<enum>` at the category redirect priority, and a `block` fallback
  whose `resourceTypes` includes `main_frame` plus every supported type for the family
  (Chromium: the 14-type list incl. `websocket`, `webtransport`, `webbundle`; Firefox: the
  supported subset without `webtransport`/`webbundle`). Redirect destination is
  `{extensionPath}` on Chromium and `{url: moz-extension://…/blocked.html?category=<enum>}`
  on Firefox, with the base validated as a `moz-extension://<uuid>` origin; a missing or
  malformed Firefox base fails the compile (`redirect_base_missing`).
- **Personal restriction**: two rules per active restriction at priorities 500/499 with
  redirect category `personal_rule`. Expiry is evaluated only against a supplied verified
  `nowServerMs`; with no server time a restricted entry stays compiled. Expired entries are
  counted in `personalExpiredCount` and not compiled.
- **Allow-list**: one `allow` rule per chunk of sorted deduped domains with the family's full
  resource-type list (never `allowAllRequests`).
- **Canary**: one permanent rule, ID `1200000`, priority `2000`, `block`,
  `requestDomains: ["myexodus-53804.web.app"]`, `urlFilter:
  "||myexodus-53804.web.app/_mx/dnr-probe^"`, `resourceTypes: ["xmlhttprequest"]` (D8).
  Always appended; never removed by policy or dataset changes.
- **IDs**: category redirect `100000 + slot*100000 + chunk` (adult 0, gambling 1, social 2),
  category fallback `500000 + slot*100000 + chunk`; personal redirect `1000000 + index`,
  fallback `1001000 + index` (index over active personal rules sorted by domain then
  ruleId); SafeSearch redirect `1090000 + index` (D5, 1090000–1090999, below the allow-list
  band); allow `1100000 + chunk`; canary `1200000`. Duplicate IDs fail compilation
  (`rule_id_conflict`); a rule landing outside its group's range fails validation.
- **SafeSearch (D5, ADR #376, ADR #377)**: 4 `main_frame` `redirect` rules with
  `action.redirect.transform` (google_search `safe=active` on `/search`, bing_search
  `adlt=strict` on `/search`, duckduckgo `kp=1`, yandex_search host
  `familysearch.yandex.ru`) plus 1 YouTube `modifyHeaders` rule (ID `1090004`,
  `requestHeaders: [{header: "YouTube-Restrict", operation: "set", value: "Strict"}]` on
  the 5 `youtube_strict` hosts, all family-supported resource types), priority `100`, IDs
  `1090000`–`1090004`, group `safesearch` (in `RULE_GROUP_IDS` between `personal` and
  `allow`; `CompiledGroup.kind` `'safesearch'`). The 4 rewrites compile only while
  `policy.categoryToggles.adult` is on (the phone's SafeSearch gate); the YouTube header
  rule additionally requires `policy.youtubeRestricted !== false` (absent = on, the phone
  default). `validateSafeSearchRule` requires priority `100`; for redirects a `transform`
  redirect without `url`/`extensionPath` and `resourceTypes` exactly `["main_frame"]`; for
  the `modifyHeaders` rule the single header operation above, no `urlFilter`, the exact 5
  hosts and `main_frame` present in `resourceTypes`. `ruleModel.ts` supports the
  `modifyHeaders` action shape (`DnrHeaderOperation`, normalization, readback).
  Full spec and live evidence: `browser-extension-safesearch-addendum.md`.
- **Normalization and validation**: every compiled rule passes `canonicalizeDnrRule` (fixed
  key order, sorted arrays, redirect shape for the family), then `validateCompiledRule`
  checks priority, resource types against the family's allowed set, redirect prefix/category
  and canary shape. Invalid domains (labels, all-numeric, length), canary-reserved hosts in
  policy or dataset input, and malformed policy snapshots fail with closed codes
  (`policy_invalid`, `dataset_invalid`, `canary_host_reserved`, `unsupported_resource_type`,
  `rule_invalid`). No rule is silently dropped: any discard fails the whole compile.
- **Digests**: `canonicalRuleDigestHex` hashes the sorted canonical rule array (JCS text);
  per-group digests are reported alongside per-category normalized counts, chunks, safe /
  unsafe / total counts, quotas and headroom in `CompileDnrReport`.

## 3. Budget (plan §4.3)

`computeRuleBudget` computes `total = 2*C + 2*B + ceil(A/K) + S + 1`, unsafe (redirects +
`modifyHeaders`) `C + B + S`, safe `C + B + ceil(A/K) + S + 1` (C = enabled-category chunk
count — a disabled category's domains are counted in `categoryDomainCounts` but emit no rules
and `categoryChunks` is 0 for it; S = `safeSearchRuleCount`, 4 rewrite rules + 1 YouTube
header rule while `categoryToggles.adult` is on, minus the header rule when
`youtubeRestricted === false`, 0 when adult is off). Enforced limits, each a closed
`RuleBudgetFailureCode`: app total `4500`, personal
`500`, allow `1000`, Chromium `30000` total / `5000` unsafe, Firefox `5000` total; optional
runtime quotas (`maxDynamicRules` / `maxUnsafeDynamicRules`) tighten further.
`worstCaseBudget` computes the pre-release maxima check (all categories, B = 500, A = 1000,
S = `SAFESEARCH_MAX_RULE_COUNT` = 5).
A budget failure is `DnrCompileError('dnr_capacity_exceeded')`; nothing is truncated.
`FAMILY_RULE_QUOTAS` carries the default per-family quotas; the live runtime quotas come
from the `DnrApi` (`browserDnrApi` reads the `MAX_NUMBER_OF_DYNAMIC_RULES` /
`MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES` namespace constants; see §6.4).

## 4. Snapshots and incremental group deltas (plan §4.4)

`RuleSnapshot` is `{compilerVersion, family, digestHex, ruleCount, groupCounts, rules}` —
the complete owned-rule set (canonical, sorted by ID) with per-group counts and the canonical
digest. `parseRuleSnapshot` validates exact shape (keys, sorted ids, group counts, digest
format) but does not recompute the digest (that is `ruleSnapshotDigestHex`, used by
readback). `snapshotFromCompile` builds it from a `CompileDnrReport`;
`snapshotFromObserved(family, rules)` snapshots rules returned by the browser after
normalization (used when metadata is missing but owned rules remain).

`computeSnapshotDelta(previous, target)` returns `{removeRuleIds, addRuleIds, changedGroups}`:

- A group whose canonical rules are digest-equal keeps its existing IDs untouched.
- A changed group's old rules are removed and new rules added (category toggle, pack
  update, personal change, allow change each touch only their own group).
- `addRuleIds`/`removeRuleIds` are the complete sorted delta; a revision that changes no
  effective group yields empty lists and `changedGroups: []` → zero DNR mutations.

The delta is applied in one `updateDynamicRules({removeRuleIds, addRules})` call; the entire
delta is compiled and budget-checked before mutating DNR.

## 5. Durable activation journal (plan §4.5)

`activationJournal.ts` owns the `activationJournal` store (single record id `activation`,
schema version 1) and the `ruleSnapshots` store (slots `active`, `previous`, `orphaned`).
A journal record holds: `activationId`, `phase`, `createdAtMs`, complete `previous` and
`target` policy sides (`policyEpoch`, `revision`, `datasetVersion`, `categoryToggles`,
`digestHex`, `ruleCount`, `groupCounts` and the complete `RuleSnapshot`), `removeRuleIds`,
`addRuleIds`, `changedGroups`, `acknowledgement {state, requestId, bodyDigestHex}` and
`failureCode`. The parser is exact-key and cross-checks each side's digest/ruleCount/group
counts against its snapshot, so a tampered or corrupt record reads as `corrupt`.

Phases: `prepared`, `dnr_applied`, `readback_verified`, `committed`, `committed_ack_pending`,
`acknowledged`, `rollback_required`. (`committed` is the plan §4.5 step 7 phase; the phase
list sentence omits it but step 7 names it.) `writeActivationJournal` /
`putJournalInTransaction` etc. and the rule-snapshot helpers operate on the existing
IndexedDB database; `readActivationJournal` distinguishes `none` / `ok` / `corrupt`.

## 6. Rule manager (plan §4.4–§4.5)

`createRuleManager({openDb, dnr, family, acknowledge?})` returns `{activate,
recoverOnStartup, fullReadback, cheapRuleCheck, acknowledgePending}`. Every operation is
serialized through one in-memory promise queue (runtime single-flight; no persisted lock).

### 6.1 `activate(request, {resolveLatest?})`

1. **Validate request**: `report.family === family`, `report.compilerVersion ===
   DNR_COMPILER_VERSION`, compiled rules internally consistent with the report digest/counts,
   `datasetVersion` non-empty, acknowledgement descriptor (when present) has a non-empty
   requestId and a SHA-256 hex body digest → otherwise `{status:'rejected', code:
   'target_mismatch'}` with zero side effects.
2. **Blocked checks**: a corrupt journal → `blocked journal_corrupt`; an outstanding
   `committed_ack_pending` → `blocked ack_pending`; a journal in `rollback_required` or a
   state that cannot be verified → `blocked rollback_required` / `unverifiable`.
3. **Read current metadata/snapshots**; build the target snapshot (`snapshotFromCompile`)
   and the `previous` side from the active snapshot + stored metadata.
4. **`no_change`**: when the existing `activeRuleState` and active snapshot already match
   family, compiler version, digest, revision, policyEpoch, datasetVersion and toggles →
   `{status:'no_change', digestHex, revision}` with zero DNR mutations and no journal.
5. **Zero-delta metadata commit**: when `computeSnapshotDelta(previous, target)` is empty
   (same rules, e.g. a revision-only bump), still journal the activation (`prepared`),
   commit metadata/pointers in one multi-store transaction (probe + status update +
   activeRuleState + journal phase), then run the acknowledgement flow — zero DNR calls.
6. **Prepare**: persist the journal with phase `prepared` (both complete snapshots and the
   delta) in a committed transaction **before** any DNR call. A write failure →
   `{status:'storage_failed', stage:'journal_prepare'}` with zero DNR calls.
7. **Apply**: call `updateDynamicRules({removeRuleIds, addRules})` exactly once. Errors are
   classified: `MAX_NUMBER_OF_(UNSAFE_)?DYNAMIC_RULES` or `/exceed/i && /rule/i` →
   `apply_failed dnr_capacity_exceeded`; anything else → `apply_failed dnr_apply_failed`.
   The journal stays `prepared` (recovery rolls back); no state was advanced.
8. **`dnr_applied`**: persist phase; a failure is compensated (below).
9. **Changed-ID readback**: `getDynamicRules()`, normalize every returned rule through
   `normalizeReturnedDnrRule` (the browser returns fewer/null fields than it accepts),
   filter to the changed MyExodus-owned rule IDs (group windows, not the full owned range
   gaps), sort by ID, compare exact canonical data/IDs/counts against the target delta, and
   compute the prospective full owned-rule digest from the previous verified snapshot plus
   the changed-group delta. Mismatch or read failure triggers compensation.
10. **`readback_verified`**: persist phase.
11. **Commit**: in one IndexedDB transaction persist active policy/dataset pointers, active
    state (`ActiveRuleState`: activationId, compilerVersion, family, epoch/revision/dataset
    version, toggles, digest, ruleCount, groupCounts, activatedAtMs), status dimensions
    (`statusUpdate` merged into `StoredStatus`), the active snapshot slot (and previous
    slot), any `commitExtra` probes, journal phase `committed`, and clear the orphaned slot.
    A failure aborts the transaction (rolls back probes) and compensates.
12. **Acknowledgement**: when a descriptor was supplied, persist phase
    `committed_ack_pending` with the exact `{requestId, bodyDigestHex}` before invoking the
    `acknowledge` callback. `true` → persist `acknowledged`, clear the journal and snapshots
    bookkeeping, result `acknowledgement: 'acknowledged'`; `false` → leave journal in
    `committed_ack_pending`, result `'pending'`; no descriptor → clear the journal and
    result `'not_required'`.

Result shapes: `activated` (with `dnrMutations: 0|1`, `changedGroups`, digest/revision/rule
count, acknowledgement), `no_change`, `blocked`, `rejected`, `apply_failed`, `compensated`,
`rollback_failed`, `storage_failed`.

`{resolveLatest}` lets the caller re-read the latest desired policy/dataset after the
coordinator begins; when it returns a newer request the manager evaluates it instead of the
older queued one (tested: old report superseded by a newer revision compiled into 1
activation).

### 6.2 Compensation (§4.5)

On a readback failure/mismatch or a persist failure after `dnr_applied`, the manager applies
one compensating atomic update restoring the previous known-good snapshot: it removes ALL
installed MyExodus-owned rule IDs observed and re-adds the complete previous snapshot rules
(initial activation: removes all owned, adds none → empty rule store). It then re-reads and
verifies the previous digest. Result `{status:'compensated', reason:
'readback_failed'|'readback_mismatch'|'persist_failed', restoredPrevious}`; on a failed
compensation `{status:'rollback_failed', reason}` with the journal set to
`rollback_required` and enforcement `unknown`/`unavailable`. Status is never reported
protected after an unverified rollback.

### 6.3 Recovery (`recoverOnStartup`) and full/cheap readback

`recoverOnStartup()` runs before normal sync (caller: Step 11) and returns `{journal,
acknowledgement, verification}`:

| Recorded state | Observed DNR | Outcome |
|---|---|---|
| no journal | — | `none` |
| corrupt journal | — | `corrupt` (blocks activation) |
| target rules match target digest | — | `forward_committed` (metadata/pointers committed, acknowledgement flow runs; `committed_ack_pending` retries the exact stored acknowledgement without reapplying DNR) |
| previous rules match previous digest | — | `previous_preserved` (metadata untouched, retry target only after fresh compile) |
| neither matches | — | one atomic restore of the previous snapshot + verify → `rolled_back`; restore failure → `rollback_required` |
| committed_ack_pending + descriptor | — | retry acknowledgement → `acknowledged` / `ack_pending` |
| committed, no descriptor | — | journal cleared → `cleared` |
| rollback_required + rules verified | — | `rolled_back` |

Full readback (`fullReadback()`) drops a foreign extension's rules and checks all owned
rules: `verified` (digest + count), `mismatch` with reason `digest_mismatch` /
`count_mismatch` / `unexpected_rule` / `snapshot_corrupt`, `no_active_snapshot`
(`ownedRuleCount`, `orphaned`) or `read_failed`. A tampered snapshot digest reads as
`snapshot_corrupt` (status `unavailable`); a failed `getDynamicRules` → `read_failed`
(status `unknown`).

If local metadata is missing but MyExodus-owned rules remain installed, the manager snapshots
those observed rules into the `orphaned` slot and keeps them (never erases, never claims
verified); the next journaled activation replaces them atomically and clears the orphaned
slot. An identical re-delivery against the orphaned snapshot performs a zero-mutation
metadata commit and adopts the snapshot.

`cheapRuleCheck()` performs the 15-minute wakeup check: owned-rule count/ID check only (no
hashing of the full rule set); foreign rules are ignored; content-only priority drift is
still `ok` (IDs/count match) — the 6-hourly/startup full readback owns content. It preserves
a sentinel `enforcement: 'partial'` status without writes. `acknowledgePending()` handles
only the `committed_ack_pending` state (`none` / `corrupt` / `not_in_ack_phase` /
`acknowledged` / `pending`); a committed journal without a descriptor clears.

### 6.4 `browserDnrApi` adapter

`browserDnrApi(api?)` wraps the real `chrome.declarativeNetRequest` namespace into `DnrApi`:
`getDynamicRules` and `updateDynamicRules` (bound to the namespace, `self === namespace`),
and the runtime quotas read from the `MAX_NUMBER_OF_DYNAMIC_RULES` /
`MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES` namespace constants through `quotaValue` (positive safe
integer, else `null`; Firefox has no unsafe-rule constant). A missing API or method throws
`declarativeNetRequest API unavailable`.

## 7. Observability (ADR #349 gate)

Step 9 is a pure module with no background wiring yet; it records no diagnostics or
telemetry rows. The extension's device-side telemetry rail is added at the extension
UI/state steps (§7 Steps 13–14) — the activation outcomes (`activated` / `no_change` /
`blocked` / `apply_failed` / `compensated` / `rollback_failed` / recovery outcomes) are
shaped as closed tokens ready to map onto it. No new Android ledger area/code.

## 8. Verification evidence (2026-12-28)

- `npm test` — **154/154 pass** (65 new: `filteringCompiler.test.mjs` 27,
  `ruleManager.test.mjs` 38). Previously 89/89.
- `npm run test:crypto-vectors` — 11/11.
- `npm run typecheck` — exit 0, clean (fix: `putJournalInTransaction` and
  `putSnapshotInTransaction` now return `.then(() => undefined)` — `requestToPromise`
  resolves to `IDBValidKey`).
- `npm run lint` — `lint ok: 42 TypeScript files, 4 HTML pages, 2 manifests`.

Test coverage highlights:

- `filteringCompiler.test.mjs`: priority table values, deterministic IDs for every group
  and slot, chunking at K=500, dedupe + cross-category overlap, redirect URL carries only
  the fixed category enum, Chromium `extensionPath` vs Firefox `moz-extension://` URL,
  reserved canary host rejection, invalid domain rejection, budget counts and every failure
  code (app cap, personal, allow, browser total/unsafe, runtime quotas), worst-case budget
  coexistence, toggles (adult only / all off → only canary), personal expiry vs
  `nowServerMs` vs no server time, allow-list rules (never `allowAllRequests`), canary rule
  shape and priority, group digests and snapshot parsing (tolerant of extra fields only
  where specified; tampered digest accepted by shape parser, caught by readback), delta
  computation (group-local changes, no-change, category toggle, allow change, personal
  change), `normalizeReturnedDnrRule` browser shape normalization (redirect extensionPath /
  url, null urlFilter, extra fields dropped).
- `ruleManager.test.mjs` (fake-indexeddb + fake DNR with hookable failures): initial
  activation journal-then-DNR ordering and post-state (journal cleared, active snapshot,
  activeRuleState, status, revision/datasetVersion, deviceAuthorization merge); identical
  re-delivery `no_change` (0 DNR calls, fresh manager too); revision-only zero-delta with
  acknowledgement descriptor (`committed_ack_pending` observed by callback, `acknowledged`,
  dnrMutations 0); unconfirmed acknowledgement (`pending`, further activate blocked
  `ack_pending`, `acknowledgePending` retry, fresh manager `recoverOnStartup`
  `acknowledged`, then next activation succeeds); `acknowledgePending` matrix; journal
  prepare failure (`storage_failed journal_prepare`, 0 DNR calls); apply failure
  classification (`dnr_capacity_exceeded` and `dnr_apply_failed`) and rollback recovery;
  readback failed / mismatch compensation (restores previous, removes all installed owned
  ids, verified); persist failures at `dnr_applied` / `readback_verified` / commit
  (`commitExtra` probe rollback, multi-store transaction abort) all compensated; initial
  activation mismatch compensation (empty store, `restoredPrevious:false`); rollback
  failure → `rollback_required` journal + blocked activation + heal → `rolled_back`;
  crafted journals for `previous_preserved`, `forward_committed` (metadata + previous slot),
  `committed_ack_pending` + ack retry, stray owned rule → `rolled_back`; rollback_required
  recovery with failing then healing DNR; corrupt journal blocks activation; committed
  journal acknowledged/cleared; interrupted prepared journal recovered before new activation
  (supersede); zero-delta metadata commit failure → forward-committed on recovery;
  `fullReadback` matrix (verified, count/digest/unexpected/read_failed, tampered snapshot
  `snapshot_corrupt`, orphaned owned rules never erased); orphaned snapshot adoption and
  replacement; `cheapRuleCheck` matrix incl. foreign-rule ignore and sentinel status
  preservation; `resolveLatest` supersede and fallback; concurrent `activate` serialization;
  runtime quota rejection before any DNR call; 10 invalid-request shapes
  (`target_mismatch` with zero side effects); `browserDnrApi` binding + quota null cases;
  journal record parser accepts a crafted record and rejects 12 tampers; `parseActiveRuleState`
  accept/reject matrix.

## 9. Honest limits

- **Not wired into the background runtime.** `createRuleManager`/`compileDnrRules`/
  `snapshotFromObserved` are pure modules; the background service worker calls them in
  Step 11 (#167): policy sync, dataset staging/activation (#166), startup recovery, 6-hourly
  full readback, 15-minute cheap check, alarm lifecycle. Until then no extension build ships
  active DNR rules.
- **D5 SafeSearch rule group** — implemented 2026-12-28 (ADR #376,
  `browser-extension-safesearch-addendum.md`): the rewrite group is gated by the existing
  signed `categoryToggles.adult`. ADR #377 (2026-12-29) adds the YouTube Restricted Mode
  header rule (`modifyHeaders`, ID `1090004`) gated by the additive
  `youtubeRestricted` policy field (absent = on; phone default). Not mirrored: the phone's
  `edge_sidebar` DNS provider (documented gap); no Firefox packed-browser leg for the
  transform / `modifyHeaders` readback shapes (unit-tested).
- **`no_change` + drift gap (carried to Step 11).** An identical `activate()` returns
  `no_change` without consulting observed DNR, and a zero-delta metadata commit does not
  repair observed drift; Step 11 must decide how a failing `fullReadback()` triggers a
  journaled re-install.
- **Firefox redirect path is compile/shape-verified only here.** The `moz-extension://`
  base must be the profile's real `runtime.getURL()` origin and is verified after a cold
  restart at the Step 15 packed-browser leg (D7 Chrome 150 / Firefox 162 on this Mac).
- **No device or browser leg yet.** All 154 tests run in Node with fake-indexeddb and a
  fake DNR API; real `declarativeNetRequest` quota reporting, real `getDynamicRules`
  shape, and real IndexedDB are proven at Step 15 (D7).
- **Quota reporting uses the namespace constants**, not `getAvailableDynamicRules` (not
  universally available). Firefox has no unsafe-rule constant
  (`maxUnsafeDynamicRules: null`).
- **Runtime integration** of `worstCaseBudget` (the pre-release maxima check) is a compiler
  report function only; no build-time CLI gate calls it yet (Step 15 release operations).
