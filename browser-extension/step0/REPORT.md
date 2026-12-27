# Step 0 — DNR full-catalogue feasibility report

**Verdict: FAIL — hard fail-stop (plan FR-03, §7 Step 0, §17 line 1663).**
**Selected chunk size K: none.** V1 implementation stops here: no backend, Android,
UI or extension feature integration was started, and none may start under this
specification. No static-ruleset fallback, top-N catalogue, Firefox-only tier,
reduced browser matrix, native companion or alternate filtering engine was built.

Run date: 2026-12-27. Spec: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md`
(Rev 2.0). Owner decisions D1–D11 recorded in task #152.

---

## 1. Why the gate stops

The mandatory FR-05 native-block fallback does not hold on **any** of the five
supported browsers. With the extension's `<all_urls>` host access absent or
removed, navigating a real catalogue adult domain (`kcgrcl.com`) loads the page
and reaches the origin server: the higher-priority redirect does not apply
(host access gone, as designed) and the one-priority-lower native `block`
fallback also does not apply (`blockedEvents: 0`, `serverRequests: 1`,
`outcome: navigated`).

| Browser | permissionDegrade (host access ON_CLICK / removed) | Firefox absent-host-access initial state |
|---|---|---|
| Chrome 150.0.7871.125 | **FAIL** — navigated, 0 blocked, 1 server request | n/a |
| Edge 150.0.4078.99 | **FAIL** — navigated, 0 blocked, 1 server request | n/a |
| Brave 150.1.92.144 | **FAIL** — navigated, 0 blocked, 1 server request | n/a |
| Opera 134.0.5954.66 | **FAIL** — navigated, 0 blocked, 1 server request | n/a |
| Firefox 153.9.0esr | **FAIL** — navigated, 0 blocked, 1 server request | **FAIL** — navigated, 0 blocked, 1 server request |

After restoring host access, every browser immediately redirects the same URL to
the local block page (`blocked.html?category=adult`, 0 server requests) — the
rules themselves are installed and correct; the fallback path is what fails.
This is chunk-size independent: every K compiles the same two-rule shape per
chunk (redirect at category priority, native block one priority lower with
explicit `resourceTypes` including `main_frame`).

FR-05 states: *"The fallback behavior under absent, withheld, 'on click' and
selected-site host access is a mandatory signed-build test on every supported
browser. A browser build that cannot prove the fallback must not be released as
supported and must never report full protection."* FR-03 / §7 Step 0: *"if any
supported browser fails, stop the entire V1 implementation before backend,
Android or UI integration and return the reproducible failure report. Do not
implement a static-ruleset fallback, top-N catalogue, Firefox-only
full-coverage tier, reduced browser matrix, native companion or alternate
filtering engine under this specification. Any such change requires a separately
approved, versioned architecture specification."*

---

## 2. Environment and exact builds

Machine: macOS 12.7.6 (21H1320), x86_64, Intel Core i5-5287U @ 2.90 GHz, 4
cores, 8 GB RAM. Node v22.24.0; geckodriver 0.36.0 (a3d5085).

Per owner decision D7 this Mac is the only test machine. All builds below are
**test vehicles only** — the product support floor remains Chrome/Chromium ≥121,
Firefox ≥149, Edge/Brave/Opera ≥121 on Windows/macOS/Linux. Manifests and APIs
were not constrained to macOS 12.

| Browser | Version | Acquisition / hash | Notes |
|---|---|---|---|
| Chrome | 150.0.7871.125 | owner-installed (`/Applications/Google Chrome.app`) | last MacOS-12 build |
| Edge | 150.0.4078.99 | msedge `.pkg` sha256 `4a83663914688acea69c66632658494a842c8d136455cd2e20fb36df4f5230a9`, team `UBF8T346G9` | last MacOS-12 build |
| Brave | 150.1.92.144 (Chromium engine 150.0.7871.186) | `Brave-Browser-x64.dmg` sha256 `0a9416e6c1b77a4241d9c99d4f6702e86ea468a013c40e992ce07cb354ae8526`, team `KL8N8XSYF4` | last MacOS-12 build |
| Opera | 134.0.5954.66 | `Opera_134.0.5954.66_Setup.dmg` sha256 `7e5eb1e50fd7dfaa825655c29bf1e8e084c1b48c406436d28cd67b2c1f5a0633`, team `A2P9LX4JPN` | last MacOS-12 build |
| Firefox ESR | 153.9.0esr (reports Firefox/153.0) | `Firefox 153.9.0esr.dmg` sha512 `471e8515…c481526` verified against SHA512SUMS | persistent-install vehicle (`xpinstall.signatures.required=false`); ≥149 floor |
| Firefox release | 162.0.2 | `Firefox 162.0.2.dmg` sha512 `4ecd0c83…5a4293e` verified against SHA512SUMS | refuses unsigned persistent installs; test vehicle for non-persistent lifecycle |

Source URLs, team ids and `lsMinimumSystemVersion` for every vehicle are in
`acquisition.json` (mirrored in every results file under `meta.acquisition`).

## 3. Catalogue and fixtures (the complete worst-case policy)

Exported from `tools/domain-dataset/out/domain_dataset_5.db` (sha256
`df62be5c9bb7700068bf0b1d01efd807e99d5fd22cbb58da07978c866a579abf`) with the
agreed pipeline: shared UTS #46 normalizer (`tools/domain-dataset/normalize.mjs`),
pinned PSL `app/src/main/assets/public_suffix_list.dat` (2026-09-18_18-42-54_UTC,
sha256 `330c1c71…1d261`). Read-only on the database. Report:
`build/catalogue-report.json`; pack: `build/catalogue.ndjson.gz` (3,165,998 B,
sha256 `42bc2fb27f0480542c3279bbc39d09a130a4b90e4d84dca4f516ff21fce43aed`).

| Category | Source | Accepted |
|---|---|---|
| adult | 508,204 | 508,204 |
| gambling | betting 131,782 | 131,782 |
| social | 817 | 817 |
| **total** | **640,803** | **640,803** |

Rejects 0, quarantine 0, within-category duplicates 0; 307 domains in two
categories (`adult+gambling` 285, `adult+social` 22, triple 0). Out-of-scope
categories (`video`, `news`, `shopping`) excluded. Canary host
`myexodus-53804.web.app` excluded from every category and allow-list (D8).

Worst-case policy compiled simultaneously in every run: all three categories
enabled, B=500 personal restrictions, A=1,000 allow-list entries (497/996
synthetic fixture domains + the 3 overlap entries + allow-parent), permanent
canary rule. Priority table and deterministic rule IDs are in
`lib/fixtures.mjs` (allow 1000, personal 500/499, adult 130/129, gambling
120/119, social 110/109, canary 2000).

## 4. Prototype and harness

Disposable MV3 prototype under `browser-extension/step0/` (not shipped, version
0.0.1 → updated to 0.0.2 only for the extension-update leg):

- `proto/` — MV3 probe extension (background worker/event page, block page,
  options page with the `<all_urls>` request button). Chromium manifests use
  `host_permissions: [<all_urls>]`; Firefox manifests request `<all_urls>` as
  optional only (`findings`: absent initial state per FR-05).
- `compile-rules.mjs` — compiles the worst-case ruleset for K, enforces budgets
  (`appTotal 4500`, `browsers caps`, `unsafe 5000`) before emitting, never
  truncates; per chunk emits exactly two rules: `main_frame` redirect to the
  local block page at the category priority, and native `block` one priority
  lower with the explicit browser-target `resourceTypes` list (including
  `main_frame`). Canonical digest over sorted rules for the Node ↔ browser
  readback comparison.
- `lib/` — harness HTTP origin + `/event` sink + control commands sent to the
  extension background, Chromium CDP wrapper, Firefox WebDriver wrapper,
  independent match oracle, fixtures, PSL.
- `run-matrix.mjs` — runs the matrix per browser × K and writes the JSON store
  (merging into an existing store).
- `smoke-*.json` — result stores (checksums below).

Result stores:

| File | sha256 |
|---|---|
| `build/results/smoke-chrome.json` | `069a86ebfc1e09bfd41fb2e075f00d11853ffeac602cc382e13f86bb883685ad` |
| `build/results/smoke-firefox.json` | `a4139fa3de5825d49ac79060c529aa9dce1bac42ed92cfdebb855706c7556084` |
| `build/results/smoke-chromium-others.json` | `3bb2773130f3d658077de2d58f80ef90df2254f0c5ee1dc895498364af02c604` |
| `build/catalogue-report.json` | `3c0572f3658a76ff5794ac6a27518c0094c2127a5e9ba1c5cde53bc24d99095a` |

Canary (D8): background-context `fetch` challenge sequence — `/_mx/health`
returns 200 echoing the random 256-bit challenge, `/_mx/dnr-probe` returns 204
when the canary rule is absent, and fails with the adapter's qualified
blocked-fetch error when the rule is armed. Qualified per-adapter errors
recorded in the prototype: Chromium family + Opera `TypeError: Failed to fetch`;
Firefox `TypeError: NetworkError when attempting to fetch resource.`

## 5. Candidate chunk-size budget screen (compile-time, all 7 candidates)

Computed by `compile-rules.mjs` / `run-matrix.mjs` `meta.budgetCandidates`
against the real counts and worst-case fixtures. Budgets: app cap 4,500 dynamic
rules (`appTotal`), personal ≤500, allow ≤1,000, Chromium 30,000 total /
5,000 unsafe (non-allow) dynamic rules, Firefox 5,000 total.

| K | Chunks adult/gambling/social | Total rules | Unsafe rules | Headroom to app cap | Budget |
|---|---|---|---|---|---|
| 100 | 5083 / 1318 / 9 | 13,831 | 6,910 | −9,331 | **FAIL** (total > 4500; > Chromium/Firefox) |
| 250 | 2033 / 528 / 4 | 6,135 | 3,065 | −1,635 | **FAIL** (total > 4500; > Firefox 5000) |
| 500 | 1017 / 264 / 2 | 3,569 | 1,783 | 931 | PASS |
| 750 | 678 / 176 / 2 | 2,715 | 1,356 | 1,785 | PASS |
| 1,000 | 509 / 132 / 1 | 2,286 | 1,142 | 2,214 | PASS |
| 2,000 | 255 / 66 / 1 | 1,646 | 822 | 2,854 | PASS |
| 5,000 | 102 / 27 / 1 | 1,262 | 630 | 3,238 | PASS |

K=100 and K=250 are rejected by the compiler before installation (they cannot
fit the agreed budgets). K=500 is the first budget-valid candidate; all browser
runs below were executed at **K=500**.

## 6. K=500 browser matrix

`PASS` = leg asserts true; `FAIL` = leg asserts false; `—` = not applicable.
Wall time: Chrome 114.4 s, Edge 140.3 s, Brave 146.0 s, Opera 174.8 s,
Firefox 1142.9 s (see §8.1 for the Firefox timing artifact).

| Leg | Chrome | Edge | Brave | Opera | Firefox |
|---|---|---|---|---|---|
| `info` (MV3 constants/UA) | PASS | PASS | PASS | PASS | PASS |
| `firefoxTypes` (resourceTypes probe) | — | — | — | — | PASS* |
| `compileInfo` (budget + digest) | PASS | PASS | PASS | PASS | PASS |
| `canaryUnarmed` (probe reachable 204) | PASS | PASS | PASS | PASS | PASS |
| `apply` (3,569 dynamic rules) | PASS | PASS | PASS | PASS | PASS |
| `readback` (count 3,569 + digest match) | PASS | PASS | PASS | PASS | PASS |
| `readbackTimings` (5 samples) | PASS | PASS | PASS | PASS | PASS |
| `match` (testMatchOutcome oracle) | PASS 83/83 | PASS 83/83 | PASS 83/83 | PASS 83/83 | PASS 79/79 |
| `nav` (10 main_frame/redirect/allow cases) | PASS | PASS | PASS | PASS | PASS |
| `battery` (all request types, 3 pairs) | PASS | PASS | PASS | PASS | **FAIL** |
| `cache` (cached resources + rule delta) | PASS | PASS | PASS | PASS | PASS |
| `canaryArmed` (probe blocked, health ok) | PASS | PASS | PASS | PASS | PASS |
| `datasetReplace` (full 3,569-rule swap) | PASS | PASS | PASS | PASS | PASS |
| `firefoxInitialDegrade` (absent host access) | — | — | — | — | **FAIL** |
| `permissionDegrade` (host access removed) | **FAIL** | **FAIL** | **FAIL** | **FAIL** | **FAIL** |
| `secondExtension` (precedence + interference) | PASS | PASS | PASS | PASS | PASS |
| `extensionUpdate` (0.0.1 → 0.0.2) | PASS | PASS | PASS | PASS | PASS |
| `restart` (2 cold restarts + readback) | PASS | PASS | PASS | **FAIL** (harness error) | PASS |
| **Overall** | **FAIL** | **FAIL** | **FAIL** | **FAIL** | **FAIL** |
| Failure list | permissionDegrade | permissionDegrade | permissionDegrade | permissionDegrade, restart | firefoxInitialDegrade, battery, permissionDegrade |

\* `firefoxTypes` pass only means the probe accepted the non-empty intersection
of the Chromium enum; it did not enumerate Firefox-only types (§8.2).

### Measured reference numbers at K=500 (all browsers, by design identical rules)

- Compiled: 3,569 rules; canonical Chromium digest
  `ce18d1f0dc2e83432343eda6d329e0d469af5a986e570b0d79e5b8219ec9c91b`; Firefox
  digest `abacaba788ff9728300ea3183faa24a0b82610188fdca7925630a7a78d5019b3`
  (Firefox rules redirect via the absolute `moz-extension://…` URL, Chromium via
  `extensionPath`; both were read back digest-identical to their own expected).
