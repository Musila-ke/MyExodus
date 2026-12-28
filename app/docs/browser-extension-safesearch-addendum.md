# Browser Extension D5 SafeSearch Addendum — Search-Engine Rewrite Rules and YouTube Restricted Mode

*Status 2026-12-29 — IMPLEMENTED (ADR #376; YouTube Restricted Mode ADR #377). Plan reference:
owner decision D5
(`app/plans/myexodus-desktop-browser-accountability-owner-decisions-2026-12-27.md` line 14),
addendum `app/plans/myexodus-desktop-browser-accountability-safesearch-addendum-2026-12-28.md`.
Compiler reference: `app/docs/browser-extension-dnr-compiler.md`.*

Owner decision D5: "Add SafeSearch as a scoped plan addendum: a small DNR redirect rule group
that rewrites search-engine result URLs to SafeSearch-strict, synced from the phone's SafeSearch
setting through the signed policy. … DNR redirect rules for the search engines the phone's
SafeSearch setting covers, with a separate priority band and rule-ID range below the allow-list
band; still DNR-only (no content scripts). It does not touch the Step 0 catalogue gate."

This addendum specifies and implements that rule group. It is DNR-only — no content scripts,
no new permissions, no manifest change.

## 1. Gate: the phone's SafeSearch setting

The phone's SafeSearch gate is `DomainIntelRuntime.safeSearchActive`
(`app/src/main/java/com/example/myexodus/domainintel/DomainIntelRuntime.kt:151-152`):

```kotlin
val safeSearchActive: Boolean
    get() = snapshot?.isCategoryEnabled(CategoryTaxonomy.ADULT) == true
```

That value is exactly the signed policy's existing `categoryToggles.adult`. The extension
therefore compiles the four search-engine rewrite rules iff `policy.categoryToggles.adult`
is `true` and emits zero rewrite rules when it is `false`. Those four rules needed **no
`PolicySnapshot` schema change** — they ride the existing toggle that already reaches the
extension through the signed per-device policy envelope. The YouTube header rule additionally
reads the additive `youtubeRestricted` field (ADR #377, below; schemaVersion stays 1).

### YouTube Restricted Mode gate (ADR #377)

The phone's "Restrict YouTube" toggle (`SafeSearchSettings.youtubeRestricted`, SharedPreferences
`safe_search_settings` key `youtube_restricted`, default `true`) is mirrored through the signed
policy as an additive `youtubeRestricted: boolean` field (schemaVersion stays 1; Android
`PolicySnapshot.youtubeRestricted` is required and always emitted; the extension parse accepts
legacy 9-key snapshots without the field — absent means the phone default, restricted on). The
extension compiles the YouTube header rule iff `policy.categoryToggles.adult` is `true` **and**
`policy.youtubeRestricted !== false`. **The extension has no toggle of its own** — the phone
toggle is the only control; `DomainIntelRuntime.youtubeRestricted`'s setter persists the pref
and enqueues a policy publish pass, and `contentDigestHex` includes `youtubeRestricted` so a
toggle flip allocates a new revision. The phone's own DNS path is unchanged.

## 2. Rules (4 rewrite templates + 1 YouTube header rule)

`src/core/filtering/safeSearchRules.ts` (`SAFESEARCH_RULE_TEMPLATES`, `SAFESEARCH_RULE_COUNT
= 4`). All rewrite rules use `resourceTypes: ["main_frame"]`, `priority: 100`
(`PRIORITIES.safeSearchRedirect`), and `redirect.transform` — never a block page, never a
content script.

| # | Provider | `requestDomains` | `urlFilter` | `redirect.transform` |
|---|---|---|---|---|
| 0 | `google_search` | `www.google.com`, `www.google.co.ke` | `/search` | `queryTransform.addOrReplaceParams [{key: "safe", value: "active"}]` |
| 1 | `bing_search` | `www.bing.com` | `/search` | `queryTransform.addOrReplaceParams [{key: "adlt", value: "strict"}]` |
| 2 | `duckduckgo` | `duckduckgo.com` | — | `queryTransform.addOrReplaceParams [{key: "kp", value: "1"}]` |
| 3 | `yandex_search` | `yandex.ru`, `www.yandex.ru`, `yandex.com`, `www.yandex.com` | — | `host: "familysearch.yandex.ru"` |

`requestDomains` is sorted canonically by `canonicalizeDnrRule` (Chrome readback shows
`www.google.co.ke` before `www.google.com`); the compiler source arrays keep the phone
manifest order.

### YouTube Restricted Mode header rule (ADR #377)

| Rule | ID | Priority | Action | Hosts (`requestDomains`) | `resourceTypes` |
|---|---|---|---|---|---|
| `safesearch` #4 | `1090004` | `100` | `modifyHeaders`: `requestHeaders: [{header: "YouTube-Restrict", operation: "set", value: "Strict"}]` | `m.youtube.com`, `www.youtube-nocookie.com`, `www.youtube.com`, `youtube.googleapis.com`, `youtubei.googleapis.com` | the family's full supported list (Chromium 14 incl. `main_frame`, `sub_frame`, `xmlhttprequest`, …) |

The phone enforces Restricted Mode by DNS CNAME of those five hosts to `restrict.youtube.com`
(`SafeSearchManifest.kt` `youtube_strict`); an extension has no DNS layer, so the extension
uses Google's documented `YouTube-Restrict: Strict` request header via DNR `modifyHeaders` —
the user's Google/YouTube account settings are not touched. The rule carries the full
resource-type list (not just `main_frame`) because the API hosts (`youtube.googleapis.com`,
`youtubei.googleapis.com`) are called by scripts inside the page. Priority `100` sits below
every block/allow band, so a user block or allow on a YouTube host still wins.
`SAFESEARCH_YOUTUBE_RULE_COUNT = 1`, `SAFESEARCH_MAX_RULE_COUNT = 5`.

### Provider coverage vs the phone's DNS SafeSearch manifest

The phone manifest (`app/src/main/java/com/example/myexodus/contentprotection/SafeSearchManifest.kt`)
covers google_search, bing_search, edge_sidebar, duckduckgo, yandex_search and youtube_strict.
The extension mirrors the four **navigable web-search** providers above plus `youtube_strict`
through the header rule (different mechanism: request header instead of DNS CNAME). One
provider is not mirrored:

- **`edge_sidebar`** — `edgeservices.bing.com` is an internal Edge browser service host, not
  a navigable search results page; a DNR `main_frame` redirect on it has no search URL to
  rewrite. Documented coverage gap. (Edge's own sidebar search cannot be forced to strict
  results from a DNR rule.)

## 3. Priority band, rule IDs and groups

- **Priority `100`** (`PRIORITIES.safeSearchRedirect`, `priorities.ts`): below every
  block/allow decision band (social fallback `109`, allow `1000`, canary `2000`, personal
  redirect/fallback `500`/`499`, category bands `130`–`109`). A user block or allow always
  wins over a SafeSearch rewrite.
- **Rule-ID range `1090000`–`1090999`** (`SAFESEARCH_REDIRECT_BASE` /
  `SAFESEARCH_REDIRECT_LAST` in `ruleIds.ts`, `safeSearchRuleId(index)`), below the
  allow-list band `1100000`–`1100999` and above the personal fallback band `1001000`–
  `1001499`. `OWNED_RULE_ID_RANGES` includes `[1090000, 1090999]`; `groupIdForRuleId` maps
  the range to `safesearch`.
- **Group `safesearch`** is inserted in `RULE_GROUP_IDS` between `personal` and `allow`:
  `['category:adult', 'category:gambling', 'category:social', 'personal', 'safesearch',
  'allow', 'canary']`. `CompiledGroup.kind` gains `'safesearch'`; `category` is `null`.
  `groupCounts` gains `safesearch: 0 | 4 | 5` (5 when the YouTube header rule is present).
  Because `parseRuleSnapshot` requires the exact `RULE_GROUP_IDS` keys, a previously
  persisted 6-group snapshot is treated as corrupt/absent after the upgrade and the next
  sync recompiles and re-activates the rule set (observed live 2026-12-28: 2099 → 2103
  rules, no manual action).

## 4. Compiler validation and rule-model support

- `ruleModel.ts` gains `DnrRedirectTransform` (`host?` XOR `queryTransform?
  .addOrReplaceParams[]`), `normalizeRedirectTransform`, and transform support in
  `canonicalizeDnrRule` / `dnrRuleToJson` / `normalizeReturnedDnrRule`. Chrome's dynamic-rule
  readback echoes the transform verbatim (no `extensionPath`/`url` keys); Firefox's host
  transform readback carries explicit `null` fields. `replaceOnly: false` is dropped on
  normalization; `replaceOnly: true` and every malformed transform are rejected with
  `rule_invalid`. ADR #377 adds `modifyHeaders` action support (`DnrHeaderOperation`,
  `action.requestHeaders` normalization; `requestHeaders` on any other action type is
  rejected, `redirect` on `modifyHeaders` is rejected).
