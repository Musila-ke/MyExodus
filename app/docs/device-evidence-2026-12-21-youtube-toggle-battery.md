# Device evidence 2026-12-21 — YouTube Strict switch + TUN pump CPU spin (X6532, release builds)

Owner requests 2026-12-21: build and device-test the YouTube-only restricted-mode toggle (default
on, user can turn it off), and confirm whether MyExodus's battery consumption is appropriate
(using the system Battery usage screen and the YouTube comments row as the restricted-mode
indicator). ADRs: #346 (switch), #347 (pump fix). Device: Infinix X6532, Android 14, wireless adb
`192.168.0.106:5555`.

## 1. YouTube Strict switch (v82 build, toggle code identical in v83)

- Default ON (release install): `ping` mapped all five YouTube Strict hostnames to
  `restrict.youtube.com`; `www.google.com`, `www.bing.com`, `duckduckgo.com`, `yandex.com`
  mapping unchanged; `youtu.be` and `example.com` unchanged.
- Switch OFF via Settings → Category blocking → Adult content → "Restrict YouTube"
  (`uiautomator dump`: switch node checked=false): after the Android resolver cache expired
  all five hostnames resolved normally while the other four providers stayed mapped; the
  YouTube app (watch screen, deep link) showed the "Comments 2.4M" row — unrestricted.
- Switch back ON (checked=true): mapping returned after the real-answer cache expired
  (~23:13:10); after `am force-stop com.google.android.youtube` the watch screen showed no
  comments row (an "Ask" bar in its place) — restricted.
- Left in the default state: ON.

## 2. Battery check — UI numbers and batterystats

System Battery usage screen (since last full charge 4:52 PM, total screen time 4h32m):
Instagram 48% (screen 2h, bg 1h59m), YouTube 28% (screen 1h04m), WhatsApp 6% (screen 17m, bg
1h52m), **MyExodus 4% (screen 12m, bg 3h48m)**, XOS Launcher 2%, Chrome <1%, Google Play
services <1% (bg 4h), rest <1%. MyExodus App battery usage page: screen 12 min, background
3 hr 48 min, battery setting "Unrestricted".

`dumpsys batterystats` (`/tmp/batterystats_full.txt`, 21,585 lines, collected ~23:16):
- Session started 17:23:05; "Time on battery: 5h32m17s (94.5%)"; Capacity 5000.
- `UID u0a423: 39.4 ( screen=39.4 (14m 53s 833ms) cpu=0 (5h 23m 4s 530ms)
  system_services=0.0224 wakelock=0.00196 (1m 10s 401ms) )` — the OEM power model has no CPU
  cost, so the per-app percentage under-reports CPU drain.
- Per-app CPU: `Total cpu time: u=4h 48m 19s s=34m 44s`; `Proc com.example.myexodus: CPU:
  4h 46m 35s usr + 34m 36s krn ; 15m 12s fg`; `Total screen-off cpu time per freq` ~1.53M
  (high-freq time ≈ 5.4 h).
- `Foreground services: 5h 17m 13s 579ms (8 times) (running)`; `Foreground activities: 14m 53s`;
  `EnforcementForegroundService Created for: 5h 22m 9s`; `DnsSinkholeVpnService Created for:
  5h 22m 1s`; `TOTAL wake: 1m 10s 402ms` blamed partial (JobScheduler/WorkManager
  `SystemJobService` 37m35s realtime over 62 runs, C2DM 190 ms, firebase-iid 30 ms).

## 3. Root cause — `vpn-tun` 100% CPU spin

- Live process (PID 9932, started 23:00:48): `ps` %CPU 107; `top -H` TID 10195 named `vpn-tun`
  at 100% CPU, state R, TIME+ 16:35 after 16 min; `/proc/9932/task/10195/schedstat` on-cpu
  1060.4 s ≈ process uptime; per-thread `stat` minflt +4334 over 5 s with utime +468 ticks vs
  stime +36 (user-space, allocating); thread start ticks 251060010 vs process 251059310 (0.7 s
  after process start).
- `tun0` counters (`/proc/net/dev`) advanced only +2 pkts / +152 B over 5 s — the tunnel was
  idle; not a packet flood.
