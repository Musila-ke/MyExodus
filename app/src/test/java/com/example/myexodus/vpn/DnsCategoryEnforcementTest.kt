package com.example.myexodus.vpn

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Plan FR-12/FR-14/FR-15 and §8.7: synthetic NXDOMAIN wire shape (header, SOA, EDNS
 * preservation), FORMERR, response correlation, and the answer-section CNAME walk
 * (linked chain only, eight-link limit, cycle, malformed, SVCB/HTTPS pass-through).
 */
class DnsCategoryEnforcementTest {

    private fun u16(data: ByteArray, offset: Int): Int =
        ((data[offset].toInt() and 0xFF) shl 8) or (data[offset + 1].toInt() and 0xFF)

    private fun u32(data: ByteArray, offset: Int): Long =
        ((u16(data, offset).toLong() shl 16) or u16(data, offset + 2).toLong()) and 0xFFFFFFFFL

    // ---- FR-14 synthetic NXDOMAIN ----

    @Test
    fun categoryNxDomain_headerAndSoa_matchFr14() {
        val query = DnsMessages.buildQuery("pornhub.com", id = 0x1234)
        val parsed = DnsMessages.parseQuery(query, 0)!!
        val response = DnsMessages.buildCategoryNxDomain(parsed, query, offset = 0)

        assertEquals(0x1234, u16(response, 0))
        val flags = u16(response, 2)
        assertEquals("QR", 0x8000, flags and 0x8000)
        assertEquals("opcode", 0, flags and 0x7800)
        assertEquals("AA must be 0", 0, flags and 0x0400)
        assertEquals("TC must be 0", 0, flags and 0x0200)
        assertEquals("RD copied", 0x0100, flags and 0x0100)
        assertEquals("RA set", 0x0080, flags and 0x0080)
        assertEquals("AD must be 0", 0, flags and 0x0020)
        assertEquals("RCODE", 3, flags and 0xF)
        assertEquals(1, u16(response, 4)) // QD
        assertEquals(0, u16(response, 6)) // AN
        assertEquals(1, u16(response, 8)) // NS: the SOA
        assertEquals(0, u16(response, 10)) // AR: no EDNS in the request

        // Question echoed verbatim.
        assertArrayEquals(query.copyOfRange(12, parsed.questionEnd), response.copyOfRange(12, parsed.questionEnd))

        // Synthetic SOA: owner = question name, IN, TTL 5, RDLENGTH 22, MINIMUM 5.
        val soa = parsed.questionEnd
        assertEquals(0xC00C, u16(response, soa))
        assertEquals(6, u16(response, soa + 2)) // SOA
        assertEquals(1, u16(response, soa + 4)) // IN
        assertEquals(5L, u32(response, soa + 6)) // negative-cache TTL
        assertEquals(22, u16(response, soa + 10))
        val rdata = soa + 12
        assertEquals(0, response[rdata].toInt()) // root MNAME
        assertEquals(0, response[rdata + 1].toInt()) // root RNAME
        assertEquals(5L, u32(response, rdata + 18)) // MINIMUM
    }

    @Test
    fun categoryNxDomain_preservesEdnsDo_andNeverEchoesOptions() {
        val query = queryWithEdns("xvideos.com", id = 7, doBit = true)
        val parsed = DnsMessages.parseQuery(query, 0)!!
        val response = DnsMessages.buildCategoryNxDomain(parsed, query, offset = 0)

        assertEquals(1, u16(response, 10)) // AR: one OPT
        val opt = response.size - 11
        assertEquals(0, response[opt].toInt()) // root owner
        assertEquals(41, u16(response, opt + 1)) // OPT
        assertEquals(1232, u16(response, opt + 3)) // advertised UDP size
        assertEquals(0, u16(response, opt + 5)) // extended RCODE + version 0
        assertEquals(0x8000, u16(response, opt + 7)) // DO preserved (low TTL word)
        assertEquals(0, u16(response, opt + 9)) // no options

        val noDo = queryWithEdns("xvideos.com", id = 7, doBit = false)
        val noDoResponse = DnsMessages.buildCategoryNxDomain(
            DnsMessages.parseQuery(noDo, 0)!!, noDo, offset = 0,
        )
        val noDoOpt = noDoResponse.size - 11
        assertEquals(0, u16(noDoResponse, noDoOpt + 7)) // DO not set
    }

