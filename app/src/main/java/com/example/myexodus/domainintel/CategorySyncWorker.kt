package com.example.myexodus.domainintel

import android.content.Context
import android.util.Log
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.example.myexodus.accountability.enrollment.EnrollmentDao
import com.example.myexodus.accountability.sync.PushInstallationRegistrar
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.VaultLockedException
import com.example.myexodus.telemetry.DiagnosticsRecorder
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import java.time.LocalDate
import java.time.ZoneOffset
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout

/**
 * Plan §6.4/§8.13: consent mirror, then closed-day uploads.
 *
 * The consent call runs first because the server authorizes every event against its own
 * consent row (AR-01) — uploading before a revocation lands would briefly keep the revoked
 * category eligible. It is only sent when the local state differs from the last state the
 * server acknowledged, so an unchanged pass costs no callable and the audit trail records
 * real changes, not every pass.
 *
 * Upload rules (§4.10): only CLOSED rows of THIS installation (the FID — the value the server
 * has seen registered) and only for locally shared categories (an unshared category's rows
 * would always be refused, and sitting oldest-first would starve shared rows), batches of ≤50,
 * per-event verdicts honored — ACCEPTED/DUPLICATE mark the row UPLOADED, RETENTION_EXPIRED
 * expires it, NOT_SHARED keeps it CLOSED for a later pass (sharing may be granted), and a
 * server INVALID is expired because no retry can change it.
 */
@HiltWorker
class CategorySyncWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val storeFactory: AppRulesStoreFactory,
    private val registrar: PushInstallationRegistrar,
    private val functions: com.google.firebase.functions.FirebaseFunctions,
    private val diagnostics: DiagnosticsRecorder,
    private val enrollmentDao: EnrollmentDao,
    private val domainIntel: DomainIntelRuntime,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = try {
        withTimeout(PASS_TIMEOUT_MS) { runPass() }
    } catch (e: VaultLockedException) {
        Log.i(TAG, "category sync deferred: vault locked")
        Result.retry()
    } catch (e: TimeoutCancellationException) {
        Log.w(TAG, "category sync timed out")
        Result.retry()
    } catch (e: kotlinx.coroutines.CancellationException) {
        // REPLACE cancels an in-flight pass on a newer consent change — honour it; treating
        // it as a failure would report a retry for work WorkManager already stopped.
        throw e
    } catch (e: Exception) {
        // Transport/auth failure: rows stay CLOSED, the periodic pass retries. Never log
        // event content (AR-07); the exception class names the failure well enough.
        Log.w(TAG, "category sync failed: ${e.javaClass.simpleName}")
        Result.retry()
    }

    private suspend fun runPass(): Result {
        // The callable derives the account from auth; the registrar resolves/ensures the
        // session AND the users/{uid}/push_installations/{FID} row the upload requires.
        if (!registrar.register()) {
            Log.i(TAG, "category sync skipped: registration unavailable")
            return Result.retry()
        }
        val fid = PushInstallationRegistrar.installationIdOf() ?: return Result.retry()
        val store = storeFactory.open() ?: return Result.retry()
        val dao = store.domainIntelDao()

        val categories = dao.preferences().map { it.categoryId to it.shareWithPartner }
        val sharing = dao.protectionSharing()
        val ageVerified = sharing?.ageVerified == true
        val protectionSharing = sharing?.enabled == true
        // Owner directive 2026-12-15: who may see what follows rule assignment — partner
        // scoping rides the consent mirror. A missing dataset leaves the map null (fields
        // omitted → server keeps its stored map) rather than sending an empty "nobody" map.
        domainIntel.awaitPolicy()
        val recipients = if (domainIntel.classificationReady) {
            CategoryRecipients.compute(
                rules = store.restrictionRuleDao().getActiveRules(),
                nowUtcMs = System.currentTimeMillis(),
                livePairIds = enrollmentDao.all().map { it.pairId }.toSet(),
                classifyAny = domainIntel::classifyAny,
            )
        } else null
        val consentState = CategorySync.consentState(ageVerified, protectionSharing, categories, recipients)
        if (consentState != CategorySync.sentConsent(applicationContext)) {
            CategoryInboxClient.setConsent(
                functions,
                categories = categories,
                ageVerified = ageVerified,
                protectionSharing = protectionSharing,
                consentVersion = DomainIntelRuntime.CONSENT_VERSION,
                categoryRecipients = recipients?.categoryPairIds,
                protectionPairIds = recipients?.protectionPairIds,
            )
            // Recorded only after the server acknowledges. A toggle made during the call
            // leaves a different local state, so the next pass resends; a crash before this
            // line only causes a harmless resend of the same state.
            CategorySync.markConsentSent(applicationContext, consentState)
        }

        val sharedIds = categories.filter { it.second }.map { it.first }
        dao.closeStaleOpenDays(LocalDate.now(ZoneOffset.UTC).toString())
        retainCategoryEvents(dao, diagnostics, sharedIds)

        var calls = 0
        while (sharedIds.isNotEmpty() && calls < MAX_CALLS_PER_PASS) {
            val rows = dao.closedEventsForUpload(fid, sharedIds, MAX_EVENTS_PER_CALL)
            if (rows.isEmpty()) return Result.success()
            val now = System.currentTimeMillis()
            val events = rows.map { CategoryInboxClient.wireEvent(fid, it, now) }
            val results = CategoryInboxClient.submit(functions, fid, events)
            if (results.size != rows.size) {
                Log.w(TAG, "upload verdict count ${results.size} != batch ${rows.size} — retrying later")
                return Result.retry()
            }
            calls++
            var progressed = false
            results.forEachIndexed { index, result ->
                val row = rows[index]
                when {
                    result.code == CategoryInboxClient.RESULT_ACCEPTED ||
                        result.code == CategoryInboxClient.RESULT_DUPLICATE -> {
                        dao.markUploaded(fid, row.categoryId, row.utcDate, now)
                        progressed = true
                    }
                    result.code == CategoryInboxClient.RESULT_INVALID -> {
                        // Every INVALID reason is terminal for this row (schema/taxonomy
                        // mismatch, bad times, past the 30-day window): no retry can change it.
                        Log.w(TAG, "event expired: ${result.reason ?: "INVALID"}")
                        dao.markExpired(fid, row.categoryId, row.utcDate)
                        progressed = true
                    }
                    // NOT_SHARED: consent may be granted later — keep CLOSED.
                }
            }
            // NOT_SHARED-only batches would otherwise loop forever over the same rows.
            if (!progressed) return Result.success()
        }
        return Result.success()
    }

    private companion object {
        const val TAG = "MyExodusCategorySync"
        const val PASS_TIMEOUT_MS = 150_000L
        const val MAX_EVENTS_PER_CALL = 50 // server cap (category-inbox-logic MAX_EVENTS_PER_CALL)
        const val MAX_CALLS_PER_PASS = 20 // server rate window (UPLOAD_LIMIT_MAX per 10 min)
    }
}