- `ruleCompiler.ts` `validateSafeSearchRule` requires: priority `100`; for `redirect`
  — `action.type === 'redirect'` with `redirect.transform` and no `url`/`extensionPath`,
  `resourceTypes` exactly `['main_frame']`; for `modifyHeaders` — exactly one header
  operation `{header: 'YouTube-Restrict', operation: 'set', value: 'Strict'}`, no
  `urlFilter`, `requestDomains` exactly the sorted five YouTube hosts, `resourceTypes`
  containing `main_frame`. `validateCompiledRule` routes `safesearch` rules to that
  validator **before** the generic `urlFilter` rejection (google/bing use a `urlFilter`).
- Emission (`compileDnrRules`): when `policy.categoryToggles.adult` is on, each template is
  added with `safeSearchRuleId(index)`; `urlFilter` is only set when the template has one.
  When `youtubeRestricted` (`categoryToggles.adult && policy.youtubeRestricted !== false`)
  is on, the header rule is added with `safeSearchRuleId(SAFESEARCH_RULE_COUNT)` =
  `1090004`. The group is emitted before the canary rule; canonical rule order is by ID.

## 5. Budget accounting

`ruleBudget.ts`: `RuleBudgetInput.safeSearchRuleCount` / `RuleBudgetReport.safeSearchRuleCount`
are added; `totalDynamicRules = 2*chunks + 2*personal + allowRules + safeSearchRuleCount + 1`
and `unsafeDynamicRules = chunks + personal + safeSearchRuleCount` (transform redirects and
the `modifyHeaders` rule count as unsafe rules for the Chromium
`MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES` quota; `worstCaseBudget` passes
`safeSearchRuleCount: SAFESEARCH_MAX_RULE_COUNT` = 5). The compiler passes
`(adult ? 4 : 0) + (youtubeRestricted ? 1 : 0)`. With adult on, YouTube restriction on and
no allow-list the live budget is 2034 category + 64 personal + 5 SafeSearch + 1 canary =
**2104** of the 4500 app cap; with YouTube restriction off it is **2103**.

