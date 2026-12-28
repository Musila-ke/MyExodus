# Browser Extension Foundation (Step 5)

*Status 2026-12-28 — IMPLEMENTED (ADR #363). Plan reference: `app/plans/myexodus-desktop-browser-accountability-implementation-plan.md` §7 Step 5, §8.1 layout, §4.2 manifest, §8.13 UI, §8.14 storage; Revision 2.1 §2.4/§2.6; owner decisions D8 (canary host), D12 (honest coverage gaps).*

This step creates the extension project skeleton: TypeScript build for Chromium and Firefox, shared core modules, the background runtime entry points, manifests, the popup / options / pairing / blocked pages, the lint/typecheck gate, and deterministic ZIP packaging. It does **not** implement pairing, sync, DNR compilation, dataset activation, telemetry or the enforcement canary — those land in Steps 6–14 (see "Honest limits" below).

## 1. Repository layout (created in Step 5)

```text
browser-extension/
  package.json               build/lint/typecheck/package/test scripts, esbuild 0.28.2, typescript 7.1.2
  tsconfig.json              strict, ES2022, module ESNext/Bundler, allowImportingTsExtensions, noEmit
  src/
    manifest.shared.json     shared MV3 manifest fragment
    chromium/{manifest.json, background/service-worker.ts}
    firefox/{manifest.json, background/event-page.ts}
    core/
      browser.ts             minimal browser/chrome API typing + getBrowserApi()
      config.ts              PUBLIC_CONFIG injected at build time via __MX_PUBLIC_CONFIG__
      messages.ts            MX_GET_STATUS, MX_SYNC_NOW message union
      status/{dimensions,deriveSummary,permissionHealth,snapshot}.ts
      persistence/{migrations,database,repositories}.ts
      runtime.ts             background listener registration, buildStatus(), handleRuntimeMessage()
      crypto/…               Step 2 module (unchanged except a type-only Bytes alias)
    ui/
      shared/theme.css       Desert Dawn tokens, fonts, cards, buttons, summary styles
      popup/{popup.html,popup.css,popup.ts}
      options/{options.html,options.css,options.ts}
      pairing/{pairing.html,pairing.css}        (static, no script)
      blocked/{blocked.html,blocked.css,blocked.ts}
    assets/{fonts,icons,logo}/                    app assets copied/generated
  scripts/
    build-chromium.mjs, build-firefox.mjs
    package-chromium.mjs, package-firefox.mjs
    lint.mjs
    lib/{paths,public-config,extension-manifest,build,package,zip}.mjs
  tests/unit/{status,manifest,zip,lint}.test.mjs
```

Layout is flat at the build root: every HTML page references `theme.css`, `popup.js`, `logo/logo_mark.png` etc. by root-relative name, and the build copies the files next to each other. A folder-per-page layout would change `web_accessible_resources` paths for later steps, so it was avoided.

## 2. Build pipeline

- `npm run build:chromium` / `npm run build:firefox` call `buildExtension(family)` in `scripts/lib/build.mjs`:
  1. Resolve public config (`resolvePublicConfig`).
  2. Wipe `build/<family>/`.
  3. esbuild bundle the family background entry as an IIFE — Chromium `src/chromium/background/service-worker.ts` target `chrome121`, Firefox `src/firefox/background/event-page.ts` target `firefox149` — with `define: { __MX_PUBLIC_CONFIG__: JSON.stringify(config) }`, `legalComments: 'none'`, no sourcemaps.
  4. Bundle each page script (`popup.ts`, `options.ts`, `blocked.ts`) the same way; copy HTML + CSS per page (`pairing` has no script).
  5. Copy `theme.css` and `src/assets/{fonts,icons,logo}`.
  6. Build the manifest via `buildManifest()` (which validates it) and write `manifest.json`.
- `npm run build` runs both families. Version comes from `package.json` (`1.0.0` — the single release bump in Step 15c).
- Fonts `fonts/fraunces.ttf`, `fonts/work_sans.ttf` are copied from `app/src/main/res/font/`; `logo/logo_mark.png` from `app/src/main/res/drawable-nodpi/`; `icons/icon{16,32,48,128}.png` are the leaf mark padded white to a square (generated with `sips`).

### Public build-time config (`scripts/lib/public-config.mjs`)

`resolvePublicConfig(env, browserFamily)` produces:

| Field | Default | Env override |
|---|---|---|
| `browserFamily` | argument | — |
| `apiBaseUrl` | `https://myexodus-53804.web.app` | `MX_API_BASE_URL` |
| `datasetBaseUrl` | `https://myexodus-53804.web.app` | `MX_DATASET_BASE_URL` |
| `canaryBaseUrl` | `https://myexodus-53804.web.app` (D8) | `MX_CANARY_BASE_URL` |
| `datasetManifestKey.keyId` | `dataset-manifest-2026-12-27` | `MX_DATASET_MANIFEST_KEY_ID` |
| `datasetManifestKey.spkiBase64` | D10 pinned SPKI | `MX_DATASET_MANIFEST_KEY_SPKI_B64` |

URLs must be `https://` (plain `http://` only for `127.0.0.1`/`localhost` test hosts) and carry no query or fragment. Trailing slashes are stripped. `hostPermissionPatterns(config)` turns the three origins into deduplicated `origin/*` entries.

## 3. Manifest contract (§4.2 as amended by Revision 2.1 §2.4)

`src/manifest.shared.json` is merged with the family fragment, then the builder injects `version` and `host_permissions` (from config) and runs `validateManifest()`. A contract violation fails the build.

- `manifest_version: 3`, `name: "MyExodus"`, description, icons 16/32/48/128, `action` popup `popup.html`, `options_ui` `options.html` (`open_in_tab: true`).
- `permissions` exactly `declarativeNetRequest`, `storage`, `alarms`, `unlimitedStorage`. Forbidden (validator-enforced): `declarativeNetRequestWithHostAccess`, `declarativeNetRequestFeedback`, `webRequest`, `webRequestBlocking`, `tabs`, `scripting`, `nativeMessaging`, any extra permission.
- `optional_host_permissions: ["<all_urls>"]`; `<all_urls>` must never appear in required `host_permissions`; `content_scripts` forbidden; `incognito` may never be `split`; Chromium keeps the default spanning (key omitted or `"spanning"`) and Firefox sets `"spanning"` (Revision 2.2 §2.1, D13).
- `host_permissions` are the fixed HTTPS origins from config; the canary origin must be present.
- `web_accessible_resources`: `blocked.html`, `blocked.css`, `blocked.js`, `theme.css`, both fonts, `logo/logo_mark.png`, with `matches: ["<all_urls>"]` and no `extension_ids` restriction.
- Chromium fragment: `minimum_chrome_version: "121"`, `background.service_worker: "background.js"`, no `background.scripts`.
- Firefox fragment: `background.scripts: ["background.js"]`, no service worker, `incognito: "spanning"`, `browser_specific_settings.gecko`:
  - `id: "myexodus-browser-extension@myexodus-53804.web.app"` (chosen; the plan sets no gecko id — matches the owned Firebase domain),
  - `strict_min_version: "149.0"`,
  - `data_collection_permissions: { required: ["none"], optional: ["websiteActivity", "technicalAndInteraction"] }` (Firefox telemetry consent stays off until granted).

## 4. Core modules

- **`core/browser.ts`** — `getBrowserApi()` returns `globalThis.browser ?? globalThis.chrome`; typed to the subset used (runtime, permissions, manifest).
- **`core/messages.ts`** — `MX_GET_STATUS` → `StatusSnapshot`, `MX_SYNC_NOW` → `SyncNowResult` (`{ ok: false, reason: 'not_paired' | 'not_available' }` until Step 11 adds sync). `isRuntimeMessage()` closes the set.
- **`core/status/dimensions.ts`** — all dimension value arrays and types, including Revision 2.1's `blockPage: redirect_available | unavailable` (no `native_block_fallback` / `partial` summary) and Revision 2.2's `privateWindowCoverage: covered | not_covered | unknown` with `privateWindowCoverageFromAccess(enabled)` (ADR #374). `applyHostAccessConsequences()` sets `blockPage: unavailable` and `enforcement: unavailable` whenever `hostAccess !== all_sites`.
- **`core/status/deriveSummary.ts`** — `protected` iff `hostAccess all_sites && blockPage redirect_available && deviceAuthorization paired && enforcement active && enforcementSelfTest passed && datasetFreshness current && policyFreshness current && privateWindowCoverage covered`; definite failures (any of: host access not all_sites, block page unavailable, not paired, enforcement unavailable/partial, self-test failed, privateWindowCoverage not_covered, dataset update_available/stale/invalid, policy stale) → `not_protecting`; otherwise `unknown`. Telemetry never affects the label.
- **`core/status/permissionHealth.ts`** — `readHostAccess()` uses `permissions.contains({ origins: ['<all_urls>'] })` as the positive signal (Step 0 measured Chromium returns false for "on click"/selected sites); when false it reads `permissions.getAll()` and classifies any optional origin grant (beyond the manifest's required origins) as `restricted`, otherwise `missing`; a throwing API yields `unknown`. `readPrivateWindowAccess()` reads the user-controlled private-window toggle via `extension.isAllowedIncognitoAccess()` (boolean, or `null` when absent/throws).
- **`core/status/snapshot.ts`** — `StoredStatus` (persisted dimensions + policyRevision, datasetVersion, lastSyncAtServerMs, categoryToggles; Step 14 adds `enforcementSelfTestAtMs`, `PendingUnpair`/`parsePendingUnpair`, and snapshot `pendingUnpair`/`privateWindowAccessEnabled` — ADR #373; Rev 2.2 maps `privateWindowAccessEnabled` through `privateWindowCoverageFromAccess` into the `privateWindowCoverage` dimension — ADR #374), `INITIAL_STORED_STATUS` (unpaired / unknown / consent_disabled / nulls), field-wise `sanitizeStoredStatus()`, and `composeStatusSnapshot()` which derives `blockPage` from live host access, applies the host-access consequences, maps a failed/unknown self-test onto the reported enforcement dimension, and composes the summary.
- **`core/persistence/`** — IndexedDB `myexodus-browser-extension` v1 with nine stores: `meta` (keyPath `key`), `datasetStaging`, `datasets`, `policy`, `deviceKeys`, `activationJournal`, `ruleSnapshots`, `telemetryOutbox`, `cleanupPending` (keyPath `id`). `openDatabase()` upgrades via `migrateDatabase()` (V1 create), rejects on error/blocked, and resets its cached promise on rejection. `readMeta`/`writeMeta`, `readStoredStatus`/`writeStoredStatus` wait for transaction completion. Migration failure never deletes the database.
- **`core/runtime.ts`** — `registerRuntime()` registers synchronously: `runtime.onInstalled`, `runtime.onStartup`, `permissions.onAdded`, `permissions.onRemoved` → `refresh()` (rebuild status), and `runtime.onMessage` (sender.id must equal this extension's runtime id; returns `{ ok: false, error: 'unauthorized_sender' }` otherwise; async response via `sendResponse` + `return true` for Chrome 121). `buildStatus()` opens the DB, reads stored status, reads live host access, records `meta.hostAccessObserved` only when the observed value changes, and composes the snapshot. Failures log only the error class name.
- Both background entries are one line each: `registerRuntime()`.

## 5. UI pages

All four pages share `theme.css` (Desert Dawn light/dark tokens from the app's Color.kt palette, Fraunces display + Work Sans UI, `.card`, `.row`, `.btn` variants, `.logo-disc`, `.summary-label`) and each has a CSP meta tag:

`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'`

No inline scripts/styles/handlers; DOM updates use `textContent` only.

- **Popup** (360 px): summary card (Protected / Not protecting / Unknown + a one-line reason), Status card (policy revision, site list version + freshness, policy freshness, last sync, presence, host access, block page, private windows Covered / Not covered / Unknown), Categories card (read-only Adult content / Betting / Social media toggles, "Set on your phone. Time limits and schedules apply on the phone only." — D12), actions: **Pair browser** (opens `pairing.html`), **Sync now**, **Open settings**.
- **Options** ("Device and settings"): summary card, Status card (also device authorization, enforcement, self-test, category reporting, private windows Covered / Not covered / Unknown), **Site access** card (current access, explanation that access is used locally and browsing URLs are never sent, **Grant site access** button calling `permissions.request({ origins: ['<all_urls>'] })` with status text + re-read; Step 14 adds the `HOST_ACCESS_REPAIR` hint and a **Setup guide** link to `onboarding.html`), **Privacy scope** list (URLs/titles/contents never sent; approximate daily category counts only when reporting is enabled; private windows covered only while the browser's own user-controlled setting allows MyExodus there, category-only counts like normal windows; always-on website rules here, time limits/schedules phone-only) plus the private-window guide line (`ui/shared/privateWindow.ts`, Rev 2.2, ADR #374), **Coverage limits** card, **Device** card (browser profile coverage, live pending-unpair row, Pair browser link, Request unpair flow with closed error mapping — Step 14, ADR #373, `browser-extension-status-permissions.md` §7). Step 14 also adds the **Onboarding** page (`onboarding.html`, opened once on install — optional host-access grant, private-window coverage + guide, coverage limits, Pair browser / Open settings links).
- **Pairing** (static, no script): honest empty state — "No pairing session is active", explains that pairing will show a QR code in the exact browser profile and an eight-digit code compared on both screens, five-minute expiry, QR contains no private keys or account tokens, and states pairing is not wired up yet in this build. Link to settings.
- **Blocked page**: `blocked.html?category=<adult|gambling|social|personal_rule|anything>` renders from a fixed switch (unknown/missing → generic "Site blocked"; never echoes the query, hostname, URL or referrer). Copy follows the app strings: "Adult content is blocked" / "Betting is blocked" / "Social media is blocked" / "This site is blocked" with the category-blocked sentence ending "…not allowed on this browser." and "personal_rule" with "You chose to block this website with MyExodus…". Behaviour: body is hidden until the script reveals it; `window.top !== window` returns before rendering (framed refusal); back-loop guard stores `sessionStorage['mx.blocked.backAtMs']` before `history.back()` — if a blocked page loads with a stamp ≤1500 ms old it clears it and opens `about:blank`; with `history.length <= 1` the single **Go back** action opens `about:blank`; a 700 ms fallback opens `about:blank` if `history.back()` left a visible page. Never auto-retries. No telemetry yet (Step 13 adds `GET_BLOCK_PAGE_CONTEXT` / `BLOCK_PAGE_VIEW`).

## 6. Store packaging

- `scripts/lib/zip.mjs` — dependency-free deterministic ZIP writer: CRC-32 table, `deflateRawSync` level 9 chosen only when smaller than stored, UTF-8 flag `0x0800`, fixed DOS timestamp 1980-01-01 (`0x0021`), local + central directory + EOCD, entries sorted by name, rejects duplicate/unsafe names (`..`, leading `/`, backslash, empty segment), guards entry count/size limits. Same inputs → byte-identical archive.
- `scripts/lib/package.mjs` — requires `build/<family>/manifest.json`, reads its version, zips every file under `build/<family>/` (forward-slash relative names) to `build/myexodus-<family>-<version>.zip`.
- `npm run package:chromium` / `npm run package:firefox`.
- **Chrome/Brave install helper (D2, ADR #375)** — `distribution/install-chromium-helper.mjs` is a release asset shipped next to `myexodus-chromium-<version>.zip`: it detects installed Chrome and Brave (macOS `/Applications` + `~/Applications`, Windows `ProgramFiles` / `ProgramFiles(x86)` / `LOCALAPPDATA`, Linux PATH commands `google-chrome`, `google-chrome-stable`, `brave-browser`, `brave`), opens the chosen browser at `chrome://extensions/` and prints the Load unpacked steps for the extracted folder (`--browser chrome|brave`, `--dir <folder>`, `--dry-run`). Unit tests: `tests/unit/chromiumHelper.test.mjs` (8).
- **Release 1.0.0 artifacts (2026-12-28)** — `build/myexodus-chromium-1.0.0.zip` (25 files, 632,882 B, sha256 `01bf9f3488a86c43c55c82c6341708e52465322d0898e430f38e9211ad332c06`) and `build/myexodus-firefox-1.0.0.zip` (25 files, 633,001 B, sha256 `6923427d826816e83f71194235414f575b3cd001aee9e4982314d63d6d87daa5`), both `unzip -t` clean, `web-ext lint -s build/firefox` 0 errors / 0 warnings / 0 notices. Full validation record: `browser-extension-release-validation.md`; owner-gated deploy steps: `browser-extension-release-runbook.md`.

## 7. Lint gate (`scripts/lint.mjs`, `npm run lint`)

- `updateDynamicRules` may appear only in `src/core/filtering/ruleManager.ts` (file arrives Step 9).
- Network APIs (`fetch(`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource`) only in `src/core/api/client.ts` (arrives with sync).
- Banned everywhere: `eval(`, `new Function`, `document.write(`, `.innerHTML`, `.outerHTML`, `insertAdjacentHTML`, `localStorage`.
- `sessionStorage` only in `src/ui/blocked/blocked.ts`.
- UI scripts (`src/ui/`) must not use `indexedDB` or `crypto.subtle`.
- Every UI HTML page: CSP meta with the eight required directives and no `unsafe-inline`/`unsafe-eval`; script tags must have `src` and empty bodies; no `style=`, no `on*=` handlers, no `javascript:` URLs.
- Both manifests built and validated with the default config.

`npm run typecheck` runs `tsc -p tsconfig.json --noEmit` (strict; `noEmit`, `isolatedModules`, `verbatimModuleSyntax`). TypeScript 7 changed `Uint8Array` defaulting to `Uint8Array<ArrayBufferLike>`, which is not assignable to `BufferSource`; `src/core/crypto/encoding.ts` now exports `type Bytes = Uint8Array<ArrayBuffer>` and the Step 2 crypto files use it in type annotations only (runtime behaviour unchanged; crypto vectors still pass).

## 8. Unit tests (`tests/unit/`, run by `npm test` → `node --test`)

- `status.test.mjs` — `deriveSummary` over all 28,800 dimension combinations; telemetry irrelevance; `applyHostAccessConsequences`; `classifyHostAccess` + `readHostAccess` (throwing API, partial grant, missing); `sanitizeStoredStatus` field-wise fallbacks; `composeStatusSnapshot` protected / degraded / unknown / unpaired.
- `manifest.test.mjs` — default config pins the Firebase host and D10 SPKI; URL override validation; Chromium and Firefox manifest contracts; 14 validator rejections (extra/forbidden permission, required `<all_urls>`, content scripts, incognito split / non-spanning chromium / non-spanning firefox, wrong background shape, min versions, `extension_ids`, gecko id, data collection, canary origin) plus the accepted canary match and chromium default-spanning acceptance (Rev 2.2).
- `zip.test.mjs` — round-trip parse (decompress + CRC check), sorting, store-vs-deflate choice, determinism, unsafe/duplicate name rejection, empty archive, UTF-8 name.
- `lint.test.mjs` — spawns `scripts/lint.mjs`, expects exit 0.

## 9. Verification (2026-12-28)

- `npm run typecheck` — exit 0.
- `npm run lint` — `lint ok: 27 TypeScript files, 4 HTML pages, 2 manifests`.
- `npm run build` — built chromium + firefox v0.1.0 into `browser-extension/build/{chromium,firefox}`; built manifest check: permissions `declarativeNetRequest,storage,alarms,unlimitedStorage`, host `https://myexodus-53804.web.app/*`; every local `src`/`href` in built HTML resolves.
- `npm run package:chromium` / `package:firefox` — `myexodus-chromium-0.1.0.zip` (21 files, 549,314 B) and `myexodus-firefox-0.1.0.zip` (21 files, 549,440 B); `unzip -t` on the Chromium archive: "No errors detected".
- `npm test` — 46/46 (29 existing crypto/dataset + 17 new).

## 10. Honest limits (what this step does NOT cover)

- **Pairing page is static.** No QR generation, pairing-session API calls, SAS comparison, approval polling or cancel flow — that wiring lands with the pairing work (Steps 7/8 integration). The page states this in its own copy.
- **Sync Now returns `not_available`** unless the browser is unpaired (`not_paired`); no network client exists yet (Step 11).
- **Block page has no telemetry** and no `GET_BLOCK_PAGE_CONTEXT` / `BLOCK_PAGE_VIEW` messages (Step 13). It reads only the fixed `category` query value.
- **No DNR rules, no dataset import, no enforcement canary, no device keys** (Steps 6, 9, 10, 11, 14). The status UI therefore shows Unknown / Not paired for a fresh profile; with host access granted and nothing else installed the summary is Unknown (not Protected).
- **No real-browser packed load yet.** Loading the unpacked/ZIP build in Chrome 150 and Firefox 162 on this Mac (D7) belongs to the Step 15 packed-build validation; Step 5 verified build outputs, manifests, ZIP integrity and unit/lint/typecheck only.
- **No extension-side telemetry rail.** The background runtime only logs a closed-token console warning (`[myexodus] status refresh failed` + error class name). Device-side diagnostics/telemetry arrive with Steps 13–14 (see `diagnostics-coverage.md`).
