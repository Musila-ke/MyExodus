package com.example.myexodus.vpn

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

/**
 * Minimal DNS message codec for the sinkhole (blocking spike §6 / §7 step 3, category plan
 * §4.7). Queries are parsed only in the shape we answer (QDCOUNT=1, no qname compression);
 * responses are parsed only enough to correlate them with an outstanding query and to walk
 * the answer-section CNAME chain. Anything unparseable is never classified as a basis to
 * block (a plausible answer is answered FORMERR per the plan's error table).
 */
object DnsMessages {

    /** Plan §8.3: synthetic CNAME/NODATA TTL is capped at 60 s. */
    const val MAX_SYNTHETIC_TTL_SECONDS = 60

    data class Query(
        val id: Int,
        val qname: String,
        val qtype: Int,
        val qclass: Int,
        val flags: Int,
        val questionEnd: Int,
    )

    data class Header(val id: Int, val flags: Int, val qdcount: Int)

    /** EDNS0 presence in the request's additional section (§4.7: preserve DO, no options). */
    data class EdnsInfo(val doBit: Boolean)

    private fun readShort(data: ByteArray, offset: Int): Int =
        ((data[offset].toInt() and 0xFF) shl 8) or (data[offset + 1].toInt() and 0xFF)

    private fun readInt(data: ByteArray, offset: Int): Int =
        (readShort(data, offset) shl 16) or readShort(data, offset + 2)

    /** Header-only parse for the FORMERR path; null when there aren't even 12 bytes. */
    fun parseHeader(packet: ByteArray, offset: Int): Header? {
        if (offset < 0 || offset + 12 > packet.size) return null
        return Header(
            id = readShort(packet, offset) and 0xFFFF,
            flags = readShort(packet, offset + 2) and 0xFFFF,
            qdcount = readShort(packet, offset + 4) and 0xFFFF,
        )
    }

    fun parseQuery(packet: ByteArray, offset: Int): Query? {
        if (offset + 12 > packet.size) return null
        val id = readShort(packet, offset) and 0xFFFF
        val flags = readShort(packet, offset + 2) and 0xFFFF
        if (readShort(packet, offset + 4) and 0xFFFF != 1) return null // QDCOUNT
        var i = offset + 12
        val sb = StringBuilder()
        while (true) {
            if (i >= packet.size) return null
            val len = packet[i].toInt() and 0xFF
            if (len == 0) { i += 1; break }
            if (len and 0xC0 != 0) return null // compression pointer: illegal in a query qname
            i += 1
            if (i + len > packet.size) return null
            if (sb.isNotEmpty()) sb.append('.')
            for (k in 0 until len) sb.append((packet[i + k].toInt() and 0xFF).toChar())
            i += len
        }
        if (i + 4 > packet.size) return null // QTYPE + QCLASS
        val qname = sb.toString().lowercase()
        if (qname.length > 253) return null
        return Query(
            id = id,
            qname = qname,
            qtype = readShort(packet, i) and 0xFFFF,
            qclass = readShort(packet, i + 2) and 0xFFFF,
            flags = flags,
            questionEnd = i + 4,
        )
    }

    /**
     * Reads a possibly-compressed domain name starting at [start] (message-relative offsets,
     * as in a standalone DNS payload). Returns the name and the index just past it, or null
     * on any malformation (bounds, loops, >255 octets).
     */
    fun readName(packet: ByteArray, start: Int): Pair<String, Int>? {
        val sb = StringBuilder()
        var i = start
        var next = -1
        var jumps = 0
        var octets = 0
        while (true) {
            if (i < 0 || i >= packet.size) return null
            val len = packet[i].toInt() and 0xFF
            if (len == 0) {
                if (next < 0) next = i + 1
                break
            }
            if (len and 0xC0 == 0xC0) {
                if (i + 1 >= packet.size) return null
                if (next < 0) next = i + 2
                if (++jumps > 32) return null
                i = ((len and 0x3F) shl 8) or (packet[i + 1].toInt() and 0xFF)
                continue
            }
            if (len and 0xC0 != 0) return null
            i += 1
            if (i + len > packet.size) return null
            octets += len + 1
            if (octets > 255) return null
            if (sb.isNotEmpty()) sb.append('.')
            for (k in 0 until len) sb.append((packet[i + k].toInt() and 0xFF).toChar())
            i += len
        }
        return sb.toString() to next
    }

