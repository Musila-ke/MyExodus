package com.example.myexodus.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 2026-12-29: UPDATE_STATUS_UNKNOWN and STAGING had no exit and blocked every later update. */
class UpdateAttemptReconcileTest {

    private fun attempt(
        state: AttemptState,
        sessionId: Int? = 7,
        committed: Boolean = false,
        error: AttemptError? = null,
    ) = UpdateAttempt(
        attemptId = "attempt-1",
        state = state,
        policySequence = 66L,
        versionCode = 94L,
        versionName = "1.1.92",
        apkUrl = "https://github.com/Musila-ke/MyExodus-Releases/releases/download/artifact-v94/app-release.apk",
        apkSha256Hex = "8ac0e4f2",
        apkSizeBytes = 56_086_934L,
        minSdk = 26,
        targetSdk = 36,
        createdAtMs = 1_000L,
        updatedAtMs = 1_000L,
        sessionId = sessionId,
        committed = committed,
        error = error,
    )

    @Test
    fun unknownStatusEscapesToFailed() {
        val next = reconciledAttempt(
            attempt(AttemptState.UPDATE_STATUS_UNKNOWN, committed = true, error = AttemptError.UPDATE_STATUS_UNKNOWN),
            SessionState.MISSING,
            2_000L,
        )!!
        assertEquals(AttemptState.FAILED, next.state)
        assertEquals(AttemptError.UPDATE_STATUS_UNKNOWN, next.error)
        assertTrue(next.committed)
        assertEquals(2_000L, next.updatedAtMs)
    }

    @Test
    fun unknownStatusEscapesWhileTheSessionStillExists() {
        val next = reconciledAttempt(
            attempt(AttemptState.UPDATE_STATUS_UNKNOWN, committed = true, error = AttemptError.UPDATE_STATUS_UNKNOWN),
            SessionState.COMMITTED,
            2_000L,
        )!!
        assertEquals(AttemptState.FAILED, next.state)
    }

    @Test
    fun stagingWithLostSessionReturnsToReady() {
        val next = reconciledAttempt(attempt(AttemptState.STAGING), SessionState.MISSING, 2_000L)!!
        assertEquals(AttemptState.READY_TO_INSTALL, next.state)
        assertNull(next.error)
        assertNull(next.sessionId)
        assertFalse(next.committed)
    }

    @Test
    fun stagingWithOpenSessionReturnsToReadyAndForgetsIt() {
        val next = reconciledAttempt(attempt(AttemptState.STAGING), SessionState.OPEN, 2_000L)!!
        assertEquals(AttemptState.READY_TO_INSTALL, next.state)
        assertNull(next.sessionId)
    }

    @Test
    fun stagingWithCommittedSessionResumesInstalling() {
        val next = reconciledAttempt(attempt(AttemptState.STAGING), SessionState.COMMITTED, 2_000L)!!
        assertEquals(AttemptState.INSTALLING, next.state)
        assertNull(next.error)
        assertTrue(next.committed)
        assertEquals(7, next.sessionId)
    }

    @Test
    fun installingWithMissingSessionBecomesUnknown() {
        val next = reconciledAttempt(
            attempt(AttemptState.INSTALLING, committed = true),
            SessionState.MISSING,
            2_000L,
        )!!
        assertEquals(AttemptState.UPDATE_STATUS_UNKNOWN, next.state)
        assertEquals(AttemptError.UPDATE_STATUS_UNKNOWN, next.error)
    }

    @Test
    fun awaitingWithMissingSessionBecomesUnknown() {
        val next = reconciledAttempt(
            attempt(AttemptState.AWAITING_USER_CONFIRMATION, committed = true),
            SessionState.MISSING,
            2_000L,
        )!!
        assertEquals(AttemptState.UPDATE_STATUS_UNKNOWN, next.state)
        assertEquals(AttemptError.UPDATE_STATUS_UNKNOWN, next.error)
    }

    @Test
    fun liveSessionsLeaveInstallingAndAwaitingUntouched() {
        assertNull(reconciledAttempt(attempt(AttemptState.INSTALLING, committed = true), SessionState.OPEN, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.INSTALLING, committed = true), SessionState.COMMITTED, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.AWAITING_USER_CONFIRMATION, committed = true), SessionState.OPEN, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.AWAITING_USER_CONFIRMATION, committed = true), SessionState.COMMITTED, 2_000L))
    }

    @Test
    fun transferAndReadyStatesAreUntouched() {
        assertNull(reconciledAttempt(attempt(AttemptState.DOWNLOAD_STARTING, sessionId = null), SessionState.MISSING, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.DOWNLOADING, sessionId = null), SessionState.MISSING, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.VERIFYING, sessionId = null), SessionState.MISSING, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.READY_TO_INSTALL, sessionId = null), SessionState.MISSING, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.NEEDS_INSTALL_PERMISSION), SessionState.MISSING, 2_000L))
    }

    @Test
    fun terminalStatesAreUntouched() {
        assertNull(reconciledAttempt(attempt(AttemptState.SUCCEEDED, committed = true), SessionState.MISSING, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.CANCELLED, sessionId = null), SessionState.MISSING, 2_000L))
        assertNull(reconciledAttempt(attempt(AttemptState.FAILED, error = AttemptError.INSTALL_FAILED), SessionState.MISSING, 2_000L))
    }

    @Test
    fun everyStateAndSessionReachesAFixpointWithinTwoReconciles() {
        for (state in AttemptState.values()) {
            for (session in SessionState.values()) {
                val once = reconciledAttempt(attempt(state), session, 2_000L) ?: continue
                val twice = reconciledAttempt(once, session, 3_000L) ?: continue
                assertNull(reconciledAttempt(twice, session, 4_000L))
            }
        }
    }
}
