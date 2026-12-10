package com.example.myexodus.accountability.sync

import android.app.Application
import android.content.Context
import android.security.keystore.UserNotAuthenticatedException
import androidx.room3.Room
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.account.SessionFence
import com.example.myexodus.account.SessionFingerprint
import com.example.myexodus.accountability.EventCreator
import com.example.myexodus.accountability.crypto.AccountabilitySigner
import com.example.myexodus.accountability.crypto.EventCipher
import com.example.myexodus.accountability.crypto.IdentityEpochStore
import com.example.myexodus.accountability.delivery.PartnerEventKind
import com.example.myexodus.accountability.delivery.PartnerEventRecord
import com.example.myexodus.accountability.delivery.PartnerEventTransport
import com.example.myexodus.accountability.delivery.PartnerRuleChangePayload
import com.example.myexodus.accountability.enrollment.CekDerivation
import com.example.myexodus.accountability.enrollment.EnrollmentRecord
import com.example.myexodus.accountability.serialization.AccountabilityEvent
import com.example.myexodus.accountability.serialization.AccountabilityEventCategory
import com.example.myexodus.accountability.serialization.AccountabilityEventKind
import com.example.myexodus.accountability.serialization.AccountabilityEventWire
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.serialization.MonitoringState
import com.example.myexodus.accountability.serialization.OutboxAgeBucket
import com.example.myexodus.accountability.serialization.RuleChange
import com.example.myexodus.accountability.serialization.RuleIdentity
import com.example.myexodus.accountability.serialization.RuleTargetType
import com.example.myexodus.accountability.serialization.decodePayload
import com.example.myexodus.accountability.serialization.decodeSigned
import com.example.myexodus.accountability.serialization.eventHash
import com.example.myexodus.accountability.state.AccountabilityDatabase
import com.example.myexodus.accountability.state.ChainStateStore
import com.example.myexodus.accountability.state.SessionKeyManager
import com.example.myexodus.blocking.AttemptRecorder
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.KeyFailure
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreKeyManager
import com.example.myexodus.data.db.entity.AttemptLog
import com.example.myexodus.data.db.entity.HabitProgress
import com.example.myexodus.data.db.entity.PairProfileSharing
import com.example.myexodus.data.db.entity.PairStreakSharing
import com.example.myexodus.data.db.entity.PartnerActivityOutbox
import com.example.myexodus.data.db.entity.PartnerEventJournal
import com.example.myexodus.data.db.entity.PartnerPlan
import com.example.myexodus.data.db.entity.RecoverySession
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.UserProfile
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.util.UUID
import java.security.spec.ECGenParameterSpec
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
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
 * Partner sync (§14): recorded attempts become chain events (only while the biometric auth
 * window is warm) and the outbox drains to the partner mailbox. Covers the plan §6 flow end
 * to end with real crypto: blocked → "blocked:<target>" event, override → "override:<target>",
 * cold window defers (never prompts from background), and plan line 278's idempotency —
 * a second run links nothing and creates no duplicate event.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PartnerSyncCoordinatorTest {

    private lateinit var context: Context
    private lateinit var db: AccountabilityDatabase
    private lateinit var store: ChainStateStore
    private lateinit var factory: AppRulesStoreFactory
    private lateinit var recovery: RecoveryManager
    private lateinit var recorder: AttemptRecorder
    private lateinit var coordinator: PartnerSyncCoordinator

    private val cipher = EventCipher()
    private val cekDerivation = CekDerivation()
    private val myAgreement = ecKeyPair()
    private val mySigning = ecKeyPair()
    private val partnerAgreement = ecKeyPair()
    private val partnerSigning = ecKeyPair()
    private val mySenderKeyId = sha256Hex(mySigning.public.encoded)
    private val pairId = "pair-sync-test"

    private val cek = cekDerivation.deriveCek(pairId, myAgreement.private, partnerAgreement.public)

    private var drainCalls = mutableListOf<Triple<String, String, String>>()
    private var pullCalls = mutableListOf<String>()
    private var pullWakeIds = mutableListOf<String?>()
    private var repairCalls = 0
    /** §8.6: the account-scoped recipient mailbox pulls, counted per pass. */
    private var partnerEventPulls = 0
    private var partnerEventsToPull: () -> Int = { 0 }
    private var rejectionChecks = mutableListOf<Pair<String, String>>()
    private var rejectionsToReport = 0
    private val stepOrder = mutableListOf<String>()
    private val reachabilityPrunes = mutableListOf<Set<String>>()

    /** OPD #30: the enrolled set each pass offered to the identity-rotation consumer. */
    private val identityRotations = mutableListOf<Set<String>>()

    /** Step 8: every availability-consent convergence this pass attempted. */
    private val consentCalls = mutableListOf<Pair<String, Boolean>>()

    /** §19.5: the uids each pair resolves to. A test adds a second supported user here; a pair
     *  absent from the map models an unresolvable one (its slice is skipped, the rest run). */
    private val uids = mutableMapOf<String, Pair<String, String>>()

    /** OPD #43: the pair document reports the partner's account deleted. */
    private var partnerTerminated = false

    /** OPD #43: pairs whose account-deleted purge ran, and whether the shred succeeded. */
    private val purgedPairs = mutableListOf<String>()
    private var purgeSucceeds = true

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        uids[pairId] = "me" to "partner"
        db = Room.databaseBuilder(context, AccountabilityDatabase::class.java, "test_${System.nanoTime()}.db")
            .build()
        store = ChainStateStore(db)
        val healthStore = DatabaseHealthStore()
        recovery = RecoveryManager(
            context, FakeKeyManager(), ActivityLogKeyManager(context), RulesStoreKeyManager(context), healthStore,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, healthStore)
        recorder = AttemptRecorder(factory, context)
        coordinator = coordinator(warmSigner())
    }

    @After
    fun tearDown() {
        db.close()
        recovery.resetAllData()
    }

    @Test
    fun unpaired_keepsAttemptsLocalAndCallsNoRemoteStep() = runTest {
        recorder.recordBlocked("r-1", "com.instagram.android")

        val report = coordinator.syncOnce()

        assertEquals(false, report.enrolled)
        assertEquals(0, report.eventsLinked)
        assertEquals("attempt stays local without a pair", 1, pending(pairId).size)
        assertTrue(drainCalls.isEmpty())
        assertTrue(pullCalls.isEmpty())
        assertEquals(0, repairCalls)
    }

    /** OPD #43: a partner who deletes their account terminates the pair server-side. The
     *  deletion request the mailbox cannot carry (the E2EE keys died with the account) is the
     *  pair document's termination reason — the pass must erase this device's copy and touch
     *  no remote step the terminated pair would refuse. */
    @Test
    fun partnerTerminated_purgesLocallyWithoutRemoteSteps() = runTest {
        enroll()
        partnerTerminated = true

        val report = coordinator.syncOnce()

        assertEquals(listOf(pairId), purgedPairs)
        assertTrue("the ended card must repaint", report.unpairAdvanced)
        assertTrue(drainCalls.isEmpty())
        assertTrue(pullCalls.isEmpty())
        assertEquals(0, repairCalls)
        assertEquals(0, report.eventsLinked)
        assertTrue(consentCalls.isEmpty())
        assertTrue(rejectionChecks.isEmpty())
    }

    @Test
    fun partnerTerminated_failedPurge_reportsNoAdvance() = runTest {
        enroll()
        partnerTerminated = true
        purgeSucceeds = false

        val report = coordinator.syncOnce()

        assertEquals(listOf(pairId), purgedPairs)
        assertFalse("a failed shred must not repaint onto the ended card", report.unpairAdvanced)
        assertTrue(drainCalls.isEmpty())
    }

    /** Owner report 2026-11-08: after the purge the Home card still showed the deleted
     *  partner's pinned message. The pre-loop sweep saw the pair as enrolled; the purge must
     *  prune the pair's content rows itself, not leave them for the next pass. */
    @Test
    fun partnerTerminated_prunesThePairsActivityInTheSamePass() = runTest {
        enroll()
        val store = factory.open()!!
        store.partnerActivityDao().pinMessage(pairId, "Composer leg 2026-11-05.", ENROLLMENT_AT + 1)
        assertNotNull(store.partnerActivityDao().projection(pairId))
        partnerTerminated = true

        coordinator.syncOnce()

        assertNull(
            "the Home pinned card must not outlive the purge",
            store.partnerActivityDao().projection(pairId),
        )
    }

    /** Owner report 2026-11-02: the attempt event carries the sender-resolved app label, so a
     *  receiver without the app installed names it instead of showing the raw package id. */
    @Test
    fun blockedAttempt_carriesTheSenderResolvedAppLabel() = runTest {
        coordinator = coordinator(
            warmSigner(),
            resolveRuleLabel = { _, target -> if (target == "com.instagram.android") "Instagram" else target },
        )
        enroll()
        seedConsent(shareCheckins = true)
        recorder.recordBlocked("r-1", "com.instagram.android")

        coordinator.syncOnce()

        val payload = decodePayload(
            cipher.decrypt(cek, 1L, decodeSigned(store.chainFor(pairId).single().envelope).unsigned.ciphertext),
        )
        assertEquals("blocked:com.instagram.android", payload.text)
        assertEquals("Instagram", payload.appLabel)
    }

    @Test
    fun blockedAttempt_warmWindow_becomesLinkedDrainedEvent() = runTest {
        enroll()
        seedConsent(shareCheckins = true)
        recorder.recordBlocked("r-1", "com.instagram.android")

        val report = coordinator.syncOnce()

        assertEquals(true, report.enrolled)
        assertEquals(1, report.eventsLinked)
        assertEquals(
            "linked attempt carries the chain sequence for this pair",
            1L,
            linkSequence(recent().single().id, pairId),
        )
        assertEquals(true, report.drained)
        assertEquals(2, report.drainedCount)
        assertEquals(3, report.pulledCount)
        assertEquals(1, repairCalls)
        assertEquals(2, report.repairRequestsCreated)

        val signed = decodeSigned(store.chainFor(pairId).single().envelope)
        assertTrue("partner can verify the event", signer.verify(mySigning.public, eventHash(signed.unsigned), signed.signature))
        val payload = decodePayload(cipher.decrypt(cek, signed.unsigned.sequence, signed.unsigned.ciphertext))
        assertEquals("blocked:com.instagram.android", payload.text)

        val (pId, authorUid, partnerUid) = drainCalls.single()
        assertEquals(pairId, pId)
        assertEquals("me", authorUid)
        assertEquals("partner", partnerUid)
        assertEquals(listOf(pairId), pullCalls)
    }

    @Test
    fun recipientMailboxPull_ridesTheReportOncePerEnrolledPass() = runTest {
        enroll()
        partnerEventsToPull = { 4 }

        val report = coordinator.syncOnce()

        assertEquals(1, partnerEventPulls)
        assertEquals(4, report.recipientEventsPulled)
    }

    @Test
    fun recipientMailboxPull_failureIsContainedToTheReport() = runTest {
        enroll()
        partnerEventsToPull = { error("firestore down") }

        val report = coordinator.syncOnce()

        assertEquals(true, report.enrolled)
        assertEquals("a failed pull reads as zero delivered, never a failed pass", 0, report.recipientEventsPulled)
        assertTrue(drainCalls.isNotEmpty())
    }

    @Test
    fun recipientMailboxPull_doesNotRunWithoutAnEnrollment() = runTest {
        val report = coordinator.syncOnce()

        assertEquals(false, report.enrolled)
        assertEquals(0, partnerEventPulls)
    }

    @Test
    fun overrideAttempt_producesOverridePayload() = runTest {
        enroll()
        seedConsent(shareCheckins = true)
        // Legacy override rows still render and sync (owner ruling 2026-11-08 removed the
        // in-app override; the outcome remains for data written before the removal).
        factory.open()!!.attemptLogDao().insert(
            AttemptLog(
                occurredAtEpochMillis = System.currentTimeMillis(),
                ruleId = "r-1",
                blockedTarget = "com.instagram.android",
                outcome = AttemptLog.OUTCOME_OVERRIDE,
            ),
        )

        coordinator.syncOnce()

        val payload = decodePayload(
            cipher.decrypt(cek, 1L, decodeSigned(store.chainFor(pairId).single().envelope).unsigned.ciphertext),
        )
        assertEquals("override:com.instagram.android", payload.text)
    }

    @Test
    fun coldWindow_defersEventCreationButStillDrains() = runTest {
        enroll()
        // Consented queue on purpose: without it the attempt is filtered by the consent gate
        // before signing is ever attempted, and the test would pass without exercising the
        // cold window at all (the 2026-10-23 rig found exactly that shape of false green).
        seedConsent(shareCheckins = true)
        recorder.recordBlocked("r-1", "com.a")
        coordinator = coordinator(coldSigner())

        val report = coordinator.syncOnce()

        assertEquals(0, report.eventsLinked)
        assertEquals("cold window: attempt stays pending, delivered next run", 1, pending(pairId).size)
        assertTrue("drain is independent of the signing window", report.drained)
        assertEquals(3, report.pulledCount)
        // ADR #216: the caller must be able to tell "nothing to send" from "stopped at the
        // signing gate" — before this flag the report was indistinguishable and every caller
        // read the queue as drained (rig-proven zero Activity, 2026-10-23).
        assertTrue("the stop reason rides the report", report.signingBlocked)
    }

    @Test
    fun warmWindow_reportsNoSigningBlock() = runTest {
        enroll()
        seedConsent(shareCheckins = true)
        recorder.recordBlocked("r-1", "com.a")

        val report = coordinator.syncOnce()

        assertEquals(1, report.eventsLinked)
        assertFalse(report.signingBlocked)
    }

    @Test
    fun secondRun_createsNoDuplicateEvent() = runTest {
        enroll()
        seedConsent(shareCheckins = true)
        recorder.recordBlocked("r-1", "com.a")
        val first = coordinator.syncOnce()
        assertEquals(1, first.eventsLinked)

        val second = coordinator.syncOnce()

        assertEquals(0, second.eventsLinked)
        assertEquals("one event, one delivery — idempotent retry (plan §278)", 1, store.chainFor(pairId).size)
        assertEquals(2, drainCalls.size)
    }

    @Test
    fun drainFailure_doesNotSkipPullOrRepair() = runTest {
        enroll()
        coordinator = coordinator(warmSigner(), drain = MailboxOutboxDrainer.DrainResult.Failed("network down"))

        val report = coordinator.syncOnce()

        assertEquals(false, report.drained)
        assertEquals("pull still ran", 3, report.pulledCount)
        assertEquals(1, repairCalls)
    }

    /** Owner-observed 2026-10-01: the responder's page kept showing the erased pair after a
     *  deletion request shredded it — the pass pulled nothing, so the repaint tick never
     *  fired. The pull's deletionRequested flag must ride the report as unpairAdvanced. */
    @Test
    fun deletionRequestPull_reportsUnpairAdvanced_withZeroPulled() = runTest {
        enroll()
        coordinator = coordinator(
            warmSigner(),
            pullResult = FirestoreMailboxReceiver.PullResult(deletionRequested = true),
        )

        val report = coordinator.syncOnce()

        assertEquals("deletion wake path appends nothing by design", 0, report.pulledCount)
        assertTrue("the shred is progress the UI must repaint on", report.unpairAdvanced)
    }

    /** A post-shred device has no enrollment — the pass early-returns — yet its unpair still
     *  needs network work (redelivery, ack, timeout), so resumeUnpairs runs there and its
     *  change report must survive the early return. */
    @Test
    fun postShredDevice_resumeUnpairsRunsBeforeEarlyReturn_andItsChangeCarries() = runTest {
        var resumed = 0
        coordinator = coordinator(warmSigner(), resumeUnpairs = { resumed++; true })

        val report = coordinator.syncOnce()

        assertEquals(false, report.enrolled)
        assertEquals(1, resumed)
        assertTrue(report.unpairAdvanced)
    }

    /** §8 Step 18: the relay-rejection read-back runs before the drain — this pass's own
     *  writes are not yet SENT, so they can never be checked against a relay that has not
     *  run — and its finding rides the report. */
    @Test
    fun rejectionCheck_runsBeforeTheDrain_andItsFindingRidesTheReport() = runTest {
        enroll()
        rejectionsToReport = 2

        val report = coordinator.syncOnce()

        assertEquals(listOf(pairId to "partner"), rejectionChecks)
        assertEquals(2, report.rejectionsFound)
        assertEquals("rejection check precedes the drain", listOf("rejection", "drain"), stepOrder)
        assertEquals("rejections do not disturb the drain", true, report.drained)
    }

    /** §6 step 3 expedited path: the wake's messageId rides the work input into the pull, so
     *  the out-of-order arrival is handled before the watermark query could miss it. */
    @Test
    fun wakeMessageId_isForwardedToThePull() = runTest {
        enroll()

        coordinator.syncOnce("m-42")
        coordinator.syncOnce()

        assertEquals(listOf<String?>("m-42", null), pullWakeIds)
    }

    /** ADR #304: recovery sessions are private. A finished technique session stays local even
     *  with the old recovery consent on — nothing reaches the chain. */
    @Test
    fun recoverySession_isNeverShared_evenWithRecoveryConsentOn() = runTest {
        enroll()
        seedConsent(shareRecovery = true)
        insertSession()

        val report = coordinator.syncOnce()

        assertEquals(0, report.eventsLinked)
        assertTrue("session never becomes a chain event", store.chainFor(pairId).isEmpty())
    }

    /** Unpaired case: no pair, no remote step. */
    @Test
    fun unpaired_recoverySessionStaysLocalAndCallsNoRemoteStep() = runTest {
        insertSession()

        val report = coordinator.syncOnce()

        assertEquals(false, report.enrolled)
        assertEquals(0, report.eventsLinked)
        assertTrue(drainCalls.isEmpty())
    }

    /** A log-only episode (Req 10 — no technique practised) is born terminal and must never
     *  reach the partner, even from an enrolled device with a warm window. */
    @Test
    fun logOnlySession_isNeverMirrored() = runTest {
        enroll()
        insertSession(technique = RecoverySession.TECHNIQUE_NONE)

        val report = coordinator.syncOnce()

        assertEquals(0, report.eventsLinked)
        assertTrue("no chain event for a technique-less log", store.chainFor(pairId).isEmpty())
    }

    /**
     * §19.5 item 2 at the sync layer: every remote step runs once per enrollment, carrying that
     * enrollment's pairId and its own resolved partner. A second supported user is not skipped
     * because a first exists, and the per-pair counts add up on the report.
     */
    @Test
    fun multiPair_everyRemoteStepRunsPerPair_withItsOwnUids() = runTest {
        val secondPair = "pair-second"
        val secondPartnerSigning = ecKeyPair()
        val secondPartnerAgreement = ecKeyPair()
        enroll()
        enroll(secondPair, partnerSigningKey = secondPartnerSigning.public, partnerAgreementKey = secondPartnerAgreement.public)
        uids[secondPair] = "me" to "partner-two"

        val report = coordinator.syncOnce()

        assertEquals(true, report.enrolled)
        assertEquals("every enrollment resolved", true, report.uidsResolved)
        assertEquals(setOf(pairId, secondPair), drainCalls.map { it.first }.toSet())
        assertEquals(
            setOf(
                Triple(pairId, "me", "partner"),
                Triple(secondPair, "me", "partner-two"),
            ),
            drainCalls.toSet(),
        )
        assertEquals(setOf(pairId, secondPair), pullCalls.toSet())
        assertEquals("account-scoped, so once per pass — not once per pair", 1, partnerEventPulls)
        assertEquals(setOf(pairId to "partner", secondPair to "partner-two"), rejectionChecks.toSet())
        assertEquals("repair pass ran for both", 2, repairCalls)
        assertEquals(2 * 2, report.drainedCount)
        assertEquals(2 * 3, report.pulledCount)
        assertEquals(2 * 2, report.repairRequestsCreated)
    }

    /**
     * ADR #111 (was defect #52): with N enrollments, ONE recorded attempt must mirror to EVERY
     * pair — the pre-v12 single-valued `event_sequence` let the first pair's pass claim the row
     * and every later pair found nothing pending. Each pair's own chain receives its own copy
     * (own sequence, own ciphertext the pair can decrypt), and the second run links nothing
     * (per-pair exactly-once). ADR #304: a recovery session in the same store stays local for
     * every pair.
     */
    @Test
    fun multiPair_oneActivityRow_mirrorsToEveryPair_exactlyOnce() = runTest {
        val secondPair = "pair-second"
        val secondPartnerSigning = ecKeyPair()
        val secondPartnerAgreement = ecKeyPair()
        val secondCek = cekDerivation.deriveCek(secondPair, myAgreement.private, secondPartnerAgreement.public)
        enroll()
        enroll(secondPair, partnerSigningKey = secondPartnerSigning.public, partnerAgreementKey = secondPartnerAgreement.public)
        uids[secondPair] = "me" to "partner-two"
        seedConsent(pairId, shareCheckins = true, shareRecovery = true)
        seedConsent(secondPair, shareCheckins = true, shareRecovery = true)
        recorder.recordBlocked("r-1", "com.instagram.android")
        insertSession()

        val report = coordinator.syncOnce()

        assertEquals("the attempt, once per pair; the session stays local", 2, report.eventsLinked)
        val attemptId = recent().single().id
        for (pId in listOf(pairId, secondPair)) {
            assertEquals("chain of $pId holds only the attempt", 1, store.chainFor(pId).size)
            assertEquals(1L, linkSequence(attemptId, pId))
            assertTrue("nothing left pending for $pId", pending(pId).isEmpty())
        }
        assertEquals(
            "the second pair decrypts the same activity text",
            "blocked:com.instagram.android",
            decodePayload(
                cipher.decrypt(
                    secondCek,
                    1L,
                    decodeSigned(store.chainFor(secondPair).first().envelope).unsigned.ciphertext,
                ),
            ).text,
        )

        val second = coordinator.syncOnce()

        assertEquals("per-pair exactly-once", 0, second.eventsLinked)
        assertEquals(1, store.chainFor(pairId).size)
        assertEquals(1, store.chainFor(secondPair).size)
    }

    /** An unresolvable second pair degrades to "that slice was skipped" — the first pair's
     *  pass still completes, and the report says the resolution was partial. */
    @Test
    fun multiPair_anUnresolvablePairIsSkipped_neverBlockingTheRest() = runTest {
        val secondPair = "pair-second"
        enroll()
        enroll(secondPair, partnerSigningKey = ecKeyPair().public, partnerAgreementKey = ecKeyPair().public)
        // No uids entry for secondPair: resolving it fails, as it would offline/deleted.

        val report = coordinator.syncOnce()

        assertEquals("partial resolution is reported, not hidden", false, report.uidsResolved)
        assertEquals(listOf(pairId), pullCalls)
        assertEquals(listOf(pairId), drainCalls.map { it.first })
    }

    /** Per-pair isolation covers THROWN failures too (e.g. an SQLite error under disk
     *  pressure): the throwing pair's slice is skipped, the healthy pair still drains and
     *  pulls, and syncOnce returns normally rather than aborting the pass. */
    @Test
    fun onePairsSliceThrowing_isContained_theRestStillRun() = runTest {
        val secondPair = "pair-second"
        enroll()
        enroll(secondPair, partnerSigningKey = ecKeyPair().public, partnerAgreementKey = ecKeyPair().public)
        uids[secondPair] = "me" to "partner-two"
        coordinator = coordinator(warmSigner(), drainThrowsFor = pairId)

        val report = coordinator.syncOnce()

        assertEquals("the throwing pair's slice is skipped", listOf(secondPair), drainCalls.map { it.first })
        assertEquals("the healthy pair still drained and pulled", listOf(secondPair), pullCalls)
        assertEquals("a partial pass is reported, not hidden", false, report.uidsResolved)
    }

    /**
     * Appendix A.2/A.3: a journal row becomes one `TYPE_*` activity event per pair — the wire
     * body carries the kind, the version pair, and the whole `stateAfter` snapshot, and the row
     * is left pending for a pair whose pass ran under a cold window (the row is per-pair, so a
     * delivered pair never hides it from an undelivered one).
     */
    @Test
    fun activityJournal_warmWindow_becomesLinkedActivityEvent_perPair() = runTest {
        val secondPair = "pair-second"
        val secondPartnerSigning = ecKeyPair()
        val secondPartnerAgreement = ecKeyPair()
        val secondCek = cekDerivation.deriveCek(secondPair, myAgreement.private, secondPartnerAgreement.public)
        enroll()
        enroll(secondPair, partnerSigningKey = secondPartnerSigning.public, partnerAgreementKey = secondPartnerAgreement.public)
        uids[secondPair] = "me" to "partner-two"
        seedConsent(pairId, shareStreak = true, shareMilestones = true)
        seedConsent(secondPair, shareStreak = true, shareMilestones = true)
        insertActivity(
            eventId = "ev-1", kind = EventPayload.TYPE_MILESTONE_REACHED, daysFree = 30,
            milestones = "7,30", habitProgressId = TEST_HABIT_ID,
        )

        val report = coordinator.syncOnce()

        assertEquals("one row, one event per pair", 2, report.eventsLinked)
        val dao = factory.open()!!.partnerActivityDao()
        for ((pId, cekForPair) in listOf(pairId to cek, secondPair to secondCek)) {
            assertEquals(1L, dao.linkSequence("ev-1", pId))
            assertTrue("pending for $pId is drained", dao.pendingForPair(pId, sinceMs = 0L, limit = 10).isEmpty())
            val payload = decodePayload(
                cipher.decrypt(cekForPair, 1L, decodeSigned(store.chainFor(pId).single().envelope).unsigned.ciphertext),
            )
            assertEquals(EventPayload.TYPE_MILESTONE_REACHED, payload.type)
            assertEquals(EventPayload.ACTIVITY_PROTOCOL_VERSION, payload.protocolVersion)
            assertEquals(EventPayload.ACTIVITY_SCHEMA_VERSION, payload.schemaVersion)
            assertEquals(30, payload.stateAfter!!.daysFree)
            assertEquals(listOf(7, 30), payload.stateAfter!!.milestonesReached)
        }

        val second = coordinator.syncOnce()
        assertEquals("per-pair exactly-once", 0, second.eventsLinked)
    }

    /** §10.6: the motivational body rides `text` verbatim — the receiving projection is what
     *  bound-checks and pins it (never the emitter's job to trim). */
    @Test
    fun motivationalMessage_carriesItsBodyOnTheWire() = runTest {
        enroll()
        // The v16 message branch needs this pair to hold a visible habit (share_streak row +
        // a real habit row) — the re-anchor source when the row itself carries no anchor.
        seedConsent(shareStreak = true)
        insertActivity(eventId = "ev-msg", kind = EventPayload.TYPE_MOTIVATIONAL_MESSAGE, text = "Proud of you.")

        coordinator.syncOnce()

        val payload = decodePayload(
            cipher.decrypt(cek, 1L, decodeSigned(store.chainFor(pairId).single().envelope).unsigned.ciphertext),
        )
        assertEquals(EventPayload.TYPE_MOTIVATIONAL_MESSAGE, payload.type)
        assertEquals("Proud of you.", payload.text)
    }

    /** ADR #285: a pure supervisor — nothing shared — still messages their user. With no
     *  visible habit there is no truthful snapshot, so the message ships text-only with its
     *  send time on its own key, and the row is delivered, never dropped as undeliverable. */
    @Test
    fun motivationalMessage_withNothingShared_shipsSnapshotless() = runTest {
        enroll()
        val sentAt = System.currentTimeMillis()
        insertActivity(
            eventId = "ev-msg-bare", kind = EventPayload.TYPE_MOTIVATIONAL_MESSAGE,
            text = "I'm still here.", occurredAtMs = sentAt,
        )

        val report = coordinator.syncOnce()

        assertEquals(1, report.eventsLinked)
        assertNotNull(factory.open()!!.partnerActivityDao().linkSequence("ev-msg-bare", pairId))
        val payload = decodePayload(
            cipher.decrypt(cek, 1L, decodeSigned(store.chainFor(pairId).single().envelope).unsigned.ciphertext),
        )
        assertEquals(EventPayload.TYPE_MOTIVATIONAL_MESSAGE, payload.type)
        assertEquals("I'm still here.", payload.text)
        assertNull("nothing was shared, so no snapshot travels", payload.stateAfter)
        assertEquals(sentAt, payload.messageAtMs)
    }

    /** Mirrors the attempt/session behaviour: a cold window stops the pass, and the row is still
     *  pending for the next warm run (never dropped, never double-delivered). */
    @Test
    fun activityJournal_coldWindow_leavesTheRowPending() = runTest {
        enroll()
        seedConsent(shareStreak = true)
        coordinator = coordinator(coldSigner())
        insertActivity(
            eventId = "ev-cold", kind = EventPayload.TYPE_STREAK_UPDATED,
            habitProgressId = TEST_HABIT_ID,
        )

        val report = coordinator.syncOnce()

        assertEquals(0, report.eventsLinked)
        assertEquals(1, factory.open()!!.partnerActivityDao().pendingForPair(pairId, sinceMs = 0L, limit = 10).size)
        assertNull(factory.open()!!.partnerActivityDao().linkSequence("ev-cold", pairId))
        assertTrue("activity rows stopped at the gate report the block (ADR #216)", report.signingBlocked)
    }

    /**
     * Owner ruling 2026-09-29 (backlog boundary): a pair's fan-out starts at its enrollment
     * time, so a newcomer is never handed the pairing's pre-history — and the bound holds on
     * every queue, not just the journal. Rows stamped at the pairing moment itself are part of
     * the newly paired world (the bound is inclusive), and the excluded rows stay pending
     * locally: bounded, not lost.
     *
     * Times are relative to *now*, not the fixture constant: a backdated row would fall outside
     * the 30-day retention window and the sweep would delete it before reconcile ever ran, which
     * would make this pass for the wrong reason.
     */
    @Test
    fun reconcile_boundsEveryQueueToThePairingMoment() = runTest {
        val pairedAt = System.currentTimeMillis()
        enroll(enrolledAt = pairedAt)
        seedConsent(shareStreak = true, shareCheckins = true, shareRecovery = true)
        val store = factory.open()!!
        val attempts = store.attemptLogDao()
        val beforeAttempt = attempts.insert(attemptAt(pairedAt - 1_000L))
        val atAttempt = attempts.insert(attemptAt(pairedAt))
        insertActivity(
            eventId = "ev-before", kind = EventPayload.TYPE_STREAK_UPDATED,
            occurredAtMs = pairedAt - 1_000L, createdAtMs = pairedAt - 1_000L,
            habitProgressId = TEST_HABIT_ID,
        )
        insertActivity(
            eventId = "ev-at", kind = EventPayload.TYPE_STREAK_UPDATED,
            occurredAtMs = pairedAt, createdAtMs = pairedAt,
            habitProgressId = TEST_HABIT_ID,
        )
        // ADR #304: sessions are inserted on both sides of the pairing moment and still
        // contribute nothing — the bound is exercised by the attempt and journal queues.
        insertSession(id = "s-before", startedAt = pairedAt - 1_000L)
        insertSession(id = "s-at", startedAt = pairedAt)

        val report = coordinator.syncOnce()

        assertEquals("exactly the two at-or-after rows are delivered", 2, report.eventsLinked)
        assertNull("pre-pairing attempt is never turned into a chain event", linkSequence(beforeAttempt, pairId))
        assertNotNull("paired-moment attempt is delivered", linkSequence(atAttempt, pairId))
        assertNull(store.partnerActivityDao().linkSequence("ev-before", pairId))
        assertNotNull(store.partnerActivityDao().linkSequence("ev-at", pairId))
        assertEquals(
            "the excluded rows stay pending locally — bounded, never dropped",
            listOf("ev-before"),
            store.partnerActivityDao().pendingForPair(pairId, sinceMs = 0L, limit = 10).map { it.eventId },
        )
    }

    /** Owner requirement 2026-12-10: rules already assigned when the recipient-key outage
     *  killed delivery are restated from the rules store as history rows — feed content, no
     *  tray alert — under one deterministic id, so every later pass is an outbox shell hit. */
    @Test
    fun reconcile_backfillsAssignedRules_asHistoryRows_withAStableId() = runTest {
        enroll()
        seedConsent()
        val ruleId = "0f0e0d0c-0b0a-4908-8706-050403020100"
        factory.open()!!.restrictionRuleDao().insert(rule(ruleId, "com.instagram.android"))
        val staged = mutableListOf<PartnerEventRecord>()
        coordinator = coordinator(
            signer,
            stageEvent = { record -> staged += record; PartnerEventTransport.SIGNED },
        )

        coordinator.syncOnce()
        coordinator.syncOnce()

        val backfill = staged.filter { it.kind == PartnerEventKind.RULE_CHANGE_ATTEMPT }
        assertEquals("both passes stage the record", 2, backfill.size)
        assertEquals("the id is deterministic, so the shell dedupes", backfill[0].eventId, backfill[1].eventId)
        val decoded = PartnerRuleChangePayload.decodeOrNull(backfill[0].sensitivePayload!!)!!
        assertEquals(UUID.fromString(ruleId), decoded.ruleId)
        assertEquals(RuleChange.ASSIGNED, decoded.change)
        assertTrue("a restated row never reaches the tray", decoded.history)
        assertEquals(RuleTargetType.APP, decoded.identity.targetType)
        assertEquals(pairId, backfill[0].recipientPairId)
    }

    @Test
    fun reconcile_backfillsABatch_asOneRowWithItsItemCount() = runTest {
        enroll()
        seedConsent()
        val batchId = UUID.randomUUID().toString()
        val dao = factory.open()!!.restrictionRuleDao()
        for (pkg in listOf("com.instagram.android", "com.zhiliaoapp.musically")) {
            dao.insert(rule(UUID.randomUUID().toString(), pkg, batchId = batchId, batchName = "Social media"))
        }
        val staged = mutableListOf<PartnerEventRecord>()
        coordinator = coordinator(
            signer,
            stageEvent = { record -> staged += record; PartnerEventTransport.SIGNED },
        )

        coordinator.syncOnce()

        val decoded = PartnerRuleChangePayload.decodeOrNull(
            staged.single { it.kind == PartnerEventKind.RULE_CHANGE_ATTEMPT }.sensitivePayload!!,
        )!!
        assertEquals(UUID.fromString(batchId), decoded.ruleId)
        assertEquals(RuleTargetType.BATCH, decoded.identity.targetType)
        assertEquals(2L, decoded.identity.itemCount)
        assertEquals("Social media", decoded.identity.label)
    }

    private fun rule(
        ruleId: String,
        blockedPackage: String,
        batchId: String? = null,
        batchName: String? = null,
    ) = RestrictionRule(
        ruleId = ruleId,
        profileId = TEST_PROFILE_ID,
        blockedPackage = blockedPackage,
        targetType = "APP",
        isAlwaysOn = false,
        dailyLimitMs = 0,
        timeRangeStart = null,
        timeRangeEnd = null,
        activeDaysOfWeek = "1111111",
        blockExpiresAt = 0,
        severityLevel = "HIGH",
        assignedPairId = pairId,
        batchId = batchId,
        batchName = batchName,
    )

    /** §19.5: with no enrollment there is no partner to carry the row to — it stays local and
     *  the pass calls no remote step (the unpaired-device contract). */
    @Test
    fun activityJournal_unpaired_staysLocal() = runTest {
        insertActivity(eventId = "ev-solo", kind = EventPayload.TYPE_STREAK_UPDATED)

        val report = coordinator.syncOnce()

        assertEquals(false, report.enrolled)
        assertEquals(0, report.eventsLinked)
        assertNull(factory.open()!!.partnerActivityDao().linkSequence("ev-solo", pairId))
    }

    /**
     * Appendix A.3 retention: rows past the 30-day mailbox bound are swept (a state snapshot
     * that old is superseded by any newer event), rows inside it survive, and the sweep runs
     * even on the unpaired device — after the last unpair there is no enrollment left, which is
     * exactly when the gone pair's projection/link state must still be pruned.
     */
    @Test
    fun sweep_prunesExpiredRows_andOrphanedPairState_keepingTheLivePair() = runTest {
        enroll()
        // Probing pair: enrolled (so its v16 consent row survives the orphan prune) with a
        // pairing moment after both rows (so reconcile's pairing bound consumes neither) —
        // the probe then reads the journal's own state, which is what this test is about.
        enroll("pair-probe", enrolledAt = System.currentTimeMillis() + 60_000L)
        seedConsent("pair-probe", shareStreak = true)
        val dao = factory.open()!!.partnerActivityDao()
        val now = System.currentTimeMillis()
        insertActivity(
            eventId = "ev-old", kind = EventPayload.TYPE_STREAK_UPDATED,
            createdAtMs = now - 31L * 24 * 60 * 60 * 1000, habitProgressId = TEST_HABIT_ID,
        )
        insertActivity(
            eventId = "ev-fresh", kind = EventPayload.TYPE_STREAK_UPDATED,
            createdAtMs = now, habitProgressId = TEST_HABIT_ID,
        )
        dao.linkEvent("ev-old", "pair-gone", 1L)
        dao.applyStateAfter("pair-gone", 5, 0, "", 0, now, 1L)
        dao.linkEvent("ev-fresh", pairId, 1L)
        dao.applyStateAfter(pairId, 7, 0, "7", 0, now, 1L)

        coordinator.syncOnce()

        assertEquals(
            "expired row swept, fresh row survives",
            listOf("ev-fresh"),
            dao.pendingForPair("pair-probe", sinceMs = 0L, limit = 10).map { it.eventId },
        )
        assertEquals("live pair's card kept", 7, dao.projection(pairId)!!.daysFree)
        assertNull("orphan link pruned", dao.linkSequence("ev-old", "pair-gone"))
        assertNull("orphan projection pruned", dao.projection("pair-gone"))
    }

    /**
     * Device-proven 2026-10-22 (rig): the milestone row became THREE chain events because
     * several triggers (worker, wake, foreground, activity signal) ran reconcile from the same
     * pre-link snapshot. Passes are now serialized, so the second pass reads post-link.
     */
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun overlappingPasses_serialize_soTheSameRowIsNeverSignedTwice() = runTest {
        enroll()
        seedConsent(shareStreak = true)
        insertActivity(eventId = "ev-race", kind = EventPayload.TYPE_STREAK_UPDATED, habitProgressId = TEST_HABIT_ID)
        val gate = CompletableDeferred<Unit>()
        coordinator = coordinator(warmSigner(), drainGate = gate)

        val first = launch { coordinator.syncOnce() }
        advanceUntilIdle() // first pass is parked in its drain, past reconcile
        val second = async { coordinator.syncOnce() }
        advanceUntilIdle() // second pass parks on the pass mutex
        gate.complete(Unit)
        first.join()
        second.await()

        assertEquals("one row, one signed event", 1, store.chainFor(pairId).size)
        assertEquals(1L, factory.open()!!.partnerActivityDao().linkSequence("ev-race", pairId))
    }

    /**
     * The reconcile docstring promises a crash between event creation and the link write heals
     * as a duplicate. For activity rows it could not: the re-sign produced a new envelope under
     * a new sequence, so the receiver (no per-activity dedupe) showed the alert twice. The wire
     * id anchors the existing chain row, so the heal is a relink.
     */
    @Test
    fun crashBetweenAppendAndLink_isHealedByRelinking_notByASecondEvent() = runTest {
        enroll()
        seedConsent(shareStreak = true)
        insertActivity(eventId = "ev-heal", kind = EventPayload.TYPE_STREAK_UPDATED, habitProgressId = TEST_HABIT_ID)
        val signature = Signature.getInstance("SHA256withECDSA").apply { initSign(mySigning.private) }
        assertTrue(
            eventCreator(warmSigner()).create(
                pairId,
                EventPayload(type = EventPayload.TYPE_STREAK_UPDATED, text = ""),
                signature,
                eventId = "ev-heal",
            ) is EventCreator.CreateResult.Created,
        )

        val report = coordinator.syncOnce()

        assertEquals("the orphan is linked, not re-signed", 1, report.eventsLinked)
        assertEquals("the chain still holds exactly one copy", 1, store.chainFor(pairId).size)
        assertEquals(1L, factory.open()!!.partnerActivityDao().linkSequence("ev-heal", pairId))
    }

    /**
     * ADR #193 §9: a plan whose pair is gone has no counterpart left to receive it, and a plan
     * can be the ONLY row a retired pair left behind — the older candidate set (activity
     * projections/links/consent) could never see that pair, so the plan outlived the unpair
     * forever (device-proven 2026-10-31). Plans now feed the candidate set themselves.
     */
    @Test
    fun sweep_prunesPlansOfAGonePair_keepingLiveAndPrivatePlans() = runTest {
        enroll()
        val planDao = factory.open()!!.partnerPlanDao()
        planDao.insertPlan(
            PartnerPlan("plan-gone", "pair-gone", authored = true, title = "gone", revision = 1, updatedAtMs = 1L),
        )
        planDao.insertPlan(
            PartnerPlan("plan-live", pairId, authored = true, title = "live", revision = 1, updatedAtMs = 1L),
        )
        planDao.insertPlan(
            PartnerPlan("plan-private", null, authored = true, title = "mine", revision = 1, updatedAtMs = 1L),
        )

        coordinator.syncOnce()

        assertNull("the gone pair's plan is pruned", planDao.get("plan-gone"))
        assertNotNull("the enrolled pair's plan survives", planDao.get("plan-live"))
        assertNotNull("a private plan carries no pair and is never a candidate", planDao.get("plan-private"))
    }

    /** The gone pair's rows are pruned even when the unpair was the *last* one — the sweep
     *  deliberately runs before the empty-enrollment early return. */
    @Test
    fun sweep_runsOnAnUnpairedDevice() = runTest {
        val dao = factory.open()!!.partnerActivityDao()
        dao.applyStateAfter("pair-gone", 5, 0, "", 0, 1L, 1L)

        coordinator.syncOnce()

        assertNull(dao.projection("pair-gone"))
    }

    // ---- OPD #30(b): the reachability sweep (see PairingReachabilityStoreTest for the store) ----

    @Test
    fun reachabilityPrune_seesExactlyTheEnrolledPairIds() = runTest {
        enroll()
        enroll(pairId = "pair-two")

        coordinator.syncOnce()

        assertEquals(setOf(pairId, "pair-two"), reachabilityPrunes.single())
    }

    @Test
    fun reachabilityPrune_stillRunsWithNoEnrollmentLeft() = runTest {
        // After the last unpair there is no enrollment — which is exactly when the orphaned
        // flags for the gone pairs must still be dropped.
        coordinator.syncOnce()

        assertEquals(setOf<String>(), reachabilityPrunes.single())
    }

    @Test
    fun identityRotation_isConsumedWithExactlyTheEnrolledPairIds() = runTest {
        enroll()
        enroll(pairId = "pair-two")

        coordinator.syncOnce()

        assertEquals(setOf(pairId, "pair-two"), identityRotations.single())
    }

    @Test
    fun identityRotation_stillConsumesTheMarkerWithNoEnrollmentLeft() = runTest {
        // The marker must never survive an unpaired pass: left behind, it would brand the next
        // pairing — made after the rotation — as already dead.
        coordinator.syncOnce()

        assertEquals(setOf<String>(), identityRotations.single())
    }

    // ---- Step 7: the monitoring-snapshot queue (§8.9 / §7 Step 7) ----

    /**
     * The journal row is already the durable record; this queue only wraps it per pair. The
     * allocator's sequence is both `relationship_seq` and `latest_relationship_seq`, and it
     * exists only inside the ciphertext — never in plaintext metadata.
     */
    @Test
    fun monitoringJournal_consented_becomesOneChainedMonitoringEvent() = runTest {
        enroll()
        seedConsent(shareAvailability = true)
        val eventId = insertMonitoringRow()

        val report = coordinator.syncOnce()

        assertEquals("the linked count includes the monitoring event", 1, report.eventsLinked)
        val signed = decodeSigned(store.chainFor(pairId).single().envelope)
        val body = AccountabilityEventWire.decodeOrNull(
            cipher.decrypt(cek, signed.unsigned.sequence, signed.unsigned.ciphertext),
        )!!
        assertEquals(eventId, body.eventId)
        assertEquals(AccountabilityEventKind.MONITORING_STATUS, body.kind)
        assertEquals(AccountabilityEventCategory.DEVICE_STATUS_CHANGED, body.category)
        assertEquals(MonitoringState.ACTIVE, body.monitoringState)
        assertEquals(OutboxAgeBucket.UNDER_1H, body.outboxAgeBucket)
        assertEquals(
            "the snapshot's latest sequence is the chain head it was built on",
            body.relationshipSequence,
            body.latestRelationshipSequence,
        )
    }

    @Test
    fun monitoringJournal_withoutAvailabilityConsent_isNeverDelivered() = runTest {
        enroll()
        seedConsent(shareCheckins = true)
        insertMonitoringRow()

        coordinator.syncOnce()

        assertTrue(store.chainFor(pairId).isEmpty())
        assertEquals(
            "the durable row stays for a later consent",
            1,
            factory.open()!!.partnerEventJournalDao()
                .dueForDelivery(0, System.currentTimeMillis(), 10).size,
        )
    }

    @Test
    fun monitoringJournal_beforeTheEnableWatermark_isNotReplayed() = runTest {
        enroll()
        val enabledAt = System.currentTimeMillis()
        seedConsent(shareAvailability = true, availabilityEnabledSinceMs = enabledAt)
        insertMonitoringRow(createdAtMs = enabledAt - 60_000)

        coordinator.syncOnce()

        assertTrue("enable never delivers the while-off backlog", store.chainFor(pairId).isEmpty())
    }

    @Test
    fun monitoringJournal_nonMonitoringCategory_isSkipped() = runTest {
        enroll()
        seedConsent(shareAvailability = true)
        // The journal accepts accountability categories too (Step 4); only MONITORING_STATUS
        // rows are this queue's business.
        insertMonitoringRow(category = AccountabilityEventCategory.BLOCKED_APP_ATTEMPT)

        coordinator.syncOnce()

        assertTrue(store.chainFor(pairId).isEmpty())
    }

    @Test
    fun monitoringJournal_secondPass_doesNotDuplicate() = runTest {
        enroll()
        seedConsent(shareAvailability = true)
        insertMonitoringRow()
        assertEquals(1, coordinator.syncOnce().eventsLinked)

        val second = coordinator.syncOnce()

        assertEquals(0, second.eventsLinked)
        assertEquals("one row, one event — the chain row is the link", 1, store.chainFor(pairId).size)
    }

    /** §8.2 fan-out: one journaled snapshot becomes one envelope per consented relationship. */
    @Test
    fun monitoringJournal_fansOutToEveryConsentedPair() = runTest {
        val secondPair = "pair-second"
        val secondPartnerAgreement = ecKeyPair()
        val secondCek = cekDerivation.deriveCek(secondPair, myAgreement.private, secondPartnerAgreement.public)
        enroll()
        enroll(secondPair, partnerSigningKey = ecKeyPair().public, partnerAgreementKey = secondPartnerAgreement.public)
        uids[secondPair] = "me" to "partner-two"
        seedConsent(pairId, shareAvailability = true)
        seedConsent(secondPair, shareAvailability = true)
        val eventId = insertMonitoringRow()

        val report = coordinator.syncOnce()

        assertEquals(2, report.eventsLinked)
        for ((pId, cekForPair) in listOf(pairId to cek, secondPair to secondCek)) {
            val signed = decodeSigned(store.chainFor(pId).single().envelope)
            val body = AccountabilityEventWire.decodeOrNull(
                cipher.decrypt(cekForPair, signed.unsigned.sequence, signed.unsigned.ciphertext),
            )!!
            assertEquals("the same wire event, per pair", eventId, body.eventId)
        }
    }

    /**
     * §8.4 rule-control sender: one journaled lifecycle row becomes one encrypted
     * `RULE_CHANGED` envelope carrying the rule UUID and closed verb — never a package name.
     */
    @Test
    fun ruleJournal_assignedPair_becomesOneChainedRuleControlEvent() = runTest {
        enroll()
        val ruleId = UUID.randomUUID()
        val eventId = insertRuleChangeRow(ruleId, RuleChange.ASSIGNED)

        val report = coordinator.syncOnce()

        assertEquals(1, report.eventsLinked)
        val signed = decodeSigned(store.chainFor(pairId).single().envelope)
        val body = AccountabilityEventWire.decodeOrNull(
            cipher.decrypt(cek, signed.unsigned.sequence, signed.unsigned.ciphertext),
        )!!
        assertEquals(eventId, body.eventId)
        assertEquals(AccountabilityEventKind.RULE_CONTROL, body.kind)
        assertEquals(AccountabilityEventCategory.RULE_CHANGED, body.category)
        assertEquals(ruleId, body.ruleId)
        assertEquals(RuleChange.ASSIGNED, body.ruleChange)
    }

    /** The route pair is the SQL predicate: a row routed elsewhere never rides this pair. */
    @Test
    fun ruleJournal_neverCrossesIntoAnotherPair() = runTest {
        val secondPair = "pair-second"
        enroll()
        enroll(secondPair, partnerSigningKey = ecKeyPair().public, partnerAgreementKey = ecKeyPair().public)
        uids[secondPair] = "me" to "partner-two"
        insertRuleChangeRow(UUID.randomUUID(), RuleChange.UPDATED, routePairId = secondPair)

        val report = coordinator.syncOnce()

        assertEquals(1, report.eventsLinked)
        assertTrue("the unassigned pair gets nothing", store.chainFor(pairId).isEmpty())
        assertEquals(1, store.chainFor(secondPair).size)
    }

    @Test
    fun ruleJournal_secondPass_doesNotDuplicate_andLeavesNoWorkItem() = runTest {
        enroll()
        insertRuleChangeRow(UUID.randomUUID(), RuleChange.DISABLED)
        assertEquals(1, coordinator.syncOnce().eventsLinked)

        val second = coordinator.syncOnce()

        assertEquals(0, second.eventsLinked)
        assertEquals("one row, one event", 1, store.chainFor(pairId).size)
        assertEquals(
            "a delivered row leaves the work list so the LIMIT window advances",
            0,
            factory.open()!!.partnerEventJournalDao()
                .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 10).size,
        )
    }

    @Test
    fun ruleJournal_coldWindow_leavesTheRowPending_forTheNextWarmPass() = runTest {
        enroll()
        coordinator = coordinator(coldSigner())
        insertRuleChangeRow(UUID.randomUUID(), RuleChange.UNASSIGNED)

        val cold = coordinator.syncOnce()

        assertEquals(0, cold.eventsLinked)
        assertTrue("no prompt from background reconcile", store.chainFor(pairId).isEmpty())
        assertTrue(
            "the rule row itself is what stopped the pass — the save trigger may prompt (ADR #296)",
            cold.ruleRowSigningBlocked,
        )
        assertEquals(
            1,
            factory.open()!!.partnerEventJournalDao()
                .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 10).size,
        )

        coordinator = coordinator(warmSigner())
        assertEquals(1, coordinator.syncOnce().eventsLinked)
        assertEquals(1, store.chainFor(pairId).size)
    }

    /** Owner report 2026-11-12: the fingerprint sheet appeared at a rule save while the staged
     *  rule row had already been accepted — the stop came from a stale attempt row. A rule
     *  save's trigger must see that as "not my queue" so it defers silently. */
    @Test
    fun coldWindow_atAnotherQueue_doesNotFlagTheRuleRow() = runTest {
        enroll()
        seedConsent(shareCheckins = true)
        recorder.recordBlocked("r-1", "com.a")
        insertRuleChangeRow(UUID.randomUUID(), RuleChange.UPDATED)
        coordinator = coordinator(coldSigner())

        val report = coordinator.syncOnce()

        assertTrue("the attempt queue stopped the pass", report.signingBlocked)
        assertFalse(
            "a blocked attempt must never raise the rule-save sheet",
            report.ruleRowSigningBlocked,
        )
        assertEquals(
            "the rule row is untouched, delivered by the next warm pass",
            1,
            factory.open()!!.partnerEventJournalDao()
                .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 10).size,
        )
    }

    @Test
    fun ruleJournal_beforeThePairingMoment_isNotReplayed() = runTest {
        val pairedAt = System.currentTimeMillis()
        enroll(enrolledAt = pairedAt)
        val before = insertRuleChangeRow(
            UUID.randomUUID(), RuleChange.ASSIGNED, createdAtMs = pairedAt - 60_000L,
        )
        val at = insertRuleChangeRow(UUID.randomUUID(), RuleChange.ASSIGNED, createdAtMs = pairedAt)

        assertEquals(1, coordinator.syncOnce().eventsLinked)

        val remaining = factory.open()!!.partnerEventJournalDao()
            .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 10)
        assertEquals("only the pre-pairing row is left, never delivered", listOf(before), remaining.map { it.eventId })
        val signed = decodeSigned(store.chainFor(pairId).single().envelope)
        val delivered = AccountabilityEventWire.decodeOrNull(
            cipher.decrypt(cek, signed.unsigned.sequence, signed.unsigned.ciphertext),
        )!!
        assertEquals("the at-pairing row is the one delivered", at, delivered.eventId)
    }

    /** §13.3 staged producer: SIGNED means the service outbox already holds the transferable
     *  copy, so the journal row was the migration checkpoint and must leave the queue. */
    @Test
    fun ruleJournal_signedTransport_takesTheRowOffTheJournal_withoutChaining() = runTest {
        enroll()
        val eventId = insertRuleChangeRow(UUID.randomUUID(), RuleChange.ASSIGNED)
        val transported = mutableListOf<String>()
        coordinator = coordinator(
            warmSigner(),
            ruleChangeTransport = { row ->
                transported += row.eventId
                PartnerEventTransport.SIGNED
            },
        )

        val report = coordinator.syncOnce()

        assertEquals("the signed path still counts as linked", 1, report.eventsLinked)
        assertEquals(listOf(eventId), transported)
        assertTrue("the signed path never writes the legacy chain", store.chainFor(pairId).isEmpty())
        assertEquals(
            "the outbox row is the checkpoint; the journal row leaves the work list",
            0,
            factory.open()!!.partnerEventJournalDao()
                .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 10).size,
        )
    }

    /** §13.4 crash-window heal: the legacy path chained the event but the pass died before
     *  deleting the journal row — the next pass clears it without asking any transport. */
    @Test
    fun ruleJournal_eventAlreadyOnTheChain_isHealed_withoutConsultingTheTransport() = runTest {
        enroll()
        val eventId = insertRuleChangeRow(UUID.randomUUID(), RuleChange.ASSIGNED)
        val signature = Signature.getInstance("SHA256withECDSA").apply { initSign(mySigning.private) }
        assertTrue(
            eventCreator(warmSigner()).create(
                pairId,
                EventPayload(type = EventPayload.TYPE_STREAK_UPDATED, text = ""),
                signature,
                eventId = eventId,
            ) is EventCreator.CreateResult.Created,
        )
        var transportCalls = 0
        coordinator = coordinator(
            warmSigner(),
            ruleChangeTransport = {
                transportCalls++
                PartnerEventTransport.SIGNED
            },
        )

        val report = coordinator.syncOnce()

        assertEquals("nothing new was delivered", 0, report.eventsLinked)
        assertEquals("the existing chain row already owns delivery", 0, transportCalls)
        assertEquals(1, store.chainFor(pairId).size)
        assertEquals(
            0,
            factory.open()!!.partnerEventJournalDao()
                .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 10).size,
        )
    }

    /**
     * Stress finding (2026-10-29): LIMIT 100 returns the same oldest rows every pass, so a
     * backlog larger than one batch used to starve its tail until expiry. Delivered rows now
     * leave the work list and every pass advances by one batch.
     */
    @Test
    fun ruleJournal_backlogBeyondOneBatch_deliversEverythingAcrossPasses() = runTest {
        enroll()
        val now = System.currentTimeMillis()
        val ruleIds = (0 until BULK_RULES).map { UUID.randomUUID() }
        ruleIds.forEachIndexed { i, ruleId ->
            insertRuleChangeRow(ruleId, RuleChange.UPDATED, createdAtMs = now - (BULK_RULES - i) * 1_000L)
        }

        assertEquals(100, coordinator.syncOnce().eventsLinked)
        assertEquals(100, coordinator.syncOnce().eventsLinked)
        assertEquals(5, coordinator.syncOnce().eventsLinked)
        assertEquals(0, coordinator.syncOnce().eventsLinked)

        val chain = store.chainFor(pairId)
        assertEquals("every row delivered exactly once", BULK_RULES, chain.size)
        fun bodyAt(index: Int): AccountabilityEvent {
            val signed = decodeSigned(chain[index].envelope)
            return AccountabilityEventWire.decodeOrNull(
                cipher.decrypt(cek, signed.unsigned.sequence, signed.unsigned.ciphertext),
            )!!
        }
        assertEquals("oldest first", ruleIds.first(), bodyAt(0).ruleId)
        assertEquals("newest last", ruleIds.last(), bodyAt(chain.lastIndex).ruleId)
        assertEquals(
            0,
            factory.open()!!.partnerEventJournalDao()
                .dueRuleChangesForPair(pairId, 0L, System.currentTimeMillis(), 1_000).size,
        )
    }

    /** Rule rows must not consume the monitoring queue's own LIMIT window. */
    @Test
    fun monitoringJournal_isNotStarvedByAPendingRuleBacklog() = runTest {
        enroll()
        seedConsent(shareAvailability = true)
        val now = System.currentTimeMillis()
        repeat(150) { i ->
            insertRuleChangeRow(
                UUID.randomUUID(), RuleChange.UPDATED, createdAtMs = now - (150 - i) * 1_000L,
            )
        }
        insertMonitoringRow(createdAtMs = now)

        coordinator.syncOnce()

        assertEquals(
            "100 rule rows + the monitoring snapshot in the first pass",
            101,
            store.chainFor(pairId).size,
        )
        assertTrue(
            "rule rows never occupy the monitoring queue's window",
            factory.open()!!.partnerEventJournalDao()
                .dueForDelivery(0L, now, 1_000).all { it.ruleId == null },
        )
    }

    @Test
    fun checkIn_ridesPairedPassesOnly() = runTest {
        var checkIns = 0
        coordinator = coordinator(warmSigner(), checkIn = { checkIns++ })

        coordinator.syncOnce()
        assertEquals("nothing to report while unpaired", 0, checkIns)

        enroll()
        coordinator.syncOnce()
        coordinator.syncOnce()
        assertEquals("one check-in per paired pass (the client enforces the window)", 2, checkIns)
    }

    /** A liveness-probe wake must answer even if this device sent a beat recently: the
     *  server's 45-minute silence is proof its window is stale, so the force flag has to
     *  reach [checkIn] intact and stay false on ordinary passes (ADR #223). */
    @Test
    fun forceHeartbeat_ridesThePassIntoCheckIn() = runTest {
        val forces = mutableListOf<Boolean>()
        coordinator = coordinator(warmSigner(), checkIn = { forces += it })
        enroll()

        coordinator.syncOnce(forceHeartbeat = true)
        coordinator.syncOnce()

        assertEquals(listOf(true, false), forces)
    }

    /** Register #17: a shared streak's day crossing must reach the partner without the app
     *  being opened — the periodic pass evaluates whatever the non-vault hint says is due,
     *  and only while there is a partner to tell. */
    @Test
    fun evaluateDueStreaks_ridesPairedPassesOnly() = runTest {
        var evaluations = 0
        coordinator = coordinator(warmSigner(), evaluateDueStreaks = { evaluations++ })

        coordinator.syncOnce()
        assertEquals("no partner, no freshness pass", 0, evaluations)

        enroll()
        coordinator.syncOnce()
        assertEquals("one due check per paired pass", 1, evaluations)
    }

    /**
     * Plan Step 8 (§8.10): DMS dispatch reads the AUTHORITATIVE pair document, so the local
     * availability switch must converge there — an on switch that never reaches the server
     * would leave the partner permanently unable to see a notice they consented to.
     */
    @Test
    fun availabilityConsent_enabled_convergesOntoTheServerOncePerPass() = runTest {
        enroll()
        seedConsent(shareAvailability = true)

        coordinator.syncOnce()

        assertEquals(listOf(pairId to true), consentCalls)
    }

    /** A row exists only after the user touched a sharing toggle; turning availability off
     *  afterwards must reach the server just as explicitly (revocation is the safe direction,
     *  but a stale "on" would keep notifying). */
    @Test
    fun availabilityConsent_explicitlyOff_convergesFalseToo() = runTest {
        enroll()
        seedConsent(shareCheckins = true)

        coordinator.syncOnce()

        assertEquals(listOf(pairId to false), consentCalls)
    }

    /** No row = this device never expressed a choice. It must not overwrite a value another
     *  install of the same identity may hold. */
    @Test
    fun availabilityConsent_noLocalRow_sendsNothing() = runTest {
        enroll()

        coordinator.syncOnce()

        assertTrue("nothing expressed locally, nothing written remotely", consentCalls.isEmpty())
    }

    /** An unresolvable pair never reaches the consent step: the callable would be answered
     *  with a membership denial and the pass would log noise for a slice it already skipped. */
    @Test
    fun availabilityConsent_unresolvedPair_sendsNothing() = runTest {
        enroll()
        seedConsent(shareAvailability = true)
        uids.clear()

        coordinator.syncOnce()

        assertTrue(consentCalls.isEmpty())
    }

    /** Consent is one independent step: a failed write must not turn the whole pass into a
     *  failure (drain and pull still run), and the unchanged server value is retried next
     *  pass — offline revocation stays pending, never silently dropped. */
    @Test
    fun availabilityConsent_failureDoesNotStopThePass() = runTest {
        enroll()
        seedConsent(shareAvailability = true)
        coordinator = coordinator(
            warmSigner(),
            syncConsent = { _, _ -> throw IllegalStateException("radio down") },
        )

        val report = coordinator.syncOnce()

        assertTrue("uids still resolved", report.uidsResolved)
        assertEquals("the drain still ran", 1, drainCalls.size)
        assertEquals("the pull still ran", listOf(pairId), pullCalls)
        assertEquals("the retry starts from the same unacknowledged value", 1, consentCalls.size)
    }

    /** Step 10: the marker is retired ONLY by an acknowledgement of the value that was sent —
     *  never by an unacknowledged attempt, so the offline window keeps showing "pending". */
    @Test
    fun availabilityConsent_unacknowledgedToggle_staysPendingForTheNextPass() = runTest {
        enroll()
        seedConsent(shareAvailability = true, availabilityConsentPending = true)
        coordinator = coordinator(warmSigner(), syncConsent = { _, _ -> false })

        coordinator.syncOnce()

        assertEquals(listOf(pairId to true), consentCalls)
        assertEquals(
            "a failed round trip must not claim convergence",
            true,
            factory.open()!!.pairSharingDao().profileFor(pairId)!!.availabilityConsentPending,
        )
    }

    /** Step 10: an acknowledgement that lands after the user flipped the switch again is stale —
     *  the CAS on the acknowledged value must leave the newer transition pending. */
    @Test
    fun availabilityConsent_ackForASupersededValue_doesNotClearANewerToggle() = runTest {
        enroll()
        seedConsent(shareAvailability = true, availabilityConsentPending = true)
        coordinator = coordinator(
            warmSigner(),
            syncConsent = { _, _ ->
                // The user revokes availability while the "on" write is in flight.
                factory.open()!!.pairSharingDao().upsertProfile(
                    PairProfileSharing(
                        pairId = pairId,
                        shareCheckins = false,
                        shareRecovery = false,
                        checkinsEnabledSinceMs = 0,
                        recoveryEnabledSinceMs = 0,
                        shareAvailability = false,
                        availabilityEnabledSinceMs = 0,
                        availabilityConsentPending = true,
                    ),
                )
                true
            },
        )

        coordinator.syncOnce()

        assertEquals(listOf(pairId to true), consentCalls)
        assertEquals(
            "the revocation's marker survives the stale acknowledgement",
            true,
            factory.open()!!.pairSharingDao().profileFor(pairId)!!.availabilityConsentPending,
        )
    }

    // ---- helpers ----

    /** v16 (ADR #135): nothing reconciles for a pair without its own consent rows — seeding
     *  the full chain (profile → habit → per-pair flags, watermarks 0 so "now"-stamped
     *  fixtures clear the enable bound) is the precondition every emission test shares. */
    private suspend fun seedConsent(
        pairId: String = this.pairId,
        shareStreak: Boolean = false,
        shareRelapses: Boolean = false,
        shareMilestones: Boolean = false,
        shareCheckins: Boolean = false,
        shareRecovery: Boolean = false,
        shareAvailability: Boolean = false,
        availabilityEnabledSinceMs: Long = 0,
        availabilityConsentPending: Boolean = false,
    ) {
        val store = factory.open()!!
        if (store.userProfileDao().getById(TEST_PROFILE_ID) == null) {
            store.userProfileDao().insert(
                UserProfile(
                    userId = TEST_PROFILE_ID,
                    name = "Sync Test",
                    email = "sync-test@example.com",
                    phoneNumber = null,
                    dateOfBirth = 0L,
                    hasAccessibilityPermission = false,
                    hasUsageStatsPermission = false,
                    hasVpnPermission = false,
                    hasNotificationPermission = false,
                    hasDeviceAdminPermission = false,
                    devicePublicKey = null,
                    recoveryEscrowKey = null,
                    isActive = false,
                ),
            )
        }
        if (store.habitProgressDao().getById(TEST_HABIT_ID) == null) {
            store.habitProgressDao().insert(
                HabitProgress(
                    progressId = TEST_HABIT_ID,
                    profileId = TEST_PROFILE_ID,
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
        }
        if (shareStreak || shareRelapses || shareMilestones) {
            store.pairSharingDao().upsertStreak(
                PairStreakSharing(
                    pairId = pairId,
                    habitProgressId = TEST_HABIT_ID,
                    shareStreak = shareStreak,
                    shareRelapses = shareRelapses,
                    shareMilestones = shareMilestones,
                    streakEnabledSinceMs = 0,
                    relapseEnabledSinceMs = 0,
                    milestoneEnabledSinceMs = 0,
                ),
            )
        }
        if (shareCheckins || shareRecovery || shareAvailability) {
            store.pairSharingDao().upsertProfile(
                PairProfileSharing(
                    pairId = pairId,
                    shareCheckins = shareCheckins,
                    shareRecovery = shareRecovery,
                    checkinsEnabledSinceMs = 0,
                    recoveryEnabledSinceMs = 0,
                    shareAvailability = shareAvailability,
                    availabilityEnabledSinceMs = availabilityEnabledSinceMs,
                    availabilityConsentPending = availabilityConsentPending,
                ),
            )
        }
    }

    // Defaults are "just written": a fixture timestamped years in the past is a row the
    // 30-day retention sweep deletes before reconcile can emit it (the sweep runs first in
    // syncOnce), which would make every emission test fail for the wrong reason.
    private suspend fun insertActivity(
        eventId: String,
        kind: String,
        text: String = "",
        occurredAtMs: Long = System.currentTimeMillis(),
        createdAtMs: Long = occurredAtMs,
        daysFree: Int = 3,
        relapseCount: Int = 0,
        milestones: String = "",
        coachingProgress: Int = 0,
        habitProgressId: String? = null,
    ) = factory.open()!!.partnerActivityDao().insertJournal(
        PartnerActivityOutbox(
            eventId = eventId,
            kind = kind,
            habitProgressId = habitProgressId,
            text = text,
            occurredAtMs = occurredAtMs,
            daysFree = daysFree,
            relapseCount = relapseCount,
            milestonesReached = milestones,
            coachingProgress = coachingProgress,
            protocolVersion = EventPayload.ACTIVITY_PROTOCOL_VERSION,
            schemaVersion = EventPayload.ACTIVITY_SCHEMA_VERSION,
            createdAtMs = createdAtMs,
        ),
    )

    @Test
    fun aFencedOutSession_runsNothing_andReportsAnEmptyPass() = runTest {
        enroll()
        var current: SessionFingerprint? = null
        coordinator = coordinator(warmSigner(), fence = SessionFence { current })

        val report = coordinator.syncOnce()

        // Account plan §7 step 10 / §12.4: no heartbeat, drain, pull or repair while the
        // session is signed out, transitioning or blocked by the one-time purge.
        assertEquals(PartnerSyncCoordinator.SyncReport(), report)
        assertTrue(stepOrder.isEmpty())
        assertTrue(drainCalls.isEmpty())
        assertTrue(pullCalls.isEmpty())
        assertEquals(0, repairCalls)
        assertTrue(consentCalls.isEmpty())
        assertTrue(identityRotations.isEmpty())
    }

    /** One Step 4 journal row; monitoring fields are only attached to monitoring categories
     *  (the entity's constructor enforces the same split). */
    private suspend fun insertMonitoringRow(
        eventId: String = AccountabilityEventWire.newEventId(),
        createdAtMs: Long = System.currentTimeMillis(),
        category: AccountabilityEventCategory = AccountabilityEventCategory.DEVICE_STATUS_CHANGED,
        state: MonitoringState = MonitoringState.ACTIVE,
        bucket: OutboxAgeBucket = OutboxAgeBucket.UNDER_1H,
    ): String {
        val monitoring = category.kind == AccountabilityEventKind.MONITORING_STATUS
        factory.open()!!.partnerEventJournalDao().insert(
            PartnerEventJournal.forEvent(
                eventId = eventId,
                category = category,
                occurredAtMinute = AccountabilityEventWire.minuteOf(createdAtMs),
                createdAtMs = createdAtMs,
                monitoringState = if (monitoring) state else null,
                outboxAgeBucket = if (monitoring) bucket else null,
            ),
        )
        return eventId
    }

    /** One §8.4 rule-lifecycle journal row, routed by its own [routePairId]. */
    private suspend fun insertRuleChangeRow(
        ruleId: UUID = UUID.randomUUID(),
        change: RuleChange = RuleChange.ASSIGNED,
        routePairId: String = pairId,
        createdAtMs: Long = System.currentTimeMillis(),
    ): String {
        val eventId = AccountabilityEventWire.newEventId()
        factory.open()!!.partnerEventJournalDao().insert(
            PartnerEventJournal.forRuleChange(
                eventId = eventId,
                ruleId = ruleId,
                change = change,
                routePairId = routePairId,
                occurredAtMinute = AccountabilityEventWire.minuteOf(createdAtMs),
                createdAtMs = createdAtMs,
                identity = RuleIdentity(
                    label = "Example app",
                    targetType = RuleTargetType.APP,
                ),
            ),
        )
        return eventId
    }

    private fun coordinator(
        signer: AccountabilitySigner,
        drain: MailboxOutboxDrainer.DrainResult = MailboxOutboxDrainer.DrainResult.Sent(2),
        pullResult: FirestoreMailboxReceiver.PullResult = FirestoreMailboxReceiver.PullResult(appended = 3),
        resumeUnpairs: suspend () -> Boolean = { false },
        drainThrowsFor: String? = null,
        drainGate: CompletableDeferred<Unit>? = null,
        checkIn: suspend (Boolean) -> Unit = {},
        evaluateDueStreaks: suspend () -> Unit = {},
        syncConsent: suspend (String, Boolean) -> Boolean = { _, _ -> true },
        fence: SessionFence = SessionFence.Unfenced,
        resolveRuleLabel: (String, String) -> String = { _, target -> target },
        pullPartnerEvents: suspend () -> Int = { partnerEventPulls++; partnerEventsToPull() },
        ruleChangeTransport: suspend (PartnerEventJournal) -> PartnerEventTransport = {
            PartnerEventTransport.LEGACY
        },
        stageEvent: suspend (PartnerEventRecord) -> PartnerEventTransport = {
            PartnerEventTransport.LEGACY
        },
    ) = PartnerSyncCoordinator(
        enrollmentDao = db.enrollmentDao(),
        storeFactory = factory,
        creator = eventCreator(signer),
        chain = store,
        signer = signer,
        diagnostics = DiagnosticsRecorder(
            context,
            CrashReporting(context),
        ),
        resolveUids = { pId ->
            uids[pId]?.let { PairUidResolver.Resolved(it.first, it.second, partnerTerminated) }
        },
        handleTerminatedPair = { pId ->
            purgedPairs += pId
            // The real seam shreds the pair; deleting the enrollment models the state the
            // cleanup steps downstream observe.
            if (purgeSucceeds) {
                db.enrollmentDao().getByPairId(pId)?.let { db.enrollmentDao().delete(it) }
            }
            purgeSucceeds
        },
        drainOutbox = { pId, authorUid, partnerUid ->
            stepOrder += "drain"
            drainGate?.await()
            if (pId == drainThrowsFor) throw IllegalStateException("disk full")
            drainCalls += Triple(pId, authorUid, partnerUid)
            drain
        },
        checkRejections = { pId, partnerUid ->
            stepOrder += "rejection"
            rejectionChecks += pId to partnerUid
            rejectionsToReport
        },
        pullMailbox = { pId, myUid, messageId ->
            pullCalls += pId
            pullWakeIds += messageId
            pullResult
        },
        repairPass = { repairCalls++; 2 },
        pruneReachability = { reachabilityPrunes += it },
        consumeIdentityRotation = { identityRotations += it },
        resumeUnpairs = resumeUnpairs,
        checkIn = checkIn,
        evaluateDueStreaks = evaluateDueStreaks,
        syncAvailabilityConsent = { pId, enabled ->
            consentCalls += pId to enabled
            syncConsent(pId, enabled)
        },
        fence = fence,
        resolveRuleLabel = resolveRuleLabel,
        pullPartnerEvents = pullPartnerEvents,
        ruleChangeTransport = ruleChangeTransport,
        stageEvent = stageEvent,
    )

    private fun enroll(
        pairId: String = this.pairId,
        partnerSigningKey: PublicKey = partnerSigning.public,
        partnerAgreementKey: PublicKey = partnerAgreement.public,
        enrolledAt: Long = ENROLLMENT_AT,
    ) = runBlocking {
        db.enrollmentDao().upsert(
            EnrollmentRecord(
                pairId = pairId,
                mySenderKeyId = mySenderKeyId,
                partnerSigningKeyId = sha256Hex(partnerSigningKey.encoded),
                partnerSigningPubKey = partnerSigningKey.encoded,
                partnerAgreementPubKey = partnerAgreementKey.encoded,
                createdAtEpochMillis = enrolledAt,
            ),
        )
    }

    private fun eventCreator(signer: AccountabilitySigner) = EventCreator(
        store = store,
        enrollmentDao = db.enrollmentDao(),
        cekDerivation = cekDerivation,
        eventCipher = cipher,
        signer = signer,
        epochStore = IdentityEpochStore(db.identityEpochDao()),
        agreementPrivateKey = { myAgreement.private },
        sessionKeyManager = SessionKeyManager(store),
    )

    private fun warmSigner() = SignerFake(privateKey = mySigning.private)

    private fun coldSigner() = SignerFake(privateKey = mySigning.private, cold = true)

    private val signer = warmSigner()

    private suspend fun pending(pairId: String) =
        factory.open()!!.attemptLogDao().pendingEventCreation(pairId, ENROLLMENT_AT, 10)

    private suspend fun linkSequence(attemptId: Long, pairId: String) =
        factory.open()!!.attemptLogDao().linkSequence(attemptId, pairId)

    private suspend fun insertSession(
        id: String = "s-1",
        technique: String = "urge_surfing",
        state: String = RecoverySession.STATE_COMPLETED,
        startedAt: Long = ENROLLMENT_AT,
    ) = factory.open()!!.recoverySessionDao().insert(
        RecoverySession(
            id = id,
            technique = technique,
            state = state,
            startedAtEpochMs = startedAt,
            endedAtEpochMs = startedAt + 60_000,
            durationSec = 60,
            zoneId = "Africa/Nairobi",
            entry = RecoverySession.ENTRY_TAB,
        ),
    )

    private suspend fun recent() = factory.open()!!.attemptLogDao().recent(1)

    private fun attemptAt(at: Long) = AttemptLog(
        occurredAtEpochMillis = at,
        ruleId = "r-1",
        blockedTarget = "com.instagram.android",
        outcome = AttemptLog.OUTCOME_BLOCKED,
    )

    /** Stands in for the Keystore boundary: warm returns a plain JCA Signature over the test
     *  keypair; cold throws exactly what AndroidKeyStore throws after the 900s window lapses. */
    private class SignerFake(
        private val privateKey: PrivateKey,
        private val cold: Boolean = false,
    ) : AccountabilitySigner() {
        override fun beginSign(): Signature {
            if (cold) throw UserNotAuthenticatedException()
            return Signature.getInstance("SHA256withECDSA").apply { initSign(privateKey) }
        }
    }

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }

    companion object {
        /** Fixture pairing time: every hand-built row is stamped at or after it, so the
         *  enrollment bound is exercised rather than bypassed. */
        private const val ENROLLMENT_AT = 1_700_000_000_000L

        /** Consent-chain fixtures: one shared inactive profile + habit for every seed. */
        private const val TEST_PROFILE_ID = "sync-test-profile"
        private const val TEST_HABIT_ID = "sync-test-habit"

        /** Two full batches plus a remainder — the reconcile batch ceiling is 100. */
        private const val BULK_RULES = 205

        private fun ecKeyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()

        private fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }
}