- Serialized rule JSON: 23,008,908 B Chromium; 23,035,571 B Firefox.
- Duplicated domain-array bytes (redirect + fallback): 22,201,164 B.
- Per-condition domain count: 500; max single rule: 16,433 B Chromium / 16,406 B Firefox.
- `updateDynamicRules` apply: 3.7 s Chrome, 4.3 s Edge, 3.6 s Brave, 3.6 s Opera, 10.4 s Firefox.
- Readback (`getDynamicRules`): p50 1,120.9 ms Chrome / 1,126.4 Edge / 1,126.1 Brave / 1,397.3 Opera / 448 Firefox.
- Cold restart: Chrome 3,661/3,516 ms, Edge 4,289/3,753 ms, Brave 4,696/4,023 ms; Firefox
  event-page marks up 8,317/7,524 ms, started 9,436/7,524 ms (Opera restart unmeasured, §8.3).
- Full dataset replacement delta (remove 3,569 + add 3,569, same extension): 5.9 s Chrome,
  5.8 s Edge, 5.6 s Brave, 17.6 s Opera, 8.1 s Firefox.
- Peak process-tree RSS during the run: 916 MB Chrome, 1,423 MB Edge, 921 MB Brave,
  1,429 MB Opera, 1,266–1,498 MB Firefox (8 GB machine; measured, not a pass/fail budget in the prototype).
