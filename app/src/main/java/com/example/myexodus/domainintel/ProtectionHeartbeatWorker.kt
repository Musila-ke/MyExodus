package com.example.myexodus.domainintel

import android.content.Context
import android.util.Log
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.example.myexodus.BuildConfig
import com.example.myexodus.accountability.enrollment.EnrollmentDao
import com.example.myexodus.accountability.sync.PushInstallationRegistrar
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.VaultLockedException
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.vpn.DnsSinkholeVpnService
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout

/**
 * FR-17 / §4.12 / §6.5 / §8.15 heartbeat pass. Runs only with protection-status consent on.
 * The wire state joins the runtime status with the live tunnel state, so a tunnel that is not
 * running never reads as ACTIVE: it reports STOPPED (or DEGRADED when the engine runs degraded)
 * and keeps checking in. Silence after consent is revoked or the device goes offline is the
 * designed "unknown" state.
 */
@HiltWorker
class ProtectionHeartbeatWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val storeFactory: AppRulesStoreFactory,
    private val registrar: PushInstallationRegistrar,
    private val functions: com.google.firebase.functions.FirebaseFunctions,
    private val runtime: DomainIntelRuntime,
    private val diagnostics: DiagnosticsRecorder,
    private val enrollmentDao: EnrollmentDao,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = try {
        withTimeout(PASS_TIMEOUT_MS) { runPass() }
    } catch (e: VaultLockedException) {
        Result.retry()
    } catch (e: TimeoutCancellationException) {
        Result.retry()
    } catch (e: CancellationException) {
        throw e
    } catch (e: com.google.firebase.functions.FirebaseFunctionsException) {
        // Consent revoked server-side is terminal: the next pass re-reads the consent gate.
        // Retrying it here only produced a rejection storm (live incident 2026-12-12).
        if (ProtectionHeartbeat.isTerminalConsentRejection(e.code, e.message)) {
            Log.i(TAG, "heartbeat skipped: server reports no protection-sharing consent")
            Result.success()
        } else {
            Log.w(TAG, "heartbeat failed: ${e.javaClass.simpleName}")
            diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "heartbeat_failed", e.javaClass.simpleName)
            Result.retry()
        }
    } catch (e: Exception) {
        // Transport/auth failure: the server's 75-minute window degrades the partner-visible
        // status to unknown, which is the designed failure mode. Never log payload content.
        Log.w(TAG, "heartbeat failed: ${e.javaClass.simpleName}")
        diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "heartbeat_failed", e.javaClass.simpleName)
        Result.retry()
    }

    private suspend fun runPass(): Result {
        val store = storeFactory.open() ?: return Result.retry()
        val dao = store.domainIntelDao()
        if (dao.protectionSharing()?.enabled != true) return Result.success()

        val override = inputData.getString(ProtectionHeartbeat.KEY_STATE_OVERRIDE)
        val status = runtime.status.value
        val engine = DnsSinkholeVpnService.state
        val state = override
            ?: ProtectionHeartbeatWire.stateOf(status, engine)
            ?: return Result.success()
        // ADR #355: the closed cause rides a DEGRADED beat so the partner wake can say why.
        val cause = if (state == "DEGRADED") {
            ProtectionHeartbeatWire.causeOf(status, engine, DnsSinkholeVpnService.healthCode)
        } else {
            null
        }

        if (!registrar.register()) return Result.retry()
        val fid = PushInstallationRegistrar.installationIdOf() ?: return Result.retry()
        val pairingVersion = ProtectionHeartbeatWire.pairingVersion(
            enrollmentDao.all().map { it.pairId to it.pairingEpoch },
        )
        val facts = runtime.protectionFacts()
        val accepted = ProtectionHeartbeat.submit(applicationContext, functions) { challenge ->
            ProtectionHeartbeatWire.payload(
                facts = facts,
                state = state,
                installationId = fid,
                appVersion = BuildConfig.VERSION_NAME,
                pairingVersion = pairingVersion,
                challenge = challenge,
                cause = cause,
            )
        }
        Log.i(TAG, "heartbeat state=$state cause=$cause accepted=$accepted")
        return Result.success()
    }

    private companion object {
        const val TAG = "MyExodusProtectionHeartbeat"
        const val PASS_TIMEOUT_MS = 60_000L
    }
}
