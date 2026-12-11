package com.example.myexodus.domainintel

import android.icu.text.IDNA
import java.util.Locale

/**
 * The Android half of the shared UTS #46 profile (plan §4.4): non-transitional processing with
 * STD3 ASCII rules, Bidi and Joiner checks. The dataset compiler applies the same profile
 * (tools/domain-dataset/normalize.mjs) and both sides run
 * `assets/domain_intelligence/uts46_golden_vectors.json`.
 *
 * Profile choices this file owns:
 * - exactly one terminal dot-equivalent ('.', U+3002, U+FF0E, U+FF61) is removed before
 *   conversion; a second one leaves an empty label and the name is rejected;
 * - the ASCII result is lowercased with [Locale.ROOT];
 * - IP literals, empty labels, labels over 63 octets, names over 253 octets, leading/trailing
 *   hyphens and any non-LDH ASCII are rejected — a rejected name is never classified and its
 *   query is forwarded untouched.
 */
object DomainNormalizer {

    private val IDNA_INSTANCE = IDNA.getUTS46Instance(
        IDNA.NONTRANSITIONAL_TO_ASCII or IDNA.CHECK_BIDI or IDNA.CHECK_CONTEXTJ or
            IDNA.USE_STD3_RULES,
    )

    private val DOT_EQUIVALENTS = charArrayOf('.', '。', '．', '｡')

    /** The normalized ASCII hostname, or null when the input is not a valid hostname. */
    fun normalize(raw: String): String? {
        var name = raw
        if (name.isNotEmpty() && name[name.length - 1] in DOT_EQUIVALENTS) {
            name = name.substring(0, name.length - 1)
        }
        if (name.isEmpty() || name.length > 253) return null
        // Explicit STD3 guard for ASCII input: WHATWG's domainToASCII (the compiler's Node
        // half) silently strips URL syntax, so both halves reject it before conversion.
        if (name.any { it.code < 0x80 && it !in 'a'..'z' && it !in 'A'..'Z' && it !in '0'..'9' && it != '.' && it != '-' }) return null
        val info = IDNA.Info()
        val ascii = runCatching {
            IDNA_INSTANCE.nameToASCII(name, StringBuilder(name.length), info).toString()
        }.getOrNull() ?: return null
        if (info.hasErrors()) return null
        val host = ascii.lowercase(Locale.ROOT)
        if (!isValidAsciiHostname(host)) return null
        return host
    }

    /**
     * Reversed-label suffix candidates, newest label first (plan §8.5): `a.b.example.com`
     * produces `com.example.b.a`, `com.example.b`, `com.example`. The bare TLD is never a
     * candidate, and a single-label name produces none.
     */
    fun reversedSuffixCandidates(asciiHost: String): List<String> {
        val labels = asciiHost.split('.')
        if (labels.size < 2) return emptyList()
        val out = ArrayList<String>(labels.size - 1)
        for (first in 0 until labels.size - 1) {
            out.add(labels.subList(first, labels.size).asReversed().joinToString("."))
        }
        return out
    }

    internal fun isValidAsciiHostname(host: String): Boolean {
        if (host.isEmpty() || host.length > 253) return false
        if (host.startsWith('.') || host.endsWith('.') || host.contains("..")) return false
        val labels = host.split('.')
        if (labels.size < 2) return false // bare TLD / single label can never be a dataset row
        for (label in labels) {
            if (label.isEmpty() || label.length > 63) return false
            if (label[0] == '-' || label[label.length - 1] == '-') return false
            for (c in label) {
                val isLdh = (c in 'a'..'z') || (c in '0'..'9') || c == '-'
                if (!isLdh) return false
            }
        }
        // All-numeric dotted name: an IPv4 literal, never a hostname. A numeric final label
        // (TLD) is also rejected: WHATWG parses it as an IPv4 candidate, and no real TLD is
        // numeric.
        if (labels.all { label -> label.all { it in '0'..'9' } }) return false
        if (labels.last().all { it in '0'..'9' }) return false
        return true
    }
}
