package com.example.myexodus.update

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.os.Build
import com.example.myexodus.BuildConfig
import com.example.myexodus.blocking.ProtectionAuthority
import com.example.myexodus.blocking.ProtectionStatusMonitor
import com.example.myexodus.blocking.ProtectionStatusStore
import com.example.myexodus.telemetry.ProductAnalytics
import com.example.myexodus.telemetry.productAnalyticsOrNull
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

internal enum class CheckOutcome { UPDATED, THROTTLED, NOT_CONFIGURED, FAILED }

internal sealed interface StartResult {
    data object Started : StartResult
    data object AlreadyActive : StartResult
    data class Failed(val failure: AttemptError) : StartResult
}

internal sealed interface InstallResult {
    data object Started : InstallResult
    data object AlreadyInstalled : InstallResult
    data object NeedsPermission : InstallResult
    /** The staged attempt was for an older release than the newest signed offer and was discarded. */
    data object Superseded : InstallResult
    data class Failed(val failure: AttemptError) : InstallResult
}

/** Public because [com.example.myexodus.ui.settings.UpdateUiState] carries it. */
data class UpgradeNotice(val notes: String?)

/** One in-app prompt per offered versionCode (2026-11-06 revision). */
data class AvailablePrompt(val versionName: String, val versionCode: Long)

/**
 * 2026-11-06 revision: automatic transfer only on unmetered, non-roaming networks, and only
 * when the standing consent is on. Every other gate in [UpdateCoordinator.startDownloadLocked]
 * still applies.
 */
internal fun shouldAutoDownload(
    enabled: Boolean,
    display: DisplayStatus?,
    network: NetworkState,
): Boolean = enabled &&
    display == DisplayStatus.AVAILABLE &&
    network.connected &&
    !network.metered &&
    !network.roaming

/**
 * A manual check is throttled only inside a forward window. A device clock rolled backward can
 * leave the stored success time in the future; that must not lock the button out indefinitely.
 */
internal fun manualCheckThrottled(
    manual: Boolean,
    checkStatus: CheckStatus,
    lastSuccessAtMs: Long,
    nowMs: Long,
): Boolean = manual &&
    checkStatus == CheckStatus.SUCCESS &&
    nowMs >= lastSuccessAtMs &&
    nowMs - lastSuccessAtMs < UpdateConfig.MANUAL_THROTTLE_MS

/**
 * A staged attempt is permanently dead once a freshly verified policy offers a newer release:
 * the version floor is monotonic, so the older APK can never be authorized again. Observed
 * 2026-12-29: a stale 1.1.89 attempt refused every Retry forever because the live offer had
 * moved to 1.1.91.
 */
internal fun attemptSupersededBy(policy: UpdatePolicy, attempt: UpdateAttempt): Boolean {
    val release = policy.release ?: return false
    return policy.mode == PolicyMode.OFFER && release.versionCode > attempt.versionCode
}

/** Closed token naming why a freshly verified policy did not authorize the staged attempt. */
internal fun installRefusalReason(policy: UpdatePolicy, attempt: UpdateAttempt): String {
    val release = policy.release ?: return "HALT"
    if (policy.mode != PolicyMode.OFFER) return policy.mode.name
    if (release.versionCode > attempt.versionCode) return "VERSION_SUPERSEDED"
    if (release.versionCode < attempt.versionCode) return "VERSION_BEHIND"
    if (release.apkUrl != attempt.apkUrl ||
        release.apkSizeBytes != attempt.apkSizeBytes ||
        release.apkSha256Hex != attempt.apkSha256Hex
    ) {
        return "RELEASE_MISMATCH"
    }
    if (policy.policySequence < attempt.policySequence) return "SEQUENCE_STALE"
    return "NOT_ELIGIBLE"
}

/** Platform view of the attempt's PackageInstaller session. */
internal enum class SessionState { MISSING, OPEN, COMMITTED }

/**
 * What a persisted attempt must become once the step that owned it is gone (process death, a
 * cancelled staging coroutine, or a lost install callback). Null means the recorded state
 * still describes a live step. 2026-12-29: UPDATE_STATUS_UNKNOWN and STAGING had no exit and
 * blocked every later update forever.
 */
