package com.example.myexodus.browser.pairing

import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Ecdh
import com.example.myexodus.browser.crypto.Hex
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.requireExactObject
import com.example.myexodus.browser.crypto.requireStringField
import java.math.BigInteger
import java.security.MessageDigest

/**
 * The pairing QR contract (plan §4.11, §8.5, §8.13): canonical JSON with ten fields. The
 * browser generates the QR from its own profile keys; Android reads the session ID, server
 * nonce, device ID and both browser public keys from here and never substitutes values the
 * VPS returns later (plan §6.1 step 4). Contains no private key, account token or master key.
 */
data class PairingQrPayload(
    val protocolVersion: String,
    val sessionId: String,
    val pairingCapability: String,
    val serverNonce: String,
    val deviceId: String,
    val browserFamily: String,
    val browserLabel: String,
    val browserEcdhPublicKey: String,
    val browserSigningPublicKey: String,
    val expiresAtServerMs: Long,
) {
    /** Lowercase hex SHA-256 of the decoded 65-byte browser signing public point. */
    val signingKeyFingerprintHex: String
        get() = Hex.encode(
            MessageDigest.getInstance("SHA-256").digest(Base64Url.decode(browserSigningPublicKey)),
        )

    companion object {
        const val PROTOCOL_VERSION = "myexodus-browser-v1"
        const val MAX_LABEL_LENGTH = 80
        private val KEYS = listOf(
            "protocolVersion",
            "sessionId",
            "pairingCapability",
            "serverNonce",
            "deviceId",
            "browserFamily",
            "browserLabel",
            "browserEcdhPublicKey",
            "browserSigningPublicKey",
            "expiresAtServerMs",
        )
        private val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        private val FAMILIES = setOf("chromium", "firefox")
        private val CONTROL_CHARS = Regex("[\\u0000-\\u001f\\u007f]")

        // P-256 curve parameters (FIPS 186-4 D.1.2.3) for the explicit on-curve check.
        private val P = BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
        private val A = P.subtract(BigInteger.valueOf(3))
        private val B = BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16)

        fun parse(text: String): PairingQrPayload {
            val fields = requireExactObject(Json.parse(text), KEYS, "pairing QR")
            val protocolVersion = requireStringField(fields.getValue("protocolVersion"), "pairing QR.protocolVersion")
            if (protocolVersion != PROTOCOL_VERSION) {
                throw CryptoFormatException("pairing QR: unsupported protocolVersion")
            }
            val sessionId = requireStringField(fields.getValue("sessionId"), "pairing QR.sessionId")
            if (Base64Url.decode(sessionId).size != 24) {
                throw CryptoFormatException("pairing QR.sessionId: expected 192-bit base64url")
            }
            val pairingCapability = requireStringField(
                fields.getValue("pairingCapability"),
                "pairing QR.pairingCapability",
            )
            if (Base64Url.decode(pairingCapability).size != 32) {
                throw CryptoFormatException("pairing QR.pairingCapability: expected 256-bit base64url")
            }
            val serverNonce = requireStringField(fields.getValue("serverNonce"), "pairing QR.serverNonce")
            if (Base64Url.decode(serverNonce).size != 32) {
                throw CryptoFormatException("pairing QR.serverNonce: expected 256-bit base64url")
            }
            val deviceId = requireStringField(fields.getValue("deviceId"), "pairing QR.deviceId")
            if (!UUID_RE.matches(deviceId)) throw CryptoFormatException("pairing QR.deviceId: expected lowercase UUID")
            val browserFamily = requireStringField(fields.getValue("browserFamily"), "pairing QR.browserFamily")
            if (browserFamily !in FAMILIES) throw CryptoFormatException("pairing QR.browserFamily: unsupported")
            val browserLabel = requireStringField(fields.getValue("browserLabel"), "pairing QR.browserLabel")
            if (browserLabel.length > MAX_LABEL_LENGTH || CONTROL_CHARS.containsMatchIn(browserLabel)) {
                throw CryptoFormatException("pairing QR.browserLabel: invalid")
            }
            val browserEcdhPublicKey = requireStringField(
                fields.getValue("browserEcdhPublicKey"),
                "pairing QR.browserEcdhPublicKey",
            )
            requireP256Point(browserEcdhPublicKey, "pairing QR.browserEcdhPublicKey")
            val browserSigningPublicKey = requireStringField(
                fields.getValue("browserSigningPublicKey"),
                "pairing QR.browserSigningPublicKey",
            )
            requireP256Point(browserSigningPublicKey, "pairing QR.browserSigningPublicKey")
            val expiresAtServerMs = (fields.getValue("expiresAtServerMs") as? JsonValue.Num)?.value
                ?: throw CryptoFormatException("pairing QR.expiresAtServerMs: expected integer")
            if (expiresAtServerMs <= 0) throw CryptoFormatException("pairing QR.expiresAtServerMs: expected positive")
            return PairingQrPayload(
                protocolVersion = protocolVersion,
                sessionId = sessionId,
                pairingCapability = pairingCapability,
                serverNonce = serverNonce,
                deviceId = deviceId,
                browserFamily = browserFamily,
                browserLabel = browserLabel,
                browserEcdhPublicKey = browserEcdhPublicKey,
                browserSigningPublicKey = browserSigningPublicKey,
                expiresAtServerMs = expiresAtServerMs,
            )
        }

        private fun requireP256Point(text: String, what: String) {
            val bytes = Base64Url.decode(text)
            if (bytes.size != Ecdh.P256_UNCOMPRESSED_POINT_BYTES || bytes[0] != 0x04.toByte()) {
                throw CryptoFormatException("$what: expected an uncompressed P-256 point")
            }
            val x = BigInteger(1, bytes.copyOfRange(1, 33))
            val y = BigInteger(1, bytes.copyOfRange(33, 65))
            if (x >= P || y >= P) throw CryptoFormatException("$what: coordinate out of range")
            val lhs = y.multiply(y).mod(P)
            val rhs = x.multiply(x).multiply(x).add(A.multiply(x)).add(B).mod(P)
            if (lhs != rhs) throw CryptoFormatException("$what: point is not on P-256")
            Ecdh.publicKey(bytes)
        }
    }
}
