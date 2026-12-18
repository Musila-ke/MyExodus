package com.example.myexodus.contentprotection

/**
 * Content-level plan §8.9 / §12.1: sliding-cooldown dedupe for emitted visual-detection
 * observations. One logical attempt per [DetectionKey] per cooldown window measured from
 * the last emitted observation — not fixed time buckets, so there is no bucket-edge
 * duplicate. Callers pass a monotonic clock (e.g. elapsedRealtime).
 */
class DetectionCooldown(cooldownMs: Long) {

    private val cooldownMs: Long = cooldownMs.also { require(it > 0) { "cooldownMs must be positive" } }
    private val lastEmitByKey = HashMap<DetectionKey, Long>()

    fun shouldEmit(key: DetectionKey, nowMs: Long): Boolean {
        lastEmitByKey.entries.removeIf { nowMs - it.value >= cooldownMs }
        val last = lastEmitByKey[key]
        if (last != null && nowMs - last < cooldownMs) return false
        lastEmitByKey[key] = nowMs
        return true
    }
}

/** Package/window/category only — region coordinates and frame numbers are not part of the key. */
data class DetectionKey(val packageName: String, val windowId: Int, val categoryId: String)
