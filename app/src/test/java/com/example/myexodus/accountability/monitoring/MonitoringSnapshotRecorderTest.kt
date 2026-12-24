package com.example.myexodus.accountability.monitoring

import android.app.Application
import android.content.Context
import androidx.room3.Room
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.accountability.serialization.AccessibilityGapCause
import com.example.myexodus.accountability.serialization.AccountabilityEventCategory
import com.example.myexodus.accountability.serialization.AccountabilityEventWire
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.accountability.serialization.MonitoringState
import com.example.myexodus.accountability.serialization.OutboxAgeBucket
import com.example.myexodus.accountability.state.AccountabilityDatabase
import com.example.myexodus.accountability.state.Outbox
import com.example.myexodus.blocking.ProtectionAuthority
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.KeyFailure
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreKeyManager
import com.example.myexodus.data.db.entity.PairProfileSharing
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.UserProfile
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * §7 Step 7 sender half (plan §4.7 / §8.9 / §8.13): the hourly-or-on-change journal, the
 * consent gate, the truthful state mapping, and the outbox-age bucket. The recorder is the
 * only writer of the Step 4 journal's monitoring rows.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class MonitoringSnapshotRecorderTest {

    private lateinit var context: Context
    private lateinit var factory: AppRulesStoreFactory
    private lateinit var recovery: RecoveryManager
    private lateinit var db: AccountabilityDatabase

    private var nowMs = START
    private var liveness: MonitoringLiveness = MonitoringLiveness.Confirmed(ProtectionAuthority.FULL)
    private var capabilities: Set<MonitoringCapability>? = MonitoringCapability.entries.toSet()
    private var accessibilityCause: AccessibilityGapCause? = AccessibilityGapCause.GRANT_OFF

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        val health = DatabaseHealthStore()
        recovery = RecoveryManager(
            context, FakeKeyManager(), ActivityLogKeyManager(context), RulesStoreKeyManager(context), health,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, health)
        db = Room.databaseBuilder(context, AccountabilityDatabase::class.java, "recorder-${System.nanoTime()}.db")
            .build()
    }

    @After
    fun tearDown() {
        db.close()
        recovery.resetAllData()
    }

    private fun recorder(categoriesEnabled: Boolean = false) = MonitoringSnapshotRecorder(
        storeFactory = factory,
        outbox = db,
        liveness = { liveness },
        capabilities = { capabilities },
        accessibilityCause = { accessibilityCause },
        categoriesEnabled = { categoriesEnabled },
        diagnostics = DiagnosticsRecorder(
            context,
            CrashReporting(context),
        ),
        now = { nowMs },
    )

    private suspend fun consent(shareAvailability: Boolean = true) {
        factory.open()!!.pairSharingDao().upsertProfile(
            PairProfileSharing(pairId = "pair-1", shareAvailability = shareAvailability),
        )
    }

    private suspend fun journalRows() =
        factory.open()!!.partnerEventJournalDao().dueForDelivery(0, nowMs, 10)

    private suspend fun lastState() = factory.open()!!.partnerLivenessDao().checkin()?.lastState

    private suspend fun seedProfile() {
        factory.open()!!.userProfileDao().insert(
            UserProfile(
                userId = "p-1", name = "Test", email = "t@example.com", phoneNumber = null,
                dateOfBirth = 0L, hasAccessibilityPermission = false,
                hasUsageStatsPermission = false, hasVpnPermission = false,
                hasNotificationPermission = false, hasDeviceAdminPermission = false,
                devicePublicKey = null, recoveryEscrowKey = null, isActive = true,
            ),
        )
    }

    private fun urlRule() = RestrictionRule(
        ruleId = "r-url", profileId = "p-1", blockedPackage = "example.com",
        targetType = "WEBSITE", isAlwaysOn = true, dailyLimitMs = 0L,
        timeRangeStart = null, timeRangeEnd = null, activeDaysOfWeek = "1111111",
        blockExpiresAt = 0L, severityLevel = "HIGH",
    )

    @Test
    fun firstRecord_journalsTheObservedState() = runTest {
        consent()

        assertTrue(recorder().record())

        val row = journalRows().single()
        assertEquals(AccountabilityEventCategory.DEVICE_STATUS_CHANGED.wire, row.category)
        assertEquals(MonitoringState.ACTIVE.wire, row.monitoringState)
        assertEquals(OutboxAgeBucket.UNDER_1H.wire, row.outboxAgeBucket)
        assertEquals(MonitoringState.ACTIVE.wire, lastState())
        assertEquals(nowMs, factory.open()!!.partnerLivenessDao().checkin()!!.lastRecordedAtMs)
    }

    @Test
    fun withoutConsent_theDebounceAdvancesButNothingIsJournaled() = runTest {
        val recorder = recorder()

        assertFalse(recorder.record())
        assertTrue(journalRows().isEmpty())
        assertEquals("the state was still observed", MonitoringState.ACTIVE.wire, lastState())

        consent()
        nowMs += 60_000
        assertFalse("an enable must not replay a transition seen while off", recorder.record())
        assertTrue(journalRows().isEmpty())
    }

    @Test
    fun stateChange_journalsImmediately_andRecoveryIsAPermissionChange() = runTest {
        consent()
        val recorder = recorder()
        recorder.record()

        liveness = MonitoringLiveness.ServiceAbsent
        nowMs += 60_000
        assertTrue("a change does not wait for the hour", recorder.record())
        val lost = journalRows().first { it.monitoringState == MonitoringState.UNAVAILABLE.wire }
        assertEquals(
            "coverage lost is a component-availability event",
            AccountabilityEventCategory.MONITORING_COMPONENT_UNAVAILABLE.wire,
            lost.category,
        )

        liveness = MonitoringLiveness.Confirmed(ProtectionAuthority.FULL)
        nowMs += 60_000
        assertTrue(recorder.record())
        val restored = journalRows().first {
            it.monitoringState == MonitoringState.ACTIVE.wire &&
                it.category == AccountabilityEventCategory.MONITORING_PERMISSION_CHANGED.wire
        }
        assertEquals(MonitoringState.ACTIVE.wire, restored.monitoringState)
    }

    @Test
    fun steadyState_journalsOncePerHour() = runTest {
        consent()
        val recorder = recorder()
        recorder.record()

        nowMs += MonitoringSnapshotRecorder.SNAPSHOT_INTERVAL_MILLIS - 1
        assertFalse(recorder.record())
        assertEquals(1, journalRows().size)

        nowMs += 1
        assertTrue(recorder.record())
        assertEquals(2, journalRows().size)
    }

    @Test
    fun force_journalsInsideTheInterval() = runTest {
        consent()
        val recorder = recorder()
        recorder.record()

        nowMs += 1_000
        assertTrue(recorder.record(force = true))
        assertEquals(2, journalRows().size)
    }

    /** §8.13 line 470: an alive-but-unverifiable service is UNKNOWN — never a claimed ACTIVE. */
    @Test
    fun unverifiableLiveness_isJournaledAsUnknown() = runTest {
        consent()
        liveness = MonitoringLiveness.Unverifiable

        recorder().record()

        assertEquals(MonitoringState.UNKNOWN.wire, journalRows().single().monitoringState)
    }

    /** Owner directive 2026-11-10: a revoke under an unchanged authority is still journaled
     *  now, carries the new grant set, and is labelled a permission change. */
    @Test
    fun capabilityLoss_underUnchangedAuthority_journalsImmediately() = runTest {
        consent()
        val recorder = recorder()
        recorder.record()

        capabilities = setOf(MonitoringCapability.ACCESSIBILITY)
        nowMs += 1_000
        assertTrue("a grant loss does not wait for the hour", recorder.record())

        val row = journalRows().first {
            it.category == AccountabilityEventCategory.MONITORING_PERMISSION_CHANGED.wire
        }
        // No website rule and no category set: the resting VPN grant is reported held
        // (2026-12-15), so the journaled set is the observed one plus WEBSITE_FILTER.
        assertEquals(
            setOf(MonitoringCapability.ACCESSIBILITY, MonitoringCapability.WEBSITE_FILTER),
            row.capabilitiesOrNull(),
        )
        assertEquals("nothing to explain stays v3", 3, row.schemaVersion)
    }

    /** Wire v4 (owner direction 2026-12-05): the snapshot where ACCESSIBILITY just dropped
     *  states why; a steady snapshot after it stays v3 so a v3 receiver keeps decoding. */
    @Test
    fun accessibilityLoss_journalsTheStatedCauseOnce() = runTest {
        consent()
        accessibilityCause = AccessibilityGapCause.GRANT_OFF
        val recorder = recorder()
        recorder.record()
        assertEquals(0, journalRows().count { it.schemaVersion == 4 })

        capabilities = MonitoringCapability.entries.toSet() - MonitoringCapability.ACCESSIBILITY
        nowMs += 1_000
        assertTrue(recorder.record())

        val lost = journalRows().single { it.schemaVersion == 4 }
        assertEquals(AccessibilityGapCause.GRANT_OFF, lost.accessibilityCauseOrNull())
        assertEquals(MonitoringState.ACTIVE.wire, lost.monitoringState)
        assertEquals(
            "the drop is a permission-change hint, not a status tick",
            AccountabilityEventCategory.MONITORING_PERMISSION_CHANGED.wire,
            lost.category,
        )

        nowMs += MonitoringSnapshotRecorder.SNAPSHOT_INTERVAL_MILLIS
        assertTrue(recorder.record(force = true))
        val steady = journalRows().maxBy { it.createdAtMs }
        assertEquals(3, steady.schemaVersion)
        assertNull(steady.accessibilityCauseOrNull())
    }

    /** A probe that cannot state the cause journals an honest v3 body: no guess on the wire. */
    @Test
    fun accessibilityLoss_withoutAStatedCause_staysV3() = runTest {
        consent()
        accessibilityCause = null
        val recorder = recorder()
        recorder.record()

        capabilities = MonitoringCapability.entries.toSet() - MonitoringCapability.ACCESSIBILITY
        nowMs += 1_000
        assertTrue(recorder.record())

        val lost = journalRows().maxBy { it.createdAtMs }
        assertEquals(3, lost.schemaVersion)
        assertNull(lost.accessibilityCauseOrNull())
    }

    /** 2026-12-24 Arsene false gap alert: the update-swap grace hides an a11y read-off as
     *  ACCESSIBILITY held, so the ledger gets one row per process naming the waiver — and
     *  none when the snapshot does not claim ACCESSIBILITY anyway. */
    @Test
    fun updateSwapWaiver_isRecordedOncePerProcessWhenAccessibilityIsClaimed() = runTest {
        consent()
        val diagnosed = DiagnosticsRecorder(context, CrashReporting(context))
        fun waivedRows() = diagnosed.entries().count {
            it.area == DiagnosticArea.PERMISSIONS.wire && it.code == "a11y_update_swap_waived"
        }
        val waived = MonitoringSnapshotRecorder(
            storeFactory = factory,
            outbox = db,
            liveness = { liveness },
            capabilities = { capabilities },
            accessibilityCause = { accessibilityCause },
            updateSwapWaived = { true },
            diagnostics = diagnosed,
            now = { nowMs },
        )
        waived.record(force = true)
        nowMs += 1_000
        waived.record(force = true)
        assertEquals("the flip guard keeps it to one row per process", 1, waivedRows())

        capabilities = MonitoringCapability.entries.toSet() - MonitoringCapability.ACCESSIBILITY
        val missing = MonitoringSnapshotRecorder(
            storeFactory = factory,
            outbox = db,
            liveness = { liveness },
            capabilities = { capabilities },
            accessibilityCause = { accessibilityCause },
            updateSwapWaived = { true },
            diagnostics = diagnosed,
            now = { nowMs },
        )
        nowMs += 1_000
        missing.record(force = true)
        assertEquals("an unclaimed accessibility is never a waiver", 1, waivedRows())
    }

    /** An unverifiable reading states no grants at all — the journal must not assert an
     *  empty set, so the body degrades to the pre-grant wire version. */
    @Test
    fun unverifiableLiveness_journalsNoGrantClaim() = runTest {
        consent()
        liveness = MonitoringLiveness.Unverifiable

        recorder().record()

        val row = journalRows().single()
        assertEquals(null, row.capabilitiesOrNull())
        assertEquals(2, row.schemaVersion)
    }

    @Test
    fun steadyGrants_withinTheInterval_doNotRetrigger() = runTest {
        consent()
        val recorder = recorder()
        recorder.record()

        nowMs += 1_000
        assertFalse(recorder.record())
        assertEquals(1, journalRows().size)
    }

    @Test
    fun degradedAuthorities_mapToDegradedAndUnavailable() = runTest {
        consent()
        liveness = MonitoringLiveness.Confirmed(ProtectionAuthority.DEGRADED_POLLING_ONLY)
        recorder().record()
        assertEquals(MonitoringState.DEGRADED.wire, journalRows().single().monitoringState)

        liveness = MonitoringLiveness.Confirmed(ProtectionAuthority.DEGRADED_NO_DETECTION)
        nowMs += 1_000
        recorder().record()
        assertEquals(
            MonitoringState.UNAVAILABLE.wire,
            journalRows().first { it.monitoringState == MonitoringState.UNAVAILABLE.wire }.monitoringState,
        )
    }

    /** Owner ruling 2026-11-11: accessibility alive keeps authority FULL, but a missing usage
     *  or overlay grant means blocking is partial — the partner pill must say DEGRADED, the
     *  same Limited verdict the user side derives from BlockingReadiness. */
    @Test
    fun usageOrOverlayGap_underFullAuthority_isJournaledAsDegraded_andRestoreIsActive() = runTest {
        consent()
        val recorder = recorder()
        recorder.record()

        for (lost in listOf(MonitoringCapability.USAGE_ACCESS, MonitoringCapability.OVERLAY)) {
            capabilities = MonitoringCapability.entries.toSet() - lost
            nowMs += 1_000
            assertTrue("$lost loss journals immediately", recorder.record())
            assertTrue(
                "the journaled row carries DEGRADED",
                journalRows().any {
                    it.monitoringState == MonitoringState.DEGRADED.wire &&
                        it.category == AccountabilityEventCategory.MONITORING_PERMISSION_CHANGED.wire
                },
            )

            capabilities = MonitoringCapability.entries.toSet()
            nowMs += 1_000
            assertTrue("restoring $lost journals the return", recorder.record())
            assertEquals(MonitoringState.ACTIVE.wire, lastState())
        }
    }

    /** The VPN grant only matters while a website rule is live — same rule as the user-side
     *  readiness chip (RestrictionRule.hasLiveWebsiteRule). */
    @Test
    fun vpnGap_degradesOnlyWhileAWebsiteRuleIsLive() = runTest {
        consent()
        seedProfile()
        capabilities = MonitoringCapability.entries.toSet() - MonitoringCapability.WEBSITE_FILTER
        val recorder = recorder()
        recorder.record()

        assertEquals(
            "no website rule: VPN consent is irrelevant",
            MonitoringState.ACTIVE.wire,
            journalRows().single().monitoringState,
        )

        factory.open()!!.restrictionRuleDao().insert(urlRule())
        nowMs += 1_000
        assertTrue(recorder.record())
        assertEquals(
            "a live website rule needs the tunnel",
            MonitoringState.DEGRADED.wire,
            journalRows().first { it.monitoringState == MonitoringState.DEGRADED.wire }.monitoringState,
        )
    }

    @Test
    fun outboxAgeBucket_usesTheOldestPendingRow() = runTest {
        consent()
        db.outboxDao().insert(
            Outbox(
                messageId = "m-old",
                eventId = 1,
                envelopeBytes = ByteArray(4),
                status = Outbox.STATUS_PENDING,
                createdAtEpochMillis = nowMs - 7L * 60 * 60 * 1000,
            ),
        )
        db.outboxDao().insert(
            Outbox(
                messageId = "m-new",
                eventId = 2,
                envelopeBytes = ByteArray(4),
                status = Outbox.STATUS_PENDING,
                createdAtEpochMillis = nowMs - 60_000,
            ),
        )

        recorder().record()

        assertEquals(
            "the oldest pending row is the bucket's basis",
            OutboxAgeBucket.SIX_TO_TWENTY_FOUR_HOURS.wire,
            journalRows().single().outboxAgeBucket,
        )
    }

    /** 2026-12-15: with no website rule and no enabled category set the tunnel rests off by
     *  design, so the probe's absent WEBSITE_FILTER is reported held — a rule-less device
     *  must neither flap the grant nor false-alarm a partner's app-only batch rule (which
     *  needs every capability). A live website rule makes the absent grant real. */
    @Test
    fun websiteFilterAbsentWhileResting_isReportedHeld_untilAWebsiteRuleNeedsIt() = runTest {
        consent()
        seedProfile()
        capabilities = MonitoringCapability.entries.toSet() - MonitoringCapability.WEBSITE_FILTER

        recorder(categoriesEnabled = true).record()
        assertEquals(
            "an enabled category set needs the tunnel",
            MonitoringCapability.entries.toSet() - MonitoringCapability.WEBSITE_FILTER,
            journalRows().maxBy { it.createdAtMs }.capabilitiesOrNull(),
        )

        nowMs += 1_000
        recorder().record()
        assertEquals(
            "the resting-off tunnel is not a lost grant",
            MonitoringCapability.entries.toSet(),
            journalRows().maxBy { it.createdAtMs }.capabilitiesOrNull(),
        )

        factory.open()!!.restrictionRuleDao().insert(urlRule())
        nowMs += 1_000
        recorder().record()
        val lost = journalRows().maxBy { it.createdAtMs }
        assertEquals(
            "a live website rule needs the tunnel",
            MonitoringCapability.entries.toSet() - MonitoringCapability.WEBSITE_FILTER,
            lost.capabilitiesOrNull(),
        )
        assertEquals(MonitoringState.DEGRADED.wire, lost.monitoringState)
    }

    @Test
    fun outboxAgeBucket_nothingPending_isUnderAnHour() = runTest {
        consent()
        db.outboxDao().insert(
            Outbox(
                messageId = "m-sent",
                eventId = 1,
                envelopeBytes = ByteArray(4),
                status = Outbox.STATUS_SENT,
                createdAtEpochMillis = nowMs - 7L * 60 * 60 * 1000,
            ),
        )

        recorder().record()

        assertEquals(OutboxAgeBucket.UNDER_1H.wire, journalRows().single().outboxAgeBucket)
    }

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }

    private companion object {
        const val START = 1_800_000_000_000L
    }
}
