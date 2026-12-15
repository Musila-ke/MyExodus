# Device evidence — distinct blocked websites counting and partner scoping, v71 (X6532 + production Firestore, 2026-12-15)

Device: Infinix X6532, Android 14 (API 34), wireless ADB (`192.168.0.106:5555`). Release build
only: v71/1.1.69 (versionCode 71), installed with `install -r` at 16:15 EAT over v70; the app
process stayed alive throughout (`pid 21462`), BlockerAccessibilityService bound, VPN tunnel up.
Active dataset sequence 3 on-device ("Site list version 3"). Every input session ended with
`scripts/rotation-guard.sh 192.168.0.106:5555` (`accelerometer_rotation=0`, `user_rotation=0`).
Shares: Adult content share on, Share protection status on; Share Shopping off — never touched
except as the silent sync lever described below.

## Website counting — PASSED (physical device)

The daily count is now distinct blocked websites per category per UTC day (schema 2), written
only at the page-host-confirmed point (`DomainIntelRuntime.noteCategorySite`) and deduped in
the `device_daily_category_site` ledger by PSL registrable domain.

Setup: Settings → Category blocking → Shopping switch → confirm "Turn on Shopping blocking?"
→ `MyExodusDomainIntel: policy v2 ds=3 enabled=2 status=ACTIVE_UDP_DNS_ONLY` (16:36:01).
Chrome navigations via `am start -a android.intent.action.VIEW -d https://<host>`:

| Host (Shopping, category 6) | Logcat (`MyExodusDomainIntel`) | Count |
|---|---|---|
| aliexpress.com | `category site host=aliexpress.com cats=6 day=2026-12-15 count=1` | 1 |
| ebay.com | `category site host=ebay.com cats=6 day=2026-12-15 count=2` (later revisit logged `count=duplicate`) | 2 |
| target.com | `category site host=target.com cats=6 day=2026-12-15 count=3` | 3 |
| temu.com | `category site host=temu.com cats=6 day=2026-12-15 count=4` | 4 |
| walmart.com | `category site host=walmart.com cats=6 day=2026-12-15 count=5` | 5 |

1. **Distinct sites increment; repeats do not.** Each first visit increments by exactly 1;
   following window events for the same host log `count=duplicate` (e.g. ebay revisit at
   16:37:55, 16:38:00 `category card skip host=www.ebay.com reason=scene-up` →
   `category site host=ebay.com cats=6 day=2026-12-15 count=duplicate`) and the count never
   moves again. (The logcat ring buffer rolled during the run, dropping the earlier count=1/2
   lines; the ebay revisit's `count=duplicate` confirms its ledger hash was present.)
2. **Unlisted site is not counted.** Chrome on `example.com` (confirmed absent from dataset 3:
   `select count(*) ... in ('com.example',...)` = 0): page loaded
   (`evidence/2026-12-15-v71-example-no-count-x6532.png`), zero `category site host=example.com`
   lines, count unchanged.
3. **Cleanup.** Shopping block turned off → `MyExodusDomainIntel: policy v5 ds=3 enabled=1
   status=ACTIVE_UDP_DNS_ONLY` (16:44:38), the Share Shopping row disappeared, Share protection
   status untouched (`evidence/2026-12-15-v71-shopping-toggle-restored-x6532.png`). The v71
   share copy was observed while Shopping sharing was on:
   "Only partners assigned to your rules in Shopping receive it, and they see only how many
   websites were blocked per day. No website names, domain names, URLs, or page content are
   ever shared." (`evidence/2026-12-15-v71-share-shopping-copy-x6532.png`).

## Partner scoping — PASSED (production Firestore, live)

Before the sync the production consent doc (`categorySharingConsent/WRtLqZ96…`, owner) was
legacy: updateTime `2026-12-12T19:15:27.378006Z`, no `categoryRecipients`/`protectionPairIds`,
shared `[2]`, protectionSharing true. Production also held 6 digests (both partners: 12-12
{2:136}, 12-13 {2:52}, 12-14 {2:518}), 20 `partnerSharingEvents` and 26 `categoryNotifyOutbox`
rows — live proof of the defect Alpha reported.

1. **Sync lever without a partner wake.** The v71 consent only uploads when the worker sees a
   changed state; the periodic 6 h job was ~2.5 h away (a forced `cmd jobscheduler run` was
   rescheduled by WorkManager, no pass ran). The Shopping share switch was toggled ON then OFF
   as a lever: category 6 has no website rules assigned to any partner, so
   `visibleCategoriesForPair` is empty in both directions and `emitSharingEvents` emits zero
   events (verified in `functions/category-inbox.js` and the emulator suite before toggling).
2. **v71 consent uploaded at `2026-12-15T13:43:37.107478Z`** (Share Shopping ON, shared [2,6]):
   `categoryRecipients` = {2: [WRtLqZ96…_aE9Ai9k6…], 4: [WRtLqZ96…_aE9Ai9k6…]},
   `protectionPairIds` = [WRtLqZ96…_aE9Ai9k6…], protectionSharing true. Arsene's pair follows
   from his enabled WEBSITE rules (Adult + Video); Alpha's pair is absent (assigned to no
   website rule).
