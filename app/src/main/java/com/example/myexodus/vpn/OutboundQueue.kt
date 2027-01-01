package com.example.myexodus.vpn

import java.util.ArrayDeque

/**
 * Bounded upstream-send queue for one TCP flow: the TUN pump produces (never blocks), the
 * flow's writer thread consumes in order. A full queue refuses the chunk instead of blocking
 * the pump — the caller then skips the ACK and the device retransmits that chunk later
 * (TCP backpressure), so one stalled upstream stalls only its own flow. A queued FIN is
 * delivered after every accepted chunk (the device's half-close).
 */
internal class OutboundQueue(private val maxBytes: Int = DEFAULT_MAX_BYTES) {

    sealed interface Item {
        class Chunk(val bytes: ByteArray) : Item
        data object Fin : Item
        data object Closed : Item
    }

    private val lock = Object()
    private val queue = ArrayDeque<ByteArray>()
    private var queuedBytes = 0
    private var finQueued = false
    private var closed = false

    /** Non-blocking; false = not accepted (queue full, finished, or closed). */
    fun offer(data: ByteArray, off: Int, len: Int): Boolean = synchronized(lock) {
        if (closed || finQueued || queuedBytes + len > maxBytes) return false
        queue.addLast(data.copyOfRange(off, off + len))
        queuedBytes += len
        lock.notifyAll()
        true
    }

    /** Ordered after all accepted payload; false once a FIN was queued already or closed. */
    fun offerFin(): Boolean = synchronized(lock) {
        if (closed || finQueued) return false
        finQueued = true
        lock.notifyAll()
        true
    }

    /** Teardown: the consumer exits without touching the socket again; queued bytes are dropped. */
    fun close() {
        synchronized(lock) {
            closed = true
            queue.clear()
            queuedBytes = 0
            lock.notifyAll()
        }
    }

    /** Blocks until a chunk, [Item.Fin] (queue drained), or [Item.Closed]. */
    fun take(): Item = synchronized(lock) {
        while (!closed && queue.isEmpty() && !finQueued) lock.wait()
        when {
            closed -> Item.Closed
            queue.isNotEmpty() -> {
                val chunk = queue.pollFirst()
                queuedBytes -= chunk.size
                Item.Chunk(chunk)
            }
            else -> Item.Fin
        }
    }

    companion object {
        const val DEFAULT_MAX_BYTES = 128 * 1024
    }
}
