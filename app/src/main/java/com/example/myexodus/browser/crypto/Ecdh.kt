package com.example.myexodus.browser.crypto

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.PublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import javax.crypto.KeyAgreement

object Ecdh {
    const val P256_SHARED_SECRET_BYTES = 32
    const val P256_UNCOMPRESSED_POINT_BYTES = 65

    private val ecParams: ECParameterSpec by lazy {
        val parameters = AlgorithmParameters.getInstance("EC")
        parameters.init(ECGenParameterSpec("secp256r1"))
        parameters.getParameterSpec(ECParameterSpec::class.java)
    }

    fun normalizeSharedSecret(bytes: ByteArray): ByteArray {
        if (bytes.size > P256_SHARED_SECRET_BYTES) throw CryptoFormatException("shared secret exceeds 32 bytes")
        return leftPad(bytes, P256_SHARED_SECRET_BYTES)
    }

    fun leftPad(bytes: ByteArray, size: Int): ByteArray {
        if (bytes.size > size) throw CryptoFormatException("value exceeds $size bytes")
        if (bytes.size == size) return bytes
        val out = ByteArray(size)
        System.arraycopy(bytes, 0, out, size - bytes.size, bytes.size)
        return out
    }

    fun uncompressedPoint(x: BigInteger, y: BigInteger): ByteArray {
        val out = ByteArray(P256_UNCOMPRESSED_POINT_BYTES)
        out[0] = 0x04
        System.arraycopy(fixedUnsigned(x, 32), 0, out, 1, 32)
        System.arraycopy(fixedUnsigned(y, 32), 0, out, 33, 32)
        return out
    }

    private fun fixedUnsigned(value: BigInteger, size: Int): ByteArray {
        if (value.signum() < 0) throw CryptoFormatException("negative coordinate")
        var bytes = value.toByteArray()
        if (bytes.size > 1 && bytes[0] == 0.toByte()) bytes = bytes.copyOfRange(1, bytes.size)
        return leftPad(bytes, size)
    }

    fun privateKey(scalar: ByteArray): PrivateKey {
        val keyFactory = KeyFactory.getInstance("EC")
        return keyFactory.generatePrivate(ECPrivateKeySpec(BigInteger(1, scalar), ecParams))
    }

    fun publicKey(uncompressedPoint: ByteArray): PublicKey {
        if (uncompressedPoint.size != P256_UNCOMPRESSED_POINT_BYTES || uncompressedPoint[0] != 0x04.toByte()) {
            throw CryptoFormatException("expected an uncompressed P-256 point")
        }
        val x = BigInteger(1, uncompressedPoint.copyOfRange(1, 33))
        val y = BigInteger(1, uncompressedPoint.copyOfRange(33, 65))
        val keyFactory = KeyFactory.getInstance("EC")
        return keyFactory.generatePublic(ECPublicKeySpec(ECPoint(x, y), ecParams))
    }

    fun deriveSharedSecret(privateKey: PrivateKey, publicKey: PublicKey): ByteArray {
        val agreement = KeyAgreement.getInstance("ECDH")
        agreement.init(privateKey)
        agreement.doPhase(publicKey, true)
        return normalizeSharedSecret(agreement.generateSecret())
    }

    fun computeSharedSecret(ownPrivateScalar: ByteArray, peerPublicUncompressed: ByteArray): ByteArray =
        deriveSharedSecret(privateKey(ownPrivateScalar), publicKey(peerPublicUncompressed))
}
