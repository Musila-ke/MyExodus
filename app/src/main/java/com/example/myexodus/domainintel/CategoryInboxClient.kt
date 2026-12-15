package com.example.myexodus.domainintel

import com.example.myexodus.accountability.sync.await
import com.example.myexodus.data.db.entity.DeviceDailyCategoryEvent
import com.google.firebase.functions.FirebaseFunctions

/** One server-authoritative daily digest as the partner sees it (plan §8.14). */
data class CategoryDigestReport(
    val utcDate: String,
    val notificationId: String,
    val subjectUid: String,
    val categories: List<CategoryCount>,
    val generatedAtMs: Long,
    val source: String,
    /** Server-reported basis of [CategoryCount.count]: "websites" (schema v2, distinct blocked
     *  websites) or "requests" (legacy schema 1, raw DNS requests). */
    val countBasis: String = "requests",
)

data class CategoryCount(val categoryId: Int, val count: Long)

/**
 * FR-17/§4.12: the partner-visible protection status as the server computed it on read.
 * [state] is the closed partner vocabulary; NO_RECENT_CHECK_IN is derived server-side from
 * server time and always means "unknown", never "the user disabled it".
 *
 * [lastCheckInAtMs] is the latest liveness-channel check-in (DMS heartbeat / signed contact)
 * — the same fact the availability notices ride on. It is context only: a check-in is not a
 * protection report and never lifts [state] out of the unknown branch.
 */
data class PartnerProtectionStatus(
    val subjectUid: String,
    val state: String,
    val freshness: String,
    val datasetSequence: Long,
    val lastReceivedAtMs: Long?,
    val lastCheckInAtMs: Long? = null,
    val source: String,
)

/** Owner directive 2026-12-11: what a subject shares with this phone right now, as the
 *  server computed it on read. */
data class PartnerSharingState(
    val subjectUid: String,
    val categories: List<Int>,
    val protectionSharing: Boolean,
)

/** One recorded share-toggle change; [kind] is the server's closed vocabulary:
 *  CATEGORY_ON, CATEGORY_OFF, PROTECTION_ON, PROTECTION_OFF. */
data class PartnerSharingEvent(
    val subjectUid: String,
    val kind: String,
    val categoryIds: List<Int>,
    val atMs: Long,
)

data class PartnerInbox(
    val digests: List<CategoryDigestReport>,
    val protectionStatus: List<PartnerProtectionStatus>,
    // Absent from a pre-sharing server reply: the page then simply renders no state card.
    val sharing: List<PartnerSharingState> = emptyList(),
    val sharingEvents: List<PartnerSharingEvent> = emptyList(),
)

/** One per-event upload verdict; [code]/[reason] are the server's closed vocabulary. */
data class CategoryEventResult(val code: String, val reason: String?)

/**
 * Callable client for the category accountability backend (plan §4.11/§8.13) — the same
 * `getHttpsCallable(...).call(...).await()` pattern as [com.example.myexodus.accountability.sync.AccountCallables].
 * The server derives the account from the callable's auth context; no uid crosses the wire.
 */
object CategoryInboxClient {

    const val RESULT_ACCEPTED = "ACCEPTED"
    const val RESULT_DUPLICATE = "DUPLICATE"
    const val RESULT_INVALID = "INVALID"
    const val RESULT_NOT_SHARED = "NOT_SHARED"
    const val REASON_RETENTION_EXPIRED = "RETENTION_EXPIRED"

    /**
     * Owner directive 2026-12-15: [categoryRecipients] scopes each category to the partners
     * assigned to enabled unexpired website rules of that category (pair ids); [protectionPairIds]
     * scopes the protection status to partners assigned to any enabled unexpired website rule.
     * Non-null values are always sent — an empty list means "no eligible partner", not
     * "everyone". Both null (classification unavailable) omits the fields so the server keeps
     * its stored mapping while the toggle/consent flags still sync.
     */
    suspend fun setConsent(
        functions: FirebaseFunctions,
        categories: List<Pair<Int, Boolean>>,
        ageVerified: Boolean,
        protectionSharing: Boolean,
        consentVersion: Int,
        categoryRecipients: Map<Int, List<String>>? = null,
        protectionPairIds: List<String>? = null,
    ) {
        val payload = buildMap<String, Any> {
            put(
                "categories",
                categories.map { (categoryId, share) ->
                    mapOf("categoryId" to categoryId, "shareWithPartner" to share)
                },
            )
            put("ageVerified", ageVerified)
            put("protectionSharing", protectionSharing)
            put("consentVersion", consentVersion)
            if (categoryRecipients != null && protectionPairIds != null) {
                put(
                    "categoryRecipients",
                    categoryRecipients.toSortedMap().map { (categoryId, pairIds) ->
                        mapOf("categoryId" to categoryId, "pairIds" to pairIds.sorted())
                    },
                )
                put("protectionPairIds", protectionPairIds.sorted())
            }
        }
        functions.getHttpsCallable("setCategoryConsent").call(payload).await()
    }

    /** Results are index-aligned with [events] (the handler pushes one verdict per event). */
    suspend fun submit(
        functions: FirebaseFunctions,
        installationId: String,
        events: List<Map<String, Any>>,
    ): List<CategoryEventResult> {
        val reply = functions.getHttpsCallable("submitCategoryEvents").call(
            mapOf("installationId" to installationId, "events" to events),
        ).await()
        val data = reply.data as? Map<*, *> ?: return emptyList()
        val results = data["results"] as? List<*> ?: return emptyList()
        return results.map { entry ->
            val map = entry as? Map<*, *>
            CategoryEventResult(
                code = map?.get("code") as? String ?: "",
                reason = map?.get("reason") as? String,
            )
        }
    }

