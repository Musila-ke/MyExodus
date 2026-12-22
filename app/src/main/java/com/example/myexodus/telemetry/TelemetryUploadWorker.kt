package com.example.myexodus.telemetry

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.hilt.work.HiltWorker
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.example.myexodus.BuildConfig
import com.example.myexodus.accountability.sync.PairUidResolver
import com.example.myexodus.accountability.sync.PushInstallationRegistrar
import com.example.myexodus.accountability.sync.await
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout

/**
 * Observability directive §3D/§8 (owner directive 2026-12-22): drains the local diagnostics
 * ledger to the remote event store in labeled batches, so a device's history can be queried
 * per installation instead of only through a user-shared support report or Crashlytics
 * aggregates. Reuses the exact rail the ledger already writes: same closed-vocabulary rows,
 * same Settings opt-out ([CrashReporting.enabled]) — off means zero uploads. Rows are marked
 * uploaded only after the server acknowledges; the server's doc id is deterministic per
 * (installation, event id), so a retry after a lost response is idempotent. Failures stay in
 * the ledger, are bounded by the 500-row cap and 30-day retention, and never block the app.
 */
@HiltWorker
class TelemetryUploadWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val diagnostics: DiagnosticsRecorder,
    private val crashReporting: CrashReporting,
    private val uidResolver: PairUidResolver,
    private val functions: FirebaseFunctions,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = try {
        withTimeout(PASS_TIMEOUT_MS) { runPass() }
    } catch (e: TimeoutCancellationException) {
        recordFailure("upload_timeout")
        Result.retry()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Log.w(TAG, "telemetry upload failed: ${e.javaClass.simpleName}")
        recordFailure("upload_failed", e.javaClass.simpleName)
        Result.retry()
    }

    /** One ledger row per failure episode: the latch clears on the next successful call so a
     *  long backend outage cannot fill the 500-row ledger with retry noise. */
    private fun recordFailure(code: String, detail: String? = null) {
        if (failureRecorded) return
        failureRecorded = true
        diagnostics.record(DiagnosticArea.TELEMETRY, code, detail)
    }

    private suspend fun runPass(): Result {
        if (!crashReporting.enabled) return Result.success()
        if (diagnostics.pendingForUpload(1).isEmpty()) return Result.success()
        // Signed-out/transitioning session: nothing to send under; the next periodic pass
        // re-checks rather than retrying in a backoff loop for the whole signed-out period.
        uidResolver.ensureUid() ?: return Result.success()
        val installId = PushInstallationRegistrar.installationIdOf()
        if (installId == null) {
            recordFailure("no_install_id")
            return Result.retry()
        }
        val appMeta = PayloadMeta(
            versionCode = BuildConfig.VERSION_CODE,
            versionName = BuildConfig.VERSION_NAME,
            api = Build.VERSION.SDK_INT,
            oem = Build.MANUFACTURER.orEmpty(),
        )
        var calls = 0
        while (calls++ < MAX_CALLS_PER_PASS) {
            val pending = diagnostics.pendingForUpload(TelemetryUploadClient.MAX_EVENTS_PER_CALL)
            if (pending.isEmpty()) return Result.success()
            val payload = TelemetryUploadClient.payload(
                installId = installId,
                events = pending,
                versionCode = appMeta.versionCode,
                versionName = appMeta.versionName,
                api = appMeta.api,
                oem = appMeta.oem,
            )
            try {
                functions.getHttpsCallable(TelemetryUploadClient.CALLABLE).call(payload).await()
            } catch (e: FirebaseFunctionsException) {
                when (e.code) {
                    // ACCOUNT_DELETING: the tombstone rejects while a deletion runs; the
                    // account (and its data) is going away — stop, don't retry against it.
                    FirebaseFunctionsException.Code.PERMISSION_DENIED -> return Result.success()
                    // A batch the server refuses can never succeed unchanged; dropping it
                    // keeps one bad row from pinning the queue head forever (local export
                    // keeps the row; only the remote copy is lost).
                    FirebaseFunctionsException.Code.INVALID_ARGUMENT -> {
                        Log.w(TAG, "telemetry batch rejected: ${e.message}")
                        // The server sends closed reason tokens; anything else is not echoed.
                        val reason = e.message
                            ?.takeIf { it.length <= 32 && REASON_TOKEN.matches(it) }
                            ?: "unknown"
                        diagnostics.record(DiagnosticArea.TELEMETRY, "batch_rejected", reason)
                        diagnostics.markUploaded(pending.map { it.id }.toSet())
                        return Result.success()
                    }
                    else -> {
                        Log.w(TAG, "telemetry upload deferred: ${e.code}")
                        recordFailure("upload_deferred", e.code.name.lowercase())
                        return Result.retry()
                    }
                }
            }
            if (failureRecorded) {
                failureRecorded = false
                diagnostics.record(DiagnosticArea.TELEMETRY, "upload_recovered")
            }
            diagnostics.markUploaded(pending.map { it.id }.toSet())
        }
        return Result.success()
    }

    private data class PayloadMeta(
        val versionCode: Int,
        val versionName: String,
        val api: Int,
        val oem: String,
    )

    companion object {
        const val WORK_NAME = "telemetry_upload_periodic"
        const val NOW_WORK_NAME = "telemetry_upload_now"
        private const val TAG = "MyExodusTelemetryUpload"
        private const val PASS_TIMEOUT_MS = 60_000L
        private const val MAX_CALLS_PER_PASS = 5
        private val REASON_TOKEN = Regex("[A-Za-z0-9_.:+-]+")
        @Volatile private var failureRecorded = false
    }
}

/** Periodic 6-hour drain plus a process-start one-shot so fresh rows (a just-reproduced bug)
 *  don't wait out the period. KEEP: a queued start-up pass is not duplicated. */
fun enqueueTelemetryUpload(context: Context) {
    val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        TelemetryUploadWorker.WORK_NAME,
        ExistingPeriodicWorkPolicy.UPDATE,
        PeriodicWorkRequestBuilder<TelemetryUploadWorker>(6, TimeUnit.HOURS)
            .setConstraints(network)
            .build(),
    )
    WorkManager.getInstance(context).enqueueUniqueWork(
        TelemetryUploadWorker.NOW_WORK_NAME,
        ExistingWorkPolicy.KEEP,
        OneTimeWorkRequestBuilder<TelemetryUploadWorker>()
            .setConstraints(network)
            .build(),
    )
}
