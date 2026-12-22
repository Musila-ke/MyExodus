package com.example.myexodus.vpn

/**
 * Engine health classification (plan §8.4): "do not conflate 'VPN interface up' with
 * 'filtering functioning' — check both independently before reporting ACTIVE". All inputs
 * are independent signals; the classifier is pure so the mapping is unit-testable.
 *
 * State mapping:
 *  - FAILED  — hard setup failure (TUN, DNS socket bind). The engine cannot run at all.
 *  - DEGRADED — the engine runs (VPN up, user keeps connectivity) but filtering is
 *    known-incomplete: policy failed to load (FAILED_POLICY_LOAD), a DNS receive loop died
 *    (DNS_LOOP_DOWN), every upstream candidate went unanswered for a query
 *    (DNS_UPSTREAM_UNREACHABLE — resolution is broken even though tunnel and loops are up),
 *    or a strict Private DNS hostname is active and its DoT traffic bypasses the sinkhole
 *    (PRIVATE_DNS_ACTIVE — the plan §6/§8.4 gap, disclosed rather than silently under-delivered).
 *  - ACTIVE — TUN up AND both DNS loops alive AND policy loaded AND an upstream answering AND
 *    no disclosed bypass.
 */
object EngineHealth {
    const val FAILED_TUN_SETUP = "FAILED_TUN_SETUP"
    const val FAILED_DNS_BIND = "FAILED_DNS_BIND"
    const val FAILED_POLICY_LOAD = "FAILED_POLICY_LOAD"
    const val DNS_LOOP_DOWN = "DNS_LOOP_DOWN"
    const val DNS_UPSTREAM_UNREACHABLE = "DNS_UPSTREAM_UNREACHABLE"
    const val PRIVATE_DNS_ACTIVE = "PRIVATE_DNS_ACTIVE"

    /**
     * Strict mode only (a configured hostname): ADR #348. Device-proven on X6532 2026-12-22:
     * opportunistic ("Automatic") modes left the sinkhole mapping in force (fresh hostnames
     * still mapped to their SafeSearch targets); only a hostname specifier bypassed it
     * completely. Matches FR-04/D-34/§8.8, all of which treat opportunistic as non-strict.
     * API < 28 reports "unsupported(<28)", not strict.
     */
    fun strictPrivateDns(mode: String?): Boolean = mode == "hostname"

    /** Higher priority first: a hard failure beats a disclosed gap beats all-good. */
    fun decide(
        tunUp: Boolean,
        dnsLoopsAlive: Boolean,
        policyLoaded: Boolean,
        upstreamHealthy: Boolean,
        privateDnsActive: Boolean,
    ): Pair<VpnEngineState, String> = when {
        !tunUp -> VpnEngineState.FAILED to FAILED_TUN_SETUP
        !policyLoaded -> VpnEngineState.DEGRADED to FAILED_POLICY_LOAD
        !dnsLoopsAlive -> VpnEngineState.DEGRADED to DNS_LOOP_DOWN
        !upstreamHealthy -> VpnEngineState.DEGRADED to DNS_UPSTREAM_UNREACHABLE
        privateDnsActive -> VpnEngineState.DEGRADED to PRIVATE_DNS_ACTIVE
        else -> VpnEngineState.ACTIVE to ""
    }
}
