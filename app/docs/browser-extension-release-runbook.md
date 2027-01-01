# Browser Extension Release Runbook — Owner-Gated Production Steps (Step 15)

*Status 2026-12-31 — EXECUTED (owner-approved): §2 backend deploy (`mxBrowserApi`,
`browserUninstallNotifyTrigger`, `browserUninstallNotifySweep`, hosting) 18:49 UTC 2026-12-28, env
`functions/.env.myexodus-53804` written, `mxBrowserApi` redeployed 18:53 UTC with
`MX_BROWSER_CHROMIUM_EXTENSION_IDS=ghcgmgjnagdklahhcfnhjecoecigdfch`; §3 post-deploy checks
passed (health 200, dnr-probe 204, manifest 200 byte-identical, pack 200 + conditional 304,
CORS allow-origin for the listed ID); §5 dataset v1 published 18:50 UTC (7 chunks, 3,165,998 B,
etag `68d795c7…`). Functions redeployed 2026-12-31: browser functions (mxBrowserApi,
browserPermissionNotifyTrigger/Sweep, browserUninstallNotifyTrigger/Sweep) 12:24 UTC, then a full
`functions` deploy 13:50:59–13:52:10 UTC (all 61 functions, incl. the `ingestTelemetry`
browser-area validator fix at 13:52:00 UTC and the #217/#220 backend changes). §6 item 4 DONE
2026-12-31: **current prerelease `browser-extension-v1.0.2`** in `Musila-ke/MyExodus-Releases`
with `myexodus-chromium-1.0.2.zip`, `myexodus-firefox-1.0.2.zip` and
`install-chromium-helper.mjs` ("Load unpacked" notes; prerelease — at publication
`releases/latest` stayed `policy-000069`; latest is now `policy-000070` after the v98
policy); `browser-extension-v1.0.1` and v1.0.0 are marked superseded (they predate
#198 / the #214–#221 fix wave).
Still OWNER-GATED: §6 store listings/submission (Edge/Opera/AMO). Release
artifacts are green (`browser-extension-release-validation.md`, §6 table); plan refs: §7
Step 15, §13.2, §13.5, §14, §17.*

## 1. Preconditions

- Local gates green on the release commit and the 1.0.0 zips match
  `browser-extension-release-validation.md` §1 (`sha256sum build/myexodus-*.zip`; rebuild with
  `cd browser-extension && npm run build && npm run package:chromium && npm run package:firefox`
  if anything changed — deterministic, same inputs → same sha256).
- Local key files present, never printed/copied/committed (D10):
  - `~/.myexodus-browser-control-key/browser-control-key.pem` — key ID `control-key-2026-12-28`;
    its SPKI public key is pinned in `browser-extension/scripts/lib/public-config.mjs`
    (`MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1nPN3Cst4Nsim6mYblb6zDhTeqb9nXoSQhlLOIjDnxibLbm4q08+Wc10A51SYU5zqjQfqZYQw/eRyeF4hmXQkg==`).
  - `~/.myexodus-dataset-manifest-key/dataset-manifest-key.pem` — key ID
    `dataset-manifest-2026-12-27` (pinned SPKI in the same file).
- Firebase CLI logged in to the owner's account with write access to project `myexodus-53804`.

## 2. Backend environment and deploy

Create `functions/.env.myexodus-53804` (root `.gitignore` line 46 ignores `.env.*` — verify with
`git check-ignore -v functions/.env.myexodus-53804`; never commit; `chmod 600`):

```
MX_BROWSER_CONTROL_KEY_ID=control-key-2026-12-28
MX_BROWSER_CONTROL_KEY_PKCS8_B64=<strict base64 of the PKCS8 DER control key>
MX_BROWSER_TICKET_KEYS=[{"keyId":"ticket-2026-12-28","secret":"<base64url, >=32 random bytes>"}]
MX_BROWSER_CHROMIUM_EXTENSION_IDS=<comma-separated [a-p]{32} IDs, or empty>
MX_PUBLIC_BASE_URL=https://myexodus-53804.web.app
```

- Control key value: `openssl pkcs8 -topk8 -nocrypt -in ~/.myexodus-browser-control-key/browser-control-key.pem -outform DER | base64 | tr -d '\n'`
  → paste into the file (the parser requires strict canonical base64, PKCS8 EC prime256v1).
  Check the public half still matches the pin:
  `openssl ec -in ~/.myexodus-browser-control-key/browser-control-key.pem -pubout -outform DER | base64 | tr -d '\n'`.
- Ticket secret: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
  JSON array entries `{keyId, secret, retireAtServerMs?}`; unique key IDs; the first entry signs
  new tickets; ≥32-byte secrets.
- `MX_BROWSER_CHROMIUM_EXTENSION_IDS`: Chromium-family origins (`chrome-extension://<id>`) are
  CORS-allowed only when listed (`functions/browser-extension/http.js:119-126`); Firefox origins
  (`moz-extension://<uuid>`) are allowed by pattern and need no entry. Leave empty until real
  IDs exist (store listings in §6, or the unpacked test build's ID shown on `chrome://extensions`
  for pre-store testing), then add + redeploy.
- `MX_PUBLIC_BASE_URL` is optional (default already `https://myexodus-53804.web.app`).

Deploy (`mxBrowserApi` + the uninstall wake trigger/sweep + hosting rewrites already in
`firebase.json`; canary functions `mxCanaryHealth`/`mxCanaryProbe` are already live):

```
firebase deploy --only functions:mxBrowserApi,functions:browserUninstallNotifyTrigger,functions:schedulerDispatcher,hosting --project myexodus-53804
```

- `mxBrowserApi`: onRequest, us-central1, 512MiB, 120 s, maxInstances 10 — the `/api/v1/**`
  hosting rewrite target.
- `browserUninstallNotifyTrigger`: Firestore `onDocumentCreated` on
  `uninstallNotifications/{deviceId}` (retry false, maxInstances 10).
- The uninstall/permission notify sweeps are now passes inside `schedulerDispatcher` (every
  5 minutes each) — since ADR #393 (2027-01-01) there is no `browserUninstallNotifySweep` /
  `browserPermissionNotifySweep` function or scheduler job to deploy.

## 3. Post-deploy verification

```
curl -s -o /dev/null -w '%{http_code}\n' 'https://myexodus-53804.web.app/_mx/health?challenge=probe'  # 200
curl -s 'https://myexodus-53804.web.app/_mx/health?challenge=probe'                                    # echoes probe
curl -s -o /dev/null -w '%{http_code}\n' https://myexodus-53804.web.app/_mx/dnr-probe                  # 204
curl -s -w '\n%{http_code}\n' https://myexodus-53804.web.app/api/v1/browser/datasets/current/manifest  # JSON 404 NOT_FOUND before §5; 200 signed manifest after §5
```

- A JSON 404 (`content-type: application/json; charset=utf-8`, `{"error":{"code":"NOT_FOUND",...}}`)
  proves `mxBrowserApi` is running; an HTML/plain hosting 404 means the function/rewrite did not
  deploy. A 503 `SERVICE_UNAVAILABLE` plus one log line `mxBrowserApi configuration missing or
  invalid` means the env file was not loaded or is invalid — fix §2 and redeploy.
- Uninstall routing is live without further setup (Firestore trigger + 5-min sweep).

## 4. Backend rollback

- Functions: check out the previous release commit and
  `firebase deploy --only functions:<names> --project myexodus-53804`; hosting:
  `firebase deploy --only hosting` from the same commit.
- Env: revert values in `functions/.env.myexodus-53804` and redeploy `functions:mxBrowserApi`.
- Never rotate the control key or dataset key to "fix" an auth/signature incident — both public
  keys are pinned in the shipped extension (`public-config.mjs`). Rotation = new key ID + a new
  extension release that trusts both keys (same procedure as the dataset key in
  `browser-extension-dataset-publisher.md` §5).

## 5. Dataset v1 production publish

Staged and signed build: `browser-extension/build/dataset/v1/` (`manifest.json`,
`manifest.jcs.txt`, `pack.ndjson.gz` 3,165,998 B, `attribution.txt`, `quarantine.ndjson`,
`build-report.json`); dataset version `"1"`, key `dataset-manifest-2026-12-27`; counts adult
508,204 / gambling 131,782 / social 817; packPath `/api/v1/browser/datasets/1/pack.ndjson.gz`.
Mint the access token per command and never persist it:

```
cd browser-extension
npm run publish:dataset -- \
  --build-dir build/dataset/v1 \
  --key-id dataset-manifest-2026-12-27 \
  --key-file ~/.myexodus-dataset-manifest-key/dataset-manifest-key.pem \
  --project myexodus-53804 \
  --access-token "$(gcloud auth print-access-token)"
```

- Expected stdout JSON `{ok:true, mode:"publish", datasetVersion:"1", status:"published", ...}`;
  stderr JSON lines `dataset_published`. Re-running is idempotent (`dataset_publish_noop` /
  `already_current`).
- Verify:
  - `curl -s https://myexodus-53804.web.app/api/v1/browser/datasets/current/manifest` → 200;
    body is byte-identical to `build/dataset/v1/manifest.jcs.txt`; response carries `etag`.
  - `curl -sI https://myexodus-53804.web.app/api/v1/browser/datasets/1/pack.ndjson.gz` → 200,
    `content-type: application/gzip`, `etag: "<pack sha256>"`,
    `cache-control: public, max-age=31536000, immutable`; with `If-None-Match` → 304.
- Rollback: `npm run publish:dataset -- --rollback-from <older-approved-build-dir> ...` publishes
  a NEW higher version pointing at the older pack (needs `--review` if counts shrink; >10 %
  shrink needs two-person approvals). Never edit the current doc by hand.
- Details: `browser-extension-dataset-publisher.md` §6–§7.

## 6. Store listings and submission

1. **Mozilla AMO (free)**: upload `build/myexodus-firefox-1.0.2.zip`; `web-ext lint` 0/0/0; the
   manifest carries the stable gecko id `myexodus-browser-extension@myexodus-53804.web.app` and
   `data_collection_permissions`. Firefox origins stay allowed by pattern.
2. **Edge Add-ons**: upload `build/myexodus-chromium-1.0.2.zip`; Partner Center assigns the
   extension ID — record it in `browser-extension-backend.md`.
3. **Opera Add-ons**: upload the same Chromium ZIP; record the ID the same way.
4. **Chrome / Brave (D2)**: no store listing — attach `build/myexodus-chromium-1.0.2.zip` and
   `browser-extension/distribution/install-chromium-helper.mjs` to the GitHub Release; release
   notes say "Load unpacked" (not a store install); sha256 values as in
   `browser-extension-release-validation.md` §1. Also attach the Firefox ZIP the same way.
   **DONE 2026-12-31 — current: `browser-extension-v1.0.2`** **prerelease** in
   `Musila-ke/MyExodus-Releases` (published 13:50:36 UTC, target main; at publication
   `/releases/latest` stayed `policy-000069`; latest is now `policy-000070` after the v98
   policy) with `myexodus-chromium-1.0.2.zip` (638,561 B, sha256
   `6312a860…4b46`), `myexodus-firefox-1.0.2.zip` (638,682 B, `bf79e58c…6737`) and
   `install-chromium-helper.mjs` (5,079 B, sha256 `dc703494…6417`, unchanged). Supersedes
   `browser-extension-v1.0.1` (636,107 / 636,229 B, `5b2d7dfc…e4ab` / `eb129f8f…7826`) —
   superseded note on its body — which in turn superseded `browser-extension-v1.0.0` (635,523 /
   635,643 B, `a5a57e75…0714` / `702e72be…98bc`). The same artifacts are copied to
   `~/Documents/MyExodus Extension/` (both 1.0.2 zips, the helper, unpacked `chromium-1.0.2/`;
   the live-loaded folder was replaced in place — same extension ID, no re-pair). **Drive
   upload folder (2026-12-31):** `~/Documents/MyExodus Extension/MyExodus Browser Extension v1.0.2/`
   holds exactly the distribution set for Google Drive — `myexodus-chromium-1.0.2.zip`,
   `myexodus-firefox-1.0.2.zip`, `install-chromium-helper.mjs` (hashes identical to the release
   assets) and `README.txt` (install steps for Chrome/Edge/Opera/Brave + Firefox, pairing, update
   channel pointer, SHA-256 list). Stale 1.0.1 files were moved to
   `/tmp/mx-ext-stale-backup-2026-12-31/`. The live-loaded `myexodus-chromium-1.0.1/` folder
   (content 1.0.2; owner Chrome extension ID `jnknjkgdibopfhomjcmijmmnegnmciop`) must keep its
   exact path — unpacked extension IDs derive from the path, a rename drops the pairing.
   Root cleanup (same day, after confirming only Chrome Default loads from the folder): the
   unpacked spare `chromium-1.0.2/` and the loose root copies of both zips + helper were moved
   to the same backup, so `~/Documents/MyExodus Extension/` holds only the Drive upload folder
   and the live-loaded folder. Download
   visibility is aggregate only: GitHub asset `download_count` via
   `https://api.github.com/repos/Musila-ke/MyExodus-Releases/releases/tags/browser-extension-v1.0.2`
   (anonymous) plus the `extensionVersion` each paired device reports to `browserDevices`. There is
   no in-extension self-update — updating is re-download + reload unpacked (or the store later).
   `node install-chromium-helper.mjs --dir <extracted folder>` opens `chrome://extensions/` and
   prints the Load unpacked steps.
5. **Register the Chromium IDs**: add every real Chromium-family extension ID (and the unpacked
   test ID if needed) to `MX_BROWSER_CHROMIUM_EXTENSION_IDS` (§2) and redeploy
   `functions:mxBrowserApi`; verify CORS with `curl -sI -H 'Origin: chrome-extension://<id>'`
   against a GET route (expect `access-control-allow-origin: chrome-extension://<id>`).
6. Store signing identities and listing IDs are recorded only when the listings exist — never
   invented.

## 7. Monitoring and alerts (plan §14.2, §14.3)

- What exists: structured closed-vocabulary logs from `functions/browser-extension/observe.js`
  under `area: "browserApi"` — `request_rejected` (code, route), `request_failed`,
  `device_permission_changed` (hostAccess, enforcement, privateWindowCoverage),
  `uninstall_signal`, `uninstall_notify`, `uninstall_wake_failed`, `uninstall_sweep`,
  `telemetry_ingested`, `device_revoked`, etc. (full table: `browser-extension-backend.md` §10);
  identifiers are hashed; no capabilities/tickets/tokens/bodies in logs.
- NOT configured: Cloud Monitoring dashboards / alert policies (owner-gated with this deploy).
  Until then, monitoring is manual in Cloud Logs Explorer (filter `area="browserApi"`); the
  §14.2 metrics and §14.3 alert list are the target set.
- Extension download/install visibility (aggregate only): GitHub asset `download_count` via the
  anonymous Releases API (`https://api.github.com/repos/Musila-ke/MyExodus-Releases/releases/tags/browser-extension-v1.0.2`)
  and the `extensionVersion` field each paired device reports to `browserDevices`. There is no
  per-download identity and no in-extension self-update.
- Partner-facing rule (§14.3): no partner alerts for missed check-in, closed browser, sleep,
  shutdown, network loss or stale presence. A valid one-time uninstall signal may queue a
  partner message with the exact wording "The browser on the laptop reported a removal
  signal." (owner directive 2026-12-30 supersedes the plan §14.3 "A desktop browser …"
  wording, ADR #382).

## 8. Post-deploy checklist

- [x] `/api/v1/browser/datasets/current/manifest` → 200, body equals `manifest.jcs.txt`, ETag set — 2026-12-28 (§5, header)
- [x] `/api/v1/browser/datasets/1/pack.ndjson.gz` → 200 gzip + immutable cache + ETag; `If-None-Match` → 304 — 2026-12-28 (header)
- [x] `/_mx/health` echoes the challenge; `/_mx/dnr-probe` → 204 — 2026-12-28 (§3)
- [x] No `mxBrowserApi configuration missing or invalid` log, no 503 — 2026-12-28 (§3)
- [x] CORS allow-origin returned for each registered Chromium extension ID (and Firefox pattern) — 2026-12-28 for the listed ID `ghcgmgjnagdklahhcfnhjecoecigdfch` (header)
- [ ] Store listing IDs recorded in `browser-extension-backend.md`; env updated + redeployed
- [x] GitHub Release assets + sha256 match `browser-extension-release-validation.md` §1 — verified 2026-12-31 on `browser-extension-v1.0.2` (prerelease; `browser-extension-v1.0.1`/`v1.0.0` superseded, assets kept with a superseded note; `releases/latest` now `policy-000070` after the v98 policy)
- [x] Then unblock task #186 (X6532 end-to-end scenario: browser pairing QR scan needs the owner
      holding the phone; see task #186) and #179 (device evidence) — #186 closed 2026-12-29
      (`browser-extension-release-validation.md` §6.1–§6.3); #179 closed 2026-12-29 (§6.4 trace)
- [x] Update `browser-extension-release-validation.md` §6 rows from OWNER-GATED to PASS with the
      deploy record (date, function versions, dataset version, store IDs) — 2026-12-29; the
      store-listings row stays OWNER-GATED until the listings exist
