package com.example.myexodus.browser.policy

import android.content.Context
import androidx.core.content.edit
import com.example.myexodus.browser.crypto.AesGcm
import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.EnvelopeHeader
import com.example.myexodus.browser.crypto.Hkdf
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.requireArrayField
import com.example.myexodus.browser.crypto.requireExactObject
import com.example.myexodus.browser.crypto.requireRfc3339Utc
import com.example.myexodus.browser.crypto.requireStringField
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/** One device's signed envelope for [PendingPolicyPublication.policyRevision], with the request
 *  ID it was first sent under: a resend replays these exact bytes (§8.9 "the same request
 *  ID/body must return the original result"). */
data class PendingDevicePolicyRequest(
    val deviceId: String,
    val requestId: String,
    val envelope: JsonValue.Obj,
)

data class PendingPolicyPublication(
    val policyRevision: String,
    val policyEpoch: String,
    val androidPolicyKeyId: String,
    val issuedAtUtc: String,
    val requests: List<PendingDevicePolicyRequest>,
)

data class PolicyPublishRecord(
    val policyEpoch: String,
    val androidPolicyKeyId: String,
    val lastRevision: String?,
    val lastContentDigest: String?,
    val pending: PendingPolicyPublication?,
)

/**
 * The single revision allocator's persisted state (plan §8.9: one designated signing
 * installation per account). The pending publication is written before the first send so an
 * interrupted pass replays the same requests instead of allocating a second revision.
 */
