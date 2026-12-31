package com.example.myexodus.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.myexodus.R
import com.example.myexodus.browser.api.BrowserDeviceItem
import com.example.myexodus.browser.notifications.BrowserDeviceNotifications
import com.example.myexodus.browser.pairing.PreparedPairing
import com.example.myexodus.ui.BackRow
import com.example.myexodus.ui.PillTone
import com.example.myexodus.ui.StatusPill
import com.example.myexodus.ui.relativeTimeText
import com.example.myexodus.ui.settings.BrowserProtectionViewModel.BrowserMessage
import com.example.myexodus.ui.settings.BrowserProtectionViewModel.PairingUi
import com.example.myexodus.ui.settings.BrowserProtectionViewModel.UiState

/**
 * Plan §8.9 (Step 7) Android browser protection pane: QR pairing with the eight-digit SAS
 * comparison and explicit approval, the enrolled-browser list with per-device revoke and
 * pending unpair decisions, and the reauthentication path for key-epoch recovery.
 */
@Composable
internal fun BrowserProtectionPane(
    viewModel: BrowserProtectionViewModel,
    onNeedsReauth: () -> Unit,
    onOpenAccount: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    var revokeTarget by remember { mutableStateOf<BrowserDeviceItem?>(null) }
    var deleteTarget by remember { mutableStateOf<BrowserDeviceItem?>(null) }
    LaunchedEffect(Unit) { viewModel.refresh() }

    Column(modifier.fillMaxSize()) {
        BackRow(label = stringResource(R.string.browser_settings_title), onBack = onBack)
        Column(
            modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp).padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            state.message?.let { message ->
                MessageCard(message = message, onDismiss = viewModel::dismissMessage)
            }
            when (val pairing = state.pairing) {
                PairingUi.Idle -> {
                    PairingIntroCard(onPair = viewModel::startScan)
                    DevicesSection(
                        state = state,
                        onRefresh = viewModel::refresh,
                        onOpenAccount = onOpenAccount,
                        onRevoke = { revokeTarget = it },
                        onDelete = { deleteTarget = it },
                        onDecideUnpair = { device, approve ->
                            viewModel.decideUnpair(device.deviceId, device.pendingUnpairRequestId.orEmpty(), approve)
                        },
                    )
                }
                PairingUi.Scanning -> {
                    Text(
                        stringResource(R.string.browser_scan_title),
                        style = MaterialTheme.typography.titleLarge,
                    )
                    BrowserQrScanner(
                        onQrScanned = viewModel::onQrScanned,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    TextButton(
                        onClick = viewModel::cancelPairing,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) { Text(stringResource(R.string.browser_cancel)) }
                }
                PairingUi.Preparing -> ProgressCard(
                    title = stringResource(R.string.browser_preparing_title),
                    body = stringResource(R.string.browser_preparing_body),
                )
                is PairingUi.ConfirmSas -> ConfirmSasCard(
                    prepared = pairing.prepared,
                    onApprove = viewModel::confirmApproval,
                    onCancel = viewModel::cancelPairing,
                )
                is PairingUi.Approving -> ProgressCard(
                    title = stringResource(R.string.browser_approving_title),
                    body = stringResource(R.string.browser_approving_body, pairing.prepared.qr.browserLabel),
                )
                is PairingUi.Waiting -> WaitingCard(
                    prepared = pairing.prepared,
                    onCancel = viewModel::cancelPairing,
                )
                is PairingUi.Completed -> CompletedCard(
                    browserLabel = pairing.browserLabel,
                    onDone = viewModel::cancelPairing,
                )
                PairingUi.NeedsReauth -> NeedsReauthCard(
                    onReauth = onNeedsReauth,
                    onCancel = viewModel::cancelPairing,
                )
                is PairingUi.Failed -> FailedCard(
                    code = pairing.code,
                    onRetry = viewModel::startScan,
                    onClose = viewModel::cancelPairing,
                )
            }
        }
    }

    revokeTarget?.let { device ->
        AlertDialog(
            onDismissRequest = { revokeTarget = null },
            title = { Text(stringResource(R.string.browser_revoke_confirm_title, device.browserLabel)) },
            text = { Text(stringResource(R.string.browser_revoke_confirm_body, device.browserLabel)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        viewModel.revoke(device.deviceId)
                        revokeTarget = null
                    },
                    colors = ButtonDefaults.textButtonColors(
                        contentColor = MaterialTheme.colorScheme.error,
                    ),
                ) { Text(stringResource(R.string.browser_revoke_confirm_action)) }
            },
            dismissButton = {
                TextButton(onClick = { revokeTarget = null }) {
                    Text(stringResource(R.string.browser_cancel))
                }
            },
        )
    }

    deleteTarget?.let { device ->
        val removed = device.deviceStatus == "paired"
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text(stringResource(R.string.browser_delete_confirm_title, device.browserLabel)) },
            text = {
                Text(
                    stringResource(
                        if (removed) R.string.browser_delete_confirm_body_removed
                        else R.string.browser_delete_confirm_body_revoked
                    )
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        viewModel.dismiss(device)
                        deleteTarget = null
                    },
                    colors = ButtonDefaults.textButtonColors(
                        contentColor = MaterialTheme.colorScheme.error,
                    ),
                ) { Text(stringResource(R.string.browser_delete_confirm_action)) }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) {
                    Text(stringResource(R.string.browser_cancel))
                }
            },
        )
    }
}

