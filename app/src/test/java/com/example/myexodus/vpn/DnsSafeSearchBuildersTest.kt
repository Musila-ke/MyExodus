package com.example.myexodus.vpn

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

/** Plan §8.3 synthetic CNAME and SVCB/HTTPS NODATA reply builders. */
class DnsSafeSearchBuildersTest {

    @Test
    fun buildCname_answersWithCnameToTheCanonicalTarget() {
        val packet = DnsMessages.buildQuery("www.google.com", 0x4242, qtype = 1)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val reply = DnsMessages.buildCname(query, packet, 0, "forcesafesearch.google.com")

        assertTrue(DnsMessages.isReply(reply, 0))
        assertEquals(0x4242, readShortAt(reply, 0))
        assertEquals(0, DnsMessages.rcode(reply, 0))
        assertEquals(1, readShortAt(reply, 4)) // QDCOUNT
        assertEquals(1, readShortAt(reply, 6)) // ANCOUNT
        assertEquals(0, readShortAt(reply, 8)) // NSCOUNT
        assertEquals(0, readShortAt(reply, 10)) // ARCOUNT
        assertTrue(
            "question must be echoed verbatim",
            packet.copyOfRange(12, query.questionEnd).contentEquals(reply.copyOfRange(12, query.questionEnd)),
        )
        assertEquals(0xC00C, readShortAt(reply, query.questionEnd)) // owner = question name
        assertEquals(5, readShortAt(reply, query.questionEnd + 2)) // TYPE CNAME
        assertEquals(1, readShortAt(reply, query.questionEnd + 4)) // CLASS IN
        assertEquals(DnsMessages.MAX_SYNTHETIC_TTL_SECONDS, readIntAt(reply, query.questionEnd + 6))
        val rdlen = readShortAt(reply, query.questionEnd + 10)
        val rdata = query.questionEnd + 12
        assertEquals(reply.size, rdata + rdlen) // no trailing bytes, message well-formed
        val (target, next) = DnsMessages.readName(reply, rdata)!!
        assertEquals("forcesafesearch.google.com", target)
        assertEquals(reply.size, next)
        assertTrue(DnsMessages.matchesResponse(reply, "www.google.com", 1, 1))
    }

    @Test
    fun buildCname_preservesTypeAaaaAndCnameQuestions() {
        for (qtype in listOf(1, 28, 5)) {
            val packet = DnsMessages.buildQuery("www.bing.com", 7, qtype)
            val query = DnsMessages.parseQuery(packet, 0)!!
            val reply = DnsMessages.buildCname(query, packet, 0, "strict.bing.com")
            val (_, next) = DnsMessages.readName(reply, 12)!!
            assertEquals("question QTYPE preserved", qtype, readShortAt(reply, next))
            assertEquals(1, readShortAt(reply, 6)) // ANCOUNT
        }
    }

    @Test
    fun buildCname_clampsTtlToSixtySeconds() {
        val packet = DnsMessages.buildQuery("www.bing.com", 3)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val over = DnsMessages.buildCname(query, packet, 0, "strict.bing.com", ttlSeconds = 300)
        assertEquals(60, readIntAt(over, query.questionEnd + 6))
        val short = DnsMessages.buildCname(query, packet, 0, "strict.bing.com", ttlSeconds = 5)
        assertEquals(5, readIntAt(short, query.questionEnd + 6))
        val negative = DnsMessages.buildCname(query, packet, 0, "strict.bing.com", ttlSeconds = -1)
        assertEquals(0, readIntAt(negative, query.questionEnd + 6))
    }

    @Test
    fun buildCname_echoesEdnsOptWithDoBit() {
        val packet = withEdns(DnsMessages.buildQuery("www.google.com", 9), doBit = true)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val reply = DnsMessages.buildCname(query, packet, 0, "forcesafesearch.google.com")
        assertEquals(1, readShortAt(reply, 10)) // ARCOUNT = 1 (OPT)
        val rdlen = readShortAt(reply, query.questionEnd + 10)
        val opt = query.questionEnd + 12 + rdlen
        assertEquals(0, reply[opt].toInt() and 0xFF) // root name
        assertEquals(41, readShortAt(reply, opt + 1)) // OPT
        assertEquals(1232, readShortAt(reply, opt + 3))
        assertEquals(0x8000, readIntAt(reply, opt + 5)) // DO preserved
        assertEquals(0, readShortAt(reply, opt + 9)) // RDLENGTH
        assertEquals(opt + 11, reply.size)

        val noDo = withEdns(DnsMessages.buildQuery("www.google.com", 9), doBit = false)
        val noDoQuery = DnsMessages.parseQuery(noDo, 0)!!
        val noDoReply = DnsMessages.buildCname(noDoQuery, noDo, 0, "forcesafesearch.google.com")
        val noDoRdlen = readShortAt(noDoReply, noDoQuery.questionEnd + 10)
        val noDoOpt = noDoQuery.questionEnd + 12 + noDoRdlen
        assertEquals(0, readIntAt(noDoReply, noDoOpt + 5))
    }

