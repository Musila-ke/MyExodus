package com.example.myexodus.ui.partner

import com.example.myexodus.accountability.enrollment.EnrollmentRecord
import com.example.myexodus.accountability.serialization.AccessibilityGapCause
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.accountability.serialization.MonitoringState
import com.example.myexodus.accountability.serialization.RuleChange
import com.example.myexodus.accountability.serialization.RuleTargetType
import com.example.myexodus.accountability.state.ApprovalRequest
import com.example.myexodus.accountability.state.ChainEvent
import com.example.myexodus.accountability.state.ChainHead
import com.example.myexodus.accountability.state.UnpairPhase
import com.example.myexodus.accountability.state.UnpairState
import com.example.myexodus.data.db.entity.PartnerActivityAlert
import com.example.myexodus.data.db.entity.PartnerAttemptAlert
import com.example.myexodus.data.db.entity.PartnerBrowserAlert
import com.example.myexodus.data.db.entity.PartnerSharingAlert
import com.example.myexodus.data.db.entity.PartnerMonitoringSnapshot
import com.example.myexodus.data.db.entity.PartnerProtectionGap
import com.example.myexodus.data.db.entity.PartnerRuleChange
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pins the dashboard read model (FR3 / §11 cache-first): local-only, decode-skipping,
 *  latest-enrollment-wins — with fakes, no Android or Firestore. */
class PartnerDashboardSourceTest {

    private val now = 1_700_000_000_000L
    private val weekMillis = 7 * 24 * 60 * 60 * 1000L

    private fun enrollment(
        pairId: String = "pair-1",
        partnerKeyId: String = "partner-key",
        createdAt: Long = 1_000L,
        watermark: Long? = null,
        /** §19.5 item 3: the partner's self-chosen name; null = the roster shows a key fragment. */
        label: String? = null,
    ) = EnrollmentRecord(
        pairId = pairId,
        mySenderKeyId = "my-key",
        partnerSigningKeyId = partnerKeyId,
        partnerSigningPubKey = byteArrayOf(1),
        partnerAgreementPubKey = byteArrayOf(2),
        createdAtEpochMillis = createdAt,
        mailboxWatermarkTsEpochMillis = watermark,
        partnerLabel = label,
    )

    private fun row(createdAt: Long, pairId: String = "pair-1") = ChainEvent(
        pairId = pairId,
        senderKeyId = "partner-key",
        epoch = 0,
        sequence = 1,
        previousEventHash = null,
        eventHash = byteArrayOf(0),
        envelope = byteArrayOf(9),
        direction = ChainEvent.DIRECTION_RECEIVED,
        createdAtEpochMillis = createdAt,
        syncState = ChainEvent.SYNC_STATE_SENT,
    )

    private fun head(
        repairState: String = ChainHead.REPAIR_NONE,
        forked: Boolean = false,
        pairId: String = "pair-1",
    ) = ChainHead(
        pairId = pairId,
        senderKeyId = "partner-key",
        lastSequence = 1,
        lastEventHash = byteArrayOf(0),
        forked = forked,
        repairState = repairState,
    )

    private fun approval(requestEventId: String = "req-1", pairId: String = "pair-1") = ApprovalRequest(
        requestEventId = requestEventId,
        pairId = pairId,
        role = ApprovalRequest.ROLE_REQUESTER,
        status = ApprovalRequest.STATUS_REQUESTED,
        pairingEpoch = 1,
        message = "Unblock com.x",
        createdAtEpochMillis = now - 60_000L,
        expiresAtEpochMillis = now + 60_000L,
    )

    /** §19.5 item 2: every scoped read is recorded with the pairId it was given, so a test can
     *  prove the selection was threaded through rather than an implicit "the" enrollment used. */
    private class RecordingSource(
        val source: PartnerDashboardSource,
        val sinceArgs: MutableList<Long> = mutableListOf(),
        val sincePairIds: MutableList<String> = mutableListOf(),
        val headPairIds: MutableList<String> = mutableListOf(),
        val approvalPairIds: MutableList<String> = mutableListOf(),
        val rejectionPairIds: MutableList<String> = mutableListOf(),
    )