@Composable
private fun PairingIntroCard(onPair: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(stringResource(R.string.browser_pair_title), style = MaterialTheme.typography.titleLarge)
            Text(
                stringResource(R.string.browser_pair_body),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Button(
                onClick = onPair,
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(stringResource(R.string.browser_pair_action)) }
        }
    }
}

@Composable
private fun ProgressCard(title: String, body: String) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(20.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.titleMedium)
                Text(
                    body,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun ConfirmSasCard(
    prepared: PreparedPairing,
    onApprove: () -> Unit,
    onCancel: () -> Unit,
) {
    var matchConfirmed by remember(prepared) { mutableStateOf(false) }
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                stringResource(R.string.browser_confirm_title),
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                stringResource(
                    R.string.browser_confirm_browser_line,
                    prepared.qr.browserLabel,
                    stringResource(BrowserDeviceNotifications.familyLabelRes(prepared.qr.browserFamily)),
                ),
                style = MaterialTheme.typography.titleMedium,
            )
            Text(
                stringResource(R.string.browser_confirm_fingerprint_label),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                prepared.fingerprintHex.chunked(4).joinToString(" "),
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
            )
            Text(
                stringResource(R.string.browser_confirm_code_label),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                prepared.sas.code.chunked(4).joinToString(" "),
                style = MaterialTheme.typography.headlineMedium,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                stringResource(R.string.browser_confirm_body),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                stringResource(R.string.browser_confirm_warning),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.error,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                val label = stringResource(R.string.browser_confirm_checkbox)
                Checkbox(
                    checked = matchConfirmed,
                    onCheckedChange = { matchConfirmed = it },
                    modifier = Modifier.semantics { contentDescription = label },
                )
                Text(
                    label,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f),
                )
            }
            Text(
                stringResource(R.string.browser_confirm_session_note),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onApprove,
                    enabled = matchConfirmed,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) { Text(stringResource(R.string.browser_confirm_approve)) }
                TextButton(
                    onClick = onCancel,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) { Text(stringResource(R.string.browser_cancel)) }
            }
        }
    }
}

@Composable
private fun WaitingCard(prepared: PreparedPairing, onCancel: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                stringResource(R.string.browser_waiting_title),
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                stringResource(R.string.browser_waiting_body),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                stringResource(
                    R.string.browser_confirm_browser_line,
                    prepared.qr.browserLabel,
                    stringResource(BrowserDeviceNotifications.familyLabelRes(prepared.qr.browserFamily)),
                ),
                style = MaterialTheme.typography.titleMedium,
            )
            Text(
                prepared.sas.code.chunked(4).joinToString(" "),
                style = MaterialTheme.typography.headlineMedium,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                stringResource(R.string.browser_waiting_keep_open),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            TextButton(
                onClick = onCancel,
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(stringResource(R.string.browser_cancel)) }
        }
    }
}

