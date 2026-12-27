package com.example.myexodus.browser.keystore

import android.content.Context
import androidx.core.content.edit
import com.example.myexodus.browser.crypto.Base64Url
import dagger.hilt.android.qualifiers.ApplicationContext
import java.security.SecureRandom
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import org.json.JSONObject

data class PolicyKeyRecord(
    val keyId: String,
    val policyEpoch: String,
    val alias: String,
    val accountUid: String,
    val createdAtMs: Long,
    val registeredAtServerMs: Long?,
)

/**
 * The one designated Android policy-signing key per account (plan §8.5): key pair lives only in
 * Android Keystore ([PolicyKeyBackend]); this class persists the key ID, policy epoch and
 * Keystore alias that bind it. A record whose Keystore key is gone (reinstall, cleared
 * keystore) is not usable — [ensureActive] mints a fresh key ID and epoch rather than reusing
 * one whose private key no longer exists.
 */
@Singleton
class PolicyKeyStore private constructor(
    context: Context,
    private val backend: PolicyKeyBackend,
    private val newKeyId: () -> String,
    private val newEpoch: () -> String,
    private val now: () -> Long,
) {

    @Inject
    constructor(
        @ApplicationContext context: Context,
        backend: PolicyKeyBackend,
    ) : this(
        context,
        backend,
        { Base64Url.encode(ByteArray(16).also { SecureRandom().nextBytes(it) }) },
        { UUID.randomUUID().toString() },
        System::currentTimeMillis,
    )

    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** The usable record for [accountUid], or null when absent or its Keystore key is gone. */
    @Synchronized
    fun active(accountUid: String): PolicyKeyRecord? {
        val record = read(accountUid) ?: return null
        return if (backend.hasKey(record.alias)) record else null
    }

    @Synchronized
    fun ensureActive(accountUid: String): PolicyKeyRecord = active(accountUid) ?: rotate(accountUid)

    /** Fresh key pair + new key ID + new policy epoch; the prior record and key are discarded. */
    @Synchronized
    fun rotate(accountUid: String): PolicyKeyRecord {
        read(accountUid)?.let { prior -> runCatching { backend.deleteKey(prior.alias) } }
        val epoch = newEpoch()
        val alias = ALIAS_PREFIX + epoch
        backend.ensureKey(alias)
        val record = PolicyKeyRecord(
            keyId = newKeyId(),
            policyEpoch = epoch,
            alias = alias,
            accountUid = accountUid,
            createdAtMs = now(),
            registeredAtServerMs = null,
        )
        persist(record)
        return record
    }

    @Synchronized
    fun markRegistered(record: PolicyKeyRecord, registeredAtServerMs: Long): PolicyKeyRecord {
        val updated = record.copy(registeredAtServerMs = registeredAtServerMs)
        persist(updated)
        return updated
    }

    fun publicPointB64u(record: PolicyKeyRecord): String =
        Base64Url.encode(backend.publicPoint(record.alias))

    fun signP1363(record: PolicyKeyRecord, message: ByteArray): ByteArray =
        backend.signP1363(record.alias, message)

    private fun persist(record: PolicyKeyRecord) {
        val json = JSONObject()
            .put(K_KEY_ID, record.keyId)
            .put(K_POLICY_EPOCH, record.policyEpoch)
            .put(K_ALIAS, record.alias)
            .put(K_ACCOUNT_UID, record.accountUid)
            .put(K_CREATED_AT, record.createdAtMs)
        record.registeredAtServerMs?.let { json.put(K_REGISTERED_AT, it) }
        prefs.edit { putString(prefKey(record.accountUid), json.toString()) }
    }

    private fun read(accountUid: String): PolicyKeyRecord? {
        val text = prefs.getString(prefKey(accountUid), null) ?: return null
        return runCatching {
            val json = JSONObject(text)
            val record = PolicyKeyRecord(
                keyId = json.getString(K_KEY_ID),
                policyEpoch = json.getString(K_POLICY_EPOCH),
                alias = json.getString(K_ALIAS),
                accountUid = json.getString(K_ACCOUNT_UID),
                createdAtMs = json.getLong(K_CREATED_AT),
                registeredAtServerMs = if (json.has(K_REGISTERED_AT)) json.getLong(K_REGISTERED_AT) else null,
            )
            require(record.keyId.isNotEmpty() && record.policyEpoch.isNotEmpty() && record.alias.isNotEmpty())
            record
        }.getOrNull()
    }

    private fun prefKey(accountUid: String): String = "$PREFIX$accountUid"

    companion object {
        private const val PREFS = "browser_policy_key"
        private const val PREFIX = "acct:"
        private const val K_KEY_ID = "keyId"
        private const val K_POLICY_EPOCH = "policyEpoch"
        private const val K_ALIAS = "alias"
        private const val K_ACCOUNT_UID = "accountUid"
        private const val K_CREATED_AT = "createdAtMs"
        private const val K_REGISTERED_AT = "registeredAtServerMs"
        private const val ALIAS_PREFIX = "browser_policy_key_"

        internal fun forTest(
            context: Context,
            backend: PolicyKeyBackend,
            newKeyId: () -> String,
            newEpoch: () -> String,
            now: () -> Long,
        ): PolicyKeyStore = PolicyKeyStore(context, backend, newKeyId, newEpoch, now)
    }
}
