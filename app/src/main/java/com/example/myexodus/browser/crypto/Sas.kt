package com.example.myexodus.browser.crypto

import java.security.MessageDigest

data class SasTranscript(
    val protocol: String,
    val sessionId: String,
    val serverNonce: String,
    val accountUid: String,
    val deviceId: String,
    val browserFamily: String,
    val browserEcdhPublicKey: String,
    val browserSigningPublicKey: String,
    val androidPolicyKeyId: String,
    val androidPolicyPublicKey: String,
    val policyEpoch: String,
    val initialPolicyRevision: String,
    val initialPolicyDigest: String,
) {
    fun toJson(): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf(
            "protocol" to JsonValue.Str(protocol),
            "sessionId" to JsonValue.Str(sessionId),
            "serverNonce" to JsonValue.Str(serverNonce),
            "accountUid" to JsonValue.Str(accountUid),
            "deviceId" to JsonValue.Str(deviceId),
            "browserFamily" to JsonValue.Str(browserFamily),
            "browserEcdhPublicKey" to JsonValue.Str(browserEcdhPublicKey),
            "browserSigningPublicKey" to JsonValue.Str(browserSigningPublicKey),
            "androidPolicyKeyId" to JsonValue.Str(androidPolicyKeyId),
            "androidPolicyPublicKey" to JsonValue.Str(androidPolicyPublicKey),
            "policyEpoch" to JsonValue.Str(policyEpoch),
            "initialPolicyRevision" to JsonValue.Str(initialPolicyRevision),
            "initialPolicyDigest" to JsonValue.Str(initialPolicyDigest),
        )
    )

    companion object {
        const val PROTOCOL = "myexodus-browser-v1"
        private val KEYS = listOf(
            "protocol",
            "sessionId",
            "serverNonce",
            "accountUid",
            "deviceId",
            "browserFamily",
            "browserEcdhPublicKey",
            "browserSigningPublicKey",
            "androidPolicyKeyId",
            "androidPolicyPublicKey",
            "policyEpoch",
            "initialPolicyRevision",
            "initialPolicyDigest",
        )
        private val DIGEST_HEX = Regex("^[0-9a-f]{64}$")

        fun fromJson(value: JsonValue): SasTranscript {
            val fields = requireExactObject(value, KEYS, "SAS transcript")
            val transcript = SasTranscript(
                protocol = requireStringField(fields.getValue("protocol"), "SAS transcript.protocol"),
                sessionId = requireStringField(fields.getValue("sessionId"), "SAS transcript.sessionId"),
                serverNonce = requireStringField(fields.getValue("serverNonce"), "SAS transcript.serverNonce"),
                accountUid = requireStringField(fields.getValue("accountUid"), "SAS transcript.accountUid"),
                deviceId = requireStringField(fields.getValue("deviceId"), "SAS transcript.deviceId"),
                browserFamily = requireStringField(fields.getValue("browserFamily"), "SAS transcript.browserFamily"),
                browserEcdhPublicKey = requireUncompressedPointBase64Url(
                    requireStringField(fields.getValue("browserEcdhPublicKey"), "SAS transcript.browserEcdhPublicKey"),
                    "SAS transcript.browserEcdhPublicKey",
                ),
                browserSigningPublicKey = requireUncompressedPointBase64Url(
                    requireStringField(fields.getValue("browserSigningPublicKey"), "SAS transcript.browserSigningPublicKey"),
                    "SAS transcript.browserSigningPublicKey",
                ),
                androidPolicyKeyId = requireStringField(
                    fields.getValue("androidPolicyKeyId"),
                    "SAS transcript.androidPolicyKeyId",
                ),
                androidPolicyPublicKey = requireUncompressedPointBase64Url(
                    requireStringField(fields.getValue("androidPolicyPublicKey"), "SAS transcript.androidPolicyPublicKey"),
                    "SAS transcript.androidPolicyPublicKey",
                ),
                policyEpoch = requireStringField(fields.getValue("policyEpoch"), "SAS transcript.policyEpoch"),
                initialPolicyRevision = requireStringField(
                    fields.getValue("initialPolicyRevision"),
                    "SAS transcript.initialPolicyRevision",
                ),
                initialPolicyDigest = requireStringField(
                    fields.getValue("initialPolicyDigest"),
                    "SAS transcript.initialPolicyDigest",
                ),
            )
            if (transcript.protocol != PROTOCOL) throw CryptoFormatException("SAS transcript: unsupported protocol")
            Hkdf.parseRevision(transcript.initialPolicyRevision)
            if (!DIGEST_HEX.matches(transcript.initialPolicyDigest)) {
                throw CryptoFormatException("SAS transcript: initialPolicyDigest must be lowercase hex SHA-256")
            }
            return transcript
        }
    }
}

data class SasResult(val jcs: String, val digestHex: String, val code: String)

object Sas {
    const val LABEL = "MYEXODUS-PAIR-SAS-V1\n"

    fun compute(transcript: SasTranscript): SasResult {
        val jcs = Jcs.canonicalize(transcript.toJson())
        val digest = MessageDigest.getInstance("SHA-256").digest((LABEL + jcs).toByteArray(Charsets.UTF_8))
        val n = ((digest[0].toLong() and 0xff) shl 24) or
            ((digest[1].toLong() and 0xff) shl 16) or
            ((digest[2].toLong() and 0xff) shl 8) or
            (digest[3].toLong() and 0xff)
        val code = (n % 100_000_000L).toString().padStart(8, '0')
        return SasResult(jcs, Hex.encode(digest), code)
    }
}