    /** Skips an RR owner name (pointer or labels) without decoding it. */
    private fun skipName(packet: ByteArray, start: Int): Int? {
        var i = start
        var guard = 0
        while (i < packet.size && guard++ < 255) {
            val len = packet[i].toInt() and 0xFF
            if (len == 0) return i + 1
            if (len and 0xC0 == 0xC0) return if (i + 2 <= packet.size) i + 2 else null
            if (len and 0xC0 != 0) return null
            i += 1 + len
        }
        return null
    }

    /** Locates an EDNS0 OPT RR in the request's additional section; null when absent/broken. */
    private fun findEdns(packet: ByteArray, offset: Int, questionEnd: Int): EdnsInfo? {
        val authority = readShort(packet, offset + 6) + readShort(packet, offset + 8)
        val additional = readShort(packet, offset + 10)
        var i = questionEnd
        repeat(authority) {
            i = skipName(packet, i) ?: return null
            if (i + 10 > packet.size) return null
            val rdlen = readShort(packet, i + 8)
            i += 10 + rdlen
            if (i > packet.size) return null
        }
        repeat(additional) {
            i = skipName(packet, i) ?: return null
            if (i + 10 > packet.size) return null
            val type = readShort(packet, i)
            val ttl = readInt(packet, i + 4)
            val rdlen = readShort(packet, i + 8)
            if (type == 41) return EdnsInfo(doBit = ttl and 0x8000 != 0)
            i += 10 + rdlen
            if (i > packet.size) return null
        }
        return null
    }

    /** NXDOMAIN response: header + verbatim question echo; QR set, RD echoed, RCODE=3. */
    fun buildNxDomain(query: Query, packet: ByteArray, offset: Int): ByteArray =
        buildError(query, packet, offset, 0x0003)

    /** SERVFAIL response (RCODE=2): every upstream attempt went unanswered — fail fast. */
    fun buildServFail(query: Query, packet: ByteArray, offset: Int): ByteArray =
        buildError(query, packet, offset, 0x0002)

    private fun buildError(query: Query, packet: ByteArray, offset: Int, rcode: Int): ByteArray {
        val questionLen = query.questionEnd - (offset + 12)
        val flags = 0x8000 or (query.flags and 0x0100) or rcode
        val buf = ByteBuffer.allocate(12 + questionLen)
        buf.putShort(query.id.toShort())
        buf.putShort(flags.toShort())
        buf.putShort(1) // QDCOUNT — question echoed
        buf.putShort(0); buf.putShort(0); buf.putShort(0) // AN, NS, AR
        buf.put(packet, offset + 12, questionLen)
        return buf.array()
    }

    /**
     * FORMERR for an unparseable query (plan §5 error table). Only the header is echoed:
     * id, opcode and RD copied; QR and RA set; counts zero.
     */
    fun buildFormErr(header: Header): ByteArray {
        val buf = ByteBuffer.allocate(12)
        buf.putShort(header.id.toShort())
        val opcode = (header.flags shr 11) and 0xF
        val flags = 0x8000 or (opcode shl 11) or (header.flags and 0x0100) or 0x0080 or 0x0001
        buf.putShort(flags.toShort())
        repeat(4) { buf.putShort(0) }
        return buf.array()
    }

    /**
     * FR-14: synthetic NXDOMAIN for a global category block. QR=1, opcode/RD/CD copied,
     * RA=1 (the sinkhole forwards to recursive resolvers), AA=TC=AD=0, RCODE=3, question
     * echoed verbatim, one authority SOA (TTL 5, MINIMUM 5) at the question name, and — when
     * the request carried EDNS — one option-less OPT with the DO bit preserved. No DNSSEC
     * proof is fabricated.
     */
    fun buildCategoryNxDomain(query: Query, packet: ByteArray, offset: Int): ByteArray {
        val questionLen = query.questionEnd - (offset + 12)
        val edns = findEdns(packet, offset, query.questionEnd)
        val soaRdataLen = 1 + 1 + 5 * 4 // root MNAME, root RNAME, five 32-bit fields
        val buf = ByteBuffer.allocate(12 + questionLen + 12 + soaRdataLen + if (edns != null) 11 else 0)
        putReplyHeader(buf, query, rcode = 0x0003)
        buf.putShort(1) // QD
        buf.putShort(0) // AN
        buf.putShort(1) // NS — the negative-cache SOA
        buf.putShort(if (edns != null) 1 else 0) // AR — OPT only when the request had EDNS
        buf.put(packet, offset + 12, questionLen)
        buf.putShort(0xC00C.toShort()) // owner = question name
        buf.putShort(6) // SOA
        buf.putShort(1) // IN
        buf.putInt(5) // TTL
        buf.putShort(soaRdataLen.toShort())
        buf.put(0) // MNAME root
        buf.put(0) // RNAME root
        buf.putInt(0); buf.putInt(0); buf.putInt(0); buf.putInt(0) // serial/refresh/retry/expire
        buf.putInt(5) // MINIMUM — negative TTL is 5 s
        putEdnsOpt(buf, edns)
        return buf.array()
    }

