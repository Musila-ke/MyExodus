package com.example.myexodus.vpn

import android.content.Context
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.example.myexodus.accountability.RoundTripTestEntryPoint
import com.example.myexodus.accountability.monitoring.MonitoringLiveness
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.blocking.EnforcementForegroundService
import com.example.myexodus.data.db.entity.PairProfileSharing
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.UserProfile
import com.example.myexodus.data.db.entity.hasLiveWebsiteRule
import com.example.myexodus.domainintel.DomainIntelGate
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticsRecorder
import dagger.hilt.android.EntryPointAccessors
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.FileInputStream

/**
 * ADR #336 device proof (2026-12-15): the partner-facing VPN capability follows the real
 * tunnel, not the platform consent on file. Drives the production [DnsSinkholeVpnService]
 * through START/STOP on a fresh rig (`pm clear` + `appops set ... ACTIVATE_VPN allow` before
 * the run) and asserts the production probe and the DI-wired recorder's journal rows.
 *
 * Run on the disposable API-37 AVD:
 *   adb shell pm clear com.example.myexodus
 *   adb shell appops set com.example.myexodus ACTIVATE_VPN allow
 *   adb shell am instrument -w -e class \
 *     com.example.myexodus.vpn.VpnCapabilityInstrumentedTest \
 *     com.example.myexodus.test/androidx.test.runner.AndroidJUnitRunner
 */
@RunWith(AndroidJUnit4::class)
class VpnCapabilityInstrumentedTest {