    private fun source(
        enrollments: List<EnrollmentRecord> = listOf(enrollment()),
        enrollmentsThrow: Boolean = false,
        head: ChainHead? = head(),
        /** Per-pair heads, for the multi-user cases; absent keys fall back to [head]. */
        headByPair: Map<String, ChainHead?> = emptyMap(),
        rows: List<ChainEvent> = emptyList(),
        rowsByPair: Map<String, List<ChainEvent>> = emptyMap(),
        rowsThrow: Boolean = false,
        decode: (ByteArray) -> EventPayload? = { null },
        decoderForThrows: Boolean = false,
        journal: List<UnpairState> = emptyList(),
        approvalRows: List<ApprovalRequest> = emptyList(),
        approvalsThrow: Boolean = false,
        /** Step 17: the agreement-key signal — true on any device whose pair was ever set up. */
        priorPairingKeys: Boolean = false,
        /** Step 18: relay rejections discovered inside the dashboard's window. */
        rejectionsSince: Int = 0,
        rejectionsByPair: Map<String, Int> = emptyMap(),
        rejectionsThrow: Boolean = false,
        /** OPD #30(b): the recorded first-denial timestamp for this pairing; null = reachable. */
        pairingDeniedAt: (String) -> Long? = { null },
        /** Owner report 2026-10-31: last server-answered pairing read, used when no event ever arrived. */
        pairingContactAt: (String) -> Long? = { null },
        /** Step 7: the partner's latest decrypted monitoring snapshot, if any arrived. */
        monitoring: (String) -> PartnerMonitoringSnapshot? = { null },
        /** Rig 2026-11-15: the staged activity projection (pinned message + last state event). */
        partnerActivity: (String) -> PartnerActivityUi? = { null },
        /** §8.4 RULE_CONTROL: the receiver's stored rule-lifecycle rows for this pair. */
        ruleChangeRows: List<PartnerRuleChange> = emptyList(),
        /** Owner directive 2026-11-10: stored permission-loss rows for this pair. */
        gapRows: List<PartnerProtectionGap> = emptyList(),
        /** Owner battery 2026-11-12: staged blocked/override rows for this pair. */
        attemptRows: List<PartnerAttemptAlert> = emptyList(),
        /** Owner ask 2026-11-13: staged sharing-revoke rows for this pair. */
        sharingRows: List<PartnerSharingAlert> = emptyList(),
        /** Rig finding 2026-11-15: staged relapse/milestone rows for this pair. */
        activityRows: List<PartnerActivityAlert> = emptyList(),
        /** Owner directive 2026-12-30: push-delivered browser-alert rows for this pair. */
        browserRows: List<PartnerBrowserAlert> = emptyList(),
    ): RecordingSource {
        val sinceArgs = mutableListOf<Long>()
        val sincePairIds = mutableListOf<String>()
        val headPairIds = mutableListOf<String>()
        val approvalPairIds = mutableListOf<String>()
        val rejectionPairIds = mutableListOf<String>()
        val source = PartnerDashboardSource(
            enrollments = {
                if (enrollmentsThrow) throw IllegalStateException("db unopenable") else enrollments
            },
            head = { pairId, _ ->
                headPairIds += pairId
                if (headByPair.containsKey(pairId)) headByPair[pairId] else head
            },
            receivedSince = { pairId, since ->
                sinceArgs += since
                sincePairIds += pairId
                if (rowsThrow) throw IllegalStateException("db unavailable") else rowsByPair[pairId] ?: rows
            },
            decoderFor = {
                if (decoderForThrows) throw IllegalStateException("no key material")
                val decodeRow: (ByteArray) -> EventPayload? = { envelope -> decode(envelope) }
                decodeRow
            },
            unpairRows = { journal },
            approvals = { pairId ->
                approvalPairIds += pairId
                if (approvalsThrow) throw IllegalStateException("approval read failed") else approvalRows
            },
            hasPriorPairingKeys = { priorPairingKeys },
            pairingDeniedAt = pairingDeniedAt,
            pairingContactAt = pairingContactAt,
            rejectionsSince = { pairId, _ ->
                rejectionPairIds += pairId
                if (rejectionsThrow) throw IllegalStateException("outbox read failed") else {
                    rejectionsByPair[pairId] ?: rejectionsSince
                }
            },
            monitoring = { pairId -> monitoring(pairId) },
            partnerActivity = { pairId -> partnerActivity(pairId) },
            ruleChanges = { ruleChangeRows },
            protectionGaps = { gapRows },
            attemptAlerts = { attemptRows },
            sharingAlerts = { sharingRows },
            activityAlerts = { activityRows },
            browserAlerts = { browserRows },
        )
        return RecordingSource(source, sinceArgs, sincePairIds, headPairIds, approvalPairIds, rejectionPairIds)
    }

