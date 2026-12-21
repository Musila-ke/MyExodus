package com.example.myexodus.contentprotection

import com.example.myexodus.vpn.DnsMessages
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

/** Content-level plan §4.1 B / §8.3 / §17.8: synthesized SafeSearch replies per mapped query. */
class NetworkSafeSearchControllerTest {

    private fun query(name: String, qtype: Int, id: Int = 0x1234): Pair<DnsMessages.Query, ByteArray> {
        val packet = DnsMessages.buildQuery(name, id, qtype)
        return DnsMessages.parseQuery(packet, 0)!! to packet
    }

    private fun answer(name: String, qtype: Int, enabled: Boolean = true, id: Int = 0x1234): ByteArray? {
        val (query, packet) = query(name, qtype, id)
        return NetworkSafeSearchController.answer(query, packet, 0, enabled)
    }

    @Test
    fun mappedCnameQueryAnswersWithCnameToCanonicalTarget() {
        val reply = answer("www.google.com", NetworkSafeSearchController.QTYPE_CNAME)!!
        assertTrue(DnsMessages.isReply(reply, 0))
        assertEquals(0, DnsMessages.rcode(reply, 0))
        assertEquals(1, DnsMessages.answerCount(reply, 0))
        assertTrue(DnsMessages.matchesResponse(reply, "www.google.com", 5, 1))
        val (query, _) = query("www.google.com", 5)
        val (target, next) = DnsMessages.readName(reply, query.questionEnd + 12)!!
        assertEquals("forcesafesearch.google.com", target)
        assertEquals(reply.size, next)
        assertEquals(5, readShortAt(reply, query.questionEnd + 2)) // TYPE CNAME
        assertEquals(60, readIntAt(reply, query.questionEnd + 6)) // TTL ≤ 60
    }

    @Test
    fun mappedCnameQueriesAnswerWithCnameForEveryEntry() {
        for (entry in SafeSearchManifest.entries) {
            val reply = answer(entry.qname, NetworkSafeSearchController.QTYPE_CNAME)
            assertNotNull("${entry.qname} CNAME must be answered", reply)
            assertEquals(1, DnsMessages.answerCount(reply!!, 0))
            assertEquals(5, readShortAt(reply, query(entry.qname, 5).first.questionEnd + 2))
            val (target, _) = DnsMessages.readName(reply, query(entry.qname, 5).first.questionEnd + 12)!!
            assertEquals(entry.canonicalTarget, target)
            assertTrue(DnsMessages.matchesResponse(reply, entry.qname, 5, 1))
        }
    }

    @Test
    fun mappedAAndAaaaQueriesAreChasedNotAnswered() {
        for (qtype in listOf(NetworkSafeSearchController.QTYPE_A, NetworkSafeSearchController.QTYPE_AAAA)) {
            for (entry in SafeSearchManifest.entries) {
                val (query, packet) = query(entry.qname, qtype)
                assertNull("${entry.qname} qtype=$qtype must not be answered with a bare CNAME",
                    NetworkSafeSearchController.answer(query, packet, 0, true))
                assertEquals(entry.canonicalTarget,
                    NetworkSafeSearchController.chaseMapping(query, true)?.canonicalTarget)
                assertNull(NetworkSafeSearchController.chaseMapping(query, false))
            }
        }
    }

    @Test
    fun mappedSvcbAndHttpsQueriesAnswerNoData() {
        for (qtype in listOf(NetworkSafeSearchController.QTYPE_SVCB, NetworkSafeSearchController.QTYPE_HTTPS)) {
            for (entry in SafeSearchManifest.entries) {
                val reply = answer(entry.qname, qtype)
                assertNotNull("${entry.qname} qtype=$qtype must be NODATA", reply)
                assertEquals(0, DnsMessages.rcode(reply!!, 0))
                assertEquals(0, DnsMessages.answerCount(reply, 0)) // NODATA: no address hints
                assertEquals(1, readShortAt(reply, 8)) // NSCOUNT = 1 negative-cache SOA
                assertTrue(DnsMessages.matchesResponse(reply, entry.qname, qtype, 1))
                val questionEnd = query(entry.qname, qtype).first.questionEnd
                assertEquals(60, readIntAt(reply, questionEnd + 6)) // SOA TTL ≤ 60
                assertEquals(60, readIntAt(reply, questionEnd + 12 + 18)) // SOA MINIMUM
            }
        }
    }

