package com.example.myexodus.data.db

import android.app.Application
import android.content.Context
import androidx.room3.Room
import androidx.sqlite.driver.AndroidSQLiteDriver
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.data.db.entity.AttemptLog
import com.example.myexodus.data.db.entity.CoachingStep
import com.example.myexodus.data.db.entity.HabitProgress
import com.example.myexodus.data.db.entity.PairStreakSharing
import com.example.myexodus.data.db.entity.PartnerActivityOutbox
import com.example.myexodus.data.db.entity.RecoverySession
import com.example.myexodus.data.db.entity.RiskWindow
import com.example.myexodus.data.db.entity.UsageLedgerKind
import com.example.myexodus.data.db.entity.UsageLedgerSource
import com.example.myexodus.data.db.entity.decodeMilestoneDays
import com.example.myexodus.data.db.entity.encodeMilestoneDays
import com.example.myexodus.domainusage.UsageSnapshot
import com.example.myexodus.recovery.RecoveryResourceCatalog
import java.io.RandomAccessFile
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Rules-store migration chain 2→16 (recovery_state, attempt_log, is_enabled, streak tables,
 * daily-usage tracker day-identity reshape, recovery-session + risk-window tables, the
 * domain-usage `rule_usage_daily` table, the usage ledger, the per-pair mirror links, the
 * partner-activity journal/link/projection tables, the journal's message-addressing column,
 * and the v16 per-pair consent matrix).
 * The v2 baseline is the exact DDL Room generates
 * for version 2 (verbatim copies of the SQL emitted by AppRulesStore_Impl), so the test proves
 * the real upgrade path end to end, including Room's post-migration schema validation (the
 * 2026-08-28 migration failure class) and that pre-existing rule rows survive the 4→5 column
 * add as enabled. The 5→6 specifics are covered on-device by
 * AppRulesStoreMigrationInstrumentedTest (MigrationTestHelper).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class AppRulesStoreMigrationTest {

    private lateinit var context: Context
    private lateinit var recovery: RecoveryManager
    private lateinit var healthStore: DatabaseHealthStore
    private lateinit var factory: AppRulesStoreFactory

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        healthStore = DatabaseHealthStore()
        recovery = RecoveryManager(
            context, FakeKeyManager(), ActivityLogKeyManager(context), RulesStoreKeyManager(context), healthStore,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, healthStore)
    }

    @After
    fun tearDown() {
        recovery.resetAllData()
    }

    @Test
    fun migration2to14_addsEveryTableAndRoomAcceptsTheSchema() {
        val dbPath = context.getDatabasePath(AppRulesStoreFactory.DB_NAME).absolutePath

        AndroidSQLiteDriver().open(dbPath).use { conn ->
            V2_DDL.forEach { ddl ->
                conn.prepare(ddl).use { it.step() }
            }
            // Pre-existing v2 data: a v2-era rule must survive the whole chain as enabled.
            conn.prepare(
                "INSERT INTO user_profile (user_id, name, email, date_of_birth, has_accessibility_permission, " +
                    "has_usage_stats_permission, has_vpn_permission, has_notification_permission, " +
                    "has_device_admin_permission, is_active) VALUES " +
                    "('p-1', 'Test', 't@example.com', 0, 0, 0, 0, 0, 0, 1)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO restriction_rules (rule_id, profile_id, blocked_package, target_type, is_always_on, " +
                    "daily_limit_ms, active_days_of_week, timezone, block_expires_at, severity_level) VALUES " +
                    "('r-1', 'p-1', 'com.instagram.android', 'APP', 1, 0, '1111111', 'UTC', 0, 'HIGH')",
            ).use { it.step() }
            // v2-era dormant tracker row (enforcement plan §12): must survive 7→8 losslessly
            // with the specified defaults.
            conn.prepare(
                "INSERT INTO daily_usage_tracker (tracker_id, profile_id, package_name, date_epoch, " +
                    "ms_used_today) VALUES ('t-legacy', 'p-1', 'com.instagram.android', 20820, 1000)",
            ).use { it.step() }
            // v2-era coaching step (the pre-8 shape, no kind column): must read back as STEP.
            conn.prepare(
                "INSERT INTO coaching_step (step_id, profile_id, step_order, action_text, " +
                    "associated_trigger_window) VALUES ('c-1', 'p-1', 1, 'Call my brother', '')",
            ).use { it.step() }
            conn.prepare("PRAGMA user_version = 2").use { it.step() }
        }

        val store = factory.open()
        assertNotNull("Store must open after the whole 2→9 chain", store)
        assertEquals(DatabaseHealth.Ready, healthStore.health.value)

        runBlocking {
            // Fresh recovery_state table: no rows yet, fully usable.
            assertTrue(store!!.recoveryStateDao().all().isEmpty())
            // Sibling tables intact and queryable after the migration.
            assertEquals(60L, store.recoveryPolicyDao().current()!!.defaultFrictionSeconds)
            // The v2-era rule survived with the v5 column defaulted to enabled.
            val rule = store.restrictionRuleDao().getById("r-1")
            assertNotNull("Pre-existing rule must survive the chain", rule)
            assertEquals(true, rule!!.isEnabled)
            // attempt_log (v4) exists and is fully usable post-migration.
            val dao = store.attemptLogDao()
            assertEquals(0L, dao.count())
            val id = dao.insert(
                AttemptLog(
                    occurredAtEpochMillis = 1_700_000_000_000L,
                    ruleId = "r-1",
                    blockedTarget = "com.instagram.android",
                    outcome = "BLOCKED",
                ),
            )
            assertEquals(1L, dao.count())
            assertEquals(id, dao.recent(1).single().id)

            // Tracker 7→8: the dormant legacy row survives with the plan's stated defaults —
            // anchored to the migration's local date + device timezone, warnings NOT_DUE,
            // not blocked.
            val tracker = store.dailyUsageTrackerDao()
                .findByKey("p-1", "com.instagram.android", LocalDate.now().toString())
            assertNotNull("Legacy tracker row must survive migration 7→8", tracker)
            assertEquals(1_000L, tracker!!.msUsedToday)
            assertEquals("NOT_DUE", tracker.warning1State)
            assertEquals("NOT_DUE", tracker.warning2State)
            assertEquals(false, tracker.blockedToday)
            assertTrue(tracker.timezoneIdAtAnchor.isNotBlank())

            // Recovery resource 8→9: both new tables are created and fully usable, and the
            // pre-existing coaching_step table gains the kind column defaulted to STEP.
            val sessions = store.recoverySessionDao()
            assertEquals(0L, sessions.count())
            sessions.insert(
                RecoverySession(
                    id = "s-1",
                    technique = RecoveryResourceCatalog.URGE_SURFING,
                    startedAtEpochMs = 1_700_000_000_000L,
                    zoneId = "Africa/Nairobi",
                    entry = RecoverySession.ENTRY_TAB,
                ),
            )
            assertEquals(1, sessions.page(10, 0).size)

            val windows = store.riskWindowDao()
            assertEquals(0L, windows.count())
            windows.insert(RiskWindow.DEFAULT)
            assertEquals(1, windows.all().size)

            // The legacy coaching_step row (inserted above with the v2 DDL) reads back as STEP.
            val step = store.coachingStepDao().getForProfile("p-1").single()
            assertEquals(CoachingStep.KIND_STEP, step.kind)

            // Domain-usage metering 9→10: the usage table is created, empty, and fully usable.
            val usage = store.ruleUsageDao()
            assertEquals(0, usage.loadDay("2026-09-20").size)
            usage.upsertMax(listOf(UsageSnapshot("r-1", 0L, "2026-09-20", 5_000L, generation = 1L)))
            assertEquals(5_000L, usage.loadDay("2026-09-20").single().activeMs)
            assertEquals("r-1", usage.maxRevisions().single().ruleId)

            // Usage ledger 10→11 (§8.10): the legacy tracker row was anchored to *today* by
            // MIGRATION_7_8, so the day-aware seeding carries its 1000 ms forward as one
            // deterministic MIGRATION_CARRYOVER row — and the projection (the tracker row
            // itself) is untouched, so tracker == Σ ledger still holds after the migration.
            val seeded = store.usageLedgerDao().findByEventId("migration_seed:com.instagram.android")
            assertNotNull("the current-day legacy scalar must seed a carryover row", seeded)
            assertEquals(UsageLedgerKind.MIGRATION_CARRYOVER, seeded!!.kind)
            assertEquals(1_000L, seeded.creditedMs)
            assertEquals(LocalDate.now().toString(), seeded.dayKey)
            assertEquals(UsageLedgerSource.MAINTENANCE, seeded.source)
            assertEquals(0L, seeded.elapsedStartMs)
            assertEquals(0L, seeded.elapsedEndMs)
            assertEquals(
                1_000L,
                store.usageLedgerDao().sumCredited(
                    "com.instagram.android",
                    LocalDate.now().toString(),
                    UsageLedgerKind.CREDITING,
                ),
            )

            // Per-pair mirror links 11→12 (ADR #111): the attempt inserted above pends for
            // EVERY pair until each is linked; one pair's delivery never hides it from others.
            assertEquals(listOf(id), dao.pendingEventCreation("pair-a", sinceMs = 0L, limit = 10).map { it.id })
            assertEquals(listOf(id), dao.pendingEventCreation("pair-b", sinceMs = 0L, limit = 10).map { it.id })
            dao.linkEvent(id, "pair-a", sequence = 11L)
            assertEquals(11L, dao.linkSequence(id, "pair-a"))
            assertTrue(dao.pendingEventCreation("pair-a", sinceMs = 0L, limit = 10).isEmpty())
            assertEquals(
                "the second pair still sees the row pending",
                listOf(id),
                dao.pendingEventCreation("pair-b", sinceMs = 0L, limit = 10).map { it.id },
            )

            // Partner-activity layer 12→13: journal + per-pair links + received-state
            // projection, all usable after the chain (and empty on fresh install — the
            // pre-existing rows above must not leak into them). v16 (ADR #135): a habit-kind
            // row is pending only for a pair whose consent matrix covers this habit — seed
            // the habit under the surviving v2 profile and a share_streak row per pair.
            val activity = store.partnerActivityDao()
            assertEquals(0, activity.deleteJournalOlderThan(Long.MAX_VALUE, 10))
            store.habitProgressDao().insert(
                HabitProgress(
                    progressId = "h-1",
                    profileId = "p-1",
                    targetIdentifier = "Instagram",
                    currentCleanDaysStreak = 0,
                    totalRelapses = 0,
                    accessAttemptsCount = 0,
                    habitDurationYears = 1,
                    onboardingSeverityLevel = "MODERATE",
                    lastRelapseTimestamp = null,
                    assignedPartnershipId = null,
                    isSelected = true,
                ),
            )
            for (pair in listOf("pair-a", "pair-b")) {
                store.pairSharingDao().upsertStreak(
                    PairStreakSharing(
                        pairId = pair,
                        habitProgressId = "h-1",
                        shareStreak = true,
                    ),
                )
            }
            activity.insertJournal(
                PartnerActivityOutbox(
                    eventId = "evt-1",
                    kind = EventPayload.TYPE_STREAK_UPDATED,
                    habitProgressId = "h-1",
                    text = "",
                    occurredAtMs = 1_700_000_000_000L,
                    daysFree = 3,
                    relapseCount = 0,
                    milestonesReached = encodeMilestoneDays(emptyList()),
                    coachingProgress = 1,
                    protocolVersion = EventPayload.ACTIVITY_PROTOCOL_VERSION,
                    schemaVersion = EventPayload.ACTIVITY_SCHEMA_VERSION,
                    createdAtMs = 1_700_000_000_000L,
                ),
            )
            assertEquals(listOf("evt-1"), activity.pendingForPair("pair-a", sinceMs = 0L, limit = 10).map { it.eventId })
            assertEquals(listOf("evt-1"), activity.pendingForPair("pair-b", sinceMs = 0L, limit = 10).map { it.eventId })
            activity.linkEvent("evt-1", "pair-a", sequence = 7L)
            assertEquals(7L, activity.linkSequence("evt-1", "pair-a"))
            assertTrue(activity.pendingForPair("pair-a", sinceMs = 0L, limit = 10).isEmpty())
            assertEquals(
                "the second pair still sees the journal row pending",
                listOf("evt-1"),
                activity.pendingForPair("pair-b", sinceMs = 0L, limit = 10).map { it.eventId },
            )

            // Projection: wholesale apply, then the monotonic guard rejects a late replay.
            activity.applyStateAfter(
                "pair-a",
                daysFree = 11,
                relapseCount = 2,
                milestonesReached = encodeMilestoneDays(listOf(7, 30)),
                coachingProgress = 3,
                occurredAtMs = 1L,
                sequence = 5L,
            )
            val projected = activity.projection("pair-a")!!
            assertEquals(11, projected.daysFree)
            assertEquals(listOf(7, 30), decodeMilestoneDays(projected.milestonesReached))
            activity.applyStateAfter(
                "pair-a",
                daysFree = 1,
                relapseCount = 0,
                milestonesReached = encodeMilestoneDays(emptyList()),
                coachingProgress = 0,
                occurredAtMs = 0L,
                sequence = 4L,
            )
            assertEquals(
                "an older replay must not move the projection backwards",
                11,
                activity.projection("pair-a")!!.daysFree,
            )
            assertEquals(5L, activity.projection("pair-a")!!.lastSequence)

            // A message-only arrival creates its row; newest pin first across pairs (#12 list).
            activity.pinMessage("pair-b", "You've got this", atMs = 1_700_000_100_000L)
            assertEquals(listOf("pair-b"), activity.observePinnedMessages().first().map { it.pairId })
            activity.pinMessage("pair-a", "Still rooting for you", atMs = 1_700_000_200_000L)
            assertEquals(listOf("pair-a", "pair-b"), activity.observePinnedMessages().first().map { it.pairId })

            // Retention: nothing older than the cutoff survives it (and the deleted journal
            // row stops pending for the pair that never got a link).
            assertEquals(0, activity.deleteJournalOlderThan(1_700_000_000_000L, 10))
            assertEquals(1, activity.deleteJournalOlderThan(1_700_000_000_001L, 10))
            assertTrue(activity.pendingForPair("pair-b", sinceMs = 0L, limit = 10).isEmpty())
            assertNull(
                "an expired journal row's per-pair link must die with it (finding #63)",
                activity.linkSequence("evt-1", "pair-a"),
            )

            // Message addressing 13→14 (#96): with the column in place, a row addressed to one
            // pair pends only for that pair, while an untargeted row keeps fanning out.
            activity.insertJournal(
                PartnerActivityOutbox(
                    eventId = "evt-msg",
                    kind = EventPayload.TYPE_MOTIVATIONAL_MESSAGE,
                    text = "For you only",
                    occurredAtMs = 1_700_000_000_100L,
                    daysFree = 0,
                    relapseCount = 0,
                    milestonesReached = encodeMilestoneDays(emptyList()),
                    coachingProgress = 0,
                    protocolVersion = EventPayload.ACTIVITY_PROTOCOL_VERSION,
                    schemaVersion = EventPayload.ACTIVITY_SCHEMA_VERSION,
                    createdAtMs = 1_700_000_000_100L,
                    targetPairId = "pair-b",
                ),
            )
            assertTrue(
                "a row addressed to one pair must not pend for another",
                activity.pendingForPair("pair-a", sinceMs = 0L, limit = 10).isEmpty(),
            )
            assertEquals(
                listOf("evt-msg"),
                activity.pendingForPair("pair-b", sinceMs = 0L, limit = 10).map { it.eventId },
            )
        }
    }

    /**
     * #96 message addressing, direct invocation (the MIGRATION_10_11 pattern, for the same
     * reason: the full chain would mask the intermediate state): 13→14 is one additive ALTER —
     * every pre-existing row reads back untargeted, which is exactly the pre-v14 fan-out
     * semantics — and 14→13 must physically drop the column (Room validates unknown columns on
     * open, so leaving it in place would fail a downgraded build's open) while recreating the
     * table with every journal row and its index intact.
     */
    @Test
    fun migration13to14AndBack_dropsTheTargetColumn_andKeepsTheJournalRows() {
        val scratchPath = context.getDatabasePath("msg-addressing-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare(V13_DDL_ACTIVITY_OUTBOX).use { it.step() }
            conn.prepare(V13_DDL_ACTIVITY_OUTBOX_INDEX).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_activity_outbox (event_id, kind, text, occurred_at_ms, " +
                    "days_free, relapse_count, milestones_reached, coaching_progress, " +
                    "protocol_version, schema_version, created_at_ms) VALUES " +
                    "('evt-legacy', 'streak_updated', '', 100, 5, 0, '7', 1, 1, 1, 100)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_13_14.migrate(conn) }

            assertTrue(
                "13→14 must add the addressing column",
                "target_pair_id" in columnNames(conn, "partner_activity_outbox"),
            )
            conn.prepare(
                "SELECT target_pair_id FROM partner_activity_outbox WHERE event_id = 'evt-legacy'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertTrue("a pre-v14 row must read back untargeted", stmt.isNull(0))
            }
            conn.prepare(
                "INSERT INTO partner_activity_outbox (event_id, kind, text, occurred_at_ms, " +
                    "days_free, relapse_count, milestones_reached, coaching_progress, " +
                    "protocol_version, schema_version, created_at_ms, target_pair_id) VALUES " +
                    "('evt-addressed', 'motivational_message', 'Keep going', 200, 5, 0, '7', 1, " +
                    "1, 1, 200, 'pair-b')",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_14_13.migrate(conn) }

            assertFalse(
                "14→13 must physically drop the addressing column",
                "target_pair_id" in columnNames(conn, "partner_activity_outbox"),
            )
            val rows = mutableMapOf<String, Pair<String, Long>>()
            conn.prepare(
                "SELECT event_id, kind, occurred_at_ms FROM partner_activity_outbox",
            ).use { stmt ->
                while (stmt.step()) {
                    rows[stmt.getText(0)] = stmt.getText(1) to stmt.getLong(2)
                }
            }
            assertEquals(
                "both journal rows — targeted and untargeted — survive the recreate",
                mapOf(
                    "evt-legacy" to ("streak_updated" to 100L),
                    "evt-addressed" to ("motivational_message" to 200L),
                ),
                rows,
            )
            assertTrue(
                "the index the recreate dropped must be back — Room validates indices on open",
                "index_partner_activity_outbox_created_at_ms" in
                    conn.prepare(
                        "SELECT name FROM sqlite_master WHERE type = 'index' " +
                            "AND tbl_name = 'partner_activity_outbox'",
                    ).use { stmt ->
                        val names = mutableListOf<String>()
                        while (stmt.step()) names.add(stmt.getText(0))
                        names
                    },
            )
        }
        context.deleteDatabase("msg-addressing-test.db")
    }

    /**
     * Partner-accountability Step 4 (v17→v18) and its rollback: the journal-first minimized
     * body table appears with its two support indexes, both row shapes (monitoring and block)
     * are readable, and the v17 rollback drops exactly that one table.
     */
    @Test
    fun migration17to18AndBack_createsAndDropsTheEventJournal_preservingEveryOtherTable() {
        val scratchPath = context.getDatabasePath("event-journal-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL PRIMARY KEY)").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (7)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_17_18.migrate(conn) }

            assertTrue(
                "the journal table exists after the forward migration",
                "category" in columnNames(conn, "partner_event_journal"),
            )
            conn.prepare(
                "INSERT INTO partner_event_journal (event_id, category, occurred_at_minute, " +
                    "monitoring_state, outbox_age_bucket, schema_version, created_at_ms, expires_at_ms) " +
                    "VALUES ('11111111-1111-4111-8111-111111111111', 'DEVICE_STATUS_CHANGED', 42, " +
                    "'ACTIVE', 'UNDER_1H', 1, 100, 200)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_event_journal (event_id, category, occurred_at_minute, " +
                    "schema_version, created_at_ms, expires_at_ms) VALUES " +
                    "('22222222-2222-4222-8222-222222222222', 'BLOCKED_APP_ATTEMPT', 43, 1, 101, 201)",
            ).use { it.step() }
            conn.prepare(
                "SELECT count(*) FROM partner_event_journal WHERE expires_at_ms > 150",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("both journal rows are readable", 2L, stmt.getLong(0))
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_18_17.migrate(conn) }

            assertTrue(
                "the rollback drops the journal table outright",
                columnNames(conn, "partner_event_journal").isEmpty(),
            )
            assertTrue(
                "nothing else is touched on rollback",
                "id" in columnNames(conn, "sentinel_table"),
            )
        }
        context.deleteDatabase("event-journal-test.db")
    }

    /**
     * Partner-accountability Step 7 (v18→v19) and its rollback: the heartbeat counter, the
     * check-in diagnostics singleton, and the received-snapshot table appear with their full
     * row shapes; the v18 rollback drops exactly those three tables and leaves everything else
     * intact. The snapshot replay guard is a DAO transaction and is covered by
     * `PartnerMonitoringSnapshotDaoTest` against a Room-created v19 file.
     */
    @Test
    fun migration18to19AndBack_createsHeartbeatAndSnapshotTables() {
        val scratchPath = context.getDatabasePath("heartbeat-snapshot-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL PRIMARY KEY)").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (11)").use { it.step() }
            // The v18 consent table the migration extends — pre-existing choices must survive.
            conn.prepare(
                "CREATE TABLE pair_profile_sharing (" +
                    "pair_id TEXT NOT NULL, share_checkins INTEGER NOT NULL, " +
                    "share_recovery INTEGER NOT NULL, checkins_enabled_since_ms INTEGER NOT NULL, " +
                    "recovery_enabled_since_ms INTEGER NOT NULL, PRIMARY KEY(pair_id))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO pair_profile_sharing VALUES ('pair-1', 1, 1, 300, 400)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_18_19.migrate(conn) }

            conn.prepare(
                "SELECT share_checkins, checkins_enabled_since_ms, share_availability, " +
                    "availability_enabled_since_ms FROM pair_profile_sharing WHERE pair_id = 'pair-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the pre-existing consent flag survives", 1L, stmt.getLong(0))
                assertEquals("the pre-existing watermark survives", 300L, stmt.getLong(1))
                assertEquals("availability is off until the user enables it", 0L, stmt.getLong(2))
                assertEquals("the availability watermark starts at zero", 0L, stmt.getLong(3))
            }

            assertTrue(
                "the liveness counter table exists after the forward migration",
                "counter" in columnNames(conn, "device_liveness"),
            )
            assertTrue(
                "the check-in diagnostics table exists",
                "last_standby_bucket" in columnNames(conn, "partner_monitoring_checkin"),
            )
            assertTrue(
                "the received-snapshot table exists",
                "snapshot_install_generation" in columnNames(conn, "partner_monitoring_snapshot"),
            )
            conn.prepare(
                "INSERT INTO device_liveness (install_id, uid, counter, last_sent_at_ms, " +
                    "last_accepted_counter, last_accepted_at_ms) VALUES ('install-1', 'uid-1', 5, 100, 4, 90)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_monitoring_checkin (id, last_state, last_recorded_at_ms, " +
                    "last_standby_bucket, standby_checked_at_ms) VALUES (0, 'ACTIVE', 120, 'RARE', 120)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_monitoring_snapshot (pair_id, monitoring_state, outbox_age_bucket, " +
                    "snapshot_install_generation, latest_relationship_seq, snapshot_event_sequence, " +
                    "occurred_at_minute, received_at_ms) VALUES " +
                    "('pair-1', 'ACTIVE', 'UNDER_1H', 'gen-a', 9, 5, 42, 1000)",
            ).use { it.step() }
            conn.prepare(
                "SELECT counter FROM device_liveness WHERE install_id = 'install-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the liveness row reads back", 5L, stmt.getLong(0))
            }
            conn.prepare(
                "SELECT monitoring_state FROM partner_monitoring_snapshot WHERE pair_id = 'pair-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the snapshot row reads back", "ACTIVE", stmt.getText(0))
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_19_18.migrate(conn) }

            assertTrue(
                "the rollback drops the snapshot table outright",
                columnNames(conn, "partner_monitoring_snapshot").isEmpty(),
            )
            assertTrue(
                "the rollback drops the check-in table",
                columnNames(conn, "partner_monitoring_checkin").isEmpty(),
            )
            assertTrue(
                "the rollback drops the liveness table",
                columnNames(conn, "device_liveness").isEmpty(),
            )
            assertTrue(
                "the rollback removes the availability consent columns",
                "share_availability" !in columnNames(conn, "pair_profile_sharing") &&
                    "availability_enabled_since_ms" !in columnNames(conn, "pair_profile_sharing"),
            )
            conn.prepare(
                "SELECT share_checkins, checkins_enabled_since_ms FROM pair_profile_sharing " +
                    "WHERE pair_id = 'pair-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the consent choice survives the rollback rebuild", 1L, stmt.getLong(0))
                assertEquals("the watermark survives the rollback rebuild", 300L, stmt.getLong(1))
            }
            assertTrue(
                "nothing else is touched on rollback",
                "id" in columnNames(conn, "sentinel_table"),
            )
        }
        context.deleteDatabase("heartbeat-snapshot-test.db")
    }

    /**
     * Partner-accountability Step 10 (v19→v20) and its rollback: the server-convergence marker
     * is added defaulted-off, so an upgraded row's last acknowledged availability value stays
     * acknowledged instead of being re-sent as a pending change. A toggled row carries the
     * marker; the rollback rebuild keeps every consent choice and watermark while dropping the
     * marker column.
     */
    @Test
    fun migration19to20AndBack_addsTheAvailabilityPendingMarker() {
        val scratchPath = context.getDatabasePath("availability-pending-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL PRIMARY KEY)").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (12)").use { it.step() }
            conn.prepare(
                "CREATE TABLE pair_profile_sharing (" +
                    "pair_id TEXT NOT NULL, share_checkins INTEGER NOT NULL, " +
                    "share_recovery INTEGER NOT NULL, checkins_enabled_since_ms INTEGER NOT NULL, " +
                    "recovery_enabled_since_ms INTEGER NOT NULL, " +
                    "share_availability INTEGER NOT NULL DEFAULT 0, " +
                    "availability_enabled_since_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(pair_id))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO pair_profile_sharing VALUES ('pair-1', 1, 0, 300, 0, 1, 500)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_19_20.migrate(conn) }

            assertTrue(
                "the convergence marker column is added",
                "availability_consent_pending" in columnNames(conn, "pair_profile_sharing"),
            )
            conn.prepare(
                "SELECT share_checkins, checkins_enabled_since_ms, share_availability, " +
                    "availability_enabled_since_ms, availability_consent_pending " +
                    "FROM pair_profile_sharing WHERE pair_id = 'pair-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the consent flag survives", 1L, stmt.getLong(0))
                assertEquals("the watermark survives", 300L, stmt.getLong(1))
                assertEquals("availability survives", 1L, stmt.getLong(2))
                assertEquals("the availability watermark survives", 500L, stmt.getLong(3))
                assertEquals(
                    "an existing row's acknowledged value is not re-queued as pending",
                    0L,
                    stmt.getLong(4),
                )
            }
            // A toggle after the upgrade marks the row for server convergence.
            conn.prepare(
                "UPDATE pair_profile_sharing SET share_availability = 0, availability_consent_pending = 1 " +
                    "WHERE pair_id = 'pair-1'",
            ).use { it.step() }
            conn.prepare(
                "SELECT share_availability, availability_consent_pending FROM pair_profile_sharing",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the pending toggle reads back", 0L, stmt.getLong(0))
                assertEquals("the marker reads back", 1L, stmt.getLong(1))
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_20_19.migrate(conn) }

            assertTrue(
                "the rollback removes the convergence marker",
                "availability_consent_pending" !in columnNames(conn, "pair_profile_sharing"),
            )
            conn.prepare(
                "SELECT share_checkins, checkins_enabled_since_ms, share_availability, " +
                    "availability_enabled_since_ms FROM pair_profile_sharing WHERE pair_id = 'pair-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the consent flag survives the rollback rebuild", 1L, stmt.getLong(0))
                assertEquals("the watermark survives the rollback rebuild", 300L, stmt.getLong(1))
                assertEquals("the availability choice survives", 0L, stmt.getLong(2))
                assertEquals("the availability watermark survives", 500L, stmt.getLong(3))
            }
            assertTrue(
                "nothing else is touched on rollback",
                "id" in columnNames(conn, "sentinel_table"),
            )
        }
        context.deleteDatabase("availability-pending-test.db")
    }

    /**
     * Per-rule partner assignment (v20→v21) and its rollback: the three role assignments, the
     * journal's rule fields + delivery route, and the received-change feed are added; the
     * rollback removes them while every rule, journal row, unique index and the Rule 4 CHECK
     * constraint survive the rebuilds.
     */
    @Test
    fun migration20to21AndBack_addsRuleAssignmentAndFeed() {
        val scratchPath = context.getDatabasePath("rule-assignment-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE user_profile (user_id TEXT NOT NULL, PRIMARY KEY(user_id))").use { it.step() }
            conn.prepare(
                "CREATE TABLE restriction_rules (" +
                    "rule_id TEXT NOT NULL, profile_id TEXT NOT NULL, " +
                    "blocked_package TEXT NOT NULL, target_type TEXT NOT NULL, " +
                    "is_always_on INTEGER NOT NULL, daily_limit_ms INTEGER NOT NULL, " +
                    "time_range_start INTEGER, time_range_end INTEGER, " +
                    "active_days_of_week TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC', " +
                    "block_expires_at INTEGER NOT NULL, severity_level TEXT NOT NULL, " +
                    "is_enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(rule_id), " +
                    "FOREIGN KEY(profile_id) REFERENCES user_profile(user_id), " +
                    "CONSTRAINT blocked_package_not_self " +
                    "CHECK (TRIM(LOWER(blocked_package)) != 'com.example.myexodus'), " +
                    "CONSTRAINT severity_valid " +
                    "CHECK (severity_level IN ('LOW','MEDIUM','HIGH','CRITICAL')))",
            ).use { it.step() }
            conn.prepare(
                "CREATE UNIQUE INDEX index_restriction_rules_profile_id_blocked_package " +
                    "ON restriction_rules (profile_id, blocked_package)",
            ).use { it.step() }
            conn.prepare(
                "CREATE TABLE partner_event_journal (" +
                    "event_id TEXT NOT NULL, category TEXT NOT NULL, " +
                    "occurred_at_minute INTEGER NOT NULL, monitoring_state TEXT, " +
                    "outbox_age_bucket TEXT, schema_version INTEGER NOT NULL, " +
                    "created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, " +
                    "PRIMARY KEY(event_id))",
            ).use { it.step() }
            conn.prepare("INSERT INTO user_profile (user_id) VALUES ('p-1')").use { it.step() }
            conn.prepare(
                "INSERT INTO restriction_rules (rule_id, profile_id, blocked_package, target_type, " +
                    "is_always_on, daily_limit_ms, active_days_of_week, timezone, block_expires_at, " +
                    "severity_level) VALUES " +
                    "('r-1', 'p-1', 'com.instagram.android', 'APP', 1, 0, '1111111', 'UTC', 0, 'HIGH')",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_event_journal (event_id, category, occurred_at_minute, " +
                    "schema_version, created_at_ms, expires_at_ms) VALUES " +
                    "('11111111-1111-4111-8111-111111111111', 'BLOCKED_APP_ATTEMPT', 42, 1, 100, 200)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_20_21.migrate(conn) }

            assertEquals(
                "the three role assignments are added",
                listOf("assigned_pair_id", "backup_pair_id", "streak_pair_id"),
                columnNames(conn, "restriction_rules").filter { it.endsWith("_pair_id") },
            )
            assertEquals(
                "the rule fields and route are added to the journal",
                listOf("rule_id", "rule_change", "route_pair_id"),
                columnNames(conn, "partner_event_journal")
                    .filter { it == "rule_id" || it == "rule_change" || it == "route_pair_id" },
            )
            conn.prepare(
                "SELECT assigned_pair_id FROM restriction_rules WHERE rule_id = 'r-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertTrue("an upgraded rule is unassigned", stmt.isNull(0))
            }
            conn.prepare(
                "INSERT INTO partner_rule_change (pair_id, event_id, rule_id, rule_change, " +
                    "occurred_at_minute, received_at_ms, expires_at_ms) VALUES " +
                    "('pair-1', '22222222-2222-4222-8222-222222222222', " +
                    "'33333333-3333-4333-8333-333333333333', 'ASSIGNED', 43, 1000, 2000)",
            ).use { it.step() }
            conn.prepare("SELECT count(*) FROM partner_rule_change").use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the received-change feed accepts a row", 1L, stmt.getLong(0))
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_21_20.migrate(conn) }

            assertTrue(
                "the rollback removes the role assignments",
                columnNames(conn, "restriction_rules").none { it.endsWith("_pair_id") },
            )
            assertTrue(
                "the rollback removes the journal rule fields",
                columnNames(conn, "partner_event_journal")
                    .none { it == "rule_id" || it == "rule_change" || it == "route_pair_id" },
            )
            assertTrue(
                "the rollback drops the received-change feed",
                columnNames(conn, "partner_rule_change").isEmpty(),
            )
            conn.prepare(
                "SELECT blocked_package, severity_level FROM restriction_rules WHERE rule_id = 'r-1'",
            ).use { stmt ->
                assertTrue("the rule survives the rollback rebuild", stmt.step())
                assertEquals("com.instagram.android", stmt.getText(0))
                assertEquals("HIGH", stmt.getText(1))
            }
            conn.prepare(
                "SELECT category, occurred_at_minute FROM partner_event_journal " +
                    "WHERE event_id = '11111111-1111-4111-8111-111111111111'",
            ).use { stmt ->
                assertTrue("the journal row survives the rollback rebuild", stmt.step())
                assertEquals("BLOCKED_APP_ATTEMPT", stmt.getText(0))
                assertEquals(42L, stmt.getLong(1))
            }
            val indices = conn.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN " +
                    "('restriction_rules','partner_event_journal')",
            ).use { stmt ->
                val names = mutableListOf<String>()
                while (stmt.step()) names.add(stmt.getText(0))
                names
            }
            assertTrue(
                "Room validates indices on open: the unique rule index must return",
                "index_restriction_rules_profile_id_blocked_package" in indices,
            )
            assertTrue(
                "the journal's two support indices must return",
                "index_partner_event_journal_created_at_ms" in indices &&
                    "index_partner_event_journal_expires_at_ms" in indices,
            )
            var checkFired = false
            try {
                conn.prepare(
                    "INSERT INTO restriction_rules (rule_id, profile_id, blocked_package, target_type, " +
                        "is_always_on, daily_limit_ms, active_days_of_week, timezone, block_expires_at, " +
                        "severity_level) VALUES ('r-2', 'p-1', 'com.example.myexodus', 'APP', 1, 0, " +
                        "'1111111', 'UTC', 0, 'HIGH')",
                ).use { it.step() }
            } catch (e: Exception) {
                checkFired = true
            }
            assertTrue("the rebuild must keep the Rule 4 CHECK constraint", checkFired)
        }
        context.deleteDatabase("rule-assignment-test.db")
    }

    /**
     * The v16 consent matrix (ADR #135), direct invocation: 15→16 drops the legacy consent
     * columns outright (recreate-table, no seed — "nothing until you choose" for every
     * install) and adds the per-(pair, item) tables plus the journal's consent key; 16→15
     * reconstructs each legacy flag as "any pair had it on" before dropping the pair tables,
     * so a downgraded build still opens with the user's choices preserved as closely as a
     * single column can hold them.
     */
    @Test
    fun migration15to16AndBack_dropsLegacyConsentColumns_andReconstructsPerPairConsentOnRollback() {
        val scratchPath = context.getDatabasePath("consent-matrix-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare(V15_DDL_HABIT_PROGRESS).use { it.step() }
            conn.prepare(V15_DDL_USER_PROFILE).use { it.step() }
            conn.prepare(V15_DDL_ACTIVITY_OUTBOX).use { it.step() }
            conn.prepare(
                "INSERT INTO user_profile (user_id, name, email, phone_number, date_of_birth, " +
                    "has_accessibility_permission, has_usage_stats_permission, has_vpn_permission, " +
                    "has_notification_permission, has_device_admin_permission, device_public_key, " +
                    "recovery_escrow_key, is_active, share_check_ins, share_recovery) VALUES " +
                    "('p-1', 'Test', 't@example.com', NULL, 0, 0, 0, 0, 0, 0, NULL, NULL, 1, 1, 1)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO habit_progress (progress_id, profile_id, target_identifier, " +
                    "current_clean_days_streak, total_relapses, access_attempts_count, habit_duration_years, " +
                    "onboarding_severity_level, last_relapse_timestamp, share_access_attempts, " +
                    "share_relapses, share_milestones, share_streak, assigned_partnership_id, " +
                    "all_time_max_streak_elapsed_ms, is_selected) VALUES " +
                    "('h-1', 'p-1', 'Instagram', 12, 3, 0, 2, 'MODERATE', NULL, 0, 1, 1, 1, NULL, 0, 1)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_activity_outbox (event_id, kind, target_pair_id, text, " +
                    "occurred_at_ms, days_free, relapse_count, milestones_reached, habit_label, " +
                    "ended_days, milestone_day, coaching_progress, protocol_version, schema_version, " +
                    "created_at_ms) VALUES ('evt-legacy', 'streak_updated', NULL, '', 100, 12, 3, " +
                    "'7', 'Instagram', NULL, NULL, 1, 1, 2, 100)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_15_16.migrate(conn) }

            assertFalse(
                "the legacy per-habit consent columns must be physically gone",
                columnNames(conn, "habit_progress").any { it in LEGACY_CONSENT_COLUMNS },
            )
            assertFalse(
                "the legacy per-profile consent columns must be physically gone",
                columnNames(conn, "user_profile").any { it == "share_check_ins" || it == "share_recovery" },
            )
            assertTrue(
                "the journal gains its consent key",
                "habit_progress_id" in columnNames(conn, "partner_activity_outbox"),
            )
            conn.prepare(
                "SELECT habit_progress_id FROM partner_activity_outbox WHERE event_id = 'evt-legacy'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertTrue("a pre-v16 row matches no pair's slice — null", stmt.isNull(0))
            }
            conn.prepare(
                "SELECT target_identifier, total_relapses, is_selected FROM habit_progress WHERE progress_id = 'h-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("the habit row survives the recreate intact", "Instagram", stmt.getText(0))
                assertEquals(3L, stmt.getLong(1))
                assertEquals(1L, stmt.getLong(2))
            }
            conn.prepare("SELECT name FROM user_profile WHERE user_id = 'p-1'").use { stmt ->
                assertTrue(stmt.step())
                assertEquals("Test", stmt.getText(0))
            }

            // v16-era choices: pair-1 shares nothing of the streak; pair-2 shares the streak
            // and relapses but not milestones. Profile: pair-1 only, recovery only.
            conn.prepare(
                "INSERT INTO pair_streak_sharing (pair_id, habit_progress_id, share_streak, " +
                    "share_relapses, share_milestones, streak_enabled_since_ms, " +
                    "relapse_enabled_since_ms, milestone_enabled_since_ms) VALUES " +
                    "('pair-1', 'h-1', 0, 0, 0, 0, 0, 0), " +
                    "('pair-2', 'h-1', 1, 1, 0, 150, 160, 0)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO pair_profile_sharing (pair_id, share_checkins, share_recovery, " +
                    "checkins_enabled_since_ms, recovery_enabled_since_ms) VALUES ('pair-1', 0, 1, 0, 170)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_16_15.migrate(conn) }

            conn.prepare(
                "SELECT share_access_attempts, share_relapses, share_milestones, share_streak, " +
                    "total_relapses FROM habit_progress WHERE progress_id = 'h-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("access attempts were never writable by any UI", 0L, stmt.getLong(0))
                assertEquals("pair-2 had relapses on", 1L, stmt.getLong(1))
                assertEquals("no pair had milestones on", 0L, stmt.getLong(2))
                assertEquals("pair-2 had the streak on", 1L, stmt.getLong(3))
                assertEquals("streak data survives the round trip", 3L, stmt.getLong(4))
            }
            conn.prepare(
                "SELECT share_check_ins, share_recovery FROM user_profile WHERE user_id = 'p-1'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("pair-1 had check-ins off", 0L, stmt.getLong(0))
                assertEquals("pair-1 had recovery on", 1L, stmt.getLong(1))
            }
            conn.prepare(
                "SELECT kind, days_free FROM partner_activity_outbox WHERE event_id = 'evt-legacy'",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("streak_updated", stmt.getText(0))
                assertEquals("the journal row survives both recreates", 12L, stmt.getLong(1))
            }
            assertFalse(
                "habit_progress_id is v16-only",
                "habit_progress_id" in columnNames(conn, "partner_activity_outbox"),
            )
            assertTrue("pair tables dropped on rollback", columnNames(conn, "pair_streak_sharing").isEmpty())
            assertTrue("pair tables dropped on rollback", columnNames(conn, "pair_profile_sharing").isEmpty())
        }
        context.deleteDatabase("consent-matrix-test.db")
    }

    /**
     * Per-rule recovery sessions (owner acceptance test 2026-11-02): 23→24 rebuilds
     * `recovery_state` keyed by `rule_id`, carrying the one existing session over intact;
     * the rollback returns to the single-row shape and keeps the newest session.
     */
    @Test
    fun migration23to24AndBack_rekeysSessionsByRule_andKeepsNewestOnRollback() {
        val scratchPath = context.getDatabasePath("recovery-sessions-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare(
                "CREATE TABLE recovery_state (" +
                    "id INTEGER NOT NULL, rule_id TEXT NOT NULL, " +
                    "deadline_wall_clock_utc_millis INTEGER NOT NULL, " +
                    "deadline_elapsed_realtime_this_boot INTEGER NOT NULL, " +
                    "boot_session_id INTEGER NOT NULL, " +
                    "last_override_start_wall_utc_millis INTEGER, PRIMARY KEY(id))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO recovery_state (id, rule_id, deadline_wall_clock_utc_millis, " +
                    "deadline_elapsed_realtime_this_boot, boot_session_id, " +
                    "last_override_start_wall_utc_millis) VALUES (0, 'r-1', 111, 222, 333, 444)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_23_24.migrate(conn) }

            conn.prepare(
                "SELECT rule_id, deadline_wall_clock_utc_millis, " +
                    "deadline_elapsed_realtime_this_boot, boot_session_id, " +
                    "last_override_start_wall_utc_millis FROM recovery_state",
            ).use { stmt ->
                assertTrue("the one existing session survives", stmt.step())
                assertEquals("r-1", stmt.getText(0))
                assertEquals(111L, stmt.getLong(1))
                assertEquals(222L, stmt.getLong(2))
                assertEquals(333L, stmt.getLong(3))
                assertEquals(444L, stmt.getLong(4))
            }
            conn.prepare(
                "INSERT INTO recovery_state (rule_id, deadline_wall_clock_utc_millis, " +
                    "deadline_elapsed_realtime_this_boot, boot_session_id) " +
                    "VALUES ('r-2', 555, 666, 777)",
            ).use { it.step() }
            conn.prepare("SELECT count(*) FROM recovery_state").use { stmt ->
                assertTrue(stmt.step())
                assertEquals("a second rule's session coexists", 2L, stmt.getLong(0))
            }
            assertTrue(
                "nothing else is touched on upgrade",
                "id" in columnNames(conn, "sentinel_table"),
            )

            runBlocking { AppRulesStoreFactory.MIGRATION_24_23.migrate(conn) }

            conn.prepare("SELECT id, rule_id FROM recovery_state").use { stmt ->
                assertTrue("the pre-multi-session shape keeps one row", stmt.step())
                assertEquals(0L, stmt.getLong(0))
                assertEquals("the newest session wins the rollback", "r-2", stmt.getText(1))
                assertFalse("the older session is dropped", stmt.step())
            }
            assertTrue(
                "nothing else is touched on rollback",
                "id" in columnNames(conn, "sentinel_table"),
            )
        }
        context.deleteDatabase("recovery-sessions-test.db")
    }

    /** v25 adds `recovery_session.habit_id` (owner ruling 2026-11-07). Upgrade keeps every
     *  existing row, unlinked; rollback rebuilds the table without the column and keeps the
     *  rows, since an older build must not lose the user's urge record. */
    @Test
    fun migration24to25AndBack_addsTheHabitLink_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("recovery-habit-link-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare(
                "CREATE TABLE recovery_session (" +
                    "id TEXT NOT NULL, technique TEXT NOT NULL, intensity_start INTEGER, " +
                    "intensity_end INTEGER, state TEXT NOT NULL, " +
                    "started_at_epoch_ms INTEGER NOT NULL, ended_at_epoch_ms INTEGER, " +
                    "duration_sec INTEGER, zone_id TEXT NOT NULL, entry TEXT NOT NULL, " +
                    "false_alarm INTEGER NOT NULL, event_sequence INTEGER, PRIMARY KEY(id))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO recovery_session (id, technique, state, started_at_epoch_ms, " +
                    "zone_id, entry, false_alarm) " +
                    "VALUES ('s-1', 'urge_surfing', 'COMPLETED', 111, 'UTC', 'tab', 0)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_24_25.migrate(conn) }

            assertTrue("habit_id" in columnNames(conn, "recovery_session"))
            conn.prepare("SELECT habit_id FROM recovery_session WHERE id = 's-1'").use { stmt ->
                assertTrue("the pre-link row survives", stmt.step())
                assertTrue("and is unlinked", stmt.isNull(0))
            }
            conn.prepare("UPDATE recovery_session SET habit_id = 'habit-a' WHERE id = 's-1'").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_25_24.migrate(conn) }

            assertFalse("habit_id" in columnNames(conn, "recovery_session"))
            conn.prepare("SELECT id, technique, zone_id FROM recovery_session").use { stmt ->
                assertTrue("rollback keeps the row", stmt.step())
                assertEquals("s-1", stmt.getText(0))
                assertEquals("urge_surfing", stmt.getText(1))
                assertEquals("UTC", stmt.getText(2))
                assertFalse(stmt.step())
            }
            assertTrue(
                "nothing else is touched on either direction",
                "id" in columnNames(conn, "sentinel_table"),
            )
        }
        context.deleteDatabase("recovery-habit-link-test.db")
    }

    /** v26 adds the Urge Assist fields (2026-11-07): category, action id, and check-in. All
     *  nullable; upgrade keeps every row and leaves the new fields empty, and the rollback
     *  rebuild drops only those three columns. */
    @Test
    fun migration25to26AndBack_addsAssistFields_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("recovery-assist-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare(
                "CREATE TABLE recovery_session (" +
                    "id TEXT NOT NULL, technique TEXT NOT NULL, habit_id TEXT, " +
                    "intensity_start INTEGER, intensity_end INTEGER, state TEXT NOT NULL, " +
                    "started_at_epoch_ms INTEGER NOT NULL, ended_at_epoch_ms INTEGER, " +
                    "duration_sec INTEGER, zone_id TEXT NOT NULL, entry TEXT NOT NULL, " +
                    "false_alarm INTEGER NOT NULL, event_sequence INTEGER, PRIMARY KEY(id))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO recovery_session (id, technique, habit_id, state, " +
                    "started_at_epoch_ms, zone_id, entry, false_alarm) " +
                    "VALUES ('s-1', 'urge_surfing', 'habit-a', 'COMPLETED', 111, 'UTC', 'tab', 0)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_25_26.migrate(conn) }

            assertTrue("category" in columnNames(conn, "recovery_session"))
            assertTrue("action_id" in columnNames(conn, "recovery_session"))
            assertTrue("check_in" in columnNames(conn, "recovery_session"))
            conn.prepare(
                "SELECT technique, habit_id, category, action_id, check_in FROM recovery_session " +
                    "WHERE id = 's-1'",
            ).use { stmt ->
                assertTrue("the pre-assist row survives", stmt.step())
                assertEquals("urge_surfing", stmt.getText(0))
                assertEquals("habit-a", stmt.getText(1))
                assertTrue("no category is invented for an old row", stmt.isNull(2))
                assertTrue(stmt.isNull(3))
                assertTrue(stmt.isNull(4))
            }
            conn.prepare(
                "UPDATE recovery_session SET category = 'porn', action_id = 'move_device', " +
                    "check_in = 'better' WHERE id = 's-1'",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_26_25.migrate(conn) }

            val columns = columnNames(conn, "recovery_session")
            assertFalse("category" in columns)
            assertFalse("action_id" in columns)
            assertFalse("check_in" in columns)
            assertTrue("habit_id is v25 and must survive the rollback", "habit_id" in columns)
            conn.prepare("SELECT id, technique, habit_id FROM recovery_session").use { stmt ->
                assertTrue("rollback keeps the row", stmt.step())
                assertEquals("s-1", stmt.getText(0))
                assertEquals("urge_surfing", stmt.getText(1))
                assertEquals("habit-a", stmt.getText(2))
                assertFalse(stmt.step())
            }
            assertTrue(
                "nothing else is touched on either direction",
                "id" in columnNames(conn, "sentinel_table"),
            )
        }
        context.deleteDatabase("recovery-assist-test.db")
    }

    /** v27 adds the receiver's per-streak projection (owner directive 2026-11-09). Purely
     *  additive: a v26 database keeps every row, and the rollback drops only the derived
     *  table — the chain can rebuild it from what the peer sends again. */
    @Test
    fun migration26to27AndBack_addsStreakProjection_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("partner-streak-projection-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_26_27.migrate(conn) }

            assertEquals(
                listOf(
                    "pair_id", "habit_id", "habit_label", "days_free", "relapse_count",
                    "milestones_reached", "last_event_occurred_at_ms", "last_sequence",
                ),
                columnNames(conn, "partner_streak_projection"),
            )
            conn.prepare(
                "INSERT INTO partner_streak_projection (pair_id, habit_id, habit_label, days_free, " +
                    "relapse_count, milestones_reached, last_event_occurred_at_ms, last_sequence) " +
                    "VALUES ('pair-1', 'habit-a', 'Instagram', 3, 1, '7', 42, 9)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_27_26.migrate(conn) }

            assertTrue(
                "the derived per-streak table is the rollback's only casualty",
                columnNames(conn, "partner_streak_projection").isEmpty(),
            )
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("rollback keeps the row", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("partner-streak-projection-test.db")
    }

    /** v29 adds the receiver's permission-loss rows (owner directive 2026-11-10). Additive in
     *  both directions: a v28 database keeps every row, and the rollback drops only this
     *  notification-derivative table. */
    @Test
    fun migration28to29AndBack_addsProtectionGap_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("partner-protection-gap-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_28_29.migrate(conn) }

            assertEquals(
                listOf(
                    "pair_id", "event_id", "capability", "rule_names",
                    "occurred_at_ms", "expires_at_ms",
                ),
                columnNames(conn, "partner_protection_gap"),
            )
            conn.prepare(
                "INSERT INTO partner_protection_gap (pair_id, event_id, capability, rule_names, " +
                    "occurred_at_ms, expires_at_ms) VALUES ('pair-1', 'evt-1', 'A11Y', 'Instagram', 42, 99)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_29_28.migrate(conn) }

            assertTrue(
                "the notification-derivative table is the rollback's only casualty",
                columnNames(conn, "partner_protection_gap").isEmpty(),
            )
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("rollback keeps the row", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("partner-protection-gap-test.db")
    }

    /** v31 adds the receiver's consent-revoke feed rows (task #194). Additive in both
     *  directions: a v30 database keeps every row, and the rollback drops only this
     *  notification-derivative table. */
    @Test
    fun migration30to31AndBack_addsSharingAlert_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("partner-sharing-alert-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_30_31.migrate(conn) }

            assertEquals(
                listOf(
                    "pair_id", "event_id", "kind", "label",
                    "occurred_at_ms", "expires_at_ms",
                ),
                columnNames(conn, "partner_sharing_alert"),
            )
            conn.prepare(
                "INSERT INTO partner_sharing_alert (pair_id, event_id, kind, label, " +
                    "occurred_at_ms, expires_at_ms) " +
                    "VALUES ('pair-1', 'evt-1', 'availability_sharing_stopped', NULL, 42, 99)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_31_30.migrate(conn) }

            assertTrue(
                "the notification-derivative table is the rollback's only casualty",
                columnNames(conn, "partner_sharing_alert").isEmpty(),
            )
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("rollback keeps the row", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("partner-sharing-alert-test.db")
    }

    /** v32 adds the receiver's relapse/milestone feed rows (rig finding 2026-11-15). Additive
     *  in both directions: a v31 database keeps every row, and the rollback drops only this
     *  notification-derivative table. */
    @Test
    fun migration31to32AndBack_addsActivityAlert_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("partner-activity-alert-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_31_32.migrate(conn) }

            assertEquals(
                listOf(
                    "pair_id", "event_id", "kind", "habit_label", "ended_days",
                    "milestone_day", "occurred_at_ms", "expires_at_ms",
                ),
                columnNames(conn, "partner_activity_alert"),
            )
            conn.prepare(
                "INSERT INTO partner_activity_alert (pair_id, event_id, kind, habit_label, " +
                    "ended_days, milestone_day, occurred_at_ms, expires_at_ms) " +
                    "VALUES ('pair-1', 'evt-1', 'milestone_reached', 'No porn', NULL, 7, 42, 99)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_32_31.migrate(conn) }

            assertTrue(
                "the notification-derivative table is the rollback's only casualty",
                columnNames(conn, "partner_activity_alert").isEmpty(),
            )
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("rollback keeps the row", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("partner-activity-alert-test.db")
    }

    /** v33 adds the schedule snapshots OPD #48's partner rule cards render (owner ruling
     *  2026-11-26). Additive in both directions: a v32 database keeps every journal and feed
     *  row, and the rollback drops only the two nullable columns on each table. */
    @Test
    fun migration32to33AndBack_addsScheduleColumns_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("partner-rule-schedule-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }
            // The v32 shapes, hand-built exactly as MIGRATION_33_32 restores them.
            conn.prepare(
                "CREATE TABLE partner_event_journal (event_id TEXT NOT NULL, " +
                    "category TEXT NOT NULL, occurred_at_minute INTEGER NOT NULL, " +
                    "monitoring_state TEXT, outbox_age_bucket TEXT, rule_id TEXT, " +
                    "rule_change TEXT, rule_label TEXT, rule_target_type TEXT, " +
                    "rule_item_count INTEGER, rule_batch_label TEXT, route_pair_id TEXT, " +
                    "capabilities TEXT, schema_version INTEGER NOT NULL, " +
                    "created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, " +
                    "PRIMARY KEY(event_id))",
            ).use { it.step() }
            conn.prepare(
                "CREATE TABLE partner_rule_change (pair_id TEXT NOT NULL, " +
                    "event_id TEXT NOT NULL, rule_id TEXT NOT NULL, " +
                    "rule_change TEXT NOT NULL, rule_label TEXT, rule_target_type TEXT, " +
                    "rule_item_count INTEGER, rule_batch_label TEXT, " +
                    "occurred_at_minute INTEGER NOT NULL, received_at_ms INTEGER NOT NULL, " +
                    "expires_at_ms INTEGER NOT NULL, PRIMARY KEY(pair_id, event_id))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_event_journal (event_id, category, occurred_at_minute, " +
                    "rule_id, rule_change, rule_label, rule_target_type, route_pair_id, " +
                    "schema_version, created_at_ms, expires_at_ms) " +
                    "VALUES ('e-1', 'rule_changed', 42, 'r-1', 'CREATED', 'Instagram', 'APP', " +
                    "'pair-1', 3, 10, 99)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_rule_change (pair_id, event_id, rule_id, rule_change, " +
                    "occurred_at_minute, received_at_ms, expires_at_ms) " +
                    "VALUES ('pair-1', 'e-1', 'r-1', 'CREATED', 42, 10, 99)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_32_33.migrate(conn) }

            listOf("partner_event_journal", "partner_rule_change").forEach { table ->
                assertTrue("$table gains the after-schedule", "rule_schedule" in columnNames(conn, table))
                assertTrue(
                    "$table gains the before-schedule",
                    "rule_previous_schedule" in columnNames(conn, table),
                )
            }
            listOf("partner_event_journal", "partner_rule_change").forEach { table ->
                conn.prepare(
                    "UPDATE $table SET rule_schedule = '1|1|1111111|||0|0', " +
                        "rule_previous_schedule = '1|0|1111100|540|1020|7200000|0'",
                ).use { it.step() }
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_33_32.migrate(conn) }

            listOf("partner_event_journal", "partner_rule_change").forEach { table ->
                assertFalse("$table loses the after-schedule", "rule_schedule" in columnNames(conn, table))
                assertFalse(
                    "$table loses the before-schedule",
                    "rule_previous_schedule" in columnNames(conn, table),
                )
            }
            conn.prepare("SELECT event_id, rule_change FROM partner_event_journal").use { stmt ->
                assertTrue("rollback keeps the journal row", stmt.step())
                assertEquals("e-1", stmt.getText(0))
                assertEquals("CREATED", stmt.getText(1))
                assertFalse(stmt.step())
            }
            conn.prepare("SELECT pair_id, rule_change FROM partner_rule_change").use { stmt ->
                assertTrue("rollback keeps the feed row", stmt.step())
                assertEquals("pair-1", stmt.getText(0))
                assertEquals("CREATED", stmt.getText(1))
                assertFalse(stmt.step())
            }
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("partner-rule-schedule-test.db")
    }

    /** v34 stores the sender-stated missing-grant cause (wire v4, owner direction 2026-12-05).
     *  Additive in both directions: every journal and gap row survives, and the rollback drops
     *  only the two nullable cause columns. */
    @Test
    fun migration33to34AndBack_addsCauseColumns_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("partner-gap-cause-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }
            // The v33 shapes, hand-built exactly as MIGRATION_34_33 restores them.
            conn.prepare(
                "CREATE TABLE partner_event_journal (event_id TEXT NOT NULL, " +
                    "category TEXT NOT NULL, occurred_at_minute INTEGER NOT NULL, " +
                    "monitoring_state TEXT, outbox_age_bucket TEXT, rule_id TEXT, " +
                    "rule_change TEXT, rule_label TEXT, rule_target_type TEXT, " +
                    "rule_item_count INTEGER, rule_batch_label TEXT, rule_schedule TEXT, " +
                    "rule_previous_schedule TEXT, route_pair_id TEXT, capabilities TEXT, " +
                    "schema_version INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, " +
                    "expires_at_ms INTEGER NOT NULL, PRIMARY KEY(event_id))",
            ).use { it.step() }
            conn.prepare(
                "CREATE TABLE partner_protection_gap (pair_id TEXT NOT NULL, " +
                    "event_id TEXT NOT NULL, capability TEXT NOT NULL, " +
                    "rule_names TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL, " +
                    "expires_at_ms INTEGER NOT NULL, " +
                    "PRIMARY KEY(pair_id, event_id, capability))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_event_journal (event_id, category, occurred_at_minute, " +
                    "monitoring_state, outbox_age_bucket, capabilities, schema_version, " +
                    "created_at_ms, expires_at_ms) " +
                    "VALUES ('e-1', 'monitoring_status', 42, 'DEGRADED', 'UNDER_1H', " +
                    "'USAGE', 3, 10, 99)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_protection_gap (pair_id, event_id, capability, " +
                    "rule_names, occurred_at_ms, expires_at_ms) " +
                    "VALUES ('pair-1', 'e-1', 'ACCESSIBILITY', 'YouTube', 10, 99)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_33_34.migrate(conn) }

            assertTrue(
                "the journal gains the cause",
                "accessibility_cause" in columnNames(conn, "partner_event_journal"),
            )
            assertTrue(
                "the gap row gains the cause",
                "cause" in columnNames(conn, "partner_protection_gap"),
            )
            conn.prepare("UPDATE partner_event_journal SET accessibility_cause = 'OFF'").use { it.step() }
            conn.prepare("UPDATE partner_protection_gap SET cause = 'OFF'").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_34_33.migrate(conn) }

            assertFalse(
                "the journal loses the cause",
                "accessibility_cause" in columnNames(conn, "partner_event_journal"),
            )
            assertFalse(
                "the gap row loses the cause",
                "cause" in columnNames(conn, "partner_protection_gap"),
            )
            conn.prepare("SELECT event_id, schema_version FROM partner_event_journal").use { stmt ->
                assertTrue("rollback keeps the journal row", stmt.step())
                assertEquals("e-1", stmt.getText(0))
                assertEquals(3L, stmt.getLong(1))
                assertFalse(stmt.step())
            }
            conn.prepare("SELECT pair_id, capability FROM partner_protection_gap").use { stmt ->
                assertTrue("rollback keeps the gap row", stmt.step())
                assertEquals("pair-1", stmt.getText(0))
                assertEquals("ACCESSIBILITY", stmt.getText(1))
                assertFalse(stmt.step())
            }
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("partner-gap-cause-test.db")
    }

    /** v35 adds the domain-intel tables (domain-intel plan §4.2/§4.8). Additive in both
     *  directions: the upgrade creates exactly the five new tables, and the rollback (D-33)
     *  drops only those, leaving every pre-existing row untouched. */
    @Test
    fun migration34to35AndBack_createsTheDomainIntelTables_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("domain-intel-tables-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_34_35.migrate(conn) }

            listOf(
                "global_category_preference", "protection_sharing_preference",
                "domain_intel_consent_audit", "device_daily_category_event",
                "domain_dataset_activation",
            ).forEach { table ->
                assertTrue("$table is created", columnNames(conn, table).isNotEmpty())
            }
            // Each new table is usable exactly as the feature writes it, before the rollback.
            conn.prepare(
                "INSERT INTO global_category_preference (category_id, taxonomy_version, " +
                    "global_category_block_enabled, share_with_partner, consent_version, updated_at) " +
                    "VALUES (3, 1, 1, 1, 2, 100)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO protection_sharing_preference (id, enabled, age_verified, " +
                    "consent_version, updated_at) VALUES (1, 1, 1, 2, 100)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO domain_intel_consent_audit (category_id, action, consent_version, at_utc) " +
                    "VALUES (3, 'shared', 2, 100)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO device_daily_category_event (device_installation_id, category_id, " +
                    "utc_date, taxonomy_version, blocked_count, first_observed_at, last_observed_at, " +
                    "policy_generation, dataset_sequence, app_version, schema_version, upload_state) " +
                    "VALUES ('dev-1', 3, '2026-12-11', 1, 5, 10, 20, 1, 1, '1.1.56', 1, 'PENDING')",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO domain_dataset_activation (id, active_file_name, active_sequence, " +
                    "active_hash, schema_version, highest_accepted_sequence, activated_at_utc, " +
                    "metadata_expires_at_utc, taxonomy_version) " +
                    "VALUES (1, 'dataset_1.db', 1, 'abc', 1, 1, 100, 200, 1)",
            ).use { it.step() }
            conn.prepare("SELECT blocked_count, upload_state FROM device_daily_category_event").use { stmt ->
                assertTrue("the event row round-trips", stmt.step())
                assertEquals(5L, stmt.getLong(0))
                assertEquals("PENDING", stmt.getText(1))
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_35_34.migrate(conn) }

            listOf(
                "global_category_preference", "protection_sharing_preference",
                "domain_intel_consent_audit", "device_daily_category_event",
                "domain_dataset_activation",
            ).forEach { table ->
                assertTrue("$table is dropped on rollback", columnNames(conn, table).isEmpty())
            }
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("domain-intel-tables-test.db")
    }

    /**
     * v37 adds the per-day distinct-site dedupe ledger (owner directive 2026-12-15, website
     * counting). Additive: the legacy request-basis event row survives untouched in both
     * directions, the ledger is usable with PK dedupe, the rollback drops only the ledger.
     */
    @Test
    fun migration36to37AndBack_createsTheCategorySiteLedger_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("category-site-ledger-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }
            conn.prepare(
                "CREATE TABLE device_daily_category_event (device_installation_id TEXT NOT NULL, " +
                    "category_id INTEGER NOT NULL, utc_date TEXT NOT NULL, taxonomy_version INTEGER NOT NULL, " +
                    "blocked_count INTEGER NOT NULL, first_observed_at INTEGER NOT NULL, " +
                    "last_observed_at INTEGER NOT NULL, policy_generation INTEGER NOT NULL, " +
                    "dataset_sequence INTEGER NOT NULL, app_version TEXT NOT NULL, " +
                    "schema_version INTEGER NOT NULL, upload_state TEXT NOT NULL, submitted_at INTEGER, " +
                    "PRIMARY KEY(device_installation_id, category_id, utc_date))",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO device_daily_category_event VALUES " +
                    "('dev-1', 2, '2026-12-14', 1, 518, 10, 20, 1, 2, '1.1.68', 1, 'CLOSED', NULL)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_36_37.migrate(conn) }

            assertEquals(
                listOf(
                    "device_installation_id", "category_id", "utc_date", "site_hash",
                    "first_observed_at",
                ),
                columnNames(conn, "device_daily_category_site"),
            )
            conn.prepare(
                "INSERT INTO device_daily_category_site (device_installation_id, category_id, " +
                    "utc_date, site_hash, first_observed_at) VALUES ('dev-1', 2, '2026-12-15', 'hash-a', 100)",
            ).use { it.step() }
            conn.prepare(
                "INSERT OR IGNORE INTO device_daily_category_site (device_installation_id, " +
                    "category_id, utc_date, site_hash, first_observed_at) " +
                    "VALUES ('dev-1', 2, '2026-12-15', 'hash-a', 200)",
            ).use { it.step() }
            val duplicateRows = conn.prepare("SELECT changes()").use { c -> c.step(); c.getLong(0) }
            assertEquals("duplicate site is ignored by the composite PK", 0L, duplicateRows)
            conn.prepare("SELECT blocked_count FROM device_daily_category_event").use { stmt ->
                assertTrue("legacy request-basis row survives the upgrade", stmt.step())
                assertEquals(518L, stmt.getLong(0))
                assertFalse(stmt.step())
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_37_36.migrate(conn) }

            assertTrue(
                "the ledger is dropped on rollback",
                columnNames(conn, "device_daily_category_site").isEmpty(),
            )
            conn.prepare("SELECT blocked_count FROM device_daily_category_event").use { stmt ->
                assertTrue("event rows survive the rollback", stmt.step())
                assertEquals(518L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("category-site-ledger-test.db")
    }

    /** Owner report 2026-12-23: v38 adds the rule row's sender-ms instant (nullable; older
     *  and legacy-chain rows fall back to the minute). Additive in both directions. */
    @Test
    fun migration37to38AndBack_addsRuleOccurredMs_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("rule-occurred-ms-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }
            conn.prepare(
                "CREATE TABLE partner_rule_change (pair_id TEXT NOT NULL, event_id TEXT NOT NULL, " +
                    "rule_id TEXT NOT NULL, rule_change TEXT NOT NULL, rule_label TEXT, " +
                    "rule_target_type TEXT, rule_item_count INTEGER, rule_batch_label TEXT, " +
                    "rule_schedule TEXT, rule_previous_schedule TEXT, " +
                    "occurred_at_minute INTEGER NOT NULL, received_at_ms INTEGER NOT NULL, " +
                    "expires_at_ms INTEGER NOT NULL, PRIMARY KEY(pair_id, event_id))",
            ).use { it.step() }
            conn.prepare(
                "CREATE INDEX index_partner_rule_change_occurred_at_minute " +
                    "ON partner_rule_change (occurred_at_minute)",
            ).use { it.step() }
            conn.prepare(
                "INSERT INTO partner_rule_change (pair_id, event_id, rule_id, rule_change, " +
                    "occurred_at_minute, received_at_ms, expires_at_ms) " +
                    "VALUES ('pair-1', 'evt-1', 'rule-1', 'DISABLED', 42, 10, 99)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_37_38.migrate(conn) }

            assertTrue(
                "the rule row gains the ms instant",
                "occurred_at_ms" in columnNames(conn, "partner_rule_change"),
            )
            conn.prepare(
                "SELECT occurred_at_minute, (occurred_at_ms IS NULL) FROM partner_rule_change",
            ).use { stmt ->
                assertTrue("the pre-existing row survives", stmt.step())
                assertEquals(42L, stmt.getLong(0))
                assertEquals("old row keeps the minute fallback", 1L, stmt.getLong(1))
                assertFalse(stmt.step())
            }
            conn.prepare("UPDATE partner_rule_change SET occurred_at_ms = 2521234").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_38_37.migrate(conn) }

            assertFalse(
                "the rollback drops the ms instant",
                "occurred_at_ms" in columnNames(conn, "partner_rule_change"),
            )
            conn.prepare(
                "SELECT pair_id, event_id, rule_change, occurred_at_minute, received_at_ms " +
                    "FROM partner_rule_change",
            ).use { stmt ->
                assertTrue("rollback keeps the rule row", stmt.step())
                assertEquals("pair-1", stmt.getText(0))
                assertEquals("evt-1", stmt.getText(1))
                assertEquals("DISABLED", stmt.getText(2))
                assertEquals(42L, stmt.getLong(3))
                assertEquals(10L, stmt.getLong(4))
                assertFalse(stmt.step())
            }
            conn.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'index' " +
                    "AND name = 'index_partner_rule_change_occurred_at_minute'",
            ).use { stmt ->
                assertTrue("the minute index is recreated on rollback", stmt.step())
            }
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("rule-occurred-ms-test.db")
    }

    /** Owner directive 2026-12-30 (ADR #382): v39 adds `partner_browser_alert` — the phone's
     *  record of a browser alert delivered by push. Additive in both directions. */
    @Test
    fun migration38to39AndBack_createsBrowserAlertTable_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("browser-alert-table-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_38_39.migrate(conn) }

            assertEquals(
                listOf("pair_id", "event_id", "kind", "occurred_at_ms", "expires_at_ms"),
                columnNames(conn, "partner_browser_alert"),
            )
            conn.prepare(
                "INSERT INTO partner_browser_alert (pair_id, event_id, kind, occurred_at_ms, " +
                    "expires_at_ms) VALUES ('pair-1', 'evt-1', 'UNINSTALL', 100, 200)",
            ).use { it.step() }
            conn.prepare(
                "INSERT OR IGNORE INTO partner_browser_alert (pair_id, event_id, kind, " +
                    "occurred_at_ms, expires_at_ms) VALUES ('pair-1', 'evt-1', 'UNINSTALL', 300, 400)",
            ).use { it.step() }
            val duplicateRows = conn.prepare("SELECT changes()").use { c -> c.step(); c.getLong(0) }
            assertEquals("redelivery is ignored by the composite PK", 0L, duplicateRows)
            conn.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'index' " +
                    "AND name = 'index_partner_browser_alert_occurred_at_ms'",
            ).use { stmt ->
                assertTrue("the occurred-at index exists", stmt.step())
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_39_38.migrate(conn) }

            assertTrue(
                "the table is dropped on rollback",
                columnNames(conn, "partner_browser_alert").isEmpty(),
            )
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("browser-alert-table-test.db")
    }

    /** Owner directive 2026-12-31 (#220): v40 adds `host` to `partner_browser_alert` for
     *  SITE_BLOCKED rows. Additive in both directions; pre-existing rows keep NULL host. */
    @Test
    fun migration39to40AndBack_addsBrowserAlertHost_andKeepsEveryRow() {
        val scratchPath = context.getDatabasePath("browser-alert-host-test.db").absolutePath
        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare("CREATE TABLE sentinel_table (id INTEGER NOT NULL, PRIMARY KEY(id))").use { it.step() }
            conn.prepare("INSERT INTO sentinel_table (id) VALUES (1)").use { it.step() }
            runBlocking { AppRulesStoreFactory.MIGRATION_38_39.migrate(conn) }
            conn.prepare(
                "INSERT INTO partner_browser_alert (pair_id, event_id, kind, occurred_at_ms, " +
                    "expires_at_ms) VALUES ('pair-1', 'evt-1', 'UNINSTALL', 100, 200)",
            ).use { it.step() }

            runBlocking { AppRulesStoreFactory.MIGRATION_39_40.migrate(conn) }

            assertEquals(
                listOf("pair_id", "event_id", "kind", "occurred_at_ms", "expires_at_ms", "host"),
                columnNames(conn, "partner_browser_alert"),
            )
            conn.prepare(
                "INSERT INTO partner_browser_alert (pair_id, event_id, kind, host, " +
                    "occurred_at_ms, expires_at_ms) VALUES " +
                    "('pair-1', 'evt-2', 'SITE_BLOCKED', 'instagram.com', 300, 400)",
            ).use { it.step() }
            conn.prepare(
                "SELECT kind, host FROM partner_browser_alert ORDER BY occurred_at_ms",
            ).use { stmt ->
                assertTrue(stmt.step())
                assertEquals("UNINSTALL", stmt.getText(0))
                assertTrue("pre-existing rows keep NULL host", stmt.isNull(1))
                assertTrue(stmt.step())
                assertEquals("SITE_BLOCKED", stmt.getText(0))
                assertEquals("instagram.com", stmt.getText(1))
                assertFalse(stmt.step())
            }

            runBlocking { AppRulesStoreFactory.MIGRATION_40_39.migrate(conn) }

            assertEquals(
                listOf("pair_id", "event_id", "kind", "occurred_at_ms", "expires_at_ms"),
                columnNames(conn, "partner_browser_alert"),
            )
            conn.prepare("SELECT COUNT(*) FROM partner_browser_alert").use { stmt ->
                assertTrue(stmt.step())
                assertEquals("both rows survive the rollback", 2L, stmt.getLong(0))
            }
            conn.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'index' " +
                    "AND name = 'index_partner_browser_alert_occurred_at_ms'",
            ).use { stmt ->
                assertTrue("the occurred-at index is recreated on rollback", stmt.step())
            }
            conn.prepare("SELECT id FROM sentinel_table").use { stmt ->
                assertTrue("nothing else is touched on either direction", stmt.step())
                assertEquals(1L, stmt.getLong(0))
                assertFalse(stmt.step())
            }
        }
        context.deleteDatabase("browser-alert-host-test.db")
    }

    private fun columnNames(conn: androidx.sqlite.SQLiteConnection, table: String): List<String> {
        val names = mutableListOf<String>()
        conn.prepare("PRAGMA table_info($table)").use { stmt ->
            while (stmt.step()) names.add(stmt.getText(1))
        }
        return names
    }

    /**
     * §8.10's day-aware seeding, branch by branch, against a hand-built v10 database — the
     * three cases the plan's migration acceptance names (dated-and-current, dated-and-stale,
     * undated → the v10 schema always carries an anchor, so the stale case is represented by
     * both a previous-day anchor and a timezone mismatch), plus the zero-usage case and AD-11's
     * loud failure on unexpected pre-existing schema state.
     *
     * Direct migration invocation is deliberate: routing through `factory.open()` would let
     * MIGRATION_7_8 re-anchor every row to today, making a stale row impossible to construct
     * through the chain at all.
     */
    @Test
    fun migration10to11_seedsOnlyTheCurrentDayScalar_andFailsLoudlyOnPreExistingLedger() {
        val today = LocalDate.now().toString()
        val zone = ZoneId.systemDefault().id
        val scratchPath = context.getDatabasePath("ledger-seed-test.db").absolutePath

        AndroidSQLiteDriver().open(scratchPath).use { conn ->
            conn.prepare(V10_MINIMAL_DDL_TRACKER).use { it.step() }
            conn.prepare(V10_MINIMAL_DDL_PROFILE).use { it.step() }
            conn.prepare("INSERT INTO user_profile (user_id, is_active) VALUES ('p-1', 1)").use { it.step() }
            // (a) current day + current zone → carried.
            insertLegacyTracker(conn, "t-current", "com.today", today, zone, 5_000L, "p-1")
            // (b) previous day → dropped, not treated as today's usage.
            insertLegacyTracker(conn, "t-stale", "com.yesterday", "2020-01-01", zone, 90_000L, "p-1")
            // (c) same day, different zone → dropped (the anchor pair is the day identity).
            insertLegacyTracker(conn, "t-zone", "com.zonemoved", today, "Pacific/Kiritimati", 7_000L, "p-1")
            // (d) zero usage → nothing to carry.
            insertLegacyTracker(conn, "t-zero", "com.none", today, zone, 0L, "p-1")

            runBlocking { AppRulesStoreFactory.MIGRATION_10_11.migrate(conn) }

            val rows = mutableListOf<Triple<String, String, Long>>()
            conn.prepare(
                "SELECT event_id, day_key, credited_ms FROM usage_ledger ORDER BY event_id",
            ).use { stmt ->
                while (stmt.step()) {
                    rows.add(Triple(stmt.getText(0), stmt.getText(1), stmt.getLong(2)))
                }
            }
            assertEquals(
                "only the current-day, current-zone scalar seeds",
                listOf(Triple("migration_seed:com.today", today, 5_000L)),
                rows,
            )

            // AD-11: plain DDL, so a pre-existing usage_ledger fails the migration loudly
            // rather than being silently masked by IF NOT EXISTS.
            var threw = false
            try {
                runBlocking { AppRulesStoreFactory.MIGRATION_10_11.migrate(conn) }
            } catch (e: Exception) {
                threw = true
            }
            assertTrue("re-running must fail on the existing table (AD-11 plain DDL)", threw)
        }
        context.deleteDatabase("ledger-seed-test.db")
    }

    private fun insertLegacyTracker(
        conn: androidx.sqlite.SQLiteConnection,
        trackerId: String,
        packageName: String,
        anchor: String,
        zone: String,
        msUsed: Long,
        profileId: String,
    ) {
        conn.prepare(
            "INSERT INTO daily_usage_tracker (tracker_id, profile_id, package_name, " +
                "local_date_anchor, timezone_id_at_anchor, ms_used_today) " +
                "VALUES (?, ?, ?, ?, ?, ?)",
        ).use { stmt ->
            stmt.bindText(1, trackerId)
            stmt.bindText(2, profileId)
            stmt.bindText(3, packageName)
            stmt.bindText(4, anchor)
            stmt.bindText(5, zone)
            stmt.bindLong(6, msUsed)
            stmt.step()
        }
    }

    /**
     * The ADR #58 guard, applied to this store: a hand-maintained migration list that misses a
     * step leaves installed devices unable to open their DB. Reads the version Room actually
     * creates for a fresh install (SQLite header offset 60) and requires [ALL_MIGRATIONS] to
     * cover every step to it.
     */
    @Test
    fun allMigrations_coverEveryVersionStepToTheDeclaredSchemaVersion() {
        val scratch = "rules-migration-coverage.db"
        context.deleteDatabase(scratch)
        val db = Room.databaseBuilder(context, AppRulesStore::class.java, scratch).build()
        runBlocking { db.restrictionRuleDao().getActiveRules() }
        db.close()
        val declared = RandomAccessFile(context.getDatabasePath(scratch), "r").use {
            it.seek(60) // SQLite header: user_version, 4 bytes big-endian
            it.readInt()
        }
        context.deleteDatabase(scratch)

        val covered = AppRulesStoreFactory.ALL_MIGRATIONS
            .map { it.startVersion to it.endVersion }
            .toSet()
        (1 until declared).forEach { from ->
            assertTrue(
                "no migration registered for v$from → v${from + 1} (declared schema v$declared)",
                (from to from + 1) in covered,
            )
        }
    }

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }

    companion object {
        /** Only the columns MIGRATION_10_11 reads: the tracker's day identity + scalar, and
         *  the active-profile lookup. Kept deliberately minimal so the test fails if the
         *  migration ever starts depending on a column not listed here. */
        private const val V10_MINIMAL_DDL_TRACKER =
            "CREATE TABLE `daily_usage_tracker` (" +
                "`tracker_id` TEXT NOT NULL, `profile_id` TEXT NOT NULL, " +
                "`package_name` TEXT NOT NULL, `local_date_anchor` TEXT NOT NULL, " +
                "`timezone_id_at_anchor` TEXT NOT NULL, `ms_used_today` INTEGER NOT NULL, " +
                "PRIMARY KEY(`tracker_id`))"
        private const val V10_MINIMAL_DDL_PROFILE =
            "CREATE TABLE `user_profile` (`user_id` TEXT NOT NULL, `is_active` INTEGER NOT NULL, " +
                "PRIMARY KEY(`user_id`))"

        /** Verbatim v13 DDL for the journal table + its index (from 13.json), the only objects
         *  the 13↔14 pair touches. */
        private const val V13_DDL_ACTIVITY_OUTBOX =
            "CREATE TABLE IF NOT EXISTS `partner_activity_outbox` (`event_id` TEXT NOT NULL, " +
                "`kind` TEXT NOT NULL, `text` TEXT NOT NULL, `occurred_at_ms` INTEGER NOT NULL, " +
                "`days_free` INTEGER NOT NULL, `relapse_count` INTEGER NOT NULL, " +
                "`milestones_reached` TEXT NOT NULL, `coaching_progress` INTEGER NOT NULL, " +
                "`protocol_version` INTEGER NOT NULL, `schema_version` INTEGER NOT NULL, " +
                "`created_at_ms` INTEGER NOT NULL, PRIMARY KEY(`event_id`))"
        private const val V13_DDL_ACTIVITY_OUTBOX_INDEX =
            "CREATE INDEX IF NOT EXISTS `index_partner_activity_outbox_created_at_ms` " +
                "ON `partner_activity_outbox` (`created_at_ms`)"

        /** Verbatim v15 DDL for the three tables the 15↔16 pair touches (from 15.json). */
        private const val V15_DDL_HABIT_PROGRESS =
            "CREATE TABLE IF NOT EXISTS `habit_progress` (`progress_id` TEXT NOT NULL, " +
                "`profile_id` TEXT NOT NULL, `target_identifier` TEXT NOT NULL, " +
                "`current_clean_days_streak` INTEGER NOT NULL, `total_relapses` INTEGER NOT NULL, " +
                "`access_attempts_count` INTEGER NOT NULL, `habit_duration_years` INTEGER NOT NULL, " +
                "`onboarding_severity_level` TEXT NOT NULL, `last_relapse_timestamp` INTEGER, " +
                "`share_access_attempts` INTEGER NOT NULL, `share_relapses` INTEGER NOT NULL, " +
                "`share_milestones` INTEGER NOT NULL, `share_streak` INTEGER NOT NULL DEFAULT 1, " +
                "`assigned_partnership_id` TEXT, " +
                "`all_time_max_streak_elapsed_ms` INTEGER NOT NULL DEFAULT 0, " +
                "`is_selected` INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(`progress_id`), " +
                "FOREIGN KEY(`profile_id`) REFERENCES `user_profile`(`user_id`) " +
                "ON UPDATE NO ACTION ON DELETE CASCADE )"
        private const val V15_DDL_USER_PROFILE =
            "CREATE TABLE IF NOT EXISTS `user_profile` (`user_id` TEXT NOT NULL, " +
                "`name` TEXT NOT NULL, `email` TEXT NOT NULL, `phone_number` TEXT, " +
                "`date_of_birth` INTEGER NOT NULL, `has_accessibility_permission` INTEGER NOT NULL, " +
                "`has_usage_stats_permission` INTEGER NOT NULL, `has_vpn_permission` INTEGER NOT NULL, " +
                "`has_notification_permission` INTEGER NOT NULL, " +
                "`has_device_admin_permission` INTEGER NOT NULL, `device_public_key` TEXT, " +
                "`recovery_escrow_key` TEXT, `is_active` INTEGER NOT NULL, " +
                "`share_check_ins` INTEGER NOT NULL DEFAULT 1, " +
                "`share_recovery` INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(`user_id`))"
        private const val V15_DDL_ACTIVITY_OUTBOX =
            "CREATE TABLE IF NOT EXISTS `partner_activity_outbox` (`event_id` TEXT NOT NULL, " +
                "`kind` TEXT NOT NULL, `target_pair_id` TEXT, `text` TEXT NOT NULL, " +
                "`occurred_at_ms` INTEGER NOT NULL, `days_free` INTEGER NOT NULL, " +
                "`relapse_count` INTEGER NOT NULL, `milestones_reached` TEXT NOT NULL, " +
                "`habit_label` TEXT, `ended_days` INTEGER, `milestone_day` INTEGER, " +
                "`coaching_progress` INTEGER NOT NULL, `protocol_version` INTEGER NOT NULL, " +
                "`schema_version` INTEGER NOT NULL, `created_at_ms` INTEGER NOT NULL, " +
                "PRIMARY KEY(`event_id`))"

        private val LEGACY_CONSENT_COLUMNS =
            listOf("share_access_attempts", "share_relapses", "share_milestones", "share_streak")

        /** Verbatim v2 schema DDL from Room's generated AppRulesStore_Impl (v3 minus recovery_state). */
        private val V2_DDL = listOf(
            "CREATE TABLE IF NOT EXISTS `user_profile` (`user_id` TEXT NOT NULL, `name` TEXT NOT NULL, `email` TEXT NOT NULL, `phone_number` TEXT, `date_of_birth` INTEGER NOT NULL, `has_accessibility_permission` INTEGER NOT NULL, `has_usage_stats_permission` INTEGER NOT NULL, `has_vpn_permission` INTEGER NOT NULL, `has_notification_permission` INTEGER NOT NULL, `has_device_admin_permission` INTEGER NOT NULL, `device_public_key` TEXT, `recovery_escrow_key` TEXT, `is_active` INTEGER NOT NULL, PRIMARY KEY(`user_id`))",
            "CREATE TABLE IF NOT EXISTS `restriction_rules` (`rule_id` TEXT NOT NULL, `profile_id` TEXT NOT NULL, `blocked_package` TEXT NOT NULL, `target_type` TEXT NOT NULL, `is_always_on` INTEGER NOT NULL, `daily_limit_ms` INTEGER NOT NULL, `time_range_start` INTEGER, `time_range_end` INTEGER, `active_days_of_week` TEXT NOT NULL, `timezone` TEXT NOT NULL DEFAULT 'UTC', `block_expires_at` INTEGER NOT NULL, `severity_level` TEXT NOT NULL, PRIMARY KEY(`rule_id`), FOREIGN KEY(`profile_id`) REFERENCES `user_profile`(`user_id`) ON UPDATE NO ACTION ON DELETE NO ACTION )",
            "CREATE UNIQUE INDEX IF NOT EXISTS `index_restriction_rules_profile_id_blocked_package` ON `restriction_rules` (`profile_id`, `blocked_package`)",
            "CREATE TABLE IF NOT EXISTS `daily_usage_tracker` (`tracker_id` TEXT NOT NULL, `profile_id` TEXT NOT NULL, `package_name` TEXT NOT NULL, `date_epoch` INTEGER NOT NULL, `ms_used_today` INTEGER NOT NULL, PRIMARY KEY(`tracker_id`), FOREIGN KEY(`profile_id`) REFERENCES `user_profile`(`user_id`) ON UPDATE NO ACTION ON DELETE NO ACTION )",
            "CREATE UNIQUE INDEX IF NOT EXISTS `index_daily_usage_tracker_profile_id_package_name_date_epoch` ON `daily_usage_tracker` (`profile_id`, `package_name`, `date_epoch`)",
            "CREATE TABLE IF NOT EXISTS `habit_progress` (`progress_id` TEXT NOT NULL, `profile_id` TEXT NOT NULL, `target_identifier` TEXT NOT NULL, `current_clean_days_streak` INTEGER NOT NULL, `total_relapses` INTEGER NOT NULL, `access_attempts_count` INTEGER NOT NULL, `habit_duration_years` INTEGER NOT NULL, `onboarding_severity_level` TEXT NOT NULL, `last_relapse_timestamp` INTEGER, `share_access_attempts` INTEGER NOT NULL, `share_relapses` INTEGER NOT NULL, `share_milestones` INTEGER NOT NULL, `assigned_partnership_id` TEXT, PRIMARY KEY(`progress_id`), FOREIGN KEY(`profile_id`) REFERENCES `user_profile`(`user_id`) ON UPDATE NO ACTION ON DELETE CASCADE )",
            "CREATE TABLE IF NOT EXISTS `coaching_step` (`step_id` TEXT NOT NULL, `profile_id` TEXT NOT NULL, `step_order` INTEGER NOT NULL, `action_text` TEXT NOT NULL, `associated_trigger_window` TEXT NOT NULL, PRIMARY KEY(`step_id`), FOREIGN KEY(`profile_id`) REFERENCES `user_profile`(`user_id`) ON UPDATE NO ACTION ON DELETE CASCADE )",
            "CREATE TABLE IF NOT EXISTS `policy_version` (`id` INTEGER NOT NULL, `version` INTEGER NOT NULL, PRIMARY KEY(`id`))",
            "CREATE TABLE IF NOT EXISTS `recovery_policy` (`id` INTEGER NOT NULL, `default_friction_seconds` INTEGER NOT NULL, `override_cooldown_seconds` INTEGER NOT NULL, PRIMARY KEY(`id`))",
            // Real v2 databases carry the seeded singleton rows (onCreate / MIGRATION_1_2).
            "INSERT OR IGNORE INTO policy_version (id, version) VALUES (0, 0)",
            "INSERT OR IGNORE INTO recovery_policy (id, default_friction_seconds, override_cooldown_seconds) VALUES (0, 60, 600)",
        )
    }
}
