package com.example.myexodus.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 2026-12-29 incident: a staged 1.1.89 attempt was refused forever once the offer moved to 1.1.91. */
class UpdateInstallSupersedeTest {

    private fun release(versionCode: Long) = UpdateRelease(
        versionCode = versionCode,
        versionName = "1.1.${versionCode - 2}",
        minSdk = 26,
        targetSdk = 36,
        apkUrl = "https://github.com/Musila-ke/MyExodus-Releases/releases/download/artifact-v$versionCode/app-release.apk",
        apkSizeBytes = 53_506_489L,
        apkSha256Hex = "ef963f8f08015cd535b167a4946a42bb44fa5877d6372326be78e4aba459cab6",
        releaseNotes = "notes",
    )

    private fun policy(
        sequence: Long = 65L,
        mode: PolicyMode = PolicyMode.OFFER,
        release: UpdateRelease? = release(93),
    ) = UpdatePolicy(
        policySequence = sequence,
        mode = mode,
        rolloutPercent = 100,
        cohortSalt = "4b81312ccf72a6e3aa7c44790611cf90",
        issuedAtEpochSeconds = 1798542260L,
        release = release,
    )

    private fun attempt(state: AttemptState = AttemptState.READY_TO_INSTALL) = UpdateAttempt(
        attemptId = "attempt-1",
        state = state,
        policySequence = 63L,
        versionCode = 91L,
        versionName = "1.1.89",
        apkUrl = release(91).apkUrl,
        apkSha256Hex = release(91).apkSha256Hex,
        apkSizeBytes = release(91).apkSizeBytes,
        minSdk = 26,
        targetSdk = 36,
        createdAtMs = 1_000L,
        updatedAtMs = 1_000L,
    )

    @Test
    fun newerOfferSupersedesTheStaleAttempt() {
        assertTrue(attemptSupersededBy(policy(release = release(93)), attempt()))
    }

    @Test
    fun sameVersionOfferIsNotSuperseded() {
        assertFalse(attemptSupersededBy(policy(release = release(91)), attempt()))
    }

    @Test
    fun olderOfferIsNotSuperseded() {
        assertFalse(attemptSupersededBy(policy(release = release(90)), attempt()))
    }

    @Test
    fun haltedPolicyWithoutReleaseNeverSupersedes() {
        assertFalse(attemptSupersededBy(policy(mode = PolicyMode.HALT, release = null), attempt()))
    }

    @Test
    fun haltModeWithAReleaseStillDoesNotSupersede() {
        assertFalse(attemptSupersededBy(policy(mode = PolicyMode.HALT, release = release(93)), attempt()))
    }

    @Test
    fun refusalReasonsNameTheClosedToken() {
        assertEquals("HALT", installRefusalReason(policy(mode = PolicyMode.HALT, release = null), attempt()))
        assertEquals("VERSION_SUPERSEDED", installRefusalReason(policy(release = release(93)), attempt()))
        assertEquals("VERSION_BEHIND", installRefusalReason(policy(release = release(90)), attempt()))
        assertEquals("NOT_ELIGIBLE", installRefusalReason(policy(release = release(91)), attempt()))
        val mismatch = release(91).copy(apkSizeBytes = release(91).apkSizeBytes + 1)
        assertEquals("RELEASE_MISMATCH", installRefusalReason(policy(release = mismatch), attempt()))
        assertEquals(
            "SEQUENCE_STALE",
            installRefusalReason(policy(sequence = 62L, release = release(91)), attempt()),
        )
    }
}
