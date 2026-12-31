package com.example.myexodus.browser.api

import com.example.myexodus.browser.crypto.Base64Url
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.SasTranscript
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserApiClientTest {

    private var lastUrl: URL? = null

    private fun client(connection: HttpURLConnection): BrowserApiClient = BrowserApiClient(
        baseUrl = "https://api.test",
        openConnection = { url ->
            lastUrl = url
            connection
        },
    )

    private fun clientFailingOpen(error: IOException): BrowserApiClient = BrowserApiClient(
        baseUrl = "https://api.test",
        openConnection = { throw error },
    )

    @Test
    fun registerPolicyKeySendsTheExactJcsBodyAuthHeadersAndParsesTheEcho() = runTest {
        val proofSignature = Base64Url.encode(ByteArray(64) { 7 })
        val request = PolicyKeyRegistrationRequest(
            keyId = KEY_ID,
            policyEpoch = EPOCH,
            algorithm = "ES256-P256",
            publicKey = ANDROID_POINT,
            proofSignature = proofSignature,
            requestId = REQUEST_ID,
        )
        val connection = FakeConnection(
            status = 200,
            body = json(
                obj(
                    "keyId" to JsonValue.Str(KEY_ID),
                    "policyEpoch" to JsonValue.Str(EPOCH),
                    "status" to JsonValue.Str("registered"),
                    "registeredAtServerMs" to JsonValue.Num(NOW + 500),
                ),
            ),
        )
        val result = client(connection).registerPolicyKey(BrowserAuthToken(UID, "id-token"), request)

        assertEquals(PolicyKeyRegistrationResult(KEY_ID, EPOCH, "registered", NOW + 500), result)
        assertEquals("https://api.test/api/v1/android/browser-policy-key", lastUrl.toString())
        assertEquals("POST", connection.sentMethod)
        assertEquals("application/json", connection.sentHeaders["Accept"])
        assertEquals("application/json", connection.sentHeaders["Content-Type"])
        assertEquals("Bearer id-token", connection.sentHeaders["Authorization"])
        assertEquals(REQUEST_ID, connection.sentHeaders["X-MX-Request-ID"])
        assertNull(connection.sentHeaders["X-MX-Pairing-Capability"])
        assertEquals(
            "{\"algorithm\":\"ES256-P256\",\"keyId\":\"$KEY_ID\",\"policyEpoch\":\"$EPOCH\"," +
                "\"proofSignature\":\"$proofSignature\",\"publicKey\":\"$ANDROID_POINT\"," +
                "\"requestId\":\"$REQUEST_ID\"}",
            String(connection.sentBody.toByteArray(), Charsets.UTF_8),
        )
        assertTrue(connection.disconnected)
    }

    @Test
    fun registerPolicyKeyRejectsEchoMismatchUnknownFieldsAndUnknownStatus() = runTest {
        val token = BrowserAuthToken(UID, "id-token")
        val request = PolicyKeyRegistrationRequest(KEY_ID, EPOCH, "ES256-P256", ANDROID_POINT, "sig", REQUEST_ID)
        fun response(
            keyId: String = KEY_ID,
            policyEpoch: String = EPOCH,
            status: String = "registered",
            extra: Pair<String, JsonValue>? = null,
        ): String {
            val map = linkedMapOf(
                "keyId" to JsonValue.Str(keyId),
                "policyEpoch" to JsonValue.Str(policyEpoch),
                "status" to JsonValue.Str(status),
                "registeredAtServerMs" to JsonValue.Num(NOW),
            )
            extra?.let { map[it.first] = it.second }
            return json(JsonValue.Obj(map))
        }
        suspend fun codeFor(body: String): String? = try {
            client(FakeConnection(status = 200, body = body)).registerPolicyKey(token, request)
            null
        } catch (e: BrowserApiException) {
            e.code
        }

        assertEquals("INVALID_RESPONSE", codeFor(response(keyId = "key-id-9999")))
        assertEquals("INVALID_RESPONSE", codeFor(response(policyEpoch = "11111111-2222-4333-8444-555555555555")))
        assertEquals("INVALID_RESPONSE", codeFor(response(status = "pending")))
        assertEquals("INVALID_RESPONSE", codeFor(response(extra = "note" to JsonValue.Str("x"))))
        assertNull(codeFor(response(status = "already_registered")))
    }

    @Test
    fun errorResponsesMapToTheClosedCodeRetryableAndRetryAfterHeader() = runTest {
        val rateLimited = failureOf(
            client(
                FakeConnection(
                    status = 429,
                    body = errorBody(),
                    headers = mapOf("Retry-After" to "30"),
                ),
            ),
        )
        assertEquals("RATE_LIMITED", rateLimited.code)
        assertEquals(429, rateLimited.httpStatus)
        assertTrue(rateLimited.retryable)
        assertEquals(30L, rateLimited.retryAfterSeconds)

        val badRequest = failureOf(
            client(
                FakeConnection(
                    status = 400,
                    body = errorBody(code = "INVALID_REQUEST", message = "bad body", retryable = false),
                ),
            ),
        )
        assertEquals("INVALID_REQUEST", badRequest.code)
        assertEquals(400, badRequest.httpStatus)
        assertFalse(badRequest.retryable)
        assertNull(badRequest.retryAfterSeconds)

        val unavailable = failureOf(
            client(
                FakeConnection(
                    status = 503,
                    body = errorBody(code = "SERVICE_UNAVAILABLE", retryable = true),
                    headers = mapOf("Retry-After" to "0"),
                ),
            ),
        )
        assertEquals("SERVICE_UNAVAILABLE", unavailable.code)
        assertTrue(unavailable.retryable)
        assertNull(unavailable.retryAfterSeconds)

        val bogusHeader = failureOf(
            client(
                FakeConnection(
                    status = 429,
                    body = errorBody(),
                    headers = mapOf("Retry-After" to "soon"),
                ),
            ),
        )
        assertNull(bogusHeader.retryAfterSeconds)
    }

    @Test
    fun errorResponsesThatBreakTheErrorContractFallBackToInvalidResponse() = runTest {
        // 429 must carry retryable=true; false here is a contract break, not a rate limit.
        val mismatch = failureOf(client(FakeConnection(status = 429, body = errorBody(retryable = false))))
        assertEquals("INVALID_RESPONSE", mismatch.code)
        assertEquals(429, mismatch.httpStatus)
        assertFalse(mismatch.retryable)

        val badCode = failureOf(
            client(FakeConnection(status = 400, body = errorBody(code = "bad code", retryable = false))),
        )
        assertEquals("INVALID_RESPONSE", badCode.code)

        val longMessage = failureOf(
            client(
                FakeConnection(
                    status = 400,
                    body = errorBody(message = "x".repeat(301), retryable = false),
                ),
            ),
        )
        assertEquals("INVALID_RESPONSE", longMessage.code)

        val badCorrelation = failureOf(
            client(
                FakeConnection(
                    status = 400,
                    body = errorBody(correlationId = "not-a-uuid", retryable = false),
                ),
            ),
        )
        assertEquals("INVALID_RESPONSE", badCorrelation.code)

        val extraField = failureOf(
            client(
                FakeConnection(
                    status = 400,
                    body = json(
                        obj(
                            "error" to obj(
                                "code" to JsonValue.Str("INVALID_REQUEST"),
                                "message" to JsonValue.Str("bad"),
                                "retryable" to JsonValue.Bool(false),
                                "correlationId" to JsonValue.Str(ERROR_ID),
                                "trace" to JsonValue.Str("x"),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals("INVALID_RESPONSE", extraField.code)

        val malformed = failureOf(client(FakeConnection(status = 500, body = "{not json")))
        assertEquals("INVALID_RESPONSE", malformed.code)
    }

    @Test
    fun nonJsonContentTypeAndMalformedJsonBecomeInvalidResponse() = runTest {
        val html = failureOf(
            client(FakeConnection(status = 200, body = "<html>ok</html>", contentTypeHeader = "text/html")),
        )
        assertEquals("INVALID_RESPONSE", html.code)
        assertEquals(200, html.httpStatus)

        val malformed = failureOf(client(FakeConnection(status = 200, body = "{not json")))
        assertEquals("INVALID_RESPONSE", malformed.code)

        val withCharset = FakeConnection(
            status = 200,
            body = json(obj("devices" to JsonValue.Arr(emptyList()), "nextCursor" to JsonValue.Null)),
            contentTypeHeader = "application/json; charset=utf-8",
        )
        val list = client(withCharset).listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
        assertTrue(list.devices.isEmpty())
        assertNull(list.nextCursor)
    }

    @Test
    fun networkFailureAndTimeoutAreRetryableClientCodes() = runTest {
        val network = try {
            clientFailingOpen(IOException("dns down")).listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
            error("expected BrowserApiException")
        } catch (e: BrowserApiException) {
            e
        }
        assertEquals("NETWORK_FAILURE", network.code)
        assertNull(network.httpStatus)
        assertTrue(network.retryable)

        val timeout = failureOf(
            client(
                FakeConnection(
                    status = 200,
                    body = "",
                    failOnResponseCode = SocketTimeoutException("slow"),
                ),
            ),
        )
        assertEquals("TIMEOUT", timeout.code)
        assertNull(timeout.httpStatus)
        assertTrue(timeout.retryable)
    }

    @Test
    fun pollPairingSessionParsesAWaitingSnapshotWithPairingCapabilityOnly() = runTest {
        val connection = FakeConnection(status = 200, body = json(snapshotJson()))
        val snapshot = client(connection).pollPairingSession(SESSION_ID, "capability-token", REQUEST_ID)

        assertEquals(SESSION_ID, snapshot.sessionId)
        assertEquals("waiting_for_android", snapshot.state)
        assertEquals(DEVICE_ID, snapshot.deviceId)
        assertEquals(NOW + 300_000, snapshot.expiresAtServerMs)
        assertNull(snapshot.androidPolicyKeyId)
        assertNull(snapshot.androidPolicyPublicKey)
        assertNull(snapshot.policyEpoch)
        assertNull(snapshot.initialPolicyRevision)
        assertNull(snapshot.initialPolicyDigest)
        assertNull(snapshot.sasTranscript)
        assertNull(snapshot.initialPolicyEnvelope)
        assertEquals(NOW, snapshot.serverTimeMs)
        assertEquals("myexodus-browser-time-v1", snapshot.serverTimeProof.protocol)
        assertEquals(DEVICE_ID, snapshot.serverTimeProof.deviceId)
        assertEquals(REQUEST_ID, snapshot.serverTimeProof.requestId)
        assertEquals(NOW, snapshot.serverTimeProof.serverTimeMs)
        assertEquals("control-key-1", snapshot.serverTimeProof.controlKeyId)

        assertEquals("GET", connection.sentMethod)
        assertEquals("https://api.test/api/v1/browser/pairing-sessions/$SESSION_ID", lastUrl.toString())
        assertEquals("capability-token", connection.sentHeaders["X-MX-Pairing-Capability"])
        assertEquals(REQUEST_ID, connection.sentHeaders["X-MX-Request-ID"])
        assertNull(connection.sentHeaders["Authorization"])
        assertNull(connection.sentHeaders["Content-Type"])
        assertTrue(connection.sentBody.size() == 0)
        assertTrue(connection.disconnected)
    }

    @Test
    fun pollPairingSessionParsesAnApprovedSnapshotAndBindsTranscriptToTheSession() = runTest {
        val snapshot = client(FakeConnection(status = 200, body = json(snapshotJson(state = "approved", approved = true))))
            .pollPairingSession(SESSION_ID, "capability-token", REQUEST_ID)

        assertEquals("approved", snapshot.state)
        assertEquals(KEY_ID, snapshot.androidPolicyKeyId)
        assertEquals(ANDROID_POINT, snapshot.androidPolicyPublicKey)
        assertEquals(EPOCH, snapshot.policyEpoch)
        assertEquals("7", snapshot.initialPolicyRevision)
        assertEquals(DIGEST, snapshot.initialPolicyDigest)
        assertEquals(SasTranscript.fromJson(transcriptJson()), snapshot.sasTranscript)
        val envelope = snapshot.initialPolicyEnvelope
        assertTrue(envelope is JsonValue.Obj)
        assertEquals(setOf("header", "ciphertext"), (envelope as JsonValue.Obj).value.keys)

        val expired = client(FakeConnection(status = 200, body = json(snapshotJson(state = "expired", approved = true))))
            .pollPairingSession(SESSION_ID, "capability-token", REQUEST_ID)
        assertEquals("expired", expired.state)
        assertEquals(SasTranscript.fromJson(transcriptJson()), expired.sasTranscript)
    }

    @Test
    fun pollPairingSessionRejectsBrokenApprovedFieldsAndTimeProofBindings() = runTest {
        suspend fun codeFor(body: JsonValue): String? = try {
            client(FakeConnection(status = 200, body = json(body)))
                .pollPairingSession(SESSION_ID, "capability-token", REQUEST_ID)
            null
        } catch (e: BrowserApiException) {
            e.code
        }

        val partial = snapshotJson().value.toMutableMap().also {
            it["androidPolicyKeyId"] = JsonValue.Str(KEY_ID)
        }
        assertEquals("INVALID_RESPONSE", codeFor(JsonValue.Obj(partial)))

        assertEquals(
            "INVALID_RESPONSE",
            codeFor(snapshotJson(state = "waiting_for_android", approved = true)),
        )
        assertEquals("INVALID_RESPONSE", codeFor(snapshotJson(state = "approved", approved = false)))

        assertEquals(
            "INVALID_RESPONSE",
            codeFor(
                snapshotJson(
                    state = "approved",
                    approved = true,
                    transcript = transcriptJson(deviceId = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70"),
                ),
            ),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(
                snapshotJson(
                    state = "approved",
                    approved = true,
                    transcript = transcriptJson(keyId = "key-id-9999"),
                ),
            ),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(
                snapshotJson(
                    state = "approved",
                    approved = true,
                    envelope = envelopeJson(keyId = "short"),
                ),
            ),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(
                snapshotJson(
                    state = "approved",
                    approved = true,
                    envelope = envelopeJson(ciphertext = Base64Url.encode(ByteArray(8))),
                ),
            ),
        )

        assertEquals("INVALID_RESPONSE", codeFor(snapshotJson(sessionId = "other-session")))
        assertEquals("INVALID_RESPONSE", codeFor(snapshotJson(proofRequestId = "other-request")))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(snapshotJson(proofDeviceId = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70")),
        )
        assertEquals("INVALID_RESPONSE", codeFor(snapshotJson(proofServerTimeMs = NOW + 1)))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(snapshotJson(proofProtocol = "myexodus-browser-time-v2")),
        )
        assertEquals("INVALID_RESPONSE", codeFor(snapshotJson(proofKeyId = "short")))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(snapshotJson(proofSignature = Base64Url.encode(ByteArray(63)))),
        )
        assertEquals("INVALID_RESPONSE", codeFor(snapshotJson(state = "pending")))
        val extra = snapshotJson().value.toMutableMap().also { it["note"] = JsonValue.Str("x") }
        assertEquals("INVALID_RESPONSE", codeFor(JsonValue.Obj(extra)))
    }

    @Test
    fun listDevicesEncodesTheCursorAndParsesTheEighteenKeyItem() = runTest {
        val connection = FakeConnection(
            status = 200,
            body = json(
                obj(
                    "devices" to JsonValue.Arr(listOf(deviceItemJson())),
                    "nextCursor" to JsonValue.Str("next-c"),
                ),
            ),
        )
        val list = client(connection).listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID, "a b+c")
        assertEquals(listOf(expectedDevice()), list.devices)
        assertEquals("next-c", list.nextCursor)
        assertEquals("GET", connection.sentMethod)
        assertEquals("/api/v1/android/browser-devices", lastUrl!!.path)
        assertEquals("cursor=a+b%2Bc", lastUrl!!.query)
        assertEquals("Bearer id-token", connection.sentHeaders["Authorization"])
        assertEquals(REQUEST_ID, connection.sentHeaders["X-MX-Request-ID"])
        assertNull(connection.sentHeaders["Content-Type"])

        val noCursor = FakeConnection(
            status = 200,
            body = json(obj("devices" to JsonValue.Arr(emptyList()), "nextCursor" to JsonValue.Null)),
        )
        val first = client(noCursor).listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
        assertTrue(first.devices.isEmpty())
        assertNull(first.nextCursor)
        assertEquals("/api/v1/android/browser-devices", lastUrl!!.path)
        assertNull(lastUrl!!.query)
    }

    @Test
    fun listDevicesRejectsUnknownMissingOrOutOfEnumDeviceFields() = runTest {
        suspend fun codeFor(item: JsonValue.Obj, topLevelExtra: Pair<String, JsonValue>? = null): String? {
            val map = linkedMapOf<String, JsonValue>(
                "devices" to JsonValue.Arr(listOf(item)),
                "nextCursor" to JsonValue.Null,
            )
            topLevelExtra?.let { map[it.first] = it.second }
            return try {
                client(FakeConnection(status = 200, body = json(JsonValue.Obj(map))))
                    .listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
                null
            } catch (e: BrowserApiException) {
                e.code
            }
        }
        fun mutated(key: String, value: JsonValue): JsonValue.Obj =
            JsonValue.Obj(deviceItemJson().value.toMutableMap().also { it[key] = value })
        fun without(key: String): JsonValue.Obj =
            JsonValue.Obj(deviceItemJson().value.toMutableMap().also { it.remove(key) })

        assertEquals("INVALID_RESPONSE", codeFor(mutated("presence", JsonValue.Str("offline"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("policyFreshness", JsonValue.Str("old"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("deviceStatus", JsonValue.Str("pending"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("hostAccess", JsonValue.Str("granted"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("enforcement", JsonValue.Str("on"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("browserFamily", JsonValue.Str("safari"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("deviceId", JsonValue.Str(DEVICE_ID.uppercase()))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("activePolicyRevision", JsonValue.Str("rev3"))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("browserVersion", JsonValue.Str("x".repeat(65)))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("browserLabel", JsonValue.Str("x".repeat(81)))))
        assertEquals("INVALID_RESPONSE", codeFor(mutated("pendingUnpairRequestId", JsonValue.Str("not-a-uuid"))))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(mutated("uninstallSignalReceivedAtServerMs", JsonValue.Str("yesterday"))),
        )
        assertEquals("INVALID_RESPONSE", codeFor(mutated("extra", JsonValue.Str("x"))))
        assertEquals("INVALID_RESPONSE", codeFor(without("uninstallSignalReceivedAtServerMs")))
        assertEquals("INVALID_RESPONSE", codeFor(deviceItemJson(), "note" to JsonValue.Str("x")))
    }

    @Test
    fun revokeDevicePostsTheJcsBodyAndRequiresTheRevokedEcho() = runTest {
        val token = BrowserAuthToken(UID, "id-token")
        val request = RevokeDeviceRequest(REQUEST_ID, "android_revoked")
        fun response(
            deviceId: String = DEVICE_ID,
            status: String = "revoked",
            receiptId: String = RECEIPT_ID,
            alreadyRevoked: Boolean = false,
            extra: Pair<String, JsonValue>? = null,
        ): String {
            val map = linkedMapOf(
                "deviceId" to JsonValue.Str(deviceId),
                "deviceStatus" to JsonValue.Str(status),
                "receiptId" to JsonValue.Str(receiptId),
                "revokedAtServerMs" to JsonValue.Num(NOW),
                "alreadyRevoked" to JsonValue.Bool(alreadyRevoked),
            )
            extra?.let { map[it.first] = it.second }
            return json(JsonValue.Obj(map))
        }

        val connection = FakeConnection(status = 200, body = response(alreadyRevoked = true))
        val result = client(connection).revokeDevice(token, DEVICE_ID, request)
        assertEquals(RevokeDeviceResult(DEVICE_ID, "revoked", RECEIPT_ID, NOW, true), result)
        assertEquals("POST", connection.sentMethod)
        assertEquals("https://api.test/api/v1/android/browser-devices/$DEVICE_ID/revoke", lastUrl.toString())
        assertEquals("Bearer id-token", connection.sentHeaders["Authorization"])
        assertEquals(
            "{\"reasonCode\":\"android_revoked\",\"requestId\":\"$REQUEST_ID\"}",
            String(connection.sentBody.toByteArray(), Charsets.UTF_8),
        )

        suspend fun codeFor(body: String): String? = try {
            client(FakeConnection(status = 200, body = body)).revokeDevice(token, DEVICE_ID, request)
            null
        } catch (e: BrowserApiException) {
            e.code
        }
        assertEquals("INVALID_RESPONSE", codeFor(response(status = "paired")))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(response(deviceId = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70")),
        )
        assertEquals("INVALID_RESPONSE", codeFor(response(receiptId = "not-a-uuid")))
        assertEquals("INVALID_RESPONSE", codeFor(response(extra = "note" to JsonValue.Str("x"))))
    }

    @Test
    fun decideUnpairParsesApproveWithReceiptAndDenyWithNullReceipt() = runTest {
        val token = BrowserAuthToken(UID, "id-token")

        val approveConnection = FakeConnection(
            status = 200,
            body = json(
                obj(
                    "deviceId" to JsonValue.Str(DEVICE_ID),
                    "unpairRequestId" to JsonValue.Str(UNPAIR_ID),
                    "decision" to JsonValue.Str("approve"),
                    "deviceStatus" to JsonValue.Str("revoked"),
                    "receiptId" to JsonValue.Str(RECEIPT_ID),
                    "alreadyRevoked" to JsonValue.Bool(false),
                ),
            ),
        )
        val approved = client(approveConnection).decideUnpair(
            token,
            DEVICE_ID,
            UnpairDecisionRequest(REQUEST_ID, UNPAIR_ID, "approve"),
        )
        assertEquals(
            UnpairDecisionResult(DEVICE_ID, UNPAIR_ID, "approve", "revoked", RECEIPT_ID, false),
            approved,
        )
        assertEquals(
            "https://api.test/api/v1/android/browser-devices/$DEVICE_ID/unpair-decision",
            lastUrl.toString(),
        )
        assertEquals(
            "{\"decision\":\"approve\",\"requestId\":\"$REQUEST_ID\",\"unpairRequestId\":\"$UNPAIR_ID\"}",
            String(approveConnection.sentBody.toByteArray(), Charsets.UTF_8),
        )

        val denyBody = json(
            obj(
                "deviceId" to JsonValue.Str(DEVICE_ID),
                "unpairRequestId" to JsonValue.Str(UNPAIR_ID),
                "decision" to JsonValue.Str("deny"),
                "deviceStatus" to JsonValue.Str("paired"),
                "receiptId" to JsonValue.Null,
            ),
        )
        val denied = client(FakeConnection(status = 200, body = denyBody)).decideUnpair(
            token,
            DEVICE_ID,
            UnpairDecisionRequest(REQUEST_ID, UNPAIR_ID, "deny"),
        )
        assertEquals(UnpairDecisionResult(DEVICE_ID, UNPAIR_ID, "deny", "paired", null, null), denied)

        fun denyResponse(status: String, receiptId: JsonValue): String = json(
            obj(
                "deviceId" to JsonValue.Str(DEVICE_ID),
                "unpairRequestId" to JsonValue.Str(UNPAIR_ID),
                "decision" to JsonValue.Str("deny"),
                "deviceStatus" to JsonValue.Str(status),
                "receiptId" to receiptId,
            ),
        )
        suspend fun denyCodeFor(body: String): String? = try {
            client(FakeConnection(status = 200, body = body)).decideUnpair(
                token,
                DEVICE_ID,
                UnpairDecisionRequest(REQUEST_ID, UNPAIR_ID, "deny"),
            )
            null
        } catch (e: BrowserApiException) {
            e.code
        }
        assertEquals(
            "INVALID_RESPONSE",
            denyCodeFor(denyResponse(status = "paired", receiptId = JsonValue.Str(RECEIPT_ID))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            denyCodeFor(denyResponse(status = "unpaired", receiptId = JsonValue.Null)),
        )

        suspend fun approveCodeFor(status: String): String? = try {
            client(
                FakeConnection(
                    status = 200,
                    body = json(
                        obj(
                            "deviceId" to JsonValue.Str(DEVICE_ID),
                            "unpairRequestId" to JsonValue.Str(UNPAIR_ID),
                            "decision" to JsonValue.Str("approve"),
                            "deviceStatus" to JsonValue.Str(status),
                            "receiptId" to JsonValue.Str(RECEIPT_ID),
                            "alreadyRevoked" to JsonValue.Bool(false),
                        ),
                    ),
                ),
            ).decideUnpair(token, DEVICE_ID, UnpairDecisionRequest(REQUEST_ID, UNPAIR_ID, "approve"))
            null
        } catch (e: BrowserApiException) {
            e.code
        }
        assertEquals("INVALID_RESPONSE", approveCodeFor("paired"))
    }

    @Test
    fun publishDevicePolicyPostsTheJcsBodyAndRequiresTheStoredEcho() = runTest {
        val token = BrowserAuthToken(UID, "id-token")
        val envelope = obj(
            "header" to obj("a" to JsonValue.Str("b")),
            "ciphertext" to JsonValue.Str("xyz"),
        )
        val request = DevicePolicyPublishRequest(
            requestId = REQUEST_ID,
            policyEpoch = EPOCH,
            policyRevision = "2",
            issuedAtUtc = "2023-11-14T22:13:20Z",
            androidPolicyKeyId = KEY_ID,
            envelope = envelope,
        )
        fun response(
            deviceId: String = DEVICE_ID,
            policyEpoch: String = EPOCH,
            policyRevision: String = "2",
            envelopeStored: Boolean = true,
            requestId: String = REQUEST_ID,
            extra: Pair<String, JsonValue>? = null,
        ): String {
            val map = linkedMapOf(
                "deviceId" to JsonValue.Str(deviceId),
                "policyEpoch" to JsonValue.Str(policyEpoch),
                "policyRevision" to JsonValue.Str(policyRevision),
                "envelopeStored" to JsonValue.Bool(envelopeStored),
                "requestId" to JsonValue.Str(requestId),
            )
            extra?.let { map[it.first] = it.second }
            return json(JsonValue.Obj(map))
        }

        val connection = FakeConnection(status = 200, body = response())
        val result = client(connection).publishDevicePolicy(token, DEVICE_ID, request)

        assertEquals(
            DevicePolicyPublishResult(DEVICE_ID, EPOCH, "2", true, REQUEST_ID),
            result,
        )
        assertEquals("POST", connection.sentMethod)
        assertEquals(
            "https://api.test/api/v1/android/browser-devices/$DEVICE_ID/policy",
            lastUrl.toString(),
        )
        assertEquals("Bearer id-token", connection.sentHeaders["Authorization"])
        assertEquals(REQUEST_ID, connection.sentHeaders["X-MX-Request-ID"])
        assertEquals(
            "{\"androidPolicyKeyId\":\"$KEY_ID\"," +
                "\"envelope\":{\"ciphertext\":\"xyz\",\"header\":{\"a\":\"b\"}}," +
                "\"issuedAtUtc\":\"2023-11-14T22:13:20Z\",\"policyEpoch\":\"$EPOCH\"," +
                "\"policyRevision\":\"2\",\"requestId\":\"$REQUEST_ID\"}",
            String(connection.sentBody.toByteArray(), Charsets.UTF_8),
        )
        assertTrue(connection.disconnected)

        suspend fun codeFor(body: String): String? = try {
            client(FakeConnection(status = 200, body = body)).publishDevicePolicy(token, DEVICE_ID, request)
            null
        } catch (e: BrowserApiException) {
            e.code
        }
        assertEquals("INVALID_RESPONSE", codeFor(response(envelopeStored = false)))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(response(deviceId = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70")),
        )
        assertEquals("INVALID_RESPONSE", codeFor(response(policyEpoch = "11111111-2222-4333-8444-555555555555")))
        assertEquals("INVALID_RESPONSE", codeFor(response(policyRevision = "3")))
        assertEquals("INVALID_RESPONSE", codeFor(response(requestId = "33333333-4444-4555-8666-777777777777")))
        assertEquals("INVALID_RESPONSE", codeFor(response(policyRevision = "02")))
        assertEquals("INVALID_RESPONSE", codeFor(response(extra = "note" to JsonValue.Str("x"))))
    }

    @Test
    fun approvePairingSendsTheEnvelopeAndRequiresTheApprovedEcho() = runTest {
        val token = BrowserAuthToken(UID, "id-token")
        val envelope = envelopeJson()
        val request = PairingApprovalRequest(
            deviceId = DEVICE_ID,
            androidPolicyKeyId = KEY_ID,
            androidPolicyPublicKey = ANDROID_POINT,
            policyEpoch = EPOCH,
            sasConfirmed = true,
            initialPolicyEnvelope = envelope,
            initialPolicyDigest = DIGEST,
            requestId = REQUEST_ID,
        )
        val connection = FakeConnection(
            status = 200,
            body = json(
                obj(
                    "sessionId" to JsonValue.Str(SESSION_ID),
                    "state" to JsonValue.Str("approved"),
                    "deviceId" to JsonValue.Str(DEVICE_ID),
                    "approvedAtServerMs" to JsonValue.Num(NOW + 1_000),
                ),
            ),
        )
        val result = client(connection).approvePairing(token, SESSION_ID, request)

        assertEquals(PairingApprovalResult(SESSION_ID, "approved", DEVICE_ID, NOW + 1_000), result)
        assertEquals("POST", connection.sentMethod)
        assertEquals(
            "https://api.test/api/v1/android/browser-pairing-sessions/$SESSION_ID/approve",
            lastUrl.toString(),
        )
        assertEquals("Bearer id-token", connection.sentHeaders["Authorization"])
        assertEquals(REQUEST_ID, connection.sentHeaders["X-MX-Request-ID"])
        val sent = Json.parse(String(connection.sentBody.toByteArray(), Charsets.UTF_8)) as JsonValue.Obj
        assertEquals(
            setOf(
                "deviceId", "androidPolicyKeyId", "androidPolicyPublicKey", "policyEpoch",
                "sasConfirmed", "initialPolicyEnvelope", "initialPolicyDigest", "requestId",
            ),
            sent.value.keys,
        )
        assertEquals(JsonValue.Bool(true), sent.value["sasConfirmed"])
        assertEquals(envelope, sent.value["initialPolicyEnvelope"])
        assertEquals(JsonValue.Str(DIGEST), sent.value["initialPolicyDigest"])
        assertEquals(JsonValue.Str(DEVICE_ID), sent.value["deviceId"])

        fun response(
            state: String = "approved",
            sessionId: String = SESSION_ID,
            deviceId: String = DEVICE_ID,
            extra: Pair<String, JsonValue>? = null,
        ): String {
            val map = linkedMapOf(
                "sessionId" to JsonValue.Str(sessionId),
                "state" to JsonValue.Str(state),
                "deviceId" to JsonValue.Str(deviceId),
                "approvedAtServerMs" to JsonValue.Num(NOW + 1_000),
            )
            extra?.let { map[it.first] = it.second }
            return json(JsonValue.Obj(map))
        }
        suspend fun codeFor(body: String): String? = try {
            client(FakeConnection(status = 200, body = body)).approvePairing(token, SESSION_ID, request)
            null
        } catch (e: BrowserApiException) {
            e.code
        }
        assertEquals("INVALID_RESPONSE", codeFor(response(state = "completed")))
        assertEquals("INVALID_RESPONSE", codeFor(response(sessionId = "other-session")))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(response(deviceId = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70")),
        )
        assertEquals("INVALID_RESPONSE", codeFor(response(extra = "note" to JsonValue.Str("x"))))
    }

    @Test
    fun browserSummaryEncodesThePairIdAndParsesTheCategoryCounts() = runTest {
        val connection = FakeConnection(status = 200, body = json(browserSummaryJson()))
        val result = client(connection).browserSummary(
            BrowserAuthToken(UID, "id-token"),
            REQUEST_ID,
            pairId = "pair a/b",
        )

        assertEquals(expectedBrowserSummary(), result)
        assertEquals(
            "https://api.test/api/v1/partner/browser-summary?pairId=pair+a%2Fb",
            lastUrl.toString(),
        )
        assertEquals("GET", connection.sentMethod)
        assertEquals("application/json", connection.sentHeaders["Accept"])
        assertEquals("Bearer id-token", connection.sentHeaders["Authorization"])
        assertEquals(REQUEST_ID, connection.sentHeaders["X-MX-Request-ID"])
        assertNull(connection.sentHeaders["Content-Type"])
        assertNull(connection.sentHeaders["X-MX-Pairing-Capability"])
        assertEquals(0, connection.sentBody.size())
        assertTrue(connection.disconnected)
    }

    @Test
    fun browserSummaryWithoutPairIdOmitsTheQueryAndCarriesIncompleteTelemetry() = runTest {
        val connection = FakeConnection(status = 200, body = json(browserSummaryJson(incomplete = true)))
        val result = client(connection).browserSummary(BrowserAuthToken(UID, "id-token"), REQUEST_ID)

        assertEquals("https://api.test/api/v1/partner/browser-summary", lastUrl.toString())
        assertTrue(result.telemetryIncomplete)
        assertEquals(expectedBrowserSummary(incomplete = true), result)
    }

    @Test
    fun browserSummaryRejectsWrongMetricNonApproximateUnknownCategoryDuplicateAndStrayFields() = runTest {
        suspend fun codeFor(body: JsonValue): String? = try {
            client(FakeConnection(status = 200, body = json(body)))
                .browserSummary(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
            null
        } catch (e: BrowserApiException) {
            e.code
        }
        fun category(
            categoryId: JsonValue = JsonValue.Str("adult"),
            count: JsonValue = JsonValue.Num(3),
            extra: Pair<String, JsonValue>? = null,
        ): JsonValue.Obj {
            val map = linkedMapOf("categoryId" to categoryId, "count" to count)
            extra?.let { map[it.first] = it.second }
            return JsonValue.Obj(map)
        }
        fun site(
            host: JsonValue = JsonValue.Str("instagram.com"),
            count: JsonValue = JsonValue.Num(1),
            lastReceivedAtMs: JsonValue = JsonValue.Num(1798490000000L),
            extra: Pair<String, JsonValue>? = null,
        ): JsonValue.Obj {
            val map = linkedMapOf(
                "host" to host,
                "count" to count,
                "lastReceivedAtMs" to lastReceivedAtMs,
            )
            extra?.let { map[it.first] = it.second }
            return JsonValue.Obj(map)
        }
        fun summary(
            timeZone: String = "Africa/Nairobi",
            receivedDay: String = "2026-12-28",
            metric: String = "reported_block_page_displays",
            approximate: JsonValue = JsonValue.Bool(true),
            categories: JsonValue = browserCategoriesJson(),
            sites: JsonValue? = JsonValue.Arr(emptyList()),
            telemetryIncomplete: JsonValue = JsonValue.Bool(false),
            extra: Pair<String, JsonValue>? = null,
        ): JsonValue.Obj {
            val map = linkedMapOf(
                "timeZone" to JsonValue.Str(timeZone),
                "receivedDay" to JsonValue.Str(receivedDay),
                "metric" to JsonValue.Str(metric),
                "approximate" to approximate,
                "categories" to categories,
                "telemetryIncomplete" to telemetryIncomplete,
            )
            sites?.let { map["sites"] = it }
            extra?.let { map[it.first] = it.second }
            return JsonValue.Obj(map)
        }

        assertEquals("INVALID_RESPONSE", codeFor(summary(metric = "blocked_requests")))
        assertEquals("INVALID_RESPONSE", codeFor(summary(approximate = JsonValue.Bool(false))))
        assertEquals("INVALID_RESPONSE", codeFor(summary(approximate = JsonValue.Str("true"))))
        assertEquals("INVALID_RESPONSE", codeFor(summary(receivedDay = "28-12-2026")))
        assertEquals("INVALID_RESPONSE", codeFor(summary(timeZone = "")))
        assertEquals("INVALID_RESPONSE", codeFor(summary(extra = "note" to JsonValue.Str("x"))))
        assertEquals("INVALID_RESPONSE", codeFor(summary(telemetryIncomplete = JsonValue.Str("no"))))
        assertEquals("INVALID_RESPONSE", codeFor(summary(categories = JsonValue.Str("adult"))))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(categories = JsonValue.Arr(listOf(category(categoryId = JsonValue.Str("video")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(categories = JsonValue.Arr(listOf(category(count = JsonValue.Num(-1)))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(categories = JsonValue.Arr(listOf(category(count = JsonValue.Str("3")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(categories = JsonValue.Arr(listOf(category(extra = "host" to JsonValue.Str("x")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(
                summary(
                    categories = JsonValue.Arr(
                        listOf(
                            category(categoryId = JsonValue.Str("adult")),
                            category(categoryId = JsonValue.Str("adult")),
                        ),
                    ),
                ),
            ),
        )
        assertNull(codeFor(summary(categories = JsonValue.Arr(emptyList()))))
        assertEquals("INVALID_RESPONSE", codeFor(summary(sites = null)))
        assertEquals("INVALID_RESPONSE", codeFor(summary(sites = JsonValue.Str("instagram.com"))))
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(host = JsonValue.Str("Instagram.com")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(host = JsonValue.Str("localhost")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(host = JsonValue.Str("1.2.3.4")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(host = JsonValue.Str("insta_gram.com")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(count = JsonValue.Num(-1)))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(lastReceivedAtMs = JsonValue.Num(-1)))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(summary(sites = JsonValue.Arr(listOf(site(extra = "url" to JsonValue.Str("x")))))),
        )
        assertEquals(
            "INVALID_RESPONSE",
            codeFor(
                summary(
                    sites = JsonValue.Arr(
                        listOf(
                            site(host = JsonValue.Str("instagram.com")),
                            site(host = JsonValue.Str("instagram.com")),
                        ),
                    ),
                ),
            ),
        )
        assertNull(
            codeFor(
                summary(
                    sites = JsonValue.Arr(
                        listOf(
                            site(
                                host = JsonValue.Str("instagram.com"),
                                count = JsonValue.Num(3),
                                lastReceivedAtMs = JsonValue.Num(1798490000000L),
                            ),
                        ),
                    ),
                ),
            ),
        )
    }

    private fun browserCategoriesJson(): JsonValue.Arr = JsonValue.Arr(
        listOf(
            obj("categoryId" to JsonValue.Str("adult"), "count" to JsonValue.Num(3)),
            obj("categoryId" to JsonValue.Str("gambling"), "count" to JsonValue.Num(0)),
            obj("categoryId" to JsonValue.Str("social"), "count" to JsonValue.Num(2)),
            obj("categoryId" to JsonValue.Str("personal_rule"), "count" to JsonValue.Num(1)),
        ),
    )

    private fun browserSummaryJson(incomplete: Boolean = false): JsonValue.Obj = obj(
        "timeZone" to JsonValue.Str("Africa/Nairobi"),
        "receivedDay" to JsonValue.Str("2026-12-28"),
        "metric" to JsonValue.Str("reported_block_page_displays"),
        "approximate" to JsonValue.Bool(true),
        "categories" to browserCategoriesJson(),
        "sites" to JsonValue.Arr(
            listOf(
                obj(
                    "host" to JsonValue.Str("instagram.com"),
                    "count" to JsonValue.Num(1),
                    "lastReceivedAtMs" to JsonValue.Num(1798490000000L),
                ),
            ),
        ),
        "telemetryIncomplete" to JsonValue.Bool(incomplete),
    )

    private fun expectedBrowserSummary(incomplete: Boolean = false): BrowserSummary = BrowserSummary(
        timeZone = "Africa/Nairobi",
        receivedDay = "2026-12-28",
        metric = "reported_block_page_displays",
        approximate = true,
        categories = listOf(
            BrowserCategoryCount("adult", 3),
            BrowserCategoryCount("gambling", 0),
            BrowserCategoryCount("social", 2),
            BrowserCategoryCount("personal_rule", 1),
        ),
        sites = listOf(BrowserSummarySite("instagram.com", 1, 1798490000000L)),
        telemetryIncomplete = incomplete,
    )

    private suspend fun failureOf(client: BrowserApiClient): BrowserApiException = try {
        client.listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
        error("expected BrowserApiException")
    } catch (e: BrowserApiException) {
        e
    }

    private fun errorBody(
        code: String = "RATE_LIMITED",
        message: String = "Too many requests",
        retryable: Boolean = true,
        correlationId: String = ERROR_ID,
    ): String = json(
        obj(
            "error" to obj(
                "code" to JsonValue.Str(code),
                "message" to JsonValue.Str(message),
                "retryable" to JsonValue.Bool(retryable),
                "correlationId" to JsonValue.Str(correlationId),
            ),
        ),
    )

    private fun transcriptJson(
        sessionId: String = SESSION_ID,
        deviceId: String = DEVICE_ID,
        keyId: String = KEY_ID,
        publicKey: String = ANDROID_POINT,
        epoch: String = EPOCH,
        revision: String = "7",
        digest: String = DIGEST,
    ): JsonValue.Obj = obj(
        "protocol" to JsonValue.Str("myexodus-browser-v1"),
        "sessionId" to JsonValue.Str(sessionId),
        "serverNonce" to JsonValue.Str(SERVER_NONCE),
        "accountUid" to JsonValue.Str(UID),
        "deviceId" to JsonValue.Str(deviceId),
        "browserFamily" to JsonValue.Str("chromium"),
        "browserEcdhPublicKey" to JsonValue.Str(BROWSER_ECDH),
        "browserSigningPublicKey" to JsonValue.Str(BROWSER_SIGNING),
        "androidPolicyKeyId" to JsonValue.Str(keyId),
        "androidPolicyPublicKey" to JsonValue.Str(publicKey),
        "policyEpoch" to JsonValue.Str(epoch),
        "initialPolicyRevision" to JsonValue.Str(revision),
        "initialPolicyDigest" to JsonValue.Str(digest),
    )

    private fun envelopeJson(
        revision: String = "7",
        keyId: String = KEY_ID,
        ciphertext: String = Base64Url.encode(ByteArray(32) { 9 }),
    ): JsonValue.Obj = obj(
        "header" to obj(
            "protocol" to JsonValue.Str("myexodus-browser-v1"),
            "accountUid" to JsonValue.Str(UID),
            "deviceId" to JsonValue.Str(DEVICE_ID),
            "policyEpoch" to JsonValue.Str(EPOCH),
            "revision" to JsonValue.Str(revision),
            "schemaVersion" to JsonValue.Num(1),
            "issuedAtUtc" to JsonValue.Str("2026-12-27T10:00:00Z"),
            "androidPolicyKeyId" to JsonValue.Str(keyId),
            "ephemeralEcdhPublicKey" to JsonValue.Str(ANDROID_POINT),
            "nonce" to JsonValue.Str(Base64Url.encode(ByteArray(12) { 3 })),
        ),
        "ciphertext" to JsonValue.Str(ciphertext),
    )

    private fun snapshotJson(
        sessionId: String = SESSION_ID,
        state: String = "waiting_for_android",
        approved: Boolean = false,
        deviceId: String = DEVICE_ID,
        serverTimeMs: Long = NOW,
        proofRequestId: String = REQUEST_ID,
        proofDeviceId: String = DEVICE_ID,
        proofServerTimeMs: Long = NOW,
        proofProtocol: String = "myexodus-browser-time-v1",
        proofKeyId: String = "control-key-1",
        proofSignature: String = Base64Url.encode(ByteArray(64) { 1 }),
        transcript: JsonValue = transcriptJson(),
        envelope: JsonValue = envelopeJson(),
    ): JsonValue.Obj {
        val map = linkedMapOf<String, JsonValue>(
            "sessionId" to JsonValue.Str(sessionId),
            "state" to JsonValue.Str(state),
            "deviceId" to JsonValue.Str(deviceId),
            "expiresAtServerMs" to JsonValue.Num(NOW + 300_000),
            "androidPolicyKeyId" to JsonValue.Null,
            "androidPolicyPublicKey" to JsonValue.Null,
            "policyEpoch" to JsonValue.Null,
            "initialPolicyRevision" to JsonValue.Null,
            "initialPolicyDigest" to JsonValue.Null,
            "sasTranscript" to JsonValue.Null,
            "initialPolicyEnvelope" to JsonValue.Null,
            "serverTimeMs" to JsonValue.Num(serverTimeMs),
            "serverTimeProof" to obj(
                "protocol" to JsonValue.Str(proofProtocol),
                "deviceId" to JsonValue.Str(proofDeviceId),
                "requestId" to JsonValue.Str(proofRequestId),
                "serverTimeMs" to JsonValue.Num(proofServerTimeMs),
                "controlKeyId" to JsonValue.Str(proofKeyId),
                "signature" to JsonValue.Str(proofSignature),
            ),
        )
        if (approved) {
            map["androidPolicyKeyId"] = JsonValue.Str(KEY_ID)
            map["androidPolicyPublicKey"] = JsonValue.Str(ANDROID_POINT)
            map["policyEpoch"] = JsonValue.Str(EPOCH)
            map["initialPolicyRevision"] = JsonValue.Str("7")
            map["initialPolicyDigest"] = JsonValue.Str(DIGEST)
            map["sasTranscript"] = transcript
            map["initialPolicyEnvelope"] = envelope
        }
        return JsonValue.Obj(map)
    }

    private fun deviceItemJson(): JsonValue.Obj = obj(
        "deviceId" to JsonValue.Str(DEVICE_ID),
        "browserFamily" to JsonValue.Str("chromium"),
        "browserLabel" to JsonValue.Str("Chrome on MacBook"),
        "browserVersion" to JsonValue.Str("150.0.7871.125"),
        "createdAtServerMs" to JsonValue.Num(NOW - 86_400_000),
        "lastSeenAtServerMs" to JsonValue.Num(NOW - 60_000),
        "presence" to JsonValue.Str("active_recently_seen"),
        "policyFreshness" to JsonValue.Str("current"),
        "deviceStatus" to JsonValue.Str("paired"),
        "policyEpoch" to JsonValue.Str(EPOCH),
        "activePolicyRevision" to JsonValue.Str("3"),
        "acknowledgedPolicyRevision" to JsonValue.Str("3"),
        "activeDatasetVersion" to JsonValue.Str("5"),
        "acknowledgedDatasetVersion" to JsonValue.Null,
        "hostAccess" to JsonValue.Str("all_sites"),
        "enforcement" to JsonValue.Str("active"),
        "pendingUnpairRequestId" to JsonValue.Null,
        "uninstallSignalReceivedAtServerMs" to JsonValue.Null,
    )

    private fun expectedDevice(): BrowserDeviceItem = BrowserDeviceItem(
        deviceId = DEVICE_ID,
        browserFamily = "chromium",
        browserLabel = "Chrome on MacBook",
        browserVersion = "150.0.7871.125",
        createdAtServerMs = NOW - 86_400_000,
        lastSeenAtServerMs = NOW - 60_000,
        presence = "active_recently_seen",
        policyFreshness = "current",
        deviceStatus = "paired",
        policyEpoch = EPOCH,
        activePolicyRevision = "3",
        acknowledgedPolicyRevision = "3",
        activeDatasetVersion = "5",
        acknowledgedDatasetVersion = null,
        hostAccess = "all_sites",
        enforcement = "active",
        pendingUnpairRequestId = null,
        uninstallSignalReceivedAtServerMs = null,
    )

    @Test
    fun networkConnectionRunsOffTheCallingThread() = runTest {
        val caller = Thread.currentThread()
        var connectionThread: Thread? = null
        val connection = FakeConnection(
            status = 200,
            body = json(obj("devices" to JsonValue.Arr(emptyList()), "nextCursor" to JsonValue.Null)),
        )
        val client = BrowserApiClient(
            baseUrl = "https://api.test",
            openConnection = {
                connectionThread = Thread.currentThread()
                connection
            },
        )
        client.listDevices(BrowserAuthToken(UID, "id-token"), REQUEST_ID)
        assertNotNull(connectionThread)
        assertNotSame(caller, connectionThread)
    }

    private fun obj(vararg pairs: Pair<String, JsonValue>): JsonValue.Obj = JsonValue.Obj(linkedMapOf(*pairs))

    private fun json(value: JsonValue): String = Jcs.canonicalize(value)

    private class FakeConnection(
        private val status: Int,
        private val body: String,
        private val contentTypeHeader: String? = "application/json",
        private val headers: Map<String, String> = emptyMap(),
        private val failOnResponseCode: IOException? = null,
    ) : HttpURLConnection(URL("https://myexodus-53804.web.app/")) {
        val sentHeaders = LinkedHashMap<String, String>()
        var sentMethod: String? = null
        val sentBody = ByteArrayOutputStream()
        var disconnected = false

        override fun connect() {}

        override fun disconnect() {
            disconnected = true
        }

        override fun usingProxy(): Boolean = false

        override fun setRequestMethod(method: String) {
            sentMethod = method
        }

        override fun setRequestProperty(key: String, value: String) {
            sentHeaders[key] = value
        }

        override fun getOutputStream(): OutputStream = sentBody

        override fun getResponseCode(): Int {
            failOnResponseCode?.let { throw it }
            return status
        }

        override fun getInputStream(): InputStream = ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))

        override fun getErrorStream(): InputStream? =
            if (status in 200..299) null else ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))

        override fun getContentType(): String? = contentTypeHeader

        override fun getHeaderField(name: String?): String? = headers[name]
    }

    private companion object {
        const val NOW = 1_700_000_000_000L
        const val UID = "uid-vector-account"
        const val DEVICE_ID = "7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e6f"
        const val EPOCH = "c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f"
        const val KEY_ID = "key-id-1234"
        const val SESSION_ID = "mTcWwd6jYwE9e1VT9U1dYbhRuowvdbqg"
        const val SERVER_NONCE = "avJ-J5-aIkylMhCQQFOnSoy6PobEToeSed3QQW8YiP4"
        const val BROWSER_ECDH =
            "BMZn1qyCW27jIasQP47G4RKhj-UWTSJv488gf768L0ajcuAatMXcVydJFSpIPqgExHBpWBBxRzyEqIIxzkYH-Dg"
        const val BROWSER_SIGNING =
            "BHZ7K5hW7zOJubHCudCSAmROhbaNHxkGoy8_Pq5MLGOV-EJ0naDIwiElpuumOWTIgQkuk9xKZNKewJcgz1XPyQU"
        const val ANDROID_POINT =
            "BPavaBmRP7R6G7OSybuisBe2lXu7lf-1twwGb0AgSAWTOsZ0hnBztJqURqg7b3JRXbayqZy0LWlKFvGTukatOgY"
        const val DIGEST = "def0b23da18197e655c614893a91f82683165cc07a9d98217731928f4754c5fe"
        const val REQUEST_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        const val UNPAIR_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"
        const val RECEIPT_ID = "11111111-2222-4333-8444-555555555555"
        const val ERROR_ID = "22222222-3333-4444-8555-666666666666"
    }
}
