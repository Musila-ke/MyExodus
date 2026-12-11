package com.example.myexodus.domainintel

import com.example.myexodus.data.db.entity.RestrictionRule
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** FR-03/§6.2: suggestions come only from enabled, unexpired website rules the user wrote. */
class DomainIntelSuggestionsTest {

    private fun rule(
        pkg: String,
        type: String = "WEBSITE",
        enabled: Boolean = true,
        expiresAt: Long = 0,
        id: String = pkg,
    ) = RestrictionRule(
        ruleId = id,
        profileId = "p-1",
        blockedPackage = pkg,
        targetType = type,
        isAlwaysOn = true,
        dailyLimitMs = 0,
        timeRangeStart = null,
        timeRangeEnd = null,
        activeDaysOfWeek = "1111111",
        blockExpiresAt = expiresAt,
        severityLevel = "HIGH",
        isEnabled = enabled,
    )

    private val classify: (String) -> IntArray = { host ->
        when {
            host.endsWith("pornhub.com") -> intArrayOf(CategoryTaxonomy.ADULT)
            host == "bet365.com" -> intArrayOf(CategoryTaxonomy.BETTING)
            host == "example.com" -> intArrayOf(CategoryTaxonomy.VERIFICATION)
            else -> IntArray(0)
        }
    }

    @Test
    fun suggestions_mapRulesToCategoriesAndOrigins() {
        val out = DomainIntelSuggestions.compute(
            listOf(
                rule("https://www.pornhub.com/watch"),
                rule("pornhub.com", id = "r-2"),
                rule("bet365.com"),
            ),
            nowUtcMs = 0,
            classifyAny = classify,
        )
        assertEquals(listOf(CategoryTaxonomy.ADULT, CategoryTaxonomy.BETTING), out.map { it.categoryId })
        assertEquals(listOf("www.pornhub.com", "pornhub.com"), out[0].origins)
        assertEquals(listOf("bet365.com"), out[1].origins)
    }

    @Test
    fun disabledExpiredAppAndVerification_neverSuggest() {
        val out = DomainIntelSuggestions.compute(
            listOf(
                rule("pornhub.com", enabled = false),
                rule("pornhub.com", expiresAt = 5),
                rule("pornhub.com", type = "APP"),
                rule("example.com"), // matches only the fixture-only verification category
            ),
            nowUtcMs = 10,
            classifyAny = classify,
        )
        assertTrue(out.isEmpty())
    }

    @Test
    fun examinedHosts_areCapped() {
        var calls = 0
        val rules = (1..DomainIntelSuggestions.MAX_ORIGIN_HOSTS + 5)
            .map { rule("unknown$it.example", id = "r$it") }
        DomainIntelSuggestions.compute(rules, 0) { calls++; IntArray(0) }
        assertEquals(DomainIntelSuggestions.MAX_ORIGIN_HOSTS, calls)
    }
}
