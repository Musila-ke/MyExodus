package com.example.myexodus.domainintel

import com.example.myexodus.blocking.UrlPattern
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.isExpiredAt

/** One suggested category and the user's own rule hosts that classified into it (§6.2/FR-03). */
data class CategorySuggestion(val categoryId: Int, val origins: List<String>)

/**
 * FR-03/§6.2 suggestion computation: the hosts of the user's enabled, unexpired website rules
 * are classified against the raw dataset. Suggestions are display-only — they never change
 * enforcement until the user opts in explicitly. Hosts are shown only inside the app; they are
 * never persisted into the dataset or events, logged, or uploaded (AR-07, AR-09).
 */
object DomainIntelSuggestions {

    /** Bounded work per refresh (§6.2: one consistent rule read, bounded classification). */
    const val MAX_ORIGIN_HOSTS = 2_000

    fun compute(
        rules: List<RestrictionRule>,
        nowUtcMs: Long,
        classifyAny: (String) -> IntArray,
    ): List<CategorySuggestion> {
        val origins = LinkedHashMap<Int, LinkedHashSet<String>>()
        var examined = 0
        for (rule in rules) {
            if (examined >= MAX_ORIGIN_HOSTS) break
            if (!rule.isEnabled || rule.isExpiredAt(nowUtcMs)) continue
            if (rule.targetType != "WEBSITE") continue
            val pattern = UrlPattern.from(rule) ?: continue
            examined++
            for (id in classifyAny(pattern.hostAscii)) {
                // The verification category exists only in fixture datasets; never surface it.
                if (id == CategoryTaxonomy.VERIFICATION) continue
                origins.getOrPut(id) { LinkedHashSet() }.add(pattern.hostUnicode)
            }
        }
        return origins.map { (id, hosts) -> CategorySuggestion(id, hosts.toList()) }
    }
}
