package com.example.myexodus.browser.pairing

import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserAuthToken
import com.example.myexodus.browser.api.PairingApprovalRequest
import com.example.myexodus.browser.api.PairingSessionSnapshot
import com.example.myexodus.browser.api.PolicyKeyRegistrationRequest
import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.PolicySnapshot
import com.example.myexodus.browser.crypto.Sas
import com.example.myexodus.browser.crypto.SasResult
import com.example.myexodus.browser.crypto.SasTranscript
import com.example.myexodus.browser.keystore.PolicyKeyRecord
import com.example.myexodus.browser.keystore.PolicyKeyStore
import com.example.myexodus.browser.policy.BrowserPolicySource
import com.example.myexodus.browser.policy.EnrolledBrowserDevice
import com.example.myexodus.browser.policy.EnrolledBrowserDeviceStore
import com.example.myexodus.browser.policy.PolicyEnvelopeBuilder
import com.example.myexodus.browser.policy.PolicyPublishStore
import com.example.myexodus.browser.policy.PolicySnapshotBuilder
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton

sealed interface KeyRegistrationOutcome {
    data class Registered(val record: PolicyKeyRecord) : KeyRegistrationOutcome
    data object ReauthRequired : KeyRegistrationOutcome
    data class Failed(val code: String) : KeyRegistrationOutcome
}

/** A pairing session built once and held in memory only: the SAS to compare and the exact
 *  approval request to replay on retry (the server's approved-state branch requires the same
 *  canonical envelope, and the capability is never persisted). */
data class PreparedPairing(
    val qr: PairingQrPayload,
    val record: PolicyKeyRecord,
    val snapshot: PolicySnapshot,
    val transcript: SasTranscript,
    val sas: SasResult,
    val fingerprintHex: String,
    val approvalRequest: PairingApprovalRequest,
)

sealed interface PrepareOutcome {
    data class Prepared(val pairing: PreparedPairing) : PrepareOutcome
    data class Rejected(val reason: String) : PrepareOutcome
    data object NeedsReauth : PrepareOutcome
    data class Failed(val code: String) : PrepareOutcome
}

sealed interface ApproveOutcome {
    data class Approved(val approvedAtServerMs: Long) : ApproveOutcome
    data object NeedsReauth : ApproveOutcome
    data class Failed(val code: String) : ApproveOutcome
}

sealed interface PollOutcome {
    data class Polled(val snapshot: PairingSessionSnapshot) : PollOutcome
    data class Failed(
        val code: String,
        val retryable: Boolean = false,
        val retryAfterSeconds: Long? = null,
    ) : PollOutcome
}

/**
 * Android side of plan §8.5 pairing: policy-key registration (with key-epoch recovery on
 * `POLICY_KEY_CONFLICT` and `REAUTH_REQUIRED` surfaced for the account flow), the SAS
 * transcript for a scanned QR, the encrypted initial policy envelope and approval, and
 * capability-only session polling. Every outcome is a closed-vocabulary diagnostic token.
 */
