package com.example.myexodus.telemetry

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class CpuHealthSamplerTest {

    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun sampler(cpu: () -> Long): CpuHealthSampler {
        val diagnostics = DiagnosticsRecorder(context, CrashReporting(context))
        return CpuHealthSampler(context, diagnostics).apply { cpuTimeMs = cpu }
    }

    @Test
    fun firstSampleOnlyBaselines_andNoRowIsWrittenInsideTheInterval() {
        var cpu = 1_000L
        val sampler = sampler { cpu }
        sampler.maybeSample(WALL)

        cpu = 2_000L
        sampler.maybeSample(WALL + CpuHealthSampler.INTERVAL_MS - 1)

        assertTrue(DiagnosticsRecorder(context, CrashReporting(context)).entries().isEmpty())
    }

    @Test
    fun afterADayOneRowCarriesTheCpuDeltaOverTheWallSpan() {
        var cpu = 1_000L
        val sampler = sampler { cpu }
        sampler.maybeSample(WALL)

        cpu = 121_000L
        sampler.maybeSample(WALL + CpuHealthSampler.INTERVAL_MS)

        val entry = DiagnosticsRecorder(context, CrashReporting(context)).entries().single()
        assertEquals(DiagnosticArea.PERF.wire, entry.area)
        assertEquals("cpu_daily", entry.code)
        assertEquals(
            "cpu_ms:${121_000L - 1_000L}_span_ms:${CpuHealthSampler.INTERVAL_MS}",
            entry.detail,
        )
    }

    @Test
    fun processRestartNegativeCpuDelta_rebaselinesInsteadOfRecordingANegative() {
        var cpu = 500_000L
        val sampler = sampler { cpu }
        sampler.maybeSample(WALL)

        // New process: the per-process CPU clock restarted near zero.
        cpu = 2_000L
        sampler.maybeSample(WALL + CpuHealthSampler.INTERVAL_MS)

        assertTrue(DiagnosticsRecorder(context, CrashReporting(context)).entries().isEmpty())

        // From the fresh baseline a normal 24 h delta records again.
        cpu = 62_000L
        sampler.maybeSample(WALL + 2 * CpuHealthSampler.INTERVAL_MS)
        val entry = DiagnosticsRecorder(context, CrashReporting(context)).entries().single()
        assertEquals("cpu_ms:60000_span_ms:${CpuHealthSampler.INTERVAL_MS}", entry.detail)
    }

    @Test
    fun wallClockSetBackwards_rebaselinesInsteadOfWaitingOrRecordingNegativeSpan() {
        var cpu = 1_000L
        val sampler = sampler { cpu }
        sampler.maybeSample(WALL)

        cpu = 2_000L
        sampler.maybeSample(WALL - 60_000L)
        assertTrue(DiagnosticsRecorder(context, CrashReporting(context)).entries().isEmpty())

        cpu = 500_000L
        sampler.maybeSample(WALL - 60_000L + CpuHealthSampler.INTERVAL_MS)
        assertEquals(1, DiagnosticsRecorder(context, CrashReporting(context)).entries().size)
    }

    @Test
    fun cpuReadFailureSkipsTheSampleWithoutTouchingTheBaseline() {
        var cpu = 1_000L
        var fail = false
        val sampler = sampler { if (fail) throw IllegalStateException("no /proc") else cpu }
        sampler.maybeSample(WALL)

        fail = true
        sampler.maybeSample(WALL + CpuHealthSampler.INTERVAL_MS)
        assertTrue(DiagnosticsRecorder(context, CrashReporting(context)).entries().isEmpty())

        fail = false
        cpu = 121_000L
        sampler.maybeSample(WALL + CpuHealthSampler.INTERVAL_MS + 1)
        assertEquals(1, DiagnosticsRecorder(context, CrashReporting(context)).entries().size)
    }

    private companion object {
        const val WALL = 1_766_000_000_000L
    }
}
