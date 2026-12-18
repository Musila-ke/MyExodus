package com.example.myexodus.vpn

/**
 * Recovery hysteresis for one family's upstream-down health flag (ADR #339).
 *
 * Before this, the next answered query cleared the flag, so a half-working upstream — some
 * queries answered, some exhausted — flipped the flag per query and wrote a
 * `dns_upstream_exhausted` ledger row per flip (the 2026-12-18 VPN reports were almost all
 * such rows). The hold keeps the flag down until [holdMs] pass with no exhaustion: an answer
 * arms it, an exhaustion resets it, and only a full clean window clears the flag.
 */
class UpstreamRecoveryHold(private val holdMs: Long) {

    private var armedAtMs = -1L

    /** A validated answer arrived on this family while its flag is down. Idempotent. */
    @Synchronized
    fun onAnswer(nowMs: Long) {
        if (armedAtMs < 0L) armedAtMs = nowMs
    }

    /** An exhaustion on this family happened: the clean streak restarts. */
    @Synchronized
    fun onExhaustion() {
        armedAtMs = -1L
    }

    /** True once the full window elapsed since the first answer; consumes the arm. */
    @Synchronized
    fun recovered(nowMs: Long): Boolean {
        val armed = armedAtMs
        if (armed < 0L || nowMs - armed < holdMs) return false
        armedAtMs = -1L
        return true
    }

    @Synchronized
    fun reset() {
        armedAtMs = -1L
    }
}
