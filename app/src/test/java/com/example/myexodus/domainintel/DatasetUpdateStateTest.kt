package com.example.myexodus.domainintel

import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Plan §8.10 crash recovery: a pending repair overrides the armed 24-hour check slot. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DatasetUpdateStateTest {

    private val state = DatasetUpdateState(ApplicationProvider.getApplicationContext())

    @Test
    fun repairPending_overridesFutureCheckSlot() {
        val now = 1_000_000L
        state.recordFailure(now, "x", jitterMs = 0)
        assertFalse(state.due(now + 1))
        state.setRepairPending(true)
        assertTrue(state.due(now + 1))
        state.setRepairPending(false)
        assertFalse(state.due(now + 1))
    }
}
