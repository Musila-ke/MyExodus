package com.example.myexodus.streaks

import android.content.Context
import com.example.myexodus.data.db.AppRulesStore
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.RecoveryStreak
import com.example.myexodus.notifications.NotificationAccess
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder

/**
 * §6/§8 Step 4 "milestone alarm firing", kept out of the receiver so it is testable without
 * Robolectric broadcast plumbing. The alarm firing is never proof the milestone is real:
 * the on-read evaluation re-derives elapsed time from the live clocks, the milestone is
 * re-read from durable state, and only then does the atomic claim decide whether this
 * invocation posts — overlapping firings of the same alarm post at most once.
 *
 * §14 catch-up delivery (device-caught 2026-09-27): an alarm cannot fire when its crossing
 * lands in an off/reboot window (alarms never survive a reboot) or when an OEM suppresses the
 * broadcast, and until now the alarm was the *only* caller that posted — so a missed firing
 * meant the milestone was never announced at all (the owner's Day 7 crossed during a
 * three-minute reboot window; the row sat achieved-and-unclaimed with no notification). The
 * atomic claim was always designed for exactly-once across paths, so it now also backs
 * [catchUpAll], one sweep with two callers: [MilestoneBootReceiver] after boot reconciliation
 * (Decision 9's `BOOT_COMPLETED` evaluation trigger) and the streaks ViewModel on every
 * app-foreground refresh. Finding #22 (device-caught 2026-10-16): the first foreground version
 * delivered only the *displayed* habit, so an unfocused habit's missed crossing sat
 * achieved-and-unclaimed with no retry (its day-7 alarm left the queue unposted, and a 16-day
 * uptime meant the boot sweep never ran) — the sweep now covers every active habit, and its
 * per-habit evaluation also re-arms each habit's projected alarms. Whichever path runs first
 * posts; the rest return on the consumed claim.
 *
 * Background evaluation boundary (ADR #341, 2026-12-19): the partner-sync pass's due-streak
 * evaluation and the widget writer's day-boundary refresh also evaluate in the background;
 * when one stamps a milestone, [MilestoneScheduler.reconcile] cancels its pending alarm, so the
 * caller delivers through [deliverUnclaimedFor] immediately instead of waiting for an app open.
 */
class MilestoneAlerter(
    private val context: Context,
    private val storeFactory: AppRulesStoreFactory,
    private val repository: HabitRepository,
    private val anomalyLog: StreakAnomalyLog,
    private val readings: () -> TimeReadings,
    private val diagnostics: DiagnosticsRecorder,
) {

    suspend fun handle(streakId: String, milestoneDay: Int) {
        val store = storeFactory.open() ?: return
        val streak = store.recoveryStreakDao().getById(streakId)
        if (streak == null) {
            diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "no_streak")
            return
        }
        if (streak.relapsedAt != null) {
            diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "relapsed")
            return
        }

        repository.evaluate(streak.habitId)

        val milestone = store.milestoneEventDao().get(streakId, milestoneDay)
        if (milestone == null) {
            diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "no_milestone")
            return
        }
        if (milestone.achievedAt == null) {
            diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "not_achieved")
            return
        }
        claimAndPost(store, streak, milestoneDay)
    }

    /**
     * §14 catch-up sweep: every active habit is evaluated (a crossing that happened while the
     * device was off — or while no alarm could fire — is stamped here), then any
     * achieved-but-unclaimed milestone is delivered. Runs right after the boot alarm
     * reconciliation and on every app-foreground refresh; the foreground run is what covers
     * OEM-suppressed alarms with no reboot, for every habit, focused or not (finding #22). An
     * unavailable store (pre-unlock) skips silently — the next trigger repeats the sweep.
     */
    suspend fun catchUpAll() {
        val store = storeFactory.open() ?: return
        store.recoveryStreakDao().activeHabitIds().forEach { habitId ->
            repository.evaluate(habitId)
            postUnclaimedFor(store, habitId)
        }
    }

    /**
     * Background-evaluation boundary (ADR #341): [habitIds] were just evaluated by a caller
     * with no catch-up sweep behind it, so deliver any achieved-but-unclaimed milestone they
     * stamped now — without re-evaluating. Exactly-once still rides the atomic claim, and a
     * locked vault skips silently like [catchUpAll].
     */
    suspend fun deliverUnclaimedFor(habitIds: Collection<String>) {
        if (habitIds.isEmpty()) return
        val store = storeFactory.open() ?: return
        habitIds.forEach { postUnclaimedFor(store, it) }
    }

    private suspend fun postUnclaimedFor(store: AppRulesStore, habitId: String) {
        val streak = store.recoveryStreakDao().getActiveStreak(habitId) ?: return
        store.milestoneEventDao().getForStreak(streak.streakId)
            .filter { it.achievedAt != null && it.notificationSentAt == null }
            .forEach { claimAndPost(store, streak, it.milestoneDay) }
    }

    private suspend fun claimAndPost(store: AppRulesStore, streak: RecoveryStreak, milestoneDay: Int) {
        // Fetched before the claim: a missing habit row skips like a denial, without consuming
        // the claim (FK cascade makes it impossible while the streak exists).
        val habit = store.habitProgressDao().getById(streak.habitId)
        if (habit == null) {
            diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "habit_missing")
            return
        }
        // §6 step 4 / §9: denied permission skips silently WITHOUT consuming the claim, so the
        // §14 delivery counter keeps meaning "a notification was actually posted". Once per
        // process: the catch-up sweep retries every foreground refresh while an unclaimed
        // milestone waits, and the NOTIFICATIONS transition row already names the gate.
        if (!NotificationAccess.canPost(context)) {
            if (postDeniedLogged.compareAndSet(false, true)) {
                diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "post_denied")
            }
            return
        }
        val nowWall = readings().tWallMillis
        if (store.milestoneEventDao()
                .claimNotification(streak.streakId, milestoneDay, nowWall) != 1
        ) {
            diagnostics.record(DiagnosticArea.STREAKS, "milestone_skipped", "claim_taken")
            return
        }

        anomalyLog.appendMilestonePosted(milestoneDay, nowWall)
        diagnostics.record(DiagnosticArea.STREAKS, "milestone_posted", "day:$milestoneDay")
        StreakNotifications.postMilestone(
            context = context,
            streakId = streak.streakId,
            milestoneDay = milestoneDay,
            habitLabel = habit.targetIdentifier,
            habitId = streak.habitId,
        )
    }

    private val postDeniedLogged = java.util.concurrent.atomic.AtomicBoolean(false)
}