    @Test
    fun disabledLeavesEveryMappedQueryUnchanged() {
        for (entry in SafeSearchManifest.entries) {
            for (qtype in listOf(1, 28, 5, 64, 65)) {
                val (query, packet) = query(entry.qname, qtype)
                assertNull(answer(entry.qname, qtype, enabled = false))
                assertNull(NetworkSafeSearchController.chaseMapping(query, false))
            }
        }
    }

    @Test
    fun unmappedAndExcludedNamesAreLeftToTheExistingResolver() {
        val shared = listOf(
            "google.com", "bing.com", "m.bing.com", "duckduckgo.com.evil.net",
            "sub.www.google.com", "encrypted-tbn0.gstatic.com", "media.tenor.com",
            "media.giphy.com", "example.com",
        ) + SafeSearchManifest.excludedNames
        for (name in shared) {
            for (qtype in listOf(1, 28, 5, 64, 65)) {
                val (query, _) = query(name, qtype)
                assertNull("$name qtype=$qtype must stay unmapped", answer(name, qtype))
                assertNull(NetworkSafeSearchController.chaseMapping(query, true))
            }
        }
    }

    @Test
    fun mappedNameWithOtherQueryTypesIsLeftUnchanged() {
        for (qtype in listOf(2, 6, 12, 15, 16, 33, 255)) { // NS, SOA, PTR, MX, TXT, SRV, ANY
            val (query, _) = query("www.google.com", qtype)
            assertNull("qtype=$qtype must not be synthesized", answer("www.google.com", qtype))
            assertNull(NetworkSafeSearchController.chaseMapping(query, true))
        }
    }

    @Test
    fun nonInClassIsLeftUnchanged() {
        for (qtype in listOf(1, 5, 65)) {
            val packet = DnsMessages.buildQuery("www.google.com", 0x77, qtype)
            val parsed = DnsMessages.parseQuery(packet, 0)!!
            packet[parsed.questionEnd - 1] = 3 // QCLASS = CH
            val query = DnsMessages.parseQuery(packet, 0)!!
            assertEquals(3, query.qclass)
            assertNull(NetworkSafeSearchController.answer(query, packet, 0, true))
            assertNull(NetworkSafeSearchController.chaseMapping(query, true))
        }
    }

    @Test
    fun lookupIsCaseInsensitiveAndTrailingDotTolerant() {
        val (q1, p1) = query("WWW.GoOgLe.CoM", 5)
        val r1 = NetworkSafeSearchController.answer(q1, p1, 0, true)
        assertNotNull(r1)
        val (t1, _) = DnsMessages.readName(r1!!, q1.questionEnd + 12)!!
        assertEquals("forcesafesearch.google.com", t1)

        val (q2, p2) = query("www.bing.com", 1)
        val dotted = q2.copy(qname = "www.bing.com.")
        assertEquals("strict.bing.com", NetworkSafeSearchController.chaseMapping(dotted, true)?.canonicalTarget)
        val r2 = NetworkSafeSearchController.answer(q2.copy(qtype = 5, qname = "www.bing.com."), p2, 0, true)
        assertNotNull(r2)
        val (t2, _) = DnsMessages.readName(r2!!, q2.questionEnd + 12)!!
        assertEquals("strict.bing.com", t2)
    }

    @Test
    fun preservesPacketOffsetAndEdnsDoBit() {
        val base = withEdns(DnsMessages.buildQuery("www.youtube.com", 0x55, 65), doBit = true)
        val packet = ByteArray(8) + base
        val query = DnsMessages.parseQuery(packet, 8)!!
        val reply = NetworkSafeSearchController.answer(query, packet, 8, true)!!
        assertEquals(0x55, readShortAt(reply, 0))
        assertTrue(DnsMessages.isReply(reply, 0))
        assertEquals(0, DnsMessages.answerCount(reply, 0)) // HTTPS → NODATA
        assertEquals(1, readShortAt(reply, 10)) // OPT echoed
        val questionLen = query.questionEnd - 8 - 12
        val opt = 12 + questionLen + 12 + 22
        assertEquals(41, readShortAt(reply, opt + 1))
        assertEquals(0x8000, readIntAt(reply, opt + 5)) // DO preserved
        assertEquals(opt + 11, reply.size)
    }