    /** Owner ruling 2026-11-15 (#246): the newest sharing row being a sign-out pause with no
     *  later alert derives the paired screen's hard paused state; a later alert clears it. */
    @Test
    fun accountabilityPause_derivesThePausedState_untilALaterAlert() = runTest {
        val pauseAt = now - 60_000L
        val pause = PartnerSharingAlert(
            pairId = "pair-1", eventId = "evt-pause",
            kind = EventPayload.TYPE_ACCOUNTABILITY_PAUSED, label = null,
            occurredAtMs = pauseAt, expiresAtMs = now + 86_400_000L,
        )
        val paused = source(sharingRows = listOf(pause)).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(pauseAt, paused.accountabilityPausedSinceEpochMillis)

        val later = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-rule", ruleId = "uuid",
            ruleChange = "DISABLED", occurredAtMinute = (pauseAt + 60_000L) / 60_000L,
            receivedAtMs = now, expiresAtMs = now + 1,
        )
        val resumed = source(sharingRows = listOf(pause), ruleChangeRows = listOf(later))
            .source.load(now) as PartnerDashboardUi.Paired
        assertNull(resumed.accountabilityPausedSinceEpochMillis)
    }

    /** Rig 2026-11-15: a delivered message or check-in lands only in the activity projection
     *  (no chain row, no alert row), so the pause must clear on that newer timestamp too. */
    @Test
    fun accountabilityPause_clearsWhenANewerStagedEventArrives() = runTest {
        val pauseAt = now - 60_000L
        val pause = PartnerSharingAlert(
            pairId = "pair-1", eventId = "evt-pause",
            kind = EventPayload.TYPE_ACCOUNTABILITY_PAUSED, label = null,
            occurredAtMs = pauseAt, expiresAtMs = now + 86_400_000L,
        )
        val newerMessage = PartnerActivityUi(
            daysFree = 0, milestonesReached = emptyList(), relapseCount = 0,
            lastEventOccurredAtEpochMillis = null,
            pinnedMessageText = "Thinking of you today.",
            pinnedMessageAtEpochMillis = pauseAt + 60_000L,
        )
        val resumed = source(sharingRows = listOf(pause), partnerActivity = { newerMessage })
            .source.load(now) as PartnerDashboardUi.Paired
        assertNull(resumed.accountabilityPausedSinceEpochMillis)

        val olderMessage = newerMessage.copy(pinnedMessageAtEpochMillis = pauseAt - 60_000L)
        val paused = source(sharingRows = listOf(pause), partnerActivity = { olderMessage })
            .source.load(now) as PartnerDashboardUi.Paired
        assertEquals(pauseAt, paused.accountabilityPausedSinceEpochMillis)
    }

    @Test
    fun ruleChanges_mergeIntotheFeedInsideTheWeekWindowOnly() = runTest {
        val insideWeek = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-1", ruleId = "uuid",
            ruleChange = "DISABLED", occurredAtMinute = (now - 60_000L) / 60_000L,
            receivedAtMs = now, expiresAtMs = now + 1,
        )
        val olderThanWeek = insideWeek.copy(
            eventId = "evt-2", occurredAtMinute = (now - 8 * 86_400_000L) / 60_000L,
        )
        val ui = source(ruleChangeRows = listOf(insideWeek, olderThanWeek)).source.load(now)
        val summary = (ui as PartnerDashboardUi.Paired).alerts
        assertEquals(1, summary.weekCount)
        assertEquals(PartnerAlert.RuleChanged(RuleChange.DISABLED, insideWeek.occurredAtMinute * 60_000L), summary.recent.single())
    }

    /** Owner report 2026-12-09: turning a rule off and on again in the same minute showed the
     *  older "Disabled" row above the newer "Enabled" one (the tray, posting in real time, was
     *  right). The wire carries minute precision, so the two rows tie on the feed's sort key
     *  and the DAO hands them back oldest-first; the feed must break the tie by arrival order. */
    @Test
    fun ruleChanges_inTheSameMinute_renderNewestArrivalFirst() = runTest {
        val minute = (now - 60_000L) / 60_000L
        val off = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-off", ruleId = "uuid",
            ruleChange = "DISABLED", occurredAtMinute = minute,
            receivedAtMs = now - 5_000L, expiresAtMs = now + 1,
        )
        // DAO order at equal minutes: insertion order, i.e. the off event first.
        val on = off.copy(
            eventId = "evt-on", ruleChange = "ENABLED", receivedAtMs = now,
        )
        val paired = source(ruleChangeRows = listOf(off, on)).source.load(now)
            as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                PartnerAlert.RuleChanged(RuleChange.ENABLED, minute * 60_000L),
                PartnerAlert.RuleChanged(RuleChange.DISABLED, minute * 60_000L),
            ),
            paired.ruleHistory,
        )
        assertEquals(
            PartnerAlert.RuleChanged(RuleChange.ENABLED, minute * 60_000L),
            paired.alerts.recent.first(),
        )
    }

    /** Owner report 2026-11-10: the violation alert must also be listed on Rules & blocks,
     *  next to the lifecycle rows — the notification alone left the page looking empty. */
    @Test
    fun ruleHistory_listsBlockAttemptsAlongsideRuleChanges_newestFirst() = runTest {
        val change = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-1", ruleId = "uuid",
            ruleChange = "DISABLED", occurredAtMinute = (now - 60_000L) / 60_000L,
            receivedAtMs = now, expiresAtMs = now + 1,
        )
        val attemptAt = now - 120_000L
        val paired = source(
            ruleChangeRows = listOf(change),
            rows = listOf(row(attemptAt)),
            decode = { EventPayload(type = EventPayload.TYPE_ACTIVITY, text = "blocked:com.x") },
        ).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                PartnerAlert.RuleChanged(RuleChange.DISABLED, change.occurredAtMinute * 60_000L),
                PartnerAlert.AppActivity("com.x", false, attemptAt),
            ),
            paired.ruleHistory,
        )
    }

    /** Owner report 2026-12-23: a blocked attempt and the rule changes around it landed in
     *  one minute; the ms-precise attempt sorted above the rule-off that followed it because
     *  the rule row only carried the minute. Stored ms instants order the three. */
    @Test
    fun ruleChangeAndAttempt_inTheSameMinute_orderByTheStoredMsInstant() = runTest {
        val minuteStart = ((now - 3 * 60_000L) / 60_000L) * 60_000L
        val on = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-on", ruleId = "uuid",
            ruleChange = "ENABLED", occurredAtMinute = minuteStart / 60_000L,
            occurredAtMs = minuteStart + 5_000L,
            receivedAtMs = now - 10_000L, expiresAtMs = now + 1,
        )
        val off = on.copy(
            eventId = "evt-off", ruleChange = "DISABLED",
            occurredAtMs = minuteStart + 40_000L, receivedAtMs = now - 9_000L,
        )
        val blocked = PartnerAttemptAlert(
            pairId = "pair-1", eventId = "evt-blocked", text = "blocked:com.x",
            appLabel = null, occurredAtMs = minuteStart + 15_000L, expiresAtMs = now + 1,
        )
        val paired = source(ruleChangeRows = listOf(off, on), attemptRows = listOf(blocked))
            .source.load(now) as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                PartnerAlert.RuleChanged(RuleChange.DISABLED, minuteStart + 40_000L),
                PartnerAlert.AppActivity("com.x", false, minuteStart + 15_000L),
                PartnerAlert.RuleChanged(RuleChange.ENABLED, minuteStart + 5_000L),
            ),
            paired.ruleHistory,
        )
    }

    /** Owner directive 2026-11-10: a stored permission loss feeds both the week preview and
     *  the Rules & blocks history, exactly like a lifecycle row. */
    @Test
    fun protectionGaps_feedTheAlertsAndRuleHistory() = runTest {
        val gap = PartnerProtectionGap(
            pairId = "pair-1", eventId = "evt-1", capability = "A11Y",
            ruleNames = PartnerProtectionGap.encodeRuleNames(listOf("Watched by John Maingi")),
            occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
        )
        val paired = source(gapRows = listOf(gap)).source.load(now) as PartnerDashboardUi.Paired
        val expected = PartnerAlert.PermissionLost(
            MonitoringCapability.ACCESSIBILITY,
            listOf("Watched by John Maingi"),
            now - 60_000L,
        )
        assertEquals(expected, paired.alerts.recent.single())
        assertEquals(listOf(expected), paired.ruleHistory)
    }

    /** Owner battery 2026-11-12: a staged attempt (no chain row) still lands on Rules &
     *  blocks and in the week preview, with the sender's app label intact. */
    @Test
    fun stagedAttempts_feedTheAlertsAndRuleHistoryLikeLegacyRows() = runTest {
        val attempt = PartnerAttemptAlert(
            pairId = "pair-1", eventId = "evt-1", text = "blocked:com.x|Morning batch",
            appLabel = "Calculator", occurredAtMs = now - 60_000L,
            expiresAtMs = now + 86_400_000L,
        )
        val paired = source(attemptRows = listOf(attempt)).source.load(now) as PartnerDashboardUi.Paired
        val expected = PartnerAlert.AppActivity(
            target = "com.x", isOverride = false, atEpochMillis = now - 60_000L,
            batchLabel = "Morning batch", appLabel = "Calculator",
        )
        assertEquals(expected, paired.alerts.recent.single())
        assertEquals(listOf(expected), paired.ruleHistory)
    }

    /** Owner ask 2026-11-13: a staged consent revoke (no chain row, no text) still lands on
     *  Rules & blocks and in the week preview — the notification is no longer the only surface. */
    @Test
    fun stagedSharingRevokes_feedTheAlertsAndRuleHistory() = runTest {
        val revoke = PartnerSharingAlert(
            pairId = "pair-1", eventId = "evt-1",
            kind = EventPayload.TYPE_AVAILABILITY_SHARING_STOPPED, label = null,
            occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
        )
        val paired = source(sharingRows = listOf(revoke)).source.load(now) as PartnerDashboardUi.Paired
        val expected = PartnerAlert.SharingChanged(
            SharingChange.AVAILABILITY_STOPPED, now - 60_000L,
        )
        assertEquals(expected, paired.alerts.recent.single())
        assertEquals(listOf(expected), paired.ruleHistory)
    }

    /** Owner directive 2026-12-30: a browser alert delivered by push (no chain row, no
     *  mailbox document) lands on Rules & blocks and in the week preview — the tray
     *  notification is no longer the only surface. */
    @Test
    fun browserAlerts_feedTheAlertsAndRuleHistory() = runTest {
        val older = PartnerBrowserAlert(
            pairId = "pair-1", eventId = "evt-1", kind = BrowserAlertKind.UNINSTALL.wire,
            occurredAtMs = now - 120_000L, expiresAtMs = now + 86_400_000L,
        )
        val newer = PartnerBrowserAlert(
            pairId = "pair-1", eventId = "evt-2",
            kind = BrowserAlertKind.PRIVATE_WINDOW_LOST.wire,
            occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
        )
        // #220: a site-blocked row carries its host through to the alert row.
        val siteBlocked = PartnerBrowserAlert(
            pairId = "pair-1", eventId = "evt-3", kind = BrowserAlertKind.SITE_BLOCKED.wire,
            host = "instagram.com",
            occurredAtMs = now - 30_000L, expiresAtMs = now + 86_400_000L,
        )
        val paired = source(browserRows = listOf(siteBlocked, newer, older)).source.load(now)
            as PartnerDashboardUi.Paired
        val expected = listOf(
            PartnerAlert.BrowserAlert(
                BrowserAlertKind.SITE_BLOCKED, now - 30_000L, "instagram.com",
            ),
            PartnerAlert.BrowserAlert(BrowserAlertKind.PRIVATE_WINDOW_LOST, now - 60_000L),
            PartnerAlert.BrowserAlert(BrowserAlertKind.UNINSTALL, now - 120_000L),
        )
        assertEquals(expected, paired.alerts.recent)
        assertEquals(expected, paired.ruleHistory)
    }

    /** Rig finding 2026-11-15: a staged milestone (no chain row) lands in the week preview and
     *  the per-day chart — the dashboard used to show "Milestones met 7" with an empty feed. */
    @Test
    fun stagedRelapsesAndMilestones_feedTheAlertsAndChart() = runTest {
        val relapseAt = now - 2 * 86_400_000L
        val rows = listOf(
            PartnerActivityAlert(
                pairId = "pair-1", eventId = "evt-1", kind = EventPayload.TYPE_RELAPSE_RECORDED,
                habitLabel = "No porn", endedDays = 12, milestoneDay = null,
                occurredAtMs = relapseAt, expiresAtMs = now + 86_400_000L,
            ),
            PartnerActivityAlert(
                pairId = "pair-1", eventId = "evt-2", kind = EventPayload.TYPE_MILESTONE_REACHED,
                habitLabel = "No porn", endedDays = null, milestoneDay = 7,
                occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
            ),
        )
        val paired = source(activityRows = rows).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                PartnerAlert.Milestone("No porn", 7, now - 60_000L),
                PartnerAlert.Relapse("No porn", 12, relapseAt),
            ),
            paired.alerts.recent,
        )
        assertEquals(2, paired.alerts.weekCount)
        assertEquals(listOf(0, 0, 0, 0, 1, 0, 1), paired.alerts.dailyCounts)
        // The activity kinds are not rule activity — Rules & blocks history stays untouched.
        assertTrue(paired.ruleHistory.isEmpty())
    }

    private fun journalRow(pairId: String = "pair-1", requestedAt: Long = 500L) = UnpairState(
        pairId = pairId,
        role = UnpairState.ROLE_REQUESTER,
        partnerUid = "uid-2",
        messageId = "msg-1",
        senderKeyId = "my-key",
        requestEnvelope = byteArrayOf(7),
        delivered = true,
        ackSent = false,
        localShredded = true,
        requestedAtEpochMillis = requestedAt,
        confirmedAtEpochMillis = now,
    )

    @Test
    fun noEnrollment_readsAsUnpaired() = runTest {
        val ui = source(enrollments = emptyList()).source.load(now)
        assertEquals(PartnerDashboardUi.Unpaired, ui)
    }

    @Test
    fun noEnrollment_butTheKeystoreKeySurvives_readsAsWipeDetected() = runTest {
        // §8 Step 17 (AD-22): a wipe never leaves a journal row behind (the DB it lived in is
        // gone), and a key with no enrollment cannot be a legit unpair — the shred destroys
        // the key before deleting the enrollment.
        val ui = source(enrollments = emptyList(), priorPairingKeys = true).source.load(now)
        assertEquals(PartnerDashboardUi.WipeDetected, ui)
    }

    @Test
    fun wipeKeyWins_overAStaleJournalRow() = runTest {
        // Key present + no enrollment is a wipe by definition, whatever a surviving journal
        // row claims to remember — reporting it as a normal ending would misstate the loss.
        val ui = source(
            enrollments = emptyList(),
            journal = listOf(journalRow()),
            priorPairingKeys = true,
        ).source.load(now)
        assertEquals(PartnerDashboardUi.WipeDetected, ui)
    }

    @Test
    fun unopenableDatabase_readsAsWipeDetected_onlyWhenAPairingKeyExists() = runTest {
        // The plan's "fails to open/decrypt" branch: never strand the screen on Loading.
        val wiped = source(enrollmentsThrow = true, priorPairingKeys = true).source.load(now)
        assertEquals(PartnerDashboardUi.WipeDetected, wiped)

        // No key means nothing was ever paired — an empty read is honest, not a wipe.
        val neverPaired = source(enrollmentsThrow = true, priorPairingKeys = false).source.load(now)
        assertEquals(PartnerDashboardUi.Unpaired, neverPaired)
    }

    @Test
    fun endedJournal_stillReadsAsEnded_whenTheKeyWasShredded() = runTest {
        val ui = source(enrollments = emptyList(), journal = listOf(journalRow()))
            .source.load(now) as PartnerDashboardUi.Ended
        assertEquals(UnpairPhase.TERMINAL, ui.phase)
    }

    @Test
    fun latestEnrollment_wins() = runTest {
        val ui = source(
            enrollments = listOf(
                enrollment(pairId = "old-pair", partnerKeyId = "old-key", createdAt = 100L),
                enrollment(pairId = "new-pair", partnerKeyId = "new-key", createdAt = 200L),
            ),
        ).source.load(now) as PartnerDashboardUi.Paired
        assertEquals("new-key", ui.partnerKeyId)
        assertEquals(200L, ui.pairedAtEpochMillis)
    }

    @Test
    fun paired_healthy_carriesDecodedActivityAndTheWatermark() = runTest {
        val paired = source(
            enrollments = listOf(enrollment(watermark = now - 60_000L)),
            rows = listOf(row(now - 3_600_000L)),
            decode = { EventPayload(type = EventPayload.TYPE_ACTIVITY, text = "blocked:com.x") },
        ).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(PartnerChainStatus.HEALTHY, paired.chainStatus)
        assertEquals(SyncFreshness.FRESH, paired.freshness)
        assertEquals(now - 60_000L, paired.lastSyncedAtEpochMillis)
        assertEquals(listOf(PartnerAlert.AppActivity("com.x", false, now - 3_600_000L)), paired.alerts.recent)
        assertEquals(1, paired.alerts.todayCount)
    }

    @Test
    fun deniedPairingDocument_readsAsUnreachable() = runTest {
        val paired = source(pairingDeniedAt = { 42L })
            .source.load(now) as PartnerDashboardUi.Paired
        assertTrue(paired.pairingUnreachable)
    }

    @Test
    fun reachablePairing_isNotFlagged_andAFailedFlagReadReadsAsReachable() = runTest {
        val paired = source().source.load(now) as PartnerDashboardUi.Paired
        assertFalse(paired.pairingUnreachable)

        // A prefs read that throws degrades to "reachable" — the card is an accusation, so it
        // only ever appears on positive evidence.
        val throwing = source(pairingDeniedAt = { throw IllegalStateException("prefs locked") })
            .source.load(now) as PartnerDashboardUi.Paired
        assertFalse(throwing.pairingUnreachable)
    }

    @Test
    fun neverSynced_readsNever_andNullWatermark() = runTest {
        val paired = source().source.load(now) as PartnerDashboardUi.Paired
        assertEquals(SyncFreshness.NEVER, paired.freshness)
        assertEquals(null, paired.lastSyncedAtEpochMillis)
    }

    @Test
    fun aSuccessfulContactWithNoEvent_replacesNever_withTheContactTime() = runTest {
        // Owner report 2026-10-31: Check now answered "you're up to date" while the tile still
        // read "Never synced" — the mailbox watermark only moves when the partner shares
        // something. A server-answered pairing read must clear the verdict by itself.
        val paired = source(pairingContactAt = { now - 60_000L })
            .source.load(now) as PartnerDashboardUi.Paired

        assertEquals(SyncFreshness.FRESH, paired.freshness)
        assertEquals(now - 60_000L, paired.lastSyncedAtEpochMillis)
    }

    @Test
    fun theNewerOfContactAndWatermark_wins() = runTest {
        val contactNewer = source(
            enrollments = listOf(enrollment(watermark = now - 3_600_000L)),
            pairingContactAt = { now - 60_000L },
        ).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(now - 60_000L, contactNewer.lastSyncedAtEpochMillis)

        val watermarkNewer = source(
            enrollments = listOf(enrollment(watermark = now - 3_600_000L)),
            pairingContactAt = { now - 7_200_000L },
        ).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(now - 3_600_000L, watermarkNewer.lastSyncedAtEpochMillis)
    }

    @Test
    fun aThrowingContactRead_fallsBackToTheWatermark() = runTest {
        val paired = source(
            enrollments = listOf(enrollment(watermark = now - 60_000L)),
            pairingContactAt = { throw IllegalStateException("prefs locked") },
        ).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(now - 60_000L, paired.lastSyncedAtEpochMillis)
    }

    @Test
    fun tamperSuspectedHead_readsUnverified() = runTest {
        val paired = source(head = head(ChainHead.REPAIR_TAMPER_SUSPECTED))
            .source.load(now) as PartnerDashboardUi.Paired
        assertEquals(PartnerChainStatus.UNVERIFIED, paired.chainStatus)
    }

    @Test
    fun forkedHead_readsUnverified() = runTest {
        val paired = source(head = head(forked = true)).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(PartnerChainStatus.UNVERIFIED, paired.chainStatus)
    }

    @Test
    fun repairPending_readsCatchingUp_andMissingHead_readsHealthy() = runTest {
        val repairing = source(head = head(ChainHead.REPAIR_PENDING))
            .source.load(now) as PartnerDashboardUi.Paired
        assertEquals(PartnerChainStatus.CATCHING_UP, repairing.chainStatus)

        val absent = source(head = null).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(PartnerChainStatus.HEALTHY, absent.chainStatus)
    }

    @Test
    fun undecodableRows_areSkipped_andNonActivityPayloadsNeverBecomeAlerts() = runTest {
        val paired = source(
            rows = listOf(row(now), row(now), row(now)),
            decode = { null },
        ).source.load(now) as PartnerDashboardUi.Paired
        assertTrue(paired.alerts.recent.isEmpty())
        assertEquals(0, paired.alerts.todayCount)
    }

    @Test
    fun decoderKeyMaterialFailure_degradesToEmptyActivity_notAFailedLoad() = runTest {
        val paired = source(rows = listOf(row(now)), decoderForThrows = true)
            .source.load(now) as PartnerDashboardUi.Paired
        assertTrue(paired.alerts.recent.isEmpty())
    }

    @Test
    fun receivedReadFailure_stillRendersPaired() = runTest {
        val paired = source(rowsThrow = true).source.load(now) as PartnerDashboardUi.Paired
        assertTrue(paired.alerts.recent.isEmpty())
    }

    @Test
    fun activityRead_isBoundedToTheLastWeek() = runTest {
        val recording = source()
        recording.source.load(now)
        assertEquals(listOf(now - weekMillis), recording.sinceArgs)
    }

    /** §8 Step 18 / §9 row 461: a recent relay rejection is a distinct dashboard state — not
     *  the network-failure copy — and a failed read never fabricates one. */
    @Test
    fun rateLimitRejections_surfaceDistinctly_andAFailedReadDoesNot() = runTest {
        val rejected = source(rejectionsSince = 1).source.load(now) as PartnerDashboardUi.Paired
        assertTrue(rejected.rateLimitedRecently)

        val clean = source(rejectionsSince = 0).source.load(now) as PartnerDashboardUi.Paired
        assertFalse(clean.rateLimitedRecently)

        val failed = source(rejectionsThrow = true).source.load(now) as PartnerDashboardUi.Paired
        assertFalse("an unreadable outbox is not evidence of a rejection", failed.rateLimitedRecently)
    }

    // ---- §19.5 multi-user: one partner, several supported users ----

    /**
     * Item 2: with the pick honored, *every* stream reads the selected pair — head, envelopes,
     * approvals, rejections — never an implicit "the" enrollment.
     */
    @Test
    fun selectingAUser_scopesEveryStreamToThatPair() = runTest {
        val recording = source(
            enrollments = listOf(
                enrollment(pairId = "pair-old", partnerKeyId = "old-key", createdAt = 100L, watermark = now - 60_000L),
                enrollment(pairId = "pair-new", partnerKeyId = "new-key", createdAt = 200L, watermark = null),
            ),
            headByPair = mapOf("pair-old" to head(pairId = "pair-old", forked = true)),
            rowsByPair = mapOf("pair-old" to listOf(row(now - 3_600_000L, pairId = "pair-old"))),
            approvalRows = listOf(approval(requestEventId = "req-old", pairId = "pair-old")),
            rejectionsByPair = mapOf("pair-old" to 1),
            decode = { EventPayload(type = EventPayload.TYPE_ACTIVITY, text = "blocked:com.x") },
        )

        val picked = recording.source.load(now, selectedPairId = "pair-old") as PartnerDashboardUi.Paired

        assertEquals("pair-old", picked.pairId)
        assertEquals("old-key", picked.partnerKeyId)
        assertEquals(now - 60_000L, picked.lastSyncedAtEpochMillis)
        assertEquals(PartnerChainStatus.UNVERIFIED, picked.chainStatus) // pair-old's forked head
        assertEquals(listOf(PartnerAlert.AppActivity("com.x", false, now - 3_600_000L)), picked.alerts.recent)
        assertEquals(listOf("req-old"), picked.approvals.map { it.requestEventId })
        assertTrue(picked.rateLimitedRecently)

        assertEquals(listOf("pair-old"), recording.headPairIds)
        assertEquals(listOf("pair-old"), recording.sincePairIds)
        assertEquals(listOf("pair-old"), recording.approvalPairIds)
        assertEquals(listOf("pair-old"), recording.rejectionPairIds)
    }

    /** Item 2, the other half: the streams must *change* when the pick changes — a cached or
     *  shared read would show the same watermark for both. */
    @Test
    fun switchingUsers_changesTheScopedData() = runTest {
        val recording = source(
            enrollments = listOf(
                enrollment(pairId = "pair-a", partnerKeyId = "key-a", createdAt = 100L, watermark = now - 60_000L),
                enrollment(pairId = "pair-b", partnerKeyId = "key-b", createdAt = 200L, watermark = null),
            ),
            rejectionsByPair = mapOf("pair-a" to 1),
        )

        val a = recording.source.load(now, selectedPairId = "pair-a") as PartnerDashboardUi.Paired
        assertEquals(SyncFreshness.FRESH, a.freshness)
        assertTrue(a.rateLimitedRecently)

        val b = recording.source.load(now, selectedPairId = "pair-b") as PartnerDashboardUi.Paired
        assertEquals("key-b", b.partnerKeyId)
        assertEquals(SyncFreshness.NEVER, b.freshness)
        assertNull(b.lastSyncedAtEpochMillis)
        assertFalse(b.rateLimitedRecently)
    }

    /** Item 1: default is the most recently activated; a pick that no longer exists (the user
     *  was unpaired, or the roster shrank) falls back rather than blanking the screen. */
    @Test
    fun nullOrStaleSelection_fallsBackToTheMostRecentlyActivated() = runTest {
        val recording = source(
            enrollments = listOf(
                enrollment(pairId = "pair-old", partnerKeyId = "old-key", createdAt = 100L),
                enrollment(pairId = "pair-new", partnerKeyId = "new-key", createdAt = 200L),
            ),
        )

        assertEquals("pair-new", (recording.source.load(now) as PartnerDashboardUi.Paired).pairId)
        assertEquals(
            "pair-new",
            (recording.source.load(now, selectedPairId = "pair-gone") as PartnerDashboardUi.Paired).pairId,
        )
    }

    /** Item 1/3: the roster carries every supported user, newest first, with the label the
     *  dashboard should render — and the selected user's label is the one on screen. */
    @Test
    fun roster_listsEveryUserNewestFirst_andTheSelectionCarriesItsOwnLabel() = runTest {
        val enrollments = listOf(
            enrollment(pairId = "pair-old", createdAt = 100L, label = "Ana"),
            enrollment(pairId = "pair-new", createdAt = 200L, label = null),
        )

        val byDefault = source(enrollments = enrollments).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(listOf("pair-new", "pair-old"), byDefault.users.map { it.pairId })
        assertEquals(listOf(null, "Ana"), byDefault.users.map { it.label })
        assertNull("no label is never invented", byDefault.partnerLabel)

        val picked = source(enrollments = enrollments).source.load(now, selectedPairId = "pair-old")
            as PartnerDashboardUi.Paired
        assertEquals("Ana", picked.partnerLabel)
    }

    /**
     * Item 4 at the read-model level: unpairing one of two leaves the survivor on the dashboard.
     * The journal row for the gone pair must not be mistaken for "the pairing ended", and the
     * selection must not strand on the dead pair.
     */
    @Test
    fun unpairingOneOfTwo_leavesTheSurvivorVisible() = runTest {
        val recording = source(
            enrollments = listOf(enrollment(pairId = "pair-b", partnerKeyId = "key-b", createdAt = 200L)),
            journal = listOf(journalRow(pairId = "pair-a", requestedAt = 500L)),
        )

        val paired = recording.source.load(now) as PartnerDashboardUi.Paired
        assertEquals("pair-b", paired.pairId)
        assertEquals(listOf("pair-b"), paired.users.map { it.pairId })

        // The unpair flow releases the pick: a selection pointing at the dead pair degrades to
        // the survivor, not to Ended.
        val afterUnpair = recording.source.load(now, selectedPairId = "pair-a") as PartnerDashboardUi.Paired
        assertEquals("pair-b", afterUnpair.pairId)
    }

    /** Every stream failing independently, scoped to a non-default pick, still renders the
     *  selected user rather than falling back to another one. */
    @Test
    fun failedStreams_onASelectedPair_stillNameThatPair() = runTest {
        val recording = source(
            enrollments = listOf(
                enrollment(pairId = "pair-old", createdAt = 100L),
                enrollment(pairId = "pair-new", createdAt = 200L),
            ),
            rowsThrow = true,
            approvalsThrow = true,
            rejectionsThrow = true,
        )

        val paired = recording.source.load(now, selectedPairId = "pair-old") as PartnerDashboardUi.Paired
        assertEquals("pair-old", paired.pairId)
        assertEquals(listOf("pair-old"), recording.approvalPairIds)
        assertTrue(paired.approvals.isEmpty())
        assertFalse(paired.rateLimitedRecently)
    }

    // --- Step 7: the partner's monitoring read-out (§8.13) -----------------------------------

    private fun snapshot(
        state: String = "ACTIVE",
        bucket: String = "UNDER_1H",
        receivedAt: Long = now - 60_000L,
        capabilities: String? = null,
    ) = PartnerMonitoringSnapshot(
        pairId = "pair-1",
        monitoringState = state,
        outboxAgeBucket = bucket,
        snapshotInstallGeneration = "gen-a",
        latestRelationshipSeq = 3,
        snapshotEventSequence = 2,
        occurredAtMinute = 1,
        receivedAtMs = receivedAt,
        capabilities = capabilities,
    )

    @Test
    fun monitoringSnapshot_isMapped_andAStaleOneReadsUnknown() = runTest {
        val fresh = source(monitoring = { snapshot() }).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(MonitoringState.ACTIVE, fresh.monitoring!!.state)
        assertFalse(fresh.monitoring!!.stale)
        assertEquals(now - 60_000L, fresh.monitoring!!.lastReportAtEpochMillis)
        assertFalse(fresh.monitoring!!.updatesDelayed)

        val stale = source(
            monitoring = {
                snapshot(receivedAt = now - PartnerDashboardSource.MONITORING_STALE_MILLIS - 1)
            },
        ).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(
            "a stale snapshot is never carried forward as ACTIVE",
            MonitoringState.UNKNOWN,
            stale.monitoring!!.state,
        )
        assertTrue(stale.monitoring!!.stale)

        assertNull(
            "no snapshot ever received hides the card",
            (source().source.load(now) as PartnerDashboardUi.Paired).monitoring,
        )
    }

    @Test
    fun updatesDelayed_isClaimedOnlyForTheOldBuckets() = runTest {
        suspend fun ui(bucket: String) =
            (source(monitoring = { snapshot(bucket = bucket) }).source.load(now)
                as PartnerDashboardUi.Paired).monitoring!!

        assertFalse(ui("UNDER_1H").updatesDelayed)
        assertFalse(ui("ONE_TO_SIX_HOURS").updatesDelayed)
        assertTrue(ui("SIX_TO_TWENTY_FOUR_HOURS").updatesDelayed)
        assertTrue(ui("OVER_TWENTY_FOUR_HOURS").updatesDelayed)
        assertFalse("an unparseable bucket is not evidence of delay", ui("NOT_A_BUCKET").updatesDelayed)
    }

    /** Owner report 2026-12-27 (#158/#159): the Limited card explains itself from the grants
     *  the latest snapshot does not hold — with the live rules they affect — never from a
     *  stored gap row whose old timestamp read "5d ago" under a fresh pill. */
    @Test
    fun missingCapabilities_comeFromTheLatestSnapshot_andTheLiveRuleFeed() = runTest {
        val appRule = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-app", ruleId = "rule-app",
            ruleChange = RuleChange.ASSIGNED.wire, ruleLabel = "Instagram",
            ruleTargetType = RuleTargetType.APP.wire,
            occurredAtMinute = (now - 120_000L) / 60_000L,
            receivedAtMs = now - 120_000L, expiresAtMs = now + 1,
        )
        val staleGap = PartnerProtectionGap(
            pairId = "pair-1", eventId = "evt-old", capability = "A11Y",
            ruleNames = PartnerProtectionGap.encodeRuleNames(listOf("Old rule")),
            occurredAtMs = now - 5 * 86_400_000L, expiresAtMs = now + 86_400_000L,
        )
        val a11yGap = PartnerProtectionGap(
            pairId = "pair-1", eventId = "evt-a11y", capability = "A11Y",
            cause = AccessibilityGapCause.GRANT_OFF.wire,
            ruleNames = PartnerProtectionGap.encodeRuleNames(listOf("Stale name")),
            occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
        )

        // A held-again grant is history: the capability is in the snapshot, so its old gap row
        // cannot explain the card; only the one grant really missing does.
        val recovered = source(
            monitoring = {
                snapshot(
                    state = "DEGRADED",
                    capabilities = MonitoringCapability.encodeSet(
                        setOf(
                            MonitoringCapability.ACCESSIBILITY,
                            MonitoringCapability.USAGE_ACCESS,
                            MonitoringCapability.OVERLAY,
                        ),
                    ),
                )
            },
            ruleChangeRows = listOf(appRule),
            gapRows = listOf(staleGap, a11yGap),
        ).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(
            listOf(MissingCapabilityUi(MonitoringCapability.WEBSITE_FILTER)),
            recovered.monitoring!!.missingCapabilities,
        )

        val missing = source(
            monitoring = {
                snapshot(
                    state = "DEGRADED",
                    capabilities = MonitoringCapability.encodeSet(
                        setOf(MonitoringCapability.USAGE_ACCESS, MonitoringCapability.OVERLAY),
                    ),
                )
            },
            ruleChangeRows = listOf(appRule),
            gapRows = listOf(a11yGap),
        ).source.load(now) as PartnerDashboardUi.Paired
        assertEquals(
            listOf(
                // Names come from the live rule feed, not the stored gap row; the v4 cause
                // still rides the newest gap row since the snapshot carries no cause column.
                MissingCapabilityUi(
                    MonitoringCapability.ACCESSIBILITY,
                    listOf("Instagram"),
                    AccessibilityGapCause.GRANT_OFF,
                ),
                MissingCapabilityUi(MonitoringCapability.WEBSITE_FILTER),
            ),
            missing.monitoring!!.missingCapabilities,
        )

        val healthy = source(
            monitoring = {
                snapshot(capabilities = MonitoringCapability.encodeSet(MonitoringCapability.entries.toSet()))
            },
        ).source.load(now) as PartnerDashboardUi.Paired
        assertTrue(healthy.monitoring!!.missingCapabilities.isEmpty())
    }

    /** A pre-v3 sender states no held set: the newest gap row stays the only evidence. */
    @Test
    fun missingCapabilities_fallBackToTheNewestGapRow_forAPreV3Sender() = runTest {
        val gap = PartnerProtectionGap(
            pairId = "pair-1", eventId = "evt-1", capability = "A11Y",
            ruleNames = PartnerProtectionGap.encodeRuleNames(listOf("Watched by John Maingi")),
            occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
        )
        val paired = source(
            monitoring = { snapshot(state = "DEGRADED") },
            gapRows = listOf(gap),
        ).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                MissingCapabilityUi(
                    MonitoringCapability.ACCESSIBILITY,
                    listOf("Watched by John Maingi"),
                    null,
                ),
            ),
            paired.monitoring!!.missingCapabilities,
        )
    }

    /** A newer sender's unknown grant token voids the whole held set, not just that token —
     *  the decoder refuses a partial read, so the card falls back like a pre-v3 snapshot. */
    @Test
    fun missingCapabilities_fallBackWhenASenderNamesAnUnknownGrant() = runTest {
        val gap = PartnerProtectionGap(
            pairId = "pair-1", eventId = "evt-1", capability = "VPN",
            ruleNames = PartnerProtectionGap.encodeRuleNames(listOf("Instagram")),
            occurredAtMs = now - 60_000L, expiresAtMs = now + 86_400_000L,
        )
        val paired = source(
            monitoring = { snapshot(state = "DEGRADED", capabilities = "A11Y,USAGE,OVERLAY,VPN,FUTURE_GRANT") },
            gapRows = listOf(gap),
        ).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                MissingCapabilityUi(
                    MonitoringCapability.WEBSITE_FILTER,
                    listOf("Instagram"),
                    null,
                ),
            ),
            paired.monitoring!!.missingCapabilities,
        )
    }

    /** The empty held set is a real state ("no grants held"), not a missing field: every
     *  capability is reported missing, wire-sorted, and only matching-rule names ride along. */
    @Test
    fun missingCapabilities_readsTheEmptyHeldSetAsEveryGrantMissing() = runTest {
        val appRule = PartnerRuleChange(
            pairId = "pair-1", eventId = "evt-app", ruleId = "rule-app",
            ruleChange = RuleChange.ASSIGNED.wire, ruleLabel = "Instagram",
            ruleTargetType = RuleTargetType.APP.wire,
            occurredAtMinute = (now - 120_000L) / 60_000L,
            receivedAtMs = now - 120_000L, expiresAtMs = now + 1,
        )
        val paired = source(
            monitoring = { snapshot(state = "DEGRADED", capabilities = "") },
            ruleChangeRows = listOf(appRule),
        ).source.load(now) as PartnerDashboardUi.Paired

        assertEquals(
            listOf(
                MissingCapabilityUi(MonitoringCapability.ACCESSIBILITY, listOf("Instagram")),
                MissingCapabilityUi(MonitoringCapability.OVERLAY, listOf("Instagram")),
                MissingCapabilityUi(MonitoringCapability.USAGE_ACCESS, listOf("Instagram")),
                MissingCapabilityUi(MonitoringCapability.WEBSITE_FILTER),
            ),
            paired.monitoring!!.missingCapabilities,
        )
    }

    // --- Reach-out dialog naming (owner mandate 2026-10-04, Q4) ------------------------------

    @Test
    fun targetPartnerName_followsTheSameTargetRuleAsTheSend() = runTest {
        val recording = source(
            enrollments = listOf(
                enrollment(pairId = "pair-old", createdAt = 100L, label = "Alex"),
                enrollment(pairId = "pair-new", createdAt = 200L, label = "Sam"),
            ),
        )

        assertEquals("no pick -> the newest pairing, exactly like the sender", "Sam", recording.source.targetPartnerName())
        assertEquals("a live pick wins", "Alex", recording.source.targetPartnerName("pair-old"))
        assertEquals("a stale pick degrades to newest, never to nothing", "Sam", recording.source.targetPartnerName("pair-gone"))
    }

    @Test
    fun targetPartnerName_degradesLikeTheScreen_neverThrows() = runTest {
        assertEquals(null, source(enrollments = emptyList()).source.targetPartnerName())
        assertEquals(null, source(enrollmentsThrow = true).source.targetPartnerName())
        assertEquals(
            "a label-less partner falls back to the key fragment, not a fabricated name",
            "partner-key",
            source(enrollments = listOf(enrollment(label = null))).source.targetPartnerName(),
        )
    }

    @Test
    fun reachOutTargets_putsTheTargetFirst_andListsEveryPartnerOnce() = runTest {
        val recording = source(
            enrollments = listOf(
                enrollment(pairId = "pair-old", createdAt = 100L, label = "Alex"),
                enrollment(pairId = "pair-new", createdAt = 200L, label = "Sam"),
            ),
        )

        assertEquals(
            "the default choice is exactly the pre-picker §19.5 target",
            listOf(
                ReachOutTarget("pair-new", "Sam", 200L),
                ReachOutTarget("pair-old", "Alex", 100L),
            ),
            recording.source.reachOutTargets(),
        )
        assertEquals(
            "a live pick moves to the front; the rest stay newest-first",
            listOf(
                ReachOutTarget("pair-old", "Alex", 100L),
                ReachOutTarget("pair-new", "Sam", 200L),
            ),
            recording.source.reachOutTargets("pair-old"),
        )
        assertEquals(
            "a stale pick degrades to the newest target, never to nothing",
            listOf(
                ReachOutTarget("pair-new", "Sam", 200L),
                ReachOutTarget("pair-old", "Alex", 100L),
            ),
            recording.source.reachOutTargets("pair-gone"),
        )
        assertEquals(emptyList<ReachOutTarget>(), source(enrollments = emptyList()).source.reachOutTargets())
        assertEquals(emptyList<ReachOutTarget>(), source(enrollmentsThrow = true).source.reachOutTargets())
    }
}
