package com.example.myexodus.vpn

import java.net.DatagramSocket
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * ADR #396: after receive() throws on the socket the loop was blocked on, the loop survives a
 * rebind (a different current socket) and still dies on a failure of the current socket or a
 * stop.
 */
class DnsSocketRebindTest {

    @Test
    fun receiveLoopSurvivesOnlyWhenARebindSwappedTheSocket() {
        val failed = DatagramSocket()
        val rebound = DatagramSocket()
        try {
            assertTrue(dnsReceiveLoopContinues(running = true, failed = failed, current = rebound))
            assertFalse(dnsReceiveLoopContinues(running = true, failed = failed, current = failed))
            assertFalse(dnsReceiveLoopContinues(running = true, failed = failed, current = null))
            assertFalse(dnsReceiveLoopContinues(running = false, failed = failed, current = rebound))
        } finally {
            failed.close()
            rebound.close()
        }
    }
}
