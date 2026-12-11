package com.example.myexodus.update

import android.content.Context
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
import androidx.work.workDataOf
import com.example.myexodus.domainintel.DatasetUpdateConfig
import com.example.myexodus.domainintel.DatasetUpdateState
import com.example.myexodus.domainintel.DatasetUpdater
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import java.util.concurrent.TimeUnit

/**
 * Plan §8.2: metadata discovery. This worker never installs, and it starts a transfer only
 * through [UpdateCoordinator.backgroundCheckFinished] when standing consent is on.
 * It is also the scheduled trigger for the signed dataset channel (plan §8.9): the dataset
 * updater keeps its own shared 24-hour timestamp, so running it on every tick is cheap.
 */
@HiltWorker
class UpdateCheckWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val coordinator: UpdateCoordinator,
    private val datasetUpdater: DatasetUpdater,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        runCatching { datasetUpdater.checkIfDue() }
            .onFailure { android.util.Log.w("MyExodusDatasetUpdater", "dataset check threw: ${it.javaClass.simpleName}") }
        if (!coordinator.configured) return Result.success()
        return when (coordinator.check(manual = false)) {
            CheckOutcome.UPDATED -> {
                coordinator.backgroundCheckFinished(
                    foreground = inputData.getBoolean(KEY_FOREGROUND, false),
                )
                Result.success()
            }
            CheckOutcome.THROTTLED, CheckOutcome.NOT_CONFIGURED -> Result.success()
            CheckOutcome.FAILED -> {
                val error = UpdateStateStore(applicationContext).lastCheckError()
                if (error in TRANSIENT) Result.retry() else Result.success()
            }
        }
    }

    companion object {
        private const val WORK_NAME = "update_check"
        private const val WORK_NAME_FOREGROUND = "update_check_foreground"
        private const val KEY_FOREGROUND = "foreground"

        fun enqueue(context: Context) {
            if (!UpdateConfig.configured && !DatasetUpdateConfig.configured) return
            val request = PeriodicWorkRequestBuilder<UpdateCheckWorker>(
                UpdateConfig.CHECK_INTERVAL_HOURS,
                TimeUnit.HOURS,
                UpdateConfig.CHECK_FLEX_HOURS,
                TimeUnit.HOURS,
            ).setConstraints(
                Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
            ).build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request,
            )
        }

        /** Plan §R01: a foreground entry after 24 hours joins one bounded metadata check. */
        fun enqueueForegroundIfDue(context: Context) {
            if (!UpdateConfig.configured && !DatasetUpdateConfig.configured) return
            val now = System.currentTimeMillis()
            val policyDue = UpdateConfig.configured &&
                now - UpdateStateStore(context).lastCheckAtMs() >=
                TimeUnit.HOURS.toMillis(UpdateConfig.CHECK_INTERVAL_HOURS)
            // §8.9: one shared 24-hour slot for the dataset channel too; the updater re-checks
            // its own timestamp under its lock, so an extra one-time worker is harmless.
            val datasetDue = DatasetUpdateConfig.configured && DatasetUpdateState(context).due(now)
            if (!policyDue && !datasetDue) return
            val request = OneTimeWorkRequestBuilder<UpdateCheckWorker>()
                .setInputData(workDataOf(KEY_FOREGROUND to true))
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
                )
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                WORK_NAME_FOREGROUND,
                ExistingWorkPolicy.KEEP,
                request,
            )
        }

        private val TRANSIENT = setOf(
            AttemptError.NETWORK_UNAVAILABLE,
            AttemptError.NETWORK_TIMEOUT,
            AttemptError.HOST_THROTTLED,
            AttemptError.HOST_UNAVAILABLE,
        )
    }
}