- Quota constants reported by the browsers: Chromium family `MAX_NUMBER_OF_DYNAMIC_RULES`
  30,000, `MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES` 5,000; Firefox 5,000 dynamic rules
  (unsafe cap not exposed). Rule-usage headroom to the 4,500 app cap: 931 rules.

## 7. Failure evidence (exact leg payloads)

**permissionDegrade — all five browsers** (same shape; port differs):
`degradedNav = { outcome: "navigated", blockedEvents: 0, serverRequests: 1, pass: false }`,
`href = http://kcgrcl.com:<port>/nav`, `allUrls = { before: true, degraded: false, restored: true }`,
`afterRestore.pass = true` (`blocked.html?category=adult`, blockedEvents `["adult"]`,
serverRequests 0). Chromium family: `setRes { ok: true, hostAccess: null }` via
`chrome.developerPrivate.updateExtensionConfiguration(hostAccess: "ON_CLICK")`;
Firefox: `permissions.remove(<all_urls>)` then regrant via options button.

**firefoxInitialDegrade** (Firefox, before any host-access grant):
`allUrlsGranted: false`, `navOutcome: "navigated"`, `blockedEvents: 0`,
`serverRequests: 1`, `href: http://kcgrcl.com:58615/nav`, `pass: false`.

**battery — Firefox** (all other browsers pass all three pairs):
`personal-synth` and `adult-mid` blocked pairs each show `serverRequests: 1`,
`paths: ["/battery/beacon"]`, `flags.beacon: "sent"`, `pass: false`.
Allow-control pair passes (`serverRequests: 9`). Root cause: Firefox accepted
only 13 of the 15 Chromium enum types (`webtransport`, `webbundle` rejected as
invalid enumerations) and the compiled Firefox fallback rule had no `beacon`
type — Firefox's own resource-type enum also contains Firefox-only values
(`beacon`, `imageset`, `json`, `object_subrequest`, `speculative`,
`web_manifest`, `xml_dtd`, `xslt`; MDN `declarativeNetRequest.ResourceType`),
which the probe never tested. This is a prototype compile gap (browser-target
type list incomplete), not proof that the beacon block is impossible; it is not
the reason the gate stops (§1 is).

