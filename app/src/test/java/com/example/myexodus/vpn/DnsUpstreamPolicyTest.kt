package com.example.myexodus.vpn

import java.net.InetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DnsUpstreamPolicyTest {

    private val v4Primary = InetAddress.getByName("8.8.8.8")
    private val v6Primary = InetAddress.getByName("2001:4860:4860::8888")
    private val netV4a = InetAddress.getByName("192.168.1.1")
    private val netV4b = InetAddress.getByName("10.0.0.1")
    private val netV4c = InetAddress.getByName("10.0.0.2")
    private val netV4d = InetAddress.getByName("10.0.0.3")
    private val netV6 = InetAddress.getByName("fe80::1")
    private val sinkholeV4 = InetAddress.getByName("192.0.2.53")
    private val sinkholeV6 = InetAddress.getByName("fd00:14:14::53")
    private val cloudflareV4 = InetAddress.getByName("1.1.1.1")
    private val quad9V4 = InetAddress.getByName("9.9.9.9")
    private val cloudflareV6 = InetAddress.getByName("2606:4700:4700::1111")
    private val quad9V6 = InetAddress.getByName("2620:fe::fe")

    @Test
    fun fallbacks_areTheDocumentedPublicResolvers() {
        assertEquals(listOf(cloudflareV4, quad9V4), DnsUpstreamPolicy.FALLBACK_DNS_V4)
        assertEquals(listOf(cloudflareV6, quad9V6), DnsUpstreamPolicy.FALLBACK_DNS_V6)
    }

    @Test
    fun candidates_primaryFirstThenNetworkOfSameFamilyThenFallbacks() {
        val got = DnsUpstreamPolicy.candidates(v4Primary, listOf(netV6, netV4a, netV4b), isV6 = false, exclude = emptySet())
        assertEquals(listOf(v4Primary, netV4a, netV4b, cloudflareV4, quad9V4), got)
    }

    @Test
    fun candidates_v6QueryGetsOnlyV6Candidates() {
        val got = DnsUpstreamPolicy.candidates(v6Primary, listOf(netV4a, netV6), isV6 = true, exclude = emptySet())
        assertEquals(listOf(v6Primary, netV6, cloudflareV6, quad9V6), got)
    }

    @Test
    fun candidates_dedupesPrimaryRepeatedByNetwork() {
        val got = DnsUpstreamPolicy.candidates(v4Primary, listOf(v4Primary, netV4a), isV6 = false, exclude = emptySet())
        assertEquals(listOf(v4Primary, netV4a, cloudflareV4, quad9V4), got)
    }

    @Test
    fun candidates_excludesSinkholeResolvers() {
        // A fallback must never loop back into our own TUN resolver.
        val exclude = setOf(sinkholeV4, sinkholeV6)
        assertEquals(
            listOf(v4Primary, cloudflareV4, quad9V4),
            DnsUpstreamPolicy.candidates(v4Primary, listOf(sinkholeV4), isV6 = false, exclude = exclude),
        )
        assertEquals(
            listOf(v6Primary, cloudflareV6, quad9V6),
            DnsUpstreamPolicy.candidates(v6Primary, listOf(sinkholeV6), isV6 = true, exclude = exclude),
        )
    }

    @Test
    fun candidates_networkResolversCappedSoFallbacksStayInBudget() {
        // ADR #350: the chain is bounded (primary + 2 network + 2 fallbacks) so the public
        // fallbacks always fall inside the retry budget.
        val got = DnsUpstreamPolicy.candidates(
            v4Primary, listOf(netV4a, netV4b, netV4c, netV4d), isV6 = false, exclude = emptySet(),
        )
        assertEquals(listOf(v4Primary, netV4a, netV4b, cloudflareV4, quad9V4), got)
        assertEquals(6, DnsUpstreamPolicy.maxAttempts(got))
    }

    @Test
    fun candidates_fallbacksDedupeAgainstNetworkResolvers() {
        val got = DnsUpstreamPolicy.candidates(v4Primary, listOf(cloudflareV4), isV6 = false, exclude = emptySet())
        assertEquals(listOf(v4Primary, cloudflareV4, quad9V4), got)
        assertEquals(4, DnsUpstreamPolicy.maxAttempts(got))
    }

    @Test
    fun maxAttempts_triesEveryCandidateThenRetriesTheLast() {
        val list = listOf(v4Primary, netV4a, cloudflareV4, quad9V4)
        val attempts = DnsUpstreamPolicy.maxAttempts(list)
        assertEquals(5, attempts)
        for (i in 0 until attempts - 1) {
            assertEquals(list[i], DnsUpstreamPolicy.pick(list, i))
        }
        assertEquals(quad9V4, DnsUpstreamPolicy.pick(list, attempts - 1))
        assertEquals(1, DnsUpstreamPolicy.maxAttempts(emptyList()))
    }

    @Test
    fun pick_clampsAtTheLastCandidate() {
        // With two candidates the third attempt used to wrap back to the primary that just
        // failed to answer (ADR #339).
        val list = listOf(v4Primary, netV4a)
        assertEquals(v4Primary, DnsUpstreamPolicy.pick(list, 0))
        assertEquals(netV4a, DnsUpstreamPolicy.pick(list, 1))
        assertEquals(netV4a, DnsUpstreamPolicy.pick(list, 2))
        assertEquals(netV4a, DnsUpstreamPolicy.pick(list, 9))
        assertEquals(v4Primary, DnsUpstreamPolicy.pick(list, -1))
        assertNull(DnsUpstreamPolicy.pick(emptyList(), 0))
    }

    @Test
    fun hasGlobalV6Path_ignoresLinkLocalAndSiteLocal() {
        // The emulator hands out fec0::/64 with no v6 DNS path; counting it as one wedged
        // health at DEGRADED forever after one died AAAA query (device leg 2026-11-23).
        val siteLocal = InetAddress.getByName("fec0::5054:ff:fe12:3456")
        val linkLocal = InetAddress.getByName("fe80::5054:ff:fe12:3456")
        assertFalse(DnsUpstreamPolicy.hasGlobalV6Path(listOf(siteLocal, linkLocal)))
        assertFalse(DnsUpstreamPolicy.hasGlobalV6Path(listOf(v4Primary)))
        assertFalse(DnsUpstreamPolicy.hasGlobalV6Path(emptyList()))
        assertTrue(DnsUpstreamPolicy.hasGlobalV6Path(listOf(linkLocal, v6Primary)))
    }

    @Test
    fun acceptsAnswer_acceptsEveryEndpointTheQueryWasSentTo() {
        // ADR #356: an answer landing after the 1 s retry moved on comes from an earlier
        // candidate — still the real answer to our own query, so it must be accepted; an
        // endpoint never sent to stays rejected (spoof guard).
        val sent = setOf(v4Primary, netV4a)
        assertTrue(DnsUpstreamPolicy.acceptsAnswer(sent, v4Primary))
        assertTrue(DnsUpstreamPolicy.acceptsAnswer(sent, netV4a))
        assertFalse(DnsUpstreamPolicy.acceptsAnswer(sent, cloudflareV4))
        assertTrue(DnsUpstreamPolicy.acceptsAnswer(emptySet(), cloudflareV4))
    }

    @Test
    fun transportV6For_ridesV4WhenTheNetworkHasNoGlobalV6Path() {
        // ADR #356: a v6-addressed client query on a v4-only network has no v6 transport —
        // asserting v6 here made every such query exhaust after 4 attempts + SERVFAIL.
        assertTrue(DnsUpstreamPolicy.transportV6For(clientIsV6 = true, v6Available = true))
        assertFalse(DnsUpstreamPolicy.transportV6For(clientIsV6 = true, v6Available = false))
        assertFalse(DnsUpstreamPolicy.transportV6For(clientIsV6 = false, v6Available = true))
        assertFalse(DnsUpstreamPolicy.transportV6For(clientIsV6 = false, v6Available = false))
    }

    @Test
    fun retryDelayMs_hedgesOnlyTheFirstRetry() {
        // Owner-approved 2026-12-31: the first re-send goes out at 300 ms (attempts counts
        // the first send, so attempts=1 is the wait before retry #1), later ones at 1 s.
        assertEquals(300L, DnsUpstreamPolicy.retryDelayMs(1))
        assertEquals(300L, DnsUpstreamPolicy.retryDelayMs(0))
        assertEquals(DnsUpstreamPolicy.RETRY_INTERVAL_MS, DnsUpstreamPolicy.retryDelayMs(2))
        assertEquals(DnsUpstreamPolicy.RETRY_INTERVAL_MS, DnsUpstreamPolicy.retryDelayMs(5))
    }
}
