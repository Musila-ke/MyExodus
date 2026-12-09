package com.example.myexodus.ui.settings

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
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.example.myexodus.R
import com.example.myexodus.telemetry.diagnosticsRecorderOrNull
import com.example.myexodus.ui.BackRow

/**
 * Task #14: the support report. The user previews exactly what the app recorded about its own
 * features (closed-vocabulary event rows, no personal content) and shares it as plain text
 * through the system sheet — how a device far away is diagnosed without a cable or logcat.
 */
@Composable
internal fun SupportReportScreen(onBack: () -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val shareLabel = stringResource(R.string.settings_support_share)
    val report = remember {
        diagnosticsRecorderOrNull(context)?.exportText()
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
            if (report != null) {
                // Owner 2026-12-09: the report can be hundreds of lines, so the share action
                // sits above the preview — never below a scroll the user must walk through.
                Button(
                    onClick = {
                        val send = Intent(Intent.ACTION_SEND).apply {
                            type = "text/plain"
                            putExtra(Intent.EXTRA_TEXT, report)
                        }
                        context.startActivity(
                            Intent.createChooser(send, shareLabel),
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
                        report,
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            } else {
                Text(
                    stringResource(R.string.settings_support_unavailable),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
    }
}