**restart — Opera**: `Error: opera Target.createTarget: {"code":-32000,"message":"Failed to open a new tab"}`
(cdp.mjs:32) after the headless relaunch; `_ms: 10194`, `pass: false`. No
restart measurement exists for Opera. The same leg passes on Chrome, Edge,
Brave (2 attempts: cold start, digest, 12/12 match, redirect nav, canary) and
Firefox (2 attempts with the second DNR extension installed; readback 3,569
rules, 12/12 match, nav, canary, second extension still blocks after restart).

**secondExtension** precedence note: a second DNR extension (priority 3000 >
main allow 1000) overrides the main extension's allow rule on the overlapping
host, as designed in DNR precedence (`blockedBySecond` pass). Main extension
remains enforced on its own hosts. Firefox second-extension leg passes.

## 8. Secondary findings and test-vehicle notes

1. **Firefox WebDriver blocked-navigation timing artifact (not a failure).**
   `secondExtension` measured 606,467 ms and `restart` attempts show mark
   `second` at 214,900 / 212,801 ms. Cause: `FirefoxSession.navigate` POSTs
   `/url` with a 20 s client timeout, aborts, then issues a follow-up `GET /url`
   (default 180 s timeout) that queues behind geckodriver's still-running
   navigation command → ~200 s per blocked navigation. The leg verdicts
   (`pass: true`, blocked as expected) are sound; the wall time is a harness
   artifact. Firefox is the only browser driven through WebDriver; Chromium
   leg timings are unaffected.
