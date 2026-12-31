package com.example.myexodus.vpn

/**
 * Degraded-entry debounce for one DNS family's upstream-down flag (owner-approved 2026-12-31).
 *
 * A single exhaustion — one query that missed its retry windows while the phone's Wi-Fi path
 * hiccupped — flipped the family flag and the whole device to DEGRADED (partner notification;
 * 2026-12-30 owner report). The flag rises only after [threshold] consecutive exhaustions
 * with no accepted answer in between: a working upstream answers something between two real
 * outages, a dead one burns queries back to back.
 */
class UpstreamExhaustionGate(private val threshold: Int = DEFAULT_THRESHOLD) {

    private var streak = 0

    /** An exhaustion on this family happened; true once the streak reaches [threshold]. */
    @Synchronized
    fun onExhaustion(): Boolean {
        if (streak < threshold) streak++
        return streak >= threshold
    }

    /** A validated answer arrived on this family: the exhaustion streak restarts. */
    @Synchronized
    fun onAnswer() {
        streak = 0
    }

    @Synchronized
    fun reset() {
        streak = 0
    }

    companion object {
        const val DEFAULT_THRESHOLD = 2
    }
}