internal fun reconciledAttempt(
    attempt: UpdateAttempt,
    session: SessionState,
    nowMs: Long,
): UpdateAttempt? {
    val next = when (attempt.state) {
        AttemptState.STAGING -> when (session) {
            SessionState.COMMITTED -> AttemptState.INSTALLING
            SessionState.OPEN, SessionState.MISSING -> AttemptState.READY_TO_INSTALL
        }
        AttemptState.INSTALLING, AttemptState.AWAITING_USER_CONFIRMATION ->
            if (session == SessionState.MISSING) AttemptState.UPDATE_STATUS_UNKNOWN else return null
        AttemptState.UPDATE_STATUS_UNKNOWN -> AttemptState.FAILED
        else -> return null
    }
    return attempt.copy(
        state = next,
        error = when (next) {
            AttemptState.READY_TO_INSTALL, AttemptState.INSTALLING -> null
            else -> attempt.error ?: AttemptError.UPDATE_STATUS_UNKNOWN
        },
        committed = attempt.committed || next == AttemptState.INSTALLING,
        sessionId = if (next == AttemptState.READY_TO_INSTALL) null else attempt.sessionId,
        updatedAtMs = nowMs,
    )
}

internal data class UpdateSnapshot(
    val configured: Boolean,
    val installedVersionCode: Long,
    val installedVersionName: String,
    val checkStatus: CheckStatus,
    val display: DisplayStatus?,
    val release: UpdateRelease?,
    val lastCheckAtMs: Long,
    val lastSuccessAtMs: Long,
    val checkError: AttemptError?,
    val attempt: UpdateAttempt?,
    val progress: DownloadSnapshot?,
    val canInstall: Boolean,
    val metered: Boolean,
    val roaming: Boolean,
    val autoDownload: Boolean,
    val protectionResumeRequired: Boolean,
)

/**
 * The single main-process owner of updater state (plan §8.3). The [Mutex] serializes
 * in-process commands only; ownership across process death and duplicate callbacks is
 * enforced by the persisted attempt/session ids.
 */
