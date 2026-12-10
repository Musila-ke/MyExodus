package com.example.myexodus.accountability.delivery

import android.content.Context
import com.example.myexodus.accountability.sync.AppCheckInstaller
import com.example.myexodus.accountability.sync.await
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import kotlinx.coroutines.CancellationException
import java.util.Base64
import java.util.UUID

/**
 * §8.3 client half of device registration/rotation: request a challenge, mint the background
 * signing key attested to it, sign the JCS registration message, and commit the server's
 * registration into [ServiceEventOutbox]. [refresh] re-advertises the recipient-key set under
 * the existing signing key — no new signing authority, so §8.3.1's reauthentication does not
 * apply. Runs only from a foreground drain (App Lock confirmation is a foreground act); never
 * from the background worker.
 */
open class PartnerEventRegistrar(
    private val appContext: Context,
    private val functions: FirebaseFunctions,
    private val keyStore: PartnerEventKeyStore,
    private val outbox: ServiceEventOutbox,
    /** Every pair's session key, newest first; the first is the primary the server advertises. */
    private val recipientPublicKeySpkis: suspend () -> List<ByteArray>,
    private val currentAuth: suspend () -> PartnerAuth?,
    /**
     * Debug builds have no hardware attestation (emulators), so they may register as
     * ACTIVE_UNATTESTED. A release build without a chain is a hard stop.
     */
    private val allowUnattested: Boolean = false,
    private val newRequestId: () -> String = { UUID.randomUUID().toString().replace("-", "") },
) {

    /** §8.3.1's auth seam: uid plus the caller's `auth_time`-within-five-minutes verdict. */
    data class PartnerAuth(val uid: String, val fresh: Boolean)

    sealed interface Outcome {
        data class Registered(val integrityTier: String, val revision: Int) : Outcome
        data object NoAccount : Outcome
        data object AuthNotFresh : Outcome
        /** No paired agreement key to register — registration waits for a pairing. */
        data object NoRecipientKey : Outcome
        data object AttestationRequired : Outcome
        data class Rejected(val reason: String) : Outcome
        data object Retryable : Outcome
    }

    /** Seams the transport tests script through, mirroring [com.example.myexodus.accountability.sync.PairingRegistration]. */
    protected open suspend fun callChallenge(wire: Map<String, Any>): Any? =
        functions.getHttpsCallable("registerDeviceChallenge").call(wire).await().data

    protected open suspend fun callRegister(wire: Map<String, Any>): Any? =
        functions.getHttpsCallable("registerOrRotateDevice").call(wire).await().data

    protected open suspend fun callRefresh(wire: Map<String, Any>): Any? =
        functions.getHttpsCallable("refreshRecipientKeys").call(wire).await().data

    open suspend fun register(installationId: String): Outcome {
        val auth = currentAuth() ?: return Outcome.NoAccount
        if (!auth.fresh) return Outcome.AuthNotFresh
        val recipientSpkis = recipientPublicKeySpkis().filter { it.isNotEmpty() }
        if (recipientSpkis.isEmpty()) return Outcome.NoRecipientKey

        val state = outbox.installationById(installationId)?.registrationState
        val preferRotate = state == InstallationState.REGISTRATION_ACTIVE ||
            state == InstallationState.REGISTRATION_REENROLL_REQUIRED
        val first = attempt(
            installationId, auth.uid, recipientSpkis,
            if (preferRotate) INTENT_ROTATE else INTENT_ENROLL,
        )
        // The server is authoritative on which intent is legal; a local-state drift is
        // recoverable exactly when its precondition names the other intent.
        return when ((first as? Outcome.Rejected)?.reason) {
            "ROTATION_REQUIRED" -> attempt(installationId, auth.uid, recipientSpkis, INTENT_ROTATE)
            "ROTATION_NOT_ENROLLED" -> attempt(installationId, auth.uid, recipientSpkis, INTENT_ENROLL)
            else -> first
        }
    }

    /**
     * Updates only the recipient-key set, signed by the already-registered signing key. The
     * identity being registered does not change, so no fresh `auth_time` or attestation is
     * required — possession of the registered key plus App Check is the proof. Falls back to a
     * full [register] at the server's `REFRESH_NOT_ENROLLED` / `REFRESH_KEY_MISMATCH`.
     */
    open suspend fun refresh(installationId: String): Outcome {
        val auth = currentAuth() ?: return Outcome.NoAccount
        val keyId = runCatching { keyStore.keyId(installationId) }.getOrNull()
            ?: return Outcome.Rejected("REFRESH_NOT_ENROLLED")
        val recipientSpkis = recipientPublicKeySpkis().filter { it.isNotEmpty() }
        if (recipientSpkis.isEmpty()) return Outcome.NoRecipientKey

        val challenge = when (val fetched = fetchChallenge(installationId, INTENT_REFRESH)) {
            is Fetched.Err -> return fetched.outcome
            is Fetched.Ok -> fetched.challenge
        }
        val signature = try {
            keyStore.sign(installationId, registrationMessage(auth.uid, installationId, keyId, challenge.value))
        } catch (_: Exception) {
            return Outcome.Rejected("REFRESH_NOT_ENROLLED")
        }
        val wire = baseWire(installationId, keyId, recipientSpkis, challenge, signature, INTENT_REFRESH)
        val response = try {
            callRefresh(wire)
        } catch (e: CancellationException) {
            throw e
        } catch (e: FirebaseFunctionsException) {
            return classify(e)
        } catch (_: Exception) {
            return Outcome.Retryable
        }
        return commitResponse(response, installationId, keyId)
    }

    private suspend fun attempt(
        installationId: String,
        uid: String,
        recipientSpkis: List<ByteArray>,
        intent: String,
    ): Outcome {
        val challenge = when (val fetched = fetchChallenge(installationId, intent)) {
            is Fetched.Err -> return fetched.outcome
            is Fetched.Ok -> fetched.challenge
        }

        // The attestation challenge is baked in at keygen, so the key is minted only now,
        // with the server's fresh challenge. Replacing any prior key is deliberate: the
        // registration about to be signed must describe the key being registered.
        val generated = keyStore.generate(installationId, challenge.bytes)
        if (generated is PartnerEventKeyStore.GenerationResult.Failed) {
            return Outcome.Rejected("KEY_GENERATION_FAILED")
        }
        val keyId = keyStore.keyId(installationId)
        val chain = keyStore.attestationChain(installationId, challenge.bytes)
        if (chain == null && !allowUnattested) return Outcome.AttestationRequired

        val signature = keyStore.sign(
            installationId,
            registrationMessage(uid, installationId, keyId, challenge.value),
        )
        val wire = baseWire(installationId, keyId, recipientSpkis, challenge, signature, intent)
        wire["signingPublicKey"] = Base64.getEncoder().encodeToString(
            keyStore.publicKeyDer(installationId),
        )
        if (chain != null) {
            wire["attestationChain"] = chain.map { Base64.getEncoder().encodeToString(it) }
            // The server string-compares this with `challenge` (§8.3.6).
            wire["attestationChallenge"] = challenge.value
        } else {
            wire["allowUnattested"] = true
        }

        val response = try {
            callRegister(wire)
        } catch (e: CancellationException) {
            throw e
        } catch (e: FirebaseFunctionsException) {
            return classify(e)
        } catch (_: Exception) {
            return Outcome.Retryable
        }
        return commitResponse(response, installationId, keyId)
    }

    private data class Challenge(val challengeId: String, val value: String, val bytes: ByteArray)

    private sealed interface Fetched {
        data class Ok(val challenge: Challenge) : Fetched
        data class Err(val outcome: Outcome) : Fetched
    }

    private suspend fun fetchChallenge(installationId: String, intent: String): Fetched {
        val challengeData = try {
            AppCheckInstaller.install(appContext)
            callChallenge(mapOf("installationId" to installationId, "intent" to intent))
        } catch (e: CancellationException) {
            throw e
        } catch (e: FirebaseFunctionsException) {
            return Fetched.Err(classify(e))
        } catch (_: Exception) {
            return Fetched.Err(Outcome.Retryable)
        }
        val root = challengeData as? Map<*, *> ?: return Fetched.Err(Outcome.Retryable)
        val challengeId = root["challengeId"] as? String
            ?: return Fetched.Err(Outcome.Retryable)
        val value = root["challenge"] as? String ?: return Fetched.Err(Outcome.Retryable)
        val bytes = try {
            Base64.getUrlDecoder().decode(value)
        } catch (_: IllegalArgumentException) {
            return Fetched.Err(Outcome.Retryable)
        }
        if (bytes.size != 32) return Fetched.Err(Outcome.Retryable)
        return Fetched.Ok(Challenge(challengeId, value, bytes))
    }

    private fun registrationMessage(
        uid: String,
        installationId: String,
        keyId: String,
        challenge: String,
    ): ByteArray = Jcs.canonicalize(
        linkedMapOf(
            "v" to 1,
            "ownerUid" to uid,
            "installationId" to installationId,
            "keyId" to keyId,
            "challenge" to challenge,
        ),
    ).toByteArray(Charsets.UTF_8)

    private fun baseWire(
        installationId: String,
        keyId: String,
        recipientSpkis: List<ByteArray>,
        challenge: Challenge,
        signature: ByteArray,
        intent: String,
    ): LinkedHashMap<String, Any> = linkedMapOf(
        "requestId" to newRequestId(),
        "challengeId" to challenge.challengeId,
        "intent" to intent,
        "installationId" to installationId,
        "keyId" to keyId,
        "challenge" to challenge.value,
        "registrationSignature" to PartnerEventProtocol.base64Url(signature),
        // Primary keeps the singular field for an un-updated server; the array advertises
        // every pair's session key so the server authorizes all of them.
        "recipientPublicKey" to Base64.getEncoder().encodeToString(recipientSpkis.first()),
        "recipientPublicKeys" to recipientSpkis.map { Base64.getEncoder().encodeToString(it) },
    )

    private suspend fun commitResponse(
        response: Any?,
        installationId: String,
        keyId: String,
    ): Outcome {
        val result = response as? Map<*, *> ?: return Outcome.Retryable
        val serverKeyId = result["keyId"] as? String ?: return Outcome.Retryable
        if (serverKeyId != keyId) return Outcome.Retryable
        val recipientKeyIds = (result["recipientKeyIds"] as? List<*>)
            ?.mapNotNull { it as? String }
            ?.filter { it.isNotEmpty() }
            ?.takeIf { it.isNotEmpty() }
            ?: listOfNotNull(result["recipientKeyId"] as? String)
        if (recipientKeyIds.isEmpty()) return Outcome.Retryable
        val tier = result["integrityTier"] as? String ?: "ACTIVE_UNATTESTED"
        val revision = (result["registrationRevision"] as? Number)?.toInt() ?: 1
        return if (outbox.markRegistered(installationId, keyId, recipientKeyIds)) {
            Outcome.Registered(tier, revision)
        } else {
            Outcome.Retryable
        }
    }

    private fun classify(e: FirebaseFunctionsException): Outcome = when (e.code) {
        FirebaseFunctionsException.Code.UNAVAILABLE,
        FirebaseFunctionsException.Code.DEADLINE_EXCEEDED,
        FirebaseFunctionsException.Code.RESOURCE_EXHAUSTED,
        FirebaseFunctionsException.Code.INTERNAL,
        -> Outcome.Retryable
        else -> Outcome.Rejected(e.message ?: e.code.name)
    }

    companion object {
        const val INTENT_ENROLL = "ENROLL"
        const val INTENT_ROTATE = "ROTATE"
        const val INTENT_REFRESH = "REFRESH"
    }
}