    private lateinit var context: Context
    private lateinit var ep: RoundTripTestEntryPoint

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        ep = EntryPointAccessors.fromApplication(context, RoundTripTestEntryPoint::class.java)
        shell("appops set ${context.packageName} ACTIVATE_VPN allow")
        waitUntil(10_000, "ACTIVATE_VPN allow must clear VpnService.prepare()") {
            VpnLifecycle.consented(context)
        }
        stopTunnelAndWait()
        awaitPastSettleWindow()
    }

    @After
    fun tearDown() {
        stopTunnelAndWait()
        shell("appops set ${context.packageName} ACTIVATE_VPN default")
    }

    /** The owner's report: consent stayed on file while the VPN was off and the partner page
     *  still read protection Active. Production probe must follow the tunnel state. */
    @Test
    fun productionProbe_followsTheRealTunnel_notJustConsent() {
        assertTrue("consent is on file (appops allow)", VpnLifecycle.consented(context))
        assertEquals(VpnEngineState.STOPPED, DnsSinkholeVpnService.state)
        assertFalse(
            "consent alone must not claim the filter available while the tunnel is down",
            VpnLifecycle.isWebsiteFilterAvailable(context),
        )

        val beforeStart = DnsSinkholeVpnService.stateChangedAtElapsedRealtime
        VpnLifecycle.start(context)
        waitUntil(60_000, "the real tunnel must establish") {
            DnsSinkholeVpnService.state == VpnEngineState.ACTIVE ||
                DnsSinkholeVpnService.state == VpnEngineState.DEGRADED
        }
        log("RESULT vpn=PROBE state=${DnsSinkholeVpnService.state} available=true")
        assertTrue(
            "a live tunnel serves the website filter",
            VpnLifecycle.isWebsiteFilterAvailable(context),
        )
        val afterStart = DnsSinkholeVpnService.stateChangedAtElapsedRealtime
        assertTrue("the service stamps its state change", afterStart > beforeStart)
        assertTrue(
            "the stamp is fresh",
            SystemClock.elapsedRealtime() - afterStart in 0..60_000,
        )

        VpnLifecycle.stop(context)
        waitUntil(30_000, "the tunnel must stop") { DnsSinkholeVpnService.state == VpnEngineState.STOPPED }
        assertTrue(
            "STOP stamps the transition too",
            DnsSinkholeVpnService.stateChangedAtElapsedRealtime > afterStart,
        )
        assertFalse(
            "a live drop past the cold-start settle window is reported at the next probe",
            VpnLifecycle.isWebsiteFilterAvailable(context),
        )
        log("RESULT vpn=PROBE state=STOPPED available=false")
    }

    /** The DI-wired recorder + production capability probe: WEBSITE_FILTER is journaled from
     *  the real tunnel state — held while the tunnel rests off with nothing to enforce, lost
     *  when a live website rule needs it and the tunnel is down, restored when it comes back. */
    @Test
    fun productionRecorder_journalsTheWebsiteFilterFromTheRealTunnel(): Unit = runBlocking {
        val liveness = awaitLivenessConfirmed()
        log("RESULT vpn=RECORDER liveness=$liveness")

        val store = ep.appRulesStoreFactory().open() ?: error("rules store unavailable")
        val recorder = ep.monitoringSnapshotRecorder()
        val journal = store.partnerEventJournalDao()
        val sharing = store.pairSharingDao()
        val profiles = store.userProfileDao()
        val rules = store.restrictionRuleDao()
        val diagnostics = DiagnosticsRecorder(context, CrashReporting(context))

        val previousSharing = sharing.profileFor(SYNTHETIC_PAIR)
        val existingProfile = profiles.getActive()
        val insertedProfile = if (existingProfile == null) {
            UserProfile(
                userId = SYNTHETIC_PROFILE, name = "VPN Test", email = "vpn-test@example.com",
                phoneNumber = null, dateOfBirth = 0L, hasAccessibilityPermission = false,
                hasUsageStatsPermission = false, hasVpnPermission = false,
                hasNotificationPermission = false, hasDeviceAdminPermission = false,
                devicePublicKey = null, recoveryEscrowKey = null, isActive = true,
            ).also { profiles.insert(it) }
        } else {
            null
        }
        val activeProfileId = (insertedProfile ?: existingProfile!!).userId
        val rule = RestrictionRule(
            ruleId = SYNTHETIC_RULE, profileId = activeProfileId,
            blockedPackage = "vpn-capability-test.example", targetType = "WEBSITE",
            isAlwaysOn = true, dailyLimitMs = 0L, timeRangeStart = null, timeRangeEnd = null,
            activeDaysOfWeek = "1111111", blockExpiresAt = 0L, severityLevel = "HIGH",
        )
        try {
            assertFalse(
                "fresh rig precondition: categories are off",
                DomainIntelGate.hasEnabledCategories(context),
            )
            assertFalse(
                "fresh rig precondition: no live website rule",
                hasLiveWebsiteRule(rules.getActiveRules(), System.currentTimeMillis()),
            )
            sharing.upsertProfile(PairProfileSharing(pairId = SYNTHETIC_PAIR, shareAvailability = true))

            // 1. Tunnel rests off, nothing to enforce: the resting-off tunnel is held.
            var caps = journalAndCaps(recorder, journal)
            assertNotNull("the recorder journals with consent", caps)
            assertTrue(
                "resting-off tunnel with no website rule is reported held: $caps",
                MonitoringCapability.WEBSITE_FILTER in caps!!,
            )
            log("RESULT vpn=RECORDER resting_off_caps=$caps")

            // 2. A live website rule needs the tunnel, still down: the capability drops.
            rules.insert(rule)
            caps = journalAndCaps(recorder, journal)
            assertNotNull(caps)
            assertFalse(
                "a live website rule with the tunnel down must not claim WEBSITE_FILTER: $caps",
                MonitoringCapability.WEBSITE_FILTER in caps!!,
            )
            assertTrue(
                "the grant loss is in the support ledger",
                diagnostics.entries().any {
                    it.area == "permissions" && it.code == "lost_vpn"
                },
            )
            log("RESULT vpn=RECORDER rule_down_caps=$caps")

            // 3. Tunnel comes up: the capability returns.
            VpnLifecycle.start(context)
            waitUntil(60_000, "the real tunnel must establish") {
                DnsSinkholeVpnService.state == VpnEngineState.ACTIVE ||
                    DnsSinkholeVpnService.state == VpnEngineState.DEGRADED
            }
            caps = journalAndCaps(recorder, journal)
            assertNotNull(caps)
            assertTrue(
                "a live tunnel restores WEBSITE_FILTER: $caps",
                MonitoringCapability.WEBSITE_FILTER in caps!!,
            )
            assertTrue(
                "the restore is in the support ledger",
                diagnostics.entries().any {
                    it.area == "permissions" && it.code == "restored_vpn"
                },
            )
            log("RESULT vpn=RECORDER live_caps=$caps")

            // 4. Tunnel drops again past the cold-start window: the capability drops again.
            VpnLifecycle.stop(context)
            waitUntil(30_000, "the tunnel must stop") {
                DnsSinkholeVpnService.state == VpnEngineState.STOPPED
            }
            val lossesBefore = diagnostics.entries().count {
                it.area == "permissions" && it.code == "lost_vpn"
            }
            caps = journalAndCaps(recorder, journal)
            assertNotNull(caps)
            assertFalse(
                "a real tunnel drop must drop WEBSITE_FILTER: $caps",
                MonitoringCapability.WEBSITE_FILTER in caps!!,
            )
            assertEquals(
                "the drop is one more lost_vpn ledger row",
                lossesBefore + 1,
                diagnostics.entries().count {
                    it.area == "permissions" && it.code == "lost_vpn"
                },
            )
            log("RESULT vpn=RECORDER drop_caps=$caps")
            log("RESULT vpn=PASS")
        } finally {
            stopTunnelAndWait()
            runCatching { rules.getById(SYNTHETIC_RULE)?.let { rules.delete(it) } }
            insertedProfile?.let { p -> runCatching { profiles.delete(p) } }
            if (previousSharing != null) sharing.upsertProfile(previousSharing)
            else sharing.deleteProfileFor(listOf(SYNTHETIC_PAIR))
        }
    }

    private suspend fun journalAndCaps(
        recorder: com.example.myexodus.accountability.monitoring.MonitoringSnapshotRecorder,
        journal: com.example.myexodus.data.db.dao.PartnerEventJournalDao,
    ): Set<MonitoringCapability>? {
        val before = journal.dueForDelivery(0L, 0L, 10_000).map { it.eventId }.toSet()
        val startedAt = System.currentTimeMillis()
        assertTrue("the recorder must journal", recorder.record(force = true))
        val row = journal.dueForDelivery(0L, 0L, 10_000)
            .filter { it.eventId !in before && it.createdAtMs >= startedAt && it.monitoringState != null }
            .maxByOrNull { it.createdAtMs }
        assertNotNull("a new monitoring journal row must exist", row)
        return row!!.capabilitiesOrNull()
    }

    private fun awaitLivenessConfirmed(): MonitoringLiveness {
        EnforcementForegroundService.start(context)
        var last: MonitoringLiveness = MonitoringLiveness.ServiceAbsent
        val deadline = SystemClock.elapsedRealtime() + 30_000
        while (SystemClock.elapsedRealtime() < deadline) {
            last = EnforcementForegroundService.livenessSnapshot(SystemClock.elapsedRealtime())
            if (last is MonitoringLiveness.Confirmed) return last
            SystemClock.sleep(250)
        }
        throw AssertionError("monitoring liveness never confirmed under instrumentation: $last")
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

    /** The production settle window covers process start; wait it out so a down state is a
     *  real drop and not the cold-start handoff. */
    private fun awaitPastSettleWindow() {
        val waited = SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()
        val remaining = VpnLifecycle.WEBSITE_FILTER_SETTLE_WINDOW_MS + 500 - waited
        if (remaining > 0) SystemClock.sleep(remaining)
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
        const val TAG = "MyExodusVpnProbeTest"
        const val SYNTHETIC_PAIR = "vpn-capability-instrumented-pair"
        const val SYNTHETIC_PROFILE = "vpn-capability-instrumented-profile"
        const val SYNTHETIC_RULE = "vpn-capability-instrumented-rule"
    }
}
