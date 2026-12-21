package com.example.myexodus.vpn

import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.os.SystemClock
import android.util.Log
import androidx.core.content.edit
import com.example.myexodus.blocking.RulesSnapshotPublisher
import com.example.myexodus.domainintel.DomainIntelGate
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.diagnosticsRecorderOrNull

/**
 * Product activation for the website engine (the app-owned VPN). The tunnel is what blocks
 * website rules AND applies their daily limits, so it must be running whenever at least one
 * live website rule exists and the user has granted the one-time system consent — and it
 * must not burn battery when no website rule exists. Until 2026-10-04 the tunnel only ever
 * started from debug harnesses; this is the production path.
 *
 * Call sites (all idempotent, all routed through [ensure]):
 * - [com.example.myexodus.MainActivity.onResume] — app foreground, the same boundary the
 *   other refresh passes use.
 * - [com.example.myexodus.ui.rules.RulesScreen] — the moment rules are created/removed or
 *   the screen comes back from the consent dialog.
 * - [com.example.myexodus.blocking.BootReceiver] — boot and `install -r` (both kill the
 *   process; without this the tunnel would stay down until the app was next opened).
 * - [com.example.myexodus.MyExodusApp] — every post-unlock process start (ADR #344): a
 *   process death takes the in-process VPN service with it, so the next process must
 *   re-ensure instead of waiting for the app to be opened. Held while a revoke is on record
 *   ([markRevoked]) — only the user's foreground entry clears that hold.
 *
 * Consent is the platform's own dialog ([VpnService.prepare]): never launched
 * automatically — the user reaches it through the explicit "turn on" row in Rules. A
 * `prepare()` that returns non-null means no consent on file; [ensure] then starts nothing
 * (the row is the only way in). Consent clearance on `onRevoke` is NOT guaranteed across
 * OEMs: the X6532/XOS displacement run (2026-11-08) kept MyExodus's consent, so [ensure]
 * silently re-established the tunnel on the next foreground instead of surfacing the row;
 * the row appears when `prepare()` does report no consent.
 */
object VpnLifecycle {

    /** What [ensure] should do, given the tunnel's current state. */
    enum class Action { START, STOP, NONE }

    /**
     * Why the tunnel cannot serve website rules right now; null = it is up, starting, or
     * startable by the next [ensure]. The two surfaced classes are the ones only the user can
     * clear: a missing one-time consent, and a terminal down state [ensure] retries.
     */
    enum class WebsiteEngineBlocker {
        /** The system consent is not on file — only the platform dialog can grant it. */
        NEEDS_CONSENT,

        /** The last establish failed, or the tunnel was revoked — [ensure] can retry. */
        DOWN,
    }

    /**
     * The single "website blocking is off" predicate, shared by the Rules list row and the rule
     * editor. STOPPED with consent is deliberately null: every [ensure] boundary (app resume,
     * rules load, save) starts it, so warning there would flash a false alarm on a healthy
     * start path. DEGRADED is a live tunnel — the S9.4 engine banner owns that state.
     */
    fun websiteEngineBlocker(consented: Boolean, state: VpnEngineState): WebsiteEngineBlocker? = when {
        !consented -> WebsiteEngineBlocker.NEEDS_CONSENT
        state == VpnEngineState.FAILED || state == VpnEngineState.REVOKED -> WebsiteEngineBlocker.DOWN
        else -> null
    }

    /**
     * The whole policy, pure: start when there is something to enforce (at least one live
     * website rule — block-only or limited, the tunnel serves both) and consent is on file;
     * stop when nothing is left to enforce. REVOKED is a startable state: revoke clears the
     * platform's consent, so nothing starts without a fresh grant — but once the user has
     * re-granted (the dialog the Rules row walks them through), this is what brings the
     * tunnel back. Without it a revoke→re-grant cycle dead-ends: the row disappears the
     * moment consent is on file again (device-found 2026-10-04), while the sticky REVOKED
     * state kept every start site a no-op.
     */
    fun decide(hasRules: Boolean, consented: Boolean, state: VpnEngineState): Action = when {
        hasRules && consented && (state == VpnEngineState.STOPPED || state == VpnEngineState.FAILED ||
            state == VpnEngineState.REVOKED) -> Action.START
        !hasRules && (state == VpnEngineState.STARTING || state == VpnEngineState.ACTIVE ||
            state == VpnEngineState.DEGRADED) -> Action.STOP
        else -> Action.NONE
    }

