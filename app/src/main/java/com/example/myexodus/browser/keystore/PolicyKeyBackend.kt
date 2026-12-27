package com.example.myexodus.browser.keystore

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Ecdh
import com.example.myexodus.browser.crypto.P1363
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * The Android policy-signing key's hardware seam (plan §8.5): signing-only P-256 key pair in
 * Android Keystore, private key non-exportable. An interface so JVM tests can stand in a
 * software key pair (AndroidKeyStore does not exist off-device, same seam as
 * [com.example.myexodus.accountability.crypto.AccountabilityKeyStore]).
 */
interface PolicyKeyBackend {
    fun hasKey(alias: String): Boolean
    fun ensureKey(alias: String)
    fun publicPoint(alias: String): ByteArray
    fun signP1363(alias: String, message: ByteArray): ByteArray
    fun deleteKey(alias: String)
}

class AndroidKeystorePolicyKeyBackend : PolicyKeyBackend {

    private val keyStore: KeyStore by lazy { KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) } }

    override fun hasKey(alias: String): Boolean = keyStore.containsAlias(alias)

    override fun ensureKey(alias: String) {
        if (hasKey(alias)) return
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(false)
            .build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
            .apply { initialize(spec) }
            .generateKeyPair()
    }

    override fun publicPoint(alias: String): ByteArray {
        val key = keyStore.getCertificate(alias)?.publicKey as? ECPublicKey
            ?: throw CryptoFormatException("policy key certificate missing")
        return Ecdh.uncompressedPoint(key.w.affineX, key.w.affineY)
    }

    override fun signP1363(alias: String, message: ByteArray): ByteArray {
        // No explicit provider: XOS AndroidKeyStoreBCWorkaround breaks provider-name lookup
        // for Signature.getInstance (same reason as AccountabilitySigner); default chain works.
        val privateKey = keyStore.getKey(alias, null) as? PrivateKey
            ?: throw CryptoFormatException("policy key missing")
        val signature = Signature.getInstance("SHA256withECDSA")
        signature.initSign(privateKey)
        signature.update(message)
        return P1363.derToP1363(signature.sign())
    }

    override fun deleteKey(alias: String) {
        if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
    }

    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
    }
}