2. **Firefox resource-type probe was Chromium-shaped** (§7 battery). Fixable in
   the compiler (probe + include Firefox-only types); untested here.
3. **Opera restart leg error** (§7). Headless Opera relaunch/CDP target
   creation artifact; restart unmeasured for Opera.

## 9. Plan §12.3 / §17 line 1663 coverage

| §12.3 item | Result |
|---|---|
| 1. real full catalogue, not synthetic | DONE — 640,803 domains from `domain_dataset_5.db` |
| 2. test K 100/250/500/750/1000/2000/5000 | **PARTIAL** — 100/250 rejected at budget compile; K=500 browser-run on all five (FAIL); 750–5000 compiled + budget-checked PASS but not browser-installed (gate already fired at the first budget-valid K; the failing FR-05 leg is identical per-chunk logic at every K) |
| 3. clean profiles Chrome/Edge/Brave/Opera/Firefox 149+ | DONE (fresh profile dir per run; builds §2; Chrome/Edge/Brave/Opera are ≥121; Firefox 153.9 ESR) |
| 4. read-back digest/count compare | PASS all five (3,569 rules) |
| 5. exact host + nested subdomain matches | PASS (match leg: 83/83 Chromium, 79/79 Firefox; nested-sub, chunk-boundary, first/last/mid) |
| 6. overlaps and personal/allow precedence | PASS (match + nav cases: personal overlap, allow overlap, allow parent + subdomain) |
| 7. main_frame redirect, native fallback, subframe, script, image, stylesheet, font, XHR, media, websocket, other | **FAIL Firefox** (beacon leaked); PASS Chrome/Edge/Brave/Opera |
| 8. revoke/restrict host access, confirm fallback still blocks | **FAIL all five** |
| 9. second DNR extension, precedence | PASS all five (documented cross-extension precedence: higher-priority extension rule overrides) |
| 10. restarts, Firefox second ext + cached-resource change | PASS Chrome/Edge/Brave/Firefox (2 attempts); Opera restart unmeasured (harness error); cache leg PASS all five |
| 11. record bytes/counts/latencies/memory/versions | DONE — §4, §6, `build/results/*.json` |
| 12. Firefox `moz-extension://` redirect URL + restart | PASS (blocked page URL `moz-extension://a8b2f8ef-…/blocked.html?category=adult`; restart nav passes) |
| 13. background-fetch canary in signed/packed builds, per-adapter blocked-fetch behavior | **PARTIAL** — canary armed/unarmed PASS on all five in the disposable prototype; per-adapter errors recorded; signed/packed build canary not run (V1 stopped) |
| 14. fail if any missing/required/canary | Gate FAILED on item 8 (plus Firefox 7) |

