package com.example.myexodus.browser

import com.example.myexodus.browser.crypto.Ecdh
import com.example.myexodus.browser.crypto.P1363
import com.example.myexodus.browser.keystore.PolicyKeyBackend
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/** JVM stand-in for the Android Keystore seam (AndroidKeyStore does not exist off-device):
 *  real P-256 key pairs from the default JCA provider. */
class SoftwarePolicyKeyBackend : PolicyKeyBackend {
    private val keys = HashMap<String, KeyPair>()
    val deletedAliases = ArrayList<String>()

    override fun hasKey(alias: String): Boolean = keys.containsKey(alias)

    override fun ensureKey(alias: String) {
        if (keys.containsKey(alias)) return
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"))
        keys[alias] = generator.generateKeyPair()
    }

    override fun publicPoint(alias: String): ByteArray {
        val public = keys.getValue(alias).public as ECPublicKey
        return Ecdh.uncompressedPoint(public.w.affineX, public.w.affineY)
    }

    override fun signP1363(alias: String, message: ByteArray): ByteArray {
        val signature = Signature.getInstance("SHA256withECDSA")
        signature.initSign(keys.getValue(alias).private)
        signature.update(message)
        return P1363.derToP1363(signature.sign())
    }

    override fun deleteKey(alias: String) {
        if (keys.remove(alias) != null) deletedAliases += alias
    }
}
