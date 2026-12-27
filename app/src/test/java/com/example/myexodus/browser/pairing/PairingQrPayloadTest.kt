package com.example.myexodus.browser.pairing

import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Hex
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.JsonValue
import java.security.MessageDigest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PairingQrPayloadTest {

    private fun qrFields(overrides: Map<String, JsonValue> = emptyMap()): JsonValue.Obj {
        val fields = linkedMapOf(
            "protocolVersion" to JsonValue.Str("myexodus-browser-v1"),
            "sessionId" to JsonValue.Str("mTcWwd6jYwE9e1VT9U1dYbhRuowvdbqg"),
            "pairingCapability" to JsonValue.Str(Base64Url.encode(ByteArray(32) { (it + 1).toByte() })),
            "serverNonce" to JsonValue.Str("avJ-J5-aIkylMhCQQFOnSoy6PobEToeSed3QQW8YiP4"),
            "deviceId" to JsonValue.Str("7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f"),
            "browserFamily" to JsonValue.Str("chromium"),
            "browserLabel" to JsonValue.Str("Chrome on MacBook"),
            "browserEcdhPublicKey" to JsonValue.Str(BROWSER_ECDH),
            "browserSigningPublicKey" to JsonValue.Str(BROWSER_SIGNING),
            "expiresAtServerMs" to JsonValue.Num(1_900_000_000_000L),
        )
        fields.putAll(overrides)
        return JsonValue.Obj(fields)
    }

    private fun qrText(overrides: Map<String, JsonValue> = emptyMap()): String = Jcs.canonicalize(qrFields(overrides))

    @Test
    fun parsesTheTenFieldPayloadAndDerivesTheSigningKeyFingerprint() {
        val qr = PairingQrPayload.parse(qrText())
        assertEquals("myexodus-browser-v1", qr.protocolVersion)
        assertEquals("mTcWwd6jYwE9e1VT9U1dYbhRuowvdbqg", qr.sessionId)
        assertEquals(32, Base64Url.decode(qr.pairingCapability).size)
        assertEquals("avJ-J5-aIkylMhCQQFOnSoy6PobEToeSed3QQW8YiP4", qr.serverNonce)
        assertEquals("7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f", qr.deviceId)
        assertEquals("chromium", qr.browserFamily)
        assertEquals("Chrome on MacBook", qr.browserLabel)
        assertEquals(BROWSER_ECDH, qr.browserEcdhPublicKey)
        assertEquals(BROWSER_SIGNING, qr.browserSigningPublicKey)
        assertEquals(1_900_000_000_000L, qr.expiresAtServerMs)
        val expectedFingerprint = Hex.encode(
            MessageDigest.getInstance("SHA-256").digest(Base64Url.decode(BROWSER_SIGNING)),
        )
        assertEquals(expectedFingerprint, qr.signingKeyFingerprintHex)
        assertEquals(64, qr.signingKeyFingerprintHex.length)
    }

    @Test
    fun rejectsEveryFieldThatBreaksTheFrozenContract() {
        val cases = mapOf(
            "protocol" to mapOf("protocolVersion" to JsonValue.Str("myexodus-browser-v2")),
            "session id length" to mapOf("sessionId" to JsonValue.Str("AAAA")),
            "capability length" to mapOf("pairingCapability" to JsonValue.Str("AAAA")),
            "nonce length" to mapOf("serverNonce" to JsonValue.Str("AAAA")),
            "family" to mapOf("browserFamily" to JsonValue.Str("safari")),
            "label control char" to mapOf("browserLabel" to JsonValue.Str("Chrome\nMacBook")),
            "label too long" to mapOf("browserLabel" to JsonValue.Str("x".repeat(81))),
            "device id form" to mapOf("deviceId" to JsonValue.Str("7B0E6C3A-2F1D-4A6E-9C5B-1A2B3C4D5E6F")),
            "expiry" to mapOf("expiresAtServerMs" to JsonValue.Num(0)),
            "ecdh point" to mapOf("browserEcdhPublicKey" to JsonValue.Str(Base64Url.encode(ByteArray(65) { 4 }))),
            "signing not on curve" to mapOf(
                "browserSigningPublicKey" to JsonValue.Str(
                    Base64Url.decode(BROWSER_SIGNING).copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }.let(Base64Url::encode),
                ),
            ),
            "signing uncompressed form" to mapOf(
                "browserSigningPublicKey" to JsonValue.Str(
                    Base64Url.encode(Base64Url.decode(BROWSER_SIGNING).copyOf().also { it[0] = 2 }),
                ),
            ),
        )
        for ((name, overrides) in cases) {
            assertThrows(name, CryptoFormatException::class.java) { PairingQrPayload.parse(qrText(overrides)) }
        }
    }

    @Test
    fun rejectsMissingAndUnknownFieldsAndNonJsonInput() {
        val missing = qrFields().value.toMutableMap().also { it.remove("browserLabel") }
        assertThrows(CryptoFormatException::class.java) {
            PairingQrPayload.parse(Jcs.canonicalize(JsonValue.Obj(missing)))
        }
        val extra = qrFields().value.toMutableMap().also { it["accountUid"] = JsonValue.Str("uid-injected") }
        assertThrows(CryptoFormatException::class.java) {
            PairingQrPayload.parse(Jcs.canonicalize(JsonValue.Obj(extra)))
        }
        assertThrows(CryptoFormatException::class.java) { PairingQrPayload.parse("not a pairing code") }
    }

    private companion object {
        const val BROWSER_ECDH =
            "BMZn1qyCW27jIasQP47G4RKhj-UWTSJv488gf768L0ajcuAatMXcVydJFSpIPqgExHBpWBBxRzyEqIIxzkYH-Dg"
        const val BROWSER_SIGNING =
            "BHZ7K5hW7zOJubHCudCSAmROhbaNHxkGoy8_Pq5MLGOV-EJ0naDIwiElpuumOWTIgQkuk9xKZNKewJcgz1XPyQU"
    }
}
