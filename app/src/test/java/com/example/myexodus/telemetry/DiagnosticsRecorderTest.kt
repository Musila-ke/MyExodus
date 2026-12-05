package com.example.myexodus.telemetry

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DiagnosticsRecorderTest {

    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun recorder() = DiagnosticsRecorder(context, CrashReporting(context))

    @Test
    fun ledgerIsBoundedAtFiveHundredOldestDropped() {
        val recorder = recorder()
        val now = System.currentTimeMillis()
        repeat(505) { i -> recorder.recordAt(DiagnosticArea.VPN, "code_$i", null, now) }
        val entries = recorder.entries()
        assertEquals(500, entries.size)
        assertEquals("code_5", entries.first().code)
        assertEquals("code_504", entries.last().code)
    }

    @Test
    fun entriesOlderThanThirtyDaysAreFilteredAtRead() {
        val recorder = recorder()
        val now = System.currentTimeMillis()
        recorder.recordAt(DiagnosticArea.BACKUP, "stale", null, now - 31L * 24 * 60 * 60 * 1000)
        recorder.recordAt(DiagnosticArea.BACKUP, "fresh", null, now)
        assertEquals(listOf("fresh"), recorder.entries().map { it.code })
    }

    @Test
    fun writePrunesExpiredRowsSoStorageDoesNotGrowPastRetention() {
        val recorder = recorder()
        val now = System.currentTimeMillis()
        recorder.recordAt(DiagnosticArea.BACKUP, "stale", null, now - 31L * 24 * 60 * 60 * 1000)
        // A new write uses its own timestamp as "now" and must drop the expired row on disk.
        recorder.recordAt(DiagnosticArea.BACKUP, "fresh", null, now)
        val raw = context.getSharedPreferences("diagnostics_ledger", Context.MODE_PRIVATE)
            .getString("entries", null)
        assertEquals(1, org.json.JSONArray(raw).length())
    }

    @Test
    fun codeAndDetailAreSanitizedToTheClosedVocabulary() {
        val recorder = recorder()
        recorder.record(DiagnosticArea.PARTNER, "bad code/with spaces!", "name:John Doe\nx")
        val entry = recorder.entries().single()
        assertEquals("bad_code_with_spaces_", entry.code)
        assertEquals("name:John_Doe_x", entry.detail)
    }

    @Test
    fun sanitizedFieldsAreCappedAtSixtyFourChars() {
        val recorder = recorder()
        recorder.record(DiagnosticArea.PLAN, "c".repeat(100), "d".repeat(100))
        val entry = recorder.entries().single()
        assertEquals(64, entry.code.length)
        assertEquals(64, entry.detail?.length)
    }

    @Test
    fun blankDetailIsStoredAsNull() {
        val recorder = recorder()
        recorder.record(DiagnosticArea.SOS, "offline", " ")
        assertNull(recorder.entries().single().detail)
    }

    @Test
    fun exportCarriesHeaderAndEntryLines() {
        val recorder = recorder()
        recorder.record(DiagnosticArea.VPN, "established", "mode:always_on")
        val text = recorder.exportText()
        assertTrue(text.startsWith("MyExodus support report"))
        assertTrue(text.contains("App: "))
        assertTrue(text.contains("retained at most 30 days"))
        assertTrue(text.contains("vpn: established (mode:always_on)"))
    }

    @Test
    fun newestEntryIsExportedLast() {
        val recorder = recorder()
        val now = System.currentTimeMillis()
        recorder.recordAt(DiagnosticArea.WIDGET, "first", null, now - 1_000)
        recorder.recordAt(DiagnosticArea.WIDGET, "second", null, now)
        val lines = recorder.exportText().lines().filter { it.contains("widget: ") }
        assertEquals(2, lines.size)
        assertTrue(lines[0].endsWith("widget: first"))
        assertTrue(lines[1].endsWith("widget: second"))
    }

    /** Fault injection: one corrupted row must not permanently silence the local ledger. */
    @Test
    fun corruptLedgerStartsOverInsteadOfRefusingEveryWrite() {
        val recorder = recorder()
        val prefs = context.getSharedPreferences("diagnostics_ledger", Context.MODE_PRIVATE)
        prefs.edit().putString("entries", "[{not json").commit()
        recorder.record(DiagnosticArea.VPN, "after_corruption")
        assertEquals(listOf("after_corruption"), recorder.entries().map { it.code })
    }

    /** Concurrency: all writers land under the lock, none lost, none duplicated. */
    @Test
    fun concurrentWritersLoseNoRows() {
        val recorder = recorder()
        val threads = 8
        val perThread = 50
        val workers = (0 until threads).map { thread ->
            Thread {
                repeat(perThread) { i ->
                    recorder.record(DiagnosticArea.PARTNER, "t${thread}_c$i")
                }
            }
        }
        workers.forEach(Thread::start)
        workers.forEach(Thread::join)
        val codes = recorder.entries().map { it.code }.toSet()
        assertEquals(threads * perThread, codes.size)
        assertTrue(codes.contains("t7_c49"))
    }
}
