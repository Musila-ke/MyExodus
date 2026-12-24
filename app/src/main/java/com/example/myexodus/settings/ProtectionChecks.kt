package com.example.myexodus.settings

import android.annotation.SuppressLint
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import com.example.myexodus.accountability.crypto.AccountabilityKeyStore
import com.example.myexodus.applock.startExpectedExternal
import com.example.myexodus.blocking.BlockerAccessibilityService
import com.example.myexodus.blocking.OverlayController
import com.example.myexodus.blocking.hasUsageAccess
import com.example.myexodus.notifications.NotificationAccess

/**
 * Platform-status snapshot behind the Settings status rows (plan §2/§8.6). Every row is a
 * separate mechanism with a separate remedy — Android battery optimization and OEM background
 * restrictions are deliberately never merged into one boolean. Reads are best-effort: a status
 * that cannot be determined reads as needing attention, never as granted.
 */
data class ProtectionChecks(
    val usageAccess: Boolean,
    val batteryExempt: Boolean,
    val overlayGranted: Boolean,
    val integrity: IntegrityStatus,
)

/**
 * Keystore/attestation health as a soft signal (plan §5/§10): Verified = hardware-backed
 * device key present in StrongBox; Unverified = present but TEE-only; Unavailable = no device
 * identity yet (accountability not set up); Failed = the keystore read itself errored. Never
 * "root detected" — that claim needs corroborating evidence this signal does not carry.
 */
enum class IntegrityStatus { VERIFIED, UNVERIFIED, UNAVAILABLE, FAILED }

/**
 * The platform's own answer to "is this app exempt from battery optimization", best-effort:
 * an unreadable state reads as not exempt (needing attention), never as granted. Shared by the
 * Settings row and the §8.7 battery-prompt gate so the two can never disagree.
 */
fun isBatteryExempt(context: Context): Boolean = runCatching {
    context.getSystemService(PowerManager::class.java)
        ?.isIgnoringBatteryOptimizations(context.packageName)
}.getOrNull() ?: false

fun readProtectionChecks(context: Context): ProtectionChecks {
    return ProtectionChecks(
        usageAccess = runCatching { context.hasUsageAccess() }.getOrDefault(false),
        batteryExempt = isBatteryExempt(context),
        // Required on every device since the 2026-09-15 fold: Path B always runs and its wall
        // and warning banner are TYPE_APPLICATION_OVERLAY (enforcement plan v2 §8 Steps 5/7),
        // so stock Android needs the "display over other apps" grant too.
        overlayGranted = runCatching { OverlayController.overlayPermissionGranted(context) }.getOrDefault(false),
        integrity = integrityStatus(),
    )
}

/**
 * Whether the app can actually post. Delegates to [NotificationAccess.canPost] — the one gate
 * every poster uses — because the runtime grant alone is not enough: on API 33+ a user can keep
 * POST_NOTIFICATIONS granted and still switch the app's notifications off, and a setup step
 * that read only the permission would claim a heads-up that never arrives (finding #59).
 * Notifications are the secondary warning channel only (plan §8 Step 7) — blocking never
 * depends on this.
 */
fun notificationsGranted(context: Context): Boolean = NotificationAccess.canPost(context)

private fun integrityStatus(): IntegrityStatus = runCatching {
    val keyStore = AccountabilityKeyStore()
    when {
        !keyStore.hasSigningKey() -> IntegrityStatus.UNAVAILABLE
        keyStore.isStrongBoxBacked() -> IntegrityStatus.VERIFIED
        else -> IntegrityStatus.UNVERIFIED
    }
}.getOrElse { IntegrityStatus.FAILED }

fun accessibilitySettingsIntent(): Intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)

/**
 * Whether the platform says the blocker service is enabled: it names it in the enabled list
 * AND the accessibility master switch is not off (owner report 2026-10-23).
 * [com.example.myexodus.blocking.ProtectionStatusMonitor] deliberately does not use the list
 * for liveness — it flaps on OEM builds — but an absent entry or a cleared master switch is
 * the opposite signal: the service cannot bind at all, so a polling-only state is a real gap
 * whose cause must be shown immediately rather than after the post-start rebind grace.
 * Unreadable reads as absent, matching the ProtectionChecks rule (undeterminable = needing
 * attention).
 */
fun isBlockerAccessibilityEnabled(context: Context): Boolean = runCatching {
    val resolver = context.contentResolver
    // XOS clears the master switch after an uncaught service crash while the enabled list
    // keeps our entry (device-captured 2026-10-23: master "0", listed, Bound services {}),
    // so list membership alone would keep claiming enabled. An absent value is NOT off —
    // some OEM builds do not write it — which keeps the list as the fallback signal.
    if (Settings.Secure.getString(resolver, Settings.Secure.ACCESSIBILITY_ENABLED) == "0") {
        return@runCatching false
    }
    enabledAccessibilityServicesContain(
        setting = Settings.Secure.getString(
            resolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ),
        packageName = context.packageName,
        className = BlockerAccessibilityService::class.java.name,
    )
}.getOrDefault(false)

