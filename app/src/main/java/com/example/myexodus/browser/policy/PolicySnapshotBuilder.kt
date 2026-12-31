package com.example.myexodus.browser.policy

import com.example.myexodus.browser.crypto.CategoryToggles
import com.example.myexodus.browser.crypto.Hex
import com.example.myexodus.browser.crypto.Hkdf
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.PersonalRestriction
import com.example.myexodus.browser.crypto.PolicySnapshot
import com.example.myexodus.contentprotection.SafeSearchSettings
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.GlobalCategoryPreference
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.isExpiredAt
import com.example.myexodus.domainintel.CategoryTaxonomy
import java.security.MessageDigest
import java.time.Instant
import java.time.temporal.ChronoUnit
import javax.inject.Inject

data class PolicyRuleInput(val ruleId: String, val domain: String, val expiresAtMs: Long)

data class BrowserPolicyInput(
    val adult: Boolean,
    val gambling: Boolean,
    val social: Boolean,
    val youtubeRestricted: Boolean,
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
        youtubeRestricted: Boolean,
        nowMs: Long,
    ): BrowserPolicyInput = BrowserPolicyInput(
        adult = preferences[CategoryTaxonomy.ADULT]?.globalCategoryBlockEnabled == true,
        gambling = preferences[CategoryTaxonomy.BETTING]?.globalCategoryBlockEnabled == true,
        social = preferences[CategoryTaxonomy.SOCIAL]?.globalCategoryBlockEnabled == true,
        youtubeRestricted = youtubeRestricted,
        rules = rules
            .filter { it.targetType == "WEBSITE" && it.isEnabled && !it.isExpiredAt(nowMs) }
            .mapNotNull { rule ->
                // One domain the extension's compiler rejects discards the whole policy, and
                // DNR requestDomains cannot express a scheme, port or path pin — the same
                // line the DNS blocklist draws (browser-extension DNR compiler, 2026-12-30).
                val domain = BrowserRuleDomains.domainOfTarget(rule.blockedPackage)
                    ?: return@mapNotNull null
                PolicyRuleInput(ruleId = rule.ruleId, domain = domain, expiresAtMs = rule.blockExpiresAt)
            },
    )
}

class RoomBrowserPolicySource @Inject constructor(
    private val storeFactory: AppRulesStoreFactory,
    private val safeSearchSettings: SafeSearchSettings,
) : BrowserPolicySource {
    override suspend fun load(nowMs: Long): BrowserPolicyInput {
        // Lazy prefs can throw before first unlock; the phone default (restricted on) applies.
        val youtubeRestricted = runCatching { safeSearchSettings.youtubeRestricted }.getOrDefault(true)
        // The pairing pane sits behind the vault gate, so open() normally succeeds; an
        // unreadable store yields an empty initial policy rather than blocking pairing.
        val store = runCatching { storeFactory.open() }.getOrNull()
            ?: return BrowserPolicyInput(false, false, false, youtubeRestricted, emptyList())
        val preferences = store.domainIntelDao().preferences().associateBy { it.categoryId }
        val rules = store.restrictionRuleDao().getActiveRules()
        return BrowserPolicyProjection.project(preferences, rules, youtubeRestricted, nowMs)
    }
}

object PolicySnapshotBuilder {
    const val INITIAL_REVISION = "1"
    private const val CONTENT_PLACEHOLDER = "content-digest"
    private const val CONTENT_EPOCH = "1970-01-01T00:00:00Z"

    fun build(
        accountUid: String,
        deviceId: String,
        policyEpoch: String,
        revision: String,
        issuedAtUtc: String,
        input: BrowserPolicyInput,
    ): PolicySnapshot {
        Hkdf.parseRevision(revision)
        return PolicySnapshot(
            schemaVersion = PolicySnapshot.SCHEMA_VERSION,
            accountUid = accountUid,
            deviceId = deviceId,
            policyEpoch = policyEpoch,
            revision = revision,
            issuedAtUtc = issuedAtUtc,
            categoryToggles = CategoryToggles(
                adult = input.adult,
                gambling = input.gambling,
                social = input.social,
            ),
            youtubeRestricted = input.youtubeRestricted,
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
    }

    /** Content-only digest (category toggles + youtubeRestricted + personal restrictions +
     *  allow list, without the device/revision/time fields): the publisher compares it against
     *  the last published content so a write that leaves the browser policy unchanged
     *  allocates no revision. */
    fun contentDigestHex(input: BrowserPolicyInput): String = contentDigestHex(
        build(
            accountUid = CONTENT_PLACEHOLDER,
            deviceId = CONTENT_PLACEHOLDER,
            policyEpoch = CONTENT_PLACEHOLDER,
            revision = INITIAL_REVISION,
            issuedAtUtc = CONTENT_EPOCH,
            input = input,
        )
    )

    fun contentDigestHex(snapshot: PolicySnapshot): String {
        val fields = snapshot.toJson().value
        val content = JsonValue.Obj(
            linkedMapOf(
                "categoryToggles" to fields.getValue("categoryToggles"),
                "youtubeRestricted" to fields.getValue("youtubeRestricted"),
                "personalRestrictions" to fields.getValue("personalRestrictions"),
                "allowList" to fields.getValue("allowList"),
            )
        )
        val bytes = Jcs.canonicalize(content).toByteArray(Charsets.UTF_8)
        return Hex.encode(MessageDigest.getInstance("SHA-256").digest(bytes))
    }

    fun issuedAtUtc(nowMs: Long): String =
        Instant.ofEpochMilli(nowMs).truncatedTo(ChronoUnit.SECONDS).toString()
}
