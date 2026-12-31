package com.example.myexodus.vpn

import android.content.Context
import android.os.SystemClock
import android.util.Log
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticsRecorder
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.FileInputStream

/**
 * ADR #339 emulator fault-injection proof: a dead v4 upstream records ONE
 * `dns_upstream_exhausted` ledger row per outage (episode entry), a second exhausted
 * query in the same outage adds none, and the engine recovers only after a full clean
 * window (30 s from the first validating answer, reset by any exhaustion).
 *
 * Fault injection needs root inside the disposable API-37 AVD: an OUTPUT-chain DROP of
 * UDP/53 to every resolver except the TUN-local sinkhole address. Note
 * `UiAutomation.executeShellCommand` tokenizes on whitespace (no shell), so every command
 * below is a plain argv — no quotes, no `sh -c`.
 *
 * Run on the disposable API-37 AVD:
 *   adb shell pm clear com.example.myexodus
 *   adb shell am instrument -w -e class \
 *     com.example.myexodus.vpn.VpnUpstreamRecoveryInstrumentedTest \
 *     com.example.myexodus.test/androidx.test.runner.AndroidJUnitRunner
 */
@RunWith(AndroidJUnit4::class)
class VpnUpstreamRecoveryInstrumentedTest {

    private lateinit var context: Context
    private lateinit var diagnostics: DiagnosticsRecorder

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        diagnostics = DiagnosticsRecorder(context, CrashReporting(context))
        shell("appops set ${context.packageName} ACTIVATE_VPN allow")
        waitUntil(10_000, "ACTIVATE_VPN allow must clear VpnService.prepare()") {
            VpnLifecycle.consented(context)
        }
        clearDrops()
        stopTunnelAndWait()
    }

    @After
    fun tearDown() {
        clearDrops()
        stopTunnelAndWait()
        shell("appops set ${context.packageName} ACTIVATE_VPN default")
    }

    @Test
    fun deadUpstream_recordsOneEpisodeRow_andRecoversOnlyAfterCleanWindow() {
        VpnLifecycle.start(context)
        waitUntil(60_000, "the real tunnel must establish ACTIVE") {
            DnsSinkholeVpnService.state == VpnEngineState.ACTIVE
        }
        // Let the system resolver pick up the VPN network's advertised DNS servers; in the
        // rig this lands ~1.3 s after ACTIVE, so the first injected query must wait it out.
        SystemClock.sleep(SETTLE_MS)
        val control = shell("ping -c 1 -W 1 example.net")
        assertTrue("control resolution must produce an address: $control", control.contains("("))
        log("RESULT vpn=RECOVERY control=resolved state=${DnsSinkholeVpnService.state}")

        val rowsBefore = v4ExhaustRows()

        // 1. Dead v4 upstream: one exhaustion row, DEGRADED(DNS_UPSTREAM_UNREACHABLE).
        applyDrops()
        awaitDegraded()
        assertEquals("one dns_upstream_exhausted row on episode entry", rowsBefore + 1, v4ExhaustRows())
        log("RESULT vpn=RECOVERY exhausted_rows=${v4ExhaustRows() - rowsBefore} state=${DnsSinkholeVpnService.state}")

        // 2. A second exhausted query in the same outage must not add a row.
        triggerResolve(uniqueName("exhaust-2"))
        // Longer than the longest retry chain (~4.3 s: 300 ms first-retry hedge + 1 s per
        // later attempt), so the second query genuinely exhausts inside this window (ADR #350).
        SystemClock.sleep(8_000)
        assertEquals("a second exhaust in the same outage adds no row", rowsBefore + 1, v4ExhaustRows())

        // 3. Half-working upstream: an answered query arms the clean window but must NOT clear
        //    the outage immediately (hysteresis). A unique .invalid name returns NXDOMAIN from
        //    the upstream — still a matching response that arms the hold.
        clearDrops()
        val answered = SystemClock.elapsedRealtime()
        shell("ping -c 1 -W 1 ${uniqueName("answer-1")}")
        SystemClock.sleep(3_000)
        assertEquals(
            "an answered query must not clear the outage before the 30 s hold",
            VpnEngineState.DEGRADED, DnsSinkholeVpnService.state,
        )
        log("RESULT vpn=RECOVERY answered_hold state=${DnsSinkholeVpnService.state}")

        waitUntil(45_000, "the clean window must clear the upstream-down flag") {
            DnsSinkholeVpnService.state == VpnEngineState.ACTIVE
        }
        val holdElapsed = SystemClock.elapsedRealtime() - answered
        assertTrue(
            "recovery must wait out the full clean window, elapsed=${holdElapsed}ms",
            holdElapsed >= 28_000L,
        )
        assertEquals("recovery adds no ledger row", rowsBefore + 1, v4ExhaustRows())
        log("RESULT vpn=RECOVERY recovered state=${DnsSinkholeVpnService.state} hold_ms=$holdElapsed rows=${v4ExhaustRows() - rowsBefore}")

        // 4. After recovery a new outage is a new episode: one more row.
        applyDrops()
        awaitDegraded()
        assertEquals("a new episode after recovery records one new row", rowsBefore + 2, v4ExhaustRows())
        clearDrops()
        log("RESULT vpn=RECOVERY episodes=${v4ExhaustRows() - rowsBefore} PASS")
    }

    /** Applies drops and keeps firing fresh queries until the engine reads DEGRADED. */
    private fun awaitDegraded() {
        val deadline = SystemClock.elapsedRealtime() + 45_000
        var lastTrigger = 0L
        while (SystemClock.elapsedRealtime() < deadline) {
            if (DnsSinkholeVpnService.state == VpnEngineState.DEGRADED &&
                DnsSinkholeVpnService.reason.contains(EngineHealth.DNS_UPSTREAM_UNREACHABLE)
            ) return
            val now = SystemClock.elapsedRealtime()
            if (now - lastTrigger >= 8_000L) {
                triggerResolve(uniqueName("exhaust"))
                lastTrigger = now
            }
            SystemClock.sleep(250)
        }
        assertTrue(
            "v4 exhaustion must degrade the engine (state=${DnsSinkholeVpnService.state} reason=${DnsSinkholeVpnService.reason})",
            false,
        )
    }

    private fun v4ExhaustRows(): Int = diagnostics.entries().count {
        it.area == "vpn" && it.code == "dns_upstream_exhausted" && it.detail == "v4"
    }

    private fun uniqueName(tag: String) =
        "leg-$tag-${System.nanoTime() % 1_000_000_000}.example.invalid"

    /** Fire-and-forget shell resolution through the device's resolver (goes via the TUN). */
    private fun triggerResolve(host: String) {
        Thread { runCatching { shell("ping -c 1 -W 1 $host") } }.start()
    }

    private fun applyDrops() {
        shell("su 0 iptables -I OUTPUT 1 -p udp --dport 53 ! -d ${DnsSinkholeVpnService.DNS_V4} -j DROP")
        shell("su 0 ip6tables -I OUTPUT 1 -p udp --dport 53 ! -d ${DnsSinkholeVpnService.DNS_V6} -j DROP")
    }

    /** Deletes every matching drop rule; extra -D calls fail harmlessly when none remain. */
    private fun clearDrops() {
        repeat(3) {
            shell("su 0 iptables -D OUTPUT -p udp --dport 53 ! -d ${DnsSinkholeVpnService.DNS_V4} -j DROP")
            shell("su 0 ip6tables -D OUTPUT -p udp --dport 53 ! -d ${DnsSinkholeVpnService.DNS_V6} -j DROP")
        }
    }

    private fun stopTunnelAndWait() {
        VpnLifecycle.stop(context)
        val deadline = SystemClock.elapsedRealtime() + 30_000
        while (SystemClock.elapsedRealtime() < deadline) {
            val state = DnsSinkholeVpnService.state
            if (state == VpnEngineState.STOPPED || state == VpnEngineState.REVOKED) return
            SystemClock.sleep(200)
        }
        throw AssertionError("tunnel did not stop: ${DnsSinkholeVpnService.state}")
    }

    private fun waitUntil(timeoutMs: Long, message: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            if (runCatching { condition() }.getOrDefault(false)) return
            SystemClock.sleep(200)
        }
        assertTrue(message, runCatching { condition() }.getOrDefault(false))
    }

    private fun shell(cmd: String): String {
        val pfd = InstrumentationRegistry.getInstrumentation().uiAutomation
            .executeShellCommand(cmd) ?: return ""
        return pfd.use { p ->
            p.fileDescriptor.let { fd ->
                if (fd.valid()) FileInputStream(fd).readBytes().decodeToString() else ""
            }
        }
    }

    private fun log(message: String) = Log.i(TAG, message)

    private companion object {
        const val TAG = "MyExodusVpnRecoveryTest"
        const val SETTLE_MS = 3_000L
    }
}
