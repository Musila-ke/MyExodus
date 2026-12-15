package com.example.myexodus.data.db.dao

import android.app.Application
import android.content.Context
import androidx.room3.Room
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.data.db.AppRulesStore
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Owner directive 2026-12-15: the daily category count is distinct blocked websites, not raw
 * DNS requests. Real Room + SQLite (Robolectric): dedupe per category/day, the legacy OPEN
 * schema-1 row is replaced (bases never mixed), closed days stay immutable, sweep boundary.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class DomainIntelSiteDaoTest {

    private lateinit var context: Context
    private lateinit var db: AppRulesStore

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase(DB_NAME)
        db = Room.databaseBuilder(context, AppRulesStore::class.java, DB_NAME).build()
    }

    @After
    fun tearDown() {
        db.close()
        context.deleteDatabase(DB_NAME)
    }

    private suspend fun record(
        categoryId: Int = 2,
        utcDate: String = TODAY,
        siteHash: String = "hash-a",
        now: Long = 1_000L,
    ): Long? = db.domainIntelDao().recordCategorySite(
        installationId = INSTALL,
        categoryId = categoryId,
        utcDate = utcDate,
        siteHash = siteHash,
        taxonomyVersion = 1,
        now = now,
        policyGeneration = 1,
        datasetSequence = 2,
        appVersion = "1.1.69",
        schemaVersion = 2,
    )

    private suspend fun legacyOpenRow(count: Int, utcDate: String = TODAY) {
        repeat(count) { i ->
            db.domainIntelDao().incrementDaily(
                INSTALL, 2, utcDate, 1, 100L + i, 1, 2, "1.1.68", 1,
            )
        }
    }

    @Test
    fun firstSiteReplacesLegacyOpenRow_andDuplicatesAreNotCounted() = runBlocking {
        val dao = db.domainIntelDao()
        legacyOpenRow(518)
        assertEquals(518L, dao.eventsForDay(TODAY).single().blockedCount)

        assertEquals("first website replaces the request-basis row with count 1", 1L, record(siteHash = "h1"))
        val replaced = dao.eventsForDay(TODAY).single()
        assertEquals(1L, replaced.blockedCount)
        assertEquals(2, replaced.schemaVersion)
        assertEquals("OPEN", replaced.uploadState)
        assertEquals(1_000L, replaced.firstObservedAt)
        assertEquals(1_000L, replaced.lastObservedAt)

        assertNull("same website twice in a day counts once", record(siteHash = "h1", now = 2_000L))
        assertEquals(1L, dao.eventsForDay(TODAY).single().blockedCount)
        assertEquals(1_000L, dao.eventsForDay(TODAY).single().lastObservedAt)

        assertEquals(2L, record(siteHash = "h2", now = 3_000L))
        assertEquals(2L, dao.eventsForDay(TODAY).single().blockedCount)
        assertEquals(3_000L, dao.eventsForDay(TODAY).single().lastObservedAt)
        assertEquals(1_000L, dao.eventsForDay(TODAY).single().firstObservedAt)
        assertEquals(2, dao.allSites().size)
        assertNotNull(dao.allSites().single { it.siteHash == "h2" })
    }

    @Test
    fun closedDayIsImmutable_noSiteIsRecordedOrCounted() = runBlocking {
        val dao = db.domainIntelDao()
        legacyOpenRow(4)
        dao.closeDaysBefore("2026-12-16")
        assertEquals("CLOSED", dao.eventsForDay(TODAY).single().uploadState)

        assertNull(record(siteHash = "h1"))
        assertEquals(4L, dao.eventsForDay(TODAY).single().blockedCount)
        assertEquals(1, dao.eventsForDay(TODAY).single().schemaVersion)
        assertEquals(0, dao.allSites().size)
    }

    @Test
    fun dedupeIsPerCategoryAndPerDay() = runBlocking {
        val dao = db.domainIntelDao()
        assertEquals(1L, record(categoryId = 2, siteHash = "h1"))
        assertEquals("same site in another category counts there", 1L, record(categoryId = 3, siteHash = "h1"))
        assertEquals("same site on another day counts there", 1L, record(utcDate = "2026-12-16", siteHash = "h1"))
        assertEquals(3, dao.allSites().size)
        // A fresh day's first site starts a schema-2 row at 1.
        assertEquals(1L, record(categoryId = 4, siteHash = "h9", utcDate = "2026-12-16"))
        assertEquals(2, dao.eventsForDay("2026-12-16").size)
    }

    @Test
    fun deleteCategorySitesBefore_prunesOnlyOlderDays() = runBlocking {
        val dao = db.domainIntelDao()
        record(utcDate = "2026-12-14", siteHash = "old")
        record(utcDate = "2026-12-15", siteHash = "today")
        dao.deleteCategorySitesBefore("2026-12-15")
        assertEquals(listOf("2026-12-15"), dao.allSites().map { it.utcDate })
    }

    private companion object {
        const val DB_NAME = "domain-intel-site-dao-test.db"
        const val INSTALL = "dev-1"
        const val TODAY = "2026-12-15"
    }
}