    /**
     * Plan §8.3 synthetic CNAME answer for a mapped SafeSearch owner name: question echoed
     * verbatim, RCODE=0, one CNAME RR at the question name pointing at [target] with a TTL
     * clamped to [MAX_SYNTHETIC_TTL_SECONDS]. The client follows [target] through the normal
     * upstream path — no A/AAAA record is fabricated. EDNS OPT echoed when the request had it.
     */
    fun buildCname(
        query: Query,
        packet: ByteArray,
        offset: Int,
        target: String,
        ttlSeconds: Int = MAX_SYNTHETIC_TTL_SECONDS,
    ): ByteArray {
        val rdata = encodeName(target) ?: throw IllegalArgumentException("unencodable CNAME target: $target")
        val questionLen = query.questionEnd - (offset + 12)
        val edns = findEdns(packet, offset, query.questionEnd)
        val ttl = ttlSeconds.coerceIn(0, MAX_SYNTHETIC_TTL_SECONDS)
        val buf = ByteBuffer.allocate(12 + questionLen + 12 + rdata.size + if (edns != null) 11 else 0)
        putReplyHeader(buf, query, rcode = 0)
        buf.putShort(1) // QD
        buf.putShort(1) // AN — the synthesized CNAME
        buf.putShort(0) // NS
        buf.putShort(if (edns != null) 1 else 0)
        buf.put(packet, offset + 12, questionLen)
        buf.putShort(0xC00C.toShort()) // owner = question name
        buf.putShort(5) // CNAME
        buf.putShort(query.qclass.toShort())
        buf.putInt(ttl)
        buf.putShort(rdata.size.toShort())
        buf.put(rdata)
        putEdnsOpt(buf, edns)
        return buf.array()
    }

    private class RelayedAnswer(val ownerWire: ByteArray, val type: Int, val ttl: Int, val rdata: ByteArray)

    private const val MAX_CHASED_RECORDS = 8
    private const val MAX_CHASED_MESSAGE_BYTES = 512

