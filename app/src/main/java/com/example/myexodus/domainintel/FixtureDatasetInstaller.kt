package com.example.myexodus.domainintel

import android.content.Context
import android.util.Log
import com.example.myexodus.data.db.AppRulesStoreFactory
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import org.json.JSONObject

/**
 * Installs the bundled seed dataset — the local half of plan §4.8 with §8.10 crash safety.
 *
 * The production updater (signed TUF metadata, 24 h manifest checks, downloads, decompression)
 * is release-pipeline work gated on the licence review and a backend; neither exists yet
 * (deviations in app/docs/domain-intelligence.md). Until then the APK ships one compiler-
 * produced immutable snapshot and this installer performs: orphan staging cleanup → unique
 * staging path → SHA-256 verify against the manifest → atomic rename to an immutable
 * versioned filename → structural validate/open → pointer + anti-rollback high-water in one
 * Room transaction. A stale manifest (recompiled file, old hash) refuses to activate. A
 * bundle with a strictly higher sequence upgrades an existing activation; a bundle at or
 * below the activated sequence is a no-op (commitActivation still refuses lower sequences).
 */
@Singleton
class FixtureDatasetInstaller @Inject constructor(
    @ApplicationContext private val context: Context,
    private val storeFactory: AppRulesStoreFactory,
) {

    /**
     * No-ops when an activation row already exists (any dataset, not just the fixture).
     * Returns true only when this call committed a new activation, which means the caller
     * must rebuild to publish it. Callers serialize with the runtime's build mutex.
     */
    suspend fun installIfNeeded(): Boolean {
        val store = runCatching { storeFactory.open() }.getOrNull() ?: return false
        val dao = store.domainIntelDao()
        val current = runCatching { dao.activation() }.getOrNull()

        val manifest = runCatching {
            val text = context.assets.open(MANIFEST_ASSET).bufferedReader().use { it.readText() }
            JSONObject(text)
        }.getOrNull() ?: run {
            Log.w(TAG, "fixture manifest missing or unreadable")
            return false
        }
        val fileName = manifest.getString("file")
        val sequence = manifest.getLong("sequence")
        if (current != null && sequence <= current.activeSequence) return false

        val dir = File(context.filesDir, DomainIntelRuntime.DATASET_DIR).apply { mkdirs() }
        cleanStaging(dir)

        val expectedHash = manifest.getString("sha256").lowercase()
        val taxonomyVersion = manifest.optInt("taxonomyVersion", CategoryTaxonomy.VERSION)
        if (!fileName.matches(Regex("[a-z0-9._-]+"))) return false // never write outside dir

        val target = File(dir, fileName)
        if (target.isFile && sha256(target) != expectedHash) {
            // Unreferenced (no activation row) and not what the manifest describes: an orphan
            // of a failed install. The active pointer is never deleted — it is committed below
            // only after this file passes.
            if (!target.delete()) return false
        }

        if (!target.isFile) {
            val staging = File(dir, "staging/${fileName}.${UUID.randomUUID()}.tmp")
            staging.parentFile?.mkdirs()
            val copied = runCatching {
                context.assets.open("$ASSETS_DIR/$fileName").use { input ->
                    FileOutputStream(staging).use { out ->
                        input.copyTo(out)
                        out.flush()
                        out.fd.sync()
                    }
                }
            }.isSuccess
            if (!copied) {
                staging.delete()
                Log.w(TAG, "fixture copy failed")
                return false
            }
            if (sha256(staging) != expectedHash) {
                staging.delete()
                Log.w(TAG, "fixture hash mismatch — refusing to activate")
                return false
            }
            if (!staging.renameTo(target)) {
                staging.delete()
                return false
            }
        }

        // §4.8 step 7: open read-only before the pointer exists for it.
        val opened = DomainDataset.open(target, sequence)
        if (opened == null) {
            target.delete()
            Log.w(TAG, "fixture failed structural validation")
            return false
        }
        opened.retire()

        // §8.10: pointer + high-water in one transaction (DAO @Transaction, lower seq refused).
        val committed = runCatching {
            dao.commitActivation(
                fileName = fileName,
                sequence = sequence,
                hash = expectedHash,
                schemaVersion = DomainDataset.SCHEMA_VERSION,
                taxonomyVersion = taxonomyVersion,
                metadataExpiresAtUtc = 0, // no signed metadata until the updater exists
                now = System.currentTimeMillis(),
            )
        }.getOrDefault(false)
        if (!committed) return false
        Log.i(TAG, "fixture dataset installed: $fileName seq=$sequence")
        // shortcut: deletion of the previous active file waits for the updater's lease-aware
        // swap; after a bundled upgrade the superseded file stays on disk unreferenced.
        return true
    }

    private fun cleanStaging(dir: File) {
        File(dir, "staging").listFiles()?.forEach { it.deleteRecursively() }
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
        private const val TAG = "MyExodusDomainIntel"

        /** Bundled asset folder (the device-side folder is [DomainIntelRuntime.DATASET_DIR]). */
        const val ASSETS_DIR = "domain_intelligence"
        const val MANIFEST_ASSET = "$ASSETS_DIR/fixture_manifest.json"
    }
}
