package com.example.myexodus.domainintel

import java.io.File
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PublicKey
import java.security.Signature
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Plan DR-07/§8.9/§10.2: the dataset trust path rejects everything off-spec — duplicate or
 * unknown signers, threshold shortfalls, non-canonical encoding, tampered payloads, root
 * delegation errors — and accepts exactly the shipped shapes. The bundled root asset is
 * verified against the pinned constants here, so a bad bootstrap asset fails the build's
 * test gate instead of shipping.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DatasetMetadataTest {

    private val rootKeys: List<KeyPair> = listOf(newKey(), newKey())
    private val releaseKey: KeyPair = newKey()

    @Test
    fun pinnedRootKeys_decodeToTwoAnchors() {
        assertEquals(2, DatasetMetadata.pinnedRootKeys().size)
    }

    @Test
    fun bundledRootAsset_verifiesAgainstPinnedKeys() {
        val asset = File("src/main/assets/domain_intelligence/dataset-root.json")
        val pinned = DatasetMetadata.pinnedRootKeys()
        val verified = DatasetMetadata.verifyEnvelope(
            asset.readText(), pinned, DatasetMetadata.ROOT_THRESHOLD,
        )
        assertNotNull(verified)
        val root = DatasetMetadata.parseRoot(verified!!.payload, pinned.keys)
        assertNotNull(root)
        assertEquals(DatasetUpdateConfig.ROOT_VERSION, root!!.version)
        assertEquals(DatasetMetadata.ROOT_THRESHOLD, root.roles[DatasetMetadata.ROLE_ROOT]!!.threshold)
        assertNotNull(root.authorized(DatasetMetadata.ROLE_TARGETS))
    }

    @Test
    fun envelope_requiresDistinctAuthorizedSignatures() {
        val payload = targetsPayload(sequence = 2)
        val keys = authorizedKeys()

        val single = envelope(payload, listOf(releaseKey))
        assertNotNull(DatasetMetadata.verifyEnvelope(single, keys, threshold = 1))
        assertNull(DatasetMetadata.verifyEnvelope(single, keys, threshold = 2))

        val duplicate = envelope(payload, listOf(releaseKey, releaseKey))
        assertNull(DatasetMetadata.verifyEnvelope(duplicate, keys, threshold = 1))

        val foreign = newKey()
        val unknownSigner = envelope(payload, listOf(foreign))
        assertNull(DatasetMetadata.verifyEnvelope(unknownSigner, keys, threshold = 1))
    }

    @Test
    fun envelope_rejectsTamperingAndNonCanonicalEncoding() {
        val payload = targetsPayload(sequence = 2)
        val keys = authorizedKeys()
        val good = envelope(payload, listOf(releaseKey))

        val tampered = JSONObject(good)
        val bytes = Base64.getDecoder().decode(tampered.getString("payloadBase64"))
        val altered = JSONObject(String(bytes, Charsets.UTF_8)).put("version", 3)
        tampered.put(
            "payloadBase64",
            Base64.getEncoder().encodeToString(altered.toString().toByteArray(Charsets.UTF_8)),
        )
        assertNull(DatasetMetadata.verifyEnvelope(tampered.toString(), keys, threshold = 1))

        val noPadding = JSONObject(good)
        noPadding.put(
            "payloadBase64",
            noPadding.getString("payloadBase64").trimEnd('='),
        )
        assertNull(DatasetMetadata.verifyEnvelope(noPadding.toString(), keys, threshold = 1))

        val extra = JSONObject(good).put("extra", true)
        assertNull(DatasetMetadata.verifyEnvelope(extra.toString(), keys, threshold = 1))
    }

    @Test
    fun parseRoot_requiresPinnedKeysAndTwoOfTwoRootRole() {
        val payload = rootPayload()
        val pinned = setOf(
            DatasetMetadata.keyIdOf(rootKeys[0].public),
            DatasetMetadata.keyIdOf(rootKeys[1].public),
        )
        assertNotNull(DatasetMetadata.parseRoot(payload, pinned))

        val wrongPin = setOf(pinned.first(), DatasetMetadata.keyIdOf(releaseKey.public))
        assertNull(DatasetMetadata.parseRoot(payload, wrongPin))

        val weakThreshold = rootPayload().apply {
            getJSONObject("roles").getJSONObject("root").put("threshold", 1)
        }
        assertNull(DatasetMetadata.parseRoot(weakThreshold, pinned))
    }

    @Test
    fun parseTargets_pinsUrlFileNameAndLimits() {
        val repo = REPOSITORY
        assertNotNull(DatasetMetadata.parseTargets(targetsPayload(2), repo))

        val badUrl = targetsPayload(2).apply {
            getJSONObject("dataset").put(
                "url", "https://github.com/$repo/releases/download/dataset-v3/domain_dataset_2.db.gz",
            )
        }
        assertNull(DatasetMetadata.parseTargets(badUrl, repo))

        val wrongName = targetsPayload(2).apply {
            getJSONObject("dataset").put("fileName", "domain_dataset_3.db")
        }
        assertNull(DatasetMetadata.parseTargets(wrongName, repo))

        val oversized = targetsPayload(2).apply {
            getJSONObject("dataset").put("sizeBytes", DatasetUpdateConfig.MAX_UNCOMPRESSED_BYTES + 1)
        }
        assertNull(DatasetMetadata.parseTargets(oversized, repo))

        val kill = DatasetMetadata.parseTargets(
            targetsPayload(2).apply {
                getJSONObject("killSwitch").put("disabled", true)
                getJSONObject("killSwitch").put("revokedSequences", JSONArray().put(1))
            },
            repo,
        )!!
        assertTrue(kill.killSwitch.appliesTo(1))
        assertTrue(kill.killSwitch.appliesTo(99)) // disabled disables every sequence
    }

    @Test
    fun killSwitch_revocationIsSequenceSpecific() {
        val kill = DatasetMetadata.KillSwitch(disabled = false, revokedSequences = setOf(4), reason = null)
        assertTrue(kill.appliesTo(4))
        assertFalse(kill.appliesTo(5))
    }

    // ---- helpers ----

    private fun authorizedKeys(): Map<String, PublicKey> =
        mapOf(DatasetMetadata.keyIdOf(releaseKey.public) to releaseKey.public)

    private fun rootPayload(): JSONObject {
        val keysArray = (rootKeys + releaseKey).map { pair ->
            JSONObject()
                .put("keyId", DatasetMetadata.keyIdOf(pair.public))
                .put("publicKeyBase64", Base64.getEncoder().encodeToString(pair.public.encoded))
        }
        val rootIds = JSONArray(rootKeys.map { DatasetMetadata.keyIdOf(it.public) })
        val releaseIds = JSONArray(listOf(DatasetMetadata.keyIdOf(releaseKey.public)))
        return JSONObject()
            .put("schemaVersion", 1)
            .put("role", DatasetMetadata.ROLE_ROOT)
            .put("version", 1)
            .put("expiresAtUtc", now() + 365L * 24 * 3600 * 1000)
            .put("keys", JSONArray(keysArray))
            .put(
                "roles",
                JSONObject()
                    .put("root", JSONObject().put("keyIds", rootIds).put("threshold", 2))
                    .put("timestamp", JSONObject().put("keyIds", releaseIds).put("threshold", 1))
                    .put("snapshot", JSONObject().put("keyIds", releaseIds).put("threshold", 1))
                    .put("targets", JSONObject().put("keyIds", releaseIds).put("threshold", 1)),
            )
    }

    private fun targetsPayload(sequence: Long): JSONObject {
        val fileName = "domain_dataset_$sequence.db"
        return JSONObject()
            .put("schemaVersion", 1)
            .put("role", DatasetMetadata.ROLE_TARGETS)
            .put("version", sequence)
            .put("expiresAtUtc", now() + 30L * 24 * 3600 * 1000)
            .put(
                "dataset",
                JSONObject()
                    .put("sequence", sequence)
                    .put("fileName", fileName)
                    .put(
                        "url",
                        "https://github.com/$REPOSITORY/releases/download/dataset-v$sequence/$fileName.gz",
                    )
                    .put("compressedSha256", "a".repeat(64))
                    .put("compressedSizeBytes", 1024)
                    .put("sha256", "b".repeat(64))
                    .put("sizeBytes", 4096)
                    .put("rows", 10)
                    .put("schemaVersion", 1)
                    .put("taxonomyVersion", 1)
                    .put("minimumAppVersionCode", 0),
            )
            .put(
                "killSwitch",
                JSONObject()
                    .put("disabled", false)
                    .put("revokedSequences", JSONArray())
                    .put("reason", JSONObject.NULL),
            )
    }

    private fun envelope(payload: JSONObject, signers: List<KeyPair>): String {
        val bytes = payload.toString().toByteArray(Charsets.UTF_8)
        val signatures = JSONArray()
        for (pair in signers) {
            val signature = Signature.getInstance("SHA256withECDSA").run {
                initSign(pair.private)
                update(bytes)
                sign()
            }
            signatures.put(
                JSONObject()
                    .put("keyId", DatasetMetadata.keyIdOf(pair.public))
                    .put("signatureBase64", Base64.getEncoder().encodeToString(signature)),
            )
        }
        return JSONObject()
            .put("format", DatasetUpdateConfig.ENVELOPE_FORMAT)
            .put("payloadBase64", Base64.getEncoder().encodeToString(bytes))
            .put("signatures", signatures)
            .toString()
    }

    private fun now(): Long = System.currentTimeMillis()

    private fun newKey(): KeyPair =
        KeyPairGenerator.getInstance("EC").apply { initialize(256) }.generateKeyPair()

    companion object {
        private const val REPOSITORY = "test-owner/test-releases"
    }
}