    /**
     * Plan §8.3 chase reply for a mapped SafeSearch owner's A/AAAA query: Bionic's getaddrinfo
     * never follows a CNAME-only reply (it sets h_errno=NO_RECOVERY → EAI_FAIL), so the CNAME
     * to [target] is followed by the records the real upstream returned for [target] — relayed
     * verbatim in meaning (owner/rdata re-encoded uncompressed), never an address we invented.
     * TTLs clamped to [MAX_SYNTHETIC_TTL_SECONDS]; at most [MAX_CHASED_RECORDS] relayed
     * records and 512 bytes total. Non-zero upstream RCODE is relayed with an empty answer.
     */
    fun buildSafeSearchChase(
        query: Query,
        packet: ByteArray,
        offset: Int,
        target: String,
        upstreamReply: ByteArray,
        ttlSeconds: Int = MAX_SYNTHETIC_TTL_SECONDS,
    ): ByteArray {
        val targetRdata = encodeName(target) ?: throw IllegalArgumentException("unencodable CNAME target: $target")
        val questionLen = query.questionEnd - (offset + 12)
        val edns = findEdns(packet, offset, query.questionEnd)
        val ttlCap = ttlSeconds.coerceIn(0, MAX_SYNTHETIC_TTL_SECONDS)
        val upstreamRcode = if (upstreamReply.size >= 12) rcode(upstreamReply, 0) else 2
        val wroteAnswer = upstreamRcode == 0
        val relayed = if (wroteAnswer) relayedAnswers(upstreamReply) else emptyList()
        val base = 12 + questionLen + (if (wroteAnswer) 12 + targetRdata.size else 0) +
            if (edns != null) 11 else 0
        val kept = ArrayList<RelayedAnswer>()
        var total = base
        for (answer in relayed) {
            if (kept.size >= MAX_CHASED_RECORDS) break
            val rr = answer.ownerWire.size + 10 + answer.rdata.size
            if (total + rr > MAX_CHASED_MESSAGE_BYTES) break
            kept.add(answer)
            total += rr
        }
        val buf = ByteBuffer.allocate(total)
        putReplyHeader(buf, query, upstreamRcode)
        buf.putShort(1) // QD
        buf.putShort((if (wroteAnswer) 1 + kept.size else 0).toShort()) // AN — CNAME + relayed records
        buf.putShort(0) // NS
        buf.putShort(if (edns != null) 1 else 0)
        buf.put(packet, offset + 12, questionLen)
        if (upstreamRcode == 0) {
            buf.putShort(0xC00C.toShort()) // owner = question name
            buf.putShort(5) // CNAME
            buf.putShort(query.qclass.toShort())
            buf.putInt(ttlCap)
            buf.putShort(targetRdata.size.toShort())
            buf.put(targetRdata)
            for (answer in kept) {
                buf.put(answer.ownerWire)
                buf.putShort(answer.type.toShort())
                buf.putShort(1) // IN
                buf.putInt(answer.ttl)
                buf.putShort(answer.rdata.size.toShort())
                buf.put(answer.rdata)
            }
        }
        putEdnsOpt(buf, edns)
        return buf.array()
    }

    /** Answer-section CNAME/A/AAAA records of [reply], bounded; malformed input ends the walk. */
    private fun relayedAnswers(reply: ByteArray): List<RelayedAnswer> {
        val parsed = parseQuery(reply, 0) ?: return emptyList()
        val ancount = readShort(reply, 6) and 0xFFFF
        val out = ArrayList<RelayedAnswer>()
        var i = parsed.questionEnd
        repeat(ancount) {
            if (out.size >= MAX_CHASED_RECORDS) return out
            val (owner, afterOwner) = readName(reply, i) ?: return out
            if (afterOwner + 10 > reply.size) return out
            val type = readShort(reply, afterOwner) and 0xFFFF
            val ttl = readInt(reply, afterOwner + 4)
            val rdlen = readShort(reply, afterOwner + 8) and 0xFFFF
            val rdataStart = afterOwner + 10
            if (rdataStart + rdlen > reply.size) return out
            val ownerWire = encodeName(owner)
            val rdata: ByteArray? = when (type) {
                5 -> readName(reply, rdataStart)?.first?.let { encodeName(it) }
                1 -> if (rdlen == 4) reply.copyOfRange(rdataStart, rdataStart + 4) else null
                28 -> if (rdlen == 16) reply.copyOfRange(rdataStart, rdataStart + 16) else null
                else -> null
            }
            if (ownerWire != null && rdata != null) {
                out.add(RelayedAnswer(ownerWire, type, ttl.coerceIn(0, MAX_SYNTHETIC_TTL_SECONDS), rdata))
            }
            i = rdataStart + rdlen
        }
        return out
    }

    /**
     * Plan §8.3 NODATA for a mapped owner name's SVCB (64) / HTTPS (65) query: question
     * echoed, RCODE=0, ANCOUNT=0, one negative-caching SOA in authority whose TTL and
     * MINIMUM are clamped to [MAX_SYNTHETIC_TTL_SECONDS]. EDNS OPT echoed when present.
     */
    fun buildNoData(
        query: Query,
        packet: ByteArray,
        offset: Int,
        ttlSeconds: Int = MAX_SYNTHETIC_TTL_SECONDS,
    ): ByteArray {
        val questionLen = query.questionEnd - (offset + 12)
        val edns = findEdns(packet, offset, query.questionEnd)
        val ttl = ttlSeconds.coerceIn(0, MAX_SYNTHETIC_TTL_SECONDS)
        val soaRdataLen = 1 + 1 + 5 * 4
        val buf = ByteBuffer.allocate(12 + questionLen + 12 + soaRdataLen + if (edns != null) 11 else 0)
        putReplyHeader(buf, query, rcode = 0)
        buf.putShort(1) // QD
        buf.putShort(0) // AN — NODATA
        buf.putShort(1) // NS — the negative-cache SOA
        buf.putShort(if (edns != null) 1 else 0)
        buf.put(packet, offset + 12, questionLen)
        buf.putShort(0xC00C.toShort()) // owner = question name
        buf.putShort(6) // SOA
        buf.putShort(query.qclass.toShort())
        buf.putInt(ttl)
        buf.putShort(soaRdataLen.toShort())
        buf.put(0) // MNAME root
        buf.put(0) // RNAME root
        buf.putInt(0); buf.putInt(0); buf.putInt(0); buf.putInt(0) // serial/refresh/retry/expire
        buf.putInt(ttl) // MINIMUM
        putEdnsOpt(buf, edns)
        return buf.array()
    }

