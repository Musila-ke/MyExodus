package com.example.myexodus.browser.devices

import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserDeviceItem
import com.example.myexodus.browser.api.RevokeDeviceRequest
import com.example.myexodus.browser.api.UnpairDecisionRequest
import com.example.myexodus.browser.policy.EnrolledBrowserDeviceStore
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

sealed interface DevicesOutcome {
    data class Loaded(val devices: List<BrowserDeviceItem>) : DevicesOutcome
    data class Failed(val code: String) : DevicesOutcome
}

sealed interface DeviceActionOutcome {
    data object Done : DeviceActionOutcome
    data class Failed(val code: String) : DeviceActionOutcome
}

/** Android device management for plan §8.9/§8.10: paginated device list, revoke and
 *  approve/deny pending unpair requests through the Firebase-authenticated routes. */
@Singleton
class BrowserDevicesRepository @Inject constructor(
    private val api: BrowserApi,
    private val auth: BrowserAuth,
    private val enrolledDevices: EnrolledBrowserDeviceStore,
    private val dismissedDevices: DismissedBrowserDeviceStore,
    private val diagnostics: DiagnosticsRecorder,
) {
    suspend fun list(): DevicesOutcome {
        val token = auth.current() ?: return DevicesOutcome.Failed("NOT_SIGNED_IN")
        val devices = ArrayList<BrowserDeviceItem>()
        var cursor: String? = null
        var pages = 0
        try {
            do {
                if (++pages > MAX_PAGES) {
                    diagnostics.record(DiagnosticArea.BROWSER, "devices_load_failed", "code:PAGINATION_LIMIT")
                    return DevicesOutcome.Failed("PAGINATION_LIMIT")
                }
                val page = api.listDevices(token, UUID.randomUUID().toString(), cursor)
                devices += page.devices
                cursor = page.nextCursor
            } while (cursor != null)
        } catch (e: BrowserApiException) {
            diagnostics.record(DiagnosticArea.BROWSER, "devices_load_failed", "code:${e.code}")
            return DevicesOutcome.Failed(e.code)
        }
        val dismissed = dismissedDevices.list(token.uid)
        val visible = devices.filterNot { it.deviceId in dismissed && isDismissable(it) }
        diagnostics.record(DiagnosticArea.BROWSER, "devices_loaded", "count:${visible.size}")
        return DevicesOutcome.Loaded(visible)
    }

    suspend fun revoke(deviceId: String): DeviceActionOutcome {
        val token = auth.current() ?: return DeviceActionOutcome.Failed("NOT_SIGNED_IN")
        return try {
            api.revokeDevice(token, deviceId, RevokeDeviceRequest(UUID.randomUUID().toString(), "android_revoked"))
            enrolledDevices.remove(token.uid, deviceId)
            diagnostics.record(DiagnosticArea.BROWSER, "device_revoked")
            DeviceActionOutcome.Done
        } catch (e: BrowserApiException) {
            diagnostics.record(DiagnosticArea.BROWSER, "device_revoke_failed", "code:${e.code}")
            DeviceActionOutcome.Failed(e.code)
        }
    }

    suspend fun decideUnpair(deviceId: String, unpairRequestId: String, approve: Boolean): DeviceActionOutcome {
        val token = auth.current() ?: return DeviceActionOutcome.Failed("NOT_SIGNED_IN")
        val decision = if (approve) "approve" else "deny"
        return try {
            api.decideUnpair(token, deviceId, UnpairDecisionRequest(UUID.randomUUID().toString(), unpairRequestId, decision))
            if (approve) enrolledDevices.remove(token.uid, deviceId)
            diagnostics.record(DiagnosticArea.BROWSER, "unpair_decided", decision)
            DeviceActionOutcome.Done
        } catch (e: BrowserApiException) {
            diagnostics.record(DiagnosticArea.BROWSER, "unpair_decision_failed", "code:${e.code}")
            DeviceActionOutcome.Failed(e.code)
        }
    }

    /** Deletes a revoked or removed device from the owner's list. A removed device is still
     *  paired server-side, so it is revoked first; a failed revoke keeps it listed. */
    suspend fun dismiss(device: BrowserDeviceItem): DeviceActionOutcome {
        val token = auth.current() ?: return DeviceActionOutcome.Failed("NOT_SIGNED_IN")
        if (!isDismissable(device)) return DeviceActionOutcome.Failed("DEVICE_STATE_CONFLICT")
        val removed = device.deviceStatus == "paired"
        if (removed) {
            when (val revoked = revoke(device.deviceId)) {
                DeviceActionOutcome.Done -> Unit
                is DeviceActionOutcome.Failed -> return revoked
            }
        }
        dismissedDevices.add(token.uid, device.deviceId)
        diagnostics.record(DiagnosticArea.BROWSER, "device_dismissed", if (removed) "removed" else "revoked")
        return DeviceActionOutcome.Done
    }

    private fun isDismissable(device: BrowserDeviceItem): Boolean =
        device.deviceStatus != "paired" || device.uninstallSignalReceivedAtServerMs != null

    private companion object {
        // DELETED DEVICES page at 50; 40 pages is far past any real account and stops a
        // cursor loop from spinning forever.
        const val MAX_PAGES = 40
    }
}