@Singleton
class BrowserPairingRepository @Inject constructor(
    private val api: BrowserApi,
    private val auth: BrowserAuth,
    private val policyKeyStore: PolicyKeyStore,
    private val policySource: BrowserPolicySource,
    private val enrolledDevices: EnrolledBrowserDeviceStore,
    private val publishStore: PolicyPublishStore,
    private val diagnostics: DiagnosticsRecorder,
) {
    private val recordedSessionEvents = ConcurrentHashMap.newKeySet<String>()

    suspend fun prepare(qrText: String, nowMs: Long = System.currentTimeMillis()): PrepareOutcome {
        val qr = try {
            PairingQrPayload.parse(qrText)
        } catch (e: CryptoFormatException) {
            diagnostics.record(DiagnosticArea.BROWSER, "pairing_qr_rejected", "invalid")
            return PrepareOutcome.Rejected("qr_invalid")
        }
        if (qr.expiresAtServerMs <= nowMs) {
            diagnostics.record(DiagnosticArea.BROWSER, "pairing_qr_rejected", "expired")
            return PrepareOutcome.Rejected("qr_expired")
        }
        val token = auth.current() ?: run {
            diagnostics.record(DiagnosticArea.BROWSER, "pairing_sign_in_required")
            return PrepareOutcome.Failed("NOT_SIGNED_IN")
        }
        val record = when (val registration = register(token, policyKeyStore.ensureActive(token.uid), allowRotate = true)) {
            is KeyRegistrationOutcome.Registered -> registration.record
            KeyRegistrationOutcome.ReauthRequired -> {
                diagnostics.record(DiagnosticArea.BROWSER, "pairing_reauth_required")
                return PrepareOutcome.NeedsReauth
            }
            is KeyRegistrationOutcome.Failed -> return PrepareOutcome.Failed(registration.code)
        }
        val input = policySource.load(nowMs)
        val snapshot = PolicySnapshotBuilder.build(
            accountUid = token.uid,
            deviceId = qr.deviceId,
            policyEpoch = record.policyEpoch,
            revision = PolicySnapshotBuilder.INITIAL_REVISION,
            issuedAtUtc = PolicySnapshotBuilder.issuedAtUtc(nowMs),
            input = input,
        )
        val androidPolicyPublicKey = policyKeyStore.publicPointB64u(record)
        val transcript = SasTranscript(
            protocol = SasTranscript.PROTOCOL,
            sessionId = qr.sessionId,
            serverNonce = qr.serverNonce,
            accountUid = token.uid,
            deviceId = qr.deviceId,
            browserFamily = qr.browserFamily,
            browserEcdhPublicKey = qr.browserEcdhPublicKey,
            browserSigningPublicKey = qr.browserSigningPublicKey,
            androidPolicyKeyId = record.keyId,
            androidPolicyPublicKey = androidPolicyPublicKey,
            policyEpoch = record.policyEpoch,
            initialPolicyRevision = snapshot.revision,
            initialPolicyDigest = snapshot.digestHex(),
        )
        val sas = Sas.compute(transcript)
        val envelope = try {
            PolicyEnvelopeBuilder.build(
                snapshot = snapshot,
                androidPolicyKeyId = record.keyId,
                browserEcdhPublicKey = qr.browserEcdhPublicKey,
                signP1363 = { message -> policyKeyStore.signP1363(record, message) },
            )
        } catch (e: CryptoFormatException) {
            diagnostics.record(DiagnosticArea.BROWSER, "pairing_envelope_failed")
            return PrepareOutcome.Failed("ENVELOPE_FAILED")
        }
        val approvalRequest = PairingApprovalRequest(
            deviceId = qr.deviceId,
            androidPolicyKeyId = record.keyId,
            androidPolicyPublicKey = androidPolicyPublicKey,
            policyEpoch = record.policyEpoch,
            sasConfirmed = true,
            initialPolicyEnvelope = envelope,
            initialPolicyDigest = snapshot.digestHex(),
            requestId = UUID.randomUUID().toString(),
        )
        diagnostics.record(DiagnosticArea.BROWSER, "pairing_prepared")
        return PrepareOutcome.Prepared(
            PreparedPairing(
                qr = qr,
                record = record,
                snapshot = snapshot,
                transcript = transcript,
                sas = sas,
                fingerprintHex = qr.signingKeyFingerprintHex,
                approvalRequest = approvalRequest,
            )
        )
    }

    suspend fun approve(prepared: PreparedPairing): ApproveOutcome {
        val token = auth.current() ?: return ApproveOutcome.Failed("NOT_SIGNED_IN")
        if (token.uid != prepared.transcript.accountUid) return ApproveOutcome.Failed("ACCOUNT_CHANGED")
        return try {
            val result = api.approvePairing(token, prepared.qr.sessionId, prepared.approvalRequest)
            diagnostics.record(DiagnosticArea.BROWSER, "pairing_approved")
            ApproveOutcome.Approved(result.approvedAtServerMs)
        } catch (e: BrowserApiException) {
            if (e.code == "REAUTH_REQUIRED") {
                diagnostics.record(DiagnosticArea.BROWSER, "pairing_reauth_required")
                ApproveOutcome.NeedsReauth
            } else {
                diagnostics.record(DiagnosticArea.BROWSER, "pairing_approve_failed", "code:${e.code}")
                ApproveOutcome.Failed(e.code)
            }
        }
    }

    suspend fun pollSession(sessionId: String, pairingCapability: String): PollOutcome {
        val requestId = UUID.randomUUID().toString()
        return try {
            val snapshot = api.pollPairingSession(sessionId, pairingCapability, requestId)
            when (snapshot.state) {
                "completed" -> recordSessionEventOnce("$sessionId:completed", "pairing_completed")
                "expired" -> recordSessionEventOnce("$sessionId:expired", "pairing_session_expired")
                "cancelled" -> recordSessionEventOnce("$sessionId:cancelled", "pairing_session_cancelled")
            }
            PollOutcome.Polled(snapshot)
        } catch (e: BrowserApiException) {
            recordSessionEventOnce("$sessionId:failed", "pairing_poll_failed", "code:${e.code}")
            PollOutcome.Failed(e.code, e.retryable, e.retryAfterSeconds)
        }
    }

    /** The polled approved session must carry exactly the transcript, key and envelope that were
     *  shown for the SAS compared on both screens; anything else is a server-substituted session. */
    fun verifyApprovedSnapshot(prepared: PreparedPairing, snapshot: PairingSessionSnapshot): Boolean {
        val transcript = snapshot.sasTranscript ?: return false
        if (transcript != prepared.transcript) return false
        val envelope = snapshot.initialPolicyEnvelope ?: return false
        return try {
            snapshot.androidPolicyKeyId == prepared.record.keyId &&
                snapshot.androidPolicyPublicKey == transcript.androidPolicyPublicKey &&
                snapshot.policyEpoch == prepared.record.policyEpoch &&
                snapshot.initialPolicyRevision == prepared.snapshot.revision &&
                snapshot.initialPolicyDigest == prepared.snapshot.digestHex() &&
                Sas.compute(transcript).code == prepared.sas.code &&
                Sas.compute(transcript).digestHex == prepared.sas.digestHex &&
                Jcs.canonicalize(envelope) == Jcs.canonicalize(prepared.approvalRequest.initialPolicyEnvelope)
        } catch (e: CryptoFormatException) {
            false
        }
    }

    /**
     * Records a completed pairing locally: the device list route carries no browser key, so the
     * ECDH public key from the scanned QR is what later per-device policy envelopes encrypt to
     * (§8.9). The paired content digest is also noted so the publisher can tell drift from a
     * no-op: what this device actually holds is its initial snapshot (revision 1).
     */
    fun recordCompletedEnrollment(prepared: PreparedPairing, nowMs: Long = System.currentTimeMillis()) {
        val accountUid = prepared.transcript.accountUid
        enrolledDevices.record(
            accountUid,
            EnrolledBrowserDevice(
                deviceId = prepared.qr.deviceId,
                browserEcdhPublicKey = prepared.qr.browserEcdhPublicKey,
                browserFamily = prepared.qr.browserFamily,
                browserLabel = prepared.qr.browserLabel,
                policyEpoch = prepared.record.policyEpoch,
                pairedAtMs = nowMs,
            ),
        )
        publishStore.noteInitialContent(
            accountUid = accountUid,
            policyEpoch = prepared.record.policyEpoch,
            androidPolicyKeyId = prepared.record.keyId,
            contentDigestHex = PolicySnapshotBuilder.contentDigestHex(prepared.snapshot),
        )
        diagnostics.record(DiagnosticArea.BROWSER, "device_enrolled", prepared.qr.browserFamily)
    }

    private suspend fun register(
        token: BrowserAuthToken,
        record: PolicyKeyRecord,
        allowRotate: Boolean,
    ): KeyRegistrationOutcome {
        val requestId = UUID.randomUUID().toString()
        val publicKey = policyKeyStore.publicPointB64u(record)
        val message = PolicyKeyRegistration.signingMessage(
            accountUid = token.uid,
            keyId = record.keyId,
            policyEpoch = record.policyEpoch,
            algorithm = PolicyKeyRegistration.ALGORITHM,
            publicKey = publicKey,
            requestId = requestId,
        )
        val proofSignature = try {
            Base64Url.encode(policyKeyStore.signP1363(record, message))
        } catch (e: CryptoFormatException) {
            diagnostics.record(DiagnosticArea.BROWSER, "key_register_failed", "code:SIGN_FAILED")
            return KeyRegistrationOutcome.Failed("SIGN_FAILED")
        }
        val request = PolicyKeyRegistrationRequest(
            keyId = record.keyId,
            policyEpoch = record.policyEpoch,
            algorithm = PolicyKeyRegistration.ALGORITHM,
            publicKey = publicKey,
            proofSignature = proofSignature,
            requestId = requestId,
        )
        return try {
            val result = api.registerPolicyKey(token, request)
            diagnostics.record(DiagnosticArea.BROWSER, "key_registered", result.status)
            KeyRegistrationOutcome.Registered(policyKeyStore.markRegistered(record, result.registeredAtServerMs))
        } catch (e: BrowserApiException) {
            when {
                e.code == "REAUTH_REQUIRED" -> {
                    diagnostics.record(DiagnosticArea.BROWSER, "key_register_reauth_required")
                    KeyRegistrationOutcome.ReauthRequired
                }
                // §8.5: never accept a different public key under the existing epoch — rotate to
                // a fresh key ID and epoch; the server revokes the prior epoch after reauth.
                e.code == "POLICY_KEY_CONFLICT" && allowRotate -> {
                    diagnostics.record(DiagnosticArea.BROWSER, "key_rotated", "conflict")
                    register(token, policyKeyStore.rotate(token.uid), allowRotate = false)
                }
                else -> {
                    diagnostics.record(DiagnosticArea.BROWSER, "key_register_failed", "code:${e.code}")
                    KeyRegistrationOutcome.Failed(e.code)
                }
            }
        }
    }

    private fun recordSessionEventOnce(key: String, code: String, detail: String? = null) {
        if (recordedSessionEvents.size > MAX_RECORDED_SESSIONS) recordedSessionEvents.clear()
        if (recordedSessionEvents.add(key)) diagnostics.record(DiagnosticArea.BROWSER, code, detail)
    }

    private companion object {
        const val MAX_RECORDED_SESSIONS = 64
    }
}
