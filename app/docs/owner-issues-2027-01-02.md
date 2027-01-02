# Owner issues — 2027-01-02 (owner-reported)

Source: owner messages 2027-01-02 afternoon (EAT = UTC+3): "u can check my phone cause u
couldnt last time" + "also its 4 lemme know if any users auto upate kicked in" + "im on my
home wifi i never left … my routers have an issue maybe its an assumption based on how the
extender is weak u can switch it on and off and see". Investigation on the X6532 (USB serial
`12637704AA018447`; wireless adb target dead during the episode), logcat, `dumpsys
connectivity`, on-device `/proc/net/dev`, Mac ping/dig probes, Firestore REST (uid-filtered,
bounded).

| # | Reported issue | Status | Evidence | Verdict |
|---|---|---|---|---|
| 1 | Phone check + DNS dead on the phone (`ping example.com` → unknown host; wireless adb unreachable since 15:41); "is it the VPN again or the extender/router?" — "do not guess, be sure" | **ROOT-CAUSED — the extender Wi-Fi leg's DNS path, NOT the app/VPN. Recovered by owner Wi-Fi toggle 16:33:05→10; no app change needed.** | Timeline: 15:18:24 the phone roamed from the main-router leg (192.168.0.x, DNS 192.168.0.1) to the extender leg — same SSID MUSLA608, new network 269, subnet 192.168.100.16/24, gateway DNS 192.168.100.1; connected-state VALIDATED at join only (firstValidated == lastValidated = 15:18:25, never re-validated). From then until 16:33 every VPN DNS query exhausted all 5 attempts over the 4 candidates [8.8.8.8, 192.168.100.1, 1.1.1.1, 9.9.9.9] → SERVFAIL per query (`dns upstream exhausted v4 attempts=5 servfail-written=true` storm; logcat floor 16:23:36 → 16:33:21 continuous). App/VPN proven healthy during the outage: TCP through the same protected-socket path worked (`nc 1.1.1.1 443` rc=0, `nc 8.8.8.8 53` TCP rc=0); wlan0 tx moved during the storm (~15 pkt / 6 s — datagrams leaving, ~no rx back); the SAME build resolved normally on the main-router leg that morning (12:50–13:01 leg; same app, same phone, different network). Extender-side: my Mac on the main subnet (192.168.0.104) `dig @192.168.100.1 example.com` → NOERROR with answers — the extender DNS answers the main-subnet side but answered nothing from the phone on its own leg; the phone did not even answer ping from the Mac. Recovery: Wi-Fi off 16:33:05 → on 16:33:10 → network 270, IP 192.168.0.106 (main-router leg), DNS 192.168.0.1; v103 `dns upstream sockets rebound trigger=network` 16:33:21.153; storm stopped; `MARKER: vpn-state ACTIVE` 16:33:51; `ping example.com` + `google.com` resolve; wireless adb restored at 192.168.0.106:5555. | **Verdict: root cause = the extender leg's DNS path (DHCP-given gateway DNS 192.168.100.1 answered nothing from the phone) — network-side, not the app. The extender-internal mechanism (dead DNS proxy vs UDP/53 filtering on its NAT leg) is not verifiable from the phone. No app defect found; no app fix is possible for a dead upstream — v103 behaved correctly on both sides (fast SERVFAIL per query; self-heal on network change). Fix = Wi-Fi toggle (owner action); recurrence while the phone roams onto the extender leg until the extender is restarted/fixed. Retract the earlier "phone left the home network" wording — the phone never left home; it roamed to the extender AP leg.** |
| 2 | "its 4 lemme know if any users auto upate kicked in" | **ANSWERED — no user's auto-download kicked in by 16:00.** | Telemetry: no new uploads since 15:19:48. `push_installations` at ~16:26: Alpha still 1.1.96 (updated 13:20:25Z → refreshed 16:20:25 EAT), Ceo Arsene 1.1.101 (installed 14:17:28, refresh 16:22:07 EAT). Alpha's check ran 14:11:36 → `seq:76_OFFER_ver:103`, no `download_verified` followed (auto-download switch default OFF — download only starts with the opt-in ON; install always a user tap). | **Verdict: none — consistent with the 10:17 answer (auto-download needs the per-device switch ON; Alpha's is off; Arsene already installed at 14:17).** |

## Notes
- New users check same day: none — 28 users total, newest profile 2026-12-11.
- Periodic health checks were stopped earlier the same day on owner order (cron deleted); no
  scheduled checks are armed.
- Next-session: nothing to fix in the app from this episode. Optional (not requested, not
  built): a "Wi-Fi DNS not responding — toggle Wi-Fi" hint when the whole candidate chain
  including the gateway is dead.
