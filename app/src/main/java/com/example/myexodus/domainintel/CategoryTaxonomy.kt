package com.example.myexodus.domainintel

/**
 * Stable category taxonomy v1 (plan §4.5, §8.3). IDs never change and are never reused; a
 * retired category keeps its ID so pending accountability events stay interpretable.
 *
 * The keys are the existing preset keys in [com.example.myexodus.ui.rules.WebsitePresets], so a
 * rule created from a preset and a global category match can be compared without a translation
 * table. [VERIFICATION] exists only in fixture datasets used by tests and the closed-beta
 * proof; the production compiler rejects it (tools/domain-dataset/compile.mjs).
 */
data class CategoryDefinition(
    val id: Int,
    val stableKey: String,
    val status: Status = Status.ACTIVE,
) {
    enum class Status { ACTIVE, RETIRED, VERIFICATION }
}

object CategoryTaxonomy {

    const val VERSION = 1

    const val SOCIAL = 1
    const val ADULT = 2
    const val BETTING = 3
    const val VIDEO = 4
    const val NEWS = 5
    const val SHOPPING = 6

    /** Fixture-only category (RFC 2606 example domains); never present in production feeds. */
    const val VERIFICATION = 99

    val all: List<CategoryDefinition> = listOf(
        CategoryDefinition(SOCIAL, "social"),
        CategoryDefinition(ADULT, "adult"),
        CategoryDefinition(BETTING, "betting"),
        CategoryDefinition(VIDEO, "video"),
        CategoryDefinition(NEWS, "news"),
        CategoryDefinition(SHOPPING, "shopping"),
        CategoryDefinition(VERIFICATION, "verification", CategoryDefinition.Status.VERIFICATION),
    )

    private val byId: Map<Int, CategoryDefinition> = all.associateBy { it.id }
    private val byKey: Map<String, CategoryDefinition> = all.associateBy { it.stableKey }

    fun definition(id: Int): CategoryDefinition? = byId[id]
    fun definition(stableKey: String): CategoryDefinition? = byKey[stableKey]

    /** Categories a user may opt in to; the verification fixture is test-only. */
    fun optInCategories(): List<CategoryDefinition> =
        all.filter { it.status == CategoryDefinition.Status.ACTIVE }

    /** Sensitive categories require the 18+ gate before partner sharing (plan AR-02). */
    fun isSensitive(id: Int): Boolean = id == ADULT || id == BETTING
}