@Composable
private fun CompletedCard(browserLabel: String, onDone: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                stringResource(R.string.browser_completed_title),
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                stringResource(R.string.browser_completed_body, browserLabel),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Button(
                onClick = onDone,
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(stringResource(R.string.browser_done)) }
        }
    }
}

@Composable
private fun NeedsReauthCard(onReauth: () -> Unit, onCancel: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                stringResource(R.string.browser_reauth_title),
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                stringResource(R.string.browser_reauth_body),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Button(
                onClick = onReauth,
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(stringResource(R.string.browser_reauth_action)) }
            TextButton(
                onClick = onCancel,
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(stringResource(R.string.browser_cancel)) }
        }
    }
}

@Composable
private fun FailedCard(code: String, onRetry: () -> Unit, onClose: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                stringResource(R.string.browser_failed_title),
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                stringResource(browserErrorRes(code)),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onRetry,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) { Text(stringResource(R.string.browser_try_again)) }
                TextButton(
                    onClick = onClose,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) { Text(stringResource(R.string.browser_close)) }
            }
        }
    }
}

@Composable
private fun MessageCard(message: BrowserMessage, onDismiss: () -> Unit) {
    val isFailure = message is BrowserMessage.Failure
    val text = when (message) {
        is BrowserMessage.Notice -> stringResource(
            when (message.token) {
                "device_revoked" -> R.string.browser_message_device_revoked
                "device_deleted" -> R.string.browser_message_device_deleted
                "unpair_approved" -> R.string.browser_message_unpair_approved
                "unpair_denied" -> R.string.browser_message_unpair_denied
                else -> R.string.browser_error_generic
            }
        )
        is BrowserMessage.Failure -> stringResource(
            R.string.browser_message_action_failed,
            stringResource(browserErrorRes(message.code)),
        )
    }
    Surface(
        color = if (isFailure) {
            MaterialTheme.colorScheme.errorContainer
        } else {
            MaterialTheme.colorScheme.surfaceContainerHighest
        },
        contentColor = if (isFailure) {
            MaterialTheme.colorScheme.onErrorContainer
        } else {
            MaterialTheme.colorScheme.onSurface
        },
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f).padding(vertical = 6.dp),
            )
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.heightIn(min = 48.dp),
                colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onSurfaceVariant),
            ) { Text(stringResource(R.string.browser_message_dismiss)) }
        }
    }
}

@Composable
private fun DevicesSection(
    state: UiState,
    onRefresh: () -> Unit,
    onOpenAccount: () -> Unit,
    onRevoke: (BrowserDeviceItem) -> Unit,
    onDelete: (BrowserDeviceItem) -> Unit,
    onDecideUnpair: (BrowserDeviceItem, Boolean) -> Unit,
) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            stringResource(R.string.browser_devices_title),
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.weight(1f),
        )
        TextButton(
            onClick = onRefresh,
            enabled = !state.loading,
            modifier = Modifier.heightIn(min = 48.dp),
        ) { Text(stringResource(R.string.browser_devices_refresh)) }
    }
    when {
        state.loadFailed == "NOT_SIGNED_IN" -> InfoCard(
            title = stringResource(R.string.browser_devices_sign_in_title),
            body = stringResource(R.string.browser_devices_sign_in_body),
            actionLabel = stringResource(R.string.browser_devices_open_account),
            onAction = onOpenAccount,
        )
        state.loadFailed != null && state.devices.isEmpty() -> InfoCard(
            title = stringResource(R.string.browser_devices_load_failed_title),
            body = stringResource(browserErrorRes(state.loadFailed)),
            actionLabel = stringResource(R.string.browser_try_again),
            onAction = onRefresh,
        )
        state.loading && state.devices.isEmpty() -> ProgressCard(
            title = stringResource(R.string.browser_devices_loading),
            body = stringResource(R.string.browser_devices_loading_body),
        )
        state.devices.isEmpty() -> InfoCard(
            title = stringResource(R.string.browser_devices_empty_title),
            body = stringResource(R.string.browser_devices_empty_body),
            actionLabel = null,
            onAction = null,
        )
        else -> {
            if (state.loadFailed != null) {
                InfoCard(
                    title = stringResource(R.string.browser_devices_load_failed_title),
                    body = stringResource(browserErrorRes(state.loadFailed)),
                    actionLabel = stringResource(R.string.browser_try_again),
                    onAction = onRefresh,
                )
            }
            state.devices.forEach { device ->
                DeviceCard(
                    device = device,
                    busy = state.busyDeviceId == device.deviceId,
                    actionsEnabled = state.busyDeviceId == null,
                    onRevoke = { onRevoke(device) },
                    onDelete = { onDelete(device) },
                    onDecideUnpair = { approve -> onDecideUnpair(device, approve) },
                )
            }
        }
    }
}

