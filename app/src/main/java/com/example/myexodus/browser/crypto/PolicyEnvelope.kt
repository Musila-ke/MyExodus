package com.example.myexodus.browser.crypto

object PolicyEnvelope {
    fun encrypt(sharedSecret: ByteArray, header: EnvelopeHeader, plaintext: ByteArray): ByteArray {
        val key = Hkdf.derivePolicyKey(sharedSecret, header.deviceId, header.policyEpoch, header.revision)
        return AesGcm.encrypt(key, Base64Url.decode(header.nonce), header.aad(), plaintext)
    }

    fun decrypt(sharedSecret: ByteArray, header: EnvelopeHeader, ciphertextAndTag: ByteArray): ByteArray {
        val key = Hkdf.derivePolicyKey(sharedSecret, header.deviceId, header.policyEpoch, header.revision)
        return AesGcm.decrypt(key, Base64Url.decode(header.nonce), header.aad(), ciphertextAndTag)
    }
}
