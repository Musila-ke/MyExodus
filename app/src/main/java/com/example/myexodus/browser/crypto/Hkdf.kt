package com.example.myexodus.browser.crypto

import java.math.BigInteger
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object Hkdf {
    const val POLICY_ENVELOPE_LABEL = "MYEXODUS-POLICY-ENVELOPE-V1"
    const val POLICY_ENVELOPE_INFO = "myexodus/browser-policy/aes-256-gcm/v1"
    const val POLICY_KEY_BYTES = 32
    private const val HASH_BYTES = 32
    private val CANONICAL_DECIMAL = Regex("^(0|[1-9][0-9]*)$")
    private val UINT64_MAX = BigInteger("18446744073709551615")
    private val BYTE_MASK = BigInteger.valueOf(0xff)

    // FR-13 revisions are canonical unsigned 64-bit decimal strings; leading zeroes are rejected so a
    // revision has exactly one representation.
    fun parseRevision(revision: String): BigInteger {
        if (!CANONICAL_DECIMAL.matches(revision)) {
            throw CryptoFormatException("revision must be a canonical unsigned decimal string")
        }
        val value = BigInteger(revision)
        if (value > UINT64_MAX) throw CryptoFormatException("revision exceeds uint64")
        return value
    }

    /** Next canonical revision for the §8.9 revision allocator, or null at the uint64 ceiling. */
    fun nextRevision(revision: String): String? {
        val next = parseRevision(revision).add(BigInteger.ONE)
        return if (next > UINT64_MAX) null else next.toString()
    }

    fun revisionToUint64Be(revision: String): ByteArray {
        var value = parseRevision(revision)
        val out = ByteArray(8)
        for (i in 7 downTo 0) {
            out[i] = value.and(BYTE_MASK).toInt().toByte()
            value = value.shiftRight(8)
        }
        return out
    }

    fun sha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        if (length < 0 || length > 255 * HASH_BYTES) throw CryptoFormatException("invalid HKDF output length")
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(if (salt.isEmpty()) ByteArray(HASH_BYTES) else salt, "HmacSHA256"))
        val prk = mac.doFinal(ikm)
        if (length == 0) return ByteArray(0)
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        val out = ByteArray(length)
        var previous = ByteArray(0)
        var offset = 0
        var counter = 1
        while (offset < length) {
            mac.reset()
            if (previous.isNotEmpty()) mac.update(previous)
            mac.update(info)
            mac.update(counter.toByte())
            previous = mac.doFinal()
            val take = minOf(HASH_BYTES, length - offset)
            System.arraycopy(previous, 0, out, offset, take)
            offset += take
            counter++
        }
        return out
    }

    fun envelopeSalt(deviceId: String, policyEpoch: String, revision: String): ByteArray {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(POLICY_ENVELOPE_LABEL.toByteArray(Charsets.UTF_8))
        digest.update(0.toByte())
        digest.update(deviceId.toByteArray(Charsets.UTF_8))
        digest.update(0.toByte())
        digest.update(policyEpoch.toByteArray(Charsets.UTF_8))
        digest.update(0.toByte())
        digest.update(revisionToUint64Be(revision))
        return digest.digest()
    }

    fun derivePolicyKey(sharedSecret: ByteArray, deviceId: String, policyEpoch: String, revision: String): ByteArray {
        val salt = envelopeSalt(deviceId, policyEpoch, revision)
        return sha256(sharedSecret, salt, POLICY_ENVELOPE_INFO.toByteArray(Charsets.UTF_8), POLICY_KEY_BYTES)
    }
}