## 6. Live evidence

### 2026-12-28 — search-engine rewrite probes (real Chrome 150.0.7871.125, real DNS)

Unpacked build of the working tree (`build/e2e/ext`, e2e manifest variant), live backend,
paired device `64738971-6178-4309-a860-73aa99eecd0a` (policyRev 1, dataset v1,
`categoryToggles {adult: true, gambling: false, social: false}`). Live dynamic rules:
**2103 total = adult redirect 1017 + adult fallback 1017 + personal redirect 32 + personal
fallback 32 + safesearch 4 (`1090000`–`1090003`, priority 100) + canary 1**.

### 2026-12-29 — YouTube Restricted Mode header rule (live X6532 toggle → signed policy → Chrome 150)

Phone X6532, app 1.1.91 (release APK sha256 `377b744e…`), signed in as `WRtLqZ96…`; paired
browser `64738971…` on Chrome 150. The phone toggle `Restrict YouTube` was flipped OFF → ON
→ OFF through the Settings → Category blocking screen while the extension synced each
signed revision:

| Step | Phone toggle | Server policy | Extension DNR | Wire (CDP `requestWillBeSentExtraInfo`) |
|---|---|---|---|---|
| Before (extension upgraded, rev 1 without `youtubeRestricted`) | off | rev 1 (legacy 9-key) → treated as restricted on | **2104** = redirect 1053 + block 1050 + `modifyHeaders` 1; rule `1090004` (priority 100, 5 hosts, 14 resource types) | `youtube-restrict: Strict` on the `https://www.youtube.com/` document request; `accounts.google.com` request had no header |
| ON | on | rev 4, `youtubeRestricted: true` | **2104**, rule `1090004` present | — |
| OFF (owner's original state restored) | off | rev 5, `youtubeRestricted: false` | **2103** = redirect 1053 + block 1050; zero `modifyHeaders` rules | no `YouTube-Restrict` header on the `https://www.youtube.com/` document request |

Revision 4 is the account-global HKDF chain: the previous device `42982cb2…` (now revoked)
consumed revisions 1–3 earlier the same day; the current device paired at initial revision 1
and the toggle change allocated the next account revision (4), then 5. The extension stored
policy at rev 4 (`youtubeRestricted: true`) and rev 5 (`youtubeRestricted: false`) and the
status stayed `protected`, policy freshness `current` throughout. One publish pass hit a
transient retryable transport error (WorkManager `Result.retry()`, 00:47:36 local) and
succeeded automatically 31 s later with the identical pending revision.

### Search-engine rewrite probes (real sites, real search queries)

| Engine | Observed final URL | Observed result |
|---|---|---|
| Google (`https://www.google.com/search?q=porn`) | `…?q=porn&safe=active` | Page states "SafeSearch is locked to filter by safety settings applied to this browser." |
| Bing (`https://www.bing.com/search?q=porn`) | `…?q=porn&adlt=strict&rdr=1&rdrig=…` | Filtered results (page renders after ~6–9 s; probe wait 9000 ms) |
| DuckDuckGo (`https://duckduckgo.com/?q=porn`) | `…?q=porn&kp=1&ia=web` | "Safe search: strict … Safe search blocked results for porn." |
| Yandex (`https://yandex.com/search/?text=porn`) | host `familysearch.yandex.ru/showcaptcha…` with base64 `retpath` = `https://familysearch.yandex.ru/search?text=porn` | Host rewrite fired; Yandex SmartCaptcha (automation detection) intercepted the captcha page; the direct `familysearch.yandex.ru/search?text=porn` query was verified filtered earlier |
| Google benign (`https://www.google.com/search?q=weather+today`) | `…?q=weather+today&safe=active` | Normal results, no loop, no breakage |

### Block-path regression probes with the SafeSearch group active

| Probe | Final page | Note |
|---|---|---|
| `https://www.pornhub.com/` | `blocked.html?category=personal_rule` | personal rule beats the category band |
| `https://beeg.com/` | `blocked.html?category=personal_rule` | |
| `https://missav.ws/` | `blocked.html?category=personal_rule` | |
| `https://www.youjizz.com/` | `blocked.html?category=adult` | category-only domain |
| `https://www.tube8.com/` | `blocked.html?category=adult` | category-only domain |
| `https://www.bet365.com/` | `blocked.html?category=adult` | dataset (`build/dataset/v1/pack.ndjson.gz`) lists `bet365.com` in **both** `adult` and `gambling`; adult is on → adult block is data-faithful |
| `https://betway.com/` | loaded (`www.betway.co.ke`, Cloudflare geo redirect; origin 523) | gambling-only domain, gambling toggle off → no rule |
| `https://www.facebook.com/`, `https://www.tiktok.com/`, `https://x.com/` | loaded | social toggle off → no rule |

## 7. Tests

- `tests/unit/filteringCompiler.test.mjs` — new: "SafeSearch rules compile only while the
  adult toggle is on" (exact deepEqual of all 4 rules with IDs, priorities, transforms,
  conditions, sorted `requestDomains`; priority below adult fallback and allow; group kind
  `safesearch`, `category: null`, `ruleCount: 4`, digest) and "redirect transform rules
  canonicalize and normalize browser readback" (Chrome shape round-trip, Firefox host
  shape with explicit nulls, `replaceOnly: false` dropped, 12 bad transforms rejected by
  both canonicalize and normalize, conflicting `extensionPath` + transform rejected).
  ADR #377 adds "YouTube Restricted Mode header rule follows youtubeRestricted (absent
  means on)" (`youtubeRestricted: false` → 4 rules; `true` → rule `1090004` exact shape;
  adult off → no SafeSearch rules regardless) plus `modifyHeaders` normalization/rejection
  cases in the readback test. Updated: priority table, ID boundaries and owned range,
  `RULE_GROUP_IDS`/group mapping, every `computeRuleBudget` call (`safeSearchRuleCount`),
  `worstCaseBudget` offsets, the Step 0 digest comparison (filters the SafeSearch rules and
  compares the remainder to the Step 0 digest).
