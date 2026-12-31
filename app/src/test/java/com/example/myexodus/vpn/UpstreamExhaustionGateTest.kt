package com.example.myexodus.vpn

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpstreamExhaustionGateTest {

    @Test
    fun singleExhaustion_doesNotTrip() {
        val gate = UpstreamExhaustionGate()
        assertFalse(gate.onExhaustion())
    }

    @Test
    fun consecutiveExhaustions_tripAtTheSecond() {
        val gate = UpstreamExhaustionGate()
        assertFalse(gate.onExhaustion())
        assertTrue(gate.onExhaustion())
        assertTrue(gate.onExhaustion())
    }

    @Test
    fun answerResetsTheStreak() {
        val gate = UpstreamExhaustionGate()
        assertFalse(gate.onExhaustion())
        gate.onAnswer()
        assertFalse(gate.onExhaustion())
        assertTrue(gate.onExhaustion())
    }

    @Test
    fun resetClearsTheStreak() {
        val gate = UpstreamExhaustionGate()
        gate.onExhaustion()
        gate.reset()
        assertFalse(gate.onExhaustion())
    }

    @Test
    fun thresholdIsConfigurable() {
        val gate = UpstreamExhaustionGate(threshold = 3)
        assertFalse(gate.onExhaustion())
        assertFalse(gate.onExhaustion())
        assertTrue(gate.onExhaustion())
    }
}