    @Test
    fun categoryNxDomain_copiesCd_andDropsRequestAd() {
        val query = DnsMessages.buildQuery("bet365.com", id = 9)
        query[3] = (query[3].toInt() or 0x20).toByte() // AD (0x0020) requested
        val parsed = DnsMessages.parseQuery(query, 0)!!
        val response = DnsMessages.buildCategoryNxDomain(parsed, query, offset = 0)
        assertEquals("AD must never be copied", 0, u16(response, 2) and 0x0020)

        val cdQuery = DnsMessages.buildQuery("bet365.com", id = 9)
        cdQuery[3] = (cdQuery[3].toInt() or 0x10).toByte() // CD (0x0010)
        val cdResponse = DnsMessages.buildCategoryNxDomain(
            DnsMessages.parseQuery(cdQuery, 0)!!, cdQuery, offset = 0,
        )
        assertEquals("CD copied", 0x0010, u16(cdResponse, 2) and 0x0010)
    }

    @Test
    fun formErr_setsRcodeAndZeroCounts() {
        val query = DnsMessages.buildQuery("example.com", id = 0x4242)
        val header = DnsMessages.parseHeader(query, 0)!!
        val formErr = DnsMessages.buildFormErr(header)
        assertEquals(0x4242, u16(formErr, 0))
        val flags = u16(formErr, 2)
        assertEquals(0x8000, flags and 0x8000)
        assertEquals(1, flags and 0xF)
        assertEquals(0x0100, flags and 0x0100)
        assertEquals(0x0080, flags and 0x0080)
        repeat(4) { assertEquals(0, u16(formErr, 4 + it * 2)) }
    }

    @Test
    fun matchesResponse_requiresExactQuestion() {
        val query = DnsMessages.buildQuery("www.pornhub.com", id = 1)
        val reply = query.copyOf()
        reply[2] = (reply[2].toInt() or 0x80).toByte() // QR
        reply[3] = (reply[3].toInt() or 0x80).toByte() // RA

        assertTrue(DnsMessages.matchesResponse(reply, "www.pornhub.com", 1, 1))
        assertFalse(DnsMessages.matchesResponse(reply, "pornhub.com", 1, 1))
        assertFalse(DnsMessages.matchesResponse(reply, "www.pornhub.com", 28, 1))
        assertFalse(DnsMessages.matchesResponse(reply, "www.pornhub.com", 1, 3))
    }

    // ---- FR-12/FR-13 CNAME answer-chain walk ----

    private val cname = 5

    private fun response(qname: String, answers: List<Triple<String, Int, ByteArray>>): ByteArray {
        val question = DnsMessages.buildQuery(qname, id = 42)
        val parsed = DnsMessages.parseQuery(question, 0)!!
        val out = ByteArrayOutputStream()
        val header = question.copyOf(12)
        header[2] = (header[2].toInt() or 0x80).toByte() // QR
        header[6] = (answers.size shr 8).toByte()
        header[7] = answers.size.toByte()
        out.write(header)
        out.write(question, 12, parsed.questionEnd - 12)
        for ((owner, type, rdata) in answers) {
            out.write(encodeName(owner))
            out.write(byteArrayOf((type ushr 8).toByte(), type.toByte(), 0, 1)) // type, IN
            out.write(ByteArray(4)) // TTL
            out.write(byteArrayOf((rdata.size ushr 8).toByte(), rdata.size.toByte()))
            out.write(rdata)
        }
        return out.toByteArray()
    }

    private fun encodeName(name: String): ByteArray {
        val out = ByteArrayOutputStream()
        for (label in name.split('.')) {
            out.write(label.length)
            out.write(label.toByteArray(Charsets.US_ASCII))
        }
        out.write(0)
        return out.toByteArray()
    }