/** Longest observed accessibility rebind after a process start (XOS measures 20–40 s); Home's
 *  Limited explainer and the partner-facing capability reports both wait it out, so a
 *  transient rebind is never reported as a lost grant (2026-12-05 false gap alert). */
const val ACCESSIBILITY_REBIND_WINDOW_MS = 60_000L

internal fun accessibilityRebindWindowOpen(
    nowElapsedMs: Long,
    windowStartElapsedMs: Long,
): Boolean = nowElapsedMs - windowStartElapsedMs in 0 until ACCESSIBILITY_REBIND_WINDOW_MS

/**
 * Pure rebind-window decision for an unbound service: true while the platform grant is still
 * present — or, during an in-place package update, [justUpdated] — and the window that began
 * at [windowStartElapsedMs] has not elapsed. A negative delta (stamp in the future) is not a
 * window.
 */
internal fun accessibilityRebindActive(
    platformEnabled: Boolean,
    nowElapsedMs: Long,
    windowStartElapsedMs: Long,
    justUpdated: Boolean = false,
): Boolean = (platformEnabled || justUpdated) &&
    accessibilityRebindWindowOpen(nowElapsedMs, windowStartElapsedMs)

/**
 * True while this package was replaced by an in-place update: the platform briefly fails the
 * grant reads during the swap — Arsene's v87 self-update read the accessibility grant off for
 * ~15 s (2026-12-24 false gap alert). Reads the install stamp the PackageManager records.
 */
internal fun packageJustUpdated(
    context: Context,
    nowMs: Long = System.currentTimeMillis(),
): Boolean = runCatching {
    val lastUpdateTime = context.packageManager
        .getPackageInfo(context.packageName, 0)
        .lastUpdateTime
    nowMs - lastUpdateTime in 0 until ACCESSIBILITY_REBIND_WINDOW_MS
}.getOrDefault(false)

private fun rebindWindowStartElapsedMs(): Long = maxOf(
    android.os.Process.getStartElapsedRealtime(),
    BlockerAccessibilityService.disconnectedAtElapsedRealtime.get(),
)

/**
 * Operational availability for reports that must not flap: the bound service, or an unbound
 * one the platform still grants inside the rebind window ([accessibilityRebindActive]). The
 * window starts at the later of process start and the service's last drop, so an OEM restart
 * mid-process settles the same way a cold-start rebind does. The update swap is the one case
 * where an unreadable grant is also transient: the fresh post-update process starts before
 * the platform re-binds and the secure-settings read can see the grant gone ([packageJustUpdated]).
 * Distinct from [isBlockerAccessibilityEnabled], which is the platform grant itself.
 */
fun isBlockerAccessibilityAvailable(context: Context): Boolean = runCatching {
    BlockerAccessibilityService.connected.get() || accessibilityRebindActive(
        platformEnabled = isBlockerAccessibilityEnabled(context),
        nowElapsedMs = SystemClock.elapsedRealtime(),
        windowStartElapsedMs = rebindWindowStartElapsedMs(),
        justUpdated = packageJustUpdated(context),
    )
}.getOrDefault(false)

/**
 * True when an unavailable accessibility reading is being waived by the update-swap grace —
 * unbound, platform grant read off, yet the package was just replaced inside the window.
 * The diagnostics ledger records it as `a11y_update_swap_waived` so the waiver stays visible.
 */
internal fun accessibilityUpdateSwapWaived(context: Context): Boolean = runCatching {
    !BlockerAccessibilityService.connected.get() &&
        !isBlockerAccessibilityEnabled(context) &&
        packageJustUpdated(context) &&
        accessibilityRebindWindowOpen(
            SystemClock.elapsedRealtime(),
            rebindWindowStartElapsedMs(),
        )
}.getOrDefault(false)

/**
 * Pure parse of [Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES] — colon-separated
 * `package/class` entries, where the class may be flattened short or fully qualified.
 */
internal fun enabledAccessibilityServicesContain(
    setting: String?,
    packageName: String,
    className: String,
): Boolean = setting.orEmpty()
    .split(':')
    .any { entry ->
        val component = ComponentName.unflattenFromString(entry) ?: return@any false
        component.packageName == packageName && component.className == className
    }

fun usageAccessSettingsIntent(): Intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)

/** Opens the battery-optimization list. It does NOT grant the exemption (plan §5) — the user
 *  still makes the change there. */
fun batteryOptimizationSettingsIntent(): Intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)

/**
 * §8.7/D1's direct exemption request — the one place in the app that asks for it, reachable
 * only from the outage prompt's Fix row after a corroborated interruption (never at first
 * launch, never from the plain status row). Falls back to the exemption list when the intent
 * does not resolve on a given build: that is the plan's settings-guidance path, and a dead
 * intent must not be a dead end.
 */