- Source: `DnsSinkholeVpnService.pump` read loop; `if (n == 0) continue` present since initial
  commit 047c79d. AOSP libcore `IoBridge.read` returns 0 on `ErrnoException EAGAIN` ("We return
  0 rather than throw if we try to read from an empty non-blocking pipe") — the X6532 hands out
  the TUN fd non-blocking, so every idle read returned 0 and the loop spun, throwing/allocation
  an `ErrnoException` per iteration.
- Pre-existing: the batterystats session (17:23) held ~5 h CPU at 23:16 while the v82 process
  started at 23:00:48 — v81 and earlier burned the same core.

## 4. Fix verification (release v83/1.1.81, `install -r`, data intact)

- First build (sleep-only on zero-read): idle ~6% CPU (schedstat +616 ms / 10 s) — 100
  exception throws/s remain.
- Final build (Os.poll on API ≥ 28 + 10 ms zero-read backoff): `vpn-tun` state S; schedstat
  on-cpu +22.5 ms / 10 s = 0.22% of one core; utime 8→9 ticks, stime 5→6 ticks; minflt +6 /
  10 s. Tunnel functional: `ping www.youtube.com` → `restrict.youtube.com (216.239.38.120)`,
  `bing.com` → 150.171.27.10, `example.com` → 104.20.23.154; `tun0` counters advancing with
  traffic.
- Post-fix battery re-check: see §5.

## 5. Post-fix battery re-check (23:39–23:41, release v83, PID 17638, `vpn-tun` TID 17822)

The phone was plugged in for charging during this window, so `dumpsys batterystats`
"since last charge" stopped accruing — its per-app CPU block is byte-identical to the 23:14
dump (`Proc com.example.myexodus: CPU: 4h 46m 35s 230ms usr + 34m 36s 530ms krn`). The
re-check therefore reads `/proc/<pid>/stat` and the `vpn-tun` thread's `schedstat` directly
(read-only; no app state touched).

- 60 s sample (23:39:07 → 23:40:10, uptime delta 63.52 s): `vpn-tun` schedstat on-cpu
  5,338,315,383 → 6,385,838,694 ns (+1.05 s) = 1.65% of one core (utime +0.46 s, stime
  +0.59 s); whole process utime+stime +4.29 s = 6.75% of one core. Screen awake
  (`mWakefulness=Awake`), live traffic flowing.
- 20 s sample (23:40): `tun0` rx 49,042,830 → 53,871,792 bytes (+4.83 MB in 20 s ≈ 241 KB/s);
  `vpn-tun` +0.46 s / 20 s = 2.3% of one core; whole process +2.15 s / 20 s = 10.75%; the
  per-connection relay thread `196.97.8.73:443` +0.89 s / 20 s = 4.5% (the VPN's TCP relay
  data plane). At idle the thread returns to the 0.22% measured in §4 — CPU is
  traffic-proportional, not a spin.
- Verdict: the pre-fix burn was the 100%-core `vpn-tun` spin (4h46m35s usr in the
  batterystats session). With ADR #347 the idle tunnel costs ~0.2% of a core and the rest
  tracks real traffic through the tunnel (expected data-plane work). The 4% MyExodus figure
  on the system Battery usage screen was computed with `cpu=0` (the OEM power model has no
  CPU cost) — it under-reported the spin and is not evidence of a fix.

## 6. Switch found OFF on v83 and restored to the default ON (2026-12-22 00:02–00:05)

Post-publication device check: all five YouTube hostnames resolved unmapped while
`www.google.com` still resolved to `forcesafesearch.google.com`. Direct check (MyExodus
opened to Category blocking, `uiautomator dump`): the "Restrict YouTube" switch node
`checkable="true" checked="false"` at bounds [544,994][648,1090] — the switch was OFF. The
last in-app verification left it ON and the 23:35 install ran with mapping working (§4), so
it was toggled on the phone after 23:35 (owner interaction; the owner had said "i toggled on
and off oops"). Per the owner's "you can confirm what state you want it", restored the
default: tap → `checkable="true" checked="true"`; after the netd resolver cache expired
(00:03:14 `www.youtube.com` → `restrict.youtube.com`; 00:05 all five), the five hostnames
mapped to `restrict.youtube.com (216.239.38.120)`; `www.google.com` →
`forcesafesearch.google.com`; `duckduckgo.com` → `safe.duckduckgo.com`; `www.yandex.com` →
`familysearch.yandex.ru`; `www.bing.com` unchanged (`strict.bing.com` chase →
`ax-0007.ax-msedge.net 150.171.28.16`). Phone left on the launcher; rotation guard
`accelerometer_rotation=0 user_rotation=0`; crash buffer empty.
