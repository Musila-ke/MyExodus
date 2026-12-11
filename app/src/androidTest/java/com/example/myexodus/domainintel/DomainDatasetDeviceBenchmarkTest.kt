package com.example.myexodus.domainintel

import android.app.ActivityManager
import android.app.Instrumentation
import android.content.Context
import android.os.Build
import android.os.Process
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Plan §11/§12.1 benchmark: the full classification path (UTS #46 normalization, reversed
 * suffix candidates, one indexed SQLite query, category collection, opt-in intersection) on
 * the release reference device. Warm budgets: P95 <= 10 ms, P99 <= 50 ms; cold first query
 * < 200 ms. Runs unchanged on any device/emulator; the physical leg is the evidence run.
 */
@RunWith(AndroidJUnit4::class)
class DomainDatasetDeviceBenchmarkTest {

    private val instrumentation: Instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext

    @Test
    fun classification_meetsTheWarmAndColdBudgets() {
        val warmIterations = 1_000
        val dataset = openCopy("bench_warm.db")
        val snapshot = DomainPolicySnapshot(
            policyGeneration = 1,
            datasetSequence = 1,
            datasetHash = "bench",
            taxonomyVersion = CategoryTaxonomy.VERSION,
            enabledCategoryIds = intArrayOf(CategoryTaxonomy.ADULT, CategoryTaxonomy.BETTING),
            dataset = dataset,
            builtAtUtc = 0,
        )

        // Warmup primes the SQLite page cache with the lookup query plan.
        repeat(200) { lookup(snapshot, it) }

        val samples = LongArray(warmIterations)
        var hits = 0
        repeat(warmIterations) { i ->
            val start = System.nanoTime()
            val matched = lookup(snapshot, i)
            samples[i] = System.nanoTime() - start
            if (matched) hits++
        }
        assertEquals(warmIterations / 2, hits)

        samples.sort()
        val p50us = samples[(warmIterations * 50) / 100] / 1_000
        val p95us = samples[(warmIterations * 95) / 100] / 1_000
        val p99us = samples[(warmIterations * 99) / 100] / 1_000
        val maxus = samples.last() / 1_000
        snapshot.close()
        dataset.retire()

        // Cold: first classification after opening a dataset handle — SQLite open, schema
        // read and the first prepared query included. The file copy that precedes the span
        // leaves the page cache warm; process-cold page-cache state cannot be forced without
        // root. Media is the truth for the number that matters (first query after policy load).
        val coldDataset = openCopy("bench_cold.db")
        val coldSnapshot = DomainPolicySnapshot(
            2, 1, "bench", CategoryTaxonomy.VERSION,
            intArrayOf(CategoryTaxonomy.ADULT, CategoryTaxonomy.BETTING), coldDataset, 0,
        )
        val coldStart = System.nanoTime()
        val coldHit = coldSnapshot.lookupEnabledCategories("www.pornhub.com").isNotEmpty()
        val coldUs = (System.nanoTime() - coldStart) / 1_000
        coldSnapshot.close()
        coldDataset.retire()
        assertTrue("cold first query did not classify", coldHit)

        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val memory = am.getProcessMemoryInfo(intArrayOf(Process.myPid()))[0]
        val memInfo = ActivityManager.MemoryInfo().also(am::getMemoryInfo)

        val soc = if (Build.VERSION.SDK_INT >= 31) Build.SOC_MODEL else Build.HARDWARE
        Log.i(
            TAG,
            "bench device=${Build.MANUFACTURER} ${Build.MODEL} soc=$soc " +
                "android=${Build.VERSION.RELEASE} api=${Build.VERSION.SDK_INT} " +
                "abis=${Build.SUPPORTED_ABIS.joinToString(",")} " +
                "ramMiB=${memInfo.totalMem / (1024 * 1024)} heapMiB=${Runtime.getRuntime().maxMemory() / (1024 * 1024)}",
        )
        Log.i(
            TAG,
            "bench warm n=$warmIterations p50=${p50us}us p95=${p95us}us p99=${p99us}us max=${maxus}us " +
                "coldFirstQuery=${coldUs}us pssKb=${memory.totalPss} rows=${coldDataset.rowCount}",
        )

        assertTrue("warm P95 ${p95us}us exceeds the 10 ms plan budget", p95us <= 10_000)
        assertTrue("warm P99 ${p99us}us exceeds the 50 ms plan budget", p99us <= 50_000)
        assertTrue("cold first query ${coldUs}us exceeds the 200 ms plan budget", coldUs < 200_000)
    }

    /** Alternating hit (adult) and miss (reserved .invalid names) full-path lookups. */
    private fun lookup(snapshot: DomainPolicySnapshot, iteration: Int): Boolean {
        val host = if (iteration % 2 == 0) "www.pornhub.com" else "h$iteration.invalid"
        return snapshot.lookupEnabledCategories(host).isNotEmpty()
    }

    private fun openCopy(name: String): DomainDataset {
        val copy = File(context.cacheDir, name)
        val manifest = JSONObject(
            context.assets.open(FixtureDatasetInstaller.MANIFEST_ASSET).bufferedReader().use { it.readText() },
        )
        context.assets.open("${FixtureDatasetInstaller.ASSETS_DIR}/${manifest.getString("file")}").use { input ->
            copy.outputStream().use { input.copyTo(it) }
        }
        return checkNotNull(DomainDataset.open(copy, sequence = manifest.getLong("sequence"))) {
            "bundled dataset did not open"
        }
    }

    // After close() the DomainDataset is retired; rowCount stays readable for the record.
    private fun DomainDataset.close() = retire()

    private companion object {
        const val TAG = "MyExodusDomainIntelBench"
    }
}