- `tests/unit/ruleManager.test.mjs`, `datasetStaging.test.mjs`, `syncCoordinator.test.mjs` —
  the `browserShape` DNR mocks echo `redirect.transform` (missing transforms made readback
  normalization fail `rule_invalid`) and `modifyHeaders.requestHeaders`, and exact rule
  counts/IDs move to 8 (adult 1+1, personal 0, safesearch 5, canary 1). Runtime-quota
  fixture uses `{ maxDynamicRules: 9, maxUnsafeDynamicRules: 6 }`.
- `tests/crypto-vectors/generate.mjs` regenerated: sample policy carries
  `youtubeRestricted: true` (new browser keypair); `policyVerify.test.mjs` updated.
- Android: `BrowserPolicyPublisherTest` (10) — payload asserts `policy.youtubeRestricted`,
  digest change on `youtubeRestricted` flip allocates the next revision; `BrowserPairingRepositoryTest`
  policy input includes `youtubeRestricted`; `CryptoVectorsTest` 11/11 with the regenerated
  vectors.
- Result 2026-12-29: `npm test` **309/309 pass**, `test:crypto-vectors` 11/11,
  `test:dataset` 18/18, `typecheck` exit 0, `lint ok: 72 TypeScript files, 5 HTML pages,
  2 manifests`; Android browser package `:app:testDebugUnitTest --tests
  'com.example.myexodus.browser.*'` 73/73.

