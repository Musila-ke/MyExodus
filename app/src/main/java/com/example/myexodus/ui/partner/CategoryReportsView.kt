package com.example.myexodus.ui.partner

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.example.myexodus.R
import com.example.myexodus.domainintel.CategoryDigestReport
import com.example.myexodus.ui.settings.categoryNameRes
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * Plan §8.14/AR-08: the partner's view of the server-authoritative category digests. Fetched
 * on open over the authenticated callable — the server revalidates the relationship and live
 * consent, so a revoked digest never renders even if this phone still shows an older wake.
 *
 * Copy contract (§8.14): every line says "device-reported blocked DNS requests" and explains
 * that background requests may contribute; nothing here claims the subject intentionally
 * visited a site or category. Category names appear only after this authenticated fetch,
 * never in a notification.
 *
 * Digests carry the subject uid but not a local name: one partner account can support several
 * people, so the list is time-ordered, not mis-attributed to whichever partner is selected.
 */
@Composable
internal fun CategoryReportsView(onLoad: suspend () -> List<CategoryDigestReport>?) {
    var attempt by remember { mutableIntStateOf(0) }
    var loading by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    var reports by remember { mutableStateOf<List<CategoryDigestReport>>(emptyList()) }

    LaunchedEffect(attempt) {
        loading = true
        failed = false
        val loaded = runCatching { onLoad() }.getOrNull()
        reports = loaded.orEmpty()
        failed = loaded == null
        loading = false
    }

    // Scrolls with the hub's own scroller; a nested verticalScroll here crashed with an
    // infinite-height constraint (2026-12-11).
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        when {
            loading -> Row(
                modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator(modifier = Modifier.padding(4.dp))
                Text(
                    stringResource(R.string.partner_reports_loading),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            failed -> ReportCard(
                title = stringResource(R.string.partner_reports_error_title),
                body = stringResource(R.string.partner_reports_error_body),
            ) {
                Button(onClick = { attempt++ }) {
                    Text(stringResource(R.string.partner_reports_retry))
                }
            }
            reports.isEmpty() -> ReportCard(
                title = stringResource(R.string.partner_reports_empty_title),
                body = stringResource(R.string.partner_reports_empty_body),
            )
            else -> reports.forEach { digest -> DigestCard(digest) }
        }
    }
}

@Composable
private fun ReportCard(
    title: String,
    body: String,
    action: (@Composable () -> Unit)? = null,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(body, style = MaterialTheme.typography.bodyMedium)
            action?.invoke()
        }
    }
}

@Composable
private fun DigestCard(digest: CategoryDigestReport) {
    val day = runCatching {
        LocalDate.parse(digest.utcDate).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM))
    }.getOrDefault(digest.utcDate)
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(day, style = MaterialTheme.typography.titleMedium)
            digest.categories.forEachIndexed { index, category ->
                if (index > 0) HorizontalDivider()
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        stringResource(categoryNameRes(category.categoryId)),
                        style = MaterialTheme.typography.bodyLarge,
                    )
                    Text(
                        pluralStringResource(
                            R.plurals.partner_reports_blocked_count,
                            category.count.toInt(),
                            category.count,
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Text(
                stringResource(R.string.partner_reports_source_note),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}
