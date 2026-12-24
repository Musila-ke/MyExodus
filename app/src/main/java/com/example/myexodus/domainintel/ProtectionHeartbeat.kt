package com.example.myexodus.domainintel

import android.content.Context
import androidx.core.content.edit
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import com.example.myexodus.accountability.sync.await
import com.example.myexodus.util.canExpediteWork
import com.example.myexodus.vpn.EngineHealth
import com.example.myexodus.vpn.VpnEngineState
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * FR-17/§4.12 wire mapping: the app's internal status and dataset facts become the closed
 * partner vocabulary. STARTING has no wire state — there is no real reading yet, so no
 * heartbeat may claim one.
 */
internal object ProtectionHeartbeatWire {

    fun stateOf(status: DomainIntelStatus): String? = when (status) {
        DomainIntelStatus.STARTING -> null
        DomainIntelStatus.STOPPED -> "STOPPED"
        DomainIntelStatus.ACTIVE_UDP_DNS_ONLY -> "ACTIVE"
        DomainIntelStatus.REMOTE_DISABLED -> "DISABLED"
        DomainIntelStatus.DEGRADED_PRIVATE_DNS,
        DomainIntelStatus.DEGRADED_POLICY_UNAVAILABLE,
        DomainIntelStatus.DEGRADED_DATASET_MISSING,
        DomainIntelStatus.DEGRADED_DATASET_INVALID,
        DomainIntelStatus.DEGRADED_STALE_DATASET,
        DomainIntelStatus.ERROR,
        -> "DEGRADED"
    }

    /**
     * FR-17 / §4.12 join of the runtime status (config + dataset truth) with the live tunnel
     * state: runtime status alone cannot claim protection the device is not running. A claim
     * of running protection is lowered by the engine state — ACTIVE only while the tunnel is
     * ACTIVE, DEGRADED when the engine runs degraded, STOPPED when the tunnel is down or
     * failed. STARTING has no reading yet and claims nothing; a reported non-protection state
     * (STOPPED/DISABLED) passes through unchanged.
     */
    fun stateOf(status: DomainIntelStatus, engine: VpnEngineState): String? {
        val wire = stateOf(status) ?: return null
        val claimsProtection = wire == "ACTIVE" || wire == "DEGRADED"
        return when (engine) {
            VpnEngineState.ACTIVE -> wire
            VpnEngineState.DEGRADED -> if (wire == "ACTIVE") "DEGRADED" else wire
            VpnEngineState.STARTING -> if (claimsProtection) null else wire
            VpnEngineState.STOPPED,
            VpnEngineState.FAILED,
            VpnEngineState.REVOKED,
            -> if (claimsProtection) "STOPPED" else wire
        }
    }

    /** ADR #355: closed DEGRADED-cause vocabulary, mirrored by the server validation and the
     *  partner wake parser. Null means unclassifiable — the partner copy stays generic. */
    private const val CAUSE_DNS_UPSTREAM_UNREACHABLE = "DNS_UPSTREAM_UNREACHABLE"
    private const val CAUSE_PRIVATE_DNS_ACTIVE = "PRIVATE_DNS_ACTIVE"
    private const val CAUSE_DNS_LOOP_DOWN = "DNS_LOOP_DOWN"
    private const val CAUSE_FILTER_DATA = "FILTER_DATA"

    /**
     * ADR #355: why the wire state reads DEGRADED. Prefers the engine's own health code (the
     * live filtering fault) and falls back to the runtime status (dataset/config degradation).
     */
    fun causeOf(status: DomainIntelStatus, engine: VpnEngineState, healthCode: String): String? {
        if (engine == VpnEngineState.DEGRADED) {
            when (healthCode) {
                EngineHealth.DNS_UPSTREAM_UNREACHABLE -> return CAUSE_DNS_UPSTREAM_UNREACHABLE
                EngineHealth.PRIVATE_DNS_ACTIVE -> return CAUSE_PRIVATE_DNS_ACTIVE
                EngineHealth.DNS_LOOP_DOWN -> return CAUSE_DNS_LOOP_DOWN
                EngineHealth.FAILED_POLICY_LOAD -> return CAUSE_FILTER_DATA
            }
        }
        return when (status) {
            DomainIntelStatus.DEGRADED_PRIVATE_DNS -> CAUSE_PRIVATE_DNS_ACTIVE
            DomainIntelStatus.DEGRADED_POLICY_UNAVAILABLE,
            DomainIntelStatus.DEGRADED_DATASET_MISSING,
            DomainIntelStatus.DEGRADED_DATASET_INVALID,
            DomainIntelStatus.DEGRADED_STALE_DATASET,
            -> CAUSE_FILTER_DATA
            else -> null
        }
    }

    /** §4.12 "relationship version": the client's view, newest pair ids + epochs. Advisory
     *  only — the server derives its own relationship truth on every call. */
    fun pairingVersion(records: List<Pair<String, Int>>): String =
        records.sortedBy { it.first }.joinToString(",") { (pairId, epoch) -> "$pairId:$epoch" }
            .take(512)

