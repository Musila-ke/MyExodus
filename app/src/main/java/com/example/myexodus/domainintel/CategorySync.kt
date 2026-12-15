package com.example.myexodus.domainintel

import android.content.Context
import androidx.core.content.edit
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OutOfQuotaPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.example.myexodus.data.db.dao.DomainIntelDao
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.util.canExpediteWork
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.concurrent.TimeUnit

/**
 * Plan §6.4/§8.12 scheduling for the category accountability sync (consent mirror + closed-day
 * uploads). The consent mirror is what makes revocation take effect server-side, so a consent
 * change expedites a pass (AR-09: immediate revocation); the periodic 6-hour cadence otherwise
 * covers day-close uploads and retries.
 */
internal object CategorySync {

    const val WORK_NAME = "category-sync"
    const val NOW_WORK_NAME = "category-sync-now"

    private const val PREFS = "domain_intel_sync"
    private const val KEY_SENT_CONSENT = "sent_consent"

    /**
     * The canonical wire state of a consent payload — equal consent renders an equal string.
     * The worker compares it against [sentConsent] instead of tracking a mutable dirty flag:
     * a flag cleared after the send would swallow a toggle made during the network call, and
     * a lost update here means a revocation never reaches the server.
     */
    fun consentState(
        ageVerified: Boolean,
        protectionSharing: Boolean,
        categories: List<Pair<Int, Boolean>>,
        recipients: CategoryRecipients?,
    ): String = (if (ageVerified) "1" else "0") + "|" +
        (if (protectionSharing) "1" else "0") + "|" +
        categories.sortedBy { it.first }
            .joinToString(";") { (id, share) -> "$id=${if (share) 1 else 0}" } + "|" +
        // Recipient mapping (owner directive 2026-12-15): a rule change that moves a partner
        // between categories changes the wire state even when the toggles did not. Null =
        // classification unavailable — recipient fields omitted, server keeps its stored map.
        (recipients?.let { map ->
            map.categoryPairIds.toSortedMap().entries.joinToString(";") { (id, pairs) ->
                "$id=" + pairs.sorted().joinToString(",")
            } + "|" + map.protectionPairIds.sorted().joinToString(",")
        } ?: "-")

    fun sentConsent(context: Context): String? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY_SENT_CONSENT, null)

    /** Stores the state the server acknowledged. A toggle made while the call was in flight
     *  leaves a different local state, so the next pass resends; the server audits real
     *  changes only, so an equal state never adds audit noise. A lost write (apply vs commit)
     *  only causes the same harmless resend. */
    fun markConsentSent(context: Context, state: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit { putString(KEY_SENT_CONSENT, state) }
    }
}

/**
 * §4.10's 30-day sweep: rows past the server window can never land, so they are deleted
 * whatever their upload state; unsent ones are recorded as a count-only diagnostic (never a
 * category, per AR-07).
 */
internal suspend fun retainCategoryEvents(
    dao: DomainIntelDao,
    diagnostics: DiagnosticsRecorder,
    sharedCategoryIds: List<Int>,
) {
    val cutoff = LocalDate.now(ZoneOffset.UTC).minusDays(30).toString()
    val lost = if (sharedCategoryIds.isEmpty()) {
        0
    } else {
        dao.countUnsentBefore(cutoff, sharedCategoryIds)
    }
    dao.deleteUploadedOrExpiredBefore(cutoff)
    dao.deleteCategorySitesBefore(cutoff)
    if (lost > 0) diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "queue_expired", lost.toString())
}

fun enqueueCategorySync(context: Context) {
    val request = PeriodicWorkRequestBuilder<CategorySyncWorker>(6, TimeUnit.HOURS)
        .setConstraints(
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
        )
        .build()
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        CategorySync.WORK_NAME,
        ExistingPeriodicWorkPolicy.UPDATE,
        request,
    )
}

/** Consent revocations must reach the server now. REPLACE (not KEEP) because a toggle made
 *  while a pass is mid-flight must not be swallowed by that pass's older state — passes are
 *  idempotent (server-side eventId dedup), so cancelling and restarting loses nothing. */
fun enqueueCategorySyncNow(context: Context) {
    WorkManager.getInstance(context).enqueueUniqueWork(
        CategorySync.NOW_WORK_NAME,
        ExistingWorkPolicy.REPLACE,
        categorySyncNowRequest(),
    )
}

internal fun categorySyncNowRequest(expedited: Boolean = canExpediteWork()) =
    OneTimeWorkRequestBuilder<CategorySyncWorker>()
        .setConstraints(
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
        )
        .apply {
            if (expedited) {
                setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }
        }
        .build()
