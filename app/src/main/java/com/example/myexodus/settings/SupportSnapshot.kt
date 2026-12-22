package com.example.myexodus.settings

import android.content.Context
import android.os.Build
import android.provider.Settings
import com.example.myexodus.contentprotection.SafeSearchSettings
import com.example.myexodus.vpn.DnsSinkholeVpnService

/**
 * The support report's "state at export" section (owner direction 2026-12-22: a complaint
 * must be answerable from the report alone). Every line is a closed-vocabulary `key=value`
 * read synchronously from the same sources the feature gates use — never a label, hostname,
 * or user text. Callers run this off the main thread (the keystore probe behind
 * [readProtectionChecks] is not a main-thread read).
 */
fun supportSnapshotLines(context: Context): List<String> = buildList {
    add("vpn=${runCatching { DnsSinkholeVpnService.state.name.lowercase() }.getOrDefault("unknown")}")
    add("private_dns=${privateDnsMode(context)}")
    add(
        "youtube_strict=" + if (runCatching { SafeSearchSettings(context).youtubeRestricted }
                .getOrDefault(true)
        ) "on" else "off",
    )
    val checks = runCatching { readProtectionChecks(context) }.getOrNull()
    add("usage_access=${checks?.usageAccess ?: "unknown"}")
    add("battery_exempt=${checks?.batteryExempt ?: "unknown"}")
    add("overlay=${checks?.overlayGranted ?: "unknown"}")
    add("integrity=${checks?.integrity?.name?.lowercase() ?: "unknown"}")
    add("accessibility=${runCatching { isBlockerAccessibilityEnabled(context) }.getOrDefault(false)}")
    add("notifications=${runCatching { notificationsGranted(context) }.getOrDefault(false)}")
}

private fun privateDnsMode(context: Context): String {
    if (Build.VERSION.SDK_INT < 28) return "unsupported"
    // Literal key: the Settings.Global constants were trimmed from the compileSdk 37 stubs.
    val mode = runCatching {
        Settings.Global.getString(context.contentResolver, "private_dns_mode")
    }.getOrNull() ?: return "unknown"
    return mode.replace(Regex("[^a-z_]"), "_").take(32).ifBlank { "unset" }
}
