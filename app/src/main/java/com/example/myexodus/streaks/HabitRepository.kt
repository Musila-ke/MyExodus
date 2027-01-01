package com.example.myexodus.streaks

import android.util.Log
import androidx.room3.withWriteTransaction
import com.example.myexodus.accountability.activity.PartnerActivityJournal
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.sync.PartnerSyncSignals
import com.example.myexodus.data.db.AppRulesStore
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.VaultLockedException
import com.example.myexodus.data.db.entity.HabitProgress
import com.example.myexodus.data.db.entity.MilestoneEvent
import com.example.myexodus.data.db.entity.PairProfileSharing
import com.example.myexodus.data.db.entity.PairStreakSharing
import com.example.myexodus.data.db.entity.RecoveryStreak
import java.util.UUID
import kotlin.math.abs
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Single writer for habit/streak state (habit-streaks plan §7.5, §8 Step 3): onboarding,
 * relapse rollover, on-read evaluation persistence, milestone achievement stamping, and the
 * [state] flow the UI consumes read-only. All multi-row writes run in one
 * `withWriteTransaction` so no partial state is ever visible (§6.5); evaluation is serialized
 * through a mutex (§6.1 — evaluations are rare and cheap, so one mutex covers every habit)
 * and every anchor write additionally compare-and-updates on `row_version` as the §8 Step 2.7
 * defense in depth.
 *
 * Multi-habit (V1 follow-up): [state] is always the *displayed* habit — the profile's
 * `is_selected` row ([selectHabit] changes it, [onboard] selects the new habit, and
 * [refreshActive] falls back to the first habit when nothing is flagged). Evaluation of a
 * non-displayed habit (an alarm firing for it) persists and reconciles but never swaps what
 * the UI shows.
 *
 * The store is opened per operation via [AppRulesStoreFactory] (house background-component
 * pattern): when the DB is in a defined recovery state — or the app-lock gate is closed, the
 * state the launcher widget and alarm paths actually hit — the write is refused with a defined
 * result rather than crashing, and alarm receivers therefore cannot take the app down. Every
 * entry point wraps its store work in [guardingStore], so a failure that surfaces only after a
 * successful open (I/O error, corruption mid-write) gets the same defined result instead of
 * propagating; cancellation still propagates untouched.
 *
 * Every mutation that changes which alarms should exist (onboarding, relapse, evaluation,
 * selection) ends with [MilestoneScheduler.reconcile] — the §8 Step 4 single reconciliation
 * point, which recomputes the alarm set from durable state and never assumes a prior call
 * succeeded. This also makes the app-foreground evaluation the backstop for a missed
 * `BOOT_COMPLETED`.
 *
 * Deviations/decisions recorded here:
 * - Backdated starts credit whole days (owner ruling 2027-01-01, ADR #392 — supersedes the
 *   "identity, never credit" rule of §6.2): a start picked on an earlier local calendar day
 *   credits the span since the picked instant (the picker sends local midnight of the picked
 *   date), while a same-day pick counts from the exact setup moment. Milestones such a start
 *   has already crossed are stamped quietly — achieved, notified and acknowledged at once,
 *   no partner journal — because "those happened way back; we focus on the future".
 * - The first anchor is taken from [StreakTimer.firstAnchor]; an implausible device clock
 *   rejects the whole onboarding write (§6.5 rolls it back) instead of persisting a bad anchor.
 * - Milestone stamping also runs on the held (backward-clock) evaluation path: the accumulator
 *   is unchanged there, but a milestone crossed by durable state (e.g. a fresh install
 *   upgrading mid-streak) must still surface its splash card.
 * - Partner-visible activity (partner-activity plan Appendix A.3) is journalled inside these
 *   same transactions via [PartnerActivityJournal]: STREAK_UPDATED on a day crossing only,
 *   MILESTONE_REACHED per newly stamped day (carrying the day reached), RELAPSE_RECORDED
 *   after the rollover (carrying the ended streak's displayed day-count — completed whole
 *   days, floored at 1, ADR #176). Consent flags and the absence of fan-out here are the
 *   emitter's contract, not this class's.
 */

/** One row of the habit switcher. */
data class HabitSummary(val habitId: String, val label: String, val isSelected: Boolean)

/** One habit's achieved-but-unacknowledged milestone celebration, for the shell-level splash
 *  dialog. Built across every active habit: the dialog belongs to the milestone, not to the
 *  displayed habit (owner device test 2027-01-02). */
data class PendingMilestoneDialog(
    val habitId: String,
    val habitLabel: String,
    val milestoneDays: List<Int>,
    val achievedDays: Set<Int>,
)

/** One pair's three consent switches for one habit (v16/ADR #135). */
data class StreakSharingFlags(
    val shareStreak: Boolean,
    val shareRelapses: Boolean,
    val shareMilestones: Boolean,
) {
    companion object {
        /** Absence of a consent row: nothing shared ("nothing until you choose"). */
        val None = StreakSharingFlags(shareStreak = false, shareRelapses = false, shareMilestones = false)
    }
}

/** One habit with every partner's flags; a pair missing from [perPair] shares nothing. */
data class HabitSharingItem(
    val progressId: String,
    val label: String,
    val perPair: Map<String, StreakSharingFlags>,
)

/** One pair's profile-wide categories (blocked-app check-ins, recovery practice, and — since
 *  v19 — device availability, i.e. whether the monitoring snapshot is shared). */
data class ProfileSharingFlags(
    val shareCheckIns: Boolean,
    val shareRecovery: Boolean,
    val shareAvailability: Boolean = false,
    /** Step 10: the availability change is not yet acknowledged by the server. */
    val availabilityPending: Boolean = false,
) {
    companion object {
        val None = ProfileSharingFlags(shareCheckIns = false, shareRecovery = false)
    }
}

/** The whole consent matrix as the sharing surface renders it (v16/ADR #135). */
data class SharingMatrix(
    val habits: List<HabitSharingItem>,
    val profile: Map<String, ProfileSharingFlags>,
)

class HabitRepository(
    private val storeFactory: AppRulesStoreFactory,
    private val anomalyLog: StreakAnomalyLog,
    private val readings: () -> TimeReadings,
    private val scheduler: MilestoneScheduler,
    /** #7 (owner direction 2026-11-06): non-PII flow outcomes for remote testers — event,
     *  outcome, optional reason code. Defaulted so tests and unwired construction stay
     *  telemetry-free; must never throw into a write (the AttemptRecorder contract). */
    private val featureTelemetry: (event: String, outcome: String, reason: String?) -> Unit =
        { _, _, _ -> },
    /** Owner-approved freshness design (owner-issues register #17): non-vault next-day-crossing
     *  hints the periodic sender pass reads. Null in unwired construction — writes then no-op. */
    private val crossingCache: PartnerStreakCrossingCache? = null,
    /** ADR #392 one-time retro-credit sweep gate (a SharedPreferences flag wired in DI):
     *  installs that predate the ruling get their backdated starts credited on the first
     *  foreground refresh. Defaulted so tests run the sweep directly — the sweep's own gap
     *  check makes a repeated run a no-op. */
    private val backdateMigrationDone: () -> Boolean = { false },
    private val markBackdateMigrationDone: () -> Unit = {},
) {

    private val evaluationMutex = Mutex()

    private val _state = MutableStateFlow<HabitState?>(null)

    /** Last persisted snapshot; null until a habit is onboarded or evaluated. */
    val state: StateFlow<HabitState?> = _state.asStateFlow()

    private val _resolved = MutableStateFlow(false)

    /**
     * True once [state] carries a definite answer — a habit's state, or "none is set up".
     * Distinct from `state == null`, which also means "the store has not been read yet"
     * (pre-unlock process start, first tick). The widget's writer needs the distinction so a
     * not-yet-read null can never overwrite a known streak ("No streak yet" flicker).
     */
    val resolved: StateFlow<Boolean> = _resolved.asStateFlow()

    private val _loadFailed = MutableStateFlow(false)

    /**
     * True when the last read could not open the store (a defined recovery state, per
     * [AppRulesStoreFactory]). Without it a failed read is indistinguishable from "still
     * loading" — [resolved] never flips and the UI sits on its skeleton forever. Cleared by
     * any definite read: every [publishState] proves the store opened.
     */
    val loadFailed: StateFlow<Boolean> = _loadFailed.asStateFlow()

    /** The only way [state] changes: every definite read marks the repository resolved. */
    private fun publishState(state: HabitState?) {
        _state.value = state
        _resolved.value = true
        _loadFailed.value = false
    }

    /**
     * The public entry points' failure boundary: a store that opened can still fail mid-read
     * or mid-write (disk I/O, corruption surfacing in a DAO call, driver failure). Those throw,
     * and several callers are alarm receivers and widget actions where an uncaught exception
     * takes the process down — so they are logged and mapped to the caller's defined "store
     * unavailable" result. Cancellation is not a failure and must keep propagating.
     */
    private suspend fun <T> guardingStore(fallback: () -> T, block: suspend () -> T): T =
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Rules-store operation failed; returning the defined failure result", e)
            fallback()
        }

    /**
     * [AppRulesStoreFactory.open] throws while the app-lock gate is closed (§8.3); every caller
     * of this class already defines "store unavailable" for a store that cannot open, and the
     * widget/alarm paths run with the app backgrounded — an uncaught throw there killed the
     * process (2026-11-16). The locked gate maps to that same defined result, never a crash.
     */
    private fun openStore(): AppRulesStore? =
        try {
            storeFactory.open()
        } catch (e: VaultLockedException) {
            null
        }

    /** #7: one outcome per flow terminal — metadata only (never the habit label, a target, or
     *  a counter), best-effort so telemetry can never break the write. */
    private fun reportFeature(event: String, outcome: String, reason: String? = null) {
        runCatching { featureTelemetry(event, outcome, reason) }
    }

    /** Observability directive 2026-12-22: the local file stays the deep evidence channel;
     *  the ledger row makes the anomaly visible remotely. Closed tokens only. */
    private fun recordAnomaly(anomaly: StreakAnomaly) {
        anomalyLog.append(anomaly)
        reportFeature(EVENT_STREAK_ANOMALY, anomaly.type.name.lowercase(), anomaly.resolution.name.lowercase())
    }

    private fun rejected(reason: OnboardingResult.Rejected.Reason): OnboardingResult.Rejected {
        reportFeature(EVENT_STREAK_CREATE, "rejected", reason.name)
        return OnboardingResult.Rejected(reason)
    }

    private fun relapseOutcome(result: RelapseResult): RelapseResult {
        val (outcome, reason) = when (result) {
            is RelapseResult.RolledOver -> "ok" to null
            RelapseResult.RejectedBeforeStreakStart -> "rejected" to "before_streak_start"
            RelapseResult.DuplicateIgnored -> "ignored" to "duplicate"
            RelapseResult.NoActiveStreak -> "ignored" to "no_active_streak"
            RelapseResult.StoreUnavailable -> "failed" to "store_unavailable"
        }
        reportFeature(EVENT_RELAPSE_LOG, outcome, reason)
        return result
    }

    sealed interface OnboardingResult {
        data class Ready(val state: HabitState) : OnboardingResult

        /** §8 Step 3 input constraints — refused before anything was written. */
        data class Rejected(val reason: Reason) : OnboardingResult {
            enum class Reason {
                /** `recovery_start_at` later than the current wall clock at entry. */
                START_IN_FUTURE,
                INVALID_DURATION,

                /** Device clock outside the app's plausible lifetime (§8 Step 2 first-anchor
                 *  bounds) — deferred; the user fixes the clock and submits again. */
                IMPLAUSIBLE_CLOCK,

                /** DB in a defined recovery state (corruption/key unavailable): nothing was
                 *  written; the existing recovery UI surface explains the state. */
                STORE_UNAVAILABLE,
            }
        }
    }

    sealed interface RenameResult {
        /** The new label was persisted; [state] is the refreshed displayed habit (null only
         *  when no habit was displayed yet). */
        data class Renamed(val state: HabitState?) : RenameResult

        /** Blank after trimming, or longer than the partner wire's label bound. */
        data object InvalidName : RenameResult

        data object StoreUnavailable : RenameResult

        data object NotFound : RenameResult
    }

    sealed interface DeleteResult {
        /** [state] is the habit now displayed (the next in display order), or null when the
         *  deleted habit was the last one — the screen then returns to setup. */
        data class Deleted(val state: HabitState?) : DeleteResult

        data object StoreUnavailable : DeleteResult

        data object NotFound : DeleteResult
    }

    sealed interface RelapseResult {
        data class RolledOver(val state: HabitState) : RelapseResult

        /** §8 Step 2.5: a relapse earlier than the active streak's start would create a
         *  negative-duration streak — rejected as invalid input, nothing written. */
        data object RejectedBeforeStreakStart : RelapseResult

        /** §9 defense in depth against duplicate taps: a second write inside
         *  [IDEMPOTENCY_WINDOW_MS] is ignored (the UI debounce is the first line). */
        data object DuplicateIgnored : RelapseResult

        data object NoActiveStreak : RelapseResult

        /** DB in a defined recovery state: the relapse was not written. */
        data object StoreUnavailable : RelapseResult
    }

    /**
     * §6 onboarding: validates the `recovery_start_at` constraints, then writes the habit
     * row, the first streak and the pre-created 7/30/90 milestone rows in one transaction.
     * ADR #392: a start picked on an earlier local calendar day credits the span since the
     * picked instant into `current_streak_elapsed_ms` (milestones already crossed are
     * quiet-stamped); a same-day pick anchors at the exact setup moment. The "not earlier
     * than any previously logged relapse" constraint is structural here — a brand-new habit
     * has no relapses, and [logRelapse] keeps every relapse ≥ its streak's start.
     */
    suspend fun onboard(
        profileId: String,
        targetIdentifier: String,
        habitDurationYears: Int,
        severity: WithdrawalSeverity,
        recoveryStartAt: Long,
    ): OnboardingResult {
        if (habitDurationYears < 0) {
            return rejected(OnboardingResult.Rejected.Reason.INVALID_DURATION)
        }
        val readings = readings()
        if (recoveryStartAt > readings.tWallMillis) {
            return rejected(OnboardingResult.Rejected.Reason.START_IN_FUTURE)
        }
        val db = openStore()
            ?: return rejected(OnboardingResult.Rejected.Reason.STORE_UNAVAILABLE)
        val ready = guardingStore({ rejected(OnboardingResult.Rejected.Reason.STORE_UNAVAILABLE) }) {
            val anchor = when (val first = StreakTimer.firstAnchor(readings)) {
                is FirstAnchor.Implausible -> {
                    recordAnomaly(first.anomaly)
                    return@guardingStore rejected(OnboardingResult.Rejected.Reason.IMPLAUSIBLE_CLOCK)
                }

                is FirstAnchor.Anchored -> first
            }

            val habitId = UUID.randomUUID().toString()
            val streakId = UUID.randomUUID().toString()
            // ADR #392: an earlier-day pick credits the whole span since the picked instant
            // and keeps that instant as the start; a same-day pick (including the picker's
            // local midnight of today) counts from the exact setup moment instead.
            val creditMs = StreakTimer.backdateCreditMs(recoveryStartAt, readings.tWallMillis)
            val storedStartAt = if (creditMs > 0) recoveryStartAt else readings.tWallMillis
            // Under the evaluation mutex: the selection flag is written here and read by
            // [refreshActive], and flag writes must be serialized with flag reads so a
            // concurrently-running refresh can never emit a stale displayed habit last.
            val state = requireNotNull(
                evaluationMutex.withLock {
                    db.withWriteTransaction<HabitState?> {
                        // The habit the user just created is what they should see (multi-habit);
                        // the clear+insert pair keeps "one selected row per profile" exact.
                        db.habitProgressDao().clearSelection(profileId)
                        db.habitProgressDao().insert(
                            HabitProgress(
                                progressId = habitId,
                                profileId = profileId,
                                targetIdentifier = targetIdentifier,
                                currentCleanDaysStreak = 0,
                                totalRelapses = 0,
                                accessAttemptsCount = 0,
                                habitDurationYears = habitDurationYears,
                                onboardingSeverityLevel = severity.name,
                                lastRelapseTimestamp = null,
                                // v16/ADR #135: a new habit is shared with nobody — consent is
                                // per (pair, habit) and lives in pair_streak_sharing; the sharing
                                // surface is where partners are chosen ("nothing until you choose").
                                assignedPartnershipId = null,
                                isSelected = true,
                            ),
                        )
                        db.recoveryStreakDao().insert(
                            RecoveryStreak(
                                streakId = streakId,
                                habitId = habitId,
                                recoveryStartAt = storedStartAt,
                                tWallLastObserved = anchor.tWallMillis,
                                rBootLastObserved = anchor.rBootMillis,
                                bootCountLastObserved = anchor.bootCount,
                                currentStreakElapsedMs = creditMs,
                            ),
                        )
                        db.milestoneEventDao().insertAll(milestoneRows(streakId))
                        if (creditMs > 0) {
                            db.habitProgressDao().raiseAllTimeMax(habitId, creditMs)
                            stampAchievedMilestonesQuietly(db, streakId, creditMs, anchor.tWallMillis)
                        }
                        loadState(db, habitId)
                    }
                },
            )
            publishState(state)
            refreshCrossingHint(db, state)
            OnboardingResult.Ready(state)
        }
        // Best-effort and outside the failure boundary: the habit is already durable, so a
        // scheduling failure must not report the onboarding as unwritten.
        if (ready is OnboardingResult.Ready) {
            reportFeature(EVENT_STREAK_CREATE, "ok")
            guardingStore({ }) { scheduler.reconcile(ready.state.habitId) }
        }
        return ready
    }

    /**
     * §6 relapse logging: rolls the active streak over in one transaction — stamp the old
     * streak ended, raise the all-time record, bump the habit counters, start the new streak
     * and pre-create its milestone rows. [backdatedRelapseAt] is the time the relapse
     * happened when logged retrospectively; it defaults to now, and the new streak starts
     * from it — a backdated relapse credits the time since that moment (ADR #392), with any
     * milestones it already crossed quiet-stamped like a backdated start.
     */
    suspend fun logRelapse(habitId: String, backdatedRelapseAt: Long? = null): RelapseResult {
        val db = openStore() ?: return relapseOutcome(RelapseResult.StoreUnavailable)
        val result = guardingStore({ RelapseResult.StoreUnavailable }) {
            val written = evaluationMutex.withLock {
                // §6.2 rolls the persisted accumulator into the record; evaluate first so it
                // reflects the freshest observed time, not the last foreground.
                evaluateLocked(db, habitId, forceDisplay = true)
                db.withWriteTransaction { relapseOnce(db, habitId, backdatedRelapseAt) }
            }
            if (written is RelapseResult.RolledOver) {
                publishState(written.state)
                // The crossing hint belongs to the new streak's accumulator, not the ended one.
                refreshCrossingHint(db, written.state)
            }
            written
        }
        // Best-effort and outside the failure boundary: the write is already durable, so a
        // scheduling failure must not report the relapse as unwritten.
        if (result is RelapseResult.RolledOver) guardingStore({ }) { scheduler.reconcile(habitId) }
        return relapseOutcome(result)
    }

    /**
     * §6 on-read evaluation entry for the UI (plan §8 Step 5): resolve the displayed habit
     * (selected, else first in display order — deterministic, unlike the old unflagged
     * `LIMIT 1`), then evaluate it. Triggered from the ViewModel's `init` and the foreground
     * lifecycle callback — never by composition (Decision 9). Emits and returns null when no
     * habit has been set up yet. The selection flag is read under the evaluation mutex so a
     * concurrent [selectHabit]/[onboard] (notification deep link racing a cold-start refresh)
     * cannot have its write overtaken by this read.
     */
    suspend fun refreshActive(): HabitState? {
        val db = openStore() ?: run {
            _loadFailed.value = true
            return _state.value
        }
        val state = guardingStore(
            fallback = {
                _loadFailed.value = true
                _state.value
            },
        ) {
            val profile = db.userProfileDao().getActive() ?: run {
                publishState(null)
                return@guardingStore null
            }
            evaluationMutex.withLock {
                maybeMigrateBackdateCredit(db)
                val habit = db.habitProgressDao().getSelected(profile.userId)
                    ?: db.habitProgressDao().getFirstForProfile(profile.userId)
                if (habit == null) {
                    publishState(null)
                    null
                } else {
                    evaluateLocked(db, habit.progressId, forceDisplay = true)
                }
            }
        }
        // Best-effort: a background-backstop alarm miss is recovered by the next evaluation.
        state?.let { guardingStore({ }) { scheduler.reconcile(it.habitId) } }
        return state
    }

    /** All habits of the active profile, display-ordered — the switcher's read model. */
    suspend fun habits(): List<HabitSummary> {
        val db = openStore() ?: return emptyList()
        return guardingStore({ emptyList() }) {
            val profile = db.userProfileDao().getActive() ?: return@guardingStore emptyList()
            db.habitProgressDao().getForProfile(profile.userId)
                .map { HabitSummary(it.progressId, it.targetIdentifier, it.isSelected) }
        }
    }

    /**
     * Achieved-but-unacknowledged milestone celebrations across every active habit, display-
     * ordered — the shell-level splash dialog queue, independent of which habit is displayed
     * (owner device test 2027-01-02: a milestone reached on another habit never surfaced).
     * Quiet-stamped rows (ADR #392) carry acknowledged_at and stay excluded.
     */
    suspend fun pendingMilestoneDialogs(): List<PendingMilestoneDialog> {
        val db = openStore() ?: return emptyList()
        return guardingStore({ emptyList() }) {
            val profile = db.userProfileDao().getActive() ?: return@guardingStore emptyList()
            db.habitProgressDao().getForProfile(profile.userId).mapNotNull { habit ->
                val streak = db.recoveryStreakDao().getActiveStreak(habit.progressId)
                    ?: return@mapNotNull null
                val milestones = db.milestoneEventDao().getForStreak(streak.streakId)
                val pendingDays = milestones
                    .filter { it.achievedAt != null && it.acknowledgedAt == null }
                    .map { it.milestoneDay }
                if (pendingDays.isEmpty()) return@mapNotNull null
                PendingMilestoneDialog(
                    habitId = habit.progressId,
                    habitLabel = habit.targetIdentifier,
                    milestoneDays = pendingDays,
                    achievedDays = milestones
                        .filter { it.achievedAt != null }
                        .map { it.milestoneDay }
                        .toSet(),
                )
            }
        }
    }

    /** The sharing surface's read model (v16/ADR #135): every habit with every pair's flags
     *  plus the pair-level profile categories. Null = the store refused to open — the pane
     *  says so rather than claiming "no streaks"; an empty habit list is a real answer. */
    suspend fun sharingMatrix(): SharingMatrix? {
        val db = openStore() ?: return null
        return guardingStore({ null }) {
            val profile = db.userProfileDao().getActive()
                ?: return@guardingStore SharingMatrix(emptyList(), emptyMap())
            val streakRows = db.pairSharingDao().streakAll()
            val habits = db.habitProgressDao().getForProfile(profile.userId).map { habit ->
                HabitSharingItem(
                    progressId = habit.progressId,
                    label = habit.targetIdentifier,
                    perPair = streakRows
                        .filter { it.habitProgressId == habit.progressId }
                        .associate {
                            it.pairId to StreakSharingFlags(
                                shareStreak = it.shareStreak,
                                shareRelapses = it.shareRelapses,
                                shareMilestones = it.shareMilestones,
                            )
                        },
                )
            }
            val profileFlags = db.pairSharingDao().profileAll()
                .associate {
                    it.pairId to ProfileSharingFlags(
                        it.shareCheckins,
                        it.shareRecovery,
                        it.shareAvailability,
                        it.availabilityConsentPending,
                    )
                }
            SharingMatrix(habits = habits, profile = profileFlags)
        }
    }

    /** Owner ask 2026-10-04 ("you have added a partner sure but you haven't shared anything
     *  with them yet"): true when nothing is being shared with [pairId] — no streak master on
     *  and no profile category on. Null = the store refused to open (unknown, never a false
     *  "nothing shared"). */
    suspend fun sharesNothingWith(pairId: String): Boolean? =
        sharingMatrix()?.let { matrix ->
            matrix.habits.none { it.perPair[pairId]?.shareStreak == true } &&
                matrix.profile[pairId]?.let {
                    it.shareCheckIns || it.shareRecovery || it.shareAvailability
                } != true
        }

    /**
     * Full-state write of one (pair, habit) streak consent; false = store unavailable or the
     * habit is gone (the pane reverts its optimistic flip). Each switch's false→true
     * transition bumps its enable watermark — the reconcile filter then delivers only rows
     * written at/after it, so enabling never leaks the while-off backlog. A streak-master
     * rise additionally journals one targeted snapshot now (the pair just started seeing this
     * habit; waiting for the next real transition would leave their dashboard on "waiting").
     */
    suspend fun setPairStreakSharing(
        pairId: String,
        habitProgressId: String,
        shareStreak: Boolean,
        shareRelapses: Boolean,
        shareMilestones: Boolean,
    ): Boolean {
        val db = openStore() ?: return false
        val now = readings().tWallMillis
        return guardingStore({ false }) {
            val habit = db.habitProgressDao().getById(habitProgressId) ?: return@guardingStore false
            db.withWriteTransaction<Unit> {
                val before = db.pairSharingDao().streakFor(pairId, habitProgressId)
                db.pairSharingDao().upsertStreak(
                    PairStreakSharing(
                        pairId = pairId,
                        habitProgressId = habitProgressId,
                        shareStreak = shareStreak,
                        shareRelapses = shareRelapses,
                        shareMilestones = shareMilestones,
                        streakEnabledSinceMs = watermark(before?.streakEnabledSinceMs, before?.shareStreak, shareStreak, now),
                        relapseEnabledSinceMs = watermark(before?.relapseEnabledSinceMs, before?.shareRelapses, shareRelapses, now),
                        milestoneEnabledSinceMs = watermark(before?.milestoneEnabledSinceMs, before?.shareMilestones, shareMilestones, now),
                    ),
                )
                if (shareStreak && before?.shareStreak != true) {
                    // Owner directive 2026-11-09: the add names itself so the partner hears
                    // "shared a streak with you", not the generic daily snapshot.
                    PartnerActivityJournal.emitForHabit(
                        db, habit.progressId, EventPayload.TYPE_STREAK_SHARED, now,
                        targetPairId = pairId,
                    )
                }
                // Owner ruling 2026-11-09: un-sharing tells the partner this streak left their
                // view. Written after the consent flip, so the revoke kind's gates (journal +
                // reconcile) accept it on the consent row's existence alone.
                if (!shareStreak && before?.shareStreak == true) {
                    PartnerActivityJournal.emitForHabit(
                        db, habit.progressId, EventPayload.TYPE_STREAK_SHARING_STOPPED, now,
                        targetPairId = pairId,
                    )
                }
            }
            if (crossingCache != null) {
                loadState(db, habitProgressId)?.let { refreshCrossingHint(db, it) }
            }
            true
        }
    }

    /** Full-state write of one pair's profile-level categories; watermark semantics match
     *  [setPairStreakSharing]. No snapshot: attempt and session rows are announcements, not
     *  state — there is no current-state catch-up to send.
     *
     *  Step 10: an availability transition (revocation included) sets the pending marker and
     *  kicks a sync pass — the local behavior follows the switch immediately, and the marker is
     *  cleared only by the server acknowledgement CAS ([PairSharingDao.clearAvailabilityPendingIfMatches]). */
    suspend fun setPairProfileSharing(
        pairId: String,
        shareCheckIns: Boolean,
        shareRecovery: Boolean,
        shareAvailability: Boolean = false,
    ): Boolean {
        val db = openStore() ?: return false
        val now = readings().tWallMillis
        var availabilityChanged = false
        var availabilityRevokeEmitted = false
        val written = guardingStore({ false }) {
            db.withWriteTransaction<Unit> {
                val before = db.pairSharingDao().profileFor(pairId)
                // A first write with availability off expresses no choice — only an actual
                // transition (including off, once, from on) needs server convergence.
                availabilityChanged = shareAvailability != (before?.shareAvailability ?: false)
                db.pairSharingDao().upsertProfile(
                    PairProfileSharing(
                        pairId = pairId,
                        shareCheckins = shareCheckIns,
                        shareRecovery = shareRecovery,
                        checkinsEnabledSinceMs = watermark(before?.checkinsEnabledSinceMs, before?.shareCheckins, shareCheckIns, now),
                        recoveryEnabledSinceMs = watermark(before?.recoveryEnabledSinceMs, before?.shareRecovery, shareRecovery, now),
                        shareAvailability = shareAvailability,
                        availabilityEnabledSinceMs = watermark(before?.availabilityEnabledSinceMs, before?.shareAvailability, shareAvailability, now),
                        availabilityConsentPending = if (availabilityChanged) {
                            true
                        } else {
                            before?.availabilityConsentPending ?: false
                        },
                    ),
                )
                // Owner ruling 2026-11-10: switching blocked-app check-ins off tells the
                // partner the alerts stop. Written after the consent flip, like the streak
                // revoke, so the row and the switch can never disagree.
                if (!shareCheckIns && before?.shareCheckins == true) {
                    db.userProfileDao().getActive()?.let { profile ->
                        PartnerActivityJournal.emitForProfile(
                            db,
                            profile.userId,
                            EventPayload.TYPE_CHECKINS_SHARING_STOPPED,
                            now,
                            targetPairId = pairId,
                        )
                    }
                }
                // Owner ruling 2026-11-12: availability off is exactly the loophole the plan
                // missed — revoke the switch and every protective signal goes silent with no
                // notice. The partner hears the switch itself.
                if (!shareAvailability && before?.shareAvailability == true) {
                    availabilityRevokeEmitted = db.userProfileDao().getActive()?.let { profile ->
                        PartnerActivityJournal.emitForProfile(
                            db,
                            profile.userId,
                            EventPayload.TYPE_AVAILABILITY_SHARING_STOPPED,
                            now,
                            targetPairId = pairId,
                        )
                    } ?: false
                }
            }
            true
        }
        // The journal emit already nudged the sync pass; a second kick would double it.
        if (written && availabilityChanged && !availabilityRevokeEmitted) {
            PartnerSyncSignals.activityEmitted.tryEmit(Unit)
        }
        return written
    }

    /** The enable watermark: pinned at the false→true transition, kept otherwise (the value is
     *  only ever read while the switch is on). */
    private fun watermark(existing: Long?, was: Boolean?, now: Boolean, at: Long): Long =
        if (now && was != true) at else (existing ?: 0L)

    /**
     * Multi-habit switch: make [habitId] the displayed habit (one transaction), then evaluate
     * it so the UI shows a fresh accumulator rather than the last-persisted one. Selection
     * survives process death because it is a row flag, not memory. The flag write runs under
     * the evaluation mutex — see [refreshActive].
     */
    suspend fun selectHabit(habitId: String): HabitState? {
        val db = openStore() ?: return _state.value
        val state = guardingStore({ _state.value }) {
            evaluationMutex.withLock {
                val habit = db.habitProgressDao().getById(habitId) ?: return@withLock null
                db.withWriteTransaction<Unit> {
                    db.habitProgressDao().clearSelection(habit.profileId)
                    db.habitProgressDao().markSelected(habitId)
                }
                evaluateLocked(db, habitId, forceDisplay = true)
            }
        } ?: return _state.value
        guardingStore({ }) { scheduler.reconcile(habitId) }
        return state
    }

    /**
     * Renames a habit's label only. Trimmed and capped at the partner wire's label bound
     * ([EventPayload.MAX_HABIT_LABEL_LENGTH]), so the hub, picker, notifications and partner
     * events all name the habit with the same string. Publishes the refreshed state when the
     * renamed habit is the displayed one; other habits' display choice is untouched.
     */
    suspend fun renameHabit(habitId: String, label: String): RenameResult {
        val trimmed = label.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_LABEL_LENGTH) {
            return RenameResult.InvalidName
        }
        val db = openStore() ?: return RenameResult.StoreUnavailable
        return guardingStore({ RenameResult.StoreUnavailable }) {
            db.habitProgressDao().getById(habitId) ?: return@guardingStore RenameResult.NotFound
            db.withWriteTransaction<Unit> {
                db.habitProgressDao().rename(habitId, trimmed)
                // Owner directive 2026-11-09: a rename tells every pair currently sharing
                // this streak; the journal gate keeps it to sharing pairs alone.
                PartnerActivityJournal.emitForHabit(
                    db, habitId, EventPayload.TYPE_STREAK_RENAMED, readings().tWallMillis,
                )
            }
            val displayed = evaluationMutex.withLock {
                if (_state.value?.habitId == habitId) loadState(db, habitId)?.also(::publishState) else _state.value
            }
            RenameResult.Renamed(displayed)
        }
    }

    /**
     * Deletes a habit and everything that belongs to it on this device: its streaks, milestone
     * rows, and its per-pair sharing consent. Pending milestone alarms are cancelled before the
     * rows disappear — [MilestoneScheduler.reconcile] cannot find a habit that is already gone.
     * Delivered partner activity is not recalled (it is the partner's record); removing the
     * consent rows simply stops future sharing. When the deleted habit was the displayed one,
     * the next habit in display order takes its place, or the screen returns to setup.
     */
    suspend fun deleteHabit(habitId: String): DeleteResult {
        val db = openStore() ?: return DeleteResult.StoreUnavailable
        return guardingStore({ DeleteResult.StoreUnavailable }) {
            val habit = db.habitProgressDao().getById(habitId) ?: return@guardingStore DeleteResult.NotFound
            val wasDisplayed = _state.value?.habitId == habitId
            val next = evaluationMutex.withLock {
                scheduler.cancelFor(habitId)
                db.withWriteTransaction<Unit> {
                    // Owner directive 2026-11-09: each pair sharing this streak is told it was
                    // deleted. Targeted, and written before the consent rows disappear so the
                    // journal gate still sees the sharing; the row also carries the habit id
                    // the receiver needs to drop its per-streak entry.
                    val deletedAtMs = readings().tWallMillis
                    db.pairSharingDao().streakAll()
                        .filter { it.habitProgressId == habitId && it.shareStreak }
                        .forEach { sharing ->
                            PartnerActivityJournal.emitForHabit(
                                db, habitId, EventPayload.TYPE_STREAK_DELETED, deletedAtMs,
                                targetPairId = sharing.pairId,
                            )
                        }
                    // Milestones key on streak rows (subquery), so they go first.
                    db.milestoneEventDao().deleteForHabit(habitId)
                    db.recoveryStreakDao().deleteForHabit(habitId)
                    db.pairSharingDao().deleteStreakForHabit(habitId)
                    // Urge rows are the user's own record: they survive, unlinked.
                    db.recoverySessionDao().clearHabitLink(habitId)
                    db.habitProgressDao().delete(habit)
                }
                crossingCache?.remove(habitId)
                if (!wasDisplayed) return@withLock _state.value
                val profile = db.userProfileDao().getActive()
                val fallback = profile?.let {
                    db.habitProgressDao().getSelected(it.userId)
                        ?: db.habitProgressDao().getFirstForProfile(it.userId)
                }
                if (fallback == null) {
                    publishState(null)
                    null
                } else {
                    evaluateLocked(db, fallback.progressId, forceDisplay = true)
                }
            }
            // Best-effort: the delete is already durable, so a scheduling failure must not
            // report it as unwritten.
            next?.let { guardingStore({ }) { scheduler.reconcile(it.habitId) } }
            DeleteResult.Deleted(next)
        }
    }

    /**
     * §6 on-read evaluation under the mutex: advance [habitId]'s accumulator from live clocks
     * and persist anchor + record in one transaction. Triggered by app foreground/ViewModel/
     * alarm receivers (Step 4/5), never by recomposition. Ends with the §8 Step 4
     * reconciliation — the app-foreground alarm backstop. The displayed state is only
     * refreshed when [habitId] IS the displayed habit (multi-habit: a background habit's
     * milestone alarm must not swap what the UI shows).
     */
    suspend fun evaluate(habitId: String): HabitState? {
        val db = openStore() ?: return _state.value
        val state = guardingStore({ _state.value }) {
            evaluationMutex.withLock { evaluateLocked(db, habitId, forceDisplay = false) }
        }
        // Best-effort: this call IS the alarm backstop, so a scheduling failure is recovered
        // by the next evaluation.
        guardingStore({ }) { scheduler.reconcile(habitId) }
        return state
    }

    /**
     * Freshness pass for shared streaks (owner-approved design, owner-issues register #17):
     * evaluate every habit whose cached next-day-crossing instant has passed. Wired into the
     * existing periodic sender pass; a locked vault yields no store, so this no-ops and the
     * next foreground evaluation still emits the missed crossing. The accumulator decides
     * whether a day actually crossed — this loop never asserts a count, and the ordinary
     * day-crossing guard keeps it to one STREAK_UPDATED per day.
     *
     * Returns the habit ids the hint selected, so the caller can deliver any milestone the
     * evaluation just stamped — reconcile cancelled its alarm (ADR #341).
     */
    suspend fun evaluateDueStreaks(nowMs: Long = System.currentTimeMillis()): List<String> {
        val due = crossingCache?.dueHabits(nowMs).orEmpty()
        for (habitId in due) {
            evaluate(habitId)
        }
        return due
    }

    /**
     * §8 Step 4 splash-card dismissal. Keyed by (habit, day) and resolved to the active
     * streak inside the transaction — a dismissal that races a rollover acks the new streak's
     * same-day row, which the DAO guard (`achieved_at IS NOT NULL`) leaves untouched.
     */
    suspend fun acknowledgeMilestone(habitId: String, milestoneDay: Int) {
        val db = openStore() ?: return
        guardingStore({ }) {
            db.withWriteTransaction<Unit> {
                val streak = db.recoveryStreakDao().getActiveStreak(habitId) ?: return@withWriteTransaction
                db.milestoneEventDao().acknowledge(streak.streakId, milestoneDay, readings().tWallMillis)
            }
            // An acknowledged milestone belongs to any habit (owner device test 2027-01-02 — the
            // dialog is no longer limited to the displayed one): only the displayed habit's
            // snapshot is republished, so the ack never swaps what the UI shows.
            if (_state.value?.habitId == habitId) loadState(db, habitId)?.let { publishState(it) }
        }
    }

    /**
     * Caller must already hold [evaluationMutex]. [forceDisplay] is set by the selection-side
     * callers (refresh/select/onboard/relapse); the alarm-side path leaves it false so only
     * the displayed habit's state is emitted.
     */
    private suspend fun evaluateLocked(
        db: AppRulesStore,
        habitId: String,
        forceDisplay: Boolean,
    ): HabitState? {
        repeat(MAX_EVALUATION_ATTEMPTS) {
            val outcome = db.withWriteTransaction { evaluateOnce(db, habitId) }
            if (outcome is Outcome.Settled) {
                if (
                    forceDisplay ||
                    (outcome.state != null && outcome.state.habitId == _state.value?.habitId)
                ) {
                    publishState(outcome.state)
                }
                // A hint for a habit/streak that no longer exists would otherwise evaluate
                // every pass forever; removal is the self-heal (delete/unpair paths also do it).
                outcome.state?.let { refreshCrossingHint(db, it) }
                    ?: crossingCache?.remove(habitId)
                return outcome.state
            }
        }
        // Retries exhausted (a writer bypassed the mutex twice): keep the last emitted state
        // and let the next trigger evaluate again.
        return _state.value
    }

    /** Caller must already hold [evaluationMutex] and be inside a write transaction. */
    private suspend fun evaluateOnce(db: AppRulesStore, habitId: String): Outcome {
        val habit = db.habitProgressDao().getById(habitId) ?: return Outcome.Settled(null)
        val streak = db.recoveryStreakDao().getActiveStreak(habitId) ?: return Outcome.Settled(null)
        val readings = readings()

        return when (val evaluation = StreakTimer.evaluate(streak.toAnchor(), readings)) {
            // The active-streak read above cannot return an already-relapsed row inside the
            // write transaction; kept as the engine's defensive guard — re-fetch instead.
            StreakEvaluation.Superseded -> Outcome.Retry

            is StreakEvaluation.RejectedBackwardClock -> {
                // Nothing persisted (§9): hold the last valid accumulator, retry next evaluation.
                recordAnomaly(evaluation.anomaly)
                stampAchievedMilestones(db, habitId, streak, streak.currentStreakElapsedMs, readings.tWallMillis)
                Outcome.Settled(habitStateOf(db, habit, streak))
            }

            is StreakEvaluation.Advance -> {
                val updated = db.recoveryStreakDao().compareAndUpdateAnchor(
                    streakId = streak.streakId,
                    tWallLastObserved = evaluation.tWallLastObserved,
                    rBootLastObserved = evaluation.rBootLastObserved,
                    bootCountLastObserved = evaluation.bootCountLastObserved,
                    currentStreakElapsedMs = evaluation.currentStreakElapsedMs,
                    expectedRowVersion = streak.rowVersion,
                )
                if (updated == 0) {
                    // §8 Step 2.7: another writer advanced past us — re-fetch and retry.
                    recordAnomaly(
                        StreakAnomaly(
                            type = StreakAnomalyType.VERSION_CONFLICT,
                            tWallMillis = readings.tWallMillis,
                            rBootMillis = readings.rBootMillis,
                            bootCount = readings.bootCount,
                            deltaMs = null,
                            resolution = AnomalyResolution.RETRIED_AFTER_REFETCH,
                        ),
                    )
                    return Outcome.Retry
                }
                db.habitProgressDao().raiseAllTimeMax(habitId, evaluation.currentStreakElapsedMs)
                evaluation.anomaly?.let(::recordAnomaly)
                stampAchievedMilestones(db, habitId, streak, evaluation.currentStreakElapsedMs, readings.tWallMillis)
                if (dayOf(evaluation.currentStreakElapsedMs) > dayOf(streak.currentStreakElapsedMs)) {
                    // Appendix A.3: day-crossing only — bounds the partner feed to one
                    // STREAK_UPDATED per clean day instead of one per evaluation.
                    PartnerActivityJournal.emitForHabit(
                        db, habitId, EventPayload.TYPE_STREAK_UPDATED, readings.tWallMillis,
                    )
                }
                Outcome.Settled(
                    habitStateOf(
                        db,
                        habit,
                        streak.copy(currentStreakElapsedMs = evaluation.currentStreakElapsedMs),
                    ),
                )
            }
        }
    }

    /**
     * §6 step 8 first crossing: stamp `achieved_at` for every milestone whose day threshold
     * the streak's accumulator has reached. The DAO update is guarded `achieved_at IS NULL`,
     * so a milestone already celebrated is never re-stamped.
     */
    private suspend fun stampAchievedMilestones(
        db: AppRulesStore,
        habitId: String,
        streak: RecoveryStreak,
        currentStreakElapsedMs: Long,
        tWallMillis: Long,
    ) {
        // Milestones are rows, not a fixed enum of three: the ladder grew after some streaks
        // already existed (owner ruling 2026-11-07), so every evaluation backs the missing
        // rungs in before stamping. IGNORE keeps it a no-op once they exist.
        db.milestoneEventDao().insertMissing(milestoneRows(streak.streakId))
        db.milestoneEventDao().getForStreak(streak.streakId)
            .filter {
                it.achievedAt == null && currentStreakElapsedMs >= it.milestoneDay * StreakTimer.DAY_MS
            }
            .forEach {
                val stamped = db.milestoneEventDao().markAchieved(streak.streakId, it.milestoneDay, tWallMillis)
                // Appendix A.3: one MILESTONE_REACHED per *newly* stamped day — a day already
                // achieved by a racing writer must not be re-announced to the partner.
                if (stamped > 0) {
                    PartnerActivityJournal.emitForHabit(
                        db, habitId, EventPayload.TYPE_MILESTONE_REACHED, tWallMillis,
                        milestoneDay = it.milestoneDay,
                    )
                }
            }
    }

    /**
     * ADR #392: milestones a backdated start (or backdated relapse, or the migration sweep)
     * has already crossed are history — stamped achieved, notified and acknowledged together
     * so the local notification, the splash card and the partner journal all stay silent
     * ("we focus on the future"). Rungs not yet reached stay null and fire through the
     * normal [stampAchievedMilestones] path when their day comes.
     */
    private suspend fun stampAchievedMilestonesQuietly(
        db: AppRulesStore,
        streakId: String,
        currentStreakElapsedMs: Long,
        tWallMillis: Long,
    ) {
        db.milestoneEventDao().insertMissing(milestoneRows(streakId))
        db.milestoneEventDao().getForStreak(streakId)
            .filter {
                it.achievedAt == null && currentStreakElapsedMs >= it.milestoneDay * StreakTimer.DAY_MS
            }
            .forEach {
                db.milestoneEventDao().markAchievedQuietly(streakId, it.milestoneDay, tWallMillis)
            }
    }

    /**
     * ADR #392 one-time sweep for streaks created under the old "identity, never credit" rule:
     * a stored start sitting a full day or more before its setup instant
     * (`t_wall_last_observed − current_streak_elapsed_ms`) was an earlier-day pick — the old
     * picker stored that day's local midnight, while a same-day pick sits under a day before
     * setup — so the credit the user chose is granted now. Absolute gap, not local dates: a
     * timezone change between setup and update cannot misread a pick. Tested against DST
     * days, a 25-hour day can over-credit a late same-day pick by under a day and a 23-hour
     * day can miss an earlier-day pick — a miss beats a false credit.
     *
     * Runs once per install behind [backdateMigrationDone]; after the credit the anchor
     * invariant `t_wall_last_observed − elapsed == recovery_start_at` makes a re-run a no-op
     * (which is what lets the defaulted test gate call it freely). No MILESTONE_REACHED
     * journal rows — history is not re-announced — but one STREAK_UPDATED snapshot per
     * credited habit so a sharing partner's dashboard shows the true day count immediately
     * (that kind is notification-silent and dropped from the partner feed).
     */
    private suspend fun maybeMigrateBackdateCredit(db: AppRulesStore) {
        if (backdateMigrationDone()) return
        val now = readings()
        db.withWriteTransaction<Unit> {
            for (habitId in db.recoveryStreakDao().activeHabitIds()) {
                val streak = db.recoveryStreakDao().getActiveStreak(habitId) ?: continue
                val setupWallMs = streak.tWallLastObserved - streak.currentStreakElapsedMs
                if (setupWallMs - streak.recoveryStartAt < StreakTimer.DAY_MS) continue
                val credited = (now.tWallMillis - streak.recoveryStartAt)
                    .coerceAtLeast(streak.currentStreakElapsedMs)
                if (credited <= streak.currentStreakElapsedMs) continue
                val updated = db.recoveryStreakDao().compareAndUpdateAnchor(
                    streakId = streak.streakId,
                    tWallLastObserved = now.tWallMillis,
                    rBootLastObserved = now.rBootMillis,
                    bootCountLastObserved = now.bootCount,
                    currentStreakElapsedMs = credited,
                    expectedRowVersion = streak.rowVersion,
                )
                if (updated == 0) continue
                db.habitProgressDao().raiseAllTimeMax(habitId, credited)
                stampAchievedMilestonesQuietly(db, streak.streakId, credited, now.tWallMillis)
                PartnerActivityJournal.emitForHabit(
                    db, habitId, EventPayload.TYPE_STREAK_UPDATED, now.tWallMillis,
                )
            }
        }
        markBackdateMigrationDone()
    }

    /** Caller must already hold [evaluationMutex] and be inside a write transaction. */
    private suspend fun relapseOnce(
        db: AppRulesStore,
        habitId: String,
        backdatedRelapseAt: Long?,
    ): RelapseResult {
        val habit = db.habitProgressDao().getById(habitId) ?: return RelapseResult.NoActiveStreak
        val streak = db.recoveryStreakDao().getActiveStreak(habitId) ?: return RelapseResult.NoActiveStreak
        val readings = readings()
        val relapsedAt = backdatedRelapseAt ?: readings.tWallMillis

        if (!StreakTimer.isRelapseTimestampValid(streak.recoveryStartAt, relapsedAt)) {
            recordAnomaly(
                StreakAnomaly(
                    type = StreakAnomalyType.RELAPSE_ROLLBACK_REJECTED,
                    tWallMillis = relapsedAt,
                    rBootMillis = readings.rBootMillis,
                    bootCount = readings.bootCount,
                    deltaMs = relapsedAt - streak.recoveryStartAt,
                    resolution = AnomalyResolution.REJECTED_INVALID_INPUT,
                ),
            )
            return RelapseResult.RejectedBeforeStreakStart
        }
        val lastRelapse = habit.lastRelapseTimestamp
        if (lastRelapse != null && abs(readings.tWallMillis - lastRelapse) < IDEMPOTENCY_WINDOW_MS) {
            return RelapseResult.DuplicateIgnored
        }

        // Running record from the ending streak's accumulator before it is superseded
        // (§8 Step 2.6) — the freshest value available even if the preceding evaluation
        // was rejected by an anomaly.
        db.habitProgressDao().raiseAllTimeMax(habitId, streak.currentStreakElapsedMs)
        db.recoveryStreakDao().markRelapsed(
            streakId = streak.streakId,
            relapsedAt = relapsedAt,
            bootCount = readings.bootCount,
            elapsedRealtimeMs = readings.rBootMillis,
        )
        db.habitProgressDao().recordRelapse(habitId, relapsedAt)

        // ADR #392: the new streak starts at the relapse time — a same-day relapse behaves
        // as before (starts now, elapsed 0); a backdated relapse credits the time since
        // that moment, its already-crossed milestones stamped quietly.
        val freshElapsedMs = (readings.tWallMillis - relapsedAt).coerceAtLeast(0L)
        val newStreakId = UUID.randomUUID().toString()
        db.recoveryStreakDao().insert(
            RecoveryStreak(
                streakId = newStreakId,
                habitId = habitId,
                recoveryStartAt = relapsedAt,
                tWallLastObserved = readings.tWallMillis,
                rBootLastObserved = readings.rBootMillis,
                bootCountLastObserved = readings.bootCount,
                currentStreakElapsedMs = freshElapsedMs,
            ),
        )
        db.milestoneEventDao().insertAll(milestoneRows(newStreakId))
        if (freshElapsedMs > 0) {
            db.habitProgressDao().raiseAllTimeMax(habitId, freshElapsedMs)
            stampAchievedMilestonesQuietly(db, newStreakId, freshElapsedMs, readings.tWallMillis)
        }

        // Appendix A.3: post-rollover snapshot (fresh streak, empty milestone list, bumped
        // count) plus wire v2's [endedDays] — the streak's displayed day-count when it ended:
        // completed whole days floored at 1 (ADR #176), the same scale the sender's own card
        // showed. The occurrence is the relapse time — backdated when logged retrospectively —
        // while the journal's retention clock stays real write time.
        PartnerActivityJournal.emitForHabit(
            db, habitId, EventPayload.TYPE_RELAPSE_RECORDED,
            occurredAtMs = relapsedAt, createdAtMs = readings.tWallMillis,
            endedDays = maxOf(1, dayOf(streak.currentStreakElapsedMs)),
        )

        return RelapseResult.RolledOver(requireNotNull(loadState(db, habitId)))
    }

    private suspend fun loadState(db: AppRulesStore, habitId: String): HabitState? {
        val habit = db.habitProgressDao().getById(habitId) ?: return null
        val streak = db.recoveryStreakDao().getActiveStreak(habitId) ?: return null
        return habitStateOf(db, habit, streak)
    }

    private suspend fun habitStateOf(
        db: AppRulesStore,
        habit: HabitProgress,
        streak: RecoveryStreak,
    ): HabitState {
        // Reads back what onboard() wrote (severity.name); any other value is a corrupted
        // store, not a case to paper over.
        val severity = WithdrawalSeverity.valueOf(habit.onboardingSeverityLevel)
        return HabitState(
            habitId = habit.progressId,
            streakId = streak.streakId,
            targetLabel = habit.targetIdentifier,
            recoveryStartAt = streak.recoveryStartAt,
            currentStreakElapsedMs = streak.currentStreakElapsedMs,
            allTimeMaxElapsedMs = maxOf(
                habit.allTimeMaxStreakElapsedMs,
                streak.currentStreakElapsedMs,
            ),
            // Completed whole days, floored at 1 (owner rulings ADR #128, display rule revised
            // by ADR #176): never 0, and the same scale every countdown uses.
            currentDay = maxOf(1, dayOf(streak.currentStreakElapsedMs)),
            habitDurationYears = habit.habitDurationYears,
            severity = severity,
            withdrawalWeeks = WithdrawalCurve.weeks(habit.habitDurationYears, severity),
            milestones = db.milestoneEventDao().getForStreak(streak.streakId),
        )
    }

    /**
     * Register [state]'s next whole-day instant for the periodic sender pass — only while some
     * pair shares the streak (the same consent the emission itself needs). The instant comes
     * from the accumulator's own clock plus the wall time of this write; the accumulator is
     * the only crossing source, whether it grew by evaluation or holds a backdated start's
     * credit (ADR #392).
     */
    private suspend fun refreshCrossingHint(db: AppRulesStore, state: HabitState) {
        val cache = crossingCache ?: return
        val shared = db.pairSharingDao().streakAll()
            .any { it.habitProgressId == state.habitId && it.shareStreak }
        if (!shared) {
            cache.remove(state.habitId)
            return
        }
        val rawDay = state.currentStreakElapsedMs / StreakTimer.DAY_MS
        val remaining = (rawDay + 1) * StreakTimer.DAY_MS - state.currentStreakElapsedMs
        cache.record(
            PartnerStreakCrossingCache.Entry(
                habitId = state.habitId,
                streakId = state.streakId,
                daysFree = state.currentDay,
                nextCrossingAtMs = readings().tWallMillis + remaining,
            ),
        )
    }

    /** Completed clean days of an accumulator — the engine's day-crossing unit (partner
     *  snapshots, milestone thresholds). [HabitState.currentDay] adds only the never-0 floor. */
    private fun dayOf(elapsedMs: Long): Int = (elapsedMs / StreakTimer.DAY_MS).toInt()

    private fun RecoveryStreak.toAnchor() = StreakAnchor(
        tWallLastObserved = tWallLastObserved,
        rBootLastObserved = rBootLastObserved,
        bootCountLastObserved = bootCountLastObserved,
        currentStreakElapsedMs = currentStreakElapsedMs,
        rowVersion = rowVersion,
        relapsedAt = relapsedAt,
    )

    private fun milestoneRows(streakId: String): List<MilestoneEvent> =
        MilestoneEvent.MILESTONE_DAYS.map { MilestoneEvent(streakId = streakId, milestoneDay = it) }

    private sealed interface Outcome {
        data class Settled(val state: HabitState?) : Outcome
        data object Retry : Outcome
    }

    companion object {
        /** §9 DB-level idempotency window for relapse writes (UI debounce is the first line). */
        const val IDEMPOTENCY_WINDOW_MS = 10_000L

        /** Same bound the partner wire enforces, so a renamed label survives every surface. */
        const val MAX_LABEL_LENGTH = EventPayload.MAX_HABIT_LABEL_LENGTH

        private const val MAX_EVALUATION_ATTEMPTS = 2

        private const val EVENT_STREAK_CREATE = "streak_create"
        private const val EVENT_RELAPSE_LOG = "relapse_log"
        private const val EVENT_STREAK_ANOMALY = "streak_anomaly"

        private const val TAG = "MyExodusHabitRepo"
    }
}