@Singleton
class PolicyPublishStore @Inject constructor(
    @ApplicationContext context: Context,
) {
    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun read(accountUid: String): PolicyPublishRecord? {
        val text = prefs.getString(prefKey(accountUid), null) ?: return null
        return runCatching { parseRecord(text) }.getOrNull()
    }

    @Synchronized
    fun write(accountUid: String, record: PolicyPublishRecord) {
        prefs.edit { putString(prefKey(accountUid), Jcs.canonicalize(toJson(record))) }
    }

    /** A device paired with [contentDigestHex] as its initial snapshot (revision 1): the record
     *  remembers what the newly paired browser actually holds so the next pass can tell drift
     *  from no change. An in-flight publication keeps its own digest. */
    @Synchronized
    fun noteInitialContent(
        accountUid: String,
        policyEpoch: String,
        androidPolicyKeyId: String,
        contentDigestHex: String,
    ) {
        val existing = read(accountUid)
        val updated = if (existing != null && existing.policyEpoch == policyEpoch &&
            existing.androidPolicyKeyId == androidPolicyKeyId
        ) {
            if (existing.pending != null) return
            existing.copy(lastContentDigest = contentDigestHex)
        } else {
            PolicyPublishRecord(policyEpoch, androidPolicyKeyId, null, contentDigestHex, null)
        }
        write(accountUid, updated)
    }

    private fun toJson(record: PolicyPublishRecord): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf(
            "policyEpoch" to JsonValue.Str(record.policyEpoch),
            "androidPolicyKeyId" to JsonValue.Str(record.androidPolicyKeyId),
            "lastRevision" to (record.lastRevision?.let { JsonValue.Str(it) } ?: JsonValue.Null),
            "lastContentDigest" to (record.lastContentDigest?.let { JsonValue.Str(it) } ?: JsonValue.Null),
            "pending" to (record.pending?.let(::pendingToJson) ?: JsonValue.Null),
        )
    )

    private fun pendingToJson(pending: PendingPolicyPublication): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf(
            "policyRevision" to JsonValue.Str(pending.policyRevision),
            "policyEpoch" to JsonValue.Str(pending.policyEpoch),
            "androidPolicyKeyId" to JsonValue.Str(pending.androidPolicyKeyId),
            "issuedAtUtc" to JsonValue.Str(pending.issuedAtUtc),
            "requests" to JsonValue.Arr(
                pending.requests.map { request ->
                    JsonValue.Obj(
                        linkedMapOf(
                            "deviceId" to JsonValue.Str(request.deviceId),
                            "requestId" to JsonValue.Str(request.requestId),
                            "envelope" to request.envelope,
                        )
                    )
                }
            ),
        )
    )

    private fun parseRecord(text: String): PolicyPublishRecord {
        val fields = requireExactObject(Json.parse(text), RECORD_KEYS, "policy publish record")
        val policyEpoch = requireStringField(fields.getValue("policyEpoch"), "policy publish record.policyEpoch")
        val androidPolicyKeyId = requireStringField(
            fields.getValue("androidPolicyKeyId"),
            "policy publish record.androidPolicyKeyId",
        )
        val lastRevision = optionalRevision(fields.getValue("lastRevision"), "policy publish record.lastRevision")
        val lastContentDigest = optionalDigest(
            fields.getValue("lastContentDigest"),
            "policy publish record.lastContentDigest",
        )
        val pendingValue = fields.getValue("pending")
        val pending = if (pendingValue is JsonValue.Null) {
            null
        } else {
            parsePending(pendingValue, policyEpoch, androidPolicyKeyId)
        }
        return PolicyPublishRecord(policyEpoch, androidPolicyKeyId, lastRevision, lastContentDigest, pending)
    }

    private fun parsePending(
        value: JsonValue,
        recordEpoch: String,
        recordKeyId: String,
    ): PendingPolicyPublication {
        val fields = requireExactObject(value, PENDING_KEYS, "pending policy publication")
        val policyRevision = requireStringField(
            fields.getValue("policyRevision"),
            "pending policy publication.policyRevision",
        )
        Hkdf.parseRevision(policyRevision)
        val policyEpoch = requireStringField(fields.getValue("policyEpoch"), "pending policy publication.policyEpoch")
        val androidPolicyKeyId = requireStringField(
            fields.getValue("androidPolicyKeyId"),
            "pending policy publication.androidPolicyKeyId",
        )
        val issuedAtUtc = requireRfc3339Utc(
            requireStringField(fields.getValue("issuedAtUtc"), "pending policy publication.issuedAtUtc"),
            "pending policy publication.issuedAtUtc",
        )
        if (policyEpoch != recordEpoch || androidPolicyKeyId != recordKeyId) {
            throw CryptoFormatException("pending policy publication: epoch/key mismatch")
        }
        val requests = requireArrayField(
            fields.getValue("requests"),
            "pending policy publication.requests",
        ).mapIndexed { index, item ->
            parsePendingRequest(item, policyRevision, policyEpoch, issuedAtUtc, androidPolicyKeyId, index)
        }
        return PendingPolicyPublication(policyRevision, policyEpoch, androidPolicyKeyId, issuedAtUtc, requests)
    }

    private fun parsePendingRequest(
        value: JsonValue,
        expectedRevision: String,
        expectedEpoch: String,
        expectedIssuedAt: String,
        expectedKeyId: String,
        index: Int,
    ): PendingDevicePolicyRequest {
        val what = "pending policy publication.requests[$index]"
        val fields = requireExactObject(value, REQUEST_KEYS, what)
        val deviceId = requireStringField(fields.getValue("deviceId"), "$what.deviceId")
        if (!UUID_RE.matches(deviceId)) throw CryptoFormatException("$what.deviceId: expected lowercase UUID")
        val requestId = requireStringField(fields.getValue("requestId"), "$what.requestId")
        if (!UUID_RE.matches(requestId)) throw CryptoFormatException("$what.requestId: expected lowercase UUID")
        val envelopeFields = requireExactObject(fields.getValue("envelope"), ENVELOPE_KEYS, "$what.envelope")
        val header = EnvelopeHeader.fromJson(envelopeFields.getValue("header"))
        if (header.deviceId != deviceId || header.policyEpoch != expectedEpoch ||
            header.revision != expectedRevision || header.issuedAtUtc != expectedIssuedAt ||
            header.androidPolicyKeyId != expectedKeyId
        ) {
            throw CryptoFormatException("$what.envelope: header binding mismatch")
        }
        val ciphertext = requireStringField(envelopeFields.getValue("ciphertext"), "$what.envelope.ciphertext")
        if (Base64Url.decode(ciphertext).size < AesGcm.TAG_BYTES) {
            throw CryptoFormatException("$what.envelope.ciphertext: too short")
        }
        val envelope = JsonValue.Obj(
            linkedMapOf(
                "header" to envelopeFields.getValue("header"),
                "ciphertext" to JsonValue.Str(ciphertext),
            )
        )
        return PendingDevicePolicyRequest(deviceId, requestId, envelope)
    }

    private fun optionalRevision(value: JsonValue, what: String): String? =
        when (value) {
            is JsonValue.Null -> null
            else -> requireStringField(value, what).also { Hkdf.parseRevision(it) }
        }

    private fun optionalDigest(value: JsonValue, what: String): String? {
        if (value is JsonValue.Null) return null
        val text = requireStringField(value, what)
        if (!SHA256_RE.matches(text)) throw CryptoFormatException("$what: expected a SHA-256 hex digest")
        return text
    }

    private fun prefKey(accountUid: String): String = "$PREFIX$accountUid"

    private companion object {
        const val PREFS = "browser_policy_publish"
        const val PREFIX = "acct:"
        val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        val SHA256_RE = Regex("^[0-9a-f]{64}$")
        val RECORD_KEYS = listOf("policyEpoch", "androidPolicyKeyId", "lastRevision", "lastContentDigest", "pending")
        val PENDING_KEYS = listOf("policyRevision", "policyEpoch", "androidPolicyKeyId", "issuedAtUtc", "requests")
        val REQUEST_KEYS = listOf("deviceId", "requestId", "envelope")
        val ENVELOPE_KEYS = listOf("header", "ciphertext")
    }
}
