package com.example.myexodus.browser.crypto

import java.security.Signature

object Ecdsa {
    fun verifyP256(publicKeyUncompressed: ByteArray, message: ByteArray, signatureP1363: ByteArray): Boolean {
        if (signatureP1363.size != P1363.SIGNATURE_BYTES) return false
        return try {
            val key = Ecdh.publicKey(publicKeyUncompressed)
            val signature = Signature.getInstance("SHA256withECDSA")
            signature.initVerify(key)
            signature.update(message)
            signature.verify(P1363.p1363ToDer(signatureP1363))
        } catch (e: Exception) {
            false
        }
    }
}