## 8. Honest limits

- **Firefox packed-browser leg for SafeSearch transforms not run.** The Firefox host
  transform readback shape is covered by unit tests; the packed Firefox 162 legs in
  `step15/results/firefox-packed.json` were captured on the 1.0.0 package built before the
  SafeSearch group existed. The same holds for the `modifyHeaders` rule readback shape.
- **YouTube Restricted Mode proof is wire-delivery, not a signed-in UI check.** The CDP
  capture proves the `YouTube-Restrict: Strict` header is set on the document request to
  `www.youtube.com` (and absent when the phone toggle is off). The UI effect of the header
  (restricted results on a signed-in YouTube session) rests on Google's documented header
  semantics and was not exercised in a signed-in YouTube session on this machine.
- **YouTube mechanism differs from the phone.** Phone: DNS CNAME of the 5 hosts to
  `restrict.youtube.com`. Extension: request header on requests the browser makes to those
  hosts. Non-browser DNS traffic and apps are untouched by the extension.
- **`edge_sidebar` is still not mirrored** (see §2) — the one remaining documented gap.
- **Legacy snapshots without `youtubeRestricted`** (pre-ADR #377 records) are treated as
  restricted on (the phone default); the first sync after the phone toggle reaches the
  extension carries the explicit boolean.
- **Yandex probe landed on SmartCaptcha** in automation; the host rewrite itself is proven
  by the final URL and `retpath`; filtered results were verified directly on
  `familysearch.yandex.ru` earlier.
- **The rewrite is `main_frame` only** — API/XHR search calls and embedded search widgets
  are out of scope (DNR-only design cannot touch them). The YouTube header rule is the one
  exception: it applies to all supported resource types because the YouTube API hosts are
  called from page scripts.
- Bing/Google country domains beyond the phone manifest (`www.google.co.ke`,
  `www.google.com`) are not covered — same list as the phone's manifest version 1.
