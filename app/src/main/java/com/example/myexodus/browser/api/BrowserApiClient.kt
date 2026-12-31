package com.example.myexodus.browser.api

import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.EnvelopeHeader
import com.example.myexodus.browser.crypto.Hkdf
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.SasTranscript
import com.example.myexodus.browser.crypto.requireArrayField
import com.example.myexodus.browser.crypto.requireBooleanField
import com.example.myexodus.browser.crypto.requireExactObject
import com.example.myexodus.browser.crypto.requireStringField
import com.example.myexodus.browser.crypto.requireUncompressedPointBase64Url
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A failed browser-API call: [code] is a server error code or one of the client codes
 *  (NETWORK_FAILURE, TIMEOUT, INVALID_RESPONSE, INVALID_REQUEST) — closed vocabulary only. */
class BrowserApiException(
    val code: String,
    val httpStatus: Int?,
    val retryable: Boolean,
    val retryAfterSeconds: Long? = null,
) : Exception(code)

/**
 * HTTPS implementation of [BrowserApi] against the plan §4.11 routes (rev 2.1: Firebase
 * Functions host). Bodies are exact JCS bytes, every response is parsed with the same strict
 * schema rules as the extension client (`browser-extension/src/core/api/schemas.ts`,
 * `client.ts`): exact key sets, closed enums, error contract `{code, message, retryable,
 * correlationId}` with `retryable == (429 || 503)` and no redirects or cookies.
 */
