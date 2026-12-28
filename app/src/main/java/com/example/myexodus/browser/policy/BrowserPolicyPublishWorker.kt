package com.example.myexodus.browser.policy

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.example.myexodus.util.canExpediteWork
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject

/** One §8.9 publisher pass. Retries only on a retryable transport answer; the pending
 *  publication is persisted before the first send, so a retry replays the identical requests. */
@HiltWorker
class BrowserPolicyPublishWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val publisher: BrowserPolicyPublisher,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val outcome = publisher.publishPolicyChange()
        return if (outcome is PolicyPublishOutcome.Incomplete && outcome.retryable) {
            Result.retry()
        } else {
            Result.success()
        }
    }
}

const val BROWSER_POLICY_PUBLISH_WORK_NAME = "browser-policy-publish-now"

/** REPLACE is safe: the pending publication is persisted before the first send, so a pass
 *  cancelled mid-flight replays the same revision and request IDs on the next run. */
fun enqueueBrowserPolicyPublishNow(context: Context) {
    WorkManager.getInstance(context).enqueueUniqueWork(
        BROWSER_POLICY_PUBLISH_WORK_NAME,
        ExistingWorkPolicy.REPLACE,
        browserPolicyPublishRequest(),
    )
}

internal fun browserPolicyPublishRequest(expedited: Boolean = canExpediteWork()) =
    OneTimeWorkRequestBuilder<BrowserPolicyPublishWorker>()
        .setConstraints(
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
        )
        .apply {
            if (expedited) {
                setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }
        }
        .build()
