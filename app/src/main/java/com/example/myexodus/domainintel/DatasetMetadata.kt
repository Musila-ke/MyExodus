package com.example.myexodus.domainintel

import java.net.URI
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.PublicKey
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure verification for the signed TUF-style dataset chain (plan DR-07/§8.9/§10.2). No
 * Android or network dependency, so the whole trust path is unit-testable.
 *
 * Wire format: a JSON envelope `{format, payloadBase64, signatures:[{keyId, signatureBase64}]}`
 * whose signatures cover the exact decoded payload bytes (the same detached-signature shape as
 * the release-policy envelope, extended to a signature set so root changes can meet a 2-of-2
 * threshold). `keyId` is the lowercase hex SHA-256 of the SPKI DER key.
 *
 * Roles: root (pinned, threshold 2), timestamp, snapshot, targets (delegated release key,
 * threshold 1). Timestamp binds the snapshot payload hash, snapshot binds the targets payload
 * hash — a substituted or stale role document fails the chain, not just its own signature.
 */
object DatasetMetadata {

    private val SHA256_HEX = Regex("[0-9a-f]{64}")
    private val FILE_NAME = Regex("[a-z0-9._-]{1,64}")

    data class RolePolicy(val keyIds: Set<String>, val threshold: Int)

    data class TrustedRoot(
        val version: Long,
        val expiresAtUtc: Long,
        val keys: Map<String, PublicKey>,
        val roles: Map<String, RolePolicy>,
    ) {
        fun authorized(role: String): Pair<Map<String, PublicKey>, Int>? {
            val policy = roles[role] ?: return null
            val keys = policy.keyIds.mapNotNull { id -> keys[id]?.let { id to it } }.toMap()
            if (keys.size != policy.keyIds.size) return null
            return keys to policy.threshold
        }
    }

    data class VerifiedPayload(
        val role: String,
        val payload: JSONObject,
        val payloadBytes: ByteArray,
    )

    data class TimestampMeta(
        val version: Long,
        val expiresAtUtc: Long,
        val snapshotSha256: String,
        val snapshotVersion: Long,
    )

    data class SnapshotMeta(
        val version: Long,
        val expiresAtUtc: Long,
        val targetsSha256: String,
        val targetsVersion: Long,
    )

    data class DatasetTarget(
        val sequence: Long,
        val fileName: String,
        val url: String,
        val compressedSha256: String,
        val compressedSizeBytes: Long,
        val sha256: String,
        val sizeBytes: Long,
        val rows: Long,
        val schemaVersion: Int,
        val taxonomyVersion: Int,
        val minimumAppVersionCode: Int,
    )

    data class KillSwitch(
        val disabled: Boolean,
        val revokedSequences: Set<Long>,
        val reason: String?,
    ) {
        fun appliesTo(sequence: Long): Boolean = disabled || sequence in revokedSequences
    }

    data class TargetsMeta(
        val version: Long,
        val expiresAtUtc: Long,
        val dataset: DatasetTarget,
        val killSwitch: KillSwitch,
    )

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    fun keyIdOf(publicKey: PublicKey): String = sha256Hex(publicKey.encoded)

