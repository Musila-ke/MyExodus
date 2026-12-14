# Device evidence — category card page-host scoping, v70 (X6532, 2026-12-14)

Device: Infinix X6532, Android 14 (API 34), over wireless ADB (`192.168.0.106:5555`).
Release build only (v70/1.1.68, versionCode 70, installed over v69 with `install -r`;
`firstInstallTime` 2026-11-15 17:13:06 preserved). Active dataset sequence 2 (bundled, Adult
category on; `ACTIVE_UDP_DNS_ONLY`). Every input session ended with
`scripts/rotation-guard.sh 192.168.0.106:5555` (`accelerometer_rotation=0`, `user_rotation=0`).

## Defect (owner report 2026-12-14)

With Adult content on, visiting Jumia showed the full-screen Adult block card. Root cause
(device-proven on v69, 2026-12-14): the sinkhole raised the card for any category-matched
DNS QNAME while any discovered browser was foreground; Jumia's ad-tech subresources
(pubmatic, tapad, 360yield, media.net, rubiconproject, agkn) are classified Adult in the
dataset. The fix (v70) binds the card to the browser's address-bar host — `sameSite` match,
with a 5 s pending registry so the navigation's own URL scan raises the card once the bar
commits, and hides the card when the browser moves to another page.

## PASSED — physical device

1. **False positive gone — Chrome.** v70 release, Chrome on `jumia.co.ke`: Jumia renders and
   no card appears (`evidence/2026-12-14-v70-jumia-no-card-chrome-x6532.png`). Logcat shows
   each ad-subresource DNS match skipped against the page host:
   `MyExodusBlocker: category card skip host=pixel.tapad.com fg=com.android.chrome
   pageHost=jumia.co.ke reason=not-page-host` (also `ad.360yield.com`, `cs.media.net`,
   `simage2.pubmatic.com`, `pixel.rubiconproject.com`, `token.rubiconproject.com`,
   `aa.agkn.com`).
2. **True positive still blocks — Chrome.** Navigating to dataset Adult host `4hu31v.com`
   raised the card: `category card show host=4hu31v.com fg=com.android.chrome
   pageHost=4hu31v.com cats=2`, `shown display=0 gen=1 content=CategoryBlocked
   bind=2ms attrs=0ms window=87ms`; screen
   `evidence/2026-12-14-v70-adult-card-chrome-x6532.png` ("4hu31v.com is blocked … (Adult
   content)"). Close lifted it.
3. **Omnibox navigation — Chrome.** Typed `4hu31z.com` in the omnibox and committed:
   `category card show host=4hu31z.com fg=com.android.chrome pageHost=4hu31z.com cats=2`;
   card rendered (`/tmp` capture, same card copy). (During this run the accessibility service
   rebound once — `service destroy` + `detachAll`, then `shown … gen=0` — the card still
   appeared.)
4. **Lift on "Go to a different site" — Chrome.** Tapping the card's button loaded
   `about:blank` in Chrome; `MyExodusOverlay: hidden display=0 gen=1
   content=CategoryBlocked`; screen
   `evidence/2026-12-14-v70-card-lifted-chrome-x6532.png`.
5. **False positive gone — Brave.** `com.brave.browser` (Chromium, same `url_bar` view ID;
   discovery found it with no package allowlist) on `jumia.co.ke`: Jumia renders with its ad
   slots and no card appears (`evidence/2026-12-14-v70-jumia-no-card-brave-x6532.png`).
6. **True positive still blocks — Brave.** Navigating to dataset Adult host `gayslap.com`:
   `category card show host=gayslap.com fg=com.brave.browser pageHost=gayslap.com cats=2`,
   `shown display=0 gen=4 content=CategoryBlocked`; screen
   `evidence/2026-12-14-v70-adult-card-brave-x6532.png`.
7. **Lift on "Go to a different site" — Brave.** Tapping the card's button loaded
   `about:blank` in Brave; `hidden display=0 gen=4 content=CategoryBlocked`;
   `evidence/2026-12-14-v70-card-lifted-brave-x6532.png`.
8. **Lift on Back — Brave.** `rrjav.com` (dataset Adult) raised the card
   (`category card show host=rrjav.com fg=com.brave.browser pageHost=rrjav.com cats=2`);
   `KEYCODE_BACK` returned to `about:blank` and the card lifted (`hidden display=0 gen=5
   content=CategoryBlocked`; screen shows about:blank with no card).
9. **Rotation guard.** `rotation guard: 192.168.0.106:5555 accelerometer_rotation=0
   user_rotation=0`; installed `versionCode=70`, `versionName=1.1.68`.

## Unit coverage (JVM suite)

- `BrowserUrlScannerTest.pageHost_*` — scheme-less address-bar text, full URL host, null
  while the bar is mid-edit (omnibox autocomplete preview), null for non-page text
  (`Search or type URL`, bare label, `about:blank`, null field).
- `BlockerAccessibilityServiceConstructionTest.sameSite_bindsCardToTheVisitedSiteOnly` —
  ad-subresource hosts rejected (`simage4.pubmatic.com`, `pixel.tapad.com`,
  `ad.360yield.com` vs `jumia.co.ke`); equal/`www.`-elided/subdomain matches accepted either
  way; dot-boundary lookalikes rejected; case/trailing dot and IDN normalisation.

## Not exercised on device (stated, not claimed)

- **Pending `reason=page-match` path.** The v70 run always saw the address bar committed at
  DNS time (immediate `pageHost` match); the pending registry is the race hedge for a bar
  that still shows the previous page and is covered by `sameSite` unit tests, not separately
  triggered on device.
- **In-app self-update v69 → v70.** The device already ran v70 from v69 (`install -r`); the
  live channel was verified anonymously (manifest hash
  `ae7ddd6a…`, payload sequence 43 OFFER 70/1.1.68, artifact SHA-256 `cc85c728…`
  53,428,761 bytes, dataset metadata byte-identical to `policy-000042`). The in-app update
  path is unchanged from v69 (whose device leg is recorded in `app-update-channel.md`).
- **Other categories (Social, Betting, Video, …).** Only Adult is enabled on the device (and
  the fixture's remaining categories are configured off); the card path is shared and
  category-agnostic (`showCategoryBlock` keys on the QNAME and category ids only).
- **URL-rule interaction.** Chrome navigations to `pornhub.com`/`xnxx.com` produced the
  existing rule card (`UrlBlocked`, local URL rules match those hosts) rather than the
  category card; that precedence is pre-existing and unchanged.

## Follow-up (dataset, not fixed in v70)

Active sequence 2 and the pending sequence 3 OTA still classify several third-party ad-tech
roots under Adult (e.g. `360yield.com`, `agkn.com`, `appnexus.com`, `appsflyer.com`,
`branch.io`, `exelator.com`, `flashtalking.com`, `innovid.com`, `jwpcdn.com`, `jwplayer.com`,
`ooyala.com`, `brightcove.com`, `simpli.fi`, `sizmek.com`, `sonobi.com`, `vidazoo.com`,
`zemanta.com`). The v70 card fix stops these from walling unrelated pages, but a page whose
*address bar host* is on the list still blocks. `tools/domain-dataset/third_party_infrastructure.txt`
lacks `360yield.com`/`agkn.com`, and the compiler requires `--input sources.json`, which is
not present in the repo's `out/` — sequence-4 recompile is a follow-up (needs the input
source list). Partner count semantics (§4.10, background DNS blocks count toward the daily
counter) are unchanged; the audit's page-host binding proposal is still awaiting owner go
(`project_domainintel_audit_2026_12_14.md`).
