package com.example.myexodus.vpn

/**
 * Plan §4.7 step 9 / FR-13: follow only the answer-section CNAME chain linked to the
 * original QNAME (≤ 8 links). A linked target that classifies into an enabled category
 * blocks the original query; a valid over-depth chain passes through unchanged; a cycle or a
 * malformed answer section is reported as [Verdict.Malformed] so the caller answers SERVFAIL
 * instead of forwarding bytes it could not inspect (plan §5 error table). SVCB/HTTPS records
 * are never walked — their targets are not a blocking basis (FR-13).
 */
object DnsCategoryFilter {

    sealed interface Verdict {
        data object Pass : Verdict

        /** A valid chain longer than [MAX_CNAME_LINKS] — forward unchanged (§8.7/§9) but a
         *  coverage diagnostic is recorded because the tail was not inspected. */
        data object PassOverDepth : Verdict

        class Block(val categoryIds: IntArray) : Verdict

        /** Correlated but unparseable answers — fail closed with SERVFAIL. */
        data object Malformed : Verdict
    }

    const val MAX_CNAME_LINKS = 8
    private const val MAX_ANSWERS = 256
    private const val TYPE_CNAME = 5

    private fun u16(data: ByteArray, offset: Int): Int =
        ((data[offset].toInt() and 0xFF) shl 8) or (data[offset + 1].toInt() and 0xFF)

    /**
     * [classify] maps a chain target to the matched enabled category ids (empty = no match).
     * The original QNAME is NOT re-classified here — it already reached NO_MATCH upstream.
     */
    fun inspect(payload: ByteArray, qname: String, classify: (String) -> IntArray): Verdict {
        if (payload.size < 12) return Verdict.Malformed
        val ancount = u16(payload, 6)
        if (ancount == 0) return Verdict.Pass
        if (ancount > MAX_ANSWERS) return Verdict.Malformed
        val (_, afterQuestion) = DnsMessages.readName(payload, 12) ?: return Verdict.Malformed
        var i = afterQuestion
        if (i + 4 > payload.size) return Verdict.Malformed
        i += 4 // QTYPE + QCLASS
        val cnames = HashMap<String, String>()
        repeat(ancount) {
            val (owner, afterOwner) = DnsMessages.readName(payload, i) ?: return Verdict.Malformed
            i = afterOwner
            if (i + 10 > payload.size) return Verdict.Malformed
            val type = u16(payload, i)
            val rdlen = u16(payload, i + 8)
            i += 10
            if (i + rdlen > payload.size) return Verdict.Malformed
            if (type == TYPE_CNAME && rdlen > 0) {
                val (target, _) = DnsMessages.readName(payload, i) ?: return Verdict.Malformed
                cnames.putIfAbsent(owner.lowercase(), target.lowercase())
            }
            i += rdlen
        }
        var current = qname.lowercase()
        val visited = HashSet<String>()
        visited.add(current)
        var links = 0
        while (true) {
            val target = cnames[current] ?: break
            links++
            if (links > MAX_CNAME_LINKS) return Verdict.PassOverDepth
            if (!visited.add(target)) return Verdict.Malformed // cycle
            val matched = classify(target)
            if (matched.isNotEmpty()) return Verdict.Block(matched)
            current = target
        }
        return Verdict.Pass
    }
}
