package com.example.myexodus.domainintel

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.KeyFailure
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreKeyManager
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Plan §4.3/§8.10: the compiler-produced bundled seed is structurally valid and matches its
 * manifest, the covering lookups classify reversed keys correctly (and never a name that
 * merely starts with a listed domain) using a fixed 8-row test vector, and the seed installer
 * commits pointer + high-water, upgrades an older activation, and refuses a lower sequence.
 * The production signed-metadata updater is release-pipeline work; this covers the local half.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class DomainDatasetTest {

    private lateinit var context: Context
    private lateinit var recovery: RecoveryManager
    private lateinit var healthStore: DatabaseHealthStore
    private lateinit var factory: AppRulesStoreFactory

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        healthStore = DatabaseHealthStore()
        recovery = RecoveryManager(
            context, FakeKeyManager(), ActivityLogKeyManager(context), RulesStoreKeyManager(context), healthStore,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, healthStore)
    }

    @After
    fun tearDown() {
        recovery.resetAllData()
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun manifest_matchesBundledAsset() {
        val manifest = JSONObject(
            context.assets.open(FixtureDatasetInstaller.MANIFEST_ASSET).bufferedReader().use { it.readText() },
        )
        val bytes = context.assets.open("${FixtureDatasetInstaller.ASSETS_DIR}/${manifest.getString("file")}")
            .use { it.readBytes() }
        assertEquals(manifest.getString("sha256").lowercase(), sha256(bytes))
        assertTrue(manifest.getLong("sequence") > 0)
    }

    @Test
    fun testVector_classifiesReversedKeysAndStaysExact() = runBlocking {
        val copy = File(context.cacheDir, "test_vector_8rows.db")
        context.assets.open("${FixtureDatasetInstaller.ASSETS_DIR}/test_vector_8rows.db").use { input ->
            copy.outputStream().use { input.copyTo(it) }
        }
        val dataset = DomainDataset.open(copy, sequence = 1)!!
        try {
            assertEquals(8L, dataset.rowCount)
            assertArrayEquals(intArrayOf(2), dataset.lookupCategories(listOf("com.pornhub")))
            assertArrayEquals(intArrayOf(3), dataset.lookupCategories(listOf("com.bet365")))
            assertArrayEquals(intArrayOf(99), dataset.lookupCategories(listOf("com.example")))
            assertArrayEquals(IntArray(0), dataset.lookupCategories(listOf("com.not-in-the-fixture")))

            // Suffix walk-up matches www.pornhub.com; a name that merely STARTS with a listed
            // domain must never match (§8.5 false-positive guard).
            val snapshot = DomainPolicySnapshot(1, 1, "h", 1, intArrayOf(2), dataset, 0)
            try {
                assertArrayEquals(intArrayOf(2), snapshot.lookupEnabledCategories("www.pornhub.com"))
                assertArrayEquals(
                    IntArray(0),
                    snapshot.lookupEnabledCategories("pornhub.com.evil.example"),
                )
                assertArrayEquals(IntArray(0), snapshot.lookupEnabledCategories("example.com"))
                assertArrayEquals(IntArray(0), snapshot.lookupEnabledCategories("com"))
                assertArrayEquals(intArrayOf(2), snapshot.lookupAnyCategories("pornhub.com"))
            } finally {
                snapshot.close()
            }
        } finally {
            dataset.retire()
        }
    }

    @Test
    fun lookups_stayWithinTheRequestPathBudget() = runBlocking {
        val copy = File(context.cacheDir, "test_vector_perf.db")
        context.assets.open("${FixtureDatasetInstaller.ASSETS_DIR}/test_vector_8rows.db").use { input ->
            copy.outputStream().use { input.copyTo(it) }
        }
        val dataset = DomainDataset.open(copy, sequence = 1)!!
        val snapshot = DomainPolicySnapshot(1, 1, "h", 1, intArrayOf(2), dataset, 0)
        try {
            val iterations = 2_000
            val start = System.nanoTime()
            var hits = 0
            repeat(iterations) { i ->
                if (snapshot.lookupEnabledCategories(if (i % 2 == 0) "www.pornhub.com" else "host$i.example.test").isNotEmpty()) {
                    hits++
                }
            }
            val elapsedMs = (System.nanoTime() - start) / 1_000_000
            println("domain-lookup perf: $iterations lookups in ${elapsedMs}ms (${elapsedMs * 1000 / iterations}us avg), hits=$hits")
            assertEquals(iterations / 2, hits)
            // Generous guard: Robolectric's SQLite shadows inflate the per-lookup cost (~100x vs
            // hardware); this only catches a gross regression such as a full scan per lookup.
            // The device leg records the real request-path number.
            assertTrue("lookup path too slow: ${elapsedMs}ms for $iterations", elapsedMs < 8_000)
        } finally {
            snapshot.close()
        }
    }

    @Test
    fun installer_upgradesOlderActivation_andRefusesLowerSequence() = runBlocking {
        val manifest = JSONObject(
            context.assets.open(FixtureDatasetInstaller.MANIFEST_ASSET).bufferedReader().use { it.readText() },
        )
        val seedFile = manifest.getString("file")
        val seedSequence = manifest.getLong("sequence")
        val dir = File(context.filesDir, DomainIntelRuntime.DATASET_DIR)
        val dao = factory.open()!!.domainIntelDao()

        // An activation from an older app version is upgraded in place, no data cleared.
        assertTrue(
            dao.commitActivation(
                fileName = "test_vector_8rows.db", sequence = seedSequence - 1, hash = "x",
                schemaVersion = 1, taxonomyVersion = 1, metadataExpiresAtUtc = 0, now = 0,
            ),
        )
        val installer = FixtureDatasetInstaller(context, factory)
        assertTrue(installer.installIfNeeded())

        val active = File(dir, seedFile)
        assertTrue(active.isFile)
        assertEquals(manifest.getString("sha256").lowercase(), sha256(active.readBytes()))

        val row = dao.activation()!!
        assertEquals(seedFile, row.activeFileName)
        assertEquals(seedSequence, row.activeSequence)
        assertEquals(seedSequence, row.highestAcceptedSequence)
        assertEquals(CategoryTaxonomy.VERSION, row.taxonomyVersion)
        assertTrue(File(dir, "staging").listFiles().isNullOrEmpty())

        // Startup on an already-installed device is a no-op.
        assertFalse(installer.installIfNeeded())

        // §8.10 anti-rollback: strict-lower refused, pointer untouched.
        assertFalse(
            dao.commitActivation(
                fileName = "evil.db", sequence = seedSequence - 1, hash = "x",
                schemaVersion = 1, taxonomyVersion = 1, metadataExpiresAtUtc = 0, now = 0,
            ),
        )
        assertEquals(seedFile, dao.activation()!!.activeFileName)
        assertEquals(seedSequence, dao.activation()!!.highestAcceptedSequence)

        // Equal sequence is a re-publish of the same sequence: accepted, still no rollback.
        assertTrue(
            dao.commitActivation(
                fileName = seedFile, sequence = seedSequence, hash = "x",
                schemaVersion = 1, taxonomyVersion = 1, metadataExpiresAtUtc = 0, now = 0,
            ),
        )
    }

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }
}
