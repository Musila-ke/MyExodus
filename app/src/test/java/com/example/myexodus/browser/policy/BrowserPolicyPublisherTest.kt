package com.example.myexodus.browser.policy

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.SoftwarePolicyKeyBackend
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserAuthToken
import com.example.myexodus.browser.api.BrowserDeviceList
import com.example.myexodus.browser.api.BrowserSummary
import com.example.myexodus.browser.api.DevicePolicyPublishRequest
import com.example.myexodus.browser.api.DevicePolicyPublishResult
import com.example.myexodus.browser.api.PairingApprovalRequest
import com.example.myexodus.browser.api.PairingApprovalResult
import com.example.myexodus.browser.api.PairingSessionSnapshot
import com.example.myexodus.browser.api.PolicyKeyRegistrationRequest
import com.example.myexodus.browser.api.PolicyKeyRegistrationResult
import com.example.myexodus.browser.api.RevokeDeviceRequest
import com.example.myexodus.browser.api.RevokeDeviceResult
import com.example.myexodus.browser.api.UnpairDecisionRequest
import com.example.myexodus.browser.api.UnpairDecisionResult
import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CategoryToggles
import com.example.myexodus.browser.crypto.Ecdh
import com.example.myexodus.browser.crypto.Ecdsa
import com.example.myexodus.browser.crypto.EnvelopeHeader
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.PersonalRestriction
import com.example.myexodus.browser.crypto.PolicyEnvelope
import com.example.myexodus.browser.crypto.SignedPolicyPayload
import com.example.myexodus.browser.keystore.PolicyKeyRecord
import com.example.myexodus.browser.keystore.PolicyKeyStore
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class BrowserPolicyPublisherTest {

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val diagnostics = DiagnosticsRecorder(context, CrashReporting(context))
    private val backend = SoftwarePolicyKeyBackend()
    private var keySeq = 0
    private var epochSeq = 0
    private val keyStore = PolicyKeyStore.forTest(
        context = context,
        backend = backend,
        newKeyId = { "key-id-${++keySeq}" },
        newEpoch = { "11111111-2222-4333-8444-${(++epochSeq).toString().padStart(12, '0')}" },
        now = { NOW },
    )
    private val enrolledDevices = EnrolledBrowserDeviceStore(context)
    private val publishStore = PolicyPublishStore(context)
    private val api = FakeBrowserApi()

    private var input = BrowserPolicyInput(
        adult = true,
        gambling = false,
        social = true,
        youtubeRestricted = true,
        rules = listOf(
            PolicyRuleInput(ruleId = "rule-b", domain = "b.example", expiresAtMs = 0),
            PolicyRuleInput(ruleId = "rule-a", domain = "a.example", expiresAtMs = NOW + 3_600_000),
        ),
    )

    private fun publisher(auth: BrowserAuth = BrowserAuth { BrowserAuthToken(ACCOUNT_UID, "id-token") }) =
        BrowserPolicyPublisher(
            api = api,
            auth = auth,
            policyKeyStore = keyStore,
            policySource = BrowserPolicySource { input },
            enrolledDevices = enrolledDevices,
            publishStore = publishStore,
            diagnostics = diagnostics,
        )

    private fun enroll(deviceId: String, point: String = BROWSER_ECDH, policyEpoch: String = EPOCH) =
        enrolledDevices.record(
            ACCOUNT_UID,
            EnrolledBrowserDevice(
                deviceId = deviceId,
                browserEcdhPublicKey = point,
                browserFamily = "chromium",
                browserLabel = "Chrome on MacBook",
                policyEpoch = policyEpoch,
                pairedAtMs = NOW,
            ),
        )

    private fun rows(code: String) = diagnostics.entries().filter { it.code == code }

    private fun browserScalar(): ByteArray {
        val vectors = Json.parse(File("src/main/assets/browser_extension/crypto_vectors.json").readText()) as JsonValue.Obj
        val envelope = vectors.value.getValue("envelope") as JsonValue.Obj
        val jwk = envelope.value.getValue("browserPrivateJwk") as JsonValue.Obj
        return Base64Url.decode((jwk.value.getValue("d") as JsonValue.Str).value)
    }

    private fun decryptAndVerify(key: PolicyKeyRecord, envelope: JsonValue): SignedPolicyPayload {
        val fields = (envelope as JsonValue.Obj).value
        val header = EnvelopeHeader.fromJson(fields.getValue("header"))
        val shared = Ecdh.computeSharedSecret(browserScalar(), Base64Url.decode(header.ephemeralEcdhPublicKey))
        val ciphertext = Base64Url.decode((fields.getValue("ciphertext") as JsonValue.Str).value)
        val plaintext = PolicyEnvelope.decrypt(shared, header, ciphertext)
        val payload = SignedPolicyPayload.fromJson(Json.parse(String(plaintext, Charsets.UTF_8)))
        assertTrue(
            "envelope signature verifies under the active Android policy key",
            Ecdsa.verifyP256(
                Base64Url.decode(keyStore.publicPointB64u(key)),
                payload.policy.jcsBytes(),
                Base64Url.decode(payload.signature),
            ),
        )
        return payload
    }

    @Test
    fun publishAllocatesRevisionTwoBuildsVerifiableEnvelopesPerDeviceAndThenReportsUpToDate() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        assertEquals(key.policyEpoch, EPOCH)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        enroll(DEVICE_B, OTHER_POINT, key.policyEpoch)

        val outcome = publisher().publishPolicyChange(NOW)
        assertEquals(PolicyPublishOutcome.Published("2", listOf(DEVICE_A, DEVICE_B)), outcome)
        assertEquals(2, api.publishCalls.size)
        assertEquals(listOf(DEVICE_A, DEVICE_B), api.publishCalls.map { it.first })
        assertTrue(api.publishCalls.all { it.second == BrowserAuthToken(ACCOUNT_UID, "id-token") })
        api.publishCalls.forEach { call ->
            val body = call.third
            assertEquals("2", body.policyRevision)
            assertEquals(key.policyEpoch, body.policyEpoch)
            assertEquals(key.keyId, body.androidPolicyKeyId)
            assertEquals("2023-11-14T22:13:20Z", body.issuedAtUtc)
            UUID.fromString(body.requestId)
            val header = EnvelopeHeader.fromJson((body.envelope as JsonValue.Obj).value.getValue("header"))
            assertEquals(ACCOUNT_UID, header.accountUid)
            assertEquals(call.first, header.deviceId)
            assertEquals(key.policyEpoch, header.policyEpoch)
            assertEquals("2", header.revision)
            assertEquals("2023-11-14T22:13:20Z", header.issuedAtUtc)
            assertEquals(key.keyId, header.androidPolicyKeyId)
        }
        assertNotEquals(api.publishCalls[0].third.requestId, api.publishCalls[1].third.requestId)
        assertNotEquals(
            (api.publishCalls[0].third.envelope as JsonValue.Obj).value.getValue("ciphertext"),
            (api.publishCalls[1].third.envelope as JsonValue.Obj).value.getValue("ciphertext"),
        )

        val payload = decryptAndVerify(key, api.publishCalls[0].third.envelope)
        assertEquals(ACCOUNT_UID, payload.policy.accountUid)
        assertEquals(DEVICE_A, payload.policy.deviceId)
        assertEquals(key.policyEpoch, payload.policy.policyEpoch)
        assertEquals("2", payload.policy.revision)
        assertEquals("2023-11-14T22:13:20Z", payload.policy.issuedAtUtc)
        assertEquals(CategoryToggles(adult = true, gambling = false, social = true), payload.policy.categoryToggles)
        assertTrue(payload.policy.youtubeRestricted)
        assertEquals(
            listOf(
                PersonalRestriction("rule-a", "a.example", "2023-11-14T23:13:20Z"),
                PersonalRestriction("rule-b", "b.example", null),
            ),
            payload.policy.personalRestrictions,
        )
        assertTrue(payload.policy.allowList.isEmpty())

        assertEquals(1, rows("policy_published").size)
        assertEquals("rev:2", rows("policy_published").single().detail)
        val record = publishStore.read(ACCOUNT_UID)!!
        assertEquals("2", record.lastRevision)
        assertEquals(PolicySnapshotBuilder.contentDigestHex(input), record.lastContentDigest)
        assertNull(record.pending)

        assertEquals(PolicyPublishOutcome.UpToDate, publisher().publishPolicyChange(NOW + 60_000))
        assertEquals(2, api.publishCalls.size)
    }

    @Test
    fun policyContentChangeAllocatesTheNextRevision() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        assertEquals(PolicyPublishOutcome.Published("2", listOf(DEVICE_A)), publisher().publishPolicyChange(NOW))

        input = input.copy(gambling = true)
        assertEquals(PolicyPublishOutcome.Published("3", listOf(DEVICE_A)), publisher().publishPolicyChange(NOW + 60_000))
        assertEquals("3", api.publishCalls[1].third.policyRevision)
        val payload = decryptAndVerify(key, api.publishCalls[1].third.envelope)
        assertEquals("3", payload.policy.revision)
        assertTrue(payload.policy.categoryToggles.gambling)

        input = input.copy(youtubeRestricted = false)
        assertEquals(
            PolicyPublishOutcome.Published("4", listOf(DEVICE_A)),
            publisher().publishPolicyChange(NOW + 120_000),
        )
        assertFalse(decryptAndVerify(key, api.publishCalls[2].third.envelope).policy.youtubeRestricted)
        assertEquals(PolicySnapshotBuilder.contentDigestHex(input), publishStore.read(ACCOUNT_UID)!!.lastContentDigest)
    }

    @Test
    fun revisionAllocatorUsesBigIntegerDecimalStringsAndStopsAtTheUint64Ceiling() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)

        publishStore.write(
            ACCOUNT_UID,
            PolicyPublishRecord(key.policyEpoch, key.keyId, "9007199254740992", null, null),
        )
        assertEquals(
            PolicyPublishOutcome.Published("9007199254740993", listOf(DEVICE_A)),
            publisher().publishPolicyChange(NOW),
        )
        assertEquals("9007199254740993", api.publishCalls.single().third.policyRevision)

        publishStore.write(
            ACCOUNT_UID,
            PolicyPublishRecord(key.policyEpoch, key.keyId, UINT64_MAX, null, null),
        )
        assertEquals(
            PolicyPublishOutcome.Failed("REVISION_EXHAUSTED"),
            publisher().publishPolicyChange(NOW + 60_000),
        )
        assertEquals(1, api.publishCalls.size)
        assertEquals("code:REVISION_EXHAUSTED", rows("policy_publish_failed").single().detail)
    }

    @Test
    fun retryableFailureKeepsPendingAndReplaysTheIdenticalRequestWithoutANewRevision() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        enroll(DEVICE_B, OTHER_POINT, key.policyEpoch)
        api.onPublish = { deviceId, body ->
            if (deviceId == DEVICE_B) throw BrowserApiException("SERVICE_UNAVAILABLE", 503, true)
            DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
        }

        val first = publisher().publishPolicyChange(NOW)
        assertEquals(
            PolicyPublishOutcome.Incomplete(
                revision = "2",
                publishedDeviceIds = listOf(DEVICE_A),
                pendingDeviceIds = listOf(DEVICE_B),
                code = "SERVICE_UNAVAILABLE",
                retryable = true,
            ),
            first,
        )
        assertEquals(2, api.publishCalls.size)
        assertEquals("code:SERVICE_UNAVAILABLE", rows("policy_publish_failed").single().detail)
        assertTrue(rows("policy_published").isEmpty())
        val pendingRecord = publishStore.read(ACCOUNT_UID)!!
        assertEquals("2", pendingRecord.lastRevision)
        assertEquals("2", pendingRecord.pending!!.policyRevision)
        assertEquals(listOf(DEVICE_B), pendingRecord.pending!!.requests.map { it.deviceId })

        api.onPublish = { deviceId, body ->
            DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
        }
        val second = publisher().publishPolicyChange(NOW + 60_000)
        assertEquals(PolicyPublishOutcome.Published("2", listOf(DEVICE_B)), second)
        assertEquals(3, api.publishCalls.size)
        assertEquals(api.publishCalls[1].third, api.publishCalls[2].third)
        assertEquals("2", api.publishCalls[2].third.policyRevision)
        assertEquals("rev:2", rows("policy_published").single().detail)
        val record = publishStore.read(ACCOUNT_UID)!!
        assertNull(record.pending)
        assertEquals("2", record.lastRevision)

        assertEquals(PolicyPublishOutcome.UpToDate, publisher().publishPolicyChange(NOW + 120_000))
        assertEquals(3, api.publishCalls.size)
    }

    @Test
    fun terminalDeviceErrorsDropOnlyThatDeviceAndPruneVanishedEnrollments() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        enroll(DEVICE_B, OTHER_POINT, key.policyEpoch)
        enroll(DEVICE_C, BROWSER_ECDH, key.policyEpoch)
        api.onPublish = { deviceId, body ->
            when (deviceId) {
                DEVICE_B -> throw BrowserApiException("NOT_FOUND", 404, false)
                DEVICE_C -> throw BrowserApiException("POLICY_REVISION_INTEGRITY_CONFLICT", 409, false)
                else -> DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
            }
        }

        assertEquals(
            PolicyPublishOutcome.Published("2", listOf(DEVICE_A)),
            publisher().publishPolicyChange(NOW),
        )
        assertEquals(listOf(DEVICE_A, DEVICE_C), enrolledDevices.list(ACCOUNT_UID).map { it.deviceId })
        assertEquals(
            listOf("code:NOT_FOUND", "code:POLICY_REVISION_INTEGRITY_CONFLICT"),
            rows("policy_publish_failed").map { it.detail },
        )
        assertNull(publishStore.read(ACCOUNT_UID)!!.pending)

        api.onPublish = { deviceId, body ->
            DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
        }
        input = input.copy(social = false)
        assertEquals(
            PolicyPublishOutcome.Published("3", listOf(DEVICE_A, DEVICE_C)),
            publisher().publishPolicyChange(NOW + 60_000),
        )
        assertEquals(listOf(DEVICE_A, DEVICE_C), api.publishCalls.takeLast(2).map { it.first })
    }

    @Test
    fun reauthKeepsPendingForReplayAndPolicyKeyConflictClearsIt() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        api.onPublish = { _, _ -> throw BrowserApiException("REAUTH_REQUIRED", 401, false) }

        assertEquals(PolicyPublishOutcome.NeedsReauth, publisher().publishPolicyChange(NOW))
        assertEquals(1, api.publishCalls.size)
        assertEquals("code:REAUTH_REQUIRED", rows("policy_publish_failed").single().detail)
        assertEquals(1, publishStore.read(ACCOUNT_UID)!!.pending!!.requests.size)

        api.onPublish = { deviceId, body ->
            DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
        }
        assertEquals(
            PolicyPublishOutcome.Published("2", listOf(DEVICE_A)),
            publisher().publishPolicyChange(NOW + 60_000),
        )
        assertEquals(api.publishCalls[0].third.requestId, api.publishCalls[1].third.requestId)

        input = input.copy(gambling = true)
        api.onPublish = { _, _ -> throw BrowserApiException("POLICY_KEY_CONFLICT", 409, false) }
        assertEquals(
            PolicyPublishOutcome.Failed("POLICY_KEY_CONFLICT"),
            publisher().publishPolicyChange(NOW + 120_000),
        )
        assertNull(publishStore.read(ACCOUNT_UID)!!.pending)
        assertEquals("code:POLICY_KEY_CONFLICT", rows("policy_publish_failed").last().detail)
    }

    @Test
    fun epochRotationDiscardsAStaleAllocatorRecordPrunesOldEnrollmentsAndRestartsAtTheFloor() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, OLD_EPOCH)
        enroll(DEVICE_B, OTHER_POINT, key.policyEpoch)
        publishStore.write(
            ACCOUNT_UID,
            PolicyPublishRecord(key.policyEpoch, "old-key-id", "40", null, null),
        )

        assertEquals(
            PolicyPublishOutcome.Published("2", listOf(DEVICE_B)),
            publisher().publishPolicyChange(NOW),
        )
        assertEquals(listOf(DEVICE_B), api.publishCalls.map { it.first })
        assertEquals("2", api.publishCalls.single().third.policyRevision)
        assertEquals(listOf(DEVICE_B), enrolledDevices.list(ACCOUNT_UID).map { it.deviceId })
    }

    @Test
    fun notSignedInMissingKeyAndNoDevicesReturnWithoutCallingTheApi() = runTest {
        assertEquals(
            PolicyPublishOutcome.NotSignedIn,
            publisher(auth = BrowserAuth { null }).publishPolicyChange(NOW),
        )
        assertTrue(api.publishCalls.isEmpty())
        assertTrue(diagnostics.entries().isEmpty())

        assertEquals(
            PolicyPublishOutcome.Failed("POLICY_KEY_MISSING"),
            publisher().publishPolicyChange(NOW),
        )
        assertTrue(api.publishCalls.isEmpty())
        assertEquals("code:POLICY_KEY_MISSING", rows("policy_publish_failed").single().detail)

        keyStore.ensureActive(ACCOUNT_UID)
        assertEquals(PolicyPublishOutcome.NoDevices, publisher().publishPolicyChange(NOW))
        assertTrue(api.publishCalls.isEmpty())
    }

    @Test
    fun concurrentPassesSerializeOnTheSingleRevisionAllocator() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        val firstStarted = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var calls = 0
        api.onPublish = { deviceId, body ->
            if (calls++ == 0) {
                firstStarted.complete(Unit)
                release.await()
            }
            DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
        }

        val repo = publisher()
        val first = async { repo.publishPolicyChange(NOW) }
        firstStarted.await()
        input = input.copy(gambling = true)
        val second = async { repo.publishPolicyChange(NOW + 1_000) }
        yield()
        release.complete(Unit)

        assertEquals(PolicyPublishOutcome.Published("2", listOf(DEVICE_A)), first.await())
        assertEquals(PolicyPublishOutcome.Published("3", listOf(DEVICE_A)), second.await())
        assertEquals(listOf("2", "3"), api.publishCalls.map { it.third.policyRevision })
    }

    @Test
    fun storeRoundTripsAndTreatsACorruptRecordAsAbsent() = runTest {
        val key = keyStore.ensureActive(ACCOUNT_UID)
        enroll(DEVICE_A, BROWSER_ECDH, key.policyEpoch)
        assertEquals(PolicyPublishOutcome.Published("2", listOf(DEVICE_A)), publisher().publishPolicyChange(NOW))
        val stored = publishStore.read(ACCOUNT_UID)!!
        assertEquals("2", stored.lastRevision)
        assertEquals(key.keyId, stored.androidPolicyKeyId)

        val prefs = context.applicationContext.getSharedPreferences("browser_policy_publish", Context.MODE_PRIVATE)
        val keyName = "acct:$ACCOUNT_UID"
        val raw = prefs.getString(keyName, null)!!
        assertTrue(raw.contains("\"lastRevision\":\"2\""))
        prefs.edit().putString(keyName, raw.replace("\"lastRevision\":\"2\"", "\"lastRevision\":\"02\"")).apply()
        assertNull(publishStore.read(ACCOUNT_UID))
    }

    private class FakeBrowserApi : BrowserApi {
        val publishCalls = ArrayList<Triple<String, BrowserAuthToken, DevicePolicyPublishRequest>>()
        var onPublish: suspend (String, DevicePolicyPublishRequest) -> DevicePolicyPublishResult =
            { deviceId, body ->
                DevicePolicyPublishResult(deviceId, body.policyEpoch, body.policyRevision, true, body.requestId)
            }

        override suspend fun publishDevicePolicy(
            token: BrowserAuthToken,
            deviceId: String,
            body: DevicePolicyPublishRequest,
        ): DevicePolicyPublishResult {
            publishCalls += Triple(deviceId, token, body)
            return onPublish(deviceId, body)
        }

        override suspend fun browserSummary(
            token: BrowserAuthToken,
            requestId: String,
            pairId: String?,
        ): BrowserSummary = error("unused")

        override suspend fun registerPolicyKey(
            token: BrowserAuthToken,
            body: PolicyKeyRegistrationRequest,
        ): PolicyKeyRegistrationResult = error("unused")

        override suspend fun approvePairing(
            token: BrowserAuthToken,
            sessionId: String,
            body: PairingApprovalRequest,
        ): PairingApprovalResult = error("unused")

        override suspend fun pollPairingSession(
            sessionId: String,
            pairingCapability: String,
            requestId: String,
        ): PairingSessionSnapshot = error("unused")

        override suspend fun listDevices(
            token: BrowserAuthToken,
            requestId: String,
            cursor: String?,
        ): BrowserDeviceList = error("unused")

        override suspend fun revokeDevice(
            token: BrowserAuthToken,
            deviceId: String,
            body: RevokeDeviceRequest,
        ): RevokeDeviceResult = error("unused")

        override suspend fun decideUnpair(
            token: BrowserAuthToken,
            deviceId: String,
            body: UnpairDecisionRequest,
        ): UnpairDecisionResult = error("unused")
    }

    private companion object {
        const val NOW = 1_700_000_000_000L
        const val ACCOUNT_UID = "uid-vector-account"
        const val DEVICE_A = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f"
        const val DEVICE_B = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70"
        const val DEVICE_C = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e71"
        const val EPOCH = "11111111-2222-4333-8444-000000000001"
        const val OLD_EPOCH = "11111111-2222-4333-8444-999999999999"
        const val UINT64_MAX = "18446744073709551615"
        const val BROWSER_ECDH =
            "BJSYpGvqro0vH0_Y894vR1oHKWtLQ2r62lpwtcjEWvJ-wWOEk_cf4tWWTO3VXIiNOGehzITndDpjLd96Hj7EAWI"
        const val OTHER_POINT =
            "BPavaBmRP7R6G7OSybuisBe2lXu7lf-1twwGb0AgSAWTOsZ0hnBztJqURqg7b3JRXbayqZy0LWlKFvGTukatOgY"
    }
}