    @Test
    fun buildCname_respectsPacketOffset() {
        val base = DnsMessages.buildQuery("www.bing.com", 0x55, 1)
        val packet = ByteArray(8) + base
        val query = DnsMessages.parseQuery(packet, 8)!!
        val reply = DnsMessages.buildCname(query, packet, 8, "strict.bing.com")
        assertEquals(0x55, readShortAt(reply, 0))
        assertTrue(
            base.copyOfRange(12, base.size).contentEquals(reply.copyOfRange(12, query.questionEnd - 8)),
        )
        val answer = query.questionEnd - 8
        assertEquals(5, readShortAt(reply, answer + 2))
        val (target, next) = DnsMessages.readName(reply, answer + 12)!!
        assertEquals("strict.bing.com", target)
        assertEquals(reply.size, next)
    }

    @Test
    fun buildCname_rejectsUnencodableTargets() {
        val packet = DnsMessages.buildQuery("www.google.com", 1)
        val query = DnsMessages.parseQuery(packet, 0)!!
        for (bad in listOf("", "a..b", "a".repeat(64) + ".com", "exämple.com", "a.".repeat(130) + "com")) {
            val rejected = try {
                DnsMessages.buildCname(query, packet, 0, bad)
                false
            } catch (e: IllegalArgumentException) {
                true
            }
            assertTrue("must reject '$bad'", rejected)
        }
    }

    @Test
    fun buildNoData_answersZeroWithNegativeCacheSoa() {
        for (qtype in listOf(64, 65)) {
            val packet = DnsMessages.buildQuery("www.youtube.com", 0x7777, qtype)
            val query = DnsMessages.parseQuery(packet, 0)!!
            val reply = DnsMessages.buildNoData(query, packet, 0)

            assertTrue(DnsMessages.isReply(reply, 0))
            assertEquals(0x7777, readShortAt(reply, 0))
            assertEquals(0, DnsMessages.rcode(reply, 0))
            assertEquals(1, readShortAt(reply, 4)) // QD
            assertEquals(0, readShortAt(reply, 6)) // AN — NODATA
            assertEquals(1, readShortAt(reply, 8)) // NS — SOA
            assertEquals(0, readShortAt(reply, 10)) // AR
            assertTrue(
                packet.copyOfRange(12, query.questionEnd).contentEquals(reply.copyOfRange(12, query.questionEnd)),
            )
            val (_, next) = DnsMessages.readName(reply, 12)!!
            assertEquals("question QTYPE preserved", qtype, readShortAt(reply, next))
            val ns = query.questionEnd
            assertEquals(0xC00C, readShortAt(reply, ns)) // owner = question name
            assertEquals(6, readShortAt(reply, ns + 2)) // SOA
            assertEquals(1, readShortAt(reply, ns + 4)) // IN
            assertEquals(60, readIntAt(reply, ns + 6)) // TTL
            val rdlen = readShortAt(reply, ns + 10)
            assertEquals(22, rdlen)
            val rdata = ns + 12
            assertEquals(0, reply[rdata].toInt()) // MNAME root
            assertEquals(0, reply[rdata + 1].toInt()) // RNAME root
            assertEquals(60, readIntAt(reply, rdata + 18)) // MINIMUM
            assertEquals(reply.size, rdata + 22)
            assertTrue(DnsMessages.matchesResponse(reply, "www.youtube.com", qtype, 1))
        }
    }

    @Test
    fun buildNoData_clampsTtlAndMinimum() {
        val packet = DnsMessages.buildQuery("www.youtube.com", 4, 65)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val over = DnsMessages.buildNoData(query, packet, 0, ttlSeconds = 600)
        assertEquals(60, readIntAt(over, query.questionEnd + 6))
        assertEquals(60, readIntAt(over, query.questionEnd + 12 + 18))
        val zero = DnsMessages.buildNoData(query, packet, 0, ttlSeconds = 0)
        assertEquals(0, readIntAt(zero, query.questionEnd + 6))
        assertEquals(0, readIntAt(zero, query.questionEnd + 12 + 18))
    }

    @Test
    fun buildNoData_echoesEdnsOptWithDoBit() {
        val packet = withEdns(DnsMessages.buildQuery("www.youtube.com", 11, 65), doBit = true)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val reply = DnsMessages.buildNoData(query, packet, 0)
        assertEquals(1, readShortAt(reply, 10)) // ARCOUNT
        val opt = query.questionEnd + 12 + 22
        assertEquals(41, readShortAt(reply, opt + 1))
        assertEquals(0x8000, readIntAt(reply, opt + 5))
        assertEquals(opt + 11, reply.size)
    }

