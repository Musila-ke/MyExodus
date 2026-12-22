package com.example.myexodus.telemetry

import android.content.Context
import android.content.SharedPreferences
import android.os.Process
import androidx.annotation.VisibleForTesting
import androidx.core.content.edit
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Daily process-CPU ledger row (owner go 2026-12-22): the v82 battery check showed the support
 * export had no CPU signal, so a spin like the vpn-tun one (ADR #347, one core at 100% for hours)
 * could only be found by hand through `top`/`schedstat`. Records one `cpu_daily` row per 24 h
 * with the process CPU delta over the wall span — `cpu_ms` / `span_ms` speaks for itself.
 *
 * [Process.getElapsedCpuTime] is CLOCK_PROCESS_CPUTIME_ID (AOSP android_util_Process.cpp), so it
 * covers every thread, `vpn-tun` included. It is per-process and resets on process death; a
 * delta that goes backward re-baselines instead of recording a wrong number.
 */
@Singleton
class CpuHealthSampler @Inject constructor(
    @ApplicationContext context: Context,
    private val diagnostics: DiagnosticsRecorder,
) {
    private val prefs: SharedPreferences = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @VisibleForTesting
    internal var cpuTimeMs: () -> Long = { Process.getElapsedCpuTime() }

    fun maybeSample(nowWallMs: Long) {
        val cpuMs = runCatching { cpuTimeMs() }.getOrNull() ?: return
        val lastWall = prefs.getLong(KEY_LAST_WALL_MS, 0L)
        val lastCpu = prefs.getLong(KEY_LAST_CPU_MS, 0L)
        val span = nowWallMs - lastWall
        if (lastWall == 0L || span < 0L || cpuMs < lastCpu) {
            stamp(nowWallMs, cpuMs)
            return
        }
        if (span < INTERVAL_MS) return
        diagnostics.record(
            DiagnosticArea.PERF, "cpu_daily",
            "cpu_ms:${cpuMs - lastCpu}_span_ms:$span",
        )
        stamp(nowWallMs, cpuMs)
    }

    private fun stamp(wallMs: Long, cpuMs: Long) {
        prefs.edit {
            putLong(KEY_LAST_WALL_MS, wallMs)
            putLong(KEY_LAST_CPU_MS, cpuMs)
        }
    }

    companion object {
        const val INTERVAL_MS = 24L * 60 * 60 * 1000
        private const val PREFS_NAME = "cpu_health"
        private const val KEY_LAST_WALL_MS = "last_wall_ms"
        private const val KEY_LAST_CPU_MS = "last_cpu_ms"
    }
}
