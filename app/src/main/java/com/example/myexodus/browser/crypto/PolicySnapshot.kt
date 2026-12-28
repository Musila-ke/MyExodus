package com.example.myexodus.browser.crypto

import java.security.MessageDigest

data class CategoryToggles(val adult: Boolean, val gambling: Boolean, val social: Boolean)

data class PersonalRestriction(val ruleId: String, val domain: String, val expiresAtUtc: String?)

data class PolicySnapshot(
    val schemaVersion: Long,
    val accountUid: String,
    val deviceId: String,
    val policyEpoch: String,
    val revision: String,
    val issuedAtUtc: String,
    val categoryToggles: CategoryToggles,
    val youtubeRestricted: Boolean,
    val personalRestrictions: List<PersonalRestriction>,
    val allowList: List<String>,
) {
    fun toJson(): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf(
            "schemaVersion" to JsonValue.Num(schemaVersion),
            "accountUid" to JsonValue.Str(accountUid),
            "deviceId" to JsonValue.Str(deviceId),
            "policyEpoch" to JsonValue.Str(policyEpoch),
            "revision" to JsonValue.Str(revision),
            "issuedAtUtc" to JsonValue.Str(issuedAtUtc),
            "categoryToggles" to JsonValue.Obj(
                linkedMapOf(
                    "adult" to JsonValue.Bool(categoryToggles.adult),
                    "gambling" to JsonValue.Bool(categoryToggles.gambling),
                    "social" to JsonValue.Bool(categoryToggles.social),
                )
            ),
            "youtubeRestricted" to JsonValue.Bool(youtubeRestricted),
            "personalRestrictions" to JsonValue.Arr(
                personalRestrictions.map { restriction ->
                    JsonValue.Obj(
                        linkedMapOf(
                            "ruleId" to JsonValue.Str(restriction.ruleId),
                            "domain" to JsonValue.Str(restriction.domain),
                            "expiresAtUtc" to (restriction.expiresAtUtc?.let { JsonValue.Str(it) } ?: JsonValue.Null),
                        )
                    )
                }
            ),
            "allowList" to JsonValue.Arr(allowList.map { JsonValue.Str(it) }),
        )
    )

    fun jcsText(): String = Jcs.canonicalize(toJson())

    fun jcsBytes(): ByteArray = jcsText().toByteArray(Charsets.UTF_8)

    fun digestHex(): String = Hex.encode(MessageDigest.getInstance("SHA-256").digest(jcsBytes()))

    companion object {
        const val SCHEMA_VERSION = 1L
        private val KEYS = listOf(
            "schemaVersion",
            "accountUid",
            "deviceId",
            "policyEpoch",
            "revision",
            "issuedAtUtc",
            "categoryToggles",
            "youtubeRestricted",
            "personalRestrictions",
            "allowList",
        )
        private val TOGGLE_KEYS = listOf("adult", "gambling", "social")
        private val RESTRICTION_KEYS = listOf("ruleId", "domain", "expiresAtUtc")

        fun fromJson(value: JsonValue): PolicySnapshot {
            val fields = requireExactObject(value, KEYS, "policy")
            val schemaVersion = requireIntegerField(fields.getValue("schemaVersion"), "policy.schemaVersion")
            if (schemaVersion != SCHEMA_VERSION) throw CryptoFormatException("policy: unsupported schemaVersion")
            val revision = requireStringField(fields.getValue("revision"), "policy.revision")
            Hkdf.parseRevision(revision)
            val toggleFields = requireExactObject(fields.getValue("categoryToggles"), TOGGLE_KEYS, "policy.categoryToggles")
            val personalRestrictions = requireArrayField(fields.getValue("personalRestrictions"), "policy.personalRestrictions")
                .mapIndexed { index, item ->
                    val what = "policy.personalRestrictions[$index]"
                    val restriction = requireExactObject(item, RESTRICTION_KEYS, what)
                    val ruleId = requireStringField(restriction.getValue("ruleId"), "$what.ruleId")
                    val domain = requireStringField(restriction.getValue("domain"), "$what.domain")
                    val expiresValue = restriction.getValue("expiresAtUtc")
                    val expiresAtUtc = if (expiresValue is JsonValue.Null) {
                        null
                    } else {
                        requireRfc3339Utc(requireStringField(expiresValue, "$what.expiresAtUtc"), "$what.expiresAtUtc")
                    }
                    PersonalRestriction(ruleId, domain, expiresAtUtc)
                }
            val allowList = requireArrayField(fields.getValue("allowList"), "policy.allowList").mapIndexed { index, item ->
                requireStringField(item, "policy.allowList[$index]")
            }
            return PolicySnapshot(
                schemaVersion = schemaVersion,
                accountUid = requireStringField(fields.getValue("accountUid"), "policy.accountUid"),
                deviceId = requireStringField(fields.getValue("deviceId"), "policy.deviceId"),
                policyEpoch = requireStringField(fields.getValue("policyEpoch"), "policy.policyEpoch"),
                revision = revision,
                issuedAtUtc = requireRfc3339Utc(
                    requireStringField(fields.getValue("issuedAtUtc"), "policy.issuedAtUtc"),
                    "policy.issuedAtUtc",
                ),
                categoryToggles = CategoryToggles(
                    adult = requireBooleanField(toggleFields.getValue("adult"), "policy.categoryToggles.adult"),
                    gambling = requireBooleanField(toggleFields.getValue("gambling"), "policy.categoryToggles.gambling"),
                    social = requireBooleanField(toggleFields.getValue("social"), "policy.categoryToggles.social"),
                ),
                youtubeRestricted = requireBooleanField(
                    fields.getValue("youtubeRestricted"),
                    "policy.youtubeRestricted",
                ),
                personalRestrictions = personalRestrictions,
                allowList = allowList,
            )
        }
    }
}

data class SignedPolicyPayload(val policy: PolicySnapshot, val signature: String) {
    fun toJson(): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf("policy" to policy.toJson(), "signature" to JsonValue.Str(signature))
    )

    companion object {
        private val KEYS = listOf("policy", "signature")

        fun fromJson(value: JsonValue): SignedPolicyPayload {
            val fields = requireExactObject(value, KEYS, "signed policy payload")
            val signature = requireStringField(fields.getValue("signature"), "signed policy payload.signature")
            if (Base64Url.decode(signature).size != P1363.SIGNATURE_BYTES) {
                throw CryptoFormatException("signed policy payload: signature must be a 64-byte P1363 signature")
            }
            return SignedPolicyPayload(PolicySnapshot.fromJson(fields.getValue("policy")), signature)
        }
    }
}