    /** QR=1, opcode/RD/CD copied, RA=1, AA=TC=AD=0, [rcode]. */
    private fun putReplyHeader(buf: ByteBuffer, query: Query, rcode: Int) {
        buf.putShort(query.id.toShort())
        val opcode = (query.flags shr 11) and 0xF
        val flags = 0x8000 or (opcode shl 11) or (query.flags and 0x0100) or 0x0080 or
            (query.flags and 0x0010) or rcode
        buf.putShort(flags.toShort())
    }

    /** Option-less OPT echoing the request's DO bit; writes nothing when the request had no EDNS. */
    private fun putEdnsOpt(buf: ByteBuffer, edns: EdnsInfo?) {
        if (edns == null) return
        buf.put(0) // root name
        buf.putShort(41) // OPT
        buf.putShort(1232) // our advertised UDP payload size
        buf.putInt(if (edns.doBit) 0x8000 else 0) // version 0, DO preserved, no options
        buf.putShort(0) // RDLENGTH
    }

    /** Uncompressed wire name; null on an empty/oversized label, non-ASCII byte or >253 chars. */
    private fun encodeName(name: String): ByteArray? {
        if (name.isEmpty() || name.length > 253) return null
        val out = ByteArrayOutputStream(name.length + 2)
        for (label in name.split('.')) {
            if (label.isEmpty() || label.length > 63) return null
            if (label.any { it.code > 0x7F }) return null
            out.write(label.length)
            out.write(label.toByteArray(Charsets.US_ASCII))
        }
        out.write(0)
        return out.toByteArray()
    }

    /** True when [payload] answers exactly [qname]/[qtype]/[qclass] (message at offset 0). */
    fun matchesResponse(payload: ByteArray, qname: String, qtype: Int, qclass: Int): Boolean {
        if (payload.size < 12) return false
        if (!isReply(payload, 0)) return false
        if (readShort(payload, 4) != 1) return false
        val (name, next) = readName(payload, 12) ?: return false
        if (!name.equals(qname, ignoreCase = true)) return false
        if (next + 4 > payload.size) return false
        return readShort(payload, next) == qtype && readShort(payload, next + 2) == qclass
    }

    /** Plain UDP query (RD set) — used by the device harness and unit tests. */
    fun buildQuery(qname: String, id: Int, qtype: Int = 1): ByteArray {
        // Label bytes + their length bytes = qname.length + 1 (qname.length counts the dots;
        // the length-byte count makes up for them). Header 12 + that + root(1) + QTYPE/QCLASS(4).
        val buf = ByteBuffer.allocate(12 + qname.length + 1 + 1 + 4)
        buf.putShort(id.toShort())
        buf.putShort(0x0100) // RD
        buf.putShort(1); buf.putShort(0); buf.putShort(0); buf.putShort(0)
        for (label in qname.split('.')) {
            buf.put(label.length.toByte())
            buf.put(label.toByteArray(Charsets.US_ASCII))
        }
        buf.put(0)
        buf.putShort(qtype.toShort()); buf.putShort(1)
        return buf.array()
    }

    fun isReply(packet: ByteArray, offset: Int): Boolean = readShort(packet, offset + 2) and 0x8000 != 0
    fun rcode(packet: ByteArray, offset: Int): Int = readShort(packet, offset + 2) and 0xF
    fun answerCount(packet: ByteArray, offset: Int): Int = readShort(packet, offset + 6) and 0xFFFF
}