Plan §17 line 1663 cannot be checked: the selected-K clause has no value and
the mandatory permission-degradation pass fails on all five browsers.

## 10. What was NOT covered / honest limits

- Only K=500 was run in browsers. K=100/250 were rejected at compile time by
  the agreed budgets. K=750–5000 were compiled and budget-checked (PASS) but not
  installed on browsers, because the gate's first budget-valid candidate had
  already failed on all five browsers on the FR-05 fallback leg and the plan
  mandates an immediate stop and failure report. No K can fix the fallback
  failure: the fallback rule is emitted identically per chunk at every K.
- Host-access sub-states exercised: Chromium-family `ON_CLICK` via
  `developerPrivate.updateExtensionConfiguration`; Firefox `permissions.remove`
  (degraded) and initial absent state (before options grant). "Selected-site
  host access" and every combination were not separately exercised because the
  tested states already fail.
- The prototype is a dev-loaded MV3 extension, not a signed/packed store build;
  the §12.3 item 13 signed-build canary and §12.4 store install legs were not
  reached.
- Firefox 162.0.2 was acquired and checksummed but no matrix leg ran on it
  (release Firefox refuses unsigned persistent installs; the installed ESR
  153.9.0esr is ≥ the 149 floor).
- No backend, Android, UI or extension feature code exists; Step 0 was the hard
  gate before §7 step 1 onward.

## 11. Reproduction

From `browser-extension/step0/` (Node 22, catalogue db and PSL in-repo):

```bash
node export-catalogue.mjs                       # writes build/catalogue.ndjson(.gz) + catalogue-report.json
node compile-rules.mjs --k 500 --out /tmp/rules-500.json   # budget + rule compile (K=100,250 exit 1)
node run-matrix.mjs --browsers chrome --ks 500 --out build/results/smoke-chrome.json
node run-matrix.mjs --browsers firefox --ks 500 --out build/results/smoke-firefox.json
node run-matrix.mjs --browsers edge,brave,opera --ks 500 --out build/results/smoke-chromium-others.json
```

Requirements: the browsers listed in `acquisition.json` present at their
recorded paths (`BROWSERS` table in `run-matrix.mjs`), geckodriver at
`/tmp/mx-browsers/geckodriver`, network access to
`https://myexodus-53804.web.app/_mx/health` and `/_mx/dnr-probe` (the canary
host; D8). A run needs a free localhost port for the harness origin; the script
starts each browser with a fresh profile under `/tmp/mx-step0/` and removes it
at the end. The full raw leg data for every browser is in the three results
JSON files (§4 checksums).

## 12. Disposition

- Step 0 gate: **FAIL** (hard fail-stop — FR-03, §7 Step 0, §17 line 1663).
- Selected K: **none**.
- V1 implementation under this specification: **stopped**. No fallback may be
  built; any change to the filtering architecture or browser matrix requires a
  separately approved, versioned architecture specification.
- The prototype, compiler, harness and result stores remain under
  `browser-extension/step0/` as the reproducible evidence for that decision.
