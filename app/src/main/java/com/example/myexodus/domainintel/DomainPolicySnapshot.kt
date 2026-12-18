package com.example.myexodus.domainintel

/**
 * Immutable published policy (plan §4.6): the explicitly enabled category ids plus the dataset
 * handle that generation was built against. Readers take a lease before use and release it
 * afterwards; replacing a snapshot never closes a handle another query still holds.
 */
class DomainPolicySnapshot(
    val policyGeneration: Long,
    val datasetSequence: Long,
    val datasetHash: String,
    val taxonomyVersion: Int,
    enabledCategoryIds: IntArray,
    private val dataset: DomainDataset?,
    val builtAtUtc: Long,
) {
    private val enabled: Set<Int> = enabledCategoryIds.toSet()

    val hasEnabledCategories: Boolean = enabled.isNotEmpty()

    val enabledCategoryCount: Int = enabled.size

    /** True when the user's explicit opt-in for [categoryId] is enabled (SafeSearch gate). */
    fun isCategoryEnabled(categoryId: Int): Boolean = categoryId in enabled

    /** False when blocking is opted in but no usable dataset is active. */
    val datasetUsable: Boolean = dataset != null

    /** True when this snapshot was built while Room preferences could not be read. */
    var policyUnavailable: Boolean = false
        internal set

    /**
     * Plan §8.5: normalize → reversed candidates → one indexed query → intersect the explicit
     * opt-ins. Any failure or invalid name classifies nothing (the query is forwarded).
     */
    fun lookupEnabledCategories(rawHost: String): IntArray {
        if (enabled.isEmpty() || dataset == null) return EMPTY
        val host = DomainNormalizer.normalize(rawHost) ?: return EMPTY
        val candidates = DomainNormalizer.reversedSuffixCandidates(host)
        if (candidates.isEmpty()) return EMPTY
        if (!dataset.tryAcquire()) return EMPTY
        try {
            val matched = dataset.lookupCategories(candidates)
            if (matched.isEmpty()) return EMPTY
            return matched.filter { it in enabled }.toIntArray()
        } finally {
            dataset.release()
        }
    }

    /**
     * Raw dataset classification regardless of opt-ins — powers FR-03 suggestions only.
     * Never used on the enforcement path; enforcement always intersects via
     * [lookupEnabledCategories].
     */
    fun lookupAnyCategories(rawHost: String): IntArray {
        if (dataset == null) return EMPTY
        val host = DomainNormalizer.normalize(rawHost) ?: return EMPTY
        val candidates = DomainNormalizer.reversedSuffixCandidates(host)
        if (candidates.isEmpty()) return EMPTY
        if (!dataset.tryAcquire()) return EMPTY
        try {
            return dataset.lookupCategories(candidates)
        } finally {
            dataset.release()
        }
    }

    /** Drops the ownership reference; the handle closes once no in-flight lookup lease holds it. */
    fun close() {
        dataset?.retire()
    }

    companion object {
        private val EMPTY = IntArray(0)
    }
}
