package com.example.myexodus.contentprotection

import com.example.myexodus.vpn.DnsMessages

/**
 * Content-level plan §4.1 B / §8.3: SafeSearch DNS mapping for one parsed query.
 * Exact-QNAME manifest lookup (no suffix matching); the canonical target is never pinned to
 * an IP — the client resolves it through the normal upstream path. Null means the existing
 * resolver handles the query unchanged.
 */
object NetworkSafeSearchController {

    const val QTYPE_A = 1
    const val QTYPE_CNAME = 5
    const val QTYPE_AAAA = 28
    const val QTYPE_SVCB = 64
    const val QTYPE_HTTPS = 65

    private const val QCLASS_IN = 1

    /**
     * Mapping that needs an upstream chase while the Adult content opt-in is [enabled]:
     * A/AAAA queries cannot be answered with a bare CNAME — Bionic's getaddrinfo does not
     * follow a CNAME-only reply — so the caller resolves the canonical target first and
     * composes CNAME + relayed answers (never a pinned address). Owner directive 2026-12-21:
     * the YouTube Strict entries also need [youtubeRestricted] (default on).
     */
    fun chaseMapping(
        query: DnsMessages.Query,
        enabled: Boolean,
        youtubeRestricted: Boolean = true,
    ): SafeSearchMapping? {
        if (!enabled || query.qclass != QCLASS_IN) return null
        if (query.qtype != QTYPE_A && query.qtype != QTYPE_AAAA) return null
        return lookupEnabled(query.qname, youtubeRestricted)
    }

    /**
     * Synthesized reply that needs no chase while the Adult content opt-in is [enabled]:
     * CNAME query → CNAME to the manifest canonical target; SVCB(64)/HTTPS(65) → NODATA so
     * address hints cannot bypass the mapping. Other QTYPEs (A/AAAA go through [chaseMapping])
     * and non-IN classes stay unchanged. YouTube Strict entries also follow [youtubeRestricted].
     */
    fun answer(
        query: DnsMessages.Query,
        packet: ByteArray,
        offset: Int,
        enabled: Boolean,
        youtubeRestricted: Boolean = true,
    ): ByteArray? {
        if (!enabled || query.qclass != QCLASS_IN) return null
        val mapping = lookupEnabled(query.qname, youtubeRestricted) ?: return null
        return when (query.qtype) {
            QTYPE_CNAME -> DnsMessages.buildCname(query, packet, offset, mapping.canonicalTarget)
            QTYPE_SVCB, QTYPE_HTTPS -> DnsMessages.buildNoData(query, packet, offset)
            else -> null
        }
    }

    /** Owner directive 2026-12-21: the YouTube Strict provider is its own default-on switch. */
    private fun lookupEnabled(qname: String, youtubeRestricted: Boolean): SafeSearchMapping? {
        val mapping = SafeSearchManifest.lookup(qname) ?: return null
        if (!youtubeRestricted && mapping.provider == SafeSearchManifest.PROVIDER_YOUTUBE_STRICT) {
            return null
        }
        return mapping
    }
}