    /** True when the platform already holds this app's VPN consent (no dialog needed). */
    fun consented(context: Context): Boolean = runCatching {
        VpnService.prepare(context) == null
    }.getOrDefault(false)

    /** Cold-start establish measures 10–16 s (boot / `install -r`, ADR #140); the availability
     *  probe waits this window out so a tunnel still coming up is never read as a lost grant
     *  (same settlement as `ACCESSIBILITY_REBIND_WINDOW_MS`, 2026-12-05). */
    const val WEBSITE_FILTER_SETTLE_WINDOW_MS = 60_000L

    /**
     * Pure availability decision for the website filter. Consent alone is not availability:
     * the platform keeps the consent after a normal disconnect, so reading it reported the
     * filter as held while the tunnel was down (2026-12-15: partner page showed Protection
     * "Active" with the VPN off). ACTIVE/DEGRADED are a live tunnel. STARTING is available
     * inside the window that began at its own start attempt (or process start). A down state
     * is available only inside the window since process start — that covers the
     * STOPPED→STARTING handoff on a cold start; a later drop is reported at the next probe.
     */
    internal fun websiteFilterAvailable(
        consented: Boolean,
        state: VpnEngineState,
        nowElapsedMs: Long,
        processStartElapsedMs: Long,
        stateChangedAtElapsedMs: Long,
    ): Boolean {
        if (!consented) return false
        return when (state) {
            VpnEngineState.ACTIVE, VpnEngineState.DEGRADED -> true
            VpnEngineState.STARTING ->
                nowElapsedMs - maxOf(processStartElapsedMs, stateChangedAtElapsedMs) in
                    0 until WEBSITE_FILTER_SETTLE_WINDOW_MS
            VpnEngineState.STOPPED, VpnEngineState.FAILED, VpnEngineState.REVOKED ->
                nowElapsedMs - processStartElapsedMs in 0 until WEBSITE_FILTER_SETTLE_WINDOW_MS
        }
    }

    /** Operational availability of the website filter for the partner capability probe. */
    fun isWebsiteFilterAvailable(context: Context): Boolean = websiteFilterAvailable(
        consented = consented(context),
        state = DnsSinkholeVpnService.state,
        nowElapsedMs = SystemClock.elapsedRealtime(),
        processStartElapsedMs = android.os.Process.getStartElapsedRealtime(),
        stateChangedAtElapsedMs = DnsSinkholeVpnService.stateChangedAtElapsedRealtime,
    )

    /** The system consent dialog to launch from an Activity, or null when already consented. */
    fun consentIntent(context: Context): Intent? = runCatching {
        VpnService.prepare(context)
    }.getOrNull()

    /**
     * Run [decide] against live state and carry out the verdict. Never throws. Global category
     * blocking is served by the same tunnel (domain-intel plan §4.1), so an enforceable
     * category set counts as something to enforce even with no live website rule.
     */
    fun ensure(context: Context, hasRules: Boolean) {
        val hasCategories = DomainIntelGate.hasEnabledCategories(context)
        val action = runCatching {
            decide(hasRules || hasCategories, consented(context), DnsSinkholeVpnService.state)
        }.getOrElse {
            Log.w(TAG, "ensure skipped: ${it.javaClass.simpleName}")
            diagnosticsRecorderOrNull(context)
                ?.record(DiagnosticArea.VPN, "ensure_skipped", it.javaClass.simpleName)
            return
        }
        when (action) {
            Action.START -> {
                if (isRevoked(context)) {
                    Log.i(TAG, "start held: revoke on record, waiting for the user")
                    diagnosticsRecorderOrNull(context)
                        ?.record(DiagnosticArea.VPN, "ensure_skipped", "revoked_hold")
                    return
                }
                Log.i(TAG, "starting website tunnel (live website rules present)")
                diagnosticsRecorderOrNull(context)?.record(DiagnosticArea.VPN, "start")
                start(context)
            }
            Action.STOP -> {
                Log.i(TAG, "stopping website tunnel (no live website rules left)")
                diagnosticsRecorderOrNull(context)?.record(DiagnosticArea.VPN, "stop")
                stop(context)
            }
            Action.NONE -> Unit
        }
    }

