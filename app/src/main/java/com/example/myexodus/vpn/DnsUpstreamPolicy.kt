package com.example.myexodus.vpn

import java.net.Inet6Address
import java.net.InetAddress

/**
 * Upstream DNS selection and bounded-retry policy (ADR #318, ADR #350). A hardcoded resolver
 * list is a single point of failure: networks that block or intercept 8.8.8.8 (public-Wi-Fi
 * portals, carrier filters) broke all resolution. Queries try the hardcoded primary first,
 * then the current network's own resolvers, then independent public fallbacks, with a fast
 * first retry ([FIRST_RETRY_HEDGE_MS]) and one attempt per second after that, and fail with
 * SERVFAIL once the whole chain is spent instead of hanging.
 *
 * Blocked names are answered locally before this policy is consulted, so fallback queries
 * only ever carry names the user is allowed to resolve.
 */
object DnsUpstreamPolicy {

    /** One retransmission per second per upstream candidate. */
    const val RETRY_INTERVAL_MS = 1_000L

    /**
     * Hedge for the first retry (owner-approved 2026-12-31): on a slow Wi-Fi path the primary's
     * answer often lands after the 1 s window, so the first re-send goes out early instead of
     * waiting the full interval; late answers are still accepted ([acceptsAnswer]).
     */
    const val FIRST_RETRY_HEDGE_MS = 300L

    /** Delay before the next retry, given the sends so far ([attempts] counts the first send). */
    fun retryDelayMs(attempts: Int): Long =
        if (attempts <= 1) FIRST_RETRY_HEDGE_MS else RETRY_INTERVAL_MS

    /** Public fallbacks after the primary and network resolvers (ADR #350). */
    val FALLBACK_DNS_V4: List<InetAddress> =
        listOf("1.1.1.1", "9.9.9.9").map(InetAddress::getByName) // NOSONAR: documented public resolvers
    val FALLBACK_DNS_V6: List<InetAddress> =
        listOf("2606:4700:4700::1111", "2620:fe::fe").map(InetAddress::getByName) // NOSONAR: documented public resolvers

    /** Network-sourced resolvers kept per query; bounds the chain so the fallbacks at the
     *  tail always fall inside the retry budget. */
    const val MAX_NETWORK_RESOLVERS = 2

    /**
     * Family-matched, primary-first, deduplicated candidate list: primary, up to
     * [MAX_NETWORK_RESOLVERS] of [networkDns] (the active non-VPN network's resolver set),
     * then the public fallbacks. [exclude] drops the sinkhole's own advertised resolvers so a
     * fallback query can never be forwarded back into the TUN.
     */
    fun candidates(
        primary: InetAddress,
        networkDns: List<InetAddress>,
        isV6: Boolean,
        exclude: Set<InetAddress>,
    ): List<InetAddress> {
        val out = LinkedHashSet<InetAddress>()
        fun accept(address: InetAddress): Boolean =
            (address is Inet6Address) == isV6 && address !in exclude && out.add(address)
        accept(primary)
        var network = 0
        for (address in networkDns) {
            if (network >= MAX_NETWORK_RESOLVERS) break
            if (accept(address)) network++
        }
        for (address in if (isV6) FALLBACK_DNS_V6 else FALLBACK_DNS_V4) accept(address)
        return out.toList()
    }

    /**
     * Sends per query before SERVFAIL: every candidate once, plus one retry of the last
     * candidate (ADR #350 — the fixed 3-send budget never reached a fallback on networks
     * whose resolver list was longer than two).
     */
    fun maxAttempts(candidates: List<InetAddress>): Int = candidates.size + 1

    /**
     * Candidates in order, clamped at the last: attempt 0 -> primary, attempt 1 -> first
     * fallback, later attempts stay on the last candidate instead of wrapping back to a
     * primary that already failed to answer (ADR #339).
     */
    fun pick(candidates: List<InetAddress>, attempt: Int): InetAddress? =
        if (candidates.isEmpty()) null else candidates[attempt.coerceIn(0, candidates.lastIndex)]

    /**
     * A dead v6 upstream is only a real outage when the network can actually route v6 across
     * the internet. Link-local (fe80::/10) and site-local (fec0::/10) addresses do not: the
     * emulator and some LANs hand them out with no v6 DNS path at all, and treating them as
     * one wedges health at DEGRADED forever after a single died AAAA query.
     */
    fun hasGlobalV6Path(addresses: List<InetAddress>): Boolean = addresses.any {
        it is Inet6Address && !it.isLinkLocalAddress && !it.isSiteLocalAddress
    }

    /**
     * ADR #356 §4.7: the accepted answer sources are every endpoint the query was sent to,
     * not just the latest one — an answer that lands after the 1 s retry moved to the next
     * candidate is still the answer to our own query. Empty means no send was recorded yet
     * (send/record race); the question match alone guards the entry then.
     */
    fun acceptsAnswer(sentTo: Set<InetAddress>, from: InetAddress): Boolean =
        sentTo.isEmpty() || from in sentTo

    /**
     * ADR #356: the upstream transport family. A v6 client query only has a v6 transport when
     * the network routes v6 ([hasGlobalV6Path]); on a v4-only network it rides the v4 socket.
     * The reply family is decided by the saved client addresses, not the transport.
     */
    fun transportV6For(clientIsV6: Boolean, v6Available: Boolean): Boolean =
        clientIsV6 && v6Available
}
