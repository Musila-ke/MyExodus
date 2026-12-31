package com.example.myexodus.accountability.sync

import android.util.Log
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.workDataOf
import com.example.myexodus.accountability.delivery.enqueueDeviceContactProbe
import com.example.myexodus.accountability.enrollment.EnrollmentDao
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.PartnerBrowserAlert
import com.example.myexodus.data.db.entity.PartnerEventJournal
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.telemetry.diagnosticsRecorderOrNull
import com.example.myexodus.util.canExpediteWork
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Plan §8 Step 7 / Step 9 (client side) / AD-11: the FCM receiver. Every push is a generic
 * wake signal (§8.12: `{v:"1", type:"SYNC_AVAILABLE", messageId?}`) — never content — so
 * this service never renders a partner event itself; it hands the optional messageId to the
 * sync pipeline and lets the local processing path (dedup, verify, decrypt, notify) own
 * everything downstream. A wake with no messageId still runs the pass, which is how in-app
 * sync stays current when a visible notification is muted or never shown.
 *
 * Some callbacks are rendered here as local notifications posted immediately — all are
 * data-only pushes whose event must alert now, not at the next sync pass:
 * - `partner_nudge` (SOS §8.17/FR-20): the payload carries no content to protect, and a nudge
 *   must alert now, not at the next work run. Since D16 (owner ruling 2026-10-23) the push
 *   carries the pair id; this phone resolves its own pairing label and names the sender,
 *   keeping the generic copy when no label resolves. The card itself still comes from
 *   Firestore via Home's listener.
 * - `PARTNER_AVAILABILITY` (owner ruling 2026-11-12): the DMS availability/enforcement notice.
 *   The provider-rendered version could only carry fixed anonymous copy and a bare launcher
 *   tap (owner report: the tap "took me nowhere"), so the server sends data-only and this
 *   service names the partner and routes the tap to their check-ins page.
 * - `PARTNER_CATEGORY_DIGEST` (§8.14) and `PARTNER_SHARING_UPDATE` (owner directive
 *   2026-12-11): the wake is the event — an opaque id plus the routing pair id; the copy
 *   renders locally and the tap opens that pair's reports page.
 * - `PARTNER_PROTECTION_UPDATE` (ADR #350): the phone's protection turned off (STOPPED) or
 *   stayed limited past the server's debounce (DEGRADED); the announced episode ended is
 *   RECOVERED and DEGRADED carries a closed cause token (ADR #355).
 * - `PARTNER_UNINSTALL_SIGNAL` / `PARTNER_BROWSER_ALERT` (#187, ADR #378): the browser on the
 *   laptop reported a removal signal or lost an important permission; the wake carries a
 *   closed kind token and the routing pair id, the copy renders here, and the receipt is
 *   persisted as a partner_browser_alert row (owner directive 2026-12-30) so the alert shows
 *   in Recent activity and Rules & blocks, clickable through to Rules & blocks.
 *
 * All other callbacks enqueue the same one-time partner-sync work rather than doing work
 * inline: the service's execution window is short. The work is EXPEDITED (owner ruling
 * 2026-11-09: a partner alert must land within seconds of being sent): a normal-priority
 * request waits for a scheduler slot and is deferred outright in Doze, which is exactly how
 * the receiver's pull became "15 minutes to hours late". If the expedited quota is spent,
 * [OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST] degrades to the old behavior — a late
 * run, never a lost one (the mailbox stays the source of truth). `onDeletedMessages`
 * enqueues the same watermark-reconciling pass (plan §8 Step 9's
 * `triggerFullMailboxReconciliation` — the pass IS the reconciliation, so no separate
 * sync-required flag is persisted), and a wake's messageId rides into the work as input
 * data so the pull can handle that exact message first.
 */
@AndroidEntryPoint
class PartnerMessagingService : FirebaseMessagingService() {

    // Field injection never runs for the directly constructed service in the instrumented
    // test seam; partnerNameFor() treats that as "no local label" and posts the generic copy.
    @Inject lateinit var enrollmentDao: EnrollmentDao

    /** Owner directive 2026-12-30: browser alerts travel as FCM wakes only (no mailbox
     *  document), so the row the feed and Rules & blocks read is written here on receipt. */
    @Inject lateinit var storeFactory: AppRulesStoreFactory

    /** Directly constructed in the instrumented test seam, where Hilt has not run either. */
    private val diagnostics: DiagnosticsRecorder?
        get() = runCatching { diagnosticsRecorderOrNull(this) }.getOrNull()

    override fun onMessageReceived(message: RemoteMessage) {
        // SOS §8.17/§6.7: a partner_nudge push is rendered here and now — one local
        // notification, nothing else: no Firestore reads, no decryption, no network from this
        // callback (the Home listener renders the card independently). The only read is the
        // bounded local-label lookup below (D16). An invalid nudge_id is ignored, never
        // posted, never synced; an unusable pair id only costs the name.
        if (message.data[PartnerNudgePush.TYPE_KEY] == PartnerNudgePush.TYPE_PARTNER_NUDGE) {
            val nudgeId = PartnerNudgePush.validNudgeId(message.data[PartnerNudgePush.NUDGE_ID_KEY])
            if (nudgeId == null) {
                Log.w(TAG, "partner_nudge push without a valid nudge_id — ignored")
                diagnostics?.record(DiagnosticArea.PARTNER, "push_ignored", "invalid_nudge_id")
            } else {
                val partnerName = partnerNameFor(
                    PartnerNudgePush.validPairId(message.data[PartnerNudgePush.PAIR_ID_KEY]),
                )
                // The label itself is never logged (telemetry hygiene: no uids, names, pairs).
                Log.i(TAG, "nudge push — posting " + if (partnerName != null) "named" else "generic")
                PartnerNotifications.notifyPartnerNudge(this, nudgeId, partnerName)
            }
            return
        }
        when (val wake = PartnerPushParser.parse(message.data)) {
            is PartnerPushWake.Sync -> {
                if (wake.messageId != null) {
                    Log.i(TAG, "wake for ${wake.messageId}")
                } else {
                    Log.i(TAG, "generic wake — full sync pass")
                }
                // ADR #349: arrival time of the wake, so a late notification can be traced to
                // the push path or to the sync pass that follows it.
                diagnostics?.record(
                    DiagnosticArea.PARTNER,
                    "push_wake_received",
                    if (wake.messageId != null) "with_id" else "generic",
                )
                enqueueSync(wake.messageId)
            }
            // §8.7: the evaluator saw no accepted signed contact and woke this app. The
            // id-less payload is the legacy DMS probe (45-minute beat) — still answered the
            // old way until Phase 7 retires that worker. An id means the signed-contact
            // evaluator: post the silent, user-visible status entry that justifies the
            // high-priority wake, then send the answering contact inside the probe window.
            is PartnerPushWake.LivenessProbe -> {
                val probeId = wake.probeId
                if (probeId != null) {
                    Log.i(TAG, "signed liveness probe — checking connection")
                    PartnerNotifications.notifyLivenessProbe(this)
                    enqueueDeviceContactProbe(this, probeId)
                } else {
                    Log.i(TAG, "liveness probe — forcing a heartbeat")
                    enqueueHeartbeatProbe()
                }
            }
            is PartnerPushWake.Availability -> {
                Log.i(TAG, "availability notice — ${wake.noticeType}")
                PartnerNotifications.notifyAvailabilityNotice(
                    this,
                    wake.pairId,
                    partnerNameFor(wake.pairId),
                    wake.noticeType,
                )
            }
            // Plan §8.14: the payload is an opaque id plus the routing pair id (owner
            // report 2026-12-19); the copy is generic (named when this phone knows the
            // partner) and the reports page fetches the server inbox when opened. The
            // stable id keys the tray entry, so an at-least-once duplicate replaces
            // instead of duplicating.
            is PartnerPushWake.CategoryReport -> {
                Log.i(TAG, "category digest wake")
                PartnerNotifications.notifyCategoryReport(
                    this,
                    wake.notificationId,
                    wake.pairId,
                    partnerNameFor(wake.pairId),
                )
            }
            // Owner directive 2026-12-11: a partner flipped a share toggle — the event
            // itself must reach this phone now, so it is rendered here. Owner directive
            // 2026-12-12: the copy names the changed scope/category; the reports page still
            // fetches the authoritative detail on tap.
            is PartnerPushWake.SharingUpdate -> {
                Log.i(TAG, "sharing update wake")
                PartnerNotifications.notifySharingUpdate(
                    this,
                    wake.notificationId,
                    wake.active,
                    wake.scope,
                    wake.categoryIds,
                    wake.pairId,
                )
            }
            // ADR #350: the phone's protection turned off, stayed limited past the server's
            // debounce, or the announced episode ended (RECOVERED, ADR #355) — the event
            // itself must reach this phone now. Closed state and cause vocabulary; the copy
            // renders locally, the tap opens the pair's reports page.
            is PartnerPushWake.ProtectionUpdate -> {
                Log.i(TAG, "protection update wake")
                diagnostics?.record(DiagnosticArea.PARTNER, "protection_push", wake.state)
                PartnerNotifications.notifyProtectionUpdate(
                    this,
                    wake.notificationId,
                    wake.state,
                    wake.pairId,
                    partnerNameFor(wake.pairId),
                    wake.cause,
                )
            }
            // #187 (ADR #378): a desktop-browser removal signal or permission loss on the
            // owner's own browser — rendered locally with closed kind vocabulary, recorded
            // for the feed/Rules rows (owner directive 2026-12-30); the tap opens the pair's
            // Rules & blocks page. #220 adds SITE_BLOCKED (personal-rule site blocked).
            is PartnerPushWake.BrowserAlert -> {
                Log.i(TAG, "browser alert wake — ${wake.kind}")
                diagnostics?.record(DiagnosticArea.PARTNER, "browser_alert_push", wake.kind)
                recordBrowserAlert(wake)
                PartnerNotifications.notifyBrowserAlert(
                    this,
                    wake.notificationId,
                    wake.kind,
                    wake.pairId,
                    partnerNameFor(wake.pairId),
                    wake.host,
                )
            }
            PartnerPushWake.Ignored -> {
                Log.i(TAG, "ignoring unrecognized push (from ${message.from})")
                diagnostics?.record(DiagnosticArea.PARTNER, "push_ignored", "unrecognized")
            }
        }
    }

    /** Token rotation: the new token must be registered or push dies silently (AD-18c).
     *  The sync pass includes registration, so the hop is the same as every other wake. */
    override fun onNewToken(token: String) {
        Log.i(TAG, "FCM token rotated — re-registering via sync pass")
        diagnostics?.record(DiagnosticArea.PARTNER, "push_token_rotated")
        enqueueSync(null)
    }

    /** FCM dropped queued messages (device offline past its buffer, app force-stopped for
     *  long stretches): the mailbox, not the push channel, is the source of truth — run the
     *  sync pass to pick up whatever the push path missed. */
    override fun onDeletedMessages() {
        Log.w(TAG, "FCM deleted queued messages — reconciling")
        diagnostics?.record(DiagnosticArea.PARTNER, "push_deleted_messages")
        enqueueSync(null)
    }

    /** D16: this phone's own name for the pair — a single-row local read, bounded so a busy or
     *  broken DB can never hold the FCM callback open. Null on every failure path (no pair
     *  row, uninitialized test seam, storage error): the post keeps the generic copy. */
    private fun partnerNameFor(pairId: String?): String? {
        if (pairId == null || !::enrollmentDao.isInitialized) return null
        return runCatching {
            runBlocking {
                withTimeoutOrNull(LABEL_LOOKUP_TIMEOUT_MS) { enrollmentDao.getByPairId(pairId) }
            }
        }.getOrNull()?.let(::displayNameOf)
    }

    /** Owner directive 2026-12-30: the row backing Recent activity and Rules & blocks — the
     *  push is the alert's only transport, so dismissing the tray notification must not erase
     *  it. Bounded like the label lookup: the FCM callback never waits on a busy DB, and a
     *  failed write is a diagnostics row (the notification still posts either way). */
    private fun recordBrowserAlert(wake: PartnerPushWake.BrowserAlert) {
        val pairId = wake.pairId ?: return
        if (!::storeFactory.isInitialized) return
        val stored = runCatching {
            runBlocking {
                withTimeoutOrNull(STORE_TIMEOUT_MS) {
                    val now = System.currentTimeMillis()
                    val store = storeFactory.open() ?: return@withTimeoutOrNull false
                    store.partnerBrowserAlertDao().apply {
                        deleteExpired(now)
                        insert(
                            PartnerBrowserAlert(
                                pairId = pairId,
                                eventId = wake.notificationId,
                                kind = wake.kind,
                                host = wake.host,
                                occurredAtMs = now,
                                expiresAtMs = now + PartnerEventJournal.RETENTION_MILLIS,
                            ),
                        )
                    }
                    true
                }
            }
        }.getOrNull()
        if (stored == true) {
            diagnostics?.record(DiagnosticArea.PARTNER, "browser_alert_stored", wake.kind)
        } else {
            diagnostics?.record(DiagnosticArea.PARTNER, "browser_alert_store_failed", wake.kind)
        }
    }

    private fun enqueueSync(messageId: String?) {
        WorkManager.getInstance(this).enqueueUniqueWork(
            WAKE_WORK_NAME,
            ExistingWorkPolicy.KEEP,
            partnerWakeRequest(messageId),
        )
    }

    /** A separate unique name so a queued generic wake (KEEP, no force flag) cannot swallow
     *  the probe's forced heartbeat; the pass body is the same and dedup-safe. */
    private fun enqueueHeartbeatProbe() {
        WorkManager.getInstance(this)
            .enqueueUniqueWork(PROBE_WORK_NAME, ExistingWorkPolicy.KEEP, partnerProbeRequest())
    }

    private companion object {
        const val TAG = "MyExodusPush"
        // Distinct from the periodic work's name ("partner-sync" in MyExodusApp): sharing a
        // unique name would let KEEP suppress the wake while periodic work is enqueued.
        const val WAKE_WORK_NAME = "partner-sync-wake"
        const val PROBE_WORK_NAME = "partner-liveness-probe"
        const val LABEL_LOOKUP_TIMEOUT_MS = 1_000L
        const val STORE_TIMEOUT_MS = 1_000L
    }
}

/** The wake request — top-level internal so a JVM test can pin the expedited flag that the
 *  seconds-level delivery contract depends on. */
internal fun partnerWakeRequest(
    messageId: String?,
    expedited: Boolean = canExpediteWork(),
): OneTimeWorkRequest =
    OneTimeWorkRequestBuilder<PartnerSyncWorker>()
        .apply {
            if (messageId != null) setInputData(workDataOf(PARTNER_WAKE_MESSAGE_ID to messageId))
            if (expedited) {
                setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }
        }
        .build()

/** The liveness-probe request (forced heartbeat) — expedited for the same reason: the server
 *  has already waited 45 minutes for a beat. */
internal fun partnerProbeRequest(expedited: Boolean = canExpediteWork()): OneTimeWorkRequest =
    OneTimeWorkRequestBuilder<PartnerSyncWorker>()
        .setInputData(workDataOf(PARTNER_FORCE_HEARTBEAT to true))
        .apply {
            if (expedited) {
                setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }
        }
        .build()