    @Test
    fun everyManifestProviderHasDistinctMappingTokens() {
        val providers = SafeSearchManifest.entries.map { it.provider }.toSet()
        assertTrue(providers.isNotEmpty())
        for (provider in providers) {
            assertTrue("$provider is a ledger-safe token", provider.matches(Regex("[a-z0-9_]+")))
        }
    }

    @Test
    fun youtubeRestrictedOffLeavesYoutubeHostnamesUnchanged() {
        val youtube = SafeSearchManifest.entries.filter {
            it.provider == SafeSearchManifest.PROVIDER_YOUTUBE_STRICT
        }
        assertEquals(5, youtube.size)
        for (entry in youtube) {
            for (qtype in listOf(1, 28, 5, 64, 65)) {
                val (query, packet) = query(entry.qname, qtype)
                assertNull(
                    "${entry.qname} qtype=$qtype must be unanswered when YouTube is off",
                    NetworkSafeSearchController.answer(query, packet, 0, true, youtubeRestricted = false),
                )
                assertNull(NetworkSafeSearchController.chaseMapping(query, true, youtubeRestricted = false))
            }
        }
    }

    @Test
    fun youtubeRestrictedOffKeepsOtherProvidersMapped() {
        val others = SafeSearchManifest.entries.filter {
            it.provider != SafeSearchManifest.PROVIDER_YOUTUBE_STRICT
        }
        assertTrue(others.isNotEmpty())
        for (entry in others) {
            val (q, p) = query(entry.qname, 5)
            val reply = NetworkSafeSearchController.answer(q, p, 0, true, youtubeRestricted = false)
            assertNotNull("${entry.qname} CNAME must stay answered", reply)
            val (target, _) = DnsMessages.readName(reply!!, q.questionEnd + 12)!!
            assertEquals(entry.canonicalTarget, target)
            for (qtype in listOf(1, 28)) {
                val (qa, pa) = query(entry.qname, qtype)
                assertEquals(
                    entry.canonicalTarget,
                    NetworkSafeSearchController.chaseMapping(qa, true, youtubeRestricted = false)?.canonicalTarget,
                )
                assertNull(
                    "${entry.qname} qtype=$qtype must not be answered with a bare CNAME",
                    NetworkSafeSearchController.answer(qa, pa, 0, true, youtubeRestricted = false),
                )
            }
        }
    }

    @Test
    fun youtubeRestrictedOnStillRequiresTheAdultGate() {
        val (q, p) = query("www.youtube.com", 5)
        assertNotNull(NetworkSafeSearchController.answer(q, p, 0, true, youtubeRestricted = true))
        assertNull(NetworkSafeSearchController.answer(q, p, 0, false, youtubeRestricted = true))
        val (qa, _) = query("www.youtube.com", 1)
        assertNotNull(NetworkSafeSearchController.chaseMapping(qa, true, youtubeRestricted = true))
        assertNull(NetworkSafeSearchController.chaseMapping(qa, false, youtubeRestricted = true))
    }

    private fun withEdns(base: ByteArray, doBit: Boolean): ByteArray {
        val buf = ByteBuffer.allocate(base.size + 11)
        buf.put(base, 0, base.size)
        buf.putShort(10, 1)
        buf.put(0)
        buf.putShort(41)
        buf.putShort(1232)
        buf.putInt(if (doBit) 0x8000 else 0)
        buf.putShort(0)
        return buf.array()
    }

    private fun readShortAt(packet: ByteArray, offset: Int): Int =
        ((packet[offset].toInt() and 0xFF) shl 8) or (packet[offset + 1].toInt() and 0xFF)

    private fun readIntAt(packet: ByteArray, offset: Int): Int =
        (readShortAt(packet, offset) shl 16) or readShortAt(packet, offset + 2)
}
