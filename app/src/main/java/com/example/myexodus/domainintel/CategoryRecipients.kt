package com.example.myexodus.domainintel

import com.example.myexodus.blocking.UrlPattern
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.isExpiredAt

/**
 * Owner directive 2026-12-15: category reports and the protection status reach only the
 * partners assigned to website rules of the relevant category — Alpha (no rules) must not see
 * an Adult report just because Arsene is assigned adult-content rules. Rule assignment is the
 * share (ADR #286): an enabled, unexpired website rule assigned to a live pairing contributes
 * its host's dataset categories (verification — fixture-only — excluded). App rules never
 * contribute: the category feature covers websites only.
 */
data class CategoryRecipients(
    val categoryPairIds: Map<Int, List<String>>,
    val protectionPairIds: List<String>,
) {
    companion object {
        fun compute(
            rules: List<RestrictionRule>,
            nowUtcMs: Long,
            livePairIds: Set<String>,
            classifyAny: (String) -> IntArray,
        ): CategoryRecipients {
            val byCategory = HashMap<Int, MutableSet<String>>()
            val protection = HashSet<String>()
            for (rule in rules) {
                if (!rule.isEnabled || rule.isExpiredAt(nowUtcMs)) continue
                if (rule.targetType != "WEBSITE") continue
                val pairId = rule.assignedPairId?.takeIf { it in livePairIds } ?: continue
                protection.add(pairId)
                val pattern = UrlPattern.from(rule) ?: continue
                for (id in classifyAny(pattern.hostAscii)) {
                    if (id == CategoryTaxonomy.VERIFICATION) continue
                    byCategory.getOrPut(id) { HashSet() }.add(pairId)
                }
            }
            return CategoryRecipients(
                categoryPairIds = byCategory.mapValues { it.value.sorted() },
                protectionPairIds = protection.sorted(),
            )
        }
    }
}
