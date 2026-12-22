package com.example.myexodus.telemetry

import android.content.Context
import android.os.Bundle
import com.google.firebase.analytics.FirebaseAnalytics
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Product analytics rail (owner go 2026-12-22): firebase-analytics was already in the build
 * with no logEvent caller, so flows a remote user reports had no console signal. Closed
 * vocabulary only (Decision 12): event names and small fixed params — never labels, package
 * names, or user text — and the same Settings opt-out as [CrashReporting] (whose toggle also
 * switches Firebase Analytics collection off). Best-effort: telemetry never breaks enforcement.
 */
@Singleton
class ProductAnalytics @Inject constructor(
    @ApplicationContext private val appContext: Context,
    private val crashReporting: CrashReporting,
) {
    fun logEvent(name: String, vararg params: Pair<String, String>) {
        if (!crashReporting.enabled) return
        runCatching {
            val bundle = Bundle().apply { params.forEach { (k, v) -> putString(k, v) } }
            FirebaseAnalytics.getInstance(appContext).logEvent(name, bundle)
        }
    }

    companion object {
        const val EVENT_UPDATE_STAGED = "update_staged"
        const val EVENT_UPDATE_INSTALLED = "update_installed"
        const val EVENT_TOGGLE_CHANGED = "toggle_changed"
        const val EVENT_GAP_ALERT_SHOWN = "gap_alert_shown"
        const val EVENT_RULE_CREATED = "rule_created"
        const val EVENT_RULE_UPDATED = "rule_updated"
        const val EVENT_RULE_DELETED = "rule_deleted"
        const val EVENT_RULE_EXPIRED = "rule_expired"
        const val EVENT_BATCH_CREATED = "batch_created"
        const val EVENT_BATCH_UPDATED = "batch_updated"
        const val EVENT_BATCH_DELETED = "batch_deleted"
        const val EVENT_RULE_ASSIGNED = "rule_partner_changed"
        const val EVENT_HABIT_ONBOARDED = "habit_onboarded"
        const val EVENT_RELAPSE_LOGGED = "relapse_logged"
        const val EVENT_STREAK_ANOMALY = "streak_anomaly"
    }
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface ProductAnalyticsEntryPoint {
    fun productAnalytics(): ProductAnalytics
}

/** For static holders (e.g. the update receiver/coordinator) that are not Hilt-injected. */
fun productAnalyticsOrNull(context: Context): ProductAnalytics? = runCatching {
    EntryPointAccessors.fromApplication(
        context.applicationContext,
        ProductAnalyticsEntryPoint::class.java,
    ).productAnalytics()
}.getOrNull()
