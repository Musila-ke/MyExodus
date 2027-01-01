package com.example.myexodus.vpn

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The pump-heaviness contract of the per-flow upstream queue: the TUN pump only offers (a full
 * queue refuses instead of blocking), the writer thread takes in order, and the device's FIN
 * half-close is delivered after every accepted chunk.
 */
class OutboundQueueTest {

    @Test
    fun offerRefusesPastCapacity_andKeepsFifoOrder() {
        val q = OutboundQueue(maxBytes = 8)
        assertTrue(q.offer(byteArrayOf(1, 2, 3), 0, 3))
        assertTrue(q.offer(byteArrayOf(4, 5, 6, 7, 8), 1, 4)) // 7 queued
        assertFalse("queue full: chunk larger than the remaining cap", q.offer(byteArrayOf(9, 9), 0, 2))
        assertArrayEquals(byteArrayOf(1, 2, 3), (q.take() as OutboundQueue.Item.Chunk).bytes)
        assertTrue("room again after a take", q.offer(byteArrayOf(9, 9), 0, 2))
        assertArrayEquals(byteArrayOf(5, 6, 7, 8), (q.take() as OutboundQueue.Item.Chunk).bytes)
        assertArrayEquals(byteArrayOf(9, 9), (q.take() as OutboundQueue.Item.Chunk).bytes)
    }

    @Test
    fun finIsDeliveredAfterQueuedChunks_thenRefusesMore() {
        val q = OutboundQueue()
        assertTrue(q.offer(byteArrayOf(1), 0, 1))
        assertTrue(q.offerFin())
        assertFalse("no payload after FIN", q.offer(byteArrayOf(2), 0, 1))
        assertFalse("FIN once", q.offerFin())
        assertEquals(1, (q.take() as OutboundQueue.Item.Chunk).bytes.size)
        assertEquals(OutboundQueue.Item.Fin, q.take())
    }

    @Test
    fun closeWakesConsumer_andRefusesOffers() {
        val q = OutboundQueue()
        assertTrue(q.offer(byteArrayOf(1), 0, 1))
        q.close()
        assertFalse(q.offer(byteArrayOf(2), 0, 1))
        assertFalse(q.offerFin())
        assertEquals(OutboundQueue.Item.Closed, q.take())
    }

    @Test
    fun takeWakesOnOfferFromAnotherThread() {
        val q = OutboundQueue()
        val latch = CountDownLatch(1)
        var taken: OutboundQueue.Item? = null
        val consumer = Thread {
            taken = q.take()
            latch.countDown()
        }
        consumer.start()
        Thread.sleep(50) // let the consumer block inside take()
        assertTrue(q.offer(byteArrayOf(7), 0, 1))
        assertTrue("take() must wake on offer", latch.await(2, TimeUnit.SECONDS))
        assertArrayEquals(byteArrayOf(7), (taken as OutboundQueue.Item.Chunk).bytes)
    }
}
