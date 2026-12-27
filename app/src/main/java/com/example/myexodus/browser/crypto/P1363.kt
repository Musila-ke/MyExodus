package com.example.myexodus.browser.crypto

object P1363 {
    const val SIGNATURE_BYTES = 64
    private const val COMPONENT_BYTES = 32

    fun derToP1363(der: ByteArray): ByteArray {
        if (der.size < 3 || der[0] != 0x30.toByte()) throw CryptoFormatException("expected DER SEQUENCE")
        val sequenceLength = der[1].toInt() and 0xff
        if (sequenceLength and 0x80 != 0) throw CryptoFormatException("unsupported DER SEQUENCE length")
        if (sequenceLength != der.size - 2) throw CryptoFormatException("DER SEQUENCE length mismatch")
        val r = readDerInteger(der, 2)
        val s = readDerInteger(der, r.next)
        if (s.next != der.size) throw CryptoFormatException("trailing DER bytes")
        if (r.bytes.size > COMPONENT_BYTES || s.bytes.size > COMPONENT_BYTES) {
            throw CryptoFormatException("ECDSA component exceeds 32 bytes")
        }
        val out = ByteArray(SIGNATURE_BYTES)
        System.arraycopy(r.bytes, 0, out, COMPONENT_BYTES - r.bytes.size, r.bytes.size)
        System.arraycopy(s.bytes, 0, out, SIGNATURE_BYTES - s.bytes.size, s.bytes.size)
        return out
    }

    fun p1363ToDer(p1363: ByteArray): ByteArray {
        if (p1363.size != SIGNATURE_BYTES) throw CryptoFormatException("P1363 signature must be 64 bytes")
        val r = encodeDerInteger(p1363.copyOfRange(0, COMPONENT_BYTES))
        val s = encodeDerInteger(p1363.copyOfRange(COMPONENT_BYTES, SIGNATURE_BYTES))
        val bodyLength = r.size + s.size
        if (bodyLength > 127) throw CryptoFormatException("DER body too long")
        val out = ByteArray(2 + bodyLength)
        out[0] = 0x30
        out[1] = bodyLength.toByte()
        System.arraycopy(r, 0, out, 2, r.size)
        System.arraycopy(s, 0, out, 2 + r.size, s.size)
        return out
    }

    private class Component(val bytes: ByteArray, val next: Int)

    private fun readDerInteger(der: ByteArray, offset: Int): Component {
        if (offset + 1 >= der.size || der[offset] != 0x02.toByte()) throw CryptoFormatException("expected DER INTEGER")
        val length = der[offset + 1].toInt() and 0xff
        if (length == 0 || length and 0x80 != 0) throw CryptoFormatException("unsupported DER INTEGER length")
        val start = offset + 2
        val end = start + length
        if (end > der.size) throw CryptoFormatException("DER INTEGER overflow")
        var bytes = der.copyOfRange(start, end)
        if (bytes[0].toInt() and 0x80 != 0) throw CryptoFormatException("negative DER INTEGER")
        if (bytes.size > 1 && bytes[0] == 0.toByte() && bytes[1].toInt() and 0x80 == 0) {
            throw CryptoFormatException("non-minimal DER INTEGER")
        }
        if (bytes.size > 1 && bytes[0] == 0.toByte()) bytes = bytes.copyOfRange(1, bytes.size)
        return Component(bytes, end)
    }

    private fun encodeDerInteger(component: ByteArray): ByteArray {
        var start = 0
        while (start < component.size - 1 && component[start] == 0.toByte()) start++
        var body = component.copyOfRange(start, component.size)
        if (body[0].toInt() and 0x80 != 0) {
            val prefixed = ByteArray(body.size + 1)
            System.arraycopy(body, 0, prefixed, 1, body.size)
            body = prefixed
        }
        val out = ByteArray(2 + body.size)
        out[0] = 0x02
        out[1] = body.size.toByte()
        System.arraycopy(body, 0, out, 2, body.size)
        return out
    }
}