@SuppressLint("BatteryLife") // Play policy does not apply — direct-APK channel (ADR #15).
fun requestBatteryExemption(context: Context) {
    val direct = Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        packageUri(context),
    )
    runCatching { context.startExpectedExternal(direct, "settings") }
        .onFailure { context.startExpectedExternal(batteryOptimizationSettingsIntent(), "settings") }
}

fun overlaySettingsIntent(context: Context): Intent =
    Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, packageUri(context))

fun appInfoSettingsIntent(context: Context): Intent =
    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri(context))

fun notificationSettingsIntent(context: Context): Intent =
    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)

/**
 * Private DNS has no public Settings action and sits on a different screen per OEM (checked
 * 2026-12-22: compileSdk 37 stubs, AOSP 14 Settings manifest, X6532 device). On stock AOSP
 * both AIRPLANE_MODE_SETTINGS and WIRELESS_SETTINGS resolve to Settings$NetworkDashboardActivity
 * (Network & internet, where Private DNS lives). On XOS (X6532) AIRPLANE_MODE_SETTINGS resolves
 * to Settings$ConnectedDeviceDashboardActivity (More Connections — holds the Private DNS row),
 * while WIRELESS_SETTINGS resolves to a NetworkDashboardActivity with no Private DNS row.
 * Chain: MIUI-family explicit component, then those two actions, then the Settings root.
 * Never writes the setting — §8.8 makes that the user's choice.
 */
fun privateDnsSettingsIntents(): List<Intent> = listOf(
    Intent().setComponent(
        ComponentName("com.android.settings", "com.android.settings.network.PrivateDnsSettingsActivity"),
    ),
    Intent(Settings.ACTION_AIRPLANE_MODE_SETTINGS),
    Intent(Settings.ACTION_WIRELESS_SETTINGS),
    Intent(Settings.ACTION_SETTINGS),
)

fun openPrivateDnsSettings(context: Context) {
    for (intent in privateDnsSettingsIntents()) {
        if (runCatching { context.startExpectedExternal(intent, "settings") }.isSuccess) return
    }
}

/**
 * Plan §5.20: a device with no BIOMETRIC_STRONG-class authenticator cannot approve or unpair —
 * the one honest fix is enrolling one, so the explicit message routes here. API 30+ has the
 * dedicated enroll screen; below it, and on OEM builds that skip the enroll screen, the
 * security settings page hosts the same setting, so a dead intent is not a dead end.
 */
fun biometricEnrollSettingsIntent(context: Context) {
    val direct = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        Intent(Settings.ACTION_BIOMETRIC_ENROLL)
    } else {
        Intent(Settings.ACTION_SECURITY_SETTINGS)
    }
    runCatching { context.startExpectedExternal(direct, "settings") }
        .onFailure { context.startExpectedExternal(Intent(Settings.ACTION_SECURITY_SETTINGS), "settings") }
}

/**
 * OEM background-restriction screen. No API reports OEM restriction state, so this is a
 * best-effort deep link (plan §8.6, informational only) keyed on `Build.MANUFACTURER`; an
 * entry that does not resolve on a given OEM build falls back to App info at the call site.
 * Component names are the widely-published per-OEM screens; unknown manufacturers get App info.
 */
fun oemRestrictionSettingsIntent(context: Context): Intent {
    val manufacturer = Build.MANUFACTURER.lowercase()
    val component = OEM_RESTRICTION_SCREENS.entries
        .firstOrNull { (key, _) -> manufacturer.startsWith(key) }
        ?.value
    if (component == null) return appInfoSettingsIntent(context)
    val (packageName, className) = component.split('/')
    return Intent().setComponent(ComponentName(packageName, className))
}

private val OEM_RESTRICTION_SCREENS: Map<String, String> = mapOf(
    "xiaomi" to "com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity",
    "redmi" to "com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity",
    "poco" to "com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity",
    "oppo" to "com.coloros.safecenter/com.coloros.safecenter.permission.startup.StartupAppListActivity",
    "realme" to "com.coloros.safecenter/com.coloros.safecenter.permission.startup.StartupAppListActivity",
    "oneplus" to "com.oneplus.security/com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity",
    "vivo" to "com.vivo.permissionmanager/com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
    "iqoo" to "com.vivo.permissionmanager/com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
    "samsung" to "com.samsung.android.lool/com.samsung.android.sm.ui.battery.BatteryActivity",
    "huawei" to "com.huawei.systemmanager/com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
    "honor" to "com.hihonor.systemmanager/com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
    "asus" to "com.asus.mobilemanager/com.asus.mobilemanager.powersaver.PowerSaverSettings",
    // Transsion brands share Phone Master's auto-start screen — verified on the X6532
    // (Infinix): component resolves and resumes, 2026-10-03.
    "infinix" to "com.transsion.phonemaster/com.cyin.himgr.autostart.AutoStartActivity",
    "tecno" to "com.transsion.phonemaster/com.cyin.himgr.autostart.AutoStartActivity",
    "itel" to "com.transsion.phonemaster/com.cyin.himgr.autostart.AutoStartActivity",
)

private fun packageUri(context: Context): Uri = Uri.fromParts("package", context.packageName, null)