    /**
     * §4.12 payload: device installation ID, current protection state, dataset sequence,
     * dataset freshness, policy generation, app version and challenge/response; [cause]
     * (ADR #355) only when the wire state is DEGRADED. The account ID is auth-derived
     * server-side and never sent; no category activity, hostname, URL, IP or domain value is
     * ever included (AR-07, §12.9).
     */
    fun payload(
        facts: DomainIntelRuntime.ProtectionFacts,
        state: String,
        installationId: String,
        appVersion: String,
        pairingVersion: String,
        challenge: String?,
        cause: String? = null,
    ): Map<String, Any> = buildMap {
        put("installationId", installationId)
        put("state", state)
        if (cause != null) put("cause", cause)
        put("freshness", facts.freshness)
        put("datasetSequence", facts.datasetSequence)
        put("policyGeneration", facts.policyGeneration)
        put("appVersion", appVersion)
        put("pairingVersion", pairingVersion)
        if (challenge != null) put("challenge", challenge)
    }
}

/**
 * FR-17 heartbeat client (§4.12/§6.5/§8.15): sends the state-only payload and persists the
 * server-issued challenge. A server challenge mismatch is recovered once from the error
 * details, so a cleared app data / re-enrolled installation never locks itself out.
 */
internal object ProtectionHeartbeat {

    const val WORK_NAME = "protection-heartbeat"
    const val NOW_WORK_NAME = "protection-heartbeat-now"
    const val KEY_STATE_OVERRIDE = "state_override"

    private const val PREFS = "domain_intel_heartbeat"
    private const val KEY_CHALLENGE = "challenge"

    fun storedChallenge(context: Context): String? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY_CHALLENGE, null)

    fun storeChallenge(context: Context, challenge: String?) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit { if (challenge == null) remove(KEY_CHALLENGE) else putString(KEY_CHALLENGE, challenge) }
    }

    /** The server's consent gate is terminal until the user consents again: retrying it made a
     *  rejection storm in production (2026-12-12, 14 rejections over one revoked half-hour). */
    fun isTerminalConsentRejection(
        code: FirebaseFunctionsException.Code,
        message: String?,
    ): Boolean = code == FirebaseFunctionsException.Code.PERMISSION_DENIED &&
        message == "CONSENT_REQUIRED"

    /** Returns true when the server accepted the beat (rate-limited beats are not accepted
     *  but are not errors either — the previous receipt remains liveness). */
    suspend fun submit(
        context: Context,
        functions: FirebaseFunctions,
        payloadFor: (challenge: String?) -> Map<String, Any>,
    ): Boolean {
        var challenge = storedChallenge(context)
        repeat(2) { attempt ->
            val reply = try {
                functions.getHttpsCallable("submitProtectionHeartbeat")
                    .call(payloadFor(challenge))
                    .await()
            } catch (e: FirebaseFunctionsException) {
                val current = ((e.details as? Map<*, *>)?.get("challenge")) as? String
                if (attempt == 0 &&
                    e.code == FirebaseFunctionsException.Code.FAILED_PRECONDITION &&
                    current != null
                ) {
                    // CHALLENGE_MISMATCH: the server is the authority on its own challenge.
                    storeChallenge(context, current)
                    challenge = current
                    return@repeat
                }
                throw e
            }
            val map = reply.data as? Map<*, *>
            (map?.get("challenge") as? String)?.let { storeChallenge(context, it) }
            return map?.get("accepted") == true
        }
        return false
    }
}

/** §4.12 cadence: one beat every 30 minutes while active and consented. */
fun enqueueProtectionHeartbeat(context: Context) {
    val request = PeriodicWorkRequestBuilder<ProtectionHeartbeatWorker>(30, TimeUnit.MINUTES)
        .setConstraints(
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
        )
        .build()
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        ProtectionHeartbeat.WORK_NAME,
        ExistingPeriodicWorkPolicy.UPDATE,
        request,
    )
}

/** §4.12 state transitions: best-effort immediate beat. REPLACE so the newest transition (or
 *  a VPN stop) supersedes a queued older one; beats are idempotent server-side. */
fun enqueueProtectionHeartbeatNow(context: Context, stateOverride: String? = null) {
    WorkManager.getInstance(context).enqueueUniqueWork(
        ProtectionHeartbeat.NOW_WORK_NAME,
        ExistingWorkPolicy.REPLACE,
        OneTimeWorkRequestBuilder<ProtectionHeartbeatWorker>()
            .setConstraints(
                Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
            )
            .apply {
                if (stateOverride != null) {
                    setInputData(workDataOf(ProtectionHeartbeat.KEY_STATE_OVERRIDE to stateOverride))
                }
                if (canExpediteWork()) {
                    setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                }
            }
            .build(),
    )
}

/**
 * §4.12 "every protection-state transition" + §6.1 step 8 initial heartbeat: collect the
 * runtime's published status (StateFlow emits only on a real change) and beat immediately.
 * The worker itself is consent-gated, so a non-consenting device pays one no-op pass.
 */
fun observeProtectionHeartbeat(
    context: Context,
    runtime: DomainIntelRuntime,
    scope: CoroutineScope,
) {
    scope.launch {
        runtime.status.collect { status ->
            if (status == DomainIntelStatus.STARTING) return@collect
            enqueueProtectionHeartbeatNow(context)
        }
    }
}
