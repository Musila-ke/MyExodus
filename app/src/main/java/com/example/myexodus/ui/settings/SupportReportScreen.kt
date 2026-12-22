package com.example.myexodus.ui.settings

import android.content.ClipData
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.example.myexodus.R
import com.example.myexodus.settings.supportSnapshotLines
import com.example.myexodus.telemetry.diagnosticsRecorderOrNull
import com.example.myexodus.ui.BackRow
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Task #14: the support report. The user previews exactly what the app recorded about its own
 * features (closed-vocabulary event rows, no personal content) and shares it as plain text
 * through the system sheet — how a device far away is diagnosed without a cable or logcat.
 */
@Composable
internal fun SupportReportScreen(onBack: () -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val shareLabel = stringResource(R.string.settings_support_share)
    // The state snapshot reads the keystore (integrity) — off the main thread like the
    // Settings status rows do; `loaded` separates "still building" from "unavailable".
    var loaded by remember { mutableStateOf(false) }
    var report by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        report = withContext(Dispatchers.IO) {
            diagnosticsRecorderOrNull(context)?.exportText(
                snapshot = supportSnapshotLines(context),
            )
        }
        loaded = true
    }
    Column(modifier = modifier.fillMaxSize()) {
        BackRow(label = stringResource(R.string.settings_support_title), onBack = onBack)
        Column(
            modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                stringResource(R.string.settings_support_body),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            val current = report
            if (current != null) {
                // Owner 2026-12-09: the report can be hundreds of lines, so the share action
                // sits above the preview — never below a scroll the user must walk through.
                Button(
                    onClick = {
                        context.startActivity(
                            Intent.createChooser(
                                supportReportShareIntent(context, current),
                                shareLabel,
                            ),
                        )
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(shareLabel)
                }
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        current,
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            } else if (loaded) {
                Text(
                    stringResource(R.string.settings_support_unavailable),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
    }
}

/**
 * The report travels as a .txt attachment: receiving apps cut a long EXTRA_TEXT body at
 * 20,000 characters (owner report 2026-12-19, measured exactly at 20,000). Falls back to the
 * text extra only when the cache file cannot be written.
 */
internal fun supportReportShareIntent(context: Context, report: String): Intent {
    val file = File(
        File(context.cacheDir, "support-reports").apply { mkdirs() },
        "myexodus-support-report.txt",
    )
    val uri = runCatching {
        file.writeText(report)
        FileProvider.getUriForFile(context, "${context.packageName}.support", file)
    }.getOrNull()
    return Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        if (uri != null) {
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newUri(context.contentResolver, "MyExodus support report", uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } else {
            putExtra(Intent.EXTRA_TEXT, report)
        }
    }
}
