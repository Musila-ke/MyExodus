package com.example.myexodus.browser.policy

import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserAuthToken
import com.example.myexodus.browser.api.DevicePolicyPublishRequest
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Hkdf
import com.example.myexodus.browser.keystore.PolicyKeyStore
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

sealed interface PolicyPublishOutcome {
    data object NotSignedIn : PolicyPublishOutcome
    data object UpToDate : PolicyPublishOutcome
    data object NoDevices : PolicyPublishOutcome
    data object NeedsReauth : PolicyPublishOutcome
    data class Published(val revision: String, val deviceIds: List<String>) : PolicyPublishOutcome
    data class Incomplete(
        val revision: String,
        val publishedDeviceIds: List<String>,
        val pendingDeviceIds: List<String>,
        val code: String,
        val retryable: Boolean,
    ) : PolicyPublishOutcome
    data class Failed(val code: String) : PolicyPublishOutcome
}

/**
 * Plan §8.9 policy publisher: allocates the account's next policy revision, signs one snapshot
 * per enrolled browser device, encrypts each per-device envelope (§8.6) and stores it on that
 * device's route. The account has one designated policy-signing installation, so the allocator
 * is serialized ([Mutex]) and its state persisted ([PolicyPublishStore]): a retry after a lost
 * response replays the stored request IDs and envelopes instead of creating another revision
 * for the same logical change.
 */
