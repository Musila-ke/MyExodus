package com.example.myexodus.accountability.monitoring

import android.util.Log
import com.example.myexodus.accountability.enrollment.EnrollmentDao
import com.example.myexodus.accountability.serialization.AccessibilityGapCause
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.accountability.sync.displayNameOf
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.PartnerEventJournal
import com.example.myexodus.data.db.entity.PartnerProtectionGap
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.telemetry.ProductAnalytics

/**
 * Owner directive 2026-11-10, shared by both transports: a grant the other phone lost alerts
 * only when a rule assigned to this partner still needs it, and the loss is also a feed row
 * (Rules & blocks), not only a tray notification. Extracted from the legacy chain callback so
 * the staged observation projection raises the identical alert from a delivered
 * `MONITORING_UPDATE`.
 */
class PartnerPermissionLossReporter(
    private val storeFactory: AppRulesStoreFactory,
    private val enrollmentDao: EnrollmentDao,
    private val notifyLost: (
        pairId: String,
        partnerName: String,
        needing: Map<MonitoringCapability, List<String>>,
        accessibilityCause: AccessibilityGapCause?,
    ) -> Unit,
    private val diagnostics: DiagnosticsRecorder,
    private val analytics: ProductAnalytics,
    private val now: () -> Long = System::currentTimeMillis,
) {
    suspend fun report(
        pairId: String,
        eventId: String,
        occurredAtMinute: Long,
        lost: Set<MonitoringCapability>,
        accessibilityCause: AccessibilityGapCause? = null,
        /** False for mailbox history: the feed row still lands, only the tray is spared. */
        notify: Boolean = true,
    ) {
        if (lost.isEmpty()) return
        runCatching {
            val store = storeFactory.open() ?: return@runCatching
            val rows = store.partnerRuleChangeDao().recent(pairId, now(), RULE_FEED_LIMIT)
            val needing = rulesNeeding(rows, lost)
            if (needing.isEmpty()) {
                // Owner incident 2026-12-27 (#159): a loss no live rule needs raises no gap row
                // and no tray alert — without this row the skip was invisible remotely.
                lost.sortedBy { it.wire }.forEach { capability ->
                    diagnostics.record(
                        DiagnosticArea.PERMISSIONS,
                        "gap_skipped_no_rules_${capability.wire.lowercase()}",
                    )
                }
                return@runCatching
            }
            needing.keys.sortedBy { it.wire }.forEach { capability ->
                diagnostics.record(
                    DiagnosticArea.PERMISSIONS,
                    "gap_raised_${capability.wire.lowercase()}",
                    accessibilityCause?.takeIf { capability == MonitoringCapability.ACCESSIBILITY }?.wire,
                )
            }
            val nowMs = now()
            runCatching {
                needing.forEach { (capability, rules) ->
                    store.partnerProtectionGapDao().insert(
                        PartnerProtectionGap(
                            pairId = pairId,
                            eventId = eventId,
                            capability = capability.wire,
                            cause = if (capability == MonitoringCapability.ACCESSIBILITY) {
                                accessibilityCause?.wire
                            } else {
                                null
                            },
                            ruleNames = PartnerProtectionGap.encodeRuleNames(rules),
                            occurredAtMs = occurredAtMinute * 60_000L,
                            expiresAtMs = nowMs + PartnerEventJournal.RETENTION_MILLIS,
                        ),
                    )
                }
            }.onFailure {
                // A live loss's tray post below still runs (it must not be silenced), so this
                // diagnostic is what explains a notification whose feed row is missing.
                Log.w(TAG, "protection gap store failed pairId=$pairId", it)
                diagnostics.record(DiagnosticArea.PERMISSIONS, "gap_store_failed")
            }
            if (notify) {
                enrollmentDao.getByPairId(pairId)?.let { enrollment ->
                    notifyLost(pairId, displayNameOf(enrollment), needing, accessibilityCause)
                    needing.keys.sortedBy { it.wire }.forEach { capability ->
                        analytics.logEvent(
                            ProductAnalytics.EVENT_GAP_ALERT_SHOWN,
                            "capability" to capability.wire,
                        )
                    }
                }
            }
        }.onFailure { Log.w(TAG, "permission-lost notification failed pairId=$pairId", it) }
    }

    private companion object {
        const val TAG = "MyExodusPermissionLoss"
        const val RULE_FEED_LIMIT = 100
    }
}
