package com.example.myexodus.domainintel

import android.content.Context
import androidx.core.content.edit

/**
 * Shared-prefs bridge so [com.example.myexodus.vpn.VpnLifecycle] can know whether global
 * category blocking currently has anything to enforce, without a Hilt dependency at its
 * call sites. The authoritative state stays in Room + the published policy snapshot; this
 * holds only the derived "enabled and usable" count, written by [DomainIntelRuntime] on
 * every publish.
 */
object DomainIntelGate {

    private const val PREFS = "domain_intel_lifecycle"
    private const val KEY_ENABLED_COUNT = "enabled_category_count"

    /** Called on the runtime's executor after a snapshot publish; commit for boot durability. */
    fun publish(context: Context, enabledCount: Int) {
        runCatching {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit(commit = true) { putInt(KEY_ENABLED_COUNT, enabledCount) }
        }
    }

    /** False when the prefs are unreadable pre-unlock — the tunnel then starts on the next
     *  in-app [com.example.myexodus.vpn.VpnLifecycle.ensure], not before. */
    fun hasEnabledCategories(context: Context): Boolean = runCatching {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getInt(KEY_ENABLED_COUNT, 0) > 0
    }.getOrDefault(false)
}
