package com.example.myexodus.browser.crypto

data class EnvelopeHeader(
    val protocol: String,
    val accountUid: String,
    val deviceId: String,
    val policyEpoch: String,
    val revision: String,
    val schemaVersion: Long,
    val issuedAtUtc: String,
    val androidPolicyKeyId: String,
    val ephemeralEcdhPublicKey: String,
    val nonce: String,
) {
    fun toJson(): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf(
            "protocol" to JsonValue.Str(protocol),
            "accountUid" to JsonValue.Str(accountUid),
            "deviceId" to JsonValue.Str(deviceId),
            "policyEpoch" to JsonValue.Str(policyEpoch),
            "revision" to JsonValue.Str(revision),
            "schemaVersion" to JsonValue.Num(schemaVersion),
            "issuedAtUtc" to JsonValue.Str(issuedAtUtc),
            "androidPolicyKeyId" to JsonValue.Str(androidPolicyKeyId),
            "ephemeralEcdhPublicKey" to JsonValue.Str(ephemeralEcdhPublicKey),
            "nonce" to JsonValue.Str(nonce),
        )
    )

    fun aad(): ByteArray = Jcs.canonicalize(toJson()).toByteArray(Charsets.UTF_8)

    companion object {
        const val PROTOCOL = "myexodus-browser-v1"
        const val SCHEMA_VERSION = 1L
        private val KEYS = listOf(
            "protocol",
            "accountUid",
            "deviceId",
            "policyEpoch",
            "revision",
            "schemaVersion",
            "issuedAtUtc",
            "androidPolicyKeyId",
            "ephemeralEcdhPublicKey",
            "nonce",
        )

        fun fromJson(value: JsonValue): EnvelopeHeader {
            val fields = requireExactObject(value, KEYS, "envelope header")
            val header = EnvelopeHeader(
                protocol = requireStringField(fields.getValue("protocol"), "envelope header.protocol"),
                accountUid = requireStringField(fields.getValue("accountUid"), "envelope header.accountUid"),
                deviceId = requireStringField(fields.getValue("deviceId"), "envelope header.deviceId"),
                policyEpoch = requireStringField(fields.getValue("policyEpoch"), "envelope header.policyEpoch"),
                revision = requireStringField(fields.getValue("revision"), "envelope header.revision"),
                schemaVersion = requireIntegerField(fields.getValue("schemaVersion"), "envelope header.schemaVersion"),
                issuedAtUtc = requireRfc3339Utc(
                    requireStringField(fields.getValue("issuedAtUtc"), "envelope header.issuedAtUtc"),
                    "envelope header.issuedAtUtc",
                ),
                androidPolicyKeyId = requireStringField(
                    fields.getValue("androidPolicyKeyId"),
                    "envelope header.androidPolicyKeyId",
                ),
                ephemeralEcdhPublicKey = requireUncompressedPointBase64Url(
                    requireStringField(fields.getValue("ephemeralEcdhPublicKey"), "envelope header.ephemeralEcdhPublicKey"),
                    "envelope header.ephemeralEcdhPublicKey",
                ),
                nonce = requireStringField(fields.getValue("nonce"), "envelope header.nonce"),
            )
            if (header.protocol != PROTOCOL) throw CryptoFormatException("envelope header: unsupported protocol")
            if (header.schemaVersion != SCHEMA_VERSION) {
                throw CryptoFormatException("envelope header: unsupported schemaVersion")
            }
            Hkdf.parseRevision(header.revision)
            if (Base64Url.decode(header.nonce).size != AesGcm.NONCE_BYTES) {
                throw CryptoFormatException("envelope header: nonce must be 12 bytes")
            }
            return header
        }
    }
}

enum class RevisionDecision(val wireValue: String) {
    ACTIVATE("activate"),
    IDEMPOTENT_REFRESH("idempotent_refresh"),
    INTEGRITY_FAILURE("integrity_failure"),
    REVISION_LOWER_REJECTED("revision_lower_rejected"),
}

fun compareRevisions(a: String, b: String): Int = Hkdf.parseRevision(a).compareTo(Hkdf.parseRevision(b))

fun decideRevision(
    currentRevision: String,
    currentPolicyDigestHex: String,
    envelopeRevision: String,
    envelopePolicyDigestHex: String,
): RevisionDecision {
    val comparison = compareRevisions(envelopeRevision, currentRevision)
    if (comparison < 0) return RevisionDecision.REVISION_LOWER_REJECTED
    if (comparison > 0) return RevisionDecision.ACTIVATE
    return if (envelopePolicyDigestHex == currentPolicyDigestHex) {
        RevisionDecision.IDEMPOTENT_REFRESH
    } else {
        RevisionDecision.INTEGRITY_FAILURE
    }
}