@Singleton
class UpdateCoordinator @Inject constructor(
    @ApplicationContext context: Context,
    private val protectionMonitor: ProtectionStatusMonitor,
    private val protectionStore: ProtectionStatusStore,
) {
    private val appContext = context.applicationContext
    private val store = UpdateStateStore(appContext)
    private val checker = UpdateChecker(packageName = appContext.packageName)
    private val downloads = UpdateDownloadController(appContext)
    private val installer = UpdateInstaller(appContext)
    private val verifier = ApkVerifier(appContext)
    private val diagnostics = UpdateDiagnostics(appContext)
    private val bus = Mutex()

    private var cachedEnvelope: String? = null
    private var cachedPolicy: UpdatePolicy? = null
    private var lastKickAtMs = 0L

    val configured: Boolean get() = UpdateConfig.configured

    internal fun snapshot(): UpdateSnapshot {
        val now = System.currentTimeMillis()
        val installed = installedVersionCode(appContext)
        val display = effectiveDisplay(now)
        val policy = verifiedPolicy()
        val attempt = store.activeAttempt()
        val network = downloads.networkState()
        return UpdateSnapshot(
            configured = configured,
            installedVersionCode = installed,
            installedVersionName = BuildConfig.VERSION_NAME,
            checkStatus = store.checkStatus(),
            display = display,
            release = policy?.release?.takeIf { display == DisplayStatus.AVAILABLE },
            lastCheckAtMs = store.lastCheckAtMs(),
            lastSuccessAtMs = store.lastSuccessAtMs(),
            checkError = store.lastCheckError(),
            attempt = attempt,
            progress = progress(),
            canInstall = installer.canInstall(),
            metered = network.metered,
            roaming = network.roaming,
            autoDownload = store.autoDownloadEnabled(),
            protectionResumeRequired = protectionResumeRequired(),
        )
    }

    /** First main-process touch of the updater record (plan §8.6 startup reconciliation). */
    fun onMainProcessStart() {
        val installed = installedVersionCode(appContext)
        store.ensureVersionFloor(installed)
        // §8.6: a package replacement changes the installed version without a new check, so
        // re-project the cached policy or the dialog keeps offering the running version.
        refreshDisplayStatus(installed)
        downloads.sweepOtherAttempts(store.activeAttempt()?.takeIf { it.state.active }?.attemptId)
        // Persisted: the post-replace process often dies before any UI reads an in-memory notice.
        if (store.recordLaunch(installed)) store.setUpgradeNoticePending(true)
        syncProtectionMarker()
        reconcileOwnedAttempt()
    }

    /** Reads the durable post-upgrade notice; the flag clears only when the user dismisses it. */
    internal fun pendingUpgradeNotice(): UpgradeNotice? {
        if (!store.upgradeNoticePending()) return null
        val installed = installedVersionCode(appContext)
        val notes = verifiedPolicy()
            ?.release
            ?.takeIf { it.versionCode == installed }
            ?.releaseNotes
            ?.takeIf { it.isNotBlank() }
        return UpgradeNotice(notes)
    }

    internal fun dismissUpgradeNotice() {
        store.setUpgradeNoticePending(false)
    }

    internal suspend fun check(manual: Boolean): CheckOutcome = bus.withLock {
        if (!configured) return CheckOutcome.NOT_CONFIGURED
        val now = System.currentTimeMillis()
        if (manualCheckThrottled(manual, store.checkStatus(), store.lastSuccessAtMs(), now)) {
            return CheckOutcome.THROTTLED
        }
        store.markChecking(now)
        val installed = installedVersionCode(appContext)
        store.ensureVersionFloor(installed)
        return when (val fetched = withContext(Dispatchers.IO) { checker.fetchPolicy() }) {
            PolicyFetch.NotConfigured -> CheckOutcome.NOT_CONFIGURED
            is PolicyFetch.Failed -> {
                store.recordCheckFailure(fetched.failure, now)
                diagnostics.record(
                    code = "check_failed",
                    reason = fetched.failure.name,
                    nowMs = now,
                )
                CheckOutcome.FAILED
            }
            is PolicyFetch.Verified -> {
                val floor = store.recordVerifiedPolicy(fetched.policy, fetched.payloadHash, installed)
                if (floor != FloorResult.Accepted) {
                    val failure = if (floor == FloorResult.Conflict) {
                        AttemptError.POLICY_CONFLICT
                    } else {
                        AttemptError.POLICY_ROLLBACK
                    }
                    store.recordPolicyRejection(failure, now)
                    diagnostics.record(
                        code = "policy_rejected",
                        policySequence = fetched.policy.policySequence,
                        mode = fetched.policy.mode.name,
                        nowMs = now,
                    )
                    CheckOutcome.FAILED
                } else {
                    cache(fetched.envelopeJson, fetched.policy)
                    store.recordCheckSuccess(now, project(fetched.policy, installed), fetched.envelopeJson)
                    diagnostics.record(
                        code = "check_ok",
                        policySequence = fetched.policy.policySequence,
                        mode = fetched.policy.mode.name,
                        versionCode = fetched.policy.release?.versionCode,
                        nowMs = now,
                    )
                    supersedeIfOutdated(fetched.policy)
                    CheckOutcome.UPDATED
                }
            }
        }
    }

    internal suspend fun startDownload(meteredConsent: Boolean): StartResult =
        bus.withLock { startDownloadLocked(meteredConsent) }

    /**
     * 2026-11-06 revision: post-check side effects. A background check notifies when an offer
     * becomes available; with standing consent it also starts the transfer on Wi-Fi. The
     * notification is de-duplicated per offered versionCode.
     */
    internal suspend fun backgroundCheckFinished(foreground: Boolean) = bus.withLock {
        val now = System.currentTimeMillis()
        val display = effectiveDisplay(now)
        val release = verifiedPolicy()?.release ?: return@withLock
        if (display != DisplayStatus.AVAILABLE) return@withLock
        if (!foreground && store.lastAvailableNotifiedVersionCode() < release.versionCode) {
            UpdateNotifications.notifyAvailable(appContext, release.versionName)
            store.markAvailableNotified(release.versionCode)
        }
        if (shouldAutoDownload(store.autoDownloadEnabled(), display, downloads.networkState())) {
            startDownloadLocked(meteredConsent = false)
        }
    }

    /** Returns the in-app prompt once per offered version; null after it was shown. */
    fun takeAvailablePrompt(): AvailablePrompt? {
        val storedDisplay = store.displayStatus() ?: return null
        val display = if (storedDisplay == DisplayStatus.POLICY_ROLLBACK) {
            storedDisplay
        } else {
            effectiveDisplay(System.currentTimeMillis()) ?: return null
        }
        if (display != DisplayStatus.AVAILABLE) return null
        if (store.activeAttempt()?.state?.active == true) return null
        val release = verifiedPolicy()?.release ?: return null
        if (store.availablePromptShownVersionCode() >= release.versionCode) return null
        store.markAvailablePromptShown(release.versionCode)
        return AvailablePrompt(release.versionName, release.versionCode)
    }

    fun setAutoDownload(enabled: Boolean) {
        store.setAutoDownloadEnabled(enabled)
    }

    private suspend fun startDownloadLocked(meteredConsent: Boolean): StartResult {
        val existing = store.activeAttempt()
        if (existing != null && existing.state.active) return StartResult.AlreadyActive
        val policy = verifiedPolicy() ?: return StartResult.Failed(AttemptError.NO_STABLE_POLICY)
        val release = policy.release ?: return StartResult.Failed(AttemptError.HALTED)
        if (policy.mode != PolicyMode.OFFER) return StartResult.Failed(AttemptError.HALTED)
        val installed = installedVersionCode(appContext)
        if (release.versionCode <= installed ||
            release.versionCode < store.highestVersionCode()
        ) {
            return StartResult.Failed(AttemptError.RELEASE_INCOMPATIBLE)
        }
        if (!isInRollout(store.cohortId(), policy)) {
            return StartResult.Failed(AttemptError.NOT_IN_ROLLOUT)
        }
        val network = downloads.networkState()
        if (!network.connected || network.roaming) {
            return StartResult.Failed(AttemptError.NETWORK_UNAVAILABLE)
        }
        if (network.metered && !meteredConsent) {
            return StartResult.Failed(AttemptError.NETWORK_UNAVAILABLE)
        }
        val attemptId = UUID.randomUUID().toString()
        val destination = downloads.destinationPath(attemptId)
            ?: return StartResult.Failed(AttemptError.DOWNLOAD_DESTINATION_UNAVAILABLE)
        if (!storageAdequate(release.apkSizeBytes)) {
            return StartResult.Failed(AttemptError.INSUFFICIENT_STORAGE)
        }
        val now = System.currentTimeMillis()
        val attempt = UpdateAttempt(
            attemptId = attemptId,
            state = AttemptState.DOWNLOAD_STARTING,
            policySequence = policy.policySequence,
            versionCode = release.versionCode,
            versionName = release.versionName,
            apkUrl = release.apkUrl,
            apkSha256Hex = release.apkSha256Hex,
            apkSizeBytes = release.apkSizeBytes,
            minSdk = release.minSdk,
            targetSdk = release.targetSdk,
            createdAtMs = now,
            updatedAtMs = now,
            meteredConsent = meteredConsent,
        )
        // Plan §8.4: the attempt is durable before the transfer exists.
        store.saveAttempt(attempt)
        downloads.sweepOtherAttempts(attemptId)
        return when (
            val enqueued = withContext(Dispatchers.IO) { downloads.start(attemptId) }
        ) {
            DownloadEnqueue.Enqueued -> {
                store.saveAttempt(
                    attempt.copy(
                        state = AttemptState.DOWNLOADING,
                        destination = destination,
                        updatedAtMs = System.currentTimeMillis(),
                    ),
                )
                diagnostics.record(
                    code = "download_enqueued",
                    policySequence = policy.policySequence,
                    versionCode = release.versionCode,
                    bytes = release.apkSizeBytes,
                )
                StartResult.Started
            }
            is DownloadEnqueue.Failed -> {
                store.saveAttempt(
                    attempt.copy(
                        state = AttemptState.FAILED,
                        error = enqueued.failure,
                        updatedAtMs = System.currentTimeMillis(),
                    ),
                )
                downloads.deleteAttemptFiles(attemptId)
                StartResult.Failed(enqueued.failure)
            }
        }
    }

    /** Verifies a transfer once the worker has written the signed byte count (plan §8.4). */
    internal suspend fun refreshDownload(): UpdateAttempt? = bus.withLock {
        val attempt = store.activeAttempt() ?: return null
        if (attempt.state != AttemptState.DOWNLOADING &&
            attempt.state != AttemptState.DOWNLOAD_STARTING
        ) {
            return attempt
        }
        val complete = withContext(Dispatchers.IO) { downloads.isComplete(attempt) }
        if (complete) verifyDownload(attempt) else attempt
    }

    /** The transfer worker reports a terminal failure it cannot retry (ADR #321). */
    internal suspend fun markTransferFailed(attemptId: String, failure: AttemptError) =
        bus.withLock {
            val attempt = store.activeAttempt()
            if (attempt != null &&
                attempt.attemptId == attemptId &&
                (attempt.state == AttemptState.DOWNLOADING ||
                    attempt.state == AttemptState.DOWNLOAD_STARTING)
            ) {
                failAttempt(attempt, failure)
            }
        }

    /**
     * (Re)runs an active transfer when nothing is moving: a paused network allowed it again,
     * or the system stopped the worker. WorkManager's backoff can defer the next run for
     * hours and a background job is stopped after its limit, so a visible screen requests a
     * resume (throttled); the transfer resumes from the bytes already on disk.
     */
    fun ensureTransferRunning() {
        val attempt = store.activeAttempt() ?: return
        if (attempt.state != AttemptState.DOWNLOADING &&
            attempt.state != AttemptState.DOWNLOAD_STARTING
        ) {
            return
        }
        val network = downloads.networkState()
        if (!network.connected ||
            network.roaming ||
            (network.metered && !attempt.meteredConsent)
        ) {
            return
        }
        val now = System.currentTimeMillis()
        if (now - lastKickAtMs < KICK_INTERVAL_MS) return
        lastKickAtMs = now
        downloads.start(attempt.attemptId, replace = true)
    }

    internal suspend fun install(): InstallResult = bus.withLock {
        val attempt = store.activeAttempt() ?: return InstallResult.Failed(AttemptError.INSTALL_FAILED)
        when (attempt.state) {
            AttemptState.AWAITING_USER_CONFIRMATION -> return InstallResult.Started
            AttemptState.READY_TO_INSTALL, AttemptState.NEEDS_INSTALL_PERMISSION -> Unit
            else -> return InstallResult.Failed(AttemptError.INSTALL_FAILED)
        }
        val installed = installedVersionCode(appContext)
        if (installed >= attempt.versionCode) {
            markInstalled(attempt)
            return InstallResult.AlreadyInstalled
        }
        if (!installer.canInstall()) {
            store.saveAttempt(
                attempt.copy(
                    state = AttemptState.NEEDS_INSTALL_PERMISSION,
                    error = AttemptError.NEEDS_INSTALL_PERMISSION,
                    updatedAtMs = System.currentTimeMillis(),
                ),
            )
            return InstallResult.NeedsPermission
        }
        // Plan §8.5: no first commit against cached authority.
        val fetched = withContext(Dispatchers.IO) { checker.fetchPolicy() }
        val verified = fetched as? PolicyFetch.Verified
        if (verified == null) {
            if (fetched is PolicyFetch.Failed) {
                store.recordCheckFailure(fetched.failure, System.currentTimeMillis())
            }
            diagnostics.record(
                code = "install_deferred",
                policySequence = attempt.policySequence,
                versionCode = attempt.versionCode,
                reason = (fetched as? PolicyFetch.Failed)?.failure?.name ?: "POLICY_UNAVAILABLE",
            )
            return deferCommit(attempt)
        }
        val policy = verified.policy
        val release = policy.release
        val authorized = policy.mode == PolicyMode.OFFER &&
            release != null &&
            release.versionCode == attempt.versionCode &&
            release.apkSha256Hex == attempt.apkSha256Hex &&
            release.apkSizeBytes == attempt.apkSizeBytes &&
            release.apkUrl == attempt.apkUrl &&
            policy.policySequence >= attempt.policySequence &&
            isInRollout(store.cohortId(), policy)
        if (!authorized) {
            cache(verified.envelopeJson, policy)
            val floor = store.recordVerifiedPolicy(policy, verified.payloadHash, installed)
            store.recordCheckSuccess(
                System.currentTimeMillis(),
                project(policy, installed),
                verified.envelopeJson,
            )
            if (floor == FloorResult.Accepted && attemptSupersededBy(policy, attempt)) {
                discardAttempt(attempt)
                recordInstallSuperseded(policy)
                return InstallResult.Superseded
            }
            diagnostics.record(
                code = "install_deferred",
                policySequence = policy.policySequence,
                mode = policy.mode.name,
                versionCode = attempt.versionCode,
                reason = installRefusalReason(policy, attempt),
            )
            return deferCommit(attempt)
        }
        if (store.recordVerifiedPolicy(policy, verified.payloadHash, installed) !=
            FloorResult.Accepted
        ) {
            return deferCommit(attempt)
        }
        cache(verified.envelopeJson, policy)
        store.recordCheckSuccess(
            System.currentTimeMillis(),
            project(policy, installed),
            verified.envelopeJson,
        )

        val staging = attempt.copy(
            state = AttemptState.STAGING,
            error = null,
            updatedAtMs = System.currentTimeMillis(),
        )
        store.saveAttempt(staging)
        val outcome = withContext(Dispatchers.IO) {
            installer.stageAndCommit(
                attempt = staging,
                open = { staging.destination?.let(downloads::openFile) },
                onSessionCreated = { sessionId ->
                    val current = store.activeAttempt()
                    if (current != null && current.attemptId == staging.attemptId) {
                        store.saveAttempt(
                            current.copy(
                                sessionId = sessionId,
                                updatedAtMs = System.currentTimeMillis(),
                            ),
                        )
                    }
                },
            )
        }
        return when (outcome) {
            UpdateInstaller.StageResult.Committed -> {
                val current = store.activeAttempt()
                if (current != null &&
                    current.attemptId == staging.attemptId &&
                    current.state == AttemptState.STAGING
                ) {
                    store.saveAttempt(
                        current.copy(
                            state = AttemptState.INSTALLING,
                            committed = true,
                            error = null,
                            updatedAtMs = System.currentTimeMillis(),
                        ),
                    )
                }
                diagnostics.record(
                    code = "install_committed",
                    policySequence = staging.policySequence,
                    versionCode = staging.versionCode,
                )
                InstallResult.Started
            }
            is UpdateInstaller.StageResult.Failed -> {
                val current = store.activeAttempt()
                if (current != null &&
                    current.attemptId == staging.attemptId &&
                    current.state == AttemptState.STAGING
                ) {
                    val state = if (outcome.failure == AttemptError.NEEDS_INSTALL_PERMISSION) {
                        AttemptState.NEEDS_INSTALL_PERMISSION
                    } else {
                        AttemptState.FAILED
                    }
                    store.saveAttempt(
                        current.copy(
                            state = state,
                            error = outcome.failure,
                            updatedAtMs = System.currentTimeMillis(),
                        ),
                    )
                    if (outcome.failure == AttemptError.APK_INTEGRITY_FAILURE) {
                        downloads.cancel(current.attemptId)
                        downloads.deleteAttemptFiles(current.attemptId)
                    }
                }
                diagnostics.record(
                    code = "install_failed",
                    policySequence = staging.policySequence,
                    versionCode = staging.versionCode,
                )
                if (outcome.failure == AttemptError.NEEDS_INSTALL_PERMISSION) {
                    InstallResult.NeedsPermission
                } else {
                    InstallResult.Failed(outcome.failure)
                }
            }
        }
    }

    suspend fun reconcileAfterReplace() = bus.withLock {
        val attempt = store.activeAttempt() ?: return@withLock
        val installed = installedVersionCode(appContext)
        store.ensureVersionFloor(installed)
        if (attempt.state.active && installed >= attempt.versionCode) {
            markInstalled(attempt)
            return@withLock
        }
        if (!attempt.state.active) return@withLock
        val session = attempt.sessionId
            ?.let { id -> withContext(Dispatchers.IO) { installer.sessionState(id) } }
            ?: SessionState.MISSING
        applyReconciled(attempt, session, System.currentTimeMillis())
    }

    private fun applyReconciled(attempt: UpdateAttempt, session: SessionState, nowMs: Long) {
        val reconciled = reconciledAttempt(attempt, session, nowMs) ?: return
        if (reconciled.state == AttemptState.READY_TO_INSTALL && session == SessionState.OPEN) {
            attempt.sessionId?.let(installer::abandonSession)
        }
        store.saveAttempt(reconciled)
        diagnostics.record(
            code = "attempt_reconciled",
            policySequence = attempt.policySequence,
            versionCode = attempt.versionCode,
            reason = "${attempt.state.name}>${reconciled.state.name}",
        )
    }

    fun cancelAttempt() {
        val attempt = store.activeAttempt() ?: return
        if (!attempt.state.active) return
        discardAttempt(attempt)
    }

    private fun discardAttempt(attempt: UpdateAttempt) {
        downloads.cancel(attempt.attemptId)
        if (!attempt.committed) attempt.sessionId?.let(installer::abandonSession)
        downloads.deleteAttemptFiles(attempt.attemptId)
        store.saveAttempt(
            attempt.copy(
                state = AttemptState.CANCELLED,
                error = null,
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
    }

    /**
     * A successful check that signs a newer release retires an uncommitted attempt for an
     * older one; otherwise it can never pass the pre-commit gate again (2026-12-29 incident).
     * A committed session is left alone — the OS install prompt is still valid (plan §8.5).
     */
    private fun supersedeIfOutdated(policy: UpdatePolicy) {
        val attempt = store.activeAttempt() ?: return
        if (!attempt.state.active || attempt.committed) return
        if (!attemptSupersededBy(policy, attempt)) return
        discardAttempt(attempt)
        recordInstallSuperseded(policy)
    }

    private fun recordInstallSuperseded(policy: UpdatePolicy) {
        diagnostics.record(
            code = "install_superseded",
            policySequence = policy.policySequence,
            mode = policy.mode.name,
            versionCode = policy.release?.versionCode,
        )
    }

    fun continueInstallIntent(): Intent? {
        val attempt = store.activeAttempt()
            ?.takeIf { it.state == AttemptState.AWAITING_USER_CONFIRMATION }
            ?: return null
        val uri = attempt.userActionIntentUri ?: return null
        return runCatching { Intent.parseUri(uri, Intent.URI_INTENT_SCHEME) }.getOrNull()
    }

    fun openPermissionSettings() {
        runCatching { installer.openPermissionSettings() }
    }

    fun diagnosticSummary(): String = diagnostics.summary()

    fun protectionResumeRequired(): Boolean {
        val required = store.protectionResumptionRequired() &&
            !protectionHealthy()
        if (store.protectionResumptionRequired() && !required) {
            store.setProtectionResumptionRequired(false)
        }
        return required
    }

    /** Marks a real post-update protection gap for the neutral in-app repair action. */
    fun syncProtectionMarker() {
        val impaired = !protectionHealthy()
        if (store.protectionResumptionRequired() != impaired) {
            store.setProtectionResumptionRequired(impaired)
        }
    }

    private fun protectionHealthy(): Boolean = runCatching {
        protectionMonitor.authority.value == ProtectionAuthority.FULL &&
            protectionStore.degradation == null &&
            !protectionStore.requiresExplicitReEnable
    }.getOrDefault(false)

    private fun reconcileOwnedAttempt() {
        val attempt = store.activeAttempt() ?: return
        val installed = installedVersionCode(appContext)
        val now = System.currentTimeMillis()
        if (attempt.state.active && installed >= attempt.versionCode) {
            markInstalled(attempt)
            return
        }
        if (attempt.state == AttemptState.DOWNLOAD_STARTING) {
            // Death between the durable attempt write and a durable worker enqueue.
            downloads.cancel(attempt.attemptId)
            store.saveAttempt(
                attempt.copy(
                    state = AttemptState.FAILED,
                    error = AttemptError.DOWNLOAD_FAILED,
                    updatedAtMs = now,
                ),
            )
            return
        }
        val session = attempt.sessionId?.let(installer::sessionState) ?: SessionState.MISSING
        applyReconciled(attempt, session, now)
    }

    private fun markInstalled(attempt: UpdateAttempt) {
        store.saveAttempt(
            attempt.copy(
                state = AttemptState.SUCCEEDED,
                committed = true,
                error = null,
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
        downloads.deleteAttemptFiles(attempt.attemptId)
        // §4: the cached policy still says AVAILABLE; the running version now satisfies it.
        refreshDisplayStatus(installedVersionCode(appContext))
        // Receiver STATUS_SUCCESS handles the ordinary path; this covers the reconcile path
        // when that callback was missed (markInstalled only runs on still-active attempts).
        productAnalyticsOrNull(appContext)?.logEvent(ProductAnalytics.EVENT_UPDATE_INSTALLED)
    }

    /** §8.6: package replacement changes the installed version without a new check. */
    private fun refreshDisplayStatus(installed: Long) {
        verifiedPolicy()?.let { policy -> store.setDisplayStatus(project(policy, installed)) }
    }

    private suspend fun verifyDownload(attempt: UpdateAttempt): UpdateAttempt? {
        val path = attempt.destination ?: downloads.destinationPath(attempt.attemptId)
            ?: return failAttempt(attempt, AttemptError.DOWNLOAD_FAILED)
        store.saveAttempt(
            attempt.copy(state = AttemptState.VERIFYING, updatedAtMs = System.currentTimeMillis()),
        )
        val bytesOk = withContext(Dispatchers.IO) {
            verifier.verifyBytes({ downloads.openFile(path) }, attempt.asRelease())
        }
        val archiveFailure = if (!bytesOk) {
            AttemptError.APK_INTEGRITY_FAILURE
        } else {
            withContext(Dispatchers.IO) {
                verifier.verifyArchive(
                    path = path,
                    release = attempt.asRelease(),
                    installedVersionCode = installedVersionCode(appContext),
                    highestTrustedVersionCode = store.highestVersionCode(),
                )
            }
        }
        if (archiveFailure != null) return failAttempt(attempt, archiveFailure)
        val current = store.activeAttempt()
            ?.takeIf { it.attemptId == attempt.attemptId && it.state == AttemptState.VERIFYING }
            ?: return store.activeAttempt()
        val ready = current.copy(
            state = AttemptState.READY_TO_INSTALL,
            error = null,
            updatedAtMs = System.currentTimeMillis(),
        )
        store.saveAttempt(ready)
        diagnostics.record(
            code = "download_verified",
            policySequence = ready.policySequence,
            versionCode = ready.versionCode,
            bytes = ready.apkSizeBytes,
        )
        productAnalyticsOrNull(appContext)?.logEvent(ProductAnalytics.EVENT_UPDATE_STAGED)
        return ready
    }

    private fun failAttempt(attempt: UpdateAttempt, failure: AttemptError): UpdateAttempt? {
        val current = store.activeAttempt()
        if (current == null ||
            current.attemptId != attempt.attemptId ||
            !current.state.active
        ) {
            return current
        }
        downloads.cancel(current.attemptId)
        downloads.deleteAttemptFiles(current.attemptId)
        val failed = current.copy(
            state = AttemptState.FAILED,
            error = failure,
            updatedAtMs = System.currentTimeMillis(),
        )
        store.saveAttempt(failed)
        diagnostics.record(
            code = "download_failed",
            policySequence = current.policySequence,
            versionCode = current.versionCode,
        )
        return failed
    }

    private fun deferCommit(attempt: UpdateAttempt): InstallResult {
        store.saveAttempt(
            attempt.copy(
                state = AttemptState.READY_TO_INSTALL,
                error = AttemptError.WAITING_FOR_POLICY_CONFIRMATION,
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
        return InstallResult.Failed(AttemptError.WAITING_FOR_POLICY_CONFIRMATION)
    }

    private fun progress(): DownloadSnapshot? {
        val attempt = store.activeAttempt() ?: return null
        return downloads.progress(attempt, downloads.networkState())
    }

    private fun effectiveDisplay(now: Long): DisplayStatus? {
        val stored = store.displayStatus() ?: return null
        if (stored == DisplayStatus.POLICY_ROLLBACK) return stored
        val lastSuccess = store.lastSuccessAtMs()
        if (lastSuccess > 0 && now - lastSuccess > UpdateConfig.CHECK_STALE_MS) {
            return DisplayStatus.CHECK_STALE
        }
        return stored
    }

    private fun project(policy: UpdatePolicy, installedVersionCode: Long): DisplayStatus {
        if (policy.mode == PolicyMode.HALT) return DisplayStatus.HALTED
        val release = policy.release ?: return DisplayStatus.HALTED
        return when {
            release.versionCode <= installedVersionCode -> DisplayStatus.UP_TO_DATE
            release.versionCode < store.highestVersionCode() -> DisplayStatus.NOT_IN_ROLLOUT
            !isInRollout(store.cohortId(), policy) -> DisplayStatus.NOT_IN_ROLLOUT
            else -> DisplayStatus.AVAILABLE
        }
    }

    private fun verifiedPolicy(): UpdatePolicy? {
        val envelope = store.latestEnvelope()
        if (envelope == null) {
            cache(null, null)
            return null
        }
        cachedEnvelope?.let { if (it == envelope) return cachedPolicy }
        val verified = verifyPolicyEnvelope(
            envelopeJson = envelope,
            publicKeyBase64 = UpdateConfig.MANIFEST_PUBLIC_KEY_BASE64,
            expectedPackageName = appContext.packageName,
            releaseRepository = UpdateConfig.releaseRepository,
        )
        val policy = (verified as? PolicyVerification.Valid)?.policy
        cache(envelope, policy)
        return policy
    }

    private fun cache(envelope: String?, policy: UpdatePolicy?) {
        cachedEnvelope = envelope
        cachedPolicy = policy
    }

    // getAllocatableBytes would count clearable caches as free; the plan's 2x + 64 MiB margin
    // is a conservative usable-space check, so keep usableSpace.
    @SuppressLint("UsableSpace")
    private fun storageAdequate(apkSizeBytes: Long): Boolean {
        val free = appContext.getExternalFilesDir(null)?.usableSpace ?: return false
        return free > apkSizeBytes * 2 + STORAGE_MARGIN_BYTES
    }

    private fun UpdateAttempt.asRelease(): UpdateRelease = UpdateRelease(
        versionCode = versionCode,
        versionName = versionName,
        minSdk = minSdk,
        targetSdk = targetSdk,
        apkUrl = apkUrl,
        apkSizeBytes = apkSizeBytes,
        apkSha256Hex = apkSha256Hex,
        releaseNotes = "",
    )

    private companion object {
        const val STORAGE_MARGIN_BYTES = 64L * 1024 * 1024
        const val KICK_INTERVAL_MS = 15_000L
    }
}
