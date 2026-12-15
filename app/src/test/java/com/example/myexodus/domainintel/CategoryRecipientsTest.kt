package com.example.myexodus.domainintel

import com.example.myexodus.data.db.entity.RestrictionRule
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Owner directive 2026-12-15: category reports and the protection status reach only the
 * partners assigned to enabled, unexpired website rules whose host classifies into that
 * category. App rules never contribute; unassigned, disabled, expired, verification-only and
 * off-device pairings never contribute.
 */
class CategoryRecipientsTest {

    private fun rule(
        target: String,
        type: String = "WEBSITE",
        enabled: Boolean = true,
        expiresAt: Long = 0,
        assignedPairId: String? = null,
        id: String = target,
    ) = RestrictionRule(
        ruleId = id,
        profileId = "p-1",
        blockedPackage = target,
        targetType = type,
        isAlwaysOn = true,
        dailyLimitMs = 0,
        timeRangeStart = null,
        timeRangeEnd = null,
        activeDaysOfWeek = "1111111",
        blockExpiresAt = expiresAt,
        severityLevel = "HIGH",
        isEnabled = enabled,
        assignedPairId = assignedPairId,
    )

    private val classify: (String) -> IntArray = { host ->
        when {
            host.endsWith("pornhub.com") -> intArrayOf(CategoryTaxonomy.ADULT)
            host == "cnn.com" -> intArrayOf(CategoryTaxonomy.NEWS)
            host == "example.com" -> intArrayOf(CategoryTaxonomy.VERIFICATION)
            else -> IntArray(0)
        }
    }

    private val live = setOf("pair-arsene", "pair-alpha")

    @Test
    fun assignedAdultRule_creditsOnlyThatPartner_andAlphaWithNoRulesGetsNothing() {
        val out = CategoryRecipients.compute(
            listOf(rule("https://www.pornhub.com/", assignedPairId = "pair-arsene")),
            0, live, classify,
        )
        assertEquals(mapOf(CategoryTaxonomy.ADULT to listOf("pair-arsene")), out.categoryPairIds)
        assertEquals(listOf("pair-arsene"), out.protectionPairIds)
    }

    @Test
    fun partnerReceivesOnlyCategoriesOfItsOwnAssignedRules() {
        val out = CategoryRecipients.compute(
            listOf(
                rule("pornhub.com", assignedPairId = "pair-arsene", id = "r-adult"),
                rule("cnn.com", assignedPairId = "pair-alpha", id = "r-news"),
                rule("com.instagram.android", type = "APP", assignedPairId = "pair-alpha", id = "r-ig"),
            ),
            0, live, classify,
        )
        assertEquals(
            mapOf(
                CategoryTaxonomy.ADULT to listOf("pair-arsene"),
                CategoryTaxonomy.NEWS to listOf("pair-alpha"),
            ),
            out.categoryPairIds,
        )
        // Protection status toggles are not category-specific: either assigned partner.
        assertEquals(listOf("pair-alpha", "pair-arsene"), out.protectionPairIds)
    }

    @Test
    fun unassignedDisabledExpiredVerificationAndDeadPairings_neverContribute() {
        val out = CategoryRecipients.compute(
            listOf(
                rule("pornhub.com", assignedPairId = null, id = "r-unassigned"),
                rule("pornhub.com", assignedPairId = "pair-arsene", enabled = false, id = "r-off"),
                rule("pornhub.com", assignedPairId = "pair-arsene", expiresAt = 5, id = "r-exp"),
                rule("pornhub.com", assignedPairId = "pair-gone", id = "r-dead"),
                rule("example.com", assignedPairId = "pair-alpha", id = "r-verif"),
                rule("com.instagram.android", type = "APP", assignedPairId = "pair-alpha", id = "r-app"),
                rule("unknown.example", assignedPairId = "pair-alpha", id = "r-unknown"),
            ),
            10, live, classify,
        )
        assertTrue(out.categoryPairIds.isEmpty())
        // r-unknown (unclassified) still assigns pair-alpha a website rule → protection only.
        assertEquals(listOf("pair-alpha"), out.protectionPairIds)
    }

    @Test
    fun multipleRulesSameCategorySamePartner_dedupe() {
        val out = CategoryRecipients.compute(
            listOf(
                rule("pornhub.com", assignedPairId = "pair-arsene", id = "r1"),
                rule("www.pornhub.com", assignedPairId = "pair-arsene", id = "r2"),
                rule("pornhub.com", assignedPairId = "pair-alpha", id = "r3"),
            ),
            0, live, classify,
        )
        assertEquals(
            mapOf(CategoryTaxonomy.ADULT to listOf("pair-alpha", "pair-arsene")),
            out.categoryPairIds,
        )
    }
}