@Composable
private fun InfoCard(
    title: String,
    body: String,
    actionLabel: String?,
    onAction: (() -> Unit)?,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(
                body,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (actionLabel != null && onAction != null) {
                TextButton(
                    onClick = onAction,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) { Text(actionLabel) }
            }
        }
    }
}

@Composable
private fun DeviceCard(
    device: BrowserDeviceItem,
    busy: Boolean,
    actionsEnabled: Boolean,
    onRevoke: () -> Unit,
    onDelete: () -> Unit,
    onDecideUnpair: (Boolean) -> Unit,
) {
    var expanded by remember(device.deviceId) { mutableStateOf(false) }
    val paired = device.deviceStatus == "paired"
    val removed = paired && device.uninstallSignalReceivedAtServerMs != null
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    device.browserLabel,
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f),
                )
                StatusPill(
                    text = stringResource(
                        when {
                            !paired -> R.string.browser_device_status_revoked
                            removed -> R.string.browser_device_status_removed
                            else -> R.string.browser_device_status_paired
                        }
                    ),
                    tone = if (paired && !removed) PillTone.POSITIVE else PillTone.NEGATIVE,
                )
            }
            val family = stringResource(BrowserDeviceNotifications.familyLabelRes(device.browserFamily))
            val seen = if (device.lastSeenAtServerMs == null) {
                stringResource(R.string.browser_device_never_seen)
            } else {
                stringResource(
                    R.string.browser_device_last_seen,
                    relativeTimeText(System.currentTimeMillis(), device.lastSeenAtServerMs),
                )
            }
            Text(
                stringResource(R.string.browser_device_meta_line, family, seen),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                stringResource(deviceSummaryRes(device)),
                style = MaterialTheme.typography.bodyMedium,
            )
            if (device.pendingUnpairRequestId != null && paired) {
                HorizontalDivider(
                    modifier = Modifier.padding(vertical = 6.dp),
                    color = MaterialTheme.colorScheme.outlineVariant,
                )
                Text(
                    stringResource(R.string.browser_device_unpair_request),
                    style = MaterialTheme.typography.bodyMedium,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(
                        onClick = { onDecideUnpair(true) },
                        enabled = actionsEnabled,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) { Text(stringResource(R.string.browser_device_unpair_approve)) }
                    OutlinedButton(
                        onClick = { onDecideUnpair(false) },
                        enabled = actionsEnabled,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) { Text(stringResource(R.string.browser_device_unpair_deny)) }
                    if (busy) {
                        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(
                    onClick = { expanded = !expanded },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(
                        stringResource(
                            if (expanded) R.string.browser_device_details_hide
                            else R.string.browser_device_details_show
                        )
                    )
                }
                Spacer(Modifier.weight(1f))
                if (paired && !removed) {
                    TextButton(
                        onClick = onRevoke,
                        enabled = actionsEnabled,
                        colors = ButtonDefaults.textButtonColors(
                            contentColor = MaterialTheme.colorScheme.error,
                        ),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) { Text(stringResource(R.string.browser_device_revoke)) }
                } else {
                    TextButton(
                        onClick = onDelete,
                        enabled = actionsEnabled,
                        colors = ButtonDefaults.textButtonColors(
                            contentColor = MaterialTheme.colorScheme.error,
                        ),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) { Text(stringResource(R.string.browser_device_delete)) }
                }
                if (busy) {
                    CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                }
            }
            if (expanded) {
                HorizontalDivider(
                    modifier = Modifier.padding(vertical = 4.dp),
                    color = MaterialTheme.colorScheme.outlineVariant,
                )
                if (device.uninstallSignalReceivedAtServerMs != null) {
                    DeviceDetailLine(
                        stringResource(
                            R.string.browser_device_uninstall_line,
                            relativeTimeText(System.currentTimeMillis(), device.uninstallSignalReceivedAtServerMs),
                        )
                    )
                }
                DeviceDetailLine(
                    stringResource(
                        R.string.browser_device_policy_line,
                        device.activePolicyRevision ?: stringResource(R.string.browser_device_none),
                        device.acknowledgedPolicyRevision ?: stringResource(R.string.browser_device_not_yet),
                    )
                )
                DeviceDetailLine(
                    stringResource(
                        R.string.browser_device_dataset_line,
                        device.activeDatasetVersion ?: stringResource(R.string.browser_device_none),
                        device.acknowledgedDatasetVersion ?: stringResource(R.string.browser_device_not_yet),
                    )
                )
                DeviceDetailLine(
                    stringResource(
                        R.string.browser_device_access_line,
                        stringResource(hostAccessRes(device.hostAccess)),
                        stringResource(enforcementRes(device.enforcement)),
                    )
                )
                DeviceDetailLine(
                    stringResource(
                        R.string.browser_device_presence_line,
                        stringResource(presenceRes(device.presence)),
                        stringResource(freshnessRes(device.policyFreshness)),
                    )
                )
            }
        }
    }
}

