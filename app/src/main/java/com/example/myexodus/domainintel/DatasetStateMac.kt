package com.example.myexodus.domainintel

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.inject.Inject
import javax.inject.Singleton
import com.example.myexodus.data.db.entity.DomainDatasetActivation

/**
 * Plan §4.8: the committed activation row is protected by an installation-specific Android
 * Keystore HMAC key, so a file/edit-level tamper with the pointer or high-water mark is
 * detected at the next policy build. Best effort by design — it does not claim resistance to
 * a rooted device or to full application-data rollback (plan §4.8 boundary).
 *
 * Key loss or invalidation is reported as [Check.KEY_UNAVAILABLE], never as a match: the
 * updater then requires a fresh signed metadata chain to re-seal the row (the sequence is
 * never silently reset).
 */
@Singleton
class DatasetStateMac @Inject constructor() {

    enum class Check { OK, MISMATCH, KEY_UNAVAILABLE }

    /** Null when the Keystore is unavailable; callers commit the row unsealed and re-seal later. */
    fun seal(row: DomainDatasetActivation): String? = runCatching {
        val mac = Mac.getInstance(TRANSFORMATION)
        mac.init(key(create = true) ?: return null)
        Base64.encodeToString(mac.doFinal(canonical(row).toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }.getOrNull()

    fun verify(row: DomainDatasetActivation): Check = runCatching {
        if (row.stateMac.isBlank()) return Check.KEY_UNAVAILABLE
        val mac = Mac.getInstance(TRANSFORMATION)
        mac.init(key(create = false) ?: return Check.KEY_UNAVAILABLE)
        val expected = mac.doFinal(canonical(row).toByteArray(Charsets.UTF_8))
        val stored = Base64.decode(row.stateMac, Base64.NO_WRAP)
        return if (java.security.MessageDigest.isEqual(expected, stored)) Check.OK else Check.MISMATCH
    }.getOrDefault(Check.KEY_UNAVAILABLE)

    private fun canonical(row: DomainDatasetActivation): String = listOf(
        row.activeFileName,
        row.activeSequence.toString(),
        row.activeHash.lowercase(),
        row.schemaVersion.toString(),
        row.highestAcceptedSequence.toString(),
        row.taxonomyVersion.toString(),
        row.metadataExpiresAtUtc.toString(),
    ).joinToString("\n")

    private fun key(create: Boolean): SecretKey? {
        val store = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        if (!create) return null
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                .build(),
        )
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "myexodus_domain_dataset_state_v1"
        private const val TRANSFORMATION = "HmacSHA256"
    }
}
