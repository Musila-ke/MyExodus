package com.example.myexodus.accountability.rulecontrol

import android.app.Application
import android.content.Context
import androidx.room3.Room
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.accountability.delivery.PartnerEventKind
import com.example.myexodus.accountability.delivery.PartnerEventProtocol
import com.example.myexodus.accountability.delivery.PartnerMailboxDocument
import com.example.myexodus.accountability.delivery.PartnerRuleChangePayload
import com.example.myexodus.accountability.enrollment.EnrollmentRecord
import com.example.myexodus.accountability.serialization.RuleChange
import com.example.myexodus.accountability.serialization.RuleIdentity
import com.example.myexodus.accountability.serialization.RuleSchedule
import com.example.myexodus.accountability.serialization.RuleTargetType
import com.example.myexodus.accountability.state.AccountabilityDatabase
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.KeyFailure
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreKeyManager
import com.example.myexodus.data.db.VaultLockedException
import com.example.myexodus.data.db.entity.PartnerEventJournal
import com.example.myexodus.data.db.entity.PartnerRuleChange
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * §13.4 recipient half of the staged rule transport: a delivered signed `RULE_CHANGE_ATTEMPT`
 * projects into exactly the feed row and notification the legacy chain path wrote, redelivery is
 * a no-op, and a closed vault propagates so the mailbox document stays unreceipted until the
 * normal foreground unlock.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PartnerRuleChangeProjectionTest {

    private lateinit var context: Context
    private lateinit var dbName: String
    private lateinit var db: AccountabilityDatabase
    private lateinit var factory: AppRulesStoreFactory
    private lateinit var recovery: RecoveryManager
    private var nowMs = 1_800_000_000_000L
    private val ruleId = UUID.fromString("11111111-2222-4333-8444-555555555555")
    private val notifications = mutableListOf<List<Any?>>()

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        dbName = "test_${System.nanoTime()}.db"
        db = Room.databaseBuilder(context, AccountabilityDatabase::class.java, dbName).build()
        val health = DatabaseHealthStore()
        recovery = RecoveryManager(
            context, FakeKeyManager(), ActivityLogKeyManager(context), RulesStoreKeyManager(context), health,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, health)
    }

    @After
    fun tearDown() {
        db.close()
        context.deleteDatabase(dbName)
        recovery.resetAllData()
    }

    @Test
    fun deliveredRuleChange_becomesTheFeedRow_andNotifiesOnce() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val document = document(eventId = UUID.randomUUID().toString())

        projection().onDelivered(document, payload(RuleChange.ASSIGNED))

        val row = rows("pair-1").single()
        assertEquals(document.eventId, row.eventId)
        assertEquals(ruleId.toString(), row.ruleId)
        assertEquals(RuleChange.ASSIGNED.wire, row.ruleChange)
        assertEquals("Instagram", row.ruleLabel)
        assertEquals(RuleTargetType.APP.wire, row.ruleTargetType)
        assertNull("a thin body stores no schedule", row.ruleScheduleOrNull())
        assertNull(row.rulePreviousScheduleOrNull())
        assertEquals(MINUTE, row.occurredAtMinute)
        assertEquals(nowMs, row.receivedAtMs)
        assertEquals(nowMs + PartnerEventJournal.RETENTION_MILLIS, row.expiresAtMs)
        assertEquals(
            listOf(
                listOf(
                    "pair-1", "Alex", RuleChange.ASSIGNED, IDENTITY, document.eventId,
                    // Owner report 2026-11-23: the post hears the wire's occurrence instant so
                    // a queued change can state when it actually happened.
                    MINUTE * 60_000L,
                ),
            ),
            notifications,
        )
    }

    /** Owner report 2026-12-23: the sender's ms instant rides the mailbox document and is
     *  stored so Rules & blocks can order a rule row against a same-minute attempt; a sender
     *  that stamped another minute (the pre-fix staging pass) is dropped, not trusted. */
    @Test
    fun deliveredDocument_storesTheSendersMsInstant_inTheWireMinuteOnly() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val instant = MINUTE * 60_000L + 12_345L
        projection().onDelivered(
            document(eventId = UUID.randomUUID().toString()).copy(deviceOccurredAtMs = instant),
            payload(RuleChange.ENABLED),
        )
        assertEquals(instant, rows("pair-1").single().occurredAtMs)

        projection().onDelivered(
            document(eventId = UUID.randomUUID().toString())
                .copy(deviceOccurredAtMs = (MINUTE + 2) * 60_000L),
            payload(RuleChange.DISABLED),
        )
        assertNull(
            rows("pair-1").first { it.ruleChange == RuleChange.DISABLED.wire }.occurredAtMs,
        )
    }

    /** OPD #48: an enriched body keeps its schedule snapshots on the feed row, so the
     *  partner surfaces can describe the rule and its before→after. */
    @Test
    fun deliveredSchedules_areStoredOnTheFeedRow() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val after = RuleSchedule(
            alwaysOn = false, days = "1111100", windowStartMinute = 540, windowEndMinute = 1020,
            dailyLimitMs = 2 * 60 * 60_000L, expiresAtMs = 0,
        )
        val before = after.copy(alwaysOn = true, days = "0000011", windowStartMinute = null,
            windowEndMinute = null, dailyLimitMs = 0)

        projection().onDelivered(
            document(eventId = UUID.randomUUID().toString()),
            PartnerRuleChangePayload.encode(ruleId, RuleChange.UPDATED, IDENTITY, MINUTE, after, before),
        )

        val row = rows("pair-1").single()
        assertEquals(after, row.ruleScheduleOrNull())
        assertEquals(before, row.rulePreviousScheduleOrNull())
    }

    @Test
    fun redelivery_isANoOp_andNeverNotifiesTwice() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val document = document(eventId = UUID.randomUUID().toString())
        val payload = payload(RuleChange.DELETED)

        projection().onDelivered(document, payload)
        projection().onDelivered(document, payload)

        assertEquals(1, rows("pair-1").size)
        assertEquals(1, notifications.size)
    }

    /** Owner requirement 2026-12-10: the post-outage backfill restates CURRENT assignments
     *  as history rows — they land in the feed, never in the tray. */
    @Test
    fun historyRow_landsInTheFeed_withoutANotification() = runBlocking {
        db.enrollmentDao().upsert(enrollment())

        projection().onDelivered(
            document(eventId = UUID.randomUUID().toString()),
            PartnerRuleChangePayload.encode(ruleId, RuleChange.ASSIGNED, IDENTITY, MINUTE, history = true),
        )

        assertEquals(1, rows("pair-1").size)
        assertTrue("history never posts", notifications.isEmpty())
    }

    /** The deterministic backfill id can outlive its outbox shell; the rule id — not the
     *  event id — dedupes a restated history row against the story already in the feed. */
    @Test
    fun historyRow_forARuleAlreadyInTheFeed_isSkipped() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        projection().onDelivered(document(eventId = UUID.randomUUID().toString()), payload(RuleChange.ASSIGNED))

        projection().onDelivered(
            document(eventId = UUID.randomUUID().toString()),
            PartnerRuleChangePayload.encode(ruleId, RuleChange.ASSIGNED, IDENTITY, MINUTE, history = true),
        )

        assertEquals("the live row already tells the rule's story", 1, rows("pair-1").size)
        assertEquals(1, notifications.size)
    }

    /** Owner report 2026-12-27: the backfill restatement and its rule's live event share one
     *  mailbox batch (createdAt tie, event-id order), so the restatement can land FIRST. The
     *  live row then supersedes it — one story entry, the live verb. */
    @Test
    fun historyRowDeliveredBeforeItsLiveRow_isSupersededByTheLiveRow() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val backfillId = PartnerEventProtocol.ruleBackfillEventId("pair-1", ruleId.toString())
        projection().onDelivered(
            document(eventId = backfillId),
            PartnerRuleChangePayload.encode(ruleId, RuleChange.ASSIGNED, IDENTITY, MINUTE, history = true),
        )
        assertEquals(1, rows("pair-1").size)

        val live = document(eventId = UUID.randomUUID().toString())
        projection().onDelivered(live, payload(RuleChange.CREATED))

        val row = rows("pair-1").single()
        assertEquals(live.eventId, row.eventId)
        assertEquals(RuleChange.CREATED.wire, row.ruleChange)
        assertEquals(1, notifications.size)
        val diagnostic = DiagnosticsRecorder(context, CrashReporting(context)).entries()
            .single { it.code == "rule_change_history_superseded" }
        assertEquals("CREATED", diagnostic.detail)
    }

    /** Crash window between the live insert and its supersede delete (or a duplicate left by
     *  the pre-fix build): the restatement sits beside the live row, and the mailbox
     *  redelivery — the insert is a PK no-op — still removes it without notifying again. */
    @Test
    fun redeliveredLiveRow_stillSupersedesASurvivingBackfillRow() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val live = document(eventId = UUID.randomUUID().toString())
        projection().onDelivered(live, payload(RuleChange.CREATED))
        assertEquals(1, rows("pair-1").size)

        factory.open()!!.partnerRuleChangeDao().insert(
            PartnerRuleChange(
                pairId = "pair-1",
                eventId = PartnerEventProtocol.ruleBackfillEventId("pair-1", ruleId.toString()),
                ruleId = ruleId.toString(),
                ruleChange = RuleChange.ASSIGNED.wire,
                occurredAtMinute = MINUTE,
                receivedAtMs = nowMs,
                expiresAtMs = nowMs + PartnerEventJournal.RETENTION_MILLIS,
            ),
        )
        assertEquals(2, rows("pair-1").size)

        projection().onDelivered(live, payload(RuleChange.CREATED))

        assertEquals(live.eventId, rows("pair-1").single().eventId)
        assertEquals("the redelivery never re-notifies", 1, notifications.size)
    }

    @Test
    fun otherKinds_andMalformedDocuments_areIgnoredWithoutTouchingTheStore() = runBlocking {
        db.enrollmentDao().upsert(enrollment())
        val locked = projection(vaultAccessAllowed = { false })

        locked.onDelivered(document(kind = PartnerEventKind.BLOCK_ATTEMPT.wire), payload(RuleChange.CREATED))
        locked.onDelivered(document().copy(pairId = null), payload(RuleChange.CREATED))
        locked.onDelivered(document().copy(eventId = null), payload(RuleChange.CREATED))
        locked.onDelivered(document(), byteArrayOf(0x7f))

        assertTrue(rows("pair-1").isEmpty())
        assertTrue(notifications.isEmpty())
    }

    /** Plan §4 line 87 (owner report 2026-11-22, critical): App Lock must never silence the
     *  tray. A locked vault still posts the alert — from background-accessible state — and
     *  only the feed row defers to the post-unlock retry, which must not post again. */
    @Test
    fun closedVault_postsTheAlert_andDefersOnlyTheFeedRow() {
        runBlocking { db.enrollmentDao().upsert(enrollment()) }
        val locked = projection(vaultAccessAllowed = { false })
        val document = document(eventId = UUID.randomUUID().toString())

        assertThrows(VaultLockedException::class.java) {
            runBlocking { locked.onDelivered(document, payload(RuleChange.UPDATED)) }
        }
        assertEquals(
            listOf(
                listOf(
                    "pair-1", "Alex", RuleChange.UPDATED, IDENTITY, document.eventId,
                    MINUTE * 60_000L,
                ),
            ),
            notifications,
        )

        assertThrows(VaultLockedException::class.java) {
            runBlocking {
                locked.onDelivered(document, payload(RuleChange.UPDATED), postNotification = false)
            }
        }
        assertEquals("the deferred retry never re-posts", 1, notifications.size)
    }

    private fun projection(vaultAccessAllowed: () -> Boolean = { true }) = PartnerRuleChangeProjection(
        storeFactory = if (vaultAccessAllowed()) {
            factory
        } else {
            AppRulesStoreFactory(context, recovery, DatabaseHealthStore(), vaultAccessAllowed = vaultAccessAllowed)
        },
        enrollmentDao = db.enrollmentDao(),
        notify = { pairId, partnerName, change, identity, eventKey, occurredAtMs ->
            notifications += listOf(pairId, partnerName, change, identity, eventKey, occurredAtMs)
        },
        diagnostics = DiagnosticsRecorder(context, CrashReporting(context)),
        now = { nowMs },
    )

    private fun document(
        eventId: String? = UUID.randomUUID().toString(),
        kind: String = PartnerEventKind.RULE_CHANGE_ATTEMPT.wire,
    ) = PartnerMailboxDocument(
        messageId = "msg-1",
        eventId = eventId,
        senderInstallationId = "install-partner",
        senderOwnerUid = "partner-uid",
        kind = kind,
        recipientKeyId = "b".repeat(64),
        payload = "ciphertext",
        encoding = "EXISTING_E2EE",
        pairId = "pair-1",
        createdAtMs = nowMs,
    )

    private fun payload(change: RuleChange) =
        PartnerRuleChangePayload.encode(ruleId, change, IDENTITY, MINUTE)

    private fun enrollment() = EnrollmentRecord(
        pairId = "pair-1",
        mySenderKeyId = "a".repeat(64),
        partnerSigningKeyId = "b".repeat(64),
        partnerSigningPubKey = byteArrayOf(1),
        partnerAgreementPubKey = byteArrayOf(1),
        createdAtEpochMillis = 1,
        partnerLabel = "Alex",
    )

    private suspend fun rows(pairId: String) =
        factory.open()!!.partnerRuleChangeDao().recent(pairId, nowMs, 100)

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }

    private companion object {
        const val MINUTE = 29_000_001L
        val IDENTITY = RuleIdentity(label = "Instagram", targetType = RuleTargetType.APP)
    }
}
