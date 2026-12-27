package com.example.myexodus.browser.policy

import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Ecdh
import com.example.myexodus.browser.crypto.EnvelopeHeader
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.P1363
import com.example.myexodus.browser.crypto.PolicyEnvelope
import com.example.myexodus.browser.crypto.PolicySnapshot
import com.example.myexodus.browser.crypto.SignedPolicyPayload
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * Builds one browser device's encrypted policy envelope (plan §8.6): fresh ephemeral P-256
 * ECDH key pair, shared secret against the browser ECDH public key, HKDF policy key, AES-256-GCM
 * over the JCS-encoded signed policy payload, AAD = JCS of the header.
 */
object PolicyEnvelopeBuilder {
    const val MAX_CIPHERTEXT_BYTES = 512 * 1024

    fun build(
        snapshot: PolicySnapshot,
        androidPolicyKeyId: String,
        browserEcdhPublicKey: String,
        signP1363: (ByteArray) -> ByteArray,
        randomBytes: (Int) -> ByteArray = { size -> ByteArray(size).also { SecureRandom().nextBytes(it) } },
    ): JsonValue.Obj {
        val signature = signP1363(snapshot.jcsBytes())
        if (signature.size != P1363.SIGNATURE_BYTES) {
            throw CryptoFormatException("policy signature must be a 64-byte P1363 signature")
        }
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"))
        val ephemeral = generator.generateKeyPair()
        val ephemeralPublic = (ephemeral.public as ECPublicKey).w
        val ephemeralPoint = Ecdh.uncompressedPoint(ephemeralPublic.affineX, ephemeralPublic.affineY)
        val sharedSecret = Ecdh.deriveSharedSecret(
            ephemeral.private,
            Ecdh.publicKey(Base64Url.decode(browserEcdhPublicKey)),
        )
        val nonce = randomBytes(12)
        if (nonce.size != 12) throw CryptoFormatException("envelope nonce must be 12 bytes")
        val header = EnvelopeHeader(
            protocol = EnvelopeHeader.PROTOCOL,
            accountUid = snapshot.accountUid,
            deviceId = snapshot.deviceId,
            policyEpoch = snapshot.policyEpoch,
            revision = snapshot.revision,
            schemaVersion = EnvelopeHeader.SCHEMA_VERSION,
            issuedAtUtc = snapshot.issuedAtUtc,
            androidPolicyKeyId = androidPolicyKeyId,
            ephemeralEcdhPublicKey = Base64Url.encode(ephemeralPoint),
            nonce = Base64Url.encode(nonce),
        )
        val payload = SignedPolicyPayload(snapshot, Base64Url.encode(signature))
        val plaintext = Jcs.canonicalize(payload.toJson()).toByteArray(Charsets.UTF_8)
        val ciphertext = PolicyEnvelope.encrypt(sharedSecret, header, plaintext)
        if (ciphertext.size > MAX_CIPHERTEXT_BYTES) {
            throw CryptoFormatException("policy envelope exceeds the 512 KiB limit")
        }
        return JsonValue.Obj(
            linkedMapOf(
                "header" to header.toJson(),
                "ciphertext" to JsonValue.Str(Base64Url.encode(ciphertext)),
            )
        )
    }
}
