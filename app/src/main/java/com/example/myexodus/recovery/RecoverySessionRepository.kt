package com.example.myexodus.recovery

import com.example.myexodus.accountability.sync.PartnerSyncSignals
import com.example.myexodus.data.db.AppRulesStore
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.VaultLockedException
import com.example.myexodus.data.db.dao.SessionCount
import com.example.myexodus.data.db.entity.RecoverySession
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * The urge/recovery session log (v3 W7). Writes are best-effort by contract (FR-5): the
 * intervention UI is never gated on storage, so every method tolerates a store that is not
 * open and simply skips the write — a logged session is a nicety, the practice itself is not.
 */
class RecoverySessionRepository(
    private val storeFactory: AppRulesStoreFactory,
    private val diagnostics: DiagnosticsRecorder,
) {

    /** See [abandonQuietly] — outlives any single composition. */
    private val writes = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /**
     * A closed app-lock gate is the same "store is not open" this class tolerates everywhere;
     * [AppRulesStoreFactory.open] throws for it (§8.3), and the widget's urge action runs with
     * the app backgrounded — an uncaught throw there killed the process (2026-11-16).
     */
    private fun openStore(): AppRulesStore? =
        try {
            storeFactory.open()
        } catch (e: VaultLockedException) {
            // The session is skipped by contract; the ledger row exists so a support report can
            // explain a missing history row instead of leaving the user to guess.
            diagnostics.record(DiagnosticArea.RECOVERY, "store_locked")
            null
        }

    /** Starts a technique session; returns its id whether or not the row could be written. */
    suspend fun start(
        technique: String,
        intensityStart: Int?,
        entry: String,
        zoneId: String,
        nowEpochMs: Long,
        habitId: String? = null,
        category: String? = null,
        actionId: String? = null,
    ): String {
        val id = UUID.randomUUID().toString()
        val store = openStore() ?: return id
        store.recoverySessionDao().insert(
            RecoverySession(
                id = id,
                technique = technique,
                habitId = habitId,
                category = category,
                actionId = actionId,
                intensityStart = intensityStart,
                startedAtEpochMs = nowEpochMs,
                zoneId = zoneId,
                entry = entry,
            ),
        )
        return id
    }

    /** Terminal transition. [state] must be COMPLETED or ABANDONED — INTERRUPTED is the
     *  app-start sweep's, and STARTED is not an end. No-op when the row never landed. */
    suspend fun finish(
        id: String,
        state: String,
        intensityEnd: Int?,
        nowEpochMs: Long,
        checkIn: String? = null,
    ) {
        require(state == RecoverySession.STATE_COMPLETED || state == RecoverySession.STATE_ABANDONED) {
            "finish() takes a terminal state, not $state"
        }
        val store = openStore() ?: return
        val dao = store.recoverySessionDao()
        val session = dao.byId(id) ?: return
        // First terminal state wins: a UI end racing the app-start sweep (or a surface leaving
        // composition right after "done") must never relabel a finished session.
        if (session.isTerminal) return
        dao.update(
            session.copy(
                state = state,
                intensityEnd = intensityEnd,
                checkIn = checkIn ?: session.checkIn,
                endedAtEpochMs = nowEpochMs,
                durationSec = ((nowEpochMs - session.startedAtEpochMs) / 1000).coerceAtLeast(0).toInt(),
            ),
        )
        // Owner 2026-11-02: a terminal session is mirrorable now — deliver it now, not on the
        // next 15-min pass. Same kick as every other shared write.
        PartnerSyncSignals.activityEmitted.tryEmit(Unit)
    }

    /**
     * FR-5 best-effort abandon: the surface that knew about the session is leaving composition
     * (tab switch, back navigation), so its own coroutine scope dies with it. This write runs on
     * a scope that outlives the UI — the row must not be left STARTED for the sweep to relabel.
     */
    fun abandonQuietly(id: String) {
        writes.launch { finish(id, RecoverySession.STATE_ABANDONED, null, System.currentTimeMillis()) }
    }

    /** The "log it and go home" path (Req 10): no technique was practised, so the row is born
     *  terminal and is deliberately never mirrored (the drain query skips [RecoverySession.TECHNIQUE_NONE]). */
    suspend fun logOnly(
        intensity: Int?,
        entry: String,
        zoneId: String,
        nowEpochMs: Long,
        habitId: String? = null,
        category: String? = null,
        actionId: String? = null,
    ) {
        val store = openStore() ?: return
        store.recoverySessionDao().insert(
            RecoverySession(
                id = UUID.randomUUID().toString(),
                technique = RecoverySession.TECHNIQUE_NONE,
                habitId = habitId,
                category = category,
                actionId = actionId,
                intensityStart = intensity,
                state = RecoverySession.STATE_COMPLETED,
                startedAtEpochMs = nowEpochMs,
                endedAtEpochMs = nowEpochMs,
                durationSec = 0,
                zoneId = zoneId,
                entry = entry,
            ),
        )
    }

    /** v2 M2.4 adapted: rows a process death left STARTED past [RecoverySession.STALE_SESSION_MS]
     *  close as INTERRUPTED. Terminal rows are untouched, so a session cannot be double-ended;
     *  the mirror needs no reconciling event because a STARTED row was never mirrorable (the
     *  drain requires a terminal state) and its interruption simply makes it drainable now. */
    suspend fun interruptStale(nowEpochMs: Long): Int {
        val store = openStore() ?: return 0
        return store.recoverySessionDao().interruptStale(
            cutoffEpochMs = nowEpochMs - RecoverySession.STALE_SESSION_MS,
            staleMs = RecoverySession.STALE_SESSION_MS,
            staleSec = (RecoverySession.STALE_SESSION_MS / 1000).toInt(),
        )
    }

    /**
     * Removes one row from this device. The session goes before its mirror links: a link that
     * survives its session is inert, but a link removed while the session still exists would let
     * the drain deliver the event to that pair a second time. A copy already delivered stays
     * with the partner; nothing retracts it.
     */
    suspend fun delete(id: String) {
        val dao = openStore()?.recoverySessionDao() ?: return
        dao.deleteById(id)
        dao.deleteLinksFor(id)
    }

    /** [habitId] null = every row, including rows logged with no habit. */
    suspend fun page(limit: Int, offset: Int, habitId: String? = null): List<RecoverySession> =
        openStore()?.recoverySessionDao()?.page(limit, offset, habitId) ?: emptyList()

    suspend fun count(): Long = openStore()?.recoverySessionDao()?.count() ?: 0

    /** Per-(state, technique) counts at or after [fromMs] (`0` = all time), for the history summary. */
    suspend fun countsByStateSince(fromMs: Long, habitId: String? = null): List<SessionCount> =
        openStore()?.recoverySessionDao()?.countsByStateSince(fromMs, habitId) ?: emptyList()

}
