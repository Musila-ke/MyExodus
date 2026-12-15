package com.example.myexodus.domainintel

import com.example.myexodus.data.db.entity.DeviceDailyCategoryEvent
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Plan §4.10 wire contract: `functions/category-inbox-logic.js` validates exactly these field
 * names and types and recomputes the eventId — any drift here would make the server reject
 * every upload, so the mapping is pinned field by field.
 */
class CategoryInboxClientTest {

    @Test
    fun wireEvent_matchesTheServerContract() {
        val row = DeviceDailyCategoryEvent(
            deviceInstallationId = "device-row-key",
            categoryId = 3,
            utcDate = "2026-10-19",
            taxonomyVersion = 1,
            blockedCount = 7,
            firstObservedAt = 1_760_000_000_000,
            lastObservedAt = 1_760_000_060_000,
            policyGeneration = 2,
            datasetSequence = 1,
            appVersion = "1.1.54",
            schemaVersion = 1,
            uploadState = "CLOSED",
            submittedAt = null,
        )
        assertEquals(
            mapOf(
                "eventId" to "fid-1_3_2026-10-19",
                "categoryId" to 3,
                "taxonomyVersion" to 1,
                "schemaVersion" to 1,
                "utcDate" to "2026-10-19",
                "blockedDnsRequestCount" to 7L,
                "firstObservedAt" to 1_760_000_000_000L,
                "lastObservedAt" to 1_760_000_060_000L,
                "policyGeneration" to 2L,
                "datasetSequence" to 1L,
                "appVersion" to "1.1.54",
                "submittedAt" to 1_760_000_120_000L,
            ),
            CategoryInboxClient.wireEvent("fid-1", row, 1_760_000_120_000L),
        )
    }

    /** Schema v2 (owner directive 2026-12-15): the count field is blockedWebsiteCount and the
     *  legacy request field is absent — the server keys the aggregate basis off schemaVersion. */
    @Test
    fun wireEvent_schema2_sendsBlockedWebsiteCountOnly() {
        val row = DeviceDailyCategoryEvent(
            deviceInstallationId = "device-row-key",
            categoryId = 2,
            utcDate = "2026-12-15",
            taxonomyVersion = 1,
            blockedCount = 5,
            firstObservedAt = 1_760_000_000_000,
            lastObservedAt = 1_760_000_060_000,
            policyGeneration = 3,
            datasetSequence = 2,
            appVersion = "1.1.69",
            schemaVersion = 2,
            uploadState = "CLOSED",
            submittedAt = null,
        )
        val wire = CategoryInboxClient.wireEvent("fid-1", row, 1_760_000_120_000L)
        assertEquals(
            mapOf(
                "eventId" to "fid-1_2_2026-12-15",
                "categoryId" to 2,
                "taxonomyVersion" to 1,
                "schemaVersion" to 2,
                "utcDate" to "2026-12-15",
                "blockedWebsiteCount" to 5L,
                "firstObservedAt" to 1_760_000_000_000L,
                "lastObservedAt" to 1_760_000_060_000L,
                "policyGeneration" to 3L,
                "datasetSequence" to 2L,
                "appVersion" to "1.1.69",
                "submittedAt" to 1_760_000_120_000L,
            ),
            wire,
        )
        assertEquals("legacy field must not ride along", null, wire["blockedDnsRequestCount"])
    }
}
