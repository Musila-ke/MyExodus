package com.example.myexodus.domainintel

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Content-level plan §8.3 gate: the SafeSearch tier keys off the explicit Adult opt-in. */
class DomainPolicySnapshotTest {

    private fun snapshot(vararg enabled: Int) =
        DomainPolicySnapshot(1, 0, "", CategoryTaxonomy.VERSION, enabled.toList().toIntArray(), null, 0)

    @Test
    fun isCategoryEnabledIsExactOptInMembership() {
        val adultAndSocial = snapshot(CategoryTaxonomy.ADULT, CategoryTaxonomy.SOCIAL)
        assertTrue(adultAndSocial.isCategoryEnabled(CategoryTaxonomy.ADULT))
        assertTrue(adultAndSocial.isCategoryEnabled(CategoryTaxonomy.SOCIAL))
        assertFalse(adultAndSocial.isCategoryEnabled(CategoryTaxonomy.BETTING))

        val socialOnly = snapshot(CategoryTaxonomy.SOCIAL)
        assertFalse("Adult off must keep SafeSearch dormant", socialOnly.isCategoryEnabled(CategoryTaxonomy.ADULT))
        assertTrue(socialOnly.isCategoryEnabled(CategoryTaxonomy.SOCIAL))
    }

    @Test
    fun emptyOptInsEnableNothingAndDatasetStaysUnusableWithoutFiles() {
        val none = snapshot()
        assertFalse(none.hasEnabledCategories)
        assertFalse(none.isCategoryEnabled(CategoryTaxonomy.ADULT))
        assertFalse(none.datasetUsable)
    }
}
