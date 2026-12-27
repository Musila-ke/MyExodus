package com.example.myexodus.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.myexodus.R
import com.example.myexodus.domainintel.CategoryTaxonomy
import com.example.myexodus.domainintel.DomainIntelStatus
import com.example.myexodus.settings.openPrivateDnsSettings
import com.example.myexodus.ui.BackRow

/**
 * Plan §8.2 category settings: per-category explicit opt-in with a scope confirmation, the
 * user's own rule hosts as the suggestion reason (shown only here, never uploaded), an
 * independent per-category partner-sharing consent with the exact partner-visible preview, the
 * 18+ gate for sensitive categories, and truthful FR-16 status including the UDP-53-only
 * coverage limit. Immediate revocation is a switch; "Stop all sharing" clears every share
 * consent in one tap.
 */
@Composable
internal fun CategorySettingsScreen(
    viewModel: DomainIntelViewModel,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val status by viewModel.status.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var confirmEnable by remember { mutableStateOf<DomainIntelViewModel.CategoryUi?>(null) }
    var confirmShare by remember { mutableStateOf<DomainIntelViewModel.CategoryUi?>(null) }

    LaunchedEffect(Unit) { viewModel.refresh() }

    Column(modifier.fillMaxSize()) {
        BackRow(label = stringResource(R.string.categories_title), onBack = onBack)
        Column(
            modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp).padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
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
                    Text(
                        stringResource(statusLabelRes(status)),
                        style = MaterialTheme.typography.headlineSmall,
                    )
                    Text(
                        stringResource(R.string.categories_coverage),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        state.activation?.let {
                            stringResource(R.string.categories_dataset_line, it.activeSequence)
                        } ?: stringResource(R.string.categories_dataset_missing),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (status == DomainIntelStatus.DEGRADED_PRIVATE_DNS) {
                        Text(
                            stringResource(R.string.categories_private_dns_fix),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        TextButton(
                            onClick = { openPrivateDnsSettings(context) },
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .semantics { contentDescription = "Open settings, Private DNS" },
                            contentPadding = PaddingValues(horizontal = 0.dp),
                        ) {
                            Text(stringResource(R.string.private_dns_open_settings))
                        }
                    }
                }
            }

            state.categories.forEach { category ->
                CategoryCard(
                    category = category,
                    youtubeRestricted = state.youtubeRestricted,
                    onToggleBlocking = { enabled ->
                        if (enabled) confirmEnable = category
                        else viewModel.setEnabled(category.definition.id, false)
                    },
                    onToggleShare = { share ->
                        if (share &&
                            CategoryTaxonomy.isSensitive(category.definition.id) &&
                            !state.ageVerified
                        ) {
                            confirmShare = category
                        } else {
                            viewModel.setShared(category.definition.id, share)
                        }
                    },
                    onToggleYoutube = if (category.definition.id == CategoryTaxonomy.ADULT) {
                        viewModel::setYoutubeRestricted
                    } else {
                        null
                    },
                )
            }

            Surface(
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            stringResource(R.string.categories_protection_share_title),
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            stringResource(R.string.categories_protection_share_subtitle),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    val shareLabel = stringResource(R.string.categories_protection_share_title)
                    Switch(
                        checked = state.protectionSharing,
                        onCheckedChange = viewModel::setProtectionSharing,
                        modifier = Modifier.semantics {
                            contentDescription = shareLabel
                        },
                    )
                }
            }

            if (state.protectionSharing || state.categories.any { it.shared }) {
                TextButton(onClick = viewModel::stopAllSharing) {
                    Text(stringResource(R.string.categories_stop_all_sharing))
                }
            }
        }
    }

    confirmEnable?.let { category ->
        val name = stringResource(categoryNameRes(category.definition.id))
        AlertDialog(
            onDismissRequest = { confirmEnable = null },
            title = { Text(stringResource(R.string.categories_scope_title, name)) },
            text = { Text(stringResource(R.string.categories_scope_body, name)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        viewModel.setEnabled(category.definition.id, true)
                        confirmEnable = null
                    },
                ) { Text(stringResource(R.string.categories_scope_confirm)) }
            },
            dismissButton = {
                TextButton(onClick = { confirmEnable = null }) {
                    Text(stringResource(R.string.categories_cancel))
                }
            },
        )
    }

    confirmShare?.let { category ->
        AlertDialog(
            onDismissRequest = { confirmShare = null },
            title = { Text(stringResource(R.string.categories_sensitive_title)) },
            text = { Text(stringResource(R.string.categories_sensitive_body)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        viewModel.confirmAge()
                        viewModel.setShared(category.definition.id, true)
                        confirmShare = null
                    },
                ) { Text(stringResource(R.string.categories_sensitive_confirm)) }
            },
            dismissButton = {
                TextButton(onClick = { confirmShare = null }) {
                    Text(stringResource(R.string.categories_cancel))
                }
            },
        )
    }
}

