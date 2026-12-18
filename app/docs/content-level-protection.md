# Content-Level Image & GIF Protection — foundation and go/no-go record

Source plan: `app/plans/content-level-image-gif-protection-engine-implementation-plan.md`
(owner-provided 2026-12-18). Owner direction: build the pure-logic, device-independent
pieces now; **keep the visual classifier disabled**; emulator testing sanctioned; do not
break existing protection; reports must count **logical viewing attempts**, not raw
request/frame counts.

## Status (2026-12-18)

**Foundation-only. No production wiring. Stage 0 has not been run, so the visual capture,
overlay, model, and accountability paths are NOT implemented and the classifier stays
disabled per plan §7 ("Do not begin the production capture/enforcement implementation
until Stage 0 has produced a written go/no-go").**

What ships in this step (pure logic + unit tests only):

| Module | File | Implements | Tests |
|---|---|---|---|
| Capability state | `contentprotection/ProtectionCapabilityState.kt` | Plan §4.1 I / §8.2: six independent component states (network, accessibility, capture, classifier, overlay, delivery), deterministic aggregate reducer with the plan precedence `PERMISSION_REQUIRED > UNAVAILABLE > DEGRADED > NETWORK_ONLY/VISUAL_ONLY > CONFIGURED_BEST_EFFORT` (`ProtectionCapabilityState.kt:57-92`), component reason tokens (`UNSUPPORTED_API`, `STRICT_PRIVATE_DNS_CONFLICT`, `DNS_TCP53_UNSUPPORTED`, `PRIVATE_DNS_UNOBSERVABLE`, `PARTIAL_ANIMATION`, `UNINSPECTABLE` — never aggregate values; `PARTIAL_ANIMATION` is coverage only and does not degrade), `privateDnsState()` (`:17-27`: API 26–27 `UNOBSERVABLE`, API 28+ `OFF`/`AUTOMATIC`/`STRICT`), separate `dnsRulesInstalled`/`dnsTrafficObserved` flags | `ProtectionCapabilityStateTest` 12/12 |
| SafeSearch manifest | `contentprotection/SafeSearchManifest.kt` | Plan §8.3 v1 manifest: 10 exact-QNAME mappings across 4 providers (Google Search incl. `www.google.co.ke`, Bing Search, Edge sidebar, DuckDuckGo, YouTube Strict's 5 hostnames) → canonical targets; exact lookup only, no suffix/wildcard matching (`:53`); YouTube's 5 documented exclusions (`:46-48`); `SCHEMA_VERSION=1`; per-entry documentation URL + `verifiedOn` | `SafeSearchManifestTest` 5/5 |
| Detection cooldown | `contentprotection/DetectionCooldown.kt` | Plan §8.9 / §12.1: sliding-cooldown dedupe keyed by `DetectionKey(packageName, windowId, categoryId)` (`:24` — no region coordinates or frame number), window measured from the last emitted observation (no fixed-bucket boundary duplicates), bounded map (expired entries pruned), backwards clock cannot unlock an emit | `DetectionCooldownTest` 8/8 |
| DNS synthesis builders | `vpn/DnsMessages.kt` | Plan §8.3: `buildCname` (`:226`) — question echoed verbatim, RCODE=0, one CNAME RR to the manifest target (never synthesized A/AAAA), TTL clamped to `MAX_SYNTHETIC_TTL_SECONDS = 60` (`:16`); `buildNoData` (`:259`) — SVCB(64)/HTTPS(65) NODATA with negative-cache SOA, TTL+MINIMUM clamped to 60; both echo an option-less EDNS OPT (DO preserved) when the request carried EDNS; `buildCategoryNxDomain` refactored onto the same header/OPT helpers with byte-identical output | `DnsSafeSearchBuildersTest` 9/9 + existing `DnsMessagesTest` 6/6 |

Manifest provenance (provider pages re-verified 2026-12-18 via live fetch):

- Google Search — https://support.google.com/websearch/answer/186669 ("CNAME for
  `forcesafesearch.google.com`"; country/region domains enumerated explicitly)
- Bing Search + Edge sidebar — https://support.microsoft.com/en-us/bing/blocking-explicit-content-with-safesearch
  (`www.bing.com` and `edgeservices.bing.com` → `strict.bing.com`; page warns not to block
  the Bing IP)
- DuckDuckGo — https://duckduckgo.com/duckduckgo-help-pages/features/safe-search/
  ("Set the DNS entry for `duckduckgo.com` to the `safe.duckduckgo.com` CNAME")
- YouTube Strict — https://knowledge.workspace.google.com/admin/youtube/control-youtube-content-available-to-users
  (five hostnames → `restrict.youtube.com`; do-not-CNAME list: `youtube.com`, `s.ytimg.com`,
  `youtu.be`, `googleapis.com`, `youtubeeducation.com`)

MANIFEST LIMITS (honest): the Google country/region hostname list carries only what the
plan table enumerates (`www.google.com`, `www.google.co.ke`) — the complete list is OQ #15
(owner); manifest is not wired to the resolver; UDP/53 vs TCP/53 and Private DNS conflict
checks are not implemented yet (builder + state vocabulary only).

## Attempt-count reporting contract (owner mandate 2026-12-18)

Reports must show a **logical count of adult-content image/GIF viewing attempts**, never
raw request/frame counts (the 12–14 Dec Adult digests showed `518` requests from one
browsing session and alarmed the partner). Implementation shape: every `shouldEmit` true
from `DetectionCooldown` is one logical attempt for its package/window/category; repeated
detections inside the cooldown window are suppressed and do not increment any counter.
No report UI or digest field is wired yet — that lands only after the Stage 0 go/no-go.

## Honest boundaries (what this step does NOT do)

- No capture, screenshot API calls, overlay, accessibility-service changes, model, LiteRT,
  `:visual_ml` process, E2EE event, heartbeat, or settings UI exists — plan steps 4–14.
- Nothing is wired into `DnsSinkholeVpnService`; the SafeSearch manifest is data only.
- Stage 0 physical-device spikes (plan §8.1) are not run: screenshot/overlay, secure-window,
  HardwareBuffer conversion, model/localization, Private DNS/VPN and browser type-65
  checks are BLOCKED pending the physical device.
- All 19 §16 open questions remain UNRESOLVED (owner/product/device evidence required).
- Emulator-only rig: no device leg was needed for this step (pure JVM logic; see
  `DnsSafeSearchBuildersTest`).
