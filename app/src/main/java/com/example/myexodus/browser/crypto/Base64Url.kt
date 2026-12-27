package com.example.myexodus.browser.crypto

import java.util.Base64

object Base64Url {
    private val CHARSET = Regex("^[A-Za-z0-9_-]*$")

    fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun decode(text: String): ByteArray {
        if (!CHARSET.matches(text) || text.length % 4 == 1) throw CryptoFormatException("invalid base64url string")
        val decoded = try {
            Base64.getUrlDecoder().decode(text)
        } catch (e: IllegalArgumentException) {
            throw CryptoFormatException("invalid base64url string")
        }
        if (encode(decoded) != text) throw CryptoFormatException("non-canonical base64url string")
        return decoded
    }
}

object Hex {
    private const val DIGITS = "0123456789abcdef"

    fun encode(bytes: ByteArray): String {
        val out = StringBuilder(bytes.size * 2)
        for (byte in bytes) {
            val value = byte.toInt() and 0xff
            out.append(DIGITS[value ushr 4]).append(DIGITS[value and 0x0f])
        }
        return out.toString()
    }

    fun decode(text: String): ByteArray {
        if (text.length % 2 != 0 || text.any { it !in '0'..'9' && it !in 'a'..'f' }) {
            throw CryptoFormatException("invalid lowercase hex string")
        }
        val out = ByteArray(text.length / 2)
        for (i in out.indices) {
            val high = text[i * 2].digitToInt(16)
            val low = text[i * 2 + 1].digitToInt(16)
            out[i] = ((high shl 4) or low).toByte()
        }
        return out
    }
}
