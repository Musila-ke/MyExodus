package com.example.myexodus.vpn

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpstreamRecoveryHoldTest {

    private val hold = UpstreamRecoveryHold(30_000L)

    @Test
    fun noAnswer_neverRecovers() {
        assertFalse(hold.recovered(0L))
        assertFalse(hold.recovered(1_000_000L))
    }

    @Test
    fun recoveredOnlyAfterTheFullCleanWindow() {
        hold.onAnswer(1_000L)
        assertFalse(hold.recovered(30_999L))
        assertTrue(hold.recovered(31_000L))
    }

    @Test
    fun repeatedAnswersDoNotExtendTheWindow() {
        hold.onAnswer(0L)
        hold.onAnswer(10_000L)
        assertTrue(hold.recovered(30_000L))
    }

    @Test
    fun exhaustionRestartsTheCleanStreak() {
        hold.onAnswer(0L)
        hold.onExhaustion()
        hold.onAnswer(20_000L)
        assertFalse(hold.recovered(49_999L))
        assertTrue(hold.recovered(50_000L))
    }

    @Test
    fun recoveryConsumesTheArm() {
        hold.onAnswer(0L)
        assertTrue(hold.recovered(30_000L))
        assertFalse(hold.recovered(60_000L))
        hold.onAnswer(70_000L)
        assertTrue(hold.recovered(100_000L))
    }

    @Test
    fun exhaustionWithoutAnswer_neverRecovers() {
        hold.onExhaustion()
        assertFalse(hold.recovered(1_000_000L))
    }

    @Test
    fun resetDisarms() {
        hold.onAnswer(0L)
        hold.reset()
        assertFalse(hold.recovered(1_000_000L))
    }
}
