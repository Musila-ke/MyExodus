package com.example.myexodus.browser.crypto

import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

object AesGcm {
    const val KEY_BYTES = 32
    const val NONCE_BYTES = 12
    const val TAG_BYTES = 16
    private const val TAG_BITS = 128

    fun encrypt(key: ByteArray, nonce: ByteArray, aad: ByteArray, plaintext: ByteArray): ByteArray {
        validate(key, nonce)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, nonce))
        cipher.updateAAD(aad)
        return cipher.doFinal(plaintext)
    }

    fun decrypt(key: ByteArray, nonce: ByteArray, aad: ByteArray, ciphertextAndTag: ByteArray): ByteArray {
        validate(key, nonce)
        if (ciphertextAndTag.size < TAG_BYTES) throw CryptoFormatException("ciphertext shorter than tag")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, nonce))
        cipher.updateAAD(aad)
        return try {
            cipher.doFinal(ciphertextAndTag)
        } catch (e: BadPaddingException) {
            throw CryptoFormatException("AES-GCM authentication failed")
        }
    }

    private fun validate(key: ByteArray, nonce: ByteArray) {
        if (key.size != KEY_BYTES) throw CryptoFormatException("AES-256 key must be 32 bytes")
        if (nonce.size != NONCE_BYTES) throw CryptoFormatException("AES-GCM nonce must be 12 bytes")
    }
}
