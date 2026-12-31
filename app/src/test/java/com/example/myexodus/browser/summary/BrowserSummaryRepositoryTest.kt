package com.example.myexodus.browser.summary

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserAuthToken
import com.example.myexodus.browser.api.BrowserCategoryCount
import com.example.myexodus.browser.api.BrowserDeviceList
import com.example.myexodus.browser.api.BrowserSummary
import com.example.myexodus.browser.api.BrowserSummarySite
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
class BrowserSummaryRepositoryTest {

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val diagnostics = DiagnosticsRecorder(context, CrashReporting(context))
    private val api = FakeBrowserApi()
    private val token = BrowserAuthToken(ACCOUNT_UID, "id-token")

    private fun repository(auth: BrowserAuth = BrowserAuth { token }): BrowserSummaryRepository =
        BrowserSummaryRepository(api = api, auth = auth, diagnostics = diagnostics)

    private fun browserRows(): List<DiagnosticEntry> =
        diagnostics.entries().filter { it.area == DiagnosticArea.BROWSER.wire }

    private fun summary(incomplete: Boolean = false): BrowserSummary = BrowserSummary(
        timeZone = "Africa/Nairobi",
        receivedDay = "2026-12-28",
        metric = "reported_block_page_displays",
        approximate = true,
        categories = listOf(
            BrowserCategoryCount("adult", 3),
            BrowserCategoryCount("gambling", 0),
            BrowserCategoryCount("social", 2),
            BrowserCategoryCount("personal_rule", 1),
        ),
        sites = listOf(BrowserSummarySite("instagram.com", 1, 1798490000000L)),
        telemetryIncomplete = incomplete,
    )

    @Test
    fun summarySendsThePairScopeAndRecordsCompleteOrIncomplete() = runTest {
        api.onSummary = { summary(incomplete = false) }
        assertEquals(summary(), repository().summary(PAIR_ID))
        val first = api.summaryCalls.single()
        assertEquals(PAIR_ID, first.first)
        assertEquals(token, first.second)
        UUID.fromString(first.third)
        var row = browserRows().single()
        assertEquals("browser_summary_loaded", row.code)
        assertEquals("complete", row.detail)

        api.onSummary = { summary(incomplete = true) }
        assertEquals(summary(incomplete = true), repository().summary(null))
        assertNull(api.summaryCalls.last().first)
        assertNotEquals(api.summaryCalls[0].third, api.summaryCalls[1].third)
        row = browserRows().last()
        assertEquals("browser_summary_loaded", row.code)
        assertEquals("incomplete", row.detail)
    }

    @Test
    fun summaryReturnsNullAndRecordsNotSignedInWithoutTouchingTheApi() = runTest {
        assertNull(repository(auth = BrowserAuth { null }).summary(PAIR_ID))
        assertTrue(api.summaryCalls.isEmpty())
        val row = browserRows().single()
        assertEquals("browser_summary_failed", row.code)
        assertEquals("code:NOT_SIGNED_IN", row.detail)
    }

    @Test
    fun summaryMapsAnApiFailureToNullAndRecordsOnlyTheClosedCode() = runTest {
        api.onSummary = { throw BrowserApiException("FORBIDDEN", 403, false) }
        assertNull(repository().summary(PAIR_ID))
        val row = browserRows().single()
        assertEquals("browser_summary_failed", row.code)
        assertEquals("code:FORBIDDEN", row.detail)
    }

    private class FakeBrowserApi : BrowserApi {
        val summaryCalls = ArrayList<Triple<String?, BrowserAuthToken, String>>()
        var onSummary: (String?) -> BrowserSummary = { error("unused") }

        override suspend fun browserSummary(
            token: BrowserAuthToken,
            requestId: String,
            pairId: String?,
        ): BrowserSummary {
            summaryCalls += Triple(pairId, token, requestId)
            return onSummary(pairId)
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

        override suspend fun publishDevicePolicy(
            token: BrowserAuthToken,
            deviceId: String,
            body: DevicePolicyPublishRequest,
        ): DevicePolicyPublishResult = error("unused")
    }

    private companion object {
        const val ACCOUNT_UID = "uid-vector-account"
        const val PAIR_ID = "pair-1234"
    }
}
