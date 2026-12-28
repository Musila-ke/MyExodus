package com.example.myexodus.browser.devices

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.browser.BrowserAuth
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
import com.example.myexodus.browser.api.UnpairDecisionRequest
import com.example.myexodus.browser.api.UnpairDecisionResult
import com.example.myexodus.browser.policy.EnrolledBrowserDevice
import com.example.myexodus.browser.policy.EnrolledBrowserDeviceStore
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticEntry
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class BrowserDevicesRepositoryTest {

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val diagnostics = DiagnosticsRecorder(context, CrashReporting(context))
    private val api = FakeBrowserApi()
    private val enrolledDevices = EnrolledBrowserDeviceStore(context)
    private val token = BrowserAuthToken(ACCOUNT_UID, "id-token")

    private fun repository(auth: BrowserAuth = BrowserAuth { token }): BrowserDevicesRepository =
        BrowserDevicesRepository(api = api, auth = auth, enrolledDevices = enrolledDevices, diagnostics = diagnostics)

    private fun browserRows(): List<DiagnosticEntry> =
        diagnostics.entries().filter { it.area == DiagnosticArea.BROWSER.wire }

    private fun device(id: String, label: String = "Chrome on MacBook"): BrowserDeviceItem = BrowserDeviceItem(
        deviceId = id,
        browserFamily = "chromium",
        browserLabel = label,
        browserVersion = "150.0.7871.125",
        createdAtServerMs = NOW - 86_400_000,
        lastSeenAtServerMs = NOW - 60_000,
        presence = "active_recently_seen",
        policyFreshness = "current",
        deviceStatus = "paired",
        policyEpoch = EPOCH,
        activePolicyRevision = "3",
        acknowledgedPolicyRevision = "3",
        activeDatasetVersion = "5",
        acknowledgedDatasetVersion = "4",
        hostAccess = "all_sites",
        enforcement = "active",
        pendingUnpairRequestId = null,
        uninstallSignalReceivedAtServerMs = null,
    )

    @Test
    fun listFollowsCursorsAcrossPagesAndRecordsTheLoadedCount() = runTest {
        api.onList = { cursor ->
            when (cursor) {
                null -> BrowserDeviceList(listOf(device(DEVICE_A)), "cursor-2")
                "cursor-2" -> BrowserDeviceList(listOf(device(DEVICE_B), device(DEVICE_C)), null)
                else -> error("unexpected cursor $cursor")
            }
        }
        val outcome = repository().list()
        assertTrue(outcome.toString(), outcome is DevicesOutcome.Loaded)
        val loaded = outcome as DevicesOutcome.Loaded
        assertEquals(listOf(DEVICE_A, DEVICE_B, DEVICE_C), loaded.devices.map { it.deviceId })
        assertEquals(listOf(null, "cursor-2"), api.listCalls.map { it.first })
        assertTrue(api.listCalls.all { it.second == token })
        api.listCalls.forEach { call -> UUID.fromString(call.third) }
        assertNotEquals(api.listCalls[0].third, api.listCalls[1].third)
        val row = browserRows().single()
        assertEquals("devices_loaded", row.code)
        assertEquals("count:3", row.detail)
    }

    @Test
    fun listReturnsNotSignedInWithoutTouchingTheApiOrWritingARow() = runTest {
        val outcome = repository(auth = BrowserAuth { null }).list()
        assertEquals(DevicesOutcome.Failed("NOT_SIGNED_IN"), outcome)
        assertTrue(api.listCalls.isEmpty())
        assertTrue(browserRows().isEmpty())
    }

    @Test
    fun listMapsAnApiFailureToItsClosedCodeAndRecordsIt() = runTest {
        api.onList = { throw BrowserApiException("RATE_LIMITED", 429, true, 30) }
        assertEquals(DevicesOutcome.Failed("RATE_LIMITED"), repository().list())
        val row = browserRows().single()
        assertEquals("devices_load_failed", row.code)
        assertEquals("code:RATE_LIMITED", row.detail)
    }

    @Test
    fun listStopsAfterFortyPagesInsteadOfFollowingACursorLoopForever() = runTest {
        api.onList = { BrowserDeviceList(listOf(device(DEVICE_A)), "next") }
        assertEquals(DevicesOutcome.Failed("PAGINATION_LIMIT"), repository().list())
        assertEquals(40, api.listCalls.size)
        val row = browserRows().single()
        assertEquals("devices_load_failed", row.code)
        assertEquals("code:PAGINATION_LIMIT", row.detail)
    }

    @Test
    fun revokeSendsTheAndroidReasonAndRecordsSuccess() = runTest {
        assertEquals(DeviceActionOutcome.Done, repository().revoke(DEVICE_A))
        val (deviceId, body) = api.revokeCalls.single()
        assertEquals(DEVICE_A, deviceId)
        assertEquals("android_revoked", body.reasonCode)
        UUID.fromString(body.requestId)
        api.revokeTokens.forEach { assertEquals(token, it) }
        val row = browserRows().single()
        assertEquals("device_revoked", row.code)
        assertNull(row.detail)
    }

    @Test
    fun revokeMapsAnApiFailureAndRecordsOnlyTheClosedCode() = runTest {
        api.onRevoke = { _, _ -> throw BrowserApiException("DEVICE_NOT_FOUND", 404, false) }
        assertEquals(DeviceActionOutcome.Failed("DEVICE_NOT_FOUND"), repository().revoke(DEVICE_A))
        val row = browserRows().single()
        assertEquals("device_revoke_failed", row.code)
        assertEquals("code:DEVICE_NOT_FOUND", row.detail)
    }

    @Test
    fun decideUnpairSendsApproveAndDenyWithThePendingRequestId() = runTest {
        val repo = repository()
        assertEquals(DeviceActionOutcome.Done, repo.decideUnpair(DEVICE_A, UNPAIR_ID, approve = true))
        assertEquals(DeviceActionOutcome.Done, repo.decideUnpair(DEVICE_B, UNPAIR_ID, approve = false))
        assertEquals(2, api.decideCalls.size)
        assertEquals("approve", api.decideCalls[0].second.decision)
        assertEquals("deny", api.decideCalls[1].second.decision)
        assertTrue(api.decideCalls.all { it.second.unpairRequestId == UNPAIR_ID })
        assertNotEquals(api.decideCalls[0].second.requestId, api.decideCalls[1].second.requestId)
        api.decideCalls.forEach { call -> UUID.fromString(call.second.requestId) }
        assertEquals(listOf("unpair_decided", "unpair_decided"), browserRows().map { it.code })
        assertEquals(listOf("approve", "deny"), browserRows().map { it.detail })
    }

    @Test
    fun decideUnpairMapsAnApiFailureAndRecordsOnlyTheClosedCode() = runTest {
        api.onDecide = { _, _ -> throw BrowserApiException("IDEMPOTENCY_CONFLICT", 409, false) }
        assertEquals(
            DeviceActionOutcome.Failed("IDEMPOTENCY_CONFLICT"),
            repository().decideUnpair(DEVICE_A, UNPAIR_ID, approve = true),
        )
        val row = browserRows().single()
        assertEquals("unpair_decision_failed", row.code)
        assertEquals("code:IDEMPOTENCY_CONFLICT", row.detail)
    }

    @Test
    fun actionsRequireSignInWithoutTouchingTheApi() = runTest {
        val repo = repository(auth = BrowserAuth { null })
        assertEquals(DeviceActionOutcome.Failed("NOT_SIGNED_IN"), repo.revoke(DEVICE_A))
        assertEquals(DeviceActionOutcome.Failed("NOT_SIGNED_IN"), repo.decideUnpair(DEVICE_A, UNPAIR_ID, true))
        assertTrue(api.revokeCalls.isEmpty())
        assertTrue(api.decideCalls.isEmpty())
        assertTrue(browserRows().isEmpty())
    }

    @Test
    fun revokeAndApprovedUnpairDropTheLocalEnrollmentWhileDenyAndFailureKeepIt() = runTest {
        fun enroll(deviceId: String) = enrolledDevices.record(
            ACCOUNT_UID,
            EnrolledBrowserDevice(
                deviceId = deviceId,
                browserEcdhPublicKey = BROWSER_ECDH,
                browserFamily = "chromium",
                browserLabel = "Chrome on MacBook",
                policyEpoch = EPOCH,
                pairedAtMs = NOW,
            ),
        )
        enroll(DEVICE_A)
        enroll(DEVICE_B)
        enroll(DEVICE_C)
        val repo = repository()

        assertEquals(DeviceActionOutcome.Done, repo.revoke(DEVICE_A))
        assertEquals(listOf(DEVICE_B, DEVICE_C), enrolledDevices.list(ACCOUNT_UID).map { it.deviceId })

        assertEquals(DeviceActionOutcome.Done, repo.decideUnpair(DEVICE_B, UNPAIR_ID, approve = true))
        assertEquals(listOf(DEVICE_C), enrolledDevices.list(ACCOUNT_UID).map { it.deviceId })

        assertEquals(DeviceActionOutcome.Done, repo.decideUnpair(DEVICE_C, UNPAIR_ID, approve = false))
        assertEquals(listOf(DEVICE_C), enrolledDevices.list(ACCOUNT_UID).map { it.deviceId })

        enroll(DEVICE_A)
        api.onDecide = { _, _ -> throw BrowserApiException("IDEMPOTENCY_CONFLICT", 409, false) }
        assertEquals(
            DeviceActionOutcome.Failed("IDEMPOTENCY_CONFLICT"),
            repo.decideUnpair(DEVICE_A, UNPAIR_ID, approve = true),
        )
        assertEquals(listOf(DEVICE_C, DEVICE_A), enrolledDevices.list(ACCOUNT_UID).map { it.deviceId })
    }

    private class FakeBrowserApi : BrowserApi {
        val listCalls = ArrayList<Triple<String?, BrowserAuthToken, String>>()
        val revokeCalls = ArrayList<Pair<String, RevokeDeviceRequest>>()
        val revokeTokens = ArrayList<BrowserAuthToken>()
        val decideCalls = ArrayList<Pair<String, UnpairDecisionRequest>>()
        var onList: (String?) -> BrowserDeviceList = { BrowserDeviceList(emptyList(), null) }
        var onRevoke: (String, RevokeDeviceRequest) -> RevokeDeviceResult = { deviceId, _ ->
            RevokeDeviceResult(deviceId, "revoked", RECEIPT_ID, NOW, false)
        }
        var onDecide: (String, UnpairDecisionRequest) -> UnpairDecisionResult = { deviceId, body ->
            if (body.decision == "approve") {
                UnpairDecisionResult(deviceId, body.unpairRequestId, "approve", "revoked", RECEIPT_ID, false)
            } else {
                UnpairDecisionResult(deviceId, body.unpairRequestId, "deny", "paired", null, null)
            }
        }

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
        ): BrowserDeviceList {
            listCalls += Triple(cursor, token, requestId)
            return onList(cursor)
        }

        override suspend fun revokeDevice(
            token: BrowserAuthToken,
            deviceId: String,
            body: RevokeDeviceRequest,
        ): RevokeDeviceResult {
            revokeTokens += token
            revokeCalls += deviceId to body
            return onRevoke(deviceId, body)
        }

        override suspend fun decideUnpair(
            token: BrowserAuthToken,
            deviceId: String,
            body: UnpairDecisionRequest,
        ): UnpairDecisionResult {
            decideCalls += deviceId to body
            return onDecide(deviceId, body)
        }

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
    }

    private companion object {
        const val NOW = 1_700_000_000_000L
        const val ACCOUNT_UID = "uid-vector-account"
        const val DEVICE_A = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f"
        const val DEVICE_B = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70"
        const val DEVICE_C = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e71"
        const val EPOCH = "c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f"
        const val UNPAIR_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        const val RECEIPT_ID = "11111111-2222-4333-8444-555555555555"
        const val BROWSER_ECDH =
            "BMZn1qyCW27jIasQP47G4RKhj-UWTSJv488gf768L0ajcuAatMXcVydJFSpIPqgExHBpWBBxRzyEqIIxzkYH-Dg"
    }
}