@Singleton
class BrowserPolicyPublisher @Inject constructor(
    private val api: BrowserApi,
    private val auth: BrowserAuth,
    private val policyKeyStore: PolicyKeyStore,
    private val policySource: BrowserPolicySource,
    private val enrolledDevices: EnrolledBrowserDeviceStore,
    private val publishStore: PolicyPublishStore,
    private val diagnostics: DiagnosticsRecorder,
) {
    private val mutex = Mutex()

    suspend fun publishPolicyChange(nowMs: Long = System.currentTimeMillis()): PolicyPublishOutcome =
        mutex.withLock { publishLocked(nowMs) }

    private suspend fun publishLocked(nowMs: Long): PolicyPublishOutcome {
        val token = auth.current() ?: return PolicyPublishOutcome.NotSignedIn
        val key = policyKeyStore.active(token.uid) ?: return fail("POLICY_KEY_MISSING")
        val stored = publishStore.read(token.uid)
        var record = if (stored != null && stored.policyEpoch == key.policyEpoch &&
            stored.androidPolicyKeyId == key.keyId
        ) {
            stored
        } else {
            PolicyPublishRecord(key.policyEpoch, key.keyId, null, null, null)
        }
        // Enrollments from an earlier policy epoch can never receive a valid envelope again
        // (§8.9 key-epoch recovery) — drop them before selecting recipients.
        enrolledDevices.list(token.uid)
            .filter { it.policyEpoch != key.policyEpoch }
            .forEach { enrolledDevices.remove(token.uid, it.deviceId) }

        var drainedOutcome: PolicyPublishOutcome? = null
        val pending = record.pending
        if (pending != null) {
            when (val drained = drain(token, pending)) {
                is DrainResult.Complete -> {
                    record = record.copy(lastRevision = pending.policyRevision, pending = null)
                    publishStore.write(token.uid, record)
                    if (drained.publishedDeviceIds.isNotEmpty()) {
                        diagnostics.record(DiagnosticArea.BROWSER, "policy_published", "rev:${pending.policyRevision}")
                    }
                    drainedOutcome = PolicyPublishOutcome.Published(pending.policyRevision, drained.publishedDeviceIds)
                }
                is DrainResult.Partial -> {
                    record = record.copy(pending = pending.copy(requests = drained.remaining))
                    publishStore.write(token.uid, record)
                    diagnostics.record(DiagnosticArea.BROWSER, "policy_publish_failed", "code:${drained.code}")
                    if (drained.reauth) return PolicyPublishOutcome.NeedsReauth
                    return PolicyPublishOutcome.Incomplete(
                        revision = pending.policyRevision,
                        publishedDeviceIds = drained.publishedDeviceIds,
                        pendingDeviceIds = drained.remaining.map { it.deviceId },
                        code = drained.code,
                        retryable = drained.retryable,
                    )
                }
                DrainResult.KeyConflict -> {
                    record = record.copy(pending = null)
                    publishStore.write(token.uid, record)
                    return fail("POLICY_KEY_CONFLICT")
                }
            }
        }

        val input = policySource.load(nowMs)
        val digest = PolicySnapshotBuilder.contentDigestHex(input)
        if (digest == record.lastContentDigest) return drainedOutcome ?: PolicyPublishOutcome.UpToDate

        val devices = enrolledDevices.list(token.uid).filter { it.policyEpoch == key.policyEpoch }
        if (devices.isEmpty()) return drainedOutcome ?: PolicyPublishOutcome.NoDevices

        val next = Hkdf.nextRevision(record.lastRevision ?: PolicySnapshotBuilder.INITIAL_REVISION)
            ?: return fail("REVISION_EXHAUSTED")
        val issuedAtUtc = PolicySnapshotBuilder.issuedAtUtc(nowMs)
        val requests = ArrayList<PendingDevicePolicyRequest>(devices.size)
        for (device in devices) {
            val snapshot = PolicySnapshotBuilder.build(
                accountUid = token.uid,
                deviceId = device.deviceId,
                policyEpoch = key.policyEpoch,
                revision = next,
                issuedAtUtc = issuedAtUtc,
                input = input,
            )
            val envelope = try {
                PolicyEnvelopeBuilder.build(
                    snapshot = snapshot,
                    androidPolicyKeyId = key.keyId,
                    browserEcdhPublicKey = device.browserEcdhPublicKey,
                    signP1363 = { message -> policyKeyStore.signP1363(key, message) },
                )
            } catch (e: CryptoFormatException) {
                return fail("ENVELOPE_FAILED")
            }
            requests += PendingDevicePolicyRequest(device.deviceId, UUID.randomUUID().toString(), envelope)
        }
        val publication = PendingPolicyPublication(next, key.policyEpoch, key.keyId, issuedAtUtc, requests)
        // Persist before the first send: a crash or cancellation after the server stored the
        // envelope still replays these exact request IDs on the next pass.
        record = record.copy(lastRevision = next, lastContentDigest = digest, pending = publication)
        publishStore.write(token.uid, record)

        return when (val drained = drain(token, publication)) {
            is DrainResult.Complete -> {
                record = record.copy(pending = null)
                publishStore.write(token.uid, record)
                if (drained.publishedDeviceIds.isNotEmpty()) {
                    diagnostics.record(DiagnosticArea.BROWSER, "policy_published", "rev:$next")
                }
                PolicyPublishOutcome.Published(next, drained.publishedDeviceIds)
            }
            is DrainResult.Partial -> {
                record = record.copy(pending = publication.copy(requests = drained.remaining))
                publishStore.write(token.uid, record)
                diagnostics.record(DiagnosticArea.BROWSER, "policy_publish_failed", "code:${drained.code}")
                if (drained.reauth) {
                    PolicyPublishOutcome.NeedsReauth
                } else {
                    PolicyPublishOutcome.Incomplete(
                        revision = next,
                        publishedDeviceIds = drained.publishedDeviceIds,
                        pendingDeviceIds = drained.remaining.map { it.deviceId },
                        code = drained.code,
                        retryable = drained.retryable,
                    )
                }
            }
            DrainResult.KeyConflict -> {
                record = record.copy(pending = null)
                publishStore.write(token.uid, record)
                fail("POLICY_KEY_CONFLICT")
            }
        }
    }

    private sealed interface DrainResult {
        data class Complete(val publishedDeviceIds: List<String>) : DrainResult
        data class Partial(
            val remaining: List<PendingDevicePolicyRequest>,
            val publishedDeviceIds: List<String>,
            val code: String,
            val retryable: Boolean,
            val reauth: Boolean = false,
        ) : DrainResult
        data object KeyConflict : DrainResult
    }

    private suspend fun drain(token: BrowserAuthToken, publication: PendingPolicyPublication): DrainResult {
        val remaining = ArrayDeque(publication.requests)
        val published = ArrayList<String>()
        while (remaining.isNotEmpty()) {
            val request = remaining.first()
            try {
                api.publishDevicePolicy(
                    token,
                    request.deviceId,
                    DevicePolicyPublishRequest(
                        requestId = request.requestId,
                        policyEpoch = publication.policyEpoch,
                        policyRevision = publication.policyRevision,
                        issuedAtUtc = publication.issuedAtUtc,
                        androidPolicyKeyId = publication.androidPolicyKeyId,
                        envelope = request.envelope,
                    ),
                )
                remaining.removeFirst()
                published += request.deviceId
            } catch (e: BrowserApiException) {
                when {
                    e.code == "POLICY_KEY_CONFLICT" -> return DrainResult.KeyConflict
                    e.code == "REAUTH_REQUIRED" -> return DrainResult.Partial(
                        remaining.toList(), published, e.code, retryable = false, reauth = true,
                    )
                    e.retryable -> return DrainResult.Partial(remaining.toList(), published, e.code, true)
                    else -> {
                        // Terminal for this device only: drop its request so the pass can finish
                        // for the others; a vanished, forbidden or revoked device also loses its
                        // local enrollment so no further envelope is built for it.
                        diagnostics.record(DiagnosticArea.BROWSER, "policy_publish_failed", "code:${e.code}")
                        if (e.code in PRUNING_CODES) enrolledDevices.remove(token.uid, request.deviceId)
                        remaining.removeFirst()
                    }
                }
            }
        }
        return DrainResult.Complete(published)
    }

    private fun fail(code: String): PolicyPublishOutcome.Failed {
        diagnostics.record(DiagnosticArea.BROWSER, "policy_publish_failed", "code:$code")
        return PolicyPublishOutcome.Failed(code)
    }

    private companion object {
        /** Server answers that mean the device is gone for good (§8.9): drop the local enrollment. */
        val PRUNING_CODES = setOf("NOT_FOUND", "FORBIDDEN", "DEVICE_STATE_CONFLICT")
    }
}
