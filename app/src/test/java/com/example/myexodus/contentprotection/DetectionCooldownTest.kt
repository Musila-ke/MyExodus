package com.example.myexodus.contentprotection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DetectionCooldownTest {

    private val cooldown = DetectionCooldown(30_000L)
    private val key = DetectionKey("com.example.browser", 7, "adult")

    @Test
    fun firstPositiveEmitsAndRepeatsInsideTheWindowAreSuppressed() {
        assertTrue(cooldown.shouldEmit(key, 1_000L))
        assertFalse(cooldown.shouldEmit(key, 1_001L))
        assertFalse(cooldown.shouldEmit(key, 30_999L))
    }

    @Test
    fun emitsAgainAtTheSlidingBoundaryMeasuredFromTheLastEmit() {
        assertTrue(cooldown.shouldEmit(key, 0L))
        assertTrue(cooldown.shouldEmit(key, 30_000L))
        assertFalse(cooldown.shouldEmit(key, 59_999L))
        assertTrue(cooldown.shouldEmit(key, 60_000L))
    }

    @Test
    fun noBucketEdgeDuplicate() {
        // A fixed 30 s bucket would emit at 29_999 and again at 30_001; sliding does not.
        assertTrue(cooldown.shouldEmit(key, 29_999L))
        assertFalse(cooldown.shouldEmit(key, 30_001L))
        assertFalse(cooldown.shouldEmit(key, 59_998L))
        assertTrue(cooldown.shouldEmit(key, 59_999L))
    }

    @Test
    fun packageWindowAndCategoryAreIndependentKeys() {
        assertTrue(cooldown.shouldEmit(DetectionKey("app.a", 1, "adult"), 0L))
        assertTrue(cooldown.shouldEmit(DetectionKey("app.b", 1, "adult"), 0L))
        assertTrue(cooldown.shouldEmit(DetectionKey("app.a", 2, "adult"), 0L))
        assertTrue(cooldown.shouldEmit(DetectionKey("app.a", 1, "gambling"), 0L))
        assertFalse(cooldown.shouldEmit(DetectionKey("app.a", 1, "adult"), 1L))
    }

    @Test
    fun equalKeysDedupeByFieldsNotIdentity() {
        assertTrue(cooldown.shouldEmit(DetectionKey("app.a", 1, "adult"), 0L))
        assertFalse(cooldown.shouldEmit(DetectionKey("app.a", 1, "adult"), 10_000L))
    }

    @Test
    fun backwardsClockCannotUnlockAnEarlierEmit() {
        assertTrue(cooldown.shouldEmit(key, 50_000L))
        assertFalse(cooldown.shouldEmit(key, 10_000L))
    }

    @Test
    fun manyDistinctKeysDoNotDisturbAnActiveWindow() {
        assertTrue(cooldown.shouldEmit(key, 0L))
        for (i in 1..1_000) {
            assertTrue(cooldown.shouldEmit(DetectionKey("pkg.$i", i, "adult"), 10_000L))
        }
        assertFalse(cooldown.shouldEmit(key, 29_999L))
        assertTrue(cooldown.shouldEmit(key, 30_000L))
    }

    @Test
    fun expiredEntriesArePrunedSoTheMapStaysBounded() {
        val field = DetectionCooldown::class.java.getDeclaredField("lastEmitByKey")
        field.isAccessible = true
        fun size() = (field.get(cooldown) as Map<*, *>).size

        assertTrue(cooldown.shouldEmit(key, 0L))
        for (i in 1..1_000) {
            assertTrue(cooldown.shouldEmit(DetectionKey("pkg.$i", i, "adult"), 1L))
        }
        assertEquals(1_001, size())
        assertTrue(cooldown.shouldEmit(key, 30_000L)) // own entry expired and re-added, no growth
        assertEquals(1_001, size())
        assertTrue(cooldown.shouldEmit(key, 60_000L)) // every earlier entry has now expired
        assertEquals(1, size())
    }

    @Test(expected = IllegalArgumentException::class)
    fun zeroCooldownIsRejected() {
        DetectionCooldown(0L)
    }

    @Test(expected = IllegalArgumentException::class)
    fun negativeCooldownIsRejected() {
        DetectionCooldown(-1L)
    }
}
