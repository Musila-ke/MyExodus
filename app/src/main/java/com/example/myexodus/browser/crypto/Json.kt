package com.example.myexodus.browser.crypto

sealed class JsonValue {
    object Null : JsonValue()
    data class Bool(val value: Boolean) : JsonValue()
    data class Num(val value: Long) : JsonValue()
    data class Str(val value: String) : JsonValue()
    data class Arr(val value: List<JsonValue>) : JsonValue()
    data class Obj(val value: Map<String, JsonValue>) : JsonValue()
}

object Json {
    private const val MAX_SAFE_INTEGER = 9007199254740991L

    fun parse(text: String): JsonValue = Parser(text).parseDocument()

    private class Parser(private val text: String) {
        private var pos = 0

        fun parseDocument(): JsonValue {
            skipWhitespace()
            if (pos >= text.length) throw CryptoFormatException("empty JSON input")
            val value = parseValue()
            skipWhitespace()
            if (pos != text.length) throw CryptoFormatException("trailing data after JSON value")
            return value
        }

        private fun skipWhitespace() {
            while (pos < text.length) {
                val c = text[pos]
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++ else break
            }
        }

        private fun parseValue(): JsonValue {
            if (pos >= text.length) throw CryptoFormatException("unexpected end of input")
            return when (val c = text[pos]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> JsonValue.Str(parseString())
                't' -> parseLiteral("true", JsonValue.Bool(true))
                'f' -> parseLiteral("false", JsonValue.Bool(false))
                'n' -> parseLiteral("null", JsonValue.Null)
                '-', in '0'..'9' -> parseNumber()
                else -> throw CryptoFormatException("unexpected character at $pos")
            }
        }

        private fun parseLiteral(word: String, value: JsonValue): JsonValue {
            if (!text.startsWith(word, pos)) throw CryptoFormatException("invalid literal at $pos")
            pos += word.length
            return value
        }

        private fun parseObject(): JsonValue.Obj {
            pos++
            val fields = LinkedHashMap<String, JsonValue>()
            skipWhitespace()
            if (pos < text.length && text[pos] == '}') {
                pos++
                return JsonValue.Obj(fields)
            }
            while (true) {
                skipWhitespace()
                if (pos >= text.length || text[pos] != '"') throw CryptoFormatException("expected string key at $pos")
                val key = parseString()
                if (fields.containsKey(key)) throw CryptoFormatException("duplicate key: $key")
                skipWhitespace()
                if (pos >= text.length || text[pos] != ':') throw CryptoFormatException("expected colon at $pos")
                pos++
                skipWhitespace()
                fields[key] = parseValue()
                skipWhitespace()
                val c = if (pos < text.length) text[pos] else '\u0000'
                if (c == ',') {
                    pos++
                    continue
                }
                if (c == '}') {
                    pos++
                    return JsonValue.Obj(fields)
                }
                throw CryptoFormatException("expected comma or closing brace at $pos")
            }
        }

        private fun parseArray(): JsonValue.Arr {
            pos++
            val items = ArrayList<JsonValue>()
            skipWhitespace()
            if (pos < text.length && text[pos] == ']') {
                pos++
                return JsonValue.Arr(items)
            }
            while (true) {
                skipWhitespace()
                items.add(parseValue())
                skipWhitespace()
                val c = if (pos < text.length) text[pos] else '\u0000'
                if (c == ',') {
                    pos++
                    continue
                }
                if (c == ']') {
                    pos++
                    return JsonValue.Arr(items)
                }
                throw CryptoFormatException("expected comma or closing bracket at $pos")
            }
        }

        private fun parseString(): String {
            pos++
            val out = StringBuilder()
            while (true) {
                if (pos >= text.length) throw CryptoFormatException("unterminated string")
                val c = text[pos]
                if (c == '"') {
                    pos++
                    return out.toString()
                }
                if (c.code < 0x20) throw CryptoFormatException("unescaped control character in string")
                if (c == '\\') {
                    pos++
                    if (pos >= text.length) throw CryptoFormatException("unterminated escape")
                    val e = text[pos++]
                    when (e) {
                        '"' -> out.append('"')
                        '\\' -> out.append('\\')
                        '/' -> out.append('/')
                        'b' -> out.append('\b')
                        'f' -> out.append('\u000C')
                        'n' -> out.append('\n')
                        'r' -> out.append('\r')
                        't' -> out.append('\t')
                        'u' -> out.append(parseUnicodeEscape())
                        else -> throw CryptoFormatException("invalid escape sequence at $pos")
                    }
                    continue
                }
                if (c.isHighSurrogate()) {
                    val next = if (pos + 1 < text.length) text[pos + 1] else '\u0000'
                    if (!next.isLowSurrogate()) throw CryptoFormatException("lone high surrogate")
                    out.append(c).append(next)
                    pos += 2
                    continue
                }
                if (c.isLowSurrogate()) throw CryptoFormatException("lone low surrogate")
                out.append(c)
                pos++
            }
        }

        private fun parseUnicodeEscape(): String {
            val unit = readHex4(pos)
            pos += 4
            if (unit in 0xD800..0xDBFF) {
                if (!text.startsWith("\\u", pos)) throw CryptoFormatException("lone high surrogate")
                val low = readHex4(pos + 2)
                if (low !in 0xDC00..0xDFFF) throw CryptoFormatException("lone high surrogate")
                pos += 6
                return charArrayOf(unit.toChar(), low.toChar()).concatToString()
            }
            if (unit in 0xDC00..0xDFFF) throw CryptoFormatException("lone low surrogate")
            return unit.toChar().toString()
        }

        private fun readHex4(at: Int): Int {
            if (at + 4 > text.length) throw CryptoFormatException("invalid unicode escape")
            var value = 0
            for (i in 0 until 4) {
                val digit = when (val c = text[at + i]) {
                    in '0'..'9' -> c - '0'
                    in 'a'..'f' -> c - 'a' + 10
                    in 'A'..'F' -> c - 'A' + 10
                    else -> throw CryptoFormatException("invalid unicode escape")
                }
                value = value * 16 + digit
            }
            return value
        }

        private fun parseNumber(): JsonValue.Num {
            val start = pos
            if (text[pos] == '-') pos++
            val digitsStart = pos
            while (pos < text.length && text[pos] in '0'..'9') pos++
            if (pos == digitsStart) throw CryptoFormatException("invalid number at $start")
            if (text[digitsStart] == '0' && pos - digitsStart > 1) {
                throw CryptoFormatException("leading zero in number at $start")
            }
            if (pos < text.length && (text[pos] == '.' || text[pos] == 'e' || text[pos] == 'E')) {
                throw CryptoFormatException("non-integer JSON number rejected at $start")
            }
            val value = text.substring(start, pos).toLongOrNull()
                ?: throw CryptoFormatException("number outside safe integer range at $start")
            if (value > MAX_SAFE_INTEGER || value < -MAX_SAFE_INTEGER) {
                throw CryptoFormatException("number outside safe integer range at $start")
            }
            return JsonValue.Num(value)
        }
    }
}
