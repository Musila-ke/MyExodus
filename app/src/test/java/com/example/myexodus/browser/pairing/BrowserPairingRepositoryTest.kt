package com.example.myexodus.browser.pairing

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.SoftwarePolicyKeyBackend
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserAuthToken
import com.example.myexodus.browser.api.BrowserDeviceItem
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
import com.example.myexodus.browser.api.ServerTimeProof
import com.example.myexodus.browser.api.UnpairDecisionRequest
import com.example.myexodus.browser.api.UnpairDecisionResult
import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.Ecdsa
import com.example.myexodus.browser.crypto.Hex
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.Sas
import com.example.myexodus.browser.crypto.SasTranscript
import com.example.myexodus.browser.keystore.PolicyKeyStore
import com.example.myexodus.browser.policy.BrowserPolicyInput
import com.example.myexodus.browser.policy.BrowserPolicySource
import com.example.myexodus.browser.policy.EnrolledBrowserDeviceStore
import com.example.myexodus.browser.policy.PolicyPublishStore
import com.example.myexodus.browser.policy.PolicyRuleInput
import com.example.myexodus.browser.policy.PolicySnapshotBuilder
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class BrowserPairingRepositoryTest {

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val backend = SoftwarePolicyKeyBackend()
    private var keySeq = 0
    private var epochSeq = 0
    private val diagnostics = DiagnosticsRecorder(context, CrashReporting(context))
    private val enrolledDevices = EnrolledBrowserDeviceStore(context)
    private val publishStore = PolicyPublishStore(context)

    private val api = FakeBrowserApi()

    private fun keyStore(): PolicyKeyStore = PolicyKeyStore.forTest(
        context = context,
        backend = backend,
        newKeyId = { "key-id-${++keySeq}" },
        newEpoch = { "11111111-2222-4333-8444-${(++epochSeq).toString().padStart(12, '0')}" },
        now = { NOW },
    )

    private fun repository(
        auth: BrowserAuth = BrowserAuth { BrowserAuthToken(ACCOUNT_UID, "id-token") },
        policyInput: BrowserPolicyInput = BrowserPolicyInput(
            adult = true,
            gambling = false,
            social = true,
            youtubeRestricted = true,
            rules = listOf(
                PolicyRuleInput(ruleId = "rule-b", domain = "b.example", expiresAtMs = 0),
                PolicyRuleInput(ruleId = "rule-a", domain = "a.example", expiresAtMs = NOW + 3_600_000),
            ),
        ),
    ): BrowserPairingRepository = BrowserPairingRepository(
        api = api,
        auth = auth,
        policyKeyStore = keyStore(),
        policySource = BrowserPolicySource { policyInput },
        enrolledDevices = enrolledDevices,
        publishStore = publishStore,
        diagnostics = diagnostics,
    )

    private fun qrText(
        expiresAtServerMs: Long = NOW + 300_000,
        serverNonce: String = SERVER_NONCE,
        label: String = "Chrome on MacBook",
    ): String = Jcs.canonicalize(
        JsonValue.Obj(
            linkedMapOf(
                "protocolVersion" to JsonValue.Str("myexodus-browser-v1"),
                "sessionId" to JsonValue.Str("mTcWwd6jYwE9e1VT9U1dYbhRuowvdbqg"),
                "pairingCapability" to JsonValue.Str(Base64Url.encode(ByteArray(32) { (it + 1).toByte() })),
                "serverNonce" to JsonValue.Str(serverNonce),
                "deviceId" to JsonValue.Str(DEVICE_ID),
                "browserFamily" to JsonValue.Str("chromium"),
                "browserLabel" to JsonValue.Str(label),
                "browserEcdhPublicKey" to JsonValue.Str(BROWSER_ECDH),
                "browserSigningPublicKey" to JsonValue.Str(BROWSER_SIGNING),
                "expiresAtServerMs" to JsonValue.Num(expiresAtServerMs),
            )
        )
    )

    private fun codes(): List<String> = diagnostics.entries().map { it.code }

    @Test
    fun prepareBuildsTranscriptApprovalEnvelopeAndRegisteredProofFromTheQrKeyAndPolicy() = runTest {
        val repo = repository()
        val outcome = repo.prepare(qrText(), NOW)
        assertTrue(outcome.toString(), outcome is PrepareOutcome.Prepared)
        val prepared = (outcome as PrepareOutcome.Prepared).pairing

        assertEquals(ACCOUNT_UID, prepared.transcript.accountUid)
        assertEquals("7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f", prepared.transcript.deviceId)
        assertEquals("myexodus-browser-v1", prepared.transcript.protocol)
        assertEquals("mTcWwd6jYwE9e1VT9U1dYbhRuowvdbqg", prepared.transcript.sessionId)
        assertEquals(SERVER_NONCE, prepared.transcript.serverNonce)
        assertEquals("chromium", prepared.transcript.browserFamily)
        assertEquals(BROWSER_ECDH, prepared.transcript.browserEcdhPublicKey)
        assertEquals(BROWSER_SIGNING, prepared.transcript.browserSigningPublicKey)
        assertEquals(prepared.record.keyId, prepared.transcript.androidPolicyKeyId)
        assertEquals(prepared.record.policyEpoch, prepared.transcript.policyEpoch)
        val androidPublicKey = Base64Url.encode(backend.publicPoint(prepared.record.alias))
        assertEquals(androidPublicKey, prepared.transcript.androidPolicyPublicKey)
        assertEquals(PolicySnapshotBuilder.INITIAL_REVISION, prepared.transcript.initialPolicyRevision)
        assertEquals(prepared.snapshot.digestHex(), prepared.transcript.initialPolicyDigest)

        assertEquals("2023-11-14T22:13:20Z", prepared.snapshot.issuedAtUtc)
        assertTrue(prepared.snapshot.categoryToggles.adult)
        assertFalse(prepared.snapshot.categoryToggles.gambling)
        assertTrue(prepared.snapshot.categoryToggles.social)
        assertEquals(listOf("rule-a", "rule-b"), prepared.snapshot.personalRestrictions.map { it.ruleId })
        assertEquals("2023-11-14T23:13:20Z", prepared.snapshot.personalRestrictions[0].expiresAtUtc)
        assertEquals(null, prepared.snapshot.personalRestrictions[1].expiresAtUtc)
        assertTrue(prepared.snapshot.allowList.isEmpty())

        val expectedSas = Sas.compute(prepared.transcript)
        assertEquals(expectedSas.code, prepared.sas.code)
        assertEquals(expectedSas.digestHex, prepared.sas.digestHex)
        assertEquals(8, prepared.sas.code.length)
        assertEquals(prepared.qr.signingKeyFingerprintHex, prepared.fingerprintHex)

        val approval = prepared.approvalRequest
        assertEquals(DEVICE_ID, approval.deviceId)
        assertEquals(prepared.record.keyId, approval.androidPolicyKeyId)
        assertEquals(androidPublicKey, approval.androidPolicyPublicKey)
        assertEquals(prepared.record.policyEpoch, approval.policyEpoch)
        assertTrue(approval.sasConfirmed)
        assertEquals(prepared.snapshot.digestHex(), approval.initialPolicyDigest)
        val envelopeFields = (approval.initialPolicyEnvelope as JsonValue.Obj).value
        assertEquals(setOf("header", "ciphertext"), envelopeFields.keys)
        val header = ((Json.parse(Jcs.canonicalize(approval.initialPolicyEnvelope)) as JsonValue.Obj).value)
        val headerFields = (header.getValue("header") as JsonValue.Obj).value
        assertEquals(JsonValue.Str(ACCOUNT_UID), headerFields.getValue("accountUid"))
        assertEquals(JsonValue.Str(DEVICE_ID), headerFields.getValue("deviceId"))
        assertEquals(JsonValue.Str(prepared.record.policyEpoch), headerFields.getValue("policyEpoch"))
        assertEquals(JsonValue.Str(prepared.record.keyId), headerFields.getValue("androidPolicyKeyId"))
        assertEquals(JsonValue.Str("1"), headerFields.getValue("revision"))

        assertEquals(1, api.registered.size)
        val registration = api.registered.single()
        assertEquals(prepared.record.keyId, registration.keyId)
        assertEquals(prepared.record.policyEpoch, registration.policyEpoch)
        assertEquals("ES256-P256", registration.algorithm)
        assertEquals(androidPublicKey, registration.publicKey)
        assertTrue(
            "proof-of-possession signature verifies under the registered public key",
            Ecdsa.verifyP256(
                Base64Url.decode(registration.publicKey),
                PolicyKeyRegistration.signingMessage(
                    accountUid = ACCOUNT_UID,
                    keyId = registration.keyId,
                    policyEpoch = registration.policyEpoch,
                    algorithm = registration.algorithm,
                    publicKey = registration.publicKey,
                    requestId = registration.requestId,
                ),
                Base64Url.decode(registration.proofSignature),
            ),
        )
        assertEquals(1_700_000_000_500L, prepared.record.registeredAtServerMs)
        assertEquals(prepared.record, keyStore().active(ACCOUNT_UID))
        assertTrue(codes().containsAll(listOf("key_registered", "pairing_prepared")))
    }

    @Test
    fun prepareRejectsInvalidExpiredAndSignedOutInputs() = runTest {
        val repo = repository()
        assertEquals(PrepareOutcome.Rejected("qr_invalid"), repo.prepare("garbage", NOW))
        assertEquals(PrepareOutcome.Rejected("qr_expired"), repo.prepare(qrText(expiresAtServerMs = NOW), NOW))
        val signedOut = repository(auth = BrowserAuth { null })
        assertEquals(PrepareOutcome.Failed("NOT_SIGNED_IN"), signedOut.prepare(qrText(), NOW))
        assertTrue(codes().containsAll(listOf("pairing_qr_rejected", "pairing_sign_in_required")))
        assertTrue(api.registered.isEmpty())
    }

    @Test
    fun registerReauthRequiredSurfacesNeedsReauth() = runTest {
        api.onRegister = { throw BrowserApiException("REAUTH_REQUIRED", 403, false) }
        val outcome = repository().prepare(qrText(), NOW)
        assertEquals(PrepareOutcome.NeedsReauth, outcome)
        assertTrue(codes().containsAll(listOf("key_register_reauth_required", "pairing_reauth_required")))
    }

    @Test
    fun keyConflictRotatesToAFreshEpochReDrivesRegistrationAndSignsWithTheNewKey() = runTest {
        var calls = 0
        val defaultOnRegister = api.onRegister
        api.onRegister = { request ->
            if (++calls == 1) throw BrowserApiException("POLICY_KEY_CONFLICT", 409, false)
            defaultOnRegister(request)
        }
        val outcome = repository().prepare(qrText(), NOW)
        val prepared = (outcome as PrepareOutcome.Prepared).pairing

        assertEquals(2, api.registered.size)
        assertEquals("key-id-1", api.registered[0].keyId)
        assertEquals("key-id-2", api.registered[1].keyId)
        assertNotEquals(api.registered[0].policyEpoch, api.registered[1].policyEpoch)
        assertEquals("key-id-2", prepared.record.keyId)
        assertEquals("key-id-2", prepared.transcript.androidPolicyKeyId)
        assertEquals(prepared.record.policyEpoch, prepared.transcript.policyEpoch)
        assertEquals(1, backend.deletedAliases.size)
        assertEquals("browser_policy_key_" + api.registered[0].policyEpoch, backend.deletedAliases.single())
        assertTrue(backend.hasKey(prepared.record.alias))
        assertEquals(prepared.record, keyStore().active(ACCOUNT_UID))
        val rotated = diagnostics.entries().single { it.code == "key_rotated" }
        assertEquals("conflict", rotated.detail)
        assertEquals(DiagnosticArea.BROWSER.wire, rotated.area)
    }

    @Test
    fun repeatedKeyConflictFailsInsteadOfLooping() = runTest {
        api.onRegister = { throw BrowserApiException("POLICY_KEY_CONFLICT", 409, false) }
        val outcome = repository().prepare(qrText(), NOW)
        assertEquals(PrepareOutcome.Failed("POLICY_KEY_CONFLICT"), outcome)
        assertEquals(2, api.registered.size)
    }

    @Test
    fun approveSucceedsAndARetryReplaysTheIdenticalRequest() = runTest {
        val repo = repository()
        val prepared = (repo.prepare(qrText(), NOW) as PrepareOutcome.Prepared).pairing
        val first = repo.approve(prepared)
        val second = repo.approve(prepared)
        assertEquals(ApproveOutcome.Approved(1_700_000_001_000L), first)
        assertEquals(first, second)
        assertEquals(2, api.approved.size)
        assertEquals(api.approved[0], api.approved[1])
        assertEquals(api.approved[0].requestId, api.approved[1].requestId)
        assertEquals(
            Jcs.canonicalize(prepared.approvalRequest.initialPolicyEnvelope),
            Jcs.canonicalize(api.approved[1].initialPolicyEnvelope),
        )
        assertEquals(2, diagnostics.entries().count { it.code == "pairing_approved" })
    }

    @Test
    fun approveRejectsAnAccountChangeAndMapsReauthAndFailures() = runTest {
        var uid = ACCOUNT_UID
        val repo = repository(auth = BrowserAuth { BrowserAuthToken(uid, "id-token") })
        val prepared = (repo.prepare(qrText(), NOW) as PrepareOutcome.Prepared).pairing

        uid = "uid-other-account"
        assertEquals(ApproveOutcome.Failed("ACCOUNT_CHANGED"), repo.approve(prepared))
        assertTrue(api.approved.isEmpty())

        uid = ACCOUNT_UID
        api.onApprove = { throw BrowserApiException("REAUTH_REQUIRED", 403, false) }
        assertEquals(ApproveOutcome.NeedsReauth, repo.approve(prepared))

        api.onApprove = { throw BrowserApiException("RATE_LIMITED", 429, true, 30) }
        assertEquals(ApproveOutcome.Failed("RATE_LIMITED"), repo.approve(prepared))
        assertTrue(codes().contains("pairing_approve_failed"))
    }

    @Test
    fun pollSessionRecordsTerminalStatesOnceAndCarriesRetryMetadata() = runTest {
        val repo = repository()
        api.onPoll = { _, _ -> snapshot(state = "completed") }
        assertTrue(repo.pollSession("sid-1", "cap") is PollOutcome.Polled)
        assertTrue(repo.pollSession("sid-1", "cap") is PollOutcome.Polled)
        assertEquals(1, diagnostics.entries().count { it.code == "pairing_completed" })

        api.onPoll = { _, _ -> snapshot(state = "expired") }
        repo.pollSession("sid-2", "cap")
        assertEquals(1, diagnostics.entries().count { it.code == "pairing_session_expired" })

        api.onPoll = { _, _ -> snapshot(state = "cancelled") }
        repo.pollSession("sid-3", "cap")
        assertEquals(1, diagnostics.entries().count { it.code == "pairing_session_cancelled" })

        api.onPoll = { _, _ -> throw BrowserApiException("RATE_LIMITED", 429, true, 30) }
        val failed = repo.pollSession("sid-4", "cap")
        assertEquals(PollOutcome.Failed("RATE_LIMITED", retryable = true, retryAfterSeconds = 30), failed)
        repo.pollSession("sid-4", "cap")
        val pollFailed = diagnostics.entries().filter { it.code == "pairing_poll_failed" }
        assertEquals(1, pollFailed.size)
        assertEquals("code:RATE_LIMITED", pollFailed.single().detail)
    }

    @Test
    fun verifyApprovedSnapshotAcceptsOnlyTheExactApprovedData() = runTest {
        val repo = repository()
        val prepared = (repo.prepare(qrText(), NOW) as PrepareOutcome.Prepared).pairing
        val base = PairingSessionSnapshot(
            sessionId = prepared.qr.sessionId,
            state = "approved",
            deviceId = DEVICE_ID,
            expiresAtServerMs = prepared.qr.expiresAtServerMs,
            androidPolicyKeyId = prepared.record.keyId,
            androidPolicyPublicKey = prepared.transcript.androidPolicyPublicKey,
            policyEpoch = prepared.record.policyEpoch,
            initialPolicyRevision = prepared.snapshot.revision,
            initialPolicyDigest = prepared.snapshot.digestHex(),
            sasTranscript = prepared.transcript,
            initialPolicyEnvelope = prepared.approvalRequest.initialPolicyEnvelope,
            serverTimeMs = NOW,
            serverTimeProof = ServerTimeProof(
                protocol = "myexodus-browser-time-v1",
                deviceId = DEVICE_ID,
                requestId = "req-1",
                serverTimeMs = NOW,
                controlKeyId = "control-key-1",
                signature = Base64Url.encode(ByteArray(64)),
            ),
        )
        assertTrue(repo.verifyApprovedSnapshot(prepared, base))
        assertTrue(repo.verifyApprovedSnapshot(prepared, base.copy(state = "completed")))

        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(sasTranscript = null)))
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(initialPolicyEnvelope = null)))
        assertFalse(
            repo.verifyApprovedSnapshot(
                prepared,
                base.copy(sasTranscript = prepared.transcript.copy(serverNonce = OTHER_NONCE)),
            ),
        )
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(androidPolicyKeyId = "other-key-id")))
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(androidPolicyPublicKey = OTHER_POINT)))
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(policyEpoch = OTHER_EPOCH)))
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(initialPolicyRevision = "2")))
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(initialPolicyDigest = flipFirstHexChar(base.initialPolicyDigest!!))))

        val envelopeFields = (prepared.approvalRequest.initialPolicyEnvelope as JsonValue.Obj).value
        val headerFields = (envelopeFields.getValue("header") as JsonValue.Obj).value.toMutableMap()
        headerFields["revision"] = JsonValue.Str("2")
        val tamperedEnvelope = JsonValue.Obj(
            envelopeFields + ("header" to JsonValue.Obj(headerFields)),
        )
        assertFalse(repo.verifyApprovedSnapshot(prepared, base.copy(initialPolicyEnvelope = tamperedEnvelope)))
    }

    @Test
    fun codelessChangeToTheSessionNonceChangesTheSasDigest() = runTest {
        val repo = repository()
        val first = (repo.prepare(qrText(), NOW) as PrepareOutcome.Prepared).pairing
        val second = (repo.prepare(qrText(serverNonce = OTHER_NONCE), NOW) as PrepareOutcome.Prepared).pairing
        assertEquals(first.transcript.sessionId, second.transcript.sessionId)
        assertNotEquals(first.transcript.serverNonce, second.transcript.serverNonce)
        assertNotEquals(first.sas.digestHex, second.sas.digestHex)
    }

    @Test
    fun recordCompletedEnrollmentStoresTheDeviceAndNotesTheInitialContentDigest() = runTest {
        val repo = repository()
        val prepared = (repo.prepare(qrText(), NOW) as PrepareOutcome.Prepared).pairing
        repo.recordCompletedEnrollment(prepared, NOW + 500)

        val stored = enrolledDevices.list(ACCOUNT_UID)
        assertEquals(1, stored.size)
        assertEquals(DEVICE_ID, stored[0].deviceId)
        assertEquals(BROWSER_ECDH, stored[0].browserEcdhPublicKey)
        assertEquals("chromium", stored[0].browserFamily)
        assertEquals("Chrome on MacBook", stored[0].browserLabel)
        assertEquals(prepared.record.policyEpoch, stored[0].policyEpoch)
        assertEquals(NOW + 500, stored[0].pairedAtMs)

        val record = publishStore.read(ACCOUNT_UID)!!
        assertEquals(prepared.record.policyEpoch, record.policyEpoch)
        assertEquals(prepared.record.keyId, record.androidPolicyKeyId)
        assertEquals(PolicySnapshotBuilder.contentDigestHex(prepared.snapshot), record.lastContentDigest)
        assertEquals(null, record.lastRevision)
        assertEquals(null, record.pending)
        assertTrue(diagnostics.entries().any { it.code == "device_enrolled" && it.detail == "chromium" })

        val relabeled = (repo.prepare(qrText(label = "Chrome on Work Laptop"), NOW) as PrepareOutcome.Prepared).pairing
        repo.recordCompletedEnrollment(relabeled, NOW + 1_000)
        val replaced = enrolledDevices.list(ACCOUNT_UID)
        assertEquals(1, replaced.size)
        assertEquals("Chrome on Work Laptop", replaced[0].browserLabel)
        assertEquals(NOW + 1_000, replaced[0].pairedAtMs)
    }

    private fun flipFirstHexChar(hex: String): String =
        (if (hex[0] == '0') "1" else "0") + hex.drop(1)

    private fun snapshot(state: String): PairingSessionSnapshot = PairingSessionSnapshot(
        sessionId = "sid-1",
        state = state,
        deviceId = DEVICE_ID,
        expiresAtServerMs = NOW + 300_000,
        androidPolicyKeyId = null,
        androidPolicyPublicKey = null,
        policyEpoch = null,
        initialPolicyRevision = null,
        initialPolicyDigest = null,
        sasTranscript = null,
        initialPolicyEnvelope = null,
        serverTimeMs = NOW,
        serverTimeProof = ServerTimeProof(
            protocol = "myexodus-browser-time-v1",
            deviceId = DEVICE_ID,
            requestId = "req-1",
            serverTimeMs = NOW,
            controlKeyId = "control-key-1",
            signature = Base64Url.encode(ByteArray(64)),
        ),
    )

    private class FakeBrowserApi : BrowserApi {
        val registered = ArrayList<PolicyKeyRegistrationRequest>()
        val approved = ArrayList<PairingApprovalRequest>()
        var onRegister: (PolicyKeyRegistrationRequest) -> PolicyKeyRegistrationResult = { request ->
            PolicyKeyRegistrationResult(request.keyId, request.policyEpoch, "registered", 1_700_000_000_500L)
        }
        var onApprove: (PairingApprovalRequest) -> PairingApprovalResult = { request ->
            PairingApprovalResult("sid", "approved", request.deviceId, 1_700_000_001_000L)
        }
        var onPoll: (String, String) -> PairingSessionSnapshot = { _, _ -> error("unexpected poll") }

        override suspend fun registerPolicyKey(
            token: BrowserAuthToken,
            body: PolicyKeyRegistrationRequest,
        ): PolicyKeyRegistrationResult {
            registered += body
            return onRegister(body)
        }

        override suspend fun approvePairing(
            token: BrowserAuthToken,
            sessionId: String,
            body: PairingApprovalRequest,
        ): PairingApprovalResult {
            approved += body
            return onApprove(body)
        }

        override suspend fun pollPairingSession(
            sessionId: String,
            pairingCapability: String,
            requestId: String,
        ): PairingSessionSnapshot = onPoll(sessionId, pairingCapability)

        override suspend fun listDevices(token: BrowserAuthToken, requestId: String, cursor: String?): BrowserDeviceList =
            error("unused")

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

        override suspend fun publishDevicePolicy(
            token: BrowserAuthToken,
            deviceId: String,
            body: DevicePolicyPublishRequest,
        ): DevicePolicyPublishResult = error("unused")

        override suspend fun browserSummary(
            token: BrowserAuthToken,
            requestId: String,
            pairId: String?,
        ): BrowserSummary = error("unused")

        @Suppress("unused")
        private fun unusedDevice(): BrowserDeviceItem = error("unused")
    }

    private companion object {
        const val NOW = 1_700_000_000_000L
        const val ACCOUNT_UID = "uid-vector-account"
        const val DEVICE_ID = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f"
        const val SERVER_NONCE = "avJ-J5-aIkylMhCQQFOnSoy6PobEToeSed3QQW8YiP4"
        const val OTHER_NONCE = "a_J-J5-aIkylMhCQQFOnSoy6PobEToeSed3QQW8YiP4"
        const val OTHER_EPOCH = "11111111-2222-4333-8444-999999999999"
        const val OTHER_POINT = "BPavaBmRP7R6G7OSybuisBe2lXu7lf-1twwGb0AgSAWTOsZ0hnBztJqURqg7b3JRXbayqZy0LWlKFvGTukatOgY"
        const val BROWSER_ECDH =
            "BMZn1qyCW27jIasQP47G4RKhj-UWTSJv488gf768L0ajcuAatMXcVydJFSpIPqgExHBpWBBxRzyEqIIxzkYH-Dg"
        const val BROWSER_SIGNING =
            "BHZ7K5hW7zOJubHCudCSAmROhbaNHxkGoy8_Pq5MLGOV-EJ0naDIwiElpuumOWTIgQkuk9xKZNKewJcgz1XPyQU"
    }
}
