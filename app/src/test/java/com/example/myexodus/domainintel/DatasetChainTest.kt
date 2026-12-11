package com.example.myexodus.domainintel

import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Plan §8.9/DR-07 chain binding rules: a fully signed chain with exact timestamp→snapshot→
 * targets payload-hash binding verifies; any broken binding, version floor, expiry, schema,
 * or app-version gate rejects with its closed code and never partially applies.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DatasetChainTest {

    private val rootKeys: List<KeyPair> = listOf(newKey(), newKey())
    private val releaseKey: KeyPair = newKey()

    @Test
    fun validChain_isVerified() {
        val (timestamp, snapshot, targets) = chain(targetsPayload())
        val outcome = DatasetChain.verify(
            root = root(), timestampEnvelope = timestamp, snapshotEnvelope = snapshot,
            targetsEnvelope = targets, repository = REPOSITORY, floors = DatasetChain.VersionFloors(),
            nowUtc = now(), appVersionCode = 100,
        )
        val verified = outcome as DatasetChain.Outcome.Verified
        assertEquals(2L, verified.timestampVersion)
        assertEquals(2L, verified.snapshotVersion)
        assertEquals(2L, verified.targetsVersion)
        assertEquals(2L, verified.targets.dataset.sequence)
        assertTrue(verified.expiresAtUtc > now() + 29L * 24 * 3600 * 1000)
    }

    @Test
    fun brokenPayloadBindings_reject() {
        val targetsPayload = targetsPayload()
        val targets = sign(targetsPayload, releaseKey)

        val badSnapshot = snapshotPayload(
            targetsSha256 = "c".repeat(64), targetsVersion = 2,
        )
        val snapshot = sign(badSnapshot, releaseKey)
        val timestamp = sign(timestampPayload(DatasetMetadata.sha256Hex(snapshot.second)), releaseKey)
        assertEquals(
            "metadata_binding",
            (DatasetChain.verify(
                root(), timestamp.first, snapshot.first, targets.first, REPOSITORY,
                DatasetChain.VersionFloors(), now(), 100,
            ) as DatasetChain.Outcome.Rejected).code,
        )

        val goodSnapshot = sign(snapshotPayload(DatasetMetadata.sha256Hex(targets.second)), releaseKey)
        val badTimestamp = sign(timestampPayload("d".repeat(64)), releaseKey)
        assertEquals(
            "metadata_binding",
            (DatasetChain.verify(
                root(), badTimestamp.first, goodSnapshot.first, targets.first, REPOSITORY,
                DatasetChain.VersionFloors(), now(), 100,
            ) as DatasetChain.Outcome.Rejected).code,
        )
    }

    @Test
    fun versionFloors_rejectRollback() {
        val (timestamp, snapshot, targets) = chain(targetsPayload())
        val rejected = DatasetChain.verify(
            root(), timestamp, snapshot, targets, REPOSITORY,
            DatasetChain.VersionFloors(timestamp = 3, targets = 3), now(), 100,
        ) as DatasetChain.Outcome.Rejected
        assertEquals("metadata_rollback", rejected.code)
    }

    @Test
    fun expiredRole_rejectsChain() {
        val (timestamp, snapshot, targets) = chain(
            targetsPayload(),
            timestampExpiry = now() - 1000,
        )
        val rejected = DatasetChain.verify(
            root(), timestamp, snapshot, targets, REPOSITORY,
            DatasetChain.VersionFloors(), now(), 100,
        ) as DatasetChain.Outcome.Rejected
        assertEquals("metadata_expired", rejected.code)
    }

    @Test
    fun unsupportedSchemaAndAppGate_reject() {
        val (schemaTimestamp, schemaSnapshot, schemaTargets) = chain(
            targetsPayload(schemaVersion = DatasetUpdateConfig.SUPPORTED_DATASET_SCHEMA + 1),
        )
        assertEquals(
            "unsupported_schema",
            (DatasetChain.verify(
                root(), schemaTimestamp, schemaSnapshot, schemaTargets, REPOSITORY,
                DatasetChain.VersionFloors(), now(), 100_000,
            ) as DatasetChain.Outcome.Rejected).code,
        )

        val (timestamp, snapshot, targets) = chain(targetsPayload(minimumAppVersionCode = 101))
        assertEquals(
            "app_update_required",
            (DatasetChain.verify(
                root(), timestamp, snapshot, targets, REPOSITORY,
                DatasetChain.VersionFloors(), now(), 100,
            ) as DatasetChain.Outcome.Rejected).code,
        )
    }

    @Test
    fun missingTargetsRole_rejectsChain() {
        val untrusted = root().copy(
            roles = root().roles - DatasetMetadata.ROLE_TARGETS,
        )
        val (timestamp, snapshot, targets) = chain(targetsPayload())
        val rejected = DatasetChain.verify(
            untrusted, timestamp, snapshot, targets, REPOSITORY,
            DatasetChain.VersionFloors(), now(), 100,
        ) as DatasetChain.Outcome.Rejected
        assertEquals("root_role_missing", rejected.code)
    }

    @Test
    fun backoff_doublesFromSixHoursAndCapsAtSeventyTwoPlusJitter() {
        val now = 1_000_000L
        val hour = 3600L * 1000
        assertEquals(now + 6 * hour, DatasetUpdateState.nextDueAfterFailure(now, 1, 0))
        assertEquals(now + 12 * hour, DatasetUpdateState.nextDueAfterFailure(now, 2, 0))
        assertEquals(now + 24 * hour, DatasetUpdateState.nextDueAfterFailure(now, 3, 0))
        assertEquals(now + 48 * hour, DatasetUpdateState.nextDueAfterFailure(now, 4, 0))
        assertEquals(now + 72 * hour, DatasetUpdateState.nextDueAfterFailure(now, 5, 0))
        assertEquals(now + 72 * hour, DatasetUpdateState.nextDueAfterFailure(now, 40, 0))
        assertEquals(now + 72 * hour + hour, DatasetUpdateState.nextDueAfterFailure(now, 9, 2 * hour))
        assertEquals(now + 6 * hour, DatasetUpdateState.nextDueAfterFailure(now, 1, -5))
        assertTrue(DatasetUpdateState.nextDueAfterFailure(now, 1, 0) > now)
    }

    // ---- helpers ----

    private fun root(): DatasetMetadata.TrustedRoot {
        val keysArray = (rootKeys + releaseKey).map { pair ->
            JSONObject()
                .put("keyId", DatasetMetadata.keyIdOf(pair.public))
                .put("publicKeyBase64", Base64.getEncoder().encodeToString(pair.public.encoded))
        }
        val role = { ids: JSONArray -> JSONObject().put("keyIds", ids).put("threshold", 1) }
        val payload = JSONObject()
            .put("schemaVersion", 1)
            .put("role", DatasetMetadata.ROLE_ROOT)
            .put("version", 1)
            .put("expiresAtUtc", now() + 3650L * 24 * 3600 * 1000)
            .put("keys", JSONArray(keysArray))
            .put(
                "roles",
                JSONObject()
                    .put(
                        "root",
                        JSONObject()
                            .put("keyIds", JSONArray(rootKeys.map { DatasetMetadata.keyIdOf(it.public) }))
                            .put("threshold", 2),
                    )
                    .put("timestamp", role(JSONArray(listOf(DatasetMetadata.keyIdOf(releaseKey.public)))))
                    .put("snapshot", role(JSONArray(listOf(DatasetMetadata.keyIdOf(releaseKey.public)))))
                    .put("targets", role(JSONArray(listOf(DatasetMetadata.keyIdOf(releaseKey.public))))),
            )
        return DatasetMetadata.parseRoot(payload, pinnedIds = null)!!
    }

    private fun chain(
        targetsPayload: JSONObject,
        timestampExpiry: Long = now() + 30L * 24 * 3600 * 1000,
    ): Triple<String, String, String> {
        val targets = sign(targetsPayload, releaseKey)
        val snapshot = sign(snapshotPayload(DatasetMetadata.sha256Hex(targets.second)), releaseKey)
        val timestamp = sign(
            timestampPayload(DatasetMetadata.sha256Hex(snapshot.second), timestampExpiry),
            releaseKey,
        )
        return Triple(timestamp.first, snapshot.first, targets.first)
    }

    private fun sign(payload: JSONObject, signer: KeyPair): Pair<String, ByteArray> {
        val bytes = payload.toString().toByteArray(Charsets.UTF_8)
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(signer.private)
            update(bytes)
            sign()
        }
        val envelope = JSONObject()
            .put("format", DatasetUpdateConfig.ENVELOPE_FORMAT)
            .put("payloadBase64", Base64.getEncoder().encodeToString(bytes))
            .put(
                "signatures",
                JSONArray().put(
                    JSONObject()
                        .put("keyId", DatasetMetadata.keyIdOf(signer.public))
                        .put("signatureBase64", Base64.getEncoder().encodeToString(signature)),
                ),
            )
            .toString()
        return envelope to bytes
    }

    private fun snapshotPayload(targetsSha256: String, targetsVersion: Long = 2): JSONObject =
        JSONObject()
            .put("schemaVersion", 1)
            .put("role", DatasetMetadata.ROLE_SNAPSHOT)
            .put("version", 2)
            .put("expiresAtUtc", now() + 30L * 24 * 3600 * 1000)
            .put("targetsSha256", targetsSha256)
            .put("targetsVersion", targetsVersion)

    private fun timestampPayload(
        snapshotSha256: String,
        expiresAtUtc: Long = now() + 30L * 24 * 3600 * 1000,
    ): JSONObject = JSONObject()
        .put("schemaVersion", 1)
        .put("role", DatasetMetadata.ROLE_TIMESTAMP)
        .put("version", 2)
        .put("expiresAtUtc", expiresAtUtc)
        .put("snapshotSha256", snapshotSha256)
        .put("snapshotVersion", 2)

    private fun targetsPayload(
        schemaVersion: Int = 1,
        minimumAppVersionCode: Int = 0,
    ): JSONObject {
        val fileName = "domain_dataset_2.db"
        return JSONObject()
            .put("schemaVersion", 1)
            .put("role", DatasetMetadata.ROLE_TARGETS)
            .put("version", 2)
            .put("expiresAtUtc", now() + 30L * 24 * 3600 * 1000)
            .put(
                "dataset",
                JSONObject()
                    .put("sequence", 2)
                    .put("fileName", fileName)
                    .put(
                        "url",
                        "https://github.com/$REPOSITORY/releases/download/dataset-v2/$fileName.gz",
                    )
                    .put("compressedSha256", "a".repeat(64))
                    .put("compressedSizeBytes", 1024)
                    .put("sha256", "b".repeat(64))
                    .put("sizeBytes", 4096)
                    .put("rows", 10)
                    .put("schemaVersion", schemaVersion)
                    .put("taxonomyVersion", 1)
                    .put("minimumAppVersionCode", minimumAppVersionCode),
            )
            .put(
                "killSwitch",
                JSONObject()
                    .put("disabled", false)
                    .put("revokedSequences", JSONArray())
                    .put("reason", JSONObject.NULL),
            )
    }

    private fun now(): Long = System.currentTimeMillis()

    private fun newKey(): KeyPair =
        KeyPairGenerator.getInstance("EC").apply { initialize(256) }.generateKeyPair()

    companion object {
        private const val REPOSITORY = "test-owner/test-releases"
    }
}