    private fun classifyAdult(host: String): IntArray =
        if (host.lowercase() == "pornhub.com") intArrayOf(2) else IntArray(0)

    @Test
    fun cnameChain_blocksOnlyTheLinkedTarget() {
        val payload = response(
            "a.example.com",
            listOf(
                Triple("a.example.com", cname, encodeName("b.cdn.net")),
                Triple("b.cdn.net", cname, encodeName("pornhub.com")),
            ),
        )
        val verdict = DnsCategoryFilter.inspect(payload, "a.example.com", ::classifyAdult)
        assertTrue(verdict is DnsCategoryFilter.Verdict.Block)
        assertArrayEquals(intArrayOf(2), (verdict as DnsCategoryFilter.Verdict.Block).categoryIds)
    }

    @Test
    fun unrelatedCname_isNeverFollowed() {
        val payload = response(
            "a.example.com",
            listOf(
                Triple("unrelated.example.net", cname, encodeName("pornhub.com")),
                Triple("a.example.com", cname, encodeName("b.cdn.net")),
            ),
        )
        assertEquals(
            DnsCategoryFilter.Verdict.Pass,
            DnsCategoryFilter.inspect(payload, "a.example.com", ::classifyAdult),
        )
    }

    @Test
    fun exactlyEightLinks_pass_overDepthPassesWithFlag_cycleFailsClosed() {
        fun chain(links: Int): ByteArray {
            val answers = ArrayList<Triple<String, Int, ByteArray>>()
            for (n in 1..links) {
                answers.add(Triple("h$n.test", cname, encodeName("h${n + 1}.test")))
            }
            return response("h1.test", answers)
        }
        assertEquals(
            DnsCategoryFilter.Verdict.Pass,
            DnsCategoryFilter.inspect(chain(8), "h1.test") { IntArray(0) },
        )
        assertEquals(
            DnsCategoryFilter.Verdict.PassOverDepth,
            DnsCategoryFilter.inspect(chain(9), "h1.test") { IntArray(0) },
        )

        val cycle = response(
            "h1.test",
            listOf(
                Triple("h1.test", cname, encodeName("h2.test")),
                Triple("h2.test", cname, encodeName("h1.test")),
            ),
        )
        assertEquals(
            DnsCategoryFilter.Verdict.Malformed,
            DnsCategoryFilter.inspect(cycle, "h1.test") { IntArray(0) },
        )
    }

    @Test
    fun onlyLinkedTargetsAreClassified_svcbIsNotWalked() {
        val classified = ArrayList<String>()
        val payload = response(
            "a.example.com",
            listOf(
                Triple("a.example.com", cname, encodeName("b.test")),
                Triple("b.test", 65, encodeName("pornhub.com")), // HTTPS RR, not CNAME
            ),
        )
        val verdict = DnsCategoryFilter.inspect(payload, "a.example.com") { host ->
            classified.add(host)
            classifyAdult(host)
        }
        assertEquals(DnsCategoryFilter.Verdict.Pass, verdict)
        assertEquals(listOf("b.test"), classified)
    }

    @Test
    fun truncatedAnswerSection_isMalformed() {
        val payload = response(
            "a.example.com",
            listOf(Triple("a.example.com", cname, encodeName("b.test"))),
        )
        val truncated = payload.copyOf(payload.size - 3)
        assertEquals(
            DnsCategoryFilter.Verdict.Malformed,
            DnsCategoryFilter.inspect(truncated, "a.example.com") { IntArray(0) },
        )
    }

    private fun queryWithEdns(qname: String, id: Int, doBit: Boolean): ByteArray {
        val base = DnsMessages.buildQuery(qname, id)
        val buf = ByteBuffer.allocate(base.size + 11)
        buf.put(base, 0, 10)
        buf.putShort(1) // ARCOUNT
        buf.put(base, 12, base.size - 12)
        buf.put(0) // root owner
        buf.putShort(41) // OPT
        buf.putShort(1232)
        buf.putInt(if (doBit) 0x8000 else 0)
        buf.putShort(0)
        return buf.array()
    }
}
