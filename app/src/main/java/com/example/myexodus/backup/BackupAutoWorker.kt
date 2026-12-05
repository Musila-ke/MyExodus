package com.example.myexodus.backup

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.example.myexodus.data.db.VaultLockedException
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import java.util.concurrent.TimeUnit

/**
 * ADR #310: the daily automatic-backup trigger. The pass decides from content and state; this
 * worker only maps its outcome onto WorkManager's retry policy.
 */
@HiltWorker
class BackupAutoWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val backup: AutomaticBackup,
    private val diagnostics: DiagnosticsRecorder,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = try {
        val outcome = backup.run()
        diagnostics.record(DiagnosticArea.BACKUP, outcome.code(), outcome.detail())
        if (outcome is AutomaticBackup.Outcome.Failed && outcome.retryable) {
            Result.retry()
        } else {
            Result.success()
        }
    } catch (e: VaultLockedException) {
        // Same deferral as daily maintenance: a later attempt once the App Lock unlock ran.
        diagnostics.record(DiagnosticArea.BACKUP, "vault_locked")
        Result.retry()
    }

    private fun AutomaticBackup.Outcome.code(): String = when (this) {
        AutomaticBackup.Outcome.NotSignedIn -> "not_signed_in"
        AutomaticBackup.Outcome.NotConfigured -> "not_configured"
        AutomaticBackup.Outcome.DeviceKeyMissing -> "device_key_missing"
        AutomaticBackup.Outcome.Unchanged -> "unchanged"
        is AutomaticBackup.Outcome.Uploaded -> "uploaded"
        is AutomaticBackup.Outcome.Failed -> if (retryable) "failed_retryable" else "failed_terminal"
    }

    private fun AutomaticBackup.Outcome.detail(): String? =
        (this as? AutomaticBackup.Outcome.Uploaded)?.let { "rev:${it.revision}" }
}

/** KEEP: the first enqueue pins the schedule and later process starts leave it alone. */
fun enqueueAutomaticBackup(context: Context) {
    val request = PeriodicWorkRequestBuilder<BackupAutoWorker>(24, TimeUnit.HOURS)
        .setConstraints(
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
        )
        .build()
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        AUTOMATIC_BACKUP_WORK_NAME,
        ExistingPeriodicWorkPolicy.KEEP,
        request,
    )
}

/** internal (not private): the instrumented worker test re-enqueues this same work. */
internal const val AUTOMATIC_BACKUP_WORK_NAME = "backup-auto"