@Composable
private fun CategoryCard(
    category: DomainIntelViewModel.CategoryUi,
    youtubeRestricted: Boolean,
    onToggleBlocking: (Boolean) -> Unit,
    onToggleShare: (Boolean) -> Unit,
    onToggleYoutube: ((Boolean) -> Unit)?,
) {
    val name = stringResource(categoryNameRes(category.definition.id))
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(name, style = MaterialTheme.typography.titleMedium)
                    if (category.origins.isNotEmpty()) {
                        val shown = category.origins.take(3).joinToString(", ")
                        val extra = category.origins.size - 3
                        val listing = if (extra > 0) {
                            pluralStringResource(R.plurals.categories_suggested_more, extra, shown, extra)
                        } else {
                            shown
                        }
                        Text(
                            stringResource(R.string.categories_suggested_by, listing),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Switch(
                    checked = category.enabled,
                    onCheckedChange = onToggleBlocking,
                    modifier = Modifier.semantics { contentDescription = name },
                )
            }
            if (category.enabled) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            stringResource(R.string.categories_share_title),
                            style = MaterialTheme.typography.bodyLarge,
                        )
                        Text(
                            stringResource(R.string.categories_share_subtitle, name),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(
                        checked = category.shared,
                        onCheckedChange = onToggleShare,
                        modifier = Modifier.width(52.dp).semantics {
                            contentDescription = "Share $name with partner"
                        },
                    )
                }
                if (category.shared) {
                    Text(
                        stringResource(R.string.categories_share_preview, name),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (onToggleYoutube != null) {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                stringResource(R.string.categories_youtube_title),
                                style = MaterialTheme.typography.bodyLarge,
                            )
                            Text(
                                stringResource(R.string.categories_youtube_subtitle),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Switch(
                            checked = youtubeRestricted,
                            onCheckedChange = onToggleYoutube,
                            modifier = Modifier.width(52.dp).semantics {
                                contentDescription = "Restrict YouTube"
                            },
                        )
                    }
                }
            }
        }
    }
}

internal fun statusLabelRes(status: DomainIntelStatus): Int = when (status) {
    DomainIntelStatus.STOPPED -> R.string.categories_status_off
    DomainIntelStatus.STARTING -> R.string.categories_status_starting
    DomainIntelStatus.ACTIVE_UDP_DNS_ONLY -> R.string.categories_status_active
    DomainIntelStatus.DEGRADED_PRIVATE_DNS -> R.string.categories_status_private_dns
    DomainIntelStatus.DEGRADED_POLICY_UNAVAILABLE -> R.string.categories_status_policy_unavailable
    DomainIntelStatus.DEGRADED_DATASET_MISSING -> R.string.categories_status_dataset_missing
    DomainIntelStatus.DEGRADED_DATASET_INVALID -> R.string.categories_status_dataset_invalid
    DomainIntelStatus.DEGRADED_STALE_DATASET -> R.string.categories_status_stale
    DomainIntelStatus.REMOTE_DISABLED -> R.string.categories_status_remote_disabled
    DomainIntelStatus.ERROR -> R.string.categories_status_error
}

internal fun statusTone(status: DomainIntelStatus): StatusTone? = when (status) {
    DomainIntelStatus.ACTIVE_UDP_DNS_ONLY -> StatusTone.GOOD
    DomainIntelStatus.STOPPED, DomainIntelStatus.STARTING -> null
    else -> StatusTone.ATTENTION
}