class BrowserApiClient(
    private val baseUrl: String = DEFAULT_BASE_URL,
    private val openConnection: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
    private val timeoutMs: Int = DEFAULT_TIMEOUT_MS,
) : BrowserApi {

    override suspend fun registerPolicyKey(
        token: BrowserAuthToken,
        body: PolicyKeyRegistrationRequest,
    ): PolicyKeyRegistrationResult {
        val request = JsonValue.Obj(
            linkedMapOf(
                "keyId" to JsonValue.Str(body.keyId),
                "policyEpoch" to JsonValue.Str(body.policyEpoch),
                "algorithm" to JsonValue.Str(body.algorithm),
                "publicKey" to JsonValue.Str(body.publicKey),
                "proofSignature" to JsonValue.Str(body.proofSignature),
                "requestId" to JsonValue.Str(body.requestId),
            )
        )
        val response = send(
            "POST", "/api/v1/android/browser-policy-key",
            token = token, requestId = body.requestId, requestBody = request,
        )
        return parseSuccess(response) { value ->
            val fields = requireExactObject(value, REGISTER_RESPONSE_KEYS, "policy key registration")
            val keyId = requireStringField(fields.getValue("keyId"), "policy key registration.keyId")
            val policyEpoch = requireStringField(fields.getValue("policyEpoch"), "policy key registration.policyEpoch")
            val status = requireEnum(fields.getValue("status"), REGISTER_STATUSES, "policy key registration.status")
            val registeredAt = requireNonNegativeInt(
                fields.getValue("registeredAtServerMs"),
                "policy key registration.registeredAtServerMs",
            )
            if (keyId != body.keyId || policyEpoch != body.policyEpoch) {
                throw CryptoFormatException("policy key registration: echo mismatch")
            }
            PolicyKeyRegistrationResult(keyId, policyEpoch, status, registeredAt)
        }
    }

    override suspend fun approvePairing(
        token: BrowserAuthToken,
        sessionId: String,
        body: PairingApprovalRequest,
    ): PairingApprovalResult {
        val request = JsonValue.Obj(
            linkedMapOf(
                "deviceId" to JsonValue.Str(body.deviceId),
                "androidPolicyKeyId" to JsonValue.Str(body.androidPolicyKeyId),
                "androidPolicyPublicKey" to JsonValue.Str(body.androidPolicyPublicKey),
                "policyEpoch" to JsonValue.Str(body.policyEpoch),
                "sasConfirmed" to JsonValue.Bool(body.sasConfirmed),
                "initialPolicyEnvelope" to body.initialPolicyEnvelope,
                "initialPolicyDigest" to JsonValue.Str(body.initialPolicyDigest),
                "requestId" to JsonValue.Str(body.requestId),
            )
        )
        val response = send(
            "POST", "/api/v1/android/browser-pairing-sessions/$sessionId/approve",
            token = token, requestId = body.requestId, requestBody = request,
        )
        return parseSuccess(response) { value ->
            val fields = requireExactObject(value, APPROVE_RESPONSE_KEYS, "pairing approval")
            val resultSessionId = requireStringField(fields.getValue("sessionId"), "pairing approval.sessionId")
            val state = requireStringField(fields.getValue("state"), "pairing approval.state")
            val deviceId = requireStringField(fields.getValue("deviceId"), "pairing approval.deviceId")
            val approvedAt = requireNonNegativeInt(
                fields.getValue("approvedAtServerMs"),
                "pairing approval.approvedAtServerMs",
            )
            if (resultSessionId != sessionId || state != "approved" || deviceId != body.deviceId) {
                throw CryptoFormatException("pairing approval: unexpected result")
            }
            PairingApprovalResult(resultSessionId, state, deviceId, approvedAt)
        }
    }

    override suspend fun pollPairingSession(
        sessionId: String,
        pairingCapability: String,
        requestId: String,
    ): PairingSessionSnapshot {
        val response = send(
            "GET", "/api/v1/browser/pairing-sessions/$sessionId",
            pairingCapability = pairingCapability, requestId = requestId,
        )
        return parseSuccess(response) { value -> parseSessionSnapshot(value, sessionId, requestId) }
    }

    override suspend fun listDevices(
        token: BrowserAuthToken,
        requestId: String,
        cursor: String?,
    ): BrowserDeviceList {
        val path = if (cursor == null) {
            "/api/v1/android/browser-devices"
        } else {
            "/api/v1/android/browser-devices?cursor=" + URLEncoder.encode(cursor, "UTF-8")
        }
        val response = send("GET", path, token = token, requestId = requestId)
        return parseSuccess(response) { value ->
            val fields = requireExactObject(value, listOf("devices", "nextCursor"), "device list")
            val devices = requireArrayField(fields.getValue("devices"), "device list.devices").map(::parseDeviceItem)
            val nextCursor = optionalString(fields.getValue("nextCursor"), "device list.nextCursor")
            BrowserDeviceList(devices, nextCursor)
        }
    }

    override suspend fun revokeDevice(
        token: BrowserAuthToken,
        deviceId: String,
        body: RevokeDeviceRequest,
    ): RevokeDeviceResult {
        val request = JsonValue.Obj(
            linkedMapOf(
                "requestId" to JsonValue.Str(body.requestId),
                "reasonCode" to JsonValue.Str(body.reasonCode),
            )
        )
        val response = send(
            "POST", "/api/v1/android/browser-devices/$deviceId/revoke",
            token = token, requestId = body.requestId, requestBody = request,
        )
        return parseSuccess(response) { value ->
            val fields = requireExactObject(value, REVOKE_RESPONSE_KEYS, "device revocation")
            val resultDeviceId = requireStringField(fields.getValue("deviceId"), "device revocation.deviceId")
            val status = requireStringField(fields.getValue("deviceStatus"), "device revocation.deviceStatus")
            val receiptId = requireUuid(fields.getValue("receiptId"), "device revocation.receiptId")
            val revokedAt = requireNonNegativeInt(
                fields.getValue("revokedAtServerMs"),
                "device revocation.revokedAtServerMs",
            )
            val alreadyRevoked = requireBooleanField(fields.getValue("alreadyRevoked"), "device revocation.alreadyRevoked")
            if (resultDeviceId != deviceId || status != "revoked") {
                throw CryptoFormatException("device revocation: unexpected result")
            }
            RevokeDeviceResult(resultDeviceId, status, receiptId, revokedAt, alreadyRevoked)
        }
    }

    override suspend fun decideUnpair(
        token: BrowserAuthToken,
        deviceId: String,
        body: UnpairDecisionRequest,
    ): UnpairDecisionResult {
        val request = JsonValue.Obj(
            linkedMapOf(
                "requestId" to JsonValue.Str(body.requestId),
                "unpairRequestId" to JsonValue.Str(body.unpairRequestId),
                "decision" to JsonValue.Str(body.decision),
            )
        )
        val response = send(
            "POST", "/api/v1/android/browser-devices/$deviceId/unpair-decision",
            token = token, requestId = body.requestId, requestBody = request,
        )
        return parseSuccess(response) { value ->
            if (body.decision == "approve") {
                val fields = requireExactObject(value, UNPAIR_APPROVE_KEYS, "unpair decision")
                val resultDeviceId = requireStringField(fields.getValue("deviceId"), "unpair decision.deviceId")
                val unpairRequestId = requireStringField(
                    fields.getValue("unpairRequestId"),
                    "unpair decision.unpairRequestId",
                )
                val decision = requireStringField(fields.getValue("decision"), "unpair decision.decision")
                val status = requireStringField(fields.getValue("deviceStatus"), "unpair decision.deviceStatus")
                val receiptId = requireUuid(fields.getValue("receiptId"), "unpair decision.receiptId")
                val alreadyRevoked = requireBooleanField(
                    fields.getValue("alreadyRevoked"),
                    "unpair decision.alreadyRevoked",
                )
                if (resultDeviceId != deviceId || unpairRequestId != body.unpairRequestId ||
                    decision != "approve" || status != "revoked"
                ) {
                    throw CryptoFormatException("unpair decision: unexpected result")
                }
                UnpairDecisionResult(resultDeviceId, unpairRequestId, decision, status, receiptId, alreadyRevoked)
            } else {
                val fields = requireExactObject(value, UNPAIR_DENY_KEYS, "unpair decision")
                val resultDeviceId = requireStringField(fields.getValue("deviceId"), "unpair decision.deviceId")
                val unpairRequestId = requireStringField(
                    fields.getValue("unpairRequestId"),
                    "unpair decision.unpairRequestId",
                )
                val decision = requireStringField(fields.getValue("decision"), "unpair decision.decision")
                val status = requireEnum(fields.getValue("deviceStatus"), DEVICE_STATUSES, "unpair decision.deviceStatus")
                if (fields.getValue("receiptId") !is JsonValue.Null) {
                    throw CryptoFormatException("unpair decision: deny must carry a null receiptId")
                }
                if (resultDeviceId != deviceId || unpairRequestId != body.unpairRequestId || decision != "deny") {
                    throw CryptoFormatException("unpair decision: unexpected result")
                }
                UnpairDecisionResult(resultDeviceId, unpairRequestId, decision, status, null, null)
            }
        }
    }

    override suspend fun publishDevicePolicy(
        token: BrowserAuthToken,
        deviceId: String,
        body: DevicePolicyPublishRequest,
    ): DevicePolicyPublishResult {
        val request = JsonValue.Obj(
            linkedMapOf(
                "requestId" to JsonValue.Str(body.requestId),
                "policyEpoch" to JsonValue.Str(body.policyEpoch),
                "policyRevision" to JsonValue.Str(body.policyRevision),
                "issuedAtUtc" to JsonValue.Str(body.issuedAtUtc),
                "androidPolicyKeyId" to JsonValue.Str(body.androidPolicyKeyId),
                "envelope" to body.envelope,
            )
        )
        val response = send(
            "POST", "/api/v1/android/browser-devices/$deviceId/policy",
            token = token, requestId = body.requestId, requestBody = request,
        )
        return parseSuccess(response) { value ->
            val fields = requireExactObject(value, POLICY_PUBLISH_RESPONSE_KEYS, "policy publication")
            val resultDeviceId = requireUuid(fields.getValue("deviceId"), "policy publication.deviceId")
            val policyEpoch = requireUuid(fields.getValue("policyEpoch"), "policy publication.policyEpoch")
            val policyRevision = requireStringField(
                fields.getValue("policyRevision"),
                "policy publication.policyRevision",
            )
            Hkdf.parseRevision(policyRevision)
            val envelopeStored = requireBooleanField(
                fields.getValue("envelopeStored"),
                "policy publication.envelopeStored",
            )
            val requestId = requireUuid(fields.getValue("requestId"), "policy publication.requestId")
            if (!envelopeStored) throw CryptoFormatException("policy publication: envelope not stored")
            if (resultDeviceId != deviceId || policyEpoch != body.policyEpoch ||
                policyRevision != body.policyRevision || requestId != body.requestId
            ) {
                throw CryptoFormatException("policy publication: echo mismatch")
            }
            DevicePolicyPublishResult(resultDeviceId, policyEpoch, policyRevision, envelopeStored, requestId)
        }
    }

    override suspend fun browserSummary(
        token: BrowserAuthToken,
        requestId: String,
        pairId: String?,
    ): BrowserSummary {
        val path = if (pairId == null) {
            "/api/v1/partner/browser-summary"
        } else {
            "/api/v1/partner/browser-summary?pairId=" + URLEncoder.encode(pairId, "UTF-8")
        }
        val response = send("GET", path, token = token, requestId = requestId)
        return parseSuccess(response) { value ->
            val fields = requireExactObject(value, BROWSER_SUMMARY_KEYS, "browser summary")
            val timeZone = requireBoundedString(fields.getValue("timeZone"), "browser summary.timeZone", 64)
            val receivedDay = requireStringField(fields.getValue("receivedDay"), "browser summary.receivedDay")
            if (!RECEIVED_DAY_RE.matches(receivedDay)) {
                throw CryptoFormatException("browser summary.receivedDay: invalid")
            }
            val metric = requireStringField(fields.getValue("metric"), "browser summary.metric")
            if (metric != BROWSER_SUMMARY_METRIC) throw CryptoFormatException("browser summary.metric: unexpected")
            val approximate = requireBooleanField(fields.getValue("approximate"), "browser summary.approximate")
            if (!approximate) throw CryptoFormatException("browser summary.approximate: must be true")
            val categories = requireArrayField(fields.getValue("categories"), "browser summary.categories")
                .map(::parseBrowserSummaryCategory)
            if (categories.map { it.categoryId }.toSet().size != categories.size) {
                throw CryptoFormatException("browser summary.categories: duplicate category")
            }
            val sites = requireArrayField(fields.getValue("sites"), "browser summary.sites")
                .map(::parseBrowserSummarySite)
            if (sites.map { it.host }.toSet().size != sites.size) {
                throw CryptoFormatException("browser summary.sites: duplicate host")
            }
            val telemetryIncomplete = requireBooleanField(
                fields.getValue("telemetryIncomplete"),
                "browser summary.telemetryIncomplete",
            )
            BrowserSummary(timeZone, receivedDay, metric, approximate, categories, sites, telemetryIncomplete)
        }
    }

    private fun parseBrowserSummaryCategory(value: JsonValue): BrowserCategoryCount {
        val fields = requireExactObject(value, BROWSER_SUMMARY_CATEGORY_KEYS, "browser summary category")
        val categoryId = requireEnum(
            fields.getValue("categoryId"),
            BROWSER_SUMMARY_CATEGORIES,
            "browser summary category.categoryId",
        )
        val count = requireNonNegativeInt(fields.getValue("count"), "browser summary category.count")
        return BrowserCategoryCount(categoryId, count)
    }

    private fun parseBrowserSummarySite(value: JsonValue): BrowserSummarySite {
        val fields = requireExactObject(value, BROWSER_SUMMARY_SITE_KEYS, "browser summary site")
        val host = requireStringField(fields.getValue("host"), "browser summary site.host")
        if (!isSummaryHost(host)) throw CryptoFormatException("browser summary site.host: invalid")
        val count = requireNonNegativeInt(fields.getValue("count"), "browser summary site.count")
        val lastReceivedAtMs = requireNonNegativeInt(
            fields.getValue("lastReceivedAtMs"),
            "browser summary site.lastReceivedAtMs",
        )
        return BrowserSummarySite(host, count, lastReceivedAtMs)
    }

    /** The summary site-host contract (extension compiler `ruleCompiler.ts` validateDomain):
     *  the server only echoes hosts that passed it. */
    private fun isSummaryHost(host: String): Boolean {
        if (host.isEmpty() || host.length > 253) return false
        val labels = host.split('.')
        if (labels.size < 2) return false
        if (labels.any { !HOST_LABEL_RE.matches(it) }) return false
        return labels.any { !NUMERIC_LABEL_RE.matches(it) }
    }

    private data class RawResponse(val status: Int, val body: String, val retryAfter: String?)

    private suspend fun send(
        method: String,
        path: String,
        token: BrowserAuthToken? = null,
        pairingCapability: String? = null,
        requestId: String,
        requestBody: JsonValue? = null,
    ): RawResponse = withContext(Dispatchers.IO) {
        val payload = requestBody?.let { body ->
            try {
                Jcs.canonicalize(body).toByteArray(Charsets.UTF_8)
            } catch (e: CryptoFormatException) {
                throw BrowserApiException("INVALID_REQUEST", null, false)
            }
        }
        val connection = try {
            openConnection(URL(baseUrl + path))
        } catch (e: IOException) {
            throw BrowserApiException("NETWORK_FAILURE", null, true)
        }
        try {
            connection.requestMethod = method
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("X-MX-Request-ID", requestId)
            if (token != null) connection.setRequestProperty("Authorization", "Bearer ${token.idToken}")
            if (pairingCapability != null) {
                connection.setRequestProperty("X-MX-Pairing-Capability", pairingCapability)
            }
            if (payload != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(payload.size)
                connection.outputStream.use { it.write(payload) }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val mediaType = connection.contentType?.substringBefore(';')?.trim()?.lowercase()
            if (mediaType != "application/json") throw BrowserApiException("INVALID_RESPONSE", status, false)
            RawResponse(status, text, connection.getHeaderField("Retry-After"))
        } catch (e: SocketTimeoutException) {
            throw BrowserApiException("TIMEOUT", null, true)
        } catch (e: IOException) {
            throw BrowserApiException("NETWORK_FAILURE", null, true)
        } finally {
            connection.disconnect()
        }
    }

    private fun parseSessionSnapshot(
        value: JsonValue,
        expectedSessionId: String,
        expectedRequestId: String,
    ): PairingSessionSnapshot {
        val fields = requireExactObject(value, SESSION_KEYS, "pairing session")
        val sessionId = requireStringField(fields.getValue("sessionId"), "pairing session.sessionId")
        if (sessionId != expectedSessionId) throw CryptoFormatException("pairing session: sessionId mismatch")
        val state = requireEnum(fields.getValue("state"), POLL_STATES, "pairing session.state")
        val deviceId = requireUuid(fields.getValue("deviceId"), "pairing session.deviceId")
        val expiresAtServerMs = requireNonNegativeInt(
            fields.getValue("expiresAtServerMs"),
            "pairing session.expiresAtServerMs",
        )
        val serverTimeMs = requireNonNegativeInt(fields.getValue("serverTimeMs"), "pairing session.serverTimeMs")
        val proof = parseTimeProof(fields.getValue("serverTimeProof"), deviceId, expectedRequestId, serverTimeMs)
        val approvedValues = listOf(
            fields.getValue("androidPolicyKeyId"),
            fields.getValue("androidPolicyPublicKey"),
            fields.getValue("policyEpoch"),
            fields.getValue("initialPolicyRevision"),
            fields.getValue("initialPolicyDigest"),
            fields.getValue("sasTranscript"),
            fields.getValue("initialPolicyEnvelope"),
        )
        val present = approvedValues.count { it !is JsonValue.Null }
        if (present != 0 && present != approvedValues.size) {
            throw CryptoFormatException("pairing session: partial approved fields")
        }
        // The server exposes the seven approved fields iff the stored session was approved,
        // which includes a stored-approved session now reported as `expired`.
        if (state == "approved" || state == "completed") {
            if (present == 0) throw CryptoFormatException("pairing session: approved fields missing")
        } else if (state == "waiting_for_android" || state == "cancelled") {
            if (present != 0) throw CryptoFormatException("pairing session: unexpected approved fields")
        }
        if (present == 0) {
            return PairingSessionSnapshot(
                sessionId = sessionId, state = state, deviceId = deviceId,
                expiresAtServerMs = expiresAtServerMs, androidPolicyKeyId = null,
                androidPolicyPublicKey = null, policyEpoch = null, initialPolicyRevision = null,
                initialPolicyDigest = null, sasTranscript = null, initialPolicyEnvelope = null,
                serverTimeMs = serverTimeMs, serverTimeProof = proof,
            )
        }
        val keyId = requireKeyId(fields.getValue("androidPolicyKeyId"), "pairing session.androidPolicyKeyId")
        val publicKey = requireUncompressedPointBase64Url(
            requireStringField(fields.getValue("androidPolicyPublicKey"), "pairing session.androidPolicyPublicKey"),
            "pairing session.androidPolicyPublicKey",
        )
        val policyEpoch = requireUuid(fields.getValue("policyEpoch"), "pairing session.policyEpoch")
        val revision = requireStringField(
            fields.getValue("initialPolicyRevision"),
            "pairing session.initialPolicyRevision",
        )
        Hkdf.parseRevision(revision)
        val digest = requireStringField(fields.getValue("initialPolicyDigest"), "pairing session.initialPolicyDigest")
        if (!SHA256_RE.matches(digest)) throw CryptoFormatException("pairing session.initialPolicyDigest: invalid")
        val transcript = SasTranscript.fromJson(fields.getValue("sasTranscript"))
        if (transcript.sessionId != sessionId || transcript.deviceId != deviceId ||
            transcript.androidPolicyKeyId != keyId || transcript.androidPolicyPublicKey != publicKey ||
            transcript.policyEpoch != policyEpoch || transcript.initialPolicyRevision != revision ||
            transcript.initialPolicyDigest != digest
        ) {
            throw CryptoFormatException("pairing session: transcript mismatch")
        }
        val envelope = parseEnvelope(fields.getValue("initialPolicyEnvelope"))
        return PairingSessionSnapshot(
            sessionId = sessionId, state = state, deviceId = deviceId,
            expiresAtServerMs = expiresAtServerMs, androidPolicyKeyId = keyId,
            androidPolicyPublicKey = publicKey, policyEpoch = policyEpoch,
            initialPolicyRevision = revision, initialPolicyDigest = digest,
            sasTranscript = transcript, initialPolicyEnvelope = envelope,
            serverTimeMs = serverTimeMs, serverTimeProof = proof,
        )
    }

    private fun parseEnvelope(value: JsonValue): JsonValue.Obj {
        val fields = requireExactObject(value, listOf("header", "ciphertext"), "initialPolicyEnvelope")
        val headerValue = fields.getValue("header")
        EnvelopeHeader.fromJson(headerValue)
        val headerFields = (headerValue as JsonValue.Obj).value
        requireUuid(headerFields.getValue("deviceId"), "header.deviceId")
        requireUuid(headerFields.getValue("policyEpoch"), "header.policyEpoch")
        requireKeyId(headerFields.getValue("androidPolicyKeyId"), "header.androidPolicyKeyId")
        val ciphertext = requireStringField(fields.getValue("ciphertext"), "initialPolicyEnvelope.ciphertext")
        if (Base64Url.decode(ciphertext).size < 16) {
            throw CryptoFormatException("initialPolicyEnvelope.ciphertext: too short")
        }
        return JsonValue.Obj(
            linkedMapOf(
                "header" to fields.getValue("header"),
                "ciphertext" to fields.getValue("ciphertext"),
            )
        )
    }

    private fun parseTimeProof(
        value: JsonValue,
        expectedDeviceId: String,
        expectedRequestId: String,
        expectedServerTimeMs: Long,
    ): ServerTimeProof {
        val fields = requireExactObject(value, TIME_PROOF_KEYS, "serverTimeProof")
        val protocol = requireStringField(fields.getValue("protocol"), "serverTimeProof.protocol")
        if (protocol != TIME_PROOF_PROTOCOL) throw CryptoFormatException("serverTimeProof: unexpected protocol")
        val deviceId = requireStringField(fields.getValue("deviceId"), "serverTimeProof.deviceId")
        if (deviceId != expectedDeviceId) throw CryptoFormatException("serverTimeProof: deviceId mismatch")
        val requestId = requireStringField(fields.getValue("requestId"), "serverTimeProof.requestId")
        if (requestId != expectedRequestId) throw CryptoFormatException("serverTimeProof: requestId mismatch")
        val serverTimeMs = requireNonNegativeInt(fields.getValue("serverTimeMs"), "serverTimeProof.serverTimeMs")
        if (serverTimeMs != expectedServerTimeMs) throw CryptoFormatException("serverTimeProof: serverTimeMs mismatch")
        val controlKeyId = requireStringField(fields.getValue("controlKeyId"), "serverTimeProof.controlKeyId")
        if (!KEY_ID_RE.matches(controlKeyId)) throw CryptoFormatException("serverTimeProof.controlKeyId: invalid")
        val signature = requireStringField(fields.getValue("signature"), "serverTimeProof.signature")
        if (Base64Url.decode(signature).size != 64) throw CryptoFormatException("serverTimeProof.signature: invalid")
        return ServerTimeProof(protocol, deviceId, requestId, serverTimeMs, controlKeyId, signature)
    }

    private fun parseDeviceItem(value: JsonValue): BrowserDeviceItem {
        val fields = requireExactObject(value, DEVICE_ITEM_KEYS, "device list item")
        return BrowserDeviceItem(
            deviceId = requireUuid(fields.getValue("deviceId"), "device.deviceId"),
            browserFamily = requireEnum(fields.getValue("browserFamily"), BROWSER_FAMILIES, "device.browserFamily"),
            browserLabel = requireBoundedString(fields.getValue("browserLabel"), "device.browserLabel", 80),
            browserVersion = optionalString(fields.getValue("browserVersion"), "device.browserVersion", 64),
            createdAtServerMs = requireNonNegativeInt(fields.getValue("createdAtServerMs"), "device.createdAtServerMs"),
            lastSeenAtServerMs = optionalNonNegativeInt(fields.getValue("lastSeenAtServerMs"), "device.lastSeenAtServerMs"),
            presence = requireEnum(fields.getValue("presence"), PRESENCES, "device.presence"),
            policyFreshness = requireEnum(fields.getValue("policyFreshness"), POLICY_FRESHNESS, "device.policyFreshness"),
            deviceStatus = requireEnum(fields.getValue("deviceStatus"), DEVICE_STATUSES, "device.deviceStatus"),
            policyEpoch = requireUuid(fields.getValue("policyEpoch"), "device.policyEpoch"),
            activePolicyRevision = optionalUint64(fields.getValue("activePolicyRevision"), "device.activePolicyRevision"),
            acknowledgedPolicyRevision = optionalUint64(
                fields.getValue("acknowledgedPolicyRevision"),
                "device.acknowledgedPolicyRevision",
            ),
            activeDatasetVersion = optionalUint64(fields.getValue("activeDatasetVersion"), "device.activeDatasetVersion"),
            acknowledgedDatasetVersion = optionalUint64(
                fields.getValue("acknowledgedDatasetVersion"),
                "device.acknowledgedDatasetVersion",
            ),
            hostAccess = requireEnum(fields.getValue("hostAccess"), HOST_ACCESS_VALUES, "device.hostAccess"),
            enforcement = requireEnum(fields.getValue("enforcement"), ENFORCEMENT_VALUES, "device.enforcement"),
            pendingUnpairRequestId = optionalUuid(
                fields.getValue("pendingUnpairRequestId"),
                "device.pendingUnpairRequestId",
            ),
            uninstallSignalReceivedAtServerMs = optionalNonNegativeInt(
                fields.getValue("uninstallSignalReceivedAtServerMs"),
                "device.uninstallSignalReceivedAtServerMs",
            ),
        )
    }

    private inline fun <T> parseSuccess(response: RawResponse, parse: (JsonValue) -> T): T {
        if (response.status !in 200..299) throw errorFrom(response)
        val value = try {
            Json.parse(response.body)
        } catch (e: CryptoFormatException) {
            throw BrowserApiException("INVALID_RESPONSE", response.status, false)
        }
        return try {
            parse(value)
        } catch (e: CryptoFormatException) {
            throw BrowserApiException("INVALID_RESPONSE", response.status, false)
        }
    }

    private fun errorFrom(response: RawResponse): BrowserApiException {
        val fallback = BrowserApiException("INVALID_RESPONSE", response.status, false)
        val value = try {
            Json.parse(response.body)
        } catch (e: CryptoFormatException) {
            return fallback
        }
        return try {
            val outer = requireExactObject(value, listOf("error"), "errorResponse")
            val error = requireExactObject(outer.getValue("error"), ERROR_KEYS, "errorResponse.error")
            val code = requireStringField(error.getValue("code"), "errorResponse.code")
            if (!ERROR_CODE_RE.matches(code)) return fallback
            val message = requireStringField(error.getValue("message"), "errorResponse.message")
            if (message.length > ERROR_MESSAGE_MAX) return fallback
            val retryable = requireBooleanField(error.getValue("retryable"), "errorResponse.retryable")
            if (retryable != (response.status == 429 || response.status == 503)) return fallback
            val correlationId = requireStringField(error.getValue("correlationId"), "errorResponse.correlationId")
            if (!UUID_RE.matches(correlationId)) return fallback
            BrowserApiException(code, response.status, retryable, parseRetryAfter(response.retryAfter))
        } catch (e: CryptoFormatException) {
            fallback
        }
    }

    companion object {
        const val DEFAULT_BASE_URL = "https://myexodus-53804.web.app"
        const val DEFAULT_TIMEOUT_MS = 10_000
        private const val ERROR_MESSAGE_MAX = 300
        private val ERROR_CODE_RE = Regex("^[A-Z][A-Z0-9_]{2,63}$")
        private val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        private val KEY_ID_RE = Regex("^[A-Za-z0-9_-]{8,64}$")
        private val SHA256_RE = Regex("^[0-9a-f]{64}$")
        private val RECEIVED_DAY_RE = Regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
        private const val BROWSER_SUMMARY_METRIC = "reported_block_page_displays"
        private val BROWSER_SUMMARY_CATEGORIES = setOf("adult", "gambling", "social", "personal_rule")
        private val RETRY_AFTER_RE = Regex("^[0-9]{1,6}$")
        private const val TIME_PROOF_PROTOCOL = "myexodus-browser-time-v1"
        private val BROWSER_FAMILIES = setOf("chromium", "firefox")
        private val PRESENCES = setOf("active_recently_seen", "not_recently_connected")
        private val POLICY_FRESHNESS = setOf("current", "stale")
        private val DEVICE_STATUSES = setOf("paired", "revoked")
        private val HOST_ACCESS_VALUES = setOf("all_sites", "restricted", "missing", "unknown")
        private val ENFORCEMENT_VALUES = setOf("active", "partial", "unavailable", "unknown")
        private val POLL_STATES = setOf("waiting_for_android", "approved", "completed", "expired", "cancelled")
        private val REGISTER_STATUSES = setOf("registered", "already_registered")
        private val REGISTER_RESPONSE_KEYS = listOf("keyId", "policyEpoch", "status", "registeredAtServerMs")
        private val APPROVE_RESPONSE_KEYS = listOf("sessionId", "state", "deviceId", "approvedAtServerMs")
        private val REVOKE_RESPONSE_KEYS = listOf(
            "deviceId", "deviceStatus", "receiptId", "revokedAtServerMs", "alreadyRevoked",
        )
        private val UNPAIR_APPROVE_KEYS = listOf(
            "deviceId", "unpairRequestId", "decision", "deviceStatus", "receiptId", "alreadyRevoked",
        )
        private val UNPAIR_DENY_KEYS = listOf(
            "deviceId", "unpairRequestId", "decision", "deviceStatus", "receiptId",
        )
        private val POLICY_PUBLISH_RESPONSE_KEYS = listOf(
            "deviceId", "policyEpoch", "policyRevision", "envelopeStored", "requestId",
        )
        private val BROWSER_SUMMARY_KEYS = listOf(
            "timeZone", "receivedDay", "metric", "approximate", "categories", "sites",
            "telemetryIncomplete",
        )
        private val BROWSER_SUMMARY_CATEGORY_KEYS = listOf("categoryId", "count")
        private val BROWSER_SUMMARY_SITE_KEYS = listOf("host", "count", "lastReceivedAtMs")
        private val HOST_LABEL_RE = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
        private val NUMERIC_LABEL_RE = Regex("^[0-9]+$")
        private val ERROR_KEYS = listOf("code", "message", "retryable", "correlationId")
        private val TIME_PROOF_KEYS = listOf(
            "protocol", "deviceId", "requestId", "serverTimeMs", "controlKeyId", "signature",
        )
        private val SESSION_KEYS = listOf(
            "sessionId", "state", "deviceId", "expiresAtServerMs", "androidPolicyKeyId",
            "androidPolicyPublicKey", "policyEpoch", "initialPolicyRevision", "initialPolicyDigest",
            "sasTranscript", "initialPolicyEnvelope", "serverTimeMs", "serverTimeProof",
        )
        private val DEVICE_ITEM_KEYS = listOf(
            "deviceId", "browserFamily", "browserLabel", "browserVersion", "createdAtServerMs",
            "lastSeenAtServerMs", "presence", "policyFreshness", "deviceStatus", "policyEpoch",
            "activePolicyRevision", "acknowledgedPolicyRevision", "activeDatasetVersion",
            "acknowledgedDatasetVersion", "hostAccess", "enforcement", "pendingUnpairRequestId",
            "uninstallSignalReceivedAtServerMs",
        )

        private fun parseRetryAfter(header: String?): Long? {
            val text = header?.trim() ?: return null
            if (!RETRY_AFTER_RE.matches(text)) return null
            val value = text.toLongOrNull() ?: return null
            return if (value > 0) value else null
        }

        private fun requireEnum(value: JsonValue, allowed: Set<String>, what: String): String {
            val text = requireStringField(value, what)
            if (text !in allowed) throw CryptoFormatException("$what: unexpected value")
            return text
        }

        private fun requireBoundedString(value: JsonValue, what: String, maxLength: Int): String {
            val text = requireStringField(value, what)
            if (text.length > maxLength) throw CryptoFormatException("$what: too long")
            return text
        }

        private fun requireUuid(value: JsonValue, what: String): String {
            val text = requireStringField(value, what)
            if (!UUID_RE.matches(text)) throw CryptoFormatException("$what: expected lowercase UUID")
            return text
        }

        private fun requireKeyId(value: JsonValue, what: String): String {
            val text = requireStringField(value, what)
            if (!KEY_ID_RE.matches(text)) throw CryptoFormatException("$what: invalid key id")
            return text
        }

        private fun requireNonNegativeInt(value: JsonValue, what: String): Long {
            val number = (value as? JsonValue.Num)?.value
                ?: throw CryptoFormatException("$what: expected non-negative integer")
            if (number < 0) throw CryptoFormatException("$what: expected non-negative integer")
            return number
        }

        private fun optionalString(value: JsonValue, what: String, maxLength: Int = Int.MAX_VALUE): String? =
            when (value) {
                is JsonValue.Null -> null
                else -> requireBoundedString(value, what, maxLength)
            }

        private fun optionalUuid(value: JsonValue, what: String): String? =
            when (value) {
                is JsonValue.Null -> null
                else -> requireUuid(value, what)
            }

        private fun optionalNonNegativeInt(value: JsonValue, what: String): Long? =
            when (value) {
                is JsonValue.Null -> null
                else -> requireNonNegativeInt(value, what)
            }

        private fun optionalUint64(value: JsonValue, what: String): String? =
            when (value) {
                is JsonValue.Null -> null
                else -> {
                    val text = requireStringField(value, what)
                    Hkdf.parseRevision(text)
                    text
                }
            }
    }
}
