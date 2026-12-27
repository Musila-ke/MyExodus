package com.example.myexodus.browser.crypto

// RFC 8785 restricted to protocol values: integers only (safe JS integers), no floats.
object Jcs {
    private const val MAX_SAFE_INTEGER = 9007199254740991L

    fun canonicalize(value: JsonValue): String = when (value) {
        is JsonValue.Null -> "null"
        is JsonValue.Bool -> if (value.value) "true" else "false"
        is JsonValue.Num -> {
            if (value.value > MAX_SAFE_INTEGER || value.value < -MAX_SAFE_INTEGER) {
                throw CryptoFormatException("non-safe-integer number")
            }
            value.value.toString()
        }
        is JsonValue.Str -> canonicalString(value.value)
        is JsonValue.Arr -> value.value.joinToString(separator = ",", prefix = "[", postfix = "]") { canonicalize(it) }
        is JsonValue.Obj -> {
            val keys = value.value.keys.sorted()
            '{' + keys.joinToString(separator = ",") { key ->
                canonicalString(key) + ":" + canonicalize(value.value.getValue(key))
            } + '}'
        }
    }

    private fun canonicalString(value: String): String {
        val out = StringBuilder("\"")
        var i = 0
        while (i < value.length) {
            val c = value[i]
            if (c.isHighSurrogate()) {
                val next = if (i + 1 < value.length) value[i + 1] else '\u0000'
                if (!next.isLowSurrogate()) throw CryptoFormatException("lone high surrogate")
                out.append(c).append(next)
                i += 2
                continue
            }
            if (c.isLowSurrogate()) throw CryptoFormatException("lone low surrogate")
            when (c) {
                '\b' -> out.append("\\b")
                '\t' -> out.append("\\t")
                '\n' -> out.append("\\n")
                '\u000C' -> out.append("\\f")
                '\r' -> out.append("\\r")
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                else -> if (c.code < 0x20) {
                    out.append("\\u").append(c.code.toString(16).padStart(4, '0'))
                } else {
                    out.append(c)
                }
            }
            i++
        }
        return out.append('"').toString()
    }
}
