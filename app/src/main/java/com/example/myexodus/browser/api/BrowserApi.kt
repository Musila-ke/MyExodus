package com.example.myexodus.browser.api

import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.SasTranscript

data class BrowserAuthToken(val uid: String, val idToken: String)

data class PolicyKeyRegistrationRequest(
    val keyId: String,
    val policyEpoch: String,
    val algorithm: String,
    val publicKey: String,
    val proofSignature: String,
    val requestId: String,
)

data class PolicyKeyRegistrationResult(
    val keyId: String,
    val policyEpoch: String,
    val status: String,
    val registeredAtServerMs: Long,
)

data class PairingApprovalRequest(
    val deviceId: String,
    val androidPolicyKeyId: String,
    val androidPolicyPublicKey: String,
    val policyEpoch: String,
    val sasConfirmed: Boolean,
    val initialPolicyEnvelope: JsonValue,
    val initialPolicyDigest: String,
    val requestId: String,
)

data class PairingApprovalResult(
    val sessionId: String,
    val state: String,
    val deviceId: String,
    val approvedAtServerMs: Long,
)

data class ServerTimeProof(
    val protocol: String,
    val deviceId: String,
    val requestId: String,
    val serverTimeMs: Long,
    val controlKeyId: String,
    val signature: String,
)

data class PairingSessionSnapshot(
    val sessionId: String,
    val state: String,
    val deviceId: String,
    val expiresAtServerMs: Long,
    val androidPolicyKeyId: String?,
    val androidPolicyPublicKey: String?,
    val policyEpoch: String?,
    val initialPolicyRevision: String?,
    val initialPolicyDigest: String?,
    val sasTranscript: SasTranscript?,
    val initialPolicyEnvelope: JsonValue?,
    val serverTimeMs: Long,
    val serverTimeProof: ServerTimeProof,
)

data class BrowserDeviceItem(
    val deviceId: String,
    val browserFamily: String,
    val browserLabel: String,
    val browserVersion: String?,
    val createdAtServerMs: Long,
    val lastSeenAtServerMs: Long?,
    val presence: String,
    val policyFreshness: String,
    val deviceStatus: String,
    val policyEpoch: String,
    val activePolicyRevision: String?,
    val acknowledgedPolicyRevision: String?,
    val activeDatasetVersion: String?,
    val acknowledgedDatasetVersion: String?,
    val hostAccess: String,
    val enforcement: String,
    val pendingUnpairRequestId: String?,
    val uninstallSignalReceivedAtServerMs: Long?,
)

data class BrowserDeviceList(val devices: List<BrowserDeviceItem>, val nextCursor: String?)

data class RevokeDeviceRequest(val requestId: String, val reasonCode: String)

data class RevokeDeviceResult(
    val deviceId: String,
    val deviceStatus: String,
    val receiptId: String,
    val revokedAtServerMs: Long,
    val alreadyRevoked: Boolean,
)

data class UnpairDecisionRequest(val requestId: String, val unpairRequestId: String, val decision: String)

data class UnpairDecisionResult(
    val deviceId: String,
    val unpairRequestId: String,
    val decision: String,
    val deviceStatus: String,
    val receiptId: String?,
    val alreadyRevoked: Boolean?,
)

data class DevicePolicyPublishRequest(
    val requestId: String,
    val policyEpoch: String,
    val policyRevision: String,
    val issuedAtUtc: String,
    val androidPolicyKeyId: String,
    val envelope: JsonValue,
)

data class DevicePolicyPublishResult(
    val deviceId: String,
    val policyEpoch: String,
    val policyRevision: String,
    val envelopeStored: Boolean,
    val requestId: String,
)

data class BrowserCategoryCount(val categoryId: String, val count: Long)

/** One blocked personal-rule site in the summary (Decision 12 amendment 2026-12-31): the
 *  lowercase domain, its block-page display count and the last server-received time. */
data class BrowserSummarySite(val host: String, val count: Long, val lastReceivedAtMs: Long)

/** Plan §4.13/§8.12: approximate reported block-page displays for the server-received
 *  account-local day ([receivedDay] in [timeZone]); [sites] lists personal-rule blocks by
 *  host (Decision 12 amendment 2026-12-31). Never other domains, URLs, paths or relapse
 *  state. */
data class BrowserSummary(
    val timeZone: String,
    val receivedDay: String,
    val metric: String,
    val approximate: Boolean,
    val categories: List<BrowserCategoryCount>,
    val sites: List<BrowserSummarySite>,
    val telemetryIncomplete: Boolean,
)

/** The Android browser-management API surface (plan §4.11): key registration, pairing
 *  approval, session polling, device list, the revoke / unpair-decision actions, the §8.9
 *  per-device policy publication and the §8.12 partner browser summary. */
interface BrowserApi {
    suspend fun registerPolicyKey(
        token: BrowserAuthToken,
        body: PolicyKeyRegistrationRequest,
    ): PolicyKeyRegistrationResult

    suspend fun approvePairing(
        token: BrowserAuthToken,
        sessionId: String,
        body: PairingApprovalRequest,
    ): PairingApprovalResult

    suspend fun pollPairingSession(
        sessionId: String,
        pairingCapability: String,
        requestId: String,
    ): PairingSessionSnapshot

    suspend fun listDevices(token: BrowserAuthToken, requestId: String, cursor: String? = null): BrowserDeviceList

    suspend fun revokeDevice(
        token: BrowserAuthToken,
        deviceId: String,
        body: RevokeDeviceRequest,
    ): RevokeDeviceResult

    suspend fun decideUnpair(
        token: BrowserAuthToken,
        deviceId: String,
        body: UnpairDecisionRequest,
    ): UnpairDecisionResult

    suspend fun publishDevicePolicy(
        token: BrowserAuthToken,
        deviceId: String,
        body: DevicePolicyPublishRequest,
    ): DevicePolicyPublishResult

    suspend fun browserSummary(
        token: BrowserAuthToken,
        requestId: String,
        pairId: String? = null,
    ): BrowserSummary
}
