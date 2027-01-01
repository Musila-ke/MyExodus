package com.example.myexodus.streaks

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.sync.PartnerSyncSignals
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.AppRulesStore
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.KeyFailure
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreKeyManager
import com.example.myexodus.data.db.entity.HabitProgress
import com.example.myexodus.data.db.entity.MilestoneEvent
import com.example.myexodus.data.db.entity.PairStreakSharing
import com.example.myexodus.data.db.entity.RecoveryStreak
import com.example.myexodus.data.db.entity.UserProfile
import com.example.myexodus.streaks.HabitRepository.OnboardingResult.Rejected.Reason
import java.io.File
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * §6/§8 Step 3 repository contract on a real Room store: onboarding writes habit + first
 * streak + milestone rows atomically (and rolls back entirely on a rejected clock), relapse
 * rolls the streak over and carries the running record forward, the idempotency window and
 * the relapse-rollback rejection behave, and — the §12 explicit verification, repo level —
 * the all-time record is never read back as the live accumulator of the new streak.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class HabitRepositoryTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var context: Context
    private lateinit var recovery: RecoveryManager
    private lateinit var healthStore: DatabaseHealthStore
    private lateinit var factory: AppRulesStoreFactory
    private lateinit var store: AppRulesStore
    private lateinit var anomalyFile: File

    private var now = TimeReadings(tWallMillis = T0, rBootMillis = 1_000, bootCount = 7)
    private lateinit var repository: HabitRepository
    private lateinit var cache: PartnerStreakCrossingCache
    private val telemetry = mutableListOf<Triple<String, String, String?>>()

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        healthStore = DatabaseHealthStore()
        recovery = RecoveryManager(
            context, FakeKeyManager(), ActivityLogKeyManager(context), RulesStoreKeyManager(context), healthStore,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, healthStore)
        store = checkNotNull(factory.open())
        anomalyFile = tmp.newFile("streak-anomalies.log")
        telemetry.clear()

        cache = PartnerStreakCrossingCache(context)
        repository = HabitRepository(
            storeFactory = factory,
            anomalyLog = StreakAnomalyLog(anomalyFile),
            readings = { now },
            scheduler = MilestoneScheduler(context, factory, readings = { now }),
            featureTelemetry = { event, outcome, reason -> telemetry += Triple(event, outcome, reason) },
            crossingCache = cache,
        )
    }

    @After
    fun tearDown() {
        store.close()
        recovery.resetAllData()
    }

    private suspend fun seedProfile() {
        store.userProfileDao().insert(
            UserProfile(
                userId = PROFILE_ID,
                name = "Test",
                email = "t@example.com",
                phoneNumber = null,
                dateOfBirth = 0L,
                hasAccessibilityPermission = false,
                hasUsageStatsPermission = false,
                hasVpnPermission = false,
                hasNotificationPermission = false,
                hasDeviceAdminPermission = false,
                devicePublicKey = null,
                recoveryEscrowKey = null,
                isActive = true,
            ),
        )
    }

    private suspend fun onboard(
        recoveryStartAt: Long = T0,
        years: Int = 2,
        severity: WithdrawalSeverity = WithdrawalSeverity.MODERATE,
        label: String = "Instagram",
    ): HabitRepository.OnboardingResult = repository.onboard(
        profileId = PROFILE_ID,
        targetIdentifier = label,
        habitDurationYears = years,
        severity = severity,
        recoveryStartAt = recoveryStartAt,
    )

    /** v16/ADR #135: nothing journals without an explicit per-(pair, habit) consent row;
     *  watermarks 0 so the emission at any test clock clears the enable bound. */
    private suspend fun seedStreakConsent(
        habitId: String,
        shareStreak: Boolean = true,
        shareRelapses: Boolean = false,
        shareMilestones: Boolean = false,
    ) {
        store.pairSharingDao().upsertStreak(
            PairStreakSharing(
                pairId = "pair-1", habitProgressId = habitId,
                shareStreak = shareStreak, shareRelapses = shareRelapses,
                shareMilestones = shareMilestones,
                streakEnabledSinceMs = 0, relapseEnabledSinceMs = 0, milestoneEnabledSinceMs = 0,
            ),
        )
    }

    @Test
    fun onboard_writesHabitAnchorAndMilestones_andEmitsState() = runBlocking {
        seedProfile()
        val result = onboard(recoveryStartAt = T0 - StreakTimer.DAY_MS) as HabitRepository.OnboardingResult.Ready
        val state = result.state

        // ADR #392: an earlier-day pick credits the whole span since the picked instant.
        assertEquals(StreakTimer.DAY_MS, state.currentStreakElapsedMs)
        assertEquals(StreakTimer.DAY_MS, state.allTimeMaxElapsedMs)
        assertEquals(1, state.currentDay)
        assertEquals(T0 - StreakTimer.DAY_MS, state.recoveryStartAt)
        assertEquals(WithdrawalSeverity.MODERATE, state.severity)
        assertEquals(WithdrawalCurve.weeks(2, WithdrawalSeverity.MODERATE), state.withdrawalWeeks)
        assertEquals(state, repository.state.value)

        val habit = store.habitProgressDao().getById(state.habitId)!!
        assertEquals("MODERATE", habit.onboardingSeverityLevel)
        assertEquals(2, habit.habitDurationYears)
        assertEquals(0, habit.totalRelapses)
        assertNull(habit.lastRelapseTimestamp)
        assertEquals(StreakTimer.DAY_MS, habit.allTimeMaxStreakElapsedMs)

        val streak = store.recoveryStreakDao().getActiveStreak(state.habitId)!!
        assertEquals(state.streakId, streak.streakId)
        assertEquals(T0, streak.tWallLastObserved)
        assertEquals(1_000L, streak.rBootLastObserved)
        assertEquals(7L, streak.bootCountLastObserved)
        assertEquals(StreakTimer.DAY_MS, streak.currentStreakElapsedMs)

        val milestones = store.milestoneEventDao().getForStreak(state.streakId)
        assertEquals(listOf(7, 30, 90, 180, 365), milestones.map { it.milestoneDay })
        assertTrue(milestones.all { it.achievedAt == null && it.notificationSentAt == null && it.acknowledgedAt == null })
    }

    @Test
    fun onboard_sameDayPick_countsFromTheExactSetupMoment() = runBlocking {
        seedProfile()
        val result = onboard(recoveryStartAt = localStartOfDay(T0)) as HabitRepository.OnboardingResult.Ready
        val state = result.state

        // ADR #392: picking today (even the day's own midnight) does not credit midnight→now;
        // the streak starts at the exact setup moment.
        assertEquals(0L, state.currentStreakElapsedMs)
        assertEquals(1, state.currentDay)
        assertEquals(T0, state.recoveryStartAt)
    }

    @Test
    fun onboard_backdatedPick_creditsWholeDays_andQuietStampsCrossedMilestones() = runBlocking {
        seedProfile()
        val pick = localStartOfDay(T0 - 31 * StreakTimer.DAY_MS)
        val startedAt = (onboard(recoveryStartAt = pick) as HabitRepository.OnboardingResult.Ready).state
        val habitId = startedAt.habitId
        val streakId = startedAt.streakId

        // Credit is the whole span since the picked instant — 31 whole days here.
        assertEquals(T0 - pick, startedAt.currentStreakElapsedMs)
        assertEquals(31, startedAt.currentDay)
        assertEquals(pick, startedAt.recoveryStartAt)

        // 7 and 30 were crossed by the backdate: stamped achieved+notified+acknowledged at once
        // so neither the splash card nor the local notification ever surfaces them.
        val milestones = store.milestoneEventDao().getForStreak(streakId)
        val achieved = milestones.filter { it.achievedAt != null }
        assertEquals(listOf(7, 30), achieved.map { it.milestoneDay })
        assertTrue(achieved.all { it.achievedAt == T0 && it.notificationSentAt == T0 && it.acknowledgedAt == T0 })
        assertTrue(milestones.filter { it.milestoneDay >= 90 }.all { it.achievedAt == null })
        // Quiet-stamped rows never enter the splash-dialog queue either.
        assertTrue(repository.pendingMilestoneDialogs().isEmpty())

        // A sharing partner is never told about history: even with milestone sharing on,
        // evaluating the credited streak journals no MILESTONE_REACHED.
        seedStreakConsent(habitId, shareMilestones = true)
        repository.evaluate(habitId)
        assertTrue(journalRows().none { it.kind == EventPayload.TYPE_MILESTONE_REACHED })

        // The next rung the streak has not reached yet still fires normally when its day comes.
        now = TimeReadings(
            tWallMillis = T0 + 59 * StreakTimer.DAY_MS,
            rBootMillis = 1_000 + 59 * StreakTimer.DAY_MS,
            bootCount = 7,
        )
        repository.evaluate(habitId)
        val reached = journalRows().single { it.kind == EventPayload.TYPE_MILESTONE_REACHED }
        // The snapshot carries the streak's whole achieved ladder: quiet 7/30 plus the new 90.
        assertEquals("7,30,90", reached.milestonesReached)
        val day90 = store.milestoneEventDao().get(streakId, 90)!!
        assertEquals(now.tWallMillis, day90.achievedAt)
        assertNull("a future rung is not quiet-stamped — the alerter still surfaces it", day90.notificationSentAt)
        assertEquals(T0, store.milestoneEventDao().get(streakId, 7)!!.achievedAt)
    }

    @Test
    fun logRelapse_backdated_creditsTheNewStreak_andQuietStampsItsMilestones() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()
        seedStreakConsent(habitId, shareRelapses = true, shareMilestones = true)

        now = TimeReadings(
            tWallMillis = T0 + 40 * StreakTimer.DAY_MS,
            rBootMillis = 1_000 + 40 * StreakTimer.DAY_MS,
            bootCount = 7,
        )
        val result = repository.logRelapse(habitId, backdatedRelapseAt = T0 + 10 * StreakTimer.DAY_MS)
            as HabitRepository.RelapseResult.RolledOver
        val state = result.state

        // The new streak starts at the relapse time and credits the 30 days since it.
        assertEquals(T0 + 10 * StreakTimer.DAY_MS, state.recoveryStartAt)
        assertEquals(30 * StreakTimer.DAY_MS, state.currentStreakElapsedMs)
        assertEquals(30, state.currentDay)

        val milestones = store.milestoneEventDao().getForStreak(state.streakId)
        assertEquals(listOf(7, 30), milestones.filter { it.achievedAt != null }.map { it.milestoneDay })
        assertTrue(
            milestones.filter { it.achievedAt != null }
                .all { it.notificationSentAt == now.tWallMillis && it.acknowledgedAt == now.tWallMillis },
        )
        assertTrue(milestones.filter { it.milestoneDay >= 90 }.all { it.achievedAt == null })

        // The relapse event carries the ended streak's 40 displayed days and the new streak's 30.
        val relapse = journalRows().single { it.kind == EventPayload.TYPE_RELAPSE_RECORDED }
        assertEquals(40, relapse.endedDays)
        assertEquals(30, relapse.daysFree)
        // Only the old streak's ordinary 7/30 crossings journal (its catch-up evaluation at
        // 40 days); the rollover streak's already-crossed milestones add no rows.
        assertEquals(2, journalRows().count { it.kind == EventPayload.TYPE_MILESTONE_REACHED })
    }

    @Test
    fun pendingMilestoneDialogs_coverEveryHabit_andAcknowledgeOfAnUnfocusedOneNeverSwapsDisplay() = runBlocking {
        seedProfile()
        val first = (onboard(recoveryStartAt = T0, label = "Instagram") as HabitRepository.OnboardingResult.Ready).state
        val second = (onboard(recoveryStartAt = T0, label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state
        assertTrue(repository.pendingMilestoneDialogs().isEmpty())

        now = TimeReadings(
            tWallMillis = T0 + 7 * StreakTimer.DAY_MS,
            rBootMillis = 1_000 + 7 * StreakTimer.DAY_MS,
            bootCount = 7,
        )
        repository.evaluate(first.habitId)
        repository.evaluate(second.habitId)

        // The focused habit never changed while the unfocused one crossed its rung.
        assertEquals(second.habitId, repository.state.value?.habitId)

        // Every habit's achieved-but-unacknowledged milestone is queued, in DAO display order
        // (target_identifier NOCASE — "Betting apps" sorts before "Instagram").
        val pending = repository.pendingMilestoneDialogs()
        assertEquals(listOf(second.habitId, first.habitId), pending.map { it.habitId })
        assertEquals(listOf("Betting apps", "Instagram"), pending.map { it.habitLabel })
        assertTrue(pending.all { it.milestoneDays == listOf(7) && it.achievedDays == setOf(7) })

        // Acknowledging the unfocused habit's dialog clears it and never swaps the display.
        repository.acknowledgeMilestone(first.habitId, 7)
        assertEquals(listOf(second.habitId), repository.pendingMilestoneDialogs().map { it.habitId })
        assertEquals(second.habitId, repository.state.value?.habitId)

        repository.acknowledgeMilestone(second.habitId, 7)
        assertTrue(repository.pendingMilestoneDialogs().isEmpty())
        assertEquals(second.habitId, repository.state.value?.habitId)
    }

    @Test
    fun onboard_rejectsInvalidInputs_andWritesNothing() = runBlocking {
        seedProfile()

        val future = onboard(recoveryStartAt = T0 + 1)
        assertEquals(
            HabitRepository.OnboardingResult.Rejected(Reason.START_IN_FUTURE),
            future,
        )
        assertEquals(
            HabitRepository.OnboardingResult.Rejected(Reason.INVALID_DURATION),
            onboard(years = -1),
        )

        val implausibleNow = TimeReadings(
            tWallMillis = StreakTimer.APP_RELEASE_EPOCH_MS - 2 * StreakTimer.DAY_MS,
            rBootMillis = 1_000,
            bootCount = 7,
        )
        now = implausibleNow
        assertEquals(
            HabitRepository.OnboardingResult.Rejected(Reason.IMPLAUSIBLE_CLOCK),
            onboard(recoveryStartAt = implausibleNow.tWallMillis),
        )

        assertTrue(store.habitProgressDao().observeByProfile(PROFILE_ID).first().isEmpty())
        assertNull(repository.state.value)
        // Both first-anchor rejections are §14 anomaly events, not silent no-ops.
        assertTrue(anomalyFile.readText().contains("type=FIRST_ANCHOR_IMPLAUSIBLE"))
    }

    @Test
    fun refreshActive_resolvesTheActiveProfilesHabit_andEvaluatesIt() = runBlocking {
        seedProfile()
        onboard()

        now = TimeReadings(tWallMillis = T0 + 120_000, rBootMillis = 121_000, bootCount = 7)
        val refreshed = repository.refreshActive()!!

        assertEquals(120_000L, refreshed.currentStreakElapsedMs)
        assertEquals(refreshed, repository.state.value)
        assertEquals(120_000L, store.recoveryStreakDao().getActiveStreak(refreshed.habitId)!!.currentStreakElapsedMs)
    }

    @Test
    fun refreshActive_withoutAProfileOrHabit_returnsNullAndWritesNothing() = runBlocking {
        assertNull(repository.refreshActive())

        // Profile but no habit: still null, and nothing was created.
        seedProfile()
        assertNull(repository.refreshActive())
        assertNull(repository.state.value)
        assertTrue(store.habitProgressDao().observeByProfile(PROFILE_ID).first().isEmpty())
    }

    /**
     * The Home milestone section's error state depends on this being observable: a read that
     * cannot open the store must be distinguishable from one that has not finished yet
     * ([resolved] stays false for both), and a later definite read must clear it.
     */
    @Test
    fun refreshActive_storeUnavailable_reportsLoadFailed_whichTheNextResolvedReadClears() = runBlocking {
        seedProfile()
        onboard()
        store.close()
        // A directory where the database file belongs: the open fails with a cant-open
        // SQLiteException (not corruption — that path rebuilds and recovers), which is exactly
        // the factory's defined "null open" state.
        val dbFile = context.getDatabasePath(AppRulesStoreFactory.DB_NAME)
        deleteStoreFiles(dbFile)
        assertTrue(dbFile.mkdirs())
        val blockedFactory = AppRulesStoreFactory(context, recovery, healthStore)
        val blocked = HabitRepository(
            storeFactory = blockedFactory,
            anomalyLog = StreakAnomalyLog(anomalyFile),
            readings = { now },
            scheduler = MilestoneScheduler(context, blockedFactory, readings = { now }),
        )

        assertNull(blocked.refreshActive())
        assertTrue("a failed open is the error state, not a pending one", blocked.loadFailed.value)
        assertTrue(!blocked.resolved.value)

        // Heal: the next open builds a fresh store (no profile), which is a definite answer —
        // the error clears and the repository resolves to "nothing set up".
        deleteStoreFiles(dbFile)
        assertNull(blocked.refreshActive())
        assertTrue(blocked.resolved.value)
        assertTrue(!blocked.loadFailed.value)
    }

    private fun deleteStoreFiles(dbFile: File) {
        listOf("", "-journal", "-wal", "-shm").forEach { File(dbFile.path + it).deleteRecursively() }
    }

    /**
     * F39-3: a store that opened successfully can still fail mid-call (closed pool, I/O,
     * corruption surfacing in a DAO). Alarm receivers and widget actions call these entry
     * points from background components where an uncaught exception kills the process, so
     * each must return its defined failure result — cancellation excepted, it must propagate.
     */
    @Test
    fun storeFailureAfterOpen_mapsToTheDefinedFailureResult_atEveryEntryPoint() = runBlocking {
        seedProfile()
        onboard()
        val habitId = checkNotNull(repository.state.value).habitId
        val last = repository.state.value
        store.close() // the factory still returns its cached handle; every DAO call throws

        assertEquals(HabitRepository.RelapseResult.StoreUnavailable, repository.logRelapse(habitId))
        assertEquals(HabitRepository.RenameResult.StoreUnavailable, repository.renameHabit(habitId, "x"))
        assertEquals(HabitRepository.DeleteResult.StoreUnavailable, repository.deleteHabit(habitId))
        assertEquals(emptyList<HabitSummary>(), repository.habits())
        assertNull(repository.sharingMatrix())
        assertEquals(last, repository.evaluate(habitId))
        assertEquals(last, repository.selectHabit(habitId))
        assertFalse(repository.setPairStreakSharing("pair-1", habitId, true, true, true))
        assertFalse(repository.setPairProfileSharing("pair-1", shareCheckIns = true, shareRecovery = false))
        repository.acknowledgeMilestone(habitId, 7) // must return, not throw
        assertEquals(last, repository.refreshActive())
        assertTrue("a read that threw is the error state, not a pending one", repository.loadFailed.value)
    }

    /**
     * App-lock gate (2026-11-16 crash): a widget action runs with the app backgrounded, so the
     * vault is locked when it fires and [AppRulesStoreFactory.open] throws
     * [com.example.myexodus.data.db.VaultLockedException]. Every entry point must still return
     * its defined failure result — an uncaught throw killed the process and XOS then cleared
     * the accessibility service.
     */
    @Test
    fun lockedVault_mapsToTheDefinedFailureResult_atEveryEntryPoint() = runBlocking {
        seedProfile()
        onboard()
        val habitId = checkNotNull(repository.state.value).habitId
        val lockedFactory = AppRulesStoreFactory(
            context, recovery, healthStore, vaultAccessAllowed = { false },
        )
        val locked = HabitRepository(
            storeFactory = lockedFactory,
            anomalyLog = StreakAnomalyLog(anomalyFile),
            readings = { now },
            scheduler = MilestoneScheduler(context, lockedFactory, readings = { now }),
        )

        assertEquals(HabitRepository.RelapseResult.StoreUnavailable, locked.logRelapse(habitId))
        assertEquals(HabitRepository.RenameResult.StoreUnavailable, locked.renameHabit(habitId, "x"))
        assertEquals(HabitRepository.DeleteResult.StoreUnavailable, locked.deleteHabit(habitId))
        assertEquals(emptyList<HabitSummary>(), locked.habits())
        assertNull(locked.sharingMatrix())
        assertNull(locked.evaluate(habitId))
        assertNull(locked.selectHabit(habitId))
        assertFalse(locked.setPairStreakSharing("pair-1", habitId, true, true, true))
        assertFalse(locked.setPairProfileSharing("pair-1", shareCheckIns = true, shareRecovery = false))
        locked.acknowledgeMilestone(habitId, 7) // must return, not throw
        assertNull(locked.refreshActive())
        assertTrue("a gated read is the error state, not a pending one", locked.loadFailed.value)
        assertEquals(
            HabitRepository.OnboardingResult.Rejected(Reason.STORE_UNAVAILABLE),
            locked.onboard(PROFILE_ID, "X", 2, WithdrawalSeverity.MODERATE, T0 - 1_000),
        )
    }

    @Test
    fun secondOnboard_selectsTheNewHabit_andLeavesTheFirstUntouched() = runBlocking {
        seedProfile()
        val first = (onboard() as HabitRepository.OnboardingResult.Ready).state
        val second = (onboard(label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state

        // The user sees the habit they just created.
        assertEquals("Betting apps", second.targetLabel)
        assertEquals(second, repository.state.value)

        val summaries = repository.habits()
        assertEquals(listOf("Betting apps", "Instagram"), summaries.map { it.label })
        assertTrue(summaries.single { it.habitId == second.habitId }.isSelected)
        assertTrue(!summaries.single { it.habitId == first.habitId }.isSelected)

        // The first habit keeps its own streak and milestone rows — nothing was rewritten.
        assertNotNull(store.recoveryStreakDao().getActiveStreak(first.habitId))
        assertEquals(5, store.milestoneEventDao().getForStreak(first.streakId).size)
    }

    @Test
    fun selectHabit_switchesTheDisplayedState_andTheChoiceSurvivesAFreshRepository() = runBlocking {
        seedProfile()
        val first = (onboard() as HabitRepository.OnboardingResult.Ready).state
        onboard(label = "Betting apps")

        val switched = repository.selectHabit(first.habitId)!!

        assertEquals("Instagram", switched.targetLabel)
        assertEquals(switched, repository.state.value)

        // Persisted as a row flag, not memory: a fresh instance (app relaunch) resolves the
        // same habit without any re-selection.
        val relaunched = HabitRepository(
            storeFactory = factory,
            anomalyLog = StreakAnomalyLog(anomalyFile),
            readings = { now },
            scheduler = MilestoneScheduler(context, factory, readings = { now }),
        )
        assertEquals("Instagram", relaunched.refreshActive()!!.targetLabel)
    }

    @Test
    fun evaluate_ofANonDisplayedHabit_advancesItWithoutSwappingTheDisplayedState() = runBlocking {
        seedProfile()
        val first = (onboard() as HabitRepository.OnboardingResult.Ready).state
        val second = (onboard(label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state

        now = TimeReadings(
            tWallMillis = T0 + 7 * StreakTimer.DAY_MS,
            rBootMillis = 1_000 + 7 * StreakTimer.DAY_MS,
            bootCount = 7,
        )
        val evaluated = repository.evaluate(first.habitId)!!

        // The background habit's evaluation persists and stamps its milestone (alarm path)…
        assertEquals(first.habitId, evaluated.habitId)
        assertEquals(7 * StreakTimer.DAY_MS, evaluated.currentStreakElapsedMs)
        assertEquals(
            7 * StreakTimer.DAY_MS,
            store.recoveryStreakDao().getActiveStreak(first.habitId)!!.currentStreakElapsedMs,
        )
        assertNotNull(store.milestoneEventDao().get(first.streakId, 7)!!.achievedAt)

        // …but the UI keeps showing the selected habit — an alarm firing is not a user switch.
        assertEquals(second.habitId, repository.state.value!!.habitId)
    }

    @Test
    fun evaluate_advancesByMonotonicDelta_raisesRecord_andPersistsAnchor() = runBlocking {
        seedProfile()
        val habitId = (onboard() as HabitRepository.OnboardingResult.Ready).state.habitId

        now = TimeReadings(tWallMillis = T0 + 999_000, rBootMillis = 61_000, bootCount = 7)
        val advanced = repository.evaluate(habitId)!!

        assertEquals(60_000L, advanced.currentStreakElapsedMs)
        assertEquals(60_000L, advanced.allTimeMaxElapsedMs)
        // Still inside the first 24h: the ordinal display stays Day 1.
        assertEquals(1, advanced.currentDay)
        assertEquals(advanced, repository.state.value)

        val streak = store.recoveryStreakDao().getActiveStreak(habitId)!!
        assertEquals(60_000L, streak.currentStreakElapsedMs)
        assertEquals(1L, streak.rowVersion)
        assertEquals(now.tWallMillis, streak.tWallLastObserved)
        assertEquals(60_000L, store.habitProgressDao().getById(habitId)!!.allTimeMaxStreakElapsedMs)

        // Re-evaluating with no clock movement changes nothing.
        assertEquals(60_000L, repository.evaluate(habitId)!!.currentStreakElapsedMs)
    }

    @Test
    fun evaluate_backwardClockAfterReboot_holdsValue_andLogsAnomaly() = runBlocking {
        seedProfile()
        val habitId = (onboard() as HabitRepository.OnboardingResult.Ready).state.habitId

        now = TimeReadings(tWallMillis = T0 - 3_600_000, rBootMillis = 500, bootCount = 8)
        val held = repository.evaluate(habitId)!!

        assertEquals(0L, held.currentStreakElapsedMs)
        assertEquals(0L, store.recoveryStreakDao().getActiveStreak(habitId)!!.rowVersion)
        assertTrue(anomalyFile.readText().contains("type=BACKWARD_CLOCK_AFTER_REBOOT"))
    }

    @Test
    fun evaluate_whenTheAnomalyLogCannotBeWritten_stillSettlesAndHolds() = runBlocking {
        // Finding #13 (2026-10-16): the backward-clock path appends its anomaly from inside
        // the evaluation write transaction — an I/O failure there must drop the evidence
        // line, not roll back the hold (or throw into the caller's scope).
        seedProfile()
        val habitId = (onboard() as HabitRepository.OnboardingResult.Ready).state.habitId
        anomalyFile.delete()
        anomalyFile.mkdirs()
        assertTrue("fixture must occupy the log path", anomalyFile.isDirectory)

        now = TimeReadings(tWallMillis = T0 - 3_600_000, rBootMillis = 500, bootCount = 8)
        val held = repository.evaluate(habitId)!!

        assertEquals(0L, held.currentStreakElapsedMs)
        assertEquals(0L, store.recoveryStreakDao().getActiveStreak(habitId)!!.rowVersion)
    }

    @Test
    fun logRelapse_rollsOver_carriesRecordForward_andPreCreatesNewMilestones() = runBlocking {
        seedProfile()
        val firstStreakId = (onboard() as HabitRepository.OnboardingResult.Ready).state.streakId

        now = TimeReadings(tWallMillis = T0 + 5 * StreakTimer.DAY_MS, rBootMillis = 1_000 + 5 * StreakTimer.DAY_MS, bootCount = 7)
        // 5 completed days = the displayed count (ADR #176).
        assertEquals(5, repository.evaluate(habitIdOf())!!.currentDay)

        val result = repository.logRelapse(habitIdOf()) as HabitRepository.RelapseResult.RolledOver
        val state = result.state

        // REQ-18 edge: the new streak restarts at Day 1 — never 0 (ADR #128).
        assertEquals(0L, state.currentStreakElapsedMs)
        assertEquals(1, state.currentDay)
        assertEquals(5 * StreakTimer.DAY_MS, state.allTimeMaxElapsedMs)
        assertEquals(WithdrawalCurve.weeks(2, WithdrawalSeverity.MODERATE), state.withdrawalWeeks)
        assertTrue(state.streakId != firstStreakId)
        assertEquals(state, repository.state.value)

        val ended = store.recoveryStreakDao().getById(firstStreakId)!!
        assertEquals(now.tWallMillis, ended.relapsedAt)
        assertEquals(7L, ended.relapseBootCount)
        assertEquals(now.rBootMillis, ended.relapseElapsedRealtimeMs)

        val habit = store.habitProgressDao().getById(state.habitId)!!
        assertEquals(1, habit.totalRelapses)
        assertEquals(now.tWallMillis, habit.lastRelapseTimestamp)
        assertEquals(5 * StreakTimer.DAY_MS, habit.allTimeMaxStreakElapsedMs)

        val newStreak = store.recoveryStreakDao().getActiveStreak(state.habitId)!!
        assertEquals(state.streakId, newStreak.streakId)
        assertEquals(now.tWallMillis, newStreak.recoveryStartAt)
        assertEquals(0L, newStreak.currentStreakElapsedMs)

        // Both streaks keep their own 7/30/90 rows (§5 Decision 8).
        assertEquals(5, store.milestoneEventDao().getForStreak(firstStreakId).size)
        val fresh = store.milestoneEventDao().getForStreak(state.streakId)
        assertEquals(listOf(7, 30, 90, 180, 365), fresh.map { it.milestoneDay })
        assertTrue(fresh.all { it.achievedAt == null && it.notificationSentAt == null })
    }

    @Test
    fun logRelapse_earlierThanStreakStart_isRejected_andNothingRolls() = runBlocking {
        seedProfile()
        val streakId = (onboard() as HabitRepository.OnboardingResult.Ready).state.streakId

        val result = repository.logRelapse(habitIdOf(), backdatedRelapseAt = T0 - 1)

        assertEquals(HabitRepository.RelapseResult.RejectedBeforeStreakStart, result)
        val active = store.recoveryStreakDao().getActiveStreak(habitIdOf())!!
        assertEquals(streakId, active.streakId)
        assertNull(active.relapsedAt)
        assertEquals(0, store.habitProgressDao().getById(habitIdOf())!!.totalRelapses)
        assertTrue(anomalyFile.readText().contains("type=RELAPSE_ROLLBACK_REJECTED"))
    }

    @Test
    fun logRelapse_insideIdempotencyWindow_isIgnored() = runBlocking {
        seedProfile()
        onboard()

        assertTrue(repository.logRelapse(habitIdOf()) is HabitRepository.RelapseResult.RolledOver)
        assertEquals(HabitRepository.RelapseResult.DuplicateIgnored, repository.logRelapse(habitIdOf()))

        // Exactly two streaks exist: the original and the one rollover — no third from the tap.
        assertEquals(2, store.recoveryStreakDao().getByHabit(habitIdOf()).size)
        assertEquals(1, store.habitProgressDao().getById(habitIdOf())!!.totalRelapses)
    }

    /** #7: one metadata-only outcome per flow terminal — the reason code travels, the label
     *  and every user value never do. */
    @Test
    fun featureTelemetry_reportsEachFlowTerminal_metadataOnly() = runBlocking {
        seedProfile()

        assertTrue(onboard(years = -1) is HabitRepository.OnboardingResult.Rejected)
        assertEquals(
            listOf(Triple("streak_create", "rejected", "INVALID_DURATION")),
            telemetry.toList(),
        )

        telemetry.clear()
        onboard(label = "A very private label")
        assertEquals(listOf(Triple("streak_create", "ok", null)), telemetry.toList())

        telemetry.clear()
        repository.logRelapse(habitIdOf())
        repository.logRelapse(habitIdOf())
        assertEquals(
            listOf(
                Triple("relapse_log", "ok", null),
                Triple("relapse_log", "ignored", "duplicate"),
            ),
            telemetry.toList(),
        )
    }

    /** Observability directive 2026-12-22: a streak anomaly still lands in the local file
     *  (deep evidence) and now also emits a closed-token ledger outcome. */
    @Test
    fun streakAnomaly_isReportedToTelemetry_closedTokensOnly() = runBlocking {
        seedProfile()
        onboard()
        telemetry.clear()

        val rejected = repository.logRelapse(habitIdOf(), backdatedRelapseAt = T0 - 1)
        assertTrue(rejected is HabitRepository.RelapseResult.RejectedBeforeStreakStart)
        assertTrue(anomalyFile.readText().contains("RELAPSE_ROLLBACK_REJECTED"))
        assertEquals(
            listOf(
                Triple("streak_anomaly", "relapse_rollback_rejected", "rejected_invalid_input"),
                Triple("relapse_log", "rejected", "before_streak_start"),
            ),
            telemetry.toList(),
        )
    }

    @Test
    fun newStreak_recordIsNeverReadBackAsTheLiveAccumulator() = runBlocking {
        seedProfile()
        onboard(years = 0, severity = WithdrawalSeverity.MILD)

        now = TimeReadings(tWallMillis = T0 + 90_000, rBootMillis = 91_000, bootCount = 7)
        assertEquals(90_000L, repository.evaluate(habitIdOf())!!.allTimeMaxElapsedMs)
        val rolled = repository.logRelapse(habitIdOf()) as HabitRepository.RelapseResult.RolledOver
        assertEquals(90_000L, rolled.state.allTimeMaxElapsedMs)
        assertEquals(0L, rolled.state.currentStreakElapsedMs)

        now = TimeReadings(tWallMillis = T0 + 95_000, rBootMillis = 96_000, bootCount = 7)
        val live = repository.evaluate(habitIdOf())!!

        // The §12 explicit verification: the 90s record stays a record; the live accumulator
        // reflects only the new streak's 5s.
        assertEquals(5_000L, live.currentStreakElapsedMs)
        assertEquals(90_000L, live.allTimeMaxElapsedMs)
        val streak = store.recoveryStreakDao().getActiveStreak(habitIdOf())!!
        assertEquals(5_000L, streak.currentStreakElapsedMs)
        assertEquals(90_000L, store.habitProgressDao().getById(habitIdOf())!!.allTimeMaxStreakElapsedMs)
    }

    @Test
    fun evaluate_stampsFirstCrossingOnly_andSurfacesMilestonesInState() = runBlocking {
        seedProfile()
        val streakId = (onboard() as HabitRepository.OnboardingResult.Ready).state.streakId

        now = TimeReadings(tWallMillis = T0 + 7 * StreakTimer.DAY_MS, rBootMillis = 1_000 + 7 * StreakTimer.DAY_MS, bootCount = 7)
        val crossed = repository.evaluate(habitIdOf())!!
        val achieved = crossed.milestones.single { it.milestoneDay == 7 }
        assertEquals(now.tWallMillis, achieved.achievedAt)
        assertNull(achieved.acknowledgedAt)
        assertTrue(crossed.milestones.filter { it.milestoneDay != 7 }.all { it.achievedAt == null })

        // §6 step 8 first crossing: a later evaluation never re-stamps it — the achievement
        // time stays the crossing, not the latest evaluation.
        now = TimeReadings(tWallMillis = T0 + 8 * StreakTimer.DAY_MS, rBootMillis = 1_000 + 8 * StreakTimer.DAY_MS, bootCount = 7)
        val later = repository.evaluate(habitIdOf())!!
        assertEquals(achieved.achievedAt, later.milestones.single { it.milestoneDay == 7 }.achievedAt)
        assertEquals(achieved.achievedAt, store.milestoneEventDao().get(streakId, 7)!!.achievedAt)
    }

    @Test
    fun evaluate_backfillsRungsTheStreakPredates() = runBlocking {
        seedProfile()
        val streakId = (onboard() as HabitRepository.OnboardingResult.Ready).state.streakId

        // A streak created before the ladder grew (or restored from an old backup) has only
        // the original three rows; the first evaluation after the upgrade must add the rest.
        store.milestoneEventDao().deleteAll()
        assertTrue(store.milestoneEventDao().getForStreak(streakId).isEmpty())

        now = TimeReadings(
            tWallMillis = T0 + 100 * StreakTimer.DAY_MS,
            rBootMillis = 1_000 + 100 * StreakTimer.DAY_MS,
            bootCount = 7,
        )
        val state = repository.evaluate(habitIdOf())!!

        val rows = store.milestoneEventDao().getForStreak(streakId)
        assertEquals(listOf(7, 30, 90, 180, 365), rows.map { it.milestoneDay })
        assertEquals(listOf(7, 30, 90), rows.filter { it.achievedAt != null }.map { it.milestoneDay })
        assertEquals(5, state.milestones.size)
    }

    @Test
    fun acknowledgeMilestone_clearsTheCard_andNeverPreAcknowledgesUnachievedRows() = runBlocking {
        seedProfile()
        onboard()

        // Dismissing before the day is reached affects nothing (the DAO guard): the tap could
        // only come from a stale render, and the future splash card must not be suppressed.
        repository.acknowledgeMilestone(habitIdOf(), 7)
        assertNull(store.milestoneEventDao().get(streakIdOf(), 7)!!.acknowledgedAt)

        now = TimeReadings(tWallMillis = T0 + 7 * StreakTimer.DAY_MS, rBootMillis = 1_000 + 7 * StreakTimer.DAY_MS, bootCount = 7)
        repository.evaluate(habitIdOf())
        assertEquals(1, repository.state.value!!.milestones.count { it.achievedAt != null && it.acknowledgedAt == null })

        repository.acknowledgeMilestone(habitIdOf(), 7)

        assertEquals(now.tWallMillis, store.milestoneEventDao().get(streakIdOf(), 7)!!.acknowledgedAt)
        assertTrue(repository.state.value!!.milestones.none { it.achievedAt != null && it.acknowledgedAt == null })
    }

    @Test
    fun twoStreaks_achieveAndAcknowledgeTheirOwnMilestonesIndependently() = runBlocking {
        seedProfile()
        onboard()
        val firstStreakId = streakIdOf()

        now = TimeReadings(tWallMillis = T0 + 7 * StreakTimer.DAY_MS, rBootMillis = 1_000 + 7 * StreakTimer.DAY_MS, bootCount = 7)
        repository.evaluate(habitIdOf())
        repository.acknowledgeMilestone(habitIdOf(), 7)
        val firstAckedAt = store.milestoneEventDao().get(firstStreakId, 7)!!.acknowledgedAt
        assertTrue(firstAckedAt != null)

        now = TimeReadings(tWallMillis = now.tWallMillis + 3_600_000, rBootMillis = now.rBootMillis + 3_600_000, bootCount = 7)
        repository.logRelapse(habitIdOf())
        val secondStreakId = streakIdOf()
        assertTrue(secondStreakId != firstStreakId)

        now = TimeReadings(tWallMillis = now.tWallMillis + 7 * StreakTimer.DAY_MS, rBootMillis = now.rBootMillis + 7 * StreakTimer.DAY_MS, bootCount = 7)
        val secondState = repository.evaluate(habitIdOf())!!

        // Streak 1's acknowledgement never leaks: the second streak's Day 7 shows its own card.
        assertEquals(1, secondState.milestones.count { it.achievedAt != null && it.acknowledgedAt == null })

        repository.acknowledgeMilestone(habitIdOf(), 7)
        assertNotNull(store.milestoneEventDao().get(secondStreakId, 7)!!.acknowledgedAt)
        assertEquals(firstAckedAt, store.milestoneEventDao().get(firstStreakId, 7)!!.acknowledgedAt)
    }

    // --- Partner-visible activity hooks (partner-activity plan Appendix A.3) -----------------

    @Test
    fun evaluate_dayCrossing_journalsOneStreakUpdated_forThatDayOnly() = runBlocking {
        seedProfile()
        onboard()
        seedStreakConsent(habitIdOf())

        now = TimeReadings(tWallMillis = T0 + StreakTimer.DAY_MS, rBootMillis = RB0 + StreakTimer.DAY_MS, bootCount = 7)
        // One completed day = the count the user's own surfaces show (ADR #176).
        assertEquals(1, repository.evaluate(habitIdOf())!!.currentDay)

        val rows = journalRows()
        assertEquals(listOf(EventPayload.TYPE_STREAK_UPDATED), rows.map { it.kind })
        assertEquals(1, rows.single().daysFree)

        // Re-evaluating inside the same day adds nothing — the gate is the day boundary.
        now = TimeReadings(tWallMillis = T0 + StreakTimer.DAY_MS + 60_000, rBootMillis = RB0 + StreakTimer.DAY_MS + 60_000, bootCount = 7)
        repository.evaluate(habitIdOf())
        assertEquals(1, journalRows().size)
    }

    // --- Register #17 (owner-approved 2026-11-23): the non-vault crossing hint ---------------

    @Test
    fun evaluate_recordsTheNextCrossingHint_forASharedStreak() = runBlocking {
        seedProfile()
        onboard()
        seedStreakConsent(habitIdOf())
        now = TimeReadings(tWallMillis = T0 + 5_000, rBootMillis = RB0 + 5_000, bootCount = 7)

        repository.evaluate(habitIdOf())

        val hint = checkNotNull(cache.entry(habitIdOf()))
        assertEquals(streakIdOf(), hint.streakId)
        assertEquals("the count the user's own surfaces render", 1, hint.daysFree)
        assertEquals(
            "the next whole day of the accumulator, not of the calendar",
            T0 + StreakTimer.DAY_MS,
            hint.nextCrossingAtMs,
        )
        assertTrue("nothing is due before that instant", cache.dueHabits(T0 + 5_000).isEmpty())
        assertEquals(listOf(habitIdOf()), cache.dueHabits(hint.nextCrossingAtMs))
    }

    @Test
    fun evaluate_recordsNoHint_withoutASharingPair() = runBlocking {
        seedProfile()
        onboard()

        repository.evaluate(habitIdOf())

        assertNull("only counts partners may receive are cached", cache.entry(habitIdOf()))
    }

    @Test
    fun sharing_setsAndDropsTheHintWithTheConsent() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()

        assertTrue(repository.setPairStreakSharing("pair-1", habitId, true, false, false))
        assertNotNull("the rise arms the next crossing", cache.entry(habitId))

        assertTrue(repository.setPairStreakSharing("pair-1", habitId, false, false, false))
        assertNull("the fall disarms it", cache.entry(habitId))
    }

    /** The freshness pass itself: a due hint evaluates, the ordinary day-crossing guard emits
     *  one STREAK_UPDATED through the existing journal, and the hint re-arms for the next day. */
    @Test
    fun evaluateDueStreaks_emitsTheCrossingAndRearmsTheHint() = runBlocking {
        seedProfile()
        onboard()
        seedStreakConsent(habitIdOf())
        repository.evaluate(habitIdOf())
        val dueAt = checkNotNull(cache.entry(habitIdOf())).nextCrossingAtMs
        now = TimeReadings(
            tWallMillis = dueAt + 5_000,
            rBootMillis = RB0 + StreakTimer.DAY_MS + 5_000,
            bootCount = 7,
        )

        val evaluated = repository.evaluateDueStreaks(now.tWallMillis)

        assertEquals(listOf(habitIdOf()), evaluated)
        assertEquals(
            listOf(EventPayload.TYPE_STREAK_UPDATED),
            journalRows().map { it.kind },
        )
        val rearmed = checkNotNull(cache.entry(habitIdOf()))
        assertTrue("re-armed for the next boundary", rearmed.nextCrossingAtMs > now.tWallMillis)
    }

    @Test
    fun relapse_resetsTheHintToTheFreshStreak() = runBlocking {
        seedProfile()
        onboard()
        seedStreakConsent(habitIdOf())
        repository.evaluate(habitIdOf())
        val ended = checkNotNull(cache.entry(habitIdOf())).streakId

        now = TimeReadings(
            tWallMillis = now.tWallMillis + 60_000,
            rBootMillis = now.rBootMillis + 60_000,
            bootCount = 7,
        )
        repository.logRelapse(habitIdOf())

        val fresh = checkNotNull(cache.entry(habitIdOf()))
        assertTrue("the ended streak's boundary must not survive", fresh.streakId != ended)
        assertEquals(streakIdOf(), fresh.streakId)
        assertEquals("a fresh streak is Day 1", 1, fresh.daysFree)
        assertTrue(fresh.nextCrossingAtMs > now.tWallMillis)
    }

    @Test
    fun deleteHabit_dropsTheHint() = runBlocking {
        seedProfile()
        onboard()
        seedStreakConsent(habitIdOf())
        repository.evaluate(habitIdOf())
        val habitId = habitIdOf()

        repository.deleteHabit(habitId)

        assertNull(cache.entry(habitId))
    }

    @Test
    fun evaluate_milestoneCrossing_journalsMilestoneReached_oncePerCrossedDay() = runBlocking {
        seedProfile()
        onboard()
        seedStreakConsent(habitIdOf(), shareMilestones = true)

        now = TimeReadings(tWallMillis = T0 + 7 * StreakTimer.DAY_MS, rBootMillis = RB0 + 7 * StreakTimer.DAY_MS, bootCount = 7)
        repository.evaluate(habitIdOf())

        val kinds = journalRows().map { it.kind }
        assertEquals(2, kinds.size)
        assertTrue(kinds.containsAll(listOf(EventPayload.TYPE_MILESTONE_REACHED, EventPayload.TYPE_STREAK_UPDATED)))
        assertEquals("7", journalRows().single { it.kind == EventPayload.TYPE_MILESTONE_REACHED }.milestonesReached)

        // The stamp is first-crossing only, so the next evaluation announces nothing again.
        now = TimeReadings(tWallMillis = T0 + 8 * StreakTimer.DAY_MS, rBootMillis = RB0 + 8 * StreakTimer.DAY_MS, bootCount = 7)
        repository.evaluate(habitIdOf())
        assertEquals(1, journalRows().count { it.kind == EventPayload.TYPE_MILESTONE_REACHED })
    }

    @Test
    fun logRelapse_journalsRelapseRecorded_withAPostRolloverSnapshot_whenConsentShared() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()
        seedStreakConsent(habitId, shareRelapses = true)

        now = TimeReadings(tWallMillis = T0 + 5 * StreakTimer.DAY_MS, rBootMillis = RB0 + 5 * StreakTimer.DAY_MS, bootCount = 7)
        repository.evaluate(habitId)
        repository.logRelapse(habitId)

        val row = journalRows().single { it.kind == EventPayload.TYPE_RELAPSE_RECORDED }
        assertEquals("the new streak reports Day 1, never 0 (ADR #128)", 1, row.daysFree)
        assertEquals(1, row.relapseCount)
        assertEquals("a fresh streak has achieved nothing", "", row.milestonesReached)
        assertEquals(
            "ADR #176: the ended streak's displayed count (5 completed days), not ordinal +1",
            5,
            row.endedDays,
        )
    }

    @Test
    fun logRelapse_withoutRelapseConsent_journalsNothing() = runBlocking {
        seedProfile()
        onboard() // v16: no consent row at all — nothing may journal

        now = TimeReadings(tWallMillis = T0 + 5 * StreakTimer.DAY_MS, rBootMillis = RB0 + 5 * StreakTimer.DAY_MS, bootCount = 7)
        repository.evaluate(habitIdOf())
        assertTrue(repository.logRelapse(habitIdOf()) is HabitRepository.RelapseResult.RolledOver)

        assertTrue(journalRows().none { it.kind == EventPayload.TYPE_RELAPSE_RECORDED })
    }

    // --- Consent matrix write API (v16/ADR #135) ----------------------------------------------

    /** The owner-visible promise of the master toggle: the pair that just enabled sees the
     *  streak's current state immediately (one targeted snapshot that clears the watermark),
     *  and only that pair sees it. */
    @Test
    fun setPairStreakSharing_masterRise_journalsOneTargetedSnapshot_thatClearsTheWatermark() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()
        val riseAt = now.tWallMillis

        assertTrue(
            repository.setPairStreakSharing("pair-1", habitId, shareStreak = true, shareRelapses = false, shareMilestones = false),
        )

        val row = journalRows().single()
        assertEquals("the rise names itself (owner 2026-11-09), snapshot included", EventPayload.TYPE_STREAK_SHARED, row.kind)
        assertEquals("the pair that just enabled is the only recipient", "pair-1", row.targetPairId)
        assertEquals("the new streak reports Day 1, never 0 (ADR #128)", 1, row.daysFree)
        assertEquals(riseAt, row.occurredAtMs)
        assertEquals(
            "the watermark is pinned at the rise so the snapshot itself delivers",
            riseAt, store.pairSharingDao().streakFor("pair-1", habitId)!!.streakEnabledSinceMs,
        )
        assertTrue(
            "another pair sees nothing — no consent row, and the snapshot is targeted",
            store.partnerActivityDao().pendingForPair("pair-2", sinceMs = 0L, limit = 100).isEmpty(),
        )

        assertTrue(
            repository.setPairStreakSharing("pair-1", habitId, shareStreak = true, shareRelapses = false, shareMilestones = false),
        )
        assertEquals("re-enabling an already-on master adds no second snapshot", 1, journalRows().size)
    }

    /** Owner ruling 2026-11-09: dropping the master journals the revoke for that pair, and
     *  the row still delivers after the consent flip — the reconcile gate accepts it on the
     *  consent row's existence. A repeat "off" write adds nothing. */
    @Test
    fun setPairStreakSharing_masterFall_journalsTheRevoke_forThatPairOnly() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()
        repository.setPairStreakSharing(
            "pair-1", habitId, shareStreak = true, shareRelapses = true, shareMilestones = true,
        )

        now = now.copy(tWallMillis = now.tWallMillis + 60_000)
        assertTrue(
            repository.setPairStreakSharing(
                "pair-1", habitId, shareStreak = false, shareRelapses = false, shareMilestones = false,
            ),
        )

        val revoke = journalRows().last()
        assertEquals(EventPayload.TYPE_STREAK_SHARING_STOPPED, revoke.kind)
        assertEquals("the pair that un-shared is the only recipient", "pair-1", revoke.targetPairId)
        assertEquals("the partner is told which streak left their view", "Instagram", revoke.habitLabel)
        assertTrue(
            "no other pair receives the revoke",
            store.partnerActivityDao().pendingForPair("pair-2", sinceMs = 0L, limit = 100).isEmpty(),
        )

        repository.setPairStreakSharing(
            "pair-1", habitId, shareStreak = false, shareRelapses = false, shareMilestones = false,
        )
        assertEquals(
            "off to off is not a transition; the earlier snapshot is hidden by the consent flip",
            1,
            journalRows().size,
        )
    }

    @Test
    fun setPairProfileSharing_roundTripsThroughTheMatrix_andPinsEachWatermarkAtItsRise() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()
        val firstAt = now.tWallMillis

        assertTrue(repository.setPairProfileSharing("pair-1", shareCheckIns = true, shareRecovery = false))
        val afterFirst = store.pairSharingDao().profileFor("pair-1")!!
        assertEquals(firstAt, afterFirst.checkinsEnabledSinceMs)
        assertEquals("a switch that was never on has no watermark", 0L, afterFirst.recoveryEnabledSinceMs)

        now = TimeReadings(tWallMillis = firstAt + 3_600_000, rBootMillis = RB0 + 3_600_000, bootCount = 7)
        assertTrue(repository.setPairProfileSharing("pair-1", shareCheckIns = true, shareRecovery = true))
        val afterSecond = store.pairSharingDao().profileFor("pair-1")!!
        assertEquals("a category that stayed on keeps its original watermark", firstAt, afterSecond.checkinsEnabledSinceMs)
        assertEquals("the rise pins the new watermark", firstAt + 3_600_000, afterSecond.recoveryEnabledSinceMs)

        val matrix = checkNotNull(repository.sharingMatrix())
        assertEquals(ProfileSharingFlags(shareCheckIns = true, shareRecovery = true), matrix.profile["pair-1"])
        val item = matrix.habits.single()
        assertEquals(habitId, item.progressId)
        assertEquals("Instagram", item.label)
        assertNull("a habit with no consent row shows as not shared for every pair", item.perPair["pair-1"])
    }

    /** Owner ruling 2026-11-10: switching blocked-app check-ins off tells the partner the
     *  alerts stop. The revoke is targeted at the pair that switched off, survives the consent
     *  flip in the delivery gate (it is the flip's own announcement), and off-to-off is a
     *  no-op rather than a repeat notification. */
    @Test
    fun setPairProfileSharing_checkinsFall_journalsTheRevoke_forThatPairOnly() = runBlocking {
        seedProfile()
        onboard()
        repository.setPairProfileSharing("pair-1", shareCheckIns = true, shareRecovery = false)

        now = now.copy(tWallMillis = now.tWallMillis + 60_000)
        assertTrue(repository.setPairProfileSharing("pair-1", shareCheckIns = false, shareRecovery = false))

        val revoke = journalRows().single()
        assertEquals(EventPayload.TYPE_CHECKINS_SHARING_STOPPED, revoke.kind)
        assertEquals("the pair that switched off is the only recipient", "pair-1", revoke.targetPairId)
        assertTrue(
            "no consent row of its own is needed — the revoke still delivers after the flip",
            store.partnerActivityDao().pendingForPair("pair-2", sinceMs = 0L, limit = 100).isEmpty(),
        )

        repository.setPairProfileSharing("pair-1", shareCheckIns = false, shareRecovery = false)
        assertEquals("off to off is not a transition", 1, journalRows().size)
    }

    /** Owner ruling 2026-11-12: switching device availability off tells the partner — the
     *  switch is itself a protective signal, and revoking it silently was the loophole. Like
     *  the check-ins revoke it targets the pair that switched off, survives the consent flip,
     *  and off-to-off is a no-op; turning it ON announces nothing. */
    @Test
    fun setPairProfileSharing_availabilityFall_journalsTheRevoke_forThatPairOnly() = runBlocking {
        seedProfile()
        onboard()
        repository.setPairProfileSharing("pair-1", shareCheckIns = false, shareRecovery = false, shareAvailability = true)
        assertEquals("turning availability on announces nothing", 0, journalRows().size)

        now = now.copy(tWallMillis = now.tWallMillis + 60_000)
        assertTrue(
            repository.setPairProfileSharing("pair-1", shareCheckIns = false, shareRecovery = false, shareAvailability = false),
        )

        val revoke = journalRows().single()
        assertEquals(EventPayload.TYPE_AVAILABILITY_SHARING_STOPPED, revoke.kind)
        assertEquals("the pair that switched off is the only recipient", "pair-1", revoke.targetPairId)
        assertTrue(
            "no consent row of its own is needed — the revoke still delivers after the flip",
            store.partnerActivityDao().pendingForPair("pair-2", sinceMs = 0L, limit = 100).isEmpty(),
        )

        repository.setPairProfileSharing("pair-1", shareCheckIns = false, shareRecovery = false, shareAvailability = false)
        assertEquals("off to off is not a transition", 1, journalRows().size)
    }

    /** Step 10: availability is a server-converged consent — every transition (revocation
     *  included) marks the row pending and kicks a sync pass; only the server's acknowledgement
     *  of the SAME value clears it. A write that leaves availability alone changes neither. */
    @Test
    fun setPairProfileSharing_availabilityTransition_marksPendingAndKicksOneSyncPass() = runBlocking {
        seedProfile()
        onboard()
        val kicks = mutableListOf<Unit>()
        val collector = launch(Dispatchers.Unconfined) {
            PartnerSyncSignals.activityEmitted.collect { kicks += it }
        }
        try {
            assertTrue(
                repository.setPairProfileSharing("pair-1", true, false, shareAvailability = true),
            )
            assertTrue(
                "the toggle awaits server convergence",
                store.pairSharingDao().profileFor("pair-1")!!.availabilityConsentPending,
            )
            assertEquals("the toggle kicks exactly one sync pass", 1, kicks.size)

            assertTrue(
                repository.setPairProfileSharing("pair-1", true, true, shareAvailability = true),
            )
            assertTrue(
                "an unacknowledged marker survives a non-availability rewrite",
                store.pairSharingDao().profileFor("pair-1")!!.availabilityConsentPending,
            )
            assertEquals("no transition, no kick", 1, kicks.size)

            assertTrue(
                repository.setPairProfileSharing("pair-1", true, true, shareAvailability = false),
            )
            assertTrue(
                "revoking availability is itself a transition",
                store.pairSharingDao().profileFor("pair-1")!!.availabilityConsentPending,
            )
            assertEquals("the revocation kicks a sync pass", 2, kicks.size)

            store.pairSharingDao().clearAvailabilityPendingIfMatches("pair-1", acknowledgedValue = true)
            assertTrue(
                "an ack for the superseded value must not clear the revocation",
                store.pairSharingDao().profileFor("pair-1")!!.availabilityConsentPending,
            )
            store.pairSharingDao().clearAvailabilityPendingIfMatches("pair-1", acknowledgedValue = false)
            assertEquals(
                "the acknowledgement of the current value clears the marker",
                false,
                store.pairSharingDao().profileFor("pair-1")!!.availabilityConsentPending,
            )
        } finally {
            collector.cancel()
        }
    }

    /** Owner ask 2026-10-04: the hub's "nothing shared yet" card gate — true until ANY
     *  category rises for THAT pair, and per-pair, not global. */
    @Test
    fun sharesNothingWith_isTrueUntilAnyCategoryRises_perPair() = runBlocking {
        seedProfile()
        onboard()
        val habitId = habitIdOf()

        assertEquals("a fresh pair shares nothing", true, repository.sharesNothingWith("pair-1"))
        assertEquals("no consent row for pair-2 either", true, repository.sharesNothingWith("pair-2"))

        assertTrue(repository.setPairProfileSharing("pair-1", shareCheckIns = true, shareRecovery = false))
        assertEquals("one profile category on counts as sharing", false, repository.sharesNothingWith("pair-1"))
        assertEquals("and only for that pair", true, repository.sharesNothingWith("pair-2"))

        assertTrue(
            repository.setPairStreakSharing("pair-2", habitId, shareStreak = true, shareRelapses = false, shareMilestones = false),
        )
        assertEquals("a streak master on counts as sharing", false, repository.sharesNothingWith("pair-2"))
    }

    @Test
    fun renameHabit_persistsTheTrimmedLabel_andLeavesTheStreakUntouched() = runBlocking {
        seedProfile()
        val seeded = (onboard() as HabitRepository.OnboardingResult.Ready).state

        val result = repository.renameHabit(seeded.habitId, "  Instagram (work)  ")

        assertTrue(result is HabitRepository.RenameResult.Renamed)
        assertEquals("Instagram (work)", repository.state.value!!.targetLabel)
        assertEquals("Instagram (work)", repository.habits().single().label)
        // Rename is a label write only: the same streak keeps its identity and milestones.
        assertEquals(seeded.streakId, repository.state.value!!.streakId)
        assertEquals(5, store.milestoneEventDao().getForStreak(seeded.streakId).size)
    }

    @Test
    fun renameHabit_refusesBlankOverlongAndUnknownHabits() = runBlocking {
        seedProfile()
        val seeded = (onboard() as HabitRepository.OnboardingResult.Ready).state

        assertEquals(
            HabitRepository.RenameResult.InvalidName,
            repository.renameHabit(seeded.habitId, "   "),
        )
        assertEquals(
            HabitRepository.RenameResult.InvalidName,
            repository.renameHabit(seeded.habitId, "x".repeat(HabitRepository.MAX_LABEL_LENGTH + 1)),
        )
        assertEquals(
            HabitRepository.RenameResult.NotFound,
            repository.renameHabit("missing-habit", "Name"),
        )
        assertEquals("Instagram", repository.state.value!!.targetLabel)
    }

    @Test
    fun deleteHabit_removesItsRowsAndSharing_andDisplaysTheRemainingHabit() = runBlocking {
        seedProfile()
        val first = (onboard() as HabitRepository.OnboardingResult.Ready).state
        val second = (onboard(label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state
        seedStreakConsent(second.habitId)
        assertNotNull(store.pairSharingDao().streakFor("pair-1", second.habitId))

        val result = repository.deleteHabit(second.habitId)

        val deleted = result as HabitRepository.DeleteResult.Deleted
        assertEquals(first.habitId, deleted.state!!.habitId)
        assertEquals(first.habitId, repository.state.value!!.habitId)
        assertNull(store.habitProgressDao().getById(second.habitId))
        assertNull(store.recoveryStreakDao().getActiveStreak(second.habitId))
        assertTrue(store.milestoneEventDao().getForStreak(second.streakId).isEmpty())
        assertNull(store.pairSharingDao().streakFor("pair-1", second.habitId))
        // The surviving habit is untouched.
        assertNotNull(store.recoveryStreakDao().getActiveStreak(first.habitId))
        assertEquals(5, store.milestoneEventDao().getForStreak(first.streakId).size)
        assertEquals(listOf("Instagram"), repository.habits().map { it.label })
    }

    @Test
    fun deleteHabit_ofTheLastHabit_returnsTheScreenToSetup() = runBlocking {
        seedProfile()
        val only = (onboard() as HabitRepository.OnboardingResult.Ready).state

        val result = repository.deleteHabit(only.habitId) as HabitRepository.DeleteResult.Deleted

        assertNull(result.state)
        assertNull(repository.state.value)
        assertTrue(repository.resolved.value)
        assertTrue(repository.habits().isEmpty())
    }

    @Test
    fun deleteHabit_ofANonDisplayedHabit_keepsTheDisplayedState() = runBlocking {
        seedProfile()
        val first = (onboard() as HabitRepository.OnboardingResult.Ready).state
        val second = (onboard(label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state

        val result = repository.deleteHabit(first.habitId) as HabitRepository.DeleteResult.Deleted

        assertEquals(second.habitId, result.state!!.habitId)
        assertEquals(second, repository.state.value)
        assertNull(store.habitProgressDao().getById(first.habitId))
    }

    @Test
    fun deleteHabit_unknownHabit_reportsNotFound_andDeletesNothing() = runBlocking {
        seedProfile()
        onboard()

        assertEquals(
            HabitRepository.DeleteResult.NotFound,
            repository.deleteHabit("missing-habit"),
        )
        assertEquals(1, repository.habits().size)
    }

    /** Owner directive 2026-11-09: a delete tells exactly the pairs that were sharing the
     *  streak, and the row is written before the consent rows disappear (same transaction) —
     *  pair-targeted because nothing would gate it afterwards. */
    @Test
    fun deleteHabit_journalsDeletedForSharingPairsOnly() = runBlocking {
        seedProfile()
        val shared = (onboard() as HabitRepository.OnboardingResult.Ready).state.habitId
        val unshared = (onboard(label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state.habitId
        seedStreakConsent(shared)

        repository.deleteHabit(shared)

        val forShared = journalRows().filter { it.kind == EventPayload.TYPE_STREAK_DELETED }
        assertEquals(1, forShared.size)
        assertEquals("pair-1", forShared.single().targetPairId)
        assertEquals(shared, forShared.single().habitProgressId)

        repository.deleteHabit(unshared)

        assertEquals(
            "a streak nobody shares tells nobody",
            listOf(shared),
            journalRows().filter { it.kind == EventPayload.TYPE_STREAK_DELETED }
                .map { it.habitProgressId },
        )
    }

    /** The rename names itself: every sharing pair hears the new label, an unshared streak
     *  journals nothing. */
    @Test
    fun renameHabit_journalsRenamedWithTheNewName_forSharingPairsOnly() = runBlocking {
        seedProfile()
        val shared = (onboard() as HabitRepository.OnboardingResult.Ready).state.habitId
        val unshared = (onboard(label = "Betting apps") as HabitRepository.OnboardingResult.Ready).state.habitId
        seedStreakConsent(shared)

        assertTrue(
            "the shared streak renames",
            repository.renameHabit(shared, "No porn") is HabitRepository.RenameResult.Renamed,
        )
        repository.renameHabit(unshared, "No betting")

        val row = journalRows().single { it.kind == EventPayload.TYPE_STREAK_RENAMED }
        assertNull("a rename fans out; the journal gate keeps it to sharing pairs", row.targetPairId)
        assertEquals("No porn", row.habitLabel)
    }

    /** The add and the revoke name themselves, each addressed to the pair it concerns. */
    @Test
    fun setPairStreakSharing_journalsSharedAndStopped_targetedToThatPair() = runBlocking {
        seedProfile()
        val habitId = (onboard() as HabitRepository.OnboardingResult.Ready).state.habitId

        assertTrue(repository.setPairStreakSharing("pair-1", habitId, true, true, true))
        val shared = journalRows().single { it.kind == EventPayload.TYPE_STREAK_SHARED }
        assertEquals("pair-1", shared.targetPairId)
        assertEquals(habitId, shared.habitProgressId)
        assertEquals("Instagram", shared.habitLabel)

        assertTrue(repository.setPairStreakSharing("pair-1", habitId, false, false, false))
        val stopped = journalRows().single { it.kind == EventPayload.TYPE_STREAK_SHARING_STOPPED }
        assertEquals("pair-1", stopped.targetPairId)
        assertEquals(habitId, stopped.habitProgressId)
    }

    // --- ADR #392 one-time retro-credit sweep for installs that predate the ruling --------

    @Test
    fun refreshActive_migratesOldEarlierDayPick_creditsDays_quietStampsMilestones_andEmitsOneSnapshot() = runBlocking {
        seedProfile()
        val pick = localStartOfDay(T0 - 40 * StreakTimer.DAY_MS)
        insertLegacyStreak("legacy-habit", "legacy-streak", pick)
        seedStreakConsent("legacy-habit", shareStreak = true, shareMilestones = true)

        val state = repository.refreshActive()!!

        assertEquals(T0 - pick, state.currentStreakElapsedMs)
        assertEquals(40, state.currentDay)
        val achieved = store.milestoneEventDao().getForStreak("legacy-streak").filter { it.achievedAt != null }
        assertEquals(listOf(7, 30), achieved.map { it.milestoneDay })
        assertTrue(achieved.all { it.achievedAt == T0 && it.notificationSentAt == T0 && it.acknowledgedAt == T0 })
        // History is not re-announced; one silent STREAK_UPDATED fixes the partner's count.
        assertEquals(listOf(EventPayload.TYPE_STREAK_UPDATED), journalRows().map { it.kind })
        assertEquals(40, journalRows().single().daysFree)

        // Re-running the sweep (defaulted test gate) is a no-op once credited.
        assertEquals(T0 - pick, repository.refreshActive()!!.currentStreakElapsedMs)
        assertEquals(1, journalRows().size)
    }

    @Test
    fun refreshActive_migration_skipsLegacySameDayPick() = runBlocking {
        seedProfile()
        // Under the old rule a same-day pick stored that day's local midnight.
        insertLegacyStreak("legacy-habit", "legacy-streak", localStartOfDay(T0))
        seedStreakConsent("legacy-habit")

        val state = repository.refreshActive()!!

        assertEquals(0L, state.currentStreakElapsedMs)
        assertEquals(1, state.currentDay)
        assertTrue(journalRows().isEmpty())
        assertTrue(store.milestoneEventDao().getForStreak("legacy-streak").all { it.achievedAt == null })
    }

    @Test
    fun refreshActive_migration_isGatedOff_onceDone() = runBlocking {
        seedProfile()
        insertLegacyStreak("legacy-habit", "legacy-streak", localStartOfDay(T0 - 40 * StreakTimer.DAY_MS))
        seedStreakConsent("legacy-habit")
        val gated = HabitRepository(
            storeFactory = factory,
            anomalyLog = StreakAnomalyLog(anomalyFile),
            readings = { now },
            scheduler = MilestoneScheduler(context, factory, readings = { now }),
            backdateMigrationDone = { true },
        )

        val state = gated.refreshActive()!!

        assertEquals(0L, state.currentStreakElapsedMs)
        assertTrue(journalRows().isEmpty())
        assertTrue(store.milestoneEventDao().getForStreak("legacy-streak").all { it.achievedAt == null })
    }

    /** Seeds a streak the way the pre-ADR-#392 onboarding stored it: chosen start, elapsed 0. */
    private suspend fun insertLegacyStreak(habitId: String, streakId: String, recoveryStartAt: Long) {
        store.habitProgressDao().insert(
            HabitProgress(
                progressId = habitId,
                profileId = PROFILE_ID,
                targetIdentifier = "Legacy",
                currentCleanDaysStreak = 0,
                totalRelapses = 0,
                accessAttemptsCount = 0,
                habitDurationYears = 2,
                onboardingSeverityLevel = WithdrawalSeverity.MODERATE.name,
                lastRelapseTimestamp = null,
                assignedPartnershipId = null,
                isSelected = true,
            ),
        )
        store.recoveryStreakDao().insert(
            RecoveryStreak(
                streakId = streakId,
                habitId = habitId,
                recoveryStartAt = recoveryStartAt,
                tWallLastObserved = T0,
                rBootLastObserved = 1_000,
                bootCountLastObserved = 7,
                currentStreakElapsedMs = 0,
            ),
        )
        store.milestoneEventDao().insertAll(
            MilestoneEvent.MILESTONE_DAYS.map { MilestoneEvent(streakId = streakId, milestoneDay = it) },
        )
    }

    /** Local midnight of [at]'s calendar date in the JVM zone — what the picker sends. */
    private fun localStartOfDay(at: Long): Long =
        Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault()).toLocalDate()
            .atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()

    private suspend fun journalRows() =
        store.partnerActivityDao().pendingForPair("pair-1", sinceMs = 0L, limit = 100)

    private suspend fun habitIdOf(): String =
        checkNotNull(repository.state.value).habitId

    private fun streakIdOf(): String = checkNotNull(repository.state.value).streakId

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }

    private companion object {
        const val PROFILE_ID = "repo-profile"
        const val RB0 = 1_000L
        val T0 = StreakTimer.APP_RELEASE_EPOCH_MS + 5 * StreakTimer.DAY_MS
    }
}
