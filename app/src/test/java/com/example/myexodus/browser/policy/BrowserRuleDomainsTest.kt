package com.example.myexodus.browser.policy

import com.example.myexodus.data.db.entity.GlobalCategoryPreference
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.domainintel.CategoryTaxonomy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The phone side of the extension's strict domain compiler contract (2026-12-30: a verbatim
 * `Instagram.com` target made the extension reject the whole policy).
 */
class BrowserRuleDomainsTest {

    @Test
    fun domainOfTarget_lowercasesAndPunycodes() {
        assertEquals("instagram.com", BrowserRuleDomains.domainOfTarget("Instagram.com"))
        assertEquals("instagram.com", BrowserRuleDomains.domainOfTarget("instagram.com."))
        assertEquals("xn--mnchen-3ya.de", BrowserRuleDomains.domainOfTarget("münchen.de"))
    }

    @Test
    fun domainOfTarget_skipsSchemePortAndPathPinnedTargets() {
        assertNull(BrowserRuleDomains.domainOfTarget("https://instagram.com"))
        assertNull(BrowserRuleDomains.domainOfTarget("instagram.com:8443"))
        assertNull(BrowserRuleDomains.domainOfTarget("instagram.com/explore"))
        assertNull(BrowserRuleDomains.domainOfTarget("https://instagram.com/explore"))
    }

    @Test
    fun domainOfTarget_rejectsHostsTheExtensionRejects() {
        assertNull(BrowserRuleDomains.domainOfTarget("localhost"))
        assertNull(BrowserRuleDomains.domainOfTarget("123.456"))
        assertNull(BrowserRuleDomains.domainOfTarget("my_site.com"))
        assertNull(BrowserRuleDomains.domainOfTarget("-bad.com"))
        assertNull(BrowserRuleDomains.domainOfTarget("bad-.com"))
        assertNull(BrowserRuleDomains.domainOfTarget("a".repeat(250) + ".com"))
        assertNull(BrowserRuleDomains.domainOfTarget(""))
    }

    @Test
    fun normalizedTarget_lowercasesTheHost_andKeepsTheTypedForm() {
        assertEquals("instagram.com", BrowserRuleDomains.normalizedTarget(" Instagram.COM "))
        assertEquals(
            "https://instagram.com/Explore",
            BrowserRuleDomains.normalizedTarget("HTTPS://Instagram.COM/Explore/"),
        )
        assertEquals(
            "instagram.com:8443/forum",
            BrowserRuleDomains.normalizedTarget("Instagram.com:8443/forum/"),
        )
        assertEquals("xn--mnchen-3ya.de", BrowserRuleDomains.normalizedTarget("münchen.de"))
    }

    @Test
    fun normalizedTarget_refusesHostsTheExtensionRejects() {
        assertNull(BrowserRuleDomains.normalizedTarget("my_site.com"))
        assertNull(BrowserRuleDomains.normalizedTarget("localhost"))
        assertNull(BrowserRuleDomains.normalizedTarget("123.456"))
        assertNull(BrowserRuleDomains.normalizedTarget("https://"))
        assertNull(BrowserRuleDomains.normalizedTarget(""))
    }

    @Test
    fun projection_emitsNormalizedDomains_andSkipsWhatTheExtensionCannotCompile() {
        val now = 1_000_000L
        val rules = listOf(
            websiteRule("r-uppercase", "Instagram.com"),
            websiteRule("r-path", "example.com/forum"),
            websiteRule("r-valid", "betting.example.com", expiresAtMs = now + 60_000),
            websiteRule("r-expired", "expired.example.com", expiresAtMs = now - 1),
            websiteRule("r-disabled", "disabled.example.com", isEnabled = false),
        )
        val input = BrowserPolicyProjection.project(
            preferences = mapOf(CategoryTaxonomy.ADULT to pref(CategoryTaxonomy.ADULT, true)),
            rules = rules,
            youtubeRestricted = true,
            nowMs = now,
        )
        assertEquals(
            listOf(
                PolicyRuleInput("r-uppercase", "instagram.com", 0L),
                PolicyRuleInput("r-valid", "betting.example.com", now + 60_000),
            ),
            input.rules,
        )
        assertTrue(input.adult)
        assertFalse(input.gambling)
    }

    private fun websiteRule(
        ruleId: String,
        target: String,
        expiresAtMs: Long = 0L,
        isEnabled: Boolean = true,
    ) = RestrictionRule(
        ruleId = ruleId,
        profileId = "p",
        blockedPackage = target,
        targetType = "WEBSITE",
        isAlwaysOn = true,
        dailyLimitMs = 0L,
        timeRangeStart = null,
        timeRangeEnd = null,
        activeDaysOfWeek = "1111111",
        blockExpiresAt = expiresAtMs,
        severityLevel = "BLOCK",
        isEnabled = isEnabled,
    )

    private fun pref(categoryId: Int, enabled: Boolean) = GlobalCategoryPreference(
        categoryId = categoryId,
        taxonomyVersion = 1,
        globalCategoryBlockEnabled = enabled,
        shareWithPartner = false,
        consentVersion = 1,
        updatedAt = 0L,
    )
}