    /** Owner decision 2026-12-12: the page follows the hub's selected partner — [pairId]
     *  scopes every section server-side to that one pairing; null keeps the legacy read. */
    suspend fun inbox(functions: FirebaseFunctions, pairId: String? = null): PartnerInbox {
        val request = if (pairId.isNullOrBlank()) emptyMap<String, Any>() else mapOf("pairId" to pairId)
        val reply = functions.getHttpsCallable("getCategoryInbox").call(request).await()
        // A malformed reply must surface as a failed load ("couldn't load"), never as an
        // empty inbox — the page would otherwise claim "no reports" when it doesn't know.
        val data = reply.data as? Map<*, *> ?: error("malformed getCategoryInbox reply")
        val digests = data["digests"] as? List<*> ?: error("malformed getCategoryInbox digests")
        val protectionStatus = data["protectionStatus"] as? List<*> ?: emptyList<Any?>()
        val sharing = data["sharing"] as? List<*> ?: emptyList<Any?>()
        val sharingEvents = data["sharingEvents"] as? List<*> ?: emptyList<Any?>()
        return PartnerInbox(
            digests = digests.mapNotNull { entry ->
                val map = entry as? Map<*, *> ?: return@mapNotNull null
                CategoryDigestReport(
                    utcDate = map["utcDate"] as? String ?: return@mapNotNull null,
                    notificationId = map["notificationId"] as? String ?: return@mapNotNull null,
                    subjectUid = map["subjectUid"] as? String ?: "",
                    categories = (map["categories"] as? List<*>).orEmpty().mapNotNull { raw ->
                        val category = raw as? Map<*, *> ?: return@mapNotNull null
                        val id = (category["categoryId"] as? Number)?.toInt() ?: return@mapNotNull null
                        val count = (category["count"] as? Number)?.toLong() ?: return@mapNotNull null
                        CategoryCount(id, count)
                    },
                    generatedAtMs = (map["generatedAtMs"] as? Number)?.toLong() ?: 0L,
                    source = map["source"] as? String ?: "device_reported",
                    countBasis = map["countBasis"] as? String ?: "requests",
                )
            },
            protectionStatus = protectionStatus.mapNotNull { entry ->
                val map = entry as? Map<*, *> ?: return@mapNotNull null
                PartnerProtectionStatus(
                    subjectUid = map["subjectUid"] as? String ?: return@mapNotNull null,
                    state = map["state"] as? String ?: return@mapNotNull null,
                    freshness = map["freshness"] as? String ?: "NONE",
                    datasetSequence = (map["datasetSequence"] as? Number)?.toLong() ?: 0L,
                    lastReceivedAtMs = (map["lastReceivedAtMs"] as? Number)?.toLong(),
                    lastCheckInAtMs = (map["lastCheckInAtMs"] as? Number)?.toLong(),
                    source = map["source"] as? String ?: "device_reported",
                )
            },
            sharing = sharing.mapNotNull { entry ->
                val map = entry as? Map<*, *> ?: return@mapNotNull null
                PartnerSharingState(
                    subjectUid = map["subjectUid"] as? String ?: return@mapNotNull null,
                    categories = (map["categories"] as? List<*>).orEmpty()
                        .mapNotNull { (it as? Number)?.toInt() },
                    protectionSharing = map["protectionSharing"] as? Boolean ?: false,
                )
            },
            sharingEvents = sharingEvents.mapNotNull { entry ->
                val map = entry as? Map<*, *> ?: return@mapNotNull null
                PartnerSharingEvent(
                    subjectUid = map["subjectUid"] as? String ?: return@mapNotNull null,
                    kind = map["kind"] as? String ?: return@mapNotNull null,
                    categoryIds = (map["categoryIds"] as? List<*>).orEmpty()
                        .mapNotNull { (it as? Number)?.toInt() },
                    atMs = (map["atMs"] as? Number)?.toLong() ?: 0L,
                )
            },
        )
    }

    /**
     * §4.10 wire shape — the exact field names `functions/category-inbox-logic.js` validates.
     * Schema v2 (owner directive 2026-12-15) sends `blockedWebsiteCount`; a legacy schema-1
     * row still uploads its `blockedDnsRequestCount` so pre-upgrade days keep their basis.
     */
    fun wireEvent(
        installationId: String,
        row: DeviceDailyCategoryEvent,
        submittedAt: Long,
    ): Map<String, Any> = buildMap {
        put("eventId", "${installationId}_${row.categoryId}_${row.utcDate}")
        put("categoryId", row.categoryId)
        put("taxonomyVersion", row.taxonomyVersion)
        put("schemaVersion", row.schemaVersion)
        put("utcDate", row.utcDate)
        if (row.schemaVersion >= 2) {
            put("blockedWebsiteCount", row.blockedCount)
        } else {
            put("blockedDnsRequestCount", row.blockedCount)
        }
        put("firstObservedAt", row.firstObservedAt)
        put("lastObservedAt", row.lastObservedAt)
        put("policyGeneration", row.policyGeneration)
        put("datasetSequence", row.datasetSequence)
        put("appVersion", row.appVersion)
        put("submittedAt", submittedAt)
    }
}
