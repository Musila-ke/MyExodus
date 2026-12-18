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

    @Test
    fun buildSafeSearchChase_relaysCnameAndAddressesWithTtlClamp() {
        val packet = DnsMessages.buildQuery("www.bing.com", 0x4242, 1)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val edge = "ax-0007.ax-msedge.net"
        val upstream = upstream("strict.bing.com", 1) { r, anStart ->
            val edgeRdata = wire(edge)
            r.put(pointer(12)) // owner = question name
            r.putShort(5); r.putShort(1); r.putInt(300) // CNAME, TTL clamped later
            r.putShort(edgeRdata.size.toShort()); r.put(edgeRdata)
            val edgeStart = anStart + 12 // pointer(2) + type/class/ttl/rdlen(10)
            r.put(pointer(edgeStart)) // owner = the edge name in the previous rdata
            r.putShort(1); r.putShort(1); r.putInt(120)
            r.putShort(4); r.put(byteArrayOf(150.toByte(), 171.toByte(), 27, 16))
            r.put(pointer(edgeStart))
            r.putShort(28); r.putShort(1); r.putInt(45)
            r.putShort(16); r.put(ByteArray(16) { (it + 1).toByte() })
            3
        }
        val reply = DnsMessages.buildSafeSearchChase(query, packet, 0, "strict.bing.com", upstream)

        assertTrue(DnsMessages.isReply(reply, 0))
        assertEquals(0x4242, readShortAt(reply, 0))
        assertEquals(0, DnsMessages.rcode(reply, 0))
        assertEquals(1, readShortAt(reply, 4))
        assertEquals(4, readShortAt(reply, 6)) // CNAME + relayed CNAME + A + AAAA
        assertEquals(0, readShortAt(reply, 8))
        assertEquals(0, readShortAt(reply, 10))
        assertTrue(
            packet.copyOfRange(12, query.questionEnd).contentEquals(reply.copyOfRange(12, query.questionEnd)),
        )
        var i = query.questionEnd
        // 1. our CNAME to the canonical target, TTL clamped 300 → 60
        assertEquals(0xC00C, readShortAt(reply, i))
        assertEquals(5, readShortAt(reply, i + 2))
        assertEquals(1, readShortAt(reply, i + 4))
        assertEquals(60, readIntAt(reply, i + 6))
        var rdlen = readShortAt(reply, i + 10)
        val (target, afterTarget) = DnsMessages.readName(reply, i + 12)!!
        assertEquals("strict.bing.com", target)
        assertEquals(i + 12 + rdlen, afterTarget)
        i += 12 + rdlen
        // 2. relayed CNAME record, owner uncompressed (the upstream question name), TTL clamped 300 → 60
        val (owner1, afterOwner1) = DnsMessages.readName(reply, i)!!
        assertEquals("strict.bing.com", owner1)
        assertEquals(5, readShortAt(reply, afterOwner1))
        assertEquals(60, readIntAt(reply, afterOwner1 + 4))
        rdlen = readShortAt(reply, afterOwner1 + 8)
        assertEquals(edge, DnsMessages.readName(reply, afterOwner1 + 10)!!.first)
        i = afterOwner1 + 10 + rdlen
        // 3. relayed A, TTL clamped 120 → 60, real upstream address bytes
        val (owner2, afterOwner2) = DnsMessages.readName(reply, i)!!
        assertEquals(edge, owner2)
        assertEquals(1, readShortAt(reply, afterOwner2))
        assertEquals(60, readIntAt(reply, afterOwner2 + 4))
        assertEquals(4, readShortAt(reply, afterOwner2 + 8))
        assertTrue(
            byteArrayOf(150.toByte(), 171.toByte(), 27, 16)
                .contentEquals(reply.copyOfRange(afterOwner2 + 10, afterOwner2 + 14)),
        )
        i = afterOwner2 + 14
        // 4. relayed AAAA, TTL 45 kept (under the cap)
        val (owner3, afterOwner3) = DnsMessages.readName(reply, i)!!
        assertEquals(edge, owner3)
        assertEquals(28, readShortAt(reply, afterOwner3))
        assertEquals(45, readIntAt(reply, afterOwner3 + 4))
        assertEquals(16, readShortAt(reply, afterOwner3 + 8))
        assertTrue(ByteArray(16) { (it + 1).toByte() }.contentEquals(reply.copyOfRange(afterOwner3 + 10, afterOwner3 + 26)))
        assertEquals(reply.size, afterOwner3 + 26)
    }

    @Test
    fun buildSafeSearchChase_relaysErrorRcodeWithEmptyAnswer() {
        val packet = DnsMessages.buildQuery("www.google.com", 0x1234, 1)
        val query = DnsMessages.parseQuery(packet, 0)!!
        for (rcode in listOf(2, 3, 5)) {
            val upstream = upstream("forcesafesearch.google.com", 1, rcode = rcode) { _, _ -> 0 }
            val reply = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", upstream)
            assertEquals(rcode, DnsMessages.rcode(reply, 0))
            assertEquals(0, readShortAt(reply, 6)) // no answer records
            assertEquals(12 + query.questionEnd - 12, reply.size) // header + question only
            assertTrue(DnsMessages.matchesResponse(reply, "www.google.com", 1, 1))
        }
        val short = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", ByteArray(4))
        assertEquals(2, DnsMessages.rcode(short, 0)) // unusable upstream → SERVFAIL
        assertEquals(0, readShortAt(short, 6))
    }

    @Test
    fun buildSafeSearchChase_noErrorWithNoRelayableRecordsIsCnameOnly() {
        val packet = DnsMessages.buildQuery("www.google.com", 7, 28)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val empty = upstream("forcesafesearch.google.com", 28) { _, _ -> 0 }
        val reply = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", empty)
        assertEquals(0, DnsMessages.rcode(reply, 0))
        assertEquals(1, readShortAt(reply, 6)) // the CNAME alone — valid NOERROR/empty data

        val txtOnly = upstream("forcesafesearch.google.com", 28) { r, anStart ->
            r.put(pointer(12)); r.putShort(16); r.putShort(1); r.putInt(30)
            r.putShort(1); r.put(byteArrayOf(0))
            1
        }
        val txtReply = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", txtOnly)
        assertEquals(1, readShortAt(txtReply, 6)) // TXT is not relayed
    }

    @Test
    fun buildSafeSearchChase_toleratesMalformedUpstream() {
        val packet = DnsMessages.buildQuery("www.google.com", 3, 1)
        val query = DnsMessages.parseQuery(packet, 0)!!
        // First record valid, second declared rdlen runs past the buffer.
        val upstream = upstream("forcesafesearch.google.com", 1) { r, anStart ->
            r.put(pointer(12)); r.putShort(1); r.putShort(1); r.putInt(30)
            r.putShort(4); r.put(byteArrayOf(1, 2, 3, 4))
            r.put(pointer(12)); r.putShort(1); r.putShort(1); r.putInt(30)
            r.putShort(40); r.putShort(0) // claims 40 rdata bytes, provides 2
            2
        }
        val reply = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", upstream)
        assertEquals(0, DnsMessages.rcode(reply, 0))
        assertEquals(2, readShortAt(reply, 6)) // CNAME + the one well-formed record
        // Walk both records to prove the message is well-formed end to end.
        val (_, afterCname) = DnsMessages.readName(reply, query.questionEnd)!!
        val (_, afterOwner) = DnsMessages.readName(reply, query.questionEnd + 12 + readShortAt(reply, query.questionEnd + 10))!!
        val rdataEnd = afterOwner + 10 + readShortAt(reply, afterOwner + 8)
        assertEquals(reply.size, rdataEnd)
        assertTrue(afterCname > query.questionEnd)
    }

    @Test
    fun buildSafeSearchChase_capsRecordsAndMessageSize() {
        val packet = DnsMessages.buildQuery("www.google.com", 9, 1)
        val query = DnsMessages.parseQuery(packet, 0)!!
        val twelve = upstream("forcesafesearch.google.com", 1) { r, anStart ->
            repeat(12) { n ->
                r.put(pointer(12)); r.putShort(1); r.putShort(1); r.putInt(30)
                r.putShort(4); r.put(byteArrayOf(1, 2, 3, (n + 1).toByte()))
            }
            12
        }
        val capped = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", twelve)
        assertEquals(1 + 8, readShortAt(capped, 6)) // CNAME + at most 8 relayed

        // Owner names make 8 records exceed 512 bytes: the reply stays ≤512 and well-formed.
        val longOwner = "a".repeat(50) + ".example.com"
        val big = upstream("forcesafesearch.google.com", 1) { r, _ ->
            repeat(8) { n ->
                r.put(wire(longOwner)); r.putShort(1); r.putShort(1); r.putInt(30)
                r.putShort(4); r.put(byteArrayOf(1, 2, 3, (n + 1).toByte()))
            }
            8
        }
        val reply = DnsMessages.buildSafeSearchChase(query, packet, 0, "forcesafesearch.google.com", big)
        assertTrue("reply must fit 512 bytes, was ${reply.size}", reply.size <= 512)
        val an = readShortAt(reply, 6)
        assertTrue(an >= 2 && an <= 1 + 8)
        var i = query.questionEnd
        repeat(an) {
            val (_, afterOwner) = DnsMessages.readName(reply, i)!!
            i = afterOwner + 10 + readShortAt(reply, afterOwner + 8)
        }
        assertEquals(reply.size, i)
    }

    @Test
    fun buildSafeSearchChase_echoesEdnsOptAndPreservesPacketOffset() {
        val base = withEdns(DnsMessages.buildQuery("www.youtube.com", 0x55, 1), doBit = true)
        val packet = ByteArray(8) + base
        val query = DnsMessages.parseQuery(packet, 8)!!
        val upstream = upstream("restrict.youtube.com", 1) { r, anStart ->
            r.put(pointer(12)); r.putShort(1); r.putShort(1); r.putInt(30)
            r.putShort(4); r.put(byteArrayOf(142.toByte(), 250.toByte(), 66, 14))
            1
        }
        val reply = DnsMessages.buildSafeSearchChase(query, packet, 8, "restrict.youtube.com", upstream)
        assertEquals(0x55, readShortAt(reply, 0))
        assertEquals(1, readShortAt(reply, 10)) // ARCOUNT = OPT echoed
        assertEquals(2, readShortAt(reply, 6)) // CNAME + A
        val opt = reply.size - 11
        assertEquals(0, reply[opt].toInt() and 0xFF)
        assertEquals(41, readShortAt(reply, opt + 1))
        assertEquals(0x8000, readIntAt(reply, opt + 5)) // DO preserved
        assertTrue(
            base.copyOfRange(12, query.questionEnd - 8).contentEquals(reply.copyOfRange(12, query.questionEnd - 8)),
        )
    }

    /** Builds a minimal upstream reply for [question]/[qtype]; [answers] writes the answer RRs. */
    private fun upstream(
        question: String,
        qtype: Int,
        rcode: Int = 0,
        answers: (ByteBuffer, Int) -> Int,
    ): ByteArray {
        val q = DnsMessages.buildQuery(question, 0x7777, qtype)
        val parsed = DnsMessages.parseQuery(q, 0)!!
        val buf = ByteBuffer.allocate(2048)
        buf.put(q)
        val an = answers(buf, parsed.questionEnd)
        val end = buf.position()
        buf.putShort(2, (0x8180 or rcode).toShort()) // QR RD RA + RCODE
        buf.putShort(6, an.toShort()) // ANCOUNT
        return buf.array().copyOf(end)
    }

    private fun wire(name: String): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        for (label in name.split('.')) {
            out.write(label.length)
            out.write(label.toByteArray(Charsets.US_ASCII))
        }
        out.write(0)
        return out.toByteArray()
    }

    private fun pointer(offset: Int) = byteArrayOf((0xC0 or (offset shr 8)).toByte(), (offset and 0xFF).toByte())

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
