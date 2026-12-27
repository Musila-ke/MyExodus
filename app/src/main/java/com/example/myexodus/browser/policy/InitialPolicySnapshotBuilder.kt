package com.example.myexodus.browser.policy

import com.example.myexodus.browser.crypto.CategoryToggles
import com.example.myexodus.browser.crypto.PersonalRestriction
import com.example.myexodus.browser.crypto.PolicySnapshot
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.GlobalCategoryPreference
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.isExpiredAt
import com.example.myexodus.domainintel.CategoryTaxonomy
import java.time.Instant
import java.time.temporal.ChronoUnit
import javax.inject.Inject

data class PolicyRuleInput(val ruleId: String, val domain: String, val expiresAtMs: Long)

data class BrowserPolicyInput(
    val adult: Boolean,
    val gambling: Boolean,
    val social: Boolean,
    val rules: List<PolicyRuleInput>,
)

fun interface BrowserPolicySource {
    suspend fun load(nowMs: Long): BrowserPolicyInput
}

/**
 * Projects the phone's local browser-relevant policy: the three category toggles and the
 * enabled, unexpired website rules (plan §8.6 initial snapshot). Pure so the projection is
 * testable without Room.
 */
object BrowserPolicyProjection {
    fun project(
        preferences: Map<Int, GlobalCategoryPreference>,
        rules: List<RestrictionRule>,
        nowMs: Long,
    ): BrowserPolicyInput = BrowserPolicyInput(
        adult = preferences[CategoryTaxonomy.ADULT]?.globalCategoryBlockEnabled == true,
        gambling = preferences[CategoryTaxonomy.BETTING]?.globalCategoryBlockEnabled == true,
        social = preferences[CategoryTaxonomy.SOCIAL]?.globalCategoryBlockEnabled == true,
        rules = rules
            .filter { it.targetType == "WEBSITE" && it.isEnabled && !it.isExpiredAt(nowMs) }
            .map { PolicyRuleInput(ruleId = it.ruleId, domain = it.blockedPackage, expiresAtMs = it.blockExpiresAt) },
    )
}

class RoomBrowserPolicySource @Inject constructor(
    private val storeFactory: AppRulesStoreFactory,
) : BrowserPolicySource {
    override suspend fun load(nowMs: Long): BrowserPolicyInput {
        // The pairing pane sits behind the vault gate, so open() normally succeeds; an
        // unreadable store yields an empty initial policy rather than blocking pairing.
        val store = runCatching { storeFactory.open() }.getOrNull()
            ?: return BrowserPolicyInput(false, false, false, emptyList())
        val preferences = store.domainIntelDao().preferences().associateBy { it.categoryId }
        val rules = store.restrictionRuleDao().getActiveRules()
        return BrowserPolicyProjection.project(preferences, rules, nowMs)
    }
}

object InitialPolicySnapshotBuilder {
    const val INITIAL_REVISION = "1"

    fun build(
        accountUid: String,
        deviceId: String,
        policyEpoch: String,
        issuedAtUtc: String,
        input: BrowserPolicyInput,
    ): PolicySnapshot = PolicySnapshot(
        schemaVersion = PolicySnapshot.SCHEMA_VERSION,
        accountUid = accountUid,
        deviceId = deviceId,
        policyEpoch = policyEpoch,
        revision = INITIAL_REVISION,
        issuedAtUtc = issuedAtUtc,
        categoryToggles = CategoryToggles(
            adult = input.adult,
            gambling = input.gambling,
            social = input.social,
        ),
        personalRestrictions = input.rules
            .sortedBy { it.ruleId }
            .map { rule ->
                PersonalRestriction(
                    ruleId = rule.ruleId,
                    domain = rule.domain,
                    expiresAtUtc = if (rule.expiresAtMs > 0) {
                        Instant.ofEpochMilli(rule.expiresAtMs).truncatedTo(ChronoUnit.SECONDS).toString()
                    } else {
                        null
                    },
                )
            },
        allowList = emptyList(),
    )

    fun issuedAtUtc(nowMs: Long): String =
        Instant.ofEpochMilli(nowMs).truncatedTo(ChronoUnit.SECONDS).toString()
}
