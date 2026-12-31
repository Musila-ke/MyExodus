package com.example.myexodus.ui.settings

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.example.myexodus.browser.api.BrowserDeviceItem
import com.example.myexodus.browser.devices.BrowserDevicesRepository
import com.example.myexodus.browser.devices.DeviceActionOutcome
import com.example.myexodus.browser.devices.DevicesOutcome
import com.example.myexodus.browser.notifications.BrowserDeviceNotifications
import com.example.myexodus.browser.pairing.ApproveOutcome
import com.example.myexodus.browser.pairing.BrowserPairingRepository
import com.example.myexodus.browser.pairing.PollOutcome
import com.example.myexodus.browser.pairing.PrepareOutcome
import com.example.myexodus.browser.pairing.PreparedPairing
import com.example.myexodus.browser.policy.enqueueBrowserPolicyPublishNow
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Browser-accountability plan §8.9 (Step 7): QR pairing flow (scan, SAS comparison, explicit
 * approval, capability-only polling to completion) and enrolled-browser management (list,
 * revoke, pending unpair decision). Closed-vocabulary tokens only; the pairing capability
 * lives in memory inside [PreparedPairing] and is never logged or persisted.
 */
@HiltViewModel
class BrowserProtectionViewModel @Inject constructor(
    private val pairingRepository: BrowserPairingRepository,
    private val devicesRepository: BrowserDevicesRepository,
    @ApplicationContext private val context: Context,
) : ViewModel() {

    sealed interface PairingUi {
        data object Idle : PairingUi
        data object Scanning : PairingUi
        data object Preparing : PairingUi
        data class ConfirmSas(val prepared: PreparedPairing) : PairingUi
        data class Approving(val prepared: PreparedPairing) : PairingUi
        data class Waiting(val prepared: PreparedPairing) : PairingUi
        data class Completed(val browserLabel: String) : PairingUi
        data object NeedsReauth : PairingUi
        data class Failed(val code: String) : PairingUi
    }

    sealed interface BrowserMessage {
        data class Notice(val token: String) : BrowserMessage
        data class Failure(val code: String) : BrowserMessage
    }

    data class UiState(
        val devices: List<BrowserDeviceItem> = emptyList(),
        val loading: Boolean = false,
        val loadFailed: String? = null,
        val busyDeviceId: String? = null,
        val message: BrowserMessage? = null,
        val pairing: PairingUi = PairingUi.Idle,
    )

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private var pollJob: Job? = null

    fun refresh() {
        _state.update { it.copy(loading = true, loadFailed = null) }
        viewModelScope.launch {
            when (val outcome = devicesRepository.list()) {
                is DevicesOutcome.Loaded -> _state.update {
                    it.copy(devices = outcome.devices, loading = false, loadFailed = null)
                }
                is DevicesOutcome.Failed -> _state.update {
                    it.copy(loading = false, loadFailed = outcome.code)
                }
            }
        }
    }

    fun startScan() {
        pollJob?.cancel()
        pollJob = null
        _state.update { it.copy(pairing = PairingUi.Scanning, message = null) }
    }

    fun onQrScanned(text: String) {
        if (_state.value.pairing != PairingUi.Scanning) return
        _state.update { it.copy(pairing = PairingUi.Preparing) }
        viewModelScope.launch {
            val next = when (val outcome = pairingRepository.prepare(text)) {
                is PrepareOutcome.Prepared -> PairingUi.ConfirmSas(outcome.pairing)
                is PrepareOutcome.Rejected -> PairingUi.Failed(outcome.reason)
                PrepareOutcome.NeedsReauth -> PairingUi.NeedsReauth
                is PrepareOutcome.Failed -> PairingUi.Failed(outcome.code)
            }
            _state.update { s -> if (s.pairing == PairingUi.Preparing) s.copy(pairing = next) else s }
        }
    }

    fun confirmApproval() {
        val confirm = _state.value.pairing as? PairingUi.ConfirmSas ?: return
        val prepared = confirm.prepared
        val approving = PairingUi.Approving(prepared)
        _state.update { it.copy(pairing = approving) }
        viewModelScope.launch {
            when (val outcome = pairingRepository.approve(prepared)) {
                is ApproveOutcome.Approved -> {
                    var advanced = false
                    _state.update { s ->
                        if (s.pairing === approving) {
                            advanced = true
                            s.copy(pairing = PairingUi.Waiting(prepared))
                        } else {
                            s
                        }
                    }
                    if (advanced) startPolling(prepared)
                }
                ApproveOutcome.NeedsReauth -> _state.update { s ->
                    if (s.pairing === approving) s.copy(pairing = PairingUi.NeedsReauth) else s
                }
                is ApproveOutcome.Failed -> _state.update { s ->
                    if (s.pairing === approving) s.copy(pairing = PairingUi.Failed(outcome.code)) else s
                }
            }
        }
    }

    fun cancelPairing() {
        pollJob?.cancel()
        pollJob = null
        _state.update { it.copy(pairing = PairingUi.Idle) }
    }

    fun revoke(deviceId: String) = runDeviceAction(deviceId, "device_revoked") {
        devicesRepository.revoke(deviceId)
    }

    fun decideUnpair(deviceId: String, unpairRequestId: String, approve: Boolean) =
        runDeviceAction(deviceId, if (approve) "unpair_approved" else "unpair_denied") {
            devicesRepository.decideUnpair(deviceId, unpairRequestId, approve)
        }

    fun dismiss(device: BrowserDeviceItem) = runDeviceAction(device.deviceId, "device_deleted") {
        devicesRepository.dismiss(device)
    }

    fun dismissMessage() {
        _state.update { it.copy(message = null) }
    }

    private fun startPolling(prepared: PreparedPairing) {
        pollJob?.cancel()
        pollJob = viewModelScope.launch {
            val deadlineMs = prepared.qr.expiresAtServerMs + POLL_GRACE_MS
            while (isActive) {
                if (System.currentTimeMillis() > deadlineMs) {
                    finishWaiting(prepared, PairingUi.Failed("session_expired"))
                    return@launch
                }
                when (val outcome = pairingRepository.pollSession(prepared.qr.sessionId, prepared.qr.pairingCapability)) {
                    is PollOutcome.Polled -> {
                        val snapshot = outcome.snapshot
                        when (snapshot.state) {
                            "completed" -> {
                                if (!pairingRepository.verifyApprovedSnapshot(prepared, snapshot)) {
                                    finishWaiting(prepared, PairingUi.Failed("SAS_MISMATCH"))
                                } else {
                                    pairingRepository.recordCompletedEnrollment(prepared)
                                    // Policy may have changed while the pairing was in flight —
                                    // a pass now publishes a newer revision only if it drifted.
                                    enqueueBrowserPolicyPublishNow(context)
                                    BrowserDeviceNotifications.notifyDevicePaired(
                                        context,
                                        prepared.qr.browserLabel,
                                        prepared.qr.browserFamily,
                                    )
                                    finishWaiting(prepared, PairingUi.Completed(prepared.qr.browserLabel))
                                    refresh()
                                }
                                return@launch
                            }
                            "expired" -> {
                                finishWaiting(prepared, PairingUi.Failed("session_expired"))
                                return@launch
                            }
                            "cancelled" -> {
                                finishWaiting(prepared, PairingUi.Failed("session_cancelled"))
                                return@launch
                            }
                            "approved" -> if (!pairingRepository.verifyApprovedSnapshot(prepared, snapshot)) {
                                finishWaiting(prepared, PairingUi.Failed("SAS_MISMATCH"))
                                return@launch
                            }
                        }
                        delay(POLL_INTERVAL_MS)
                    }
                    is PollOutcome.Failed -> {
                        if (!outcome.retryable) {
                            finishWaiting(prepared, PairingUi.Failed(outcome.code))
                            return@launch
                        }
                        val waitMs = outcome.retryAfterSeconds
                            ?.let { minOf(it * 1000, MAX_RETRY_AFTER_MS) }
                            ?: POLL_INTERVAL_MS
                        delay(waitMs)
                    }
                }
            }
        }
    }

    private fun finishWaiting(prepared: PreparedPairing, next: PairingUi) {
        _state.update { s ->
            val waiting = s.pairing as? PairingUi.Waiting
            if (waiting != null && waiting.prepared === prepared) s.copy(pairing = next) else s
        }
    }

    private fun runDeviceAction(deviceId: String, notice: String, action: suspend () -> DeviceActionOutcome) {
        if (_state.value.busyDeviceId != null) return
        _state.update { it.copy(busyDeviceId = deviceId, message = null) }
        viewModelScope.launch {
            val message = when (val result = action()) {
                DeviceActionOutcome.Done -> BrowserMessage.Notice(notice)
                is DeviceActionOutcome.Failed -> BrowserMessage.Failure(result.code)
            }
            _state.update { it.copy(busyDeviceId = null, message = message) }
            if (message is BrowserMessage.Notice) refresh()
        }
    }

    private companion object {
        const val POLL_INTERVAL_MS = 1_500L
        const val POLL_GRACE_MS = 5_000L
        const val MAX_RETRY_AFTER_MS = 10_000L
    }
}
