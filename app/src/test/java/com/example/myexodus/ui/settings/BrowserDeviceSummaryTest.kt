package com.example.myexodus.ui.settings

import com.example.myexodus.R
import com.example.myexodus.browser.api.BrowserDeviceItem
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * #198 status truthfulness: the device card summary must match the device's actual reported
 * state — an uninstall signal is never shown as healthy "Paired", lost site access never reads
 * "Protection is active.", and a stale check-in never reads as present-tense protection.
 */
class BrowserDeviceSummaryTest {

    private fun device(
        deviceStatus: String = "paired",
        lastSeenAtServerMs: Long? = 1_000L,
        presence: String = "active_recently_seen",
        hostAccess: String = "all_sites",
        enforcement: String = "active",
        uninstallSignalReceivedAtServerMs: Long? = null,
    ) = BrowserDeviceItem(
        deviceId = "3de51e26-84af-4eef-9917-16d224851cbd",
        browserFamily = "chromium",
        browserLabel = "Chrome on macOS",
        browserVersion = "chrome-150",
        createdAtServerMs = 1_000L,
        lastSeenAtServerMs = lastSeenAtServerMs,
        presence = presence,
        policyFreshness = "current",
        deviceStatus = deviceStatus,
        policyEpoch = "2aef129e-0000-4000-8000-000000000001",
        activePolicyRevision = "17",
        acknowledgedPolicyRevision = "17",
        activeDatasetVersion = "1",
        acknowledgedDatasetVersion = "1",
        hostAccess = hostAccess,
        enforcement = enforcement,
        pendingUnpairRequestId = null,
        uninstallSignalReceivedAtServerMs = uninstallSignalReceivedAtServerMs,
    )

    @Test
    fun `revoked wins over every other state`() {
        assertEquals(
            R.string.browser_device_summary_revoked,
            deviceSummaryRes(device(deviceStatus = "revoked", uninstallSignalReceivedAtServerMs = 2_000L)),
        )
    }

    @Test
    fun `paired device with a removal signal is never summarised as healthy`() {
        // The live post-uninstall server row: deviceStatus paired + signal + hostAccess missing.
        assertEquals(
            R.string.browser_device_summary_uninstalled,
            deviceSummaryRes(
                device(uninstallSignalReceivedAtServerMs = 2_000L, hostAccess = "missing", enforcement = "unavailable"),
            ),
        )
    }

    @Test
    fun `never connected device asks to finish setup`() {
        assertEquals(
            R.string.browser_device_summary_not_connected,
            deviceSummaryRes(device(lastSeenAtServerMs = null, hostAccess = "unknown", enforcement = "unknown")),
        )
    }

    @Test
    fun `lost site access wins over a stored active enforcement`() {
        assertEquals(
            R.string.browser_device_summary_site_access_missing,
            deviceSummaryRes(device(hostAccess = "missing", enforcement = "active")),
        )
        assertEquals(
            R.string.browser_device_summary_site_access_restricted,
            deviceSummaryRes(device(hostAccess = "restricted", enforcement = "active")),
        )
    }

    @Test
    fun `stale check-in never claims present-tense protection`() {
        assertEquals(
            R.string.browser_device_summary_active_stale,
            deviceSummaryRes(device(presence = "not_recently_connected")),
        )
        assertEquals(
            R.string.browser_device_summary_active,
            deviceSummaryRes(device(presence = "active_recently_seen")),
        )
    }

    @Test
    fun `remaining enforcement values map to their own summaries`() {
        assertEquals(R.string.browser_device_summary_partial, deviceSummaryRes(device(enforcement = "partial")))
        assertEquals(R.string.browser_device_summary_unavailable, deviceSummaryRes(device(enforcement = "unavailable")))
        assertEquals(
            R.string.browser_device_summary_pending,
            deviceSummaryRes(device(enforcement = "unknown", hostAccess = "unknown")),
        )
    }
}