3. **Silent scrub, no new notifications.** After the sync: digests 6 → 3 (all Arsene: 12-12
   {2:136}, 12-13 {2:52}, 12-14 {2:518}; Alpha's three deleted); partnerSharingEvents 20 → 12
   (0 for Alpha's pair); categoryNotifyOutbox 26 → 15 (11 rows deleted: 3 digests + 8 sharing
   events); zero sharing events or outbox rows were created after the pre-existing 04:01 UTC
   digest — no FCM wake reached either partner.
4. **Share Shopping back OFF → `2026-12-15T13:44:13.359671Z`:** shared returns to [2],
   `categoryRecipients` and `protectionPairIds` unchanged, event/outbox counts unchanged.

## Gates (v71)

- Functions `npm test` 302/302 (category logic 20/20); Firestore-emulator category-inbox suite
  34/34 (including the rule-reassignment silent-scrub test and the explicit-toggle-wakes-only-
  assigned-pairs test); deployed `setCategoryConsent`, `getCategoryInbox` and
  `categoryNotifyTrigger` byte-diffed identical to the repo sources.
- JVM unit suite 3,039 tests green (includes `DomainIntelSiteDaoTest`, `CategoryRecipientsTest`,
  `PublicSuffixListTest`, migration round-trip 36↔37); Android lint alone 0 errors;
  instrumented `CategoryReportsViewTest` 10/10 on the MyExodus_API37 AVD.
- Final scans (2026-12-15): Opengrep 7 rules / 623 files / 0 findings; Gitleaks tree 19.68 MB
  and history 276 commits 22.75 MB 0 leaks; Trivy app lockfile 46 HIGH/CRITICAL (42H/4C,
  identical baseline), functions lockfile 0.
- Published `artifact-v71` (53,430,009 bytes, SHA-256
  `fa51bd31fb3536167f5794312414192b5d9bd4b7b21f6218401ecaf60ed4860c`) and `policy-000044`
  (sequence 44, OFFER 71/1.1.69, rollout 100, cohort salt `13f4e7fc0d279c63d671ea65b2943ced`,
  manifest SHA-256 `8b474ed4c7476cb710125905ea9a16189948050561ecf6b4f6259e160af35724`);
  anonymous downloads byte-exact; four dataset assets byte-identical to `policy-000043`'s;
  `/releases/latest` redirects to `policy-000044`.

## Honest limits

- Days recorded before v71 stay request-basis history (12-12..12-14 digests have no
  `categoryBasis`) and render in requests; website counting applies from schema-2 days forward.
- The digest threshold is still ≥3 distinct blocked websites per day.
- The v70 → v71 in-app self-update leg was not driven (the device already ran v71 via
  `install -r`); the channel/manifest/artifact integrity is verified anonymously above and the
  update path itself is unchanged from v70.