    fun decodePublicKey(base64: String): PublicKey? = runCatching {
        val der = Base64.getDecoder().decode(base64)
        KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der))
    }.getOrNull()

    /** Pinned trust anchors as a key-id → key map; empty when a constant fails to decode. */
    fun pinnedRootKeys(
        key1Base64: String = DatasetUpdateConfig.ROOT_PUBLIC_KEY_1_BASE64,
        key2Base64: String = DatasetUpdateConfig.ROOT_PUBLIC_KEY_2_BASE64,
    ): Map<String, PublicKey> {
        val k1 = decodePublicKey(key1Base64) ?: return emptyMap()
        val k2 = decodePublicKey(key2Base64) ?: return emptyMap()
        return mapOf(keyIdOf(k1) to k1, keyIdOf(k2) to k2)
    }

    /**
     * Verifies one envelope against an authorized key set. Every listed signature must be by a
     * distinct authorized key and must verify; at least [threshold] distinct signatures are
     * required. Returns null on any deviation (size, encoding, unknown key, bad signature).
     */
    fun verifyEnvelope(
        envelopeJson: String,
        authorizedKeys: Map<String, PublicKey>,
        threshold: Int,
    ): VerifiedPayload? {
        if (envelopeJson.toByteArray(Charsets.UTF_8).size > DatasetUpdateConfig.MAX_ENVELOPE_BYTES) {
            return null
        }
        return try {
            val envelope = JSONObject(envelopeJson)
            if (envelope.keys().asSequence().toSet() != setOf("format", "payloadBase64", "signatures")) {
                return null
            }
            if (envelope.getString("format") != DatasetUpdateConfig.ENVELOPE_FORMAT) return null
            val payloadBase64 = envelope.getString("payloadBase64")
            val payloadBytes = Base64.getDecoder().decode(payloadBase64)
            if (payloadBytes.isEmpty() || payloadBytes.size > DatasetUpdateConfig.MAX_PAYLOAD_BYTES) {
                return null
            }
            if (Base64.getEncoder().encodeToString(payloadBytes) != payloadBase64) return null
            val signatures = envelope.getJSONArray("signatures")
            if (signatures.length() < threshold || signatures.length() > MAX_SIGNATURES) return null
            val verifiedIds = HashSet<String>()
            for (i in 0 until signatures.length()) {
                val entry = signatures.getJSONObject(i)
                if (entry.keys().asSequence().toSet() != setOf("keyId", "signatureBase64")) return null
                val keyId = entry.getString("keyId")
                val key = authorizedKeys[keyId] ?: return null
                if (!verifiedIds.add(keyId)) return null // duplicate key never counts twice
                val signatureBase64 = entry.getString("signatureBase64")
                val signature = Base64.getDecoder().decode(signatureBase64)
                if (signature.isEmpty() || signature.size > DatasetUpdateConfig.MAX_SIGNATURE_BYTES) {
                    return null
                }
                if (Base64.getEncoder().encodeToString(signature) != signatureBase64) return null
                val verifier = Signature.getInstance("SHA256withECDSA")
                verifier.initVerify(key)
                verifier.update(payloadBytes)
                if (!verifier.verify(signature)) return null
            }
            if (verifiedIds.size < threshold) return null
            val body = JSONObject(String(payloadBytes, Charsets.UTF_8))
            val role = body.optString("role")
            VerifiedPayload(role, body, payloadBytes)
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Parses a verified root payload. [pinnedIds] is the trust anchor set: a root document is
     * always verified by the pinned keys, and must list exactly those pinned keys in the root
     * role. A rotation may introduce new role keys but must keep the 2-of-2 root threshold.
     * Role keys must all be present in [keys].
     */
    fun parseRoot(payload: JSONObject, pinnedIds: Set<String>?): TrustedRoot? {
        return try {
            if (payload.optInt("schemaVersion") != 1) return null
            if (payload.optString("role") != ROLE_ROOT) return null
            val version = positiveLong(payload, "version") ?: return null
            val expiresAt = positiveLong(payload, "expiresAtUtc") ?: return null
            if (expiresAt - System.currentTimeMillis() > DatasetUpdateConfig.PLANNED_EXPIRY_MAX_MS) return null
            val keyArray = payload.getJSONArray("keys")
            if (keyArray.length() !in 2..MAX_KEYS) return null
            val keys = HashMap<String, PublicKey>()
            for (i in 0 until keyArray.length()) {
                val entry = keyArray.getJSONObject(i)
                if (entry.keys().asSequence().toSet() != setOf("keyId", "publicKeyBase64")) return null
                val statedId = entry.getString("keyId")
                if (!SHA256_HEX.matches(statedId)) return null
                val key = decodePublicKey(entry.getString("publicKeyBase64")) ?: return null
                if (keyIdOf(key) != statedId) return null
                if (keys.put(statedId, key) != null) return null
            }
            val rolesObj = payload.getJSONObject("roles")
            if (rolesObj.keys().asSequence().toSet() != ROLE_NAMES) return null
            val roles = HashMap<String, RolePolicy>()
            for (name in ROLE_NAMES) {
                val roleObj = rolesObj.getJSONObject(name)
                if (roleObj.keys().asSequence().toSet() != setOf("keyIds", "threshold")) return null
                val threshold = roleObj.opt("threshold") as? Int ?: return null
                val idArray = roleObj.getJSONArray("keyIds")
                if (idArray.length() < 1 || idArray.length() > MAX_KEYS) return null
                val ids = HashSet<String>()
                for (j in 0 until idArray.length()) {
                    val id = idArray.getString(j)
                    if (!keys.containsKey(id)) return null
                    if (!ids.add(id)) return null
                }
                if (threshold !in 1..ids.size) return null
                roles[name] = RolePolicy(ids, threshold)
            }
            if (roles[ROLE_ROOT]?.threshold != ROOT_THRESHOLD) return null
            if (pinnedIds != null && roles[ROLE_ROOT]?.keyIds != pinnedIds) return null
            TrustedRoot(version, expiresAt, keys, roles)
        } catch (e: Exception) {
            null
        }
    }

    fun parseTimestamp(payload: JSONObject): TimestampMeta? {
        if (!hasExactRole(payload, ROLE_TIMESTAMP)) return null
        return try {
            if (payload.keys().asSequence().toSet() !=
                setOf("schemaVersion", "role", "version", "expiresAtUtc", "snapshotSha256", "snapshotVersion")
            ) {
                return null
            }
            TimestampMeta(
                version = positiveLong(payload, "version") ?: return null,
                expiresAtUtc = positiveLong(payload, "expiresAtUtc") ?: return null,
                snapshotSha256 = payload.getString("snapshotSha256").takeIf(SHA256_HEX::matches)
                    ?: return null,
                snapshotVersion = positiveLong(payload, "snapshotVersion") ?: return null,
            )
        } catch (e: Exception) {
            null
        }
    }

    fun parseSnapshot(payload: JSONObject): SnapshotMeta? {
        if (!hasExactRole(payload, ROLE_SNAPSHOT)) return null
        return try {
            if (payload.keys().asSequence().toSet() !=
                setOf("schemaVersion", "role", "version", "expiresAtUtc", "targetsSha256", "targetsVersion")
            ) {
                return null
            }
            SnapshotMeta(
                version = positiveLong(payload, "version") ?: return null,
                expiresAtUtc = positiveLong(payload, "expiresAtUtc") ?: return null,
                targetsSha256 = payload.getString("targetsSha256").takeIf(SHA256_HEX::matches)
                    ?: return null,
                targetsVersion = positiveLong(payload, "targetsVersion") ?: return null,
            )
        } catch (e: Exception) {
            null
        }
    }

    fun parseTargets(payload: JSONObject, repository: String): TargetsMeta? {
        if (!hasExactRole(payload, ROLE_TARGETS)) return null
        return try {
            if (payload.keys().asSequence().toSet() !=
                setOf("schemaVersion", "role", "version", "expiresAtUtc", "dataset", "killSwitch")
            ) {
                return null
            }
            val version = positiveLong(payload, "version") ?: return null
            val expiresAt = positiveLong(payload, "expiresAtUtc") ?: return null
            val ds = payload.getJSONObject("dataset")
            if (ds.keys().asSequence().toSet() != DATASET_KEYS) return null
            val sequence = positiveLong(ds, "sequence") ?: return null
            val fileName = ds.getString("fileName")
            if (!FILE_NAME.matches(fileName) || fileName != "domain_dataset_$sequence.db") return null
            val url = ds.getString("url")
            if (!isAllowedDatasetUrl(url, repository, sequence, fileName)) return null
            val compressedSha256 = ds.getString("compressedSha256").takeIf(SHA256_HEX::matches)
                ?: return null
            val compressedSize = positiveLong(ds, "compressedSizeBytes") ?: return null
            if (compressedSize > DatasetUpdateConfig.MAX_COMPRESSED_BYTES) return null
            val sha256 = ds.getString("sha256").takeIf(SHA256_HEX::matches) ?: return null
            val sizeBytes = positiveLong(ds, "sizeBytes") ?: return null
            if (sizeBytes > DatasetUpdateConfig.MAX_UNCOMPRESSED_BYTES) return null
            if (sizeBytes > compressedSize * DatasetUpdateConfig.MAX_DECOMPRESSION_RATIO) return null
            val rows = positiveLong(ds, "rows") ?: return null
            if (rows > DatasetUpdateConfig.MAX_ROWS) return null
            val schemaVersion = ds.opt("schemaVersion") as? Int ?: return null
            val taxonomyVersion = ds.opt("taxonomyVersion") as? Int ?: return null
            val minimumAppVersionCode = ds.opt("minimumAppVersionCode") as? Int ?: return null
            if (minimumAppVersionCode < 0) return null
            val ks = payload.getJSONObject("killSwitch")
            if (ks.keys().asSequence().toSet() != KILL_KEYS) return null
            val disabled = ks.opt("disabled") as? Boolean ?: return null
            val revoked = HashSet<Long>()
            val revokedArray: JSONArray = ks.getJSONArray("revokedSequences")
            if (revokedArray.length() > MAX_REVOKED) return null
            for (i in 0 until revokedArray.length()) {
                val seq = (revokedArray.get(i) as? Number)?.toLong() ?: return null
                if (seq <= 0 || seq > MAX_SEQUENCE) return null
                revoked.add(seq)
            }
            val rawReason = ks.opt("reason")
            val reason = when {
                rawReason == null || rawReason == JSONObject.NULL -> null
                rawReason is String && rawReason.length <= MAX_REASON_CHARS &&
                    rawReason.none { it.isISOControl() } -> rawReason
                else -> return null
            }
            TargetsMeta(
                version = version,
                expiresAtUtc = expiresAt,
                dataset = DatasetTarget(
                    sequence = sequence,
                    fileName = fileName,
                    url = url,
                    compressedSha256 = compressedSha256,
                    compressedSizeBytes = compressedSize,
                    sha256 = sha256,
                    sizeBytes = sizeBytes,
                    rows = rows,
                    schemaVersion = schemaVersion,
                    taxonomyVersion = taxonomyVersion,
                    minimumAppVersionCode = minimumAppVersionCode,
                ),
                killSwitch = KillSwitch(disabled, revoked, reason),
            )
        } catch (e: Exception) {
            null
        }
    }

    /** Same host/repository/version-pinned shape the APK channel enforces (plan §8.2). */
    fun isAllowedDatasetUrl(url: String, repository: String, sequence: Long, fileName: String): Boolean {
        if (repository.isBlank()) return false
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        if (!uri.rawAuthority.equals("github.com", ignoreCase = true)) return false
        if (uri.userInfo != null || uri.query != null || uri.fragment != null) return false
        val expected = "/$repository/releases/download/dataset-v$sequence/$fileName.gz"
        return uri.rawPath == expected
    }

    private fun hasExactRole(payload: JSONObject, role: String): Boolean =
        payload.optInt("schemaVersion") == 1 && payload.optString("role") == role

    private fun positiveLong(obj: JSONObject, key: String): Long? {
        val value = when (val raw = obj.opt(key)) {
            is Int -> raw.toLong()
            is Long -> raw.toLong()
            else -> return null
        }
        return value.takeIf { it in 1..MAX_SEQUENCE }
    }

    const val ROLE_ROOT = "root"
    const val ROLE_TIMESTAMP = "timestamp"
    const val ROLE_SNAPSHOT = "snapshot"
    const val ROLE_TARGETS = "targets"
    const val ROOT_THRESHOLD = 2

    private val ROLE_NAMES = setOf(ROLE_ROOT, ROLE_TIMESTAMP, ROLE_SNAPSHOT, ROLE_TARGETS)
    private val DATASET_KEYS = setOf(
        "sequence", "fileName", "url", "compressedSha256", "compressedSizeBytes",
        "sha256", "sizeBytes", "rows", "schemaVersion", "taxonomyVersion", "minimumAppVersionCode",
    )
    private val KILL_KEYS = setOf("disabled", "revokedSequences", "reason")

    private const val MAX_SIGNATURES = 8
    private const val MAX_KEYS = 8
    private const val MAX_REVOKED = 64
    private const val MAX_REASON_CHARS = 64
    private const val MAX_SEQUENCE = Long.MAX_VALUE / 4
}
