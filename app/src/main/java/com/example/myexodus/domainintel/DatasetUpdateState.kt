package com.example.myexodus.domainintel

import android.content.Context
import android.os.SystemClock
import androidx.core.content.edit
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Persisted state for the signed dataset channel (plan §8.9/§4.9): the one shared 24-hour
 * check timestamp, failure backoff, signed kill-switch state, metadata version floors for
 * rollback refusal, and the clock-trust record used for TIME_UNTRUSTED.
 */
@Singleton
class DatasetUpdateState @Inject constructor(
    @ApplicationContext context: Context,
) {

    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    val nextCheckAtUtc: Long get() = prefs.getLong(KEY_NEXT_CHECK, 0L)

    /**
     * §8.10: a missing/corrupt committed file must not wait out the 24-hour slot — not even
     * when the process dies mid-repair after that slot was already armed for the next day.
     */
    val repairPending: Boolean get() = prefs.getBoolean(KEY_REPAIR_PENDING, false)

    fun setRepairPending(pending: Boolean) {
        prefs.edit { putBoolean(KEY_REPAIR_PENDING, pending) }
    }

    fun due(nowUtc: Long): Boolean = repairPending || nowUtc >= nextCheckAtUtc

    val failures: Int get() = prefs.getInt(KEY_FAILURES, 0)

    val lastFailure: String? get() = prefs.getString(KEY_LAST_FAILURE, null)

    val timeUntrusted: Boolean get() = prefs.getBoolean(KEY_TIME_UNTRUSTED, false)

    /** Latest trusted server date seen on the release channel (0 = none yet). */
    val serverDateUtc: Long get() = prefs.getLong(KEY_SERVER_DATE, 0L)

    val remoteDisabled: Boolean get() = prefs.getBoolean(KEY_REMOTE_DISABLED, false)

    val killReason: String? get() = prefs.getString(KEY_KILL_REASON, null)

    val revokedSequences: Set<Long> get() =
        prefs.getStringSet(KEY_REVOKED, emptySet()).orEmpty().mapNotNull { it.toLongOrNull() }.toSet()

    /** §8.11: a signed kill/revocation covers the active sequence (or the whole channel). */
    fun remoteBlocked(sequence: Long): Boolean = remoteDisabled || sequence in revokedSequences

    fun floors(): DatasetChain.VersionFloors = DatasetChain.VersionFloors(
        timestamp = prefs.getLong(KEY_HIGHEST_TIMESTAMP, 0L),
        snapshot = prefs.getLong(KEY_HIGHEST_SNAPSHOT, 0L),
        targets = prefs.getLong(KEY_HIGHEST_TARGETS, 0L),
    )

    val highestRootVersion: Long get() = prefs.getLong(KEY_HIGHEST_ROOT, 0L)

    fun recordRootAccepted(version: Long) {
        if (version > highestRootVersion) prefs.edit { putLong(KEY_HIGHEST_ROOT, version) }
    }

    /**
     * Plan §4.9: wall clock + monotonic elapsed within the boot; a trusted server date when
     * available. Returns the current TIME_UNTRUSTED reading and persists it. This never
     * disables enforcement — it only degrades the reported freshness.
     */
    fun observeClock(
        nowWallUtc: Long = System.currentTimeMillis(),
        nowElapsedMs: Long = SystemClock.elapsedRealtime(),
        serverDateUtc: Long? = null,
    ): Boolean {
        val lastWall = prefs.getLong(KEY_LAST_WALL, 0L)
        val lastElapsed = prefs.getLong(KEY_LAST_ELAPSED, 0L)
        val reference = maxOf(
            lastWall,
            prefs.getLong(KEY_SERVER_DATE, 0L),
            serverDateUtc ?: 0L,
        )
        // Same boot: the wall clock may not move backwards relative to elapsed time.
        val elapsedAdvanced = lastElapsed > 0 && nowElapsedMs >= lastElapsed
        val wallMovedBack = reference > 0 &&
            nowWallUtc < reference - DatasetUpdateConfig.CLOCK_BACKWARD_TOLERANCE_MS
        val untrusted = wallMovedBack || (elapsedAdvanced && lastWall > 0 &&
            nowWallUtc < lastWall - DatasetUpdateConfig.CLOCK_BACKWARD_TOLERANCE_MS)
        prefs.edit {
            putLong(KEY_LAST_WALL, maxOf(nowWallUtc, lastWall))
            putLong(KEY_LAST_ELAPSED, maxOf(nowElapsedMs, if (elapsedAdvanced) lastElapsed else 0L))
            serverDateUtc?.let { putLong(KEY_SERVER_DATE, maxOf(it, prefs.getLong(KEY_SERVER_DATE, 0L))) }
            putBoolean(KEY_TIME_UNTRUSTED, untrusted)
        }
        return untrusted
    }

    fun recordSuccess(
        nowWallUtc: Long,
        serverDateUtc: Long?,
        rootVersion: Long?,
        chain: DatasetChain.Outcome.Verified,
    ) {
        prefs.edit {
            putLong(KEY_LAST_CHECK, nowWallUtc)
            putLong(KEY_NEXT_CHECK, nowWallUtc + DatasetUpdateConfig.CHECK_INTERVAL_MS)
            putInt(KEY_FAILURES, 0)
            remove(KEY_LAST_FAILURE)
            serverDateUtc?.let { putLong(KEY_SERVER_DATE, maxOf(it, prefs.getLong(KEY_SERVER_DATE, 0L))) }
            rootVersion?.let { putLong(KEY_HIGHEST_ROOT, maxOf(it, prefs.getLong(KEY_HIGHEST_ROOT, 0L))) }
            putLong(KEY_HIGHEST_TIMESTAMP, maxOf(chain.timestampVersion, prefs.getLong(KEY_HIGHEST_TIMESTAMP, 0L)))
            putLong(KEY_HIGHEST_SNAPSHOT, maxOf(chain.snapshotVersion, prefs.getLong(KEY_HIGHEST_SNAPSHOT, 0L)))
            putLong(KEY_HIGHEST_TARGETS, maxOf(chain.targetsVersion, prefs.getLong(KEY_HIGHEST_TARGETS, 0L)))
            putBoolean(KEY_REMOTE_DISABLED, chain.targets.killSwitch.disabled)
            putString(KEY_KILL_REASON, chain.targets.killSwitch.reason)
            val revoked = (revokedSequences + chain.targets.killSwitch.revokedSequences)
                .sorted().takeLast(MAX_STORED_REVOKED)
                .map(Long::toString).toSet()
            putStringSet(KEY_REVOKED, revoked)
        }
    }

    fun recordFailure(
        nowWallUtc: Long,
        reason: String,
        jitterMs: Long = (0..DatasetUpdateConfig.RETRY_JITTER_MS).random(),
    ) {
        val count = failures + 1
        prefs.edit {
            putInt(KEY_FAILURES, count)
            putString(KEY_LAST_FAILURE, reason)
            putLong(KEY_NEXT_CHECK, nextDueAfterFailure(nowWallUtc, count, jitterMs))
        }
    }

    companion object {
        private const val PREFS = "domain_intel_update"
        private const val KEY_LAST_CHECK = "last_check_utc"
        private const val KEY_NEXT_CHECK = "next_check_utc"
        private const val KEY_REPAIR_PENDING = "repair_pending"
        private const val KEY_FAILURES = "failures"
        private const val KEY_LAST_FAILURE = "last_failure"
        private const val KEY_LAST_WALL = "observed_wall_utc"
        private const val KEY_LAST_ELAPSED = "observed_elapsed_ms"
        private const val KEY_SERVER_DATE = "server_date_utc"
        private const val KEY_TIME_UNTRUSTED = "time_untrusted"
        private const val KEY_HIGHEST_ROOT = "highest_root_version"
        private const val KEY_HIGHEST_TIMESTAMP = "highest_timestamp_version"
        private const val KEY_HIGHEST_SNAPSHOT = "highest_snapshot_version"
        private const val KEY_HIGHEST_TARGETS = "highest_targets_version"
        private const val KEY_REMOTE_DISABLED = "remote_disabled"
        private const val KEY_REVOKED = "revoked_sequences"
        private const val KEY_KILL_REASON = "kill_reason"
        private const val MAX_STORED_REVOKED = 64

        /** §4.9: exponential backoff with jitter — 6 h doubling to 72 h, plus up to 1 h. */
        fun nextDueAfterFailure(nowUtc: Long, failures: Int, jitterMs: Long): Long {
            val exponent = (failures - 1).coerceIn(0, 4)
            val delay = minOf(
                DatasetUpdateConfig.RETRY_BASE_MS shl exponent,
                DatasetUpdateConfig.RETRY_MAX_MS,
            )
            return nowUtc + delay +
                jitterMs.coerceIn(0L, DatasetUpdateConfig.RETRY_JITTER_MS)
        }
    }
}
