package com.example.myexodus.domainintel

import android.annotation.SuppressLint
import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.example.myexodus.BuildConfig
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.DomainDatasetActivation
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import java.security.MessageDigest
import java.security.PublicKey
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Plan §8.9/§8.10/§8.11 signed dataset updater: one shared 24-hour manifest check (app start,
 * screen open, scheduled worker all funnel through [checkIfDue]), the TUF-style chain verified
 * by [DatasetChain], a staged download whose compressed and uncompressed bytes are both
 * hash-checked, content validation, atomic rename to an immutable versioned file, the
 * activation row committed in one transaction with the §4.8 Keystore MAC, and lease-safe
 * cleanup of superseded files. On any failure the previously active dataset is preserved.
 */
@Singleton
class DatasetUpdater @Inject constructor(
    @ApplicationContext private val context: Context,
    private val storeFactory: AppRulesStoreFactory,
    private val runtime: DomainIntelRuntime,
    private val state: DatasetUpdateState,
    private val stateMac: DatasetStateMac,
    private val diagnostics: DiagnosticsRecorder,
) {

    // The foreground trigger is fire-and-forget: an exception escaping checkIfDue would reach
    // the thread's default handler and kill the process (the 2026-12-15 FATAL, ADR #345). The
    // worker path already wraps the call in runCatching; this handler gives the scope the same
    // closed-failure guarantee.
    private val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.IO + CoroutineExceptionHandler { _, e ->
            Log.w(TAG, "dataset check threw: ${e.javaClass.simpleName}")
        },
    )
    private val mutex = Mutex()
    private val downloader = DatasetDownloader()

    /** Foreground triggers (screen open, app start) fire and forget; the due guard is shared. */
    fun requestCheckIfDue() {
        if (!DatasetUpdateConfig.configured) return
        scope.launch { checkIfDue() }
    }

    /** Worker trigger: suspends through the check; no-op unless the 24-hour slot is due. */
    suspend fun checkIfDue() {
        if (!DatasetUpdateConfig.configured) return
        if (!state.due(System.currentTimeMillis())) return
        mutex.withLock {
            if (state.due(System.currentTimeMillis())) check()
        }
    }

    private suspend fun check() {
        val nowWall = System.currentTimeMillis()
        state.observeClock(nowWall, SystemClock.elapsedRealtime())
        val pinned = DatasetMetadata.pinnedRootKeys()
        if (pinned.isEmpty()) return fail(nowWall, "root_keys_invalid")

        runtime.datasetDir().apply { mkdirs() }
        cleanStaging(runtime.datasetDir())

        val metadataDeadline = DatasetDownloader.metadataDeadline()
        val rootEnvelope = downloader.fetchEnvelope(
            DatasetUpdateConfig.manifestUrl(DatasetUpdateConfig.ASSET_ROOT), metadataDeadline,
        ) as? DatasetDownloader.Result.Envelope
        val timestampEnvelope = downloader.fetchEnvelope(
            DatasetUpdateConfig.manifestUrl(DatasetUpdateConfig.ASSET_TIMESTAMP), metadataDeadline,
        ) as? DatasetDownloader.Result.Envelope ?: return fail(nowWall, "metadata_unreachable")
        val snapshotEnvelope = downloader.fetchEnvelope(
            DatasetUpdateConfig.manifestUrl(DatasetUpdateConfig.ASSET_SNAPSHOT), metadataDeadline,
        ) as? DatasetDownloader.Result.Envelope ?: return fail(nowWall, "metadata_unreachable")
        val targetsEnvelope = downloader.fetchEnvelope(
            DatasetUpdateConfig.manifestUrl(DatasetUpdateConfig.ASSET_TARGETS), metadataDeadline,
        ) as? DatasetDownloader.Result.Envelope ?: return fail(nowWall, "metadata_unreachable")

        val serverDate = listOfNotNull(
            rootEnvelope?.serverDateUtc,
            timestampEnvelope.serverDateUtc,
            snapshotEnvelope.serverDateUtc,
            targetsEnvelope.serverDateUtc,
        ).maxOrNull()
        val nowUtc = maxOf(nowWall, serverDate ?: 0L)

        // The root asset is always verified 2-of-2 by the pinned keys; a network copy can
        // delegate new role keys, but a stale copy can never roll the root backward.
        val root = listOfNotNull(
            verifyRoot(rootEnvelope?.json, pinned),
            verifyRoot(bundledRootJson(), pinned),
        ).maxByOrNull { it.version } ?: return fail(nowWall, "root_unavailable")
        if (root.version < state.highestRootVersion) return fail(nowWall, "root_rollback")
        if (root.expiresAtUtc <= nowUtc) return fail(nowWall, "root_expired")

        when (val outcome = DatasetChain.verify(
            root = root,
            timestampEnvelope = timestampEnvelope.json,
            snapshotEnvelope = snapshotEnvelope.json,
            targetsEnvelope = targetsEnvelope.json,
            repository = DatasetUpdateConfig.releaseRepository,
            floors = state.floors(),
            nowUtc = nowUtc,
            appVersionCode = BuildConfig.VERSION_CODE,
        )) {
            is DatasetChain.Outcome.Rejected -> fail(nowWall, outcome.code)
            is DatasetChain.Outcome.Verified -> {
                state.recordSuccess(nowWall, serverDate, root.version, outcome)
                diagnostics.record(
                    DiagnosticArea.DOMAIN_INTEL, "dataset_metadata_ok",
                    "seq=${outcome.targets.dataset.sequence}",
                )
                apply(nowWall, outcome)
            }
        }
    }

    private suspend fun apply(nowWall: Long, chain: DatasetChain.Outcome.Verified) {
        val target = chain.targets.dataset
        val kill = chain.targets.killSwitch
        val dao = runCatching { storeFactory.open()?.domainIntelDao() }.getOrNull()
            ?: return fail(nowWall, "store_unavailable")
        val activation = runCatching { dao.activation() }.getOrNull()
        val activeSequence = activation?.activeSequence ?: -1L
        when {
            kill.appliesTo(activeSequence) -> {
                // §8.11: the signed kill covers what is active; enforcement stops now, local
                // rules continue, and the status builder reads the persisted flag.
                diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_remote_blocked", "seq=$activeSequence")
                runtime.requestRebuild()
            }
            kill.appliesTo(target.sequence) -> {
                diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_target_revoked", "seq=${target.sequence}")
            }
            activation == null || target.sequence > activeSequence -> {
                downloadAndActivate(nowWall, target, chain.expiresAtUtc)
            }
            target.sequence == activeSequence -> {
                refreshOrRepair(nowWall, dao, activation, target, chain.expiresAtUtc)
            }
            else -> {
                // A signed metadata version moved forward while its dataset sequence moved
                // backward: a publisher error, never accepted as a downgrade (§8.10).
                fail(nowWall, "dataset_sequence_regression")
            }
        }
    }

    /** Same-sequence signed check: refresh expiry, re-seal, or repair a missing/corrupt file. */
    private suspend fun refreshOrRepair(
        nowWall: Long,
        dao: com.example.myexodus.data.db.dao.DomainIntelDao,
        activation: DomainDatasetActivation,
        target: DatasetMetadata.DatasetTarget,
        expiresAtUtc: Long,
    ) {
        val file = runtime.datasetFile(activation.activeFileName)
        val fileOk = file.isFile && sha256(file) == activation.activeHash
        if (!fileOk) {
            // §8.10 startup recovery: the committed file is gone or corrupt — fetch the same
            // signed sequence again (never a lower one; the high-water stays). The pending
            // flag survives process death mid-repair so the next trigger does not wait a day.
            diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_repair_needed")
            state.setRepairPending(true)
            downloadAndActivate(nowWall, target, expiresAtUtc)
            return
        }
        state.setRepairPending(false)
        val macCheck = if (activation.stateMac.isBlank()) null else stateMac.verify(activation)
        if (macCheck == DatasetStateMac.Check.MISMATCH) {
            // §4.8: pointer tamper is never healed by re-sealing; only a fresh activation
            // (higher sequence downloaded and committed) can replace this row.
            diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_state_tamper")
            return
        }
        val refreshed = activation.copy(metadataExpiresAtUtc = expiresAtUtc)
        val mac = stateMac.seal(refreshed) ?: return
        dao.updateActivationMetadata(expiresAtUtc, mac)
        runtime.requestRebuild()
    }

    // getAllocatableBytes counts other apps' clearable cache as free, but that space is only
    // actually reclaimed by allocateBytes; plan §9's abort-before-touching-the-active-file
    // rule needs real free space, so keep the conservative usableSpace check.
    @SuppressLint("UsableSpace")
    private suspend fun downloadAndActivate(
        nowWall: Long,
        target: DatasetMetadata.DatasetTarget,
        expiresAtUtc: Long,
    ) {
        val dir = runtime.datasetDir().apply { mkdirs() }
        val needed = target.compressedSizeBytes + target.sizeBytes +
            DatasetUpdateConfig.STORAGE_MARGIN_BYTES
        if (dir.usableSpace < needed) return fail(nowWall, "storage_insufficient")

        when (val result = downloader.downloadArtifact(
            target, dir, DatasetDownloader.downloadDeadline(),
        )) {
            is DatasetDownloader.Result.Failure -> fail(nowWall, result.code)
            is DatasetDownloader.Result.Envelope -> fail(nowWall, "artifact_download_failed")
            is DatasetDownloader.Result.Artifact -> try {
                val candidate = DomainDataset.open(result.dbFile, target.sequence)
                if (candidate == null) {
                    diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_invalid", "open_failed")
                    return
                }
                val problem = candidate.contentProblem(target.rows)
                candidate.retire()
                if (problem != null) {
                    diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_invalid", problem)
                    return
                }
                val finalFile = File(dir, target.fileName)
                if (finalFile.isFile && sha256(finalFile) == target.sha256) {
                    result.dbFile.delete()
                } else {
                    finalFile.delete()
                    if (!result.dbFile.renameTo(finalFile)) {
                        diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_invalid", "rename_failed")
                        return
                    }
                }
                val current = runCatching {
                    storeFactory.open()?.domainIntelDao()?.activation()
                }.getOrNull()
                val row = DomainDatasetActivation(
                    activeFileName = target.fileName,
                    activeSequence = target.sequence,
                    activeHash = target.sha256,
                    schemaVersion = target.schemaVersion,
                    highestAcceptedSequence = maxOf(
                        target.sequence, current?.highestAcceptedSequence ?: -1L,
                    ),
                    activatedAtUtc = 0,
                    metadataExpiresAtUtc = expiresAtUtc,
                    taxonomyVersion = target.taxonomyVersion,
                )
                val mac = stateMac.seal(row).orEmpty()
                val committed = runtime.commitActivation(
                    fileName = target.fileName,
                    sequence = target.sequence,
                    hash = target.sha256,
                    metadataExpiresAtUtc = expiresAtUtc,
                    taxonomyVersion = target.taxonomyVersion,
                    stateMac = mac,
                )
                if (!committed) {
                    finalFile.delete()
                    diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_commit_refused")
                    return
                }
                state.setRepairPending(false)
                cleanupSuperseded(dir, keep = target.fileName)
                diagnostics.record(DiagnosticArea.DOMAIN_INTEL, "dataset_activated", "seq=${target.sequence}")
                Log.i(TAG, "dataset activated: seq=${target.sequence} rows=${target.rows}")
            } finally {
                result.dbFile.delete()
            }
        }
    }

    private fun verifyRoot(json: String?, pinned: Map<String, PublicKey>): DatasetMetadata.TrustedRoot? {
        if (json.isNullOrBlank()) return null
        return runCatching {
            val verified = DatasetMetadata.verifyEnvelope(
                json, pinned, DatasetMetadata.ROOT_THRESHOLD,
            ) ?: return null
            DatasetMetadata.parseRoot(verified.payload, pinned.keys)
        }.getOrNull()
    }

    private fun bundledRootJson(): String? = runCatching {
        context.assets.open(DatasetUpdateConfig.ROOT_ASSET).bufferedReader().use { it.readText() }
    }.getOrNull()

    private fun cleanStaging(dir: File) {
        File(dir, "staging").listFiles()?.forEach { it.deleteRecursively() }
    }

    /**
     * Plan §8.10 step 10: superseded files go only after the committed rebuild retired the
     * previous snapshot. On POSIX an unlink is safe even if a lookup lease still holds the
     * descriptor — the reader keeps the old inode; new readers see only the new file.
     */
    private fun cleanupSuperseded(dir: File, keep: String) {
        dir.listFiles()?.forEach { file ->
            if (file.name != keep && file.name.matches(Regex("domain_dataset_[0-9]+\\.db"))) {
                file.delete()
            }
        }
        cleanStaging(dir)
    }

    private fun fail(nowWall: Long, code: String) {
        state.recordFailure(nowWall, code)
        diagnostics.record(DiagnosticArea.DOMAIN_INTEL, code)
        Log.w(TAG, "dataset check failed: $code")
    }

    private fun sha256(file: File): String = runCatching {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        md.digest().joinToString("") { "%02x".format(it) }
    }.getOrDefault("")

    companion object {
        private const val TAG = "MyExodusDatasetUpdater"
    }
}