    /**
     * The snapshot-loading boundaries' tunnel pass — app foreground, boot/package-replaced
     * and the every-process-start hook (ADR #344): publish the fast-path cache, rebuild from
     * the store, then [ensure] on the published url rules. Never throws (the callers are
     * handler-less scopes).
     */
    suspend fun ensureFromSnapshot(context: Context, publisher: RulesSnapshotPublisher) {
        runCatching {
            publisher.loadFastPath()
            publisher.loadFromDb()
            ensure(context, publisher.snapshot.urlRules.isNotEmpty())
        }.onFailure { Log.w(TAG, "tunnel ensure-pass failed: ${it.javaClass.simpleName}") }
    }

    /**
     * Revocation outlives the process (ADR #344): the engine state is in-process only, so a
     * fresh process after [DnsSinkholeVpnService.onRevoke] read STOPPED. On OEMs that keep
     * the VPN consent after a revoke (X6532/XOS, ADR #140), the process-start ensure would
     * then reclaim the slot the user took back — the hostile pattern plan §8.4 rejects.
     * [ensure] holds START while this flag is set; the user's foreground entry
     * ([markUserPresent]) or an explicit turn-on ([ensureByUser]) clears it.
     */
    fun markRevoked(context: Context) {
        runCatching {
            context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit(commit = true) { putBoolean(KEY_REVOKED, true) }
        }
    }

    /** Clears the revoke hold: the user opened the app — the revoke notification's own
     *  "Re-enable protection from the app." tap lands on MainActivity (Rules tab). */
    fun markUserPresent(context: Context) {
        runCatching {
            context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit { putBoolean(KEY_REVOKED, false) }
        }
    }

    /** Explicit user "turn the website filter on" actions (Rules/Home turn-on rows and the
     *  consent dialog's return): clears a revoke hold, then [ensure]. */
    fun ensureByUser(context: Context, hasRules: Boolean) {
        markUserPresent(context)
        ensure(context, hasRules)
    }

    /** True when a revoke is on record and the user has not re-opened the app since. */
    internal fun isRevoked(context: Context): Boolean = runCatching {
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_REVOKED, false)
    }.getOrDefault(false)

    fun start(context: Context) {
        runCatching {
            context.startService(
                Intent(context, DnsSinkholeVpnService::class.java)
                    .setAction(DnsSinkholeVpnService.ACTION_START),
            )
        }.onFailure {
            Log.w(TAG, "start failed: ${it.javaClass.simpleName}")
            diagnosticsRecorderOrNull(context)
                ?.record(DiagnosticArea.VPN, "start_failed", it.javaClass.simpleName)
        }
    }

    fun stop(context: Context) {
        runCatching {
            context.startService(
                Intent(context, DnsSinkholeVpnService::class.java)
                    .setAction(DnsSinkholeVpnService.ACTION_STOP),
            )
        }.onFailure {
            Log.w(TAG, "stop failed: ${it.javaClass.simpleName}")
            diagnosticsRecorderOrNull(context)
                ?.record(DiagnosticArea.VPN, "stop_failed", it.javaClass.simpleName)
        }
    }

    private const val TAG = "MyExodusVpnLifecycle"
    private const val PREFS_NAME = "vpn_lifecycle"
    private const val KEY_REVOKED = "revoked"
}