@Composable
private fun DeviceDetailLine(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

internal fun deviceSummaryRes(device: BrowserDeviceItem): Int = when {
    device.deviceStatus == "revoked" -> R.string.browser_device_summary_revoked
    device.deviceStatus == "paired" && device.uninstallSignalReceivedAtServerMs != null ->
        R.string.browser_device_summary_uninstalled
    device.lastSeenAtServerMs == null -> R.string.browser_device_summary_not_connected
    device.hostAccess == "missing" -> R.string.browser_device_summary_site_access_missing
    device.hostAccess == "restricted" -> R.string.browser_device_summary_site_access_restricted
    device.enforcement == "active" && device.presence == "not_recently_connected" ->
        R.string.browser_device_summary_active_stale
    device.enforcement == "active" -> R.string.browser_device_summary_active
    device.enforcement == "partial" -> R.string.browser_device_summary_partial
    device.enforcement == "unavailable" -> R.string.browser_device_summary_unavailable
    else -> R.string.browser_device_summary_pending
}

internal fun browserErrorRes(code: String): Int = when (code) {
    "qr_invalid" -> R.string.browser_error_qr_invalid
    "qr_expired" -> R.string.browser_error_qr_expired
    "session_expired" -> R.string.browser_error_session_expired
    "session_cancelled" -> R.string.browser_error_session_cancelled
    "SAS_MISMATCH" -> R.string.browser_error_sas_mismatch
    "NOT_SIGNED_IN" -> R.string.browser_error_not_signed_in
    "NETWORK_FAILURE", "TIMEOUT" -> R.string.browser_error_network
    "RATE_LIMITED" -> R.string.browser_error_rate_limited
    "SERVICE_UNAVAILABLE" -> R.string.browser_error_unavailable
    "ACCOUNT_CHANGED" -> R.string.browser_error_account_changed
    "ENVELOPE_FAILED" -> R.string.browser_error_envelope
    else -> R.string.browser_error_generic
}

private fun presenceRes(value: String): Int = when (value) {
    "active_recently_seen" -> R.string.browser_presence_active_recently_seen
    "not_recently_connected" -> R.string.browser_presence_not_recently_connected
    else -> R.string.browser_value_unknown
}

private fun freshnessRes(value: String): Int = when (value) {
    "current" -> R.string.browser_freshness_current
    "stale" -> R.string.browser_freshness_stale
    else -> R.string.browser_value_unknown
}

private fun hostAccessRes(value: String): Int = when (value) {
    "all_sites" -> R.string.browser_host_access_all_sites
    "restricted" -> R.string.browser_host_access_restricted
    "missing" -> R.string.browser_host_access_missing
    else -> R.string.browser_host_access_unknown
}

private fun enforcementRes(value: String): Int = when (value) {
    "active" -> R.string.browser_enforcement_active
    "partial" -> R.string.browser_enforcement_partial
    "unavailable" -> R.string.browser_enforcement_unavailable
    else -> R.string.browser_enforcement_unknown
}