    @Test
    fun buildCname_echoesMixedCaseQuestionVerbatimAndMirrorsNonInClass() {
        val packet = DnsMessages.buildQuery("WwW.GoOgLe.CoM", 0x1234, 1)
        val parsed = DnsMessages.parseQuery(packet, 0)!!
        packet[parsed.questionEnd - 1] = 3 // QCLASS = CH, patched before parsing
        val query = DnsMessages.parseQuery(packet, 0)!!
        val reply = DnsMessages.buildCname(query, packet, 0, "forcesafesearch.google.com")
        assertTrue(
            packet.copyOfRange(12, query.questionEnd).contentEquals(reply.copyOfRange(12, query.questionEnd)),
        )
        assertEquals(3, readShortAt(reply, query.questionEnd + 4)) // RR class mirrors query class
    }

    @Test
    fun buildCname_acceptsMaxWireNameAndRejectsOneCharMore() {
        val packet = DnsMessages.buildQuery("www.google.com", 5)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val max = "${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}"
        assertEquals(253, max.length)
        val reply = DnsMessages.buildCname(query, packet, 0, max)
        val rdlen = readShortAt(reply, query.questionEnd + 10)
        assertEquals(255, rdlen)
        val (name, next) = DnsMessages.readName(reply, query.questionEnd + 12)!!
        assertEquals(max, name)
        assertEquals(reply.size, next)
        val rejected = try {
            DnsMessages.buildCname(query, packet, 0, max + "e")
            false
        } catch (e: IllegalArgumentException) {
            true
        }
        assertTrue(rejected)
    }

    @Test
    fun buildNoData_toleratesBrokenAdditionalSectionWithoutEchoingOpt() {
        val packet = DnsMessages.buildQuery("www.youtube.com", 8, 65)
        packet[10] = 0
        packet[11] = 1 // ARCOUNT=1 with no additional bytes
        val query = DnsMessages.parseQuery(packet, 0)!!
        val reply = DnsMessages.buildNoData(query, packet, 0)
        assertEquals(0, readShortAt(reply, 10)) // no OPT fabricated
        assertEquals(query.questionEnd + 12 + 22, reply.size)
    }

    @Test
    fun buildCname_findsOptAfterANonOptAdditionalRecord() {
        val base = DnsMessages.buildQuery("www.google.com", 10, 1)
        val buf = ByteBuffer.allocate(base.size + 15 + 11)
        buf.put(base, 0, base.size)
        buf.putShort(10, 2) // ARCOUNT = 2: a plain A RR, then OPT
        buf.put(0) // root owner
        buf.putShort(1) // TYPE A
        buf.putShort(1) // CLASS IN
        buf.putInt(0) // TTL
        buf.putShort(4) // RDLENGTH
        buf.putInt(0x01020304)
        buf.put(0) // OPT root name
        buf.putShort(41)
        buf.putShort(1232)
        buf.putInt(0x8000) // DO
        buf.putShort(0)
        val packet = buf.array()
        val query = DnsMessages.parseQuery(packet, 0)!!
        val reply = DnsMessages.buildCname(query, packet, 0, "forcesafesearch.google.com")
        assertEquals(1, readShortAt(reply, 10))
        val rdlen = readShortAt(reply, query.questionEnd + 10)
        val opt = query.questionEnd + 12 + rdlen
        assertEquals(41, readShortAt(reply, opt + 1))
        assertEquals(0x8000, readIntAt(reply, opt + 5))
        assertEquals(opt + 11, reply.size)
    }

    /** Appends an option-less OPT with ARCOUNT=1 to a plain query. */
    private fun withEdns(base: ByteArray, doBit: Boolean): ByteArray {
        val buf = ByteBuffer.allocate(base.size + 11)
        buf.put(base, 0, base.size)
        buf.putShort(10, 1) // ARCOUNT = 1
        buf.put(0) // root name
        buf.putShort(41) // OPT
        buf.putShort(1232)
        buf.putInt(if (doBit) 0x8000 else 0)
        buf.putShort(0) // RDLENGTH
        return buf.array()
    }

    private fun readShortAt(packet: ByteArray, offset: Int): Int =
        ((packet[offset].toInt() and 0xFF) shl 8) or (packet[offset + 1].toInt() and 0xFF)

    private fun readIntAt(packet: ByteArray, offset: Int): Int =
        (readShortAt(packet, offset) shl 16) or readShortAt(packet, offset + 2)
}
