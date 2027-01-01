package com.example.myexodus.ui.partner

import com.example.myexodus.accountability.serialization.AccessibilityGapCause
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.serialization.RuleChange
import com.example.myexodus.accountability.serialization.RuleIdentity
import com.example.myexodus.accountability.serialization.RuleSchedule
import com.example.myexodus.accountability.state.ApprovalRequest
import com.example.myexodus.accountability.state.ChainHead
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.accountability.sync.PartnerPushParser
import com.example.myexodus.data.db.entity.PartnerActivityAlert
import com.example.myexodus.data.db.entity.PartnerAttemptAlert
import com.example.myexodus.data.db.entity.PartnerBrowserAlert
import com.example.myexodus.data.db.entity.PartnerProtectionGap
import com.example.myexodus.data.db.entity.PartnerRuleChange
import com.example.myexodus.data.db.entity.PartnerSharingAlert
import com.example.myexodus.recovery.RecoveryMirror
import com.example.myexodus.ui.PillTone
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit

/**
 * Pure presentation logic for the partner dashboard (plan §7 item 12 / FR3). No Android or
 * crypto dependencies — the screen wires these to real state; the JVM suite pins the mapping.
 */

/** Staleness buckets for the "last synced" line. There is deliberately no LIVE state: the
 *  cadence is best-effort by design (AD-05), so the copy never promises real-time delivery. */
enum class SyncFreshness { NEVER, FRESH, AGING, STALE }

private const val FRESH_WINDOW_MILLIS = 60 * 60 * 1000L
private const val AGING_WINDOW_MILLIS = 24 * 60 * 60 * 1000L

/** A clock-skewed (future) timestamp reads FRESH, never STALE — an over-eager "delayed"
 *  warning would be the dishonest direction. */
fun syncFreshness(lastSyncedAtMillis: Long?, nowMillis: Long): SyncFreshness = when {
    lastSyncedAtMillis == null -> SyncFreshness.NEVER
    nowMillis - lastSyncedAtMillis < FRESH_WINDOW_MILLIS -> SyncFreshness.FRESH
    nowMillis - lastSyncedAtMillis < AGING_WINDOW_MILLIS -> SyncFreshness.AGING
    else -> SyncFreshness.STALE
}

/** Relative-age bucket; the screen owns the localized copy (strings.xml), not this file. */
sealed interface RelativeTime {
    data object JustNow : RelativeTime
    data class Minutes(val value: Long) : RelativeTime
    data class Hours(val value: Long) : RelativeTime
    data class Days(val value: Long) : RelativeTime

    /** Older than a week: show the actual date. */
    data class Older(val epochMillis: Long) : RelativeTime
}

fun relativeTime(
    nowMillis: Long,
    thenMillis: Long,
    zone: ZoneId = ZoneId.systemDefault(),
): RelativeTime {
    val delta = nowMillis - thenMillis
    return when {
        delta < 60_000L -> RelativeTime.JustNow
        delta < 60 * 60_000L -> RelativeTime.Minutes(delta / 60_000L)
        delta < 24 * 60 * 60_000L -> RelativeTime.Hours(delta / (60 * 60_000L))
        else -> {
            // Days are calendar days, not 24-hour floors: an elapsed floor made two rows of
            // the same date read "1d ago" and "2d ago" on the same day (owner report 2026-12-20).
            val days = ChronoUnit.DAYS.between(
                Instant.ofEpochMilli(thenMillis).atZone(zone).toLocalDate(),
                Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate(),
            )
            when {
                days < 1 -> RelativeTime.Hours(delta / (60 * 60_000L))
                days < 7 -> RelativeTime.Days(days)
                else -> RelativeTime.Older(thenMillis)
            }
        }
    }
}

/**
 * The partner's received chain mapped from its repair state (§9 rows 457-458). INCOMPLETE is
 * the neutral "some history could not be synced" state; UNVERIFIED (TAMPER_SUSPECTED / a
 * forked head) is visually distinct and blocks trust — the two are never conflated.
 */
enum class PartnerChainStatus { HEALTHY, CATCHING_UP, INCOMPLETE, UNVERIFIED }

fun chainStatusFor(repairState: String, forked: Boolean): PartnerChainStatus = when {
    forked || repairState == ChainHead.REPAIR_TAMPER_SUSPECTED -> PartnerChainStatus.UNVERIFIED
    repairState in ChainHead.ACTIVE_REPAIR_STATES -> PartnerChainStatus.CATCHING_UP
    repairState == ChainHead.REPAIR_CHAIN_INCOMPLETE -> PartnerChainStatus.INCOMPLETE
    else -> PartnerChainStatus.HEALTHY
}

/** One received activity event, decoded. Sealed so a new activity kind cannot silently render
 *  with another kind's copy: [AppActivity] carries the blocked package, [Recovery] the coarse
 *  technique id + outcome the mirror ships (W5) — never notes or intensity. */
sealed interface PartnerAlert {
    val atEpochMillis: Long

    data class AppActivity(
        val target: String,
        val isOverride: Boolean,
        override val atEpochMillis: Long,
        /** The named batch the rule belongs to; null for a standalone rule (v2 attempt text
         *  carries it after a `|`). */
        val batchLabel: String? = null,
        /** The sender's own name for the app (optional wire key): lets a receiver without the
         *  app installed show "AnkiDroid" rather than `com.ichi2.anki`. */
        val appLabel: String? = null,
    ) : PartnerAlert

    data class Recovery(
        val technique: String,
        val outcome: String,
        override val atEpochMillis: Long,
    ) : PartnerAlert

    /** Wire v2 (ADR #134): a shared relapse — the streak's own name ([habitLabel], null on
     *  pre-v2 bodies) and the displayed day-count of the streak it ended ([endedDays] —
     *  completed whole days, floored at 1, ADR #176). */
    data class Relapse(
        val habitLabel: String?,
        val endedDays: Int?,
        override val atEpochMillis: Long,
    ) : PartnerAlert

    /** Wire v2: a milestone the partner reached — the day and the streak's name. */
    data class Milestone(
        val habitLabel: String?,
        val milestoneDay: Int?,
        override val atEpochMillis: Long,
    ) : PartnerAlert

    /** §8.4 RULE_CONTROL: the change verb plus the wire-v2 identity of what changed (a rule
     *  label, or a named batch with its item count). A pre-v2 row carries no identity and
     *  renders the generic copy. */
    data class RuleChanged(
        val change: RuleChange,
        override val atEpochMillis: Long,
        val identity: RuleIdentity? = null,
        /** OPD #48: the rule's schedule at occurrence time; null on thin/legacy rows. */
        val schedule: RuleSchedule? = null,
        /** UPDATED rows: the schedule before the edit, when the sender captured it. */
        val previousSchedule: RuleSchedule? = null,
    ) : PartnerAlert

    /** Owner ask 2026-11-10: a grant the partner's phone lost while a rule they assigned this
     *  device needs it — the feed/Rules half of the permission-lost notification. One row per
     *  lost grant, naming the affected rules. */
    data class PermissionLost(
        val capability: MonitoringCapability,
        val ruleNames: List<String>,
        override val atEpochMillis: Long,
        /** Wire v4: why ACCESSIBILITY is missing; null on older senders and other grants. */
        val cause: AccessibilityGapCause? = null,
    ) : PartnerAlert

    /** Owner ask 2026-11-13: a sharing switch was turned off — the feed/Rules half of the
     *  revoke notification, which until now was the only surface. [label] names the streak on
     *  a streak revoke; the profile-wide switches carry none. */
    data class SharingChanged(
        val change: SharingChange,
        override val atEpochMillis: Long,
        val label: String? = null,
    ) : PartnerAlert

    /** Owner directive 2026-12-30: a desktop-browser alert (removal signal, host access lost,
     *  private window lost) recorded when its push landed — the feed/Rules half of the browser
     *  notification, which until now was the only surface. The row opens Rules & blocks.
     *  #220 adds SITE_BLOCKED with [host] — the personal-rule site the laptop browser
     *  blocked. */
    data class BrowserAlert(
        val kind: BrowserAlertKind,
        override val atEpochMillis: Long,
        val host: String? = null,
    ) : PartnerAlert
}

/** The desktop-browser alert kinds this build can name; wire tokens are exactly the push's
 *  closed `kind` vocabulary. An unknown kind (a newer server) is dropped rather than rendered
 *  as a wrong alert. */
enum class BrowserAlertKind(val wire: String) {
    UNINSTALL(PartnerPushParser.KIND_BROWSER_UNINSTALL),
    HOST_ACCESS_LOST(PartnerPushParser.KIND_HOST_ACCESS_LOST),
    PRIVATE_WINDOW_LOST(PartnerPushParser.KIND_PRIVATE_WINDOW_LOST),
    SITE_BLOCKED(PartnerPushParser.KIND_SITE_BLOCKED),
    ;

    companion object {
        fun fromWire(value: String): BrowserAlertKind? = entries.firstOrNull { it.wire == value }
    }
}

/** A stored browser-alert row as a feed entry. */
fun browserAlert(row: PartnerBrowserAlert): PartnerAlert? =
    BrowserAlertKind.fromWire(row.kind)?.let {
        PartnerAlert.BrowserAlert(it, row.occurredAtMs, row.host)
    }

/** The consent revokes this build can name; an unknown wire kind (a newer sender) is dropped
 *  rather than rendered as a wrong switch. [accountabilityPaused] is not a revoke: it is the
 *  owner's account signing out, announced at the moment delivery stops. */
enum class SharingChange(val wire: String) {
    STREAK_STOPPED(EventPayload.TYPE_STREAK_SHARING_STOPPED),
    CHECKINS_STOPPED(EventPayload.TYPE_CHECKINS_SHARING_STOPPED),
    AVAILABILITY_STOPPED(EventPayload.TYPE_AVAILABILITY_SHARING_STOPPED),
    ACCOUNTABILITY_PAUSED(EventPayload.TYPE_ACCOUNTABILITY_PAUSED),
    ;

    companion object {
        fun fromWire(value: String): SharingChange? = entries.firstOrNull { it.wire == value }
    }
}

/** A stored staged-revoke row as a feed entry. */
fun sharingAlert(row: PartnerSharingAlert): PartnerAlert? =
    SharingChange.fromWire(row.kind)?.let {
        PartnerAlert.SharingChanged(it, row.occurredAtMs, row.label)
    }

/**
 * Owner ruling 2026-11-15 (#246): while the newest thing the partner has heard is the
 * sender's sign-out pause, the dashboard says "paused" outright — an aging timestamp alone
 * reads as ordinary silence. Any later received event clears it, so no resume event is
 * needed; the paused state is derived here, never persisted.
 */
fun stillPausedSince(pauseAtMillis: Long?, newestAlertAtMillis: Long?): Long? =
    pauseAtMillis?.takeIf { newestAlertAtMillis == null || it >= newestAlertAtMillis }

/** A stored protection-gap row as a feed entry; an unknown grant token (a newer sender's
 *  capability this build cannot name) is dropped rather than rendered as a wrong one. */
fun protectionGapAlert(row: PartnerProtectionGap): PartnerAlert? =
    MonitoringCapability.fromWire(row.capability)?.let {
        PartnerAlert.PermissionLost(
            it,
            row.ruleNameList(),
            row.occurredAtMs,
            row.cause?.let(AccessibilityGapCause::fromWire),
        )
    }

/**
 * ADR #326: gap rows outlive recovery, so a "why Limited" card may only cite a gap whose
 * capability the latest snapshot still holds absent. Since owner report 2026-12-27 the
 * dashboard reads the missing grants straight off the snapshot; this remains the fallback for
 * a pre-v3 sender whose report states no held set, which keeps the newest row.
 */
fun currentProtectionGap(
    history: List<PartnerAlert>,
    held: Set<MonitoringCapability>?,
): PartnerAlert.PermissionLost? = history
    .filterIsInstance<PartnerAlert.PermissionLost>()
    .filter { gap -> held == null || gap.capability !in held }
    .maxByOrNull { it.atEpochMillis }

/** A stored RULE_CONTROL row as a feed entry; an unknown verb (a newer sender) is dropped
 *  rather than rendered as a wrong one. */
fun ruleChangeAlert(row: PartnerRuleChange): PartnerAlert? =
    RuleChange.fromWire(row.ruleChange)?.let {
        PartnerAlert.RuleChanged(
            it,
            row.occurredAtMs ?: row.occurredAtMinute * 60_000L,
            row.ruleIdentityOrNull(),
            row.ruleScheduleOrNull(),
            row.rulePreviousScheduleOrNull(),
        )
    }

/**
 * One rule as the Rules & blocks page's "Current rules" block states it (owner directive
 * 2027-01-01): the rule's latest known state, folded from its change rows so the partner sees
 * how it blocks, when it is active and when it ends without scrolling back to the created
 * row. [paused] is the latest verb (turned off); rules deleted, unassigned or expired are
 * gone from the list and live only in the history. [schedule] is the newest row that carried
 * one (created/assigned/updated carry it, the pause/resume verbs do not); null when no row
 * ever shared a schedule (legacy sender, or a batch whose apps use different settings). Its
 * end date is cleared when the latest verb is ENABLED past that end: the sender drops a
 * lapsed end date on resume (#18 ruling), so the shared end is stale.
 */
data class PartnerRuleUi(
    val ruleId: String,
    val identity: RuleIdentity?,
    val paused: Boolean,
    val schedule: RuleSchedule?,
    val lastChange: RuleChange,
    val lastChangeAtEpochMillis: Long,
)

/**
 * Folds the 30-day rule-change feed into one current entry per rule still assigned. Unknown
 * verbs are dropped exactly as [ruleChangeAlert] drops them; the newest effective time wins
 * (sender ms when stored, else the wire minute), arrival order breaking ties. Sorted by label
 * (thin identity-less rows last) so the block reads as a lookup.
 */
fun currentRuleSummaries(rows: List<PartnerRuleChange>): List<PartnerRuleUi> =
    rows.mapNotNull { row -> RuleChange.fromWire(row.ruleChange)?.let { row to it } }
        .groupBy { it.first.ruleId }
        .mapNotNull { (ruleId, entries) ->
            val ordered = entries.sortedWith(
                compareByDescending<Pair<PartnerRuleChange, RuleChange>> {
                    it.first.occurredAtMs ?: it.first.occurredAtMinute * 60_000L
                }.thenByDescending { it.first.receivedAtMs },
            )
            val (latestRow, latestChange) = ordered.first()
            if (latestChange in REMOVED_RULE_CHANGES) return@mapNotNull null
            val latestAt = latestRow.occurredAtMs ?: latestRow.occurredAtMinute * 60_000L
            // #18 resume ruling: the sender clears a lapsed end date when it resumes an expired
            // rule, and the ENABLED verb carries no schedule — an enable past the inherited end
            // means the end is gone (else the rule would have expired instead).
            val schedule = ordered.firstNotNullOfOrNull { it.first.ruleScheduleOrNull() }?.let {
                if (latestChange == RuleChange.ENABLED && it.expiresAtMs > 0 && latestAt > it.expiresAtMs) {
                    it.copy(expiresAtMs = 0L)
                } else {
                    it
                }
            }
            PartnerRuleUi(
                ruleId = ruleId,
                identity = ordered.firstNotNullOfOrNull { it.first.ruleIdentityOrNull() },
                paused = latestChange == RuleChange.DISABLED,
                schedule = schedule,
                lastChange = latestChange,
                lastChangeAtEpochMillis = latestAt,
            )
        }
        .sortedWith(
            compareBy<PartnerRuleUi> { it.identity == null }
                .thenBy(String.CASE_INSENSITIVE_ORDER) { it.identity?.label.orEmpty() }
                .thenBy { it.ruleId },
        )

private val REMOVED_RULE_CHANGES =
    setOf(RuleChange.DELETED, RuleChange.UNASSIGNED, RuleChange.EXPIRED)

/** A stored staged attempt row as a feed entry — the same parse the legacy chain rows go
 *  through, so both transports render identically. Only attempt texts project. */
fun attemptAlert(row: PartnerAttemptAlert): PartnerAlert? =
    (parseActivityText(row.text, row.occurredAtMs) as? PartnerAlert.AppActivity)
        ?.copy(appLabel = row.appLabel)

/** A stored staged relapse/milestone row as a feed entry — the same shapes `alertOf` renders
 *  from a legacy chain row, so both transports read identically. An unknown kind (a newer
 *  sender) is dropped rather than rendered as a wrong event. */
fun receivedActivityAlert(row: PartnerActivityAlert): PartnerAlert? = when (row.kind) {
    EventPayload.TYPE_RELAPSE_RECORDED ->
        PartnerAlert.Relapse(row.habitLabel, row.endedDays, row.occurredAtMs)
    EventPayload.TYPE_MILESTONE_REACHED ->
        PartnerAlert.Milestone(row.habitLabel, row.milestoneDay, row.occurredAtMs)
    else -> null
}

/**
 * The activity texts the app writes: "blocked:<pkg>" / "override:<pkg>" (§6) and
 * "recovery:<technique>:<outcome>" (W5, [RecoveryMirror]). Any other payload — a repair's
 * "sync_request", a future event type — is not partner activity and returns null rather than
 * being presented as something it is not.
 */
fun parseActivityText(text: String, atEpochMillis: Long): PartnerAlert? = when {
    text.startsWith("override:") -> appActivity(text.removePrefix("override:"), true, atEpochMillis)
    text.startsWith("blocked:") -> appActivity(text.removePrefix("blocked:"), false, atEpochMillis)
    else -> RecoveryMirror.parse(text)?.let { (technique, outcome) ->
        PartnerAlert.Recovery(technique, outcome, atEpochMillis)
    }
}

/** Attempt text is "<target>" or v2 "<target>|<batch name>" — the batch name is the rule's
 *  own sanitized name, so only the first delimiter splits. */
private fun appActivity(raw: String, isOverride: Boolean, atEpochMillis: Long): PartnerAlert.AppActivity =
    PartnerAlert.AppActivity(
        target = raw.substringBefore('|'),
        isOverride = isOverride,
        atEpochMillis = atEpochMillis,
        batchLabel = raw.substringAfter('|', "").takeIf { it.isNotBlank() },
    )

/**
 * One decoded payload as a feed row. Wire-v2 kinds (ADR #134) render from their `stateAfter`
 * — a relapse tells which streak ended and how long it ran, a milestone which day was reached
 * — and are stamped with the sender's own occurrence time, so a backdated relapse reads as
 * when it happened, not when the mailbox delivered it. Everything else keeps the shipped text
 * parsing; payloads that are not feed material (daily streak snapshots — noise, by design —
 * coaching count changes, sync plumbing) return null.
 */
fun alertOf(payload: EventPayload, atEpochMillis: Long): PartnerAlert? = when (payload.type) {
    EventPayload.TYPE_RELAPSE_RECORDED -> payload.stateAfter?.let {
        PartnerAlert.Relapse(it.habitLabel, it.endedDays, it.eventOccurredAtMs)
    }
    EventPayload.TYPE_MILESTONE_REACHED -> payload.stateAfter?.let {
        PartnerAlert.Milestone(it.habitLabel, it.milestoneDay, it.eventOccurredAtMs)
    }
    // Consent revokes carry no text and (for the profile switches) no state, so the text
    // parser below can never see them — map the type itself.
    EventPayload.TYPE_STREAK_SHARING_STOPPED -> PartnerAlert.SharingChanged(
        SharingChange.STREAK_STOPPED,
        atEpochMillis,
        payload.stateAfter?.habitLabel?.takeIf { it.isNotBlank() },
    )
    EventPayload.TYPE_CHECKINS_SHARING_STOPPED ->
        PartnerAlert.SharingChanged(SharingChange.CHECKINS_STOPPED, atEpochMillis)
    EventPayload.TYPE_AVAILABILITY_SHARING_STOPPED ->
        PartnerAlert.SharingChanged(SharingChange.AVAILABILITY_STOPPED, atEpochMillis)
    // Owner ruling 2026-11-15: the pause is sent at sign-out, before credential teardown, so
    // the partner hears "paused" instead of inferring it from silence.
    EventPayload.TYPE_ACCOUNTABILITY_PAUSED ->
        PartnerAlert.SharingChanged(SharingChange.ACCOUNTABILITY_PAUSED, atEpochMillis)
    else -> parseActivityText(payload.text, atEpochMillis)?.let {
        if (it is PartnerAlert.AppActivity) it.copy(appLabel = payload.appLabel) else it
    }
}

/**
 * The partner's shared recovery aggregate (plan §4.6 / §8.11 delta), as the dashboard renders
 * it: days free, milestones met, relapse count, and — separately — when the last *event*
 * arrived. Activity recency ([lastEventOccurredAtEpochMillis]) and sync recency
 * (`PartnerDashboardUi.Paired.lastSyncedAtEpochMillis`) are two different facts and are never
 * blended into one line: a partner who simply has not logged anything for three days is not a
 * partner whose sync is broken.
 *
 * Null (the whole object) means no aggregate has ever been received — the card then says so
 * rather than rendering zeros, which would be a claim about the partner's state that the
 * absence of events does not support.
 */
data class PartnerActivityUi(
    val daysFree: Int,
    val milestonesReached: List<Int>,
    val relapseCount: Int,
    /** Count of the partner's active coaching items (never their text, INV-13) — the partner
     *  half of Req 20. Zero when they have not shared recovery. */
    val coachingProgress: Int = 0,
    /** The peer's own wall-clock of its last shared transition; null = none received yet. */
    val lastEventOccurredAtEpochMillis: Long?,
    /** Req 15 arrival surface: the newest message this pair has sent us, if any. */
    val pinnedMessageText: String? = null,
    val pinnedMessageAtEpochMillis: Long? = null,
    /** Owner directive 2026-11-09: one entry per streak the partner shares, newest event
     *  first — the page's per-streak selector. Empty on pre-v3 senders, where the aggregate
     *  fields above remain the whole truth. */
    val streaks: List<PartnerStreakUi> = emptyList(),
)

/**
 * Owner report 2026-11-12: a projection row can outlive what it describes — a placeholder for
 * a pin, or the cleared aggregate the last shared streak's stop/delete leaves behind
 * (`PartnerActivityDao.refreshAggregateAfterStreakRemoved`). [PartnerSummaryCard] draws no
 * numbers without shared state, so rendering it in that case left a blank card above the
 * activity card. A pinned message alone still renders (ADR #285).
 */
fun showsPartnerSummary(activity: PartnerActivityUi?): Boolean =
    activity != null &&
        (activity.lastEventOccurredAtEpochMillis != null || activity.pinnedMessageText != null)

/** One received streak as the dashboard's selector renders it (schema v27 projection row). */
data class PartnerStreakUi(
    val habitId: String,
    val label: String,
    val daysFree: Int,
    val milestonesReached: List<Int>,
    val relapseCount: Int,
    val lastEventOccurredAtEpochMillis: Long,
)

/** Dashboard summary over the decoded received events. */
data class AlertSummary(
    val todayCount: Int,
    val weekCount: Int,
    val recent: List<PartnerAlert>,
    /** One bucket per local day, oldest first, ending today — the activity page's chart. */
    val dailyCounts: List<Int> = emptyList(),
)

/**
 * [parsed] arrives in mailbox order; wire-v2 rows carry the sender's own occurrence time,
 * which may differ from arrival (a backdated relapse). Everything time-based here — the
 * today count, the chart buckets and which rows survive [RECENT_LIMIT] — reads that
 * timestamp, so the feed reports when things *happened*, never merely when the mail landed.
 *
 * Day buckets come from [zone]'s calendar days, not fixed 24-hour slices, so a DST shift
 * cannot move an event into a neighbouring bar.
 */
fun summarizeAlerts(
    parsed: List<PartnerAlert>,
    startOfTodayMillis: Long,
    zone: ZoneId,
): AlertSummary {
    val today = Instant.ofEpochMilli(startOfTodayMillis).atZone(zone).toLocalDate()
    val counts = IntArray(WEEK_DAYS)
    parsed.forEach { alert ->
        val day = Instant.ofEpochMilli(alert.atEpochMillis).atZone(zone).toLocalDate()
        val index = WEEK_DAYS - 1 - ChronoUnit.DAYS.between(day, today).toInt()
        if (index in 0 until WEEK_DAYS) counts[index]++
    }
    return AlertSummary(
        todayCount = parsed.count { it.atEpochMillis >= startOfTodayMillis },
        weekCount = parsed.size,
        recent = parsed.sortedByDescending { it.atEpochMillis }.take(RECENT_LIMIT),
        dailyCounts = counts.toList(),
    )
}

/** Start of the local day containing [nowMillis] — the "today" boundary of the summary. */
fun startOfLocalDay(nowMillis: Long, zone: ZoneId): Long =
    Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli()

/** One disable-approval request as the dashboard shows it (Step 13). [role] decides which side
 *  of the pair this device is on: RESPONDER rows are actionable, REQUESTER rows status-only. */
data class ApprovalUi(
    val requestEventId: String,
    val role: String,
    val status: String,
    val message: String,
    val createdAtEpochMillis: Long,
    val expiresAtEpochMillis: Long,
)

/**
 * §6 line 240: the hash-chain verification badge gates responding. UNVERIFIED (a forked or
 * tamper-suspected chain, §9 row 458) blocks approve/reject outright — a blocked chain mints
 * no responses. Every other state is verified: the request row exists only because its own
 * chain link passed verification at append time; CATCHING_UP is surfaced as a caveat, not a
 * block, since the gap it reflects is elsewhere in the chain, not in this event.
 */
fun canRespondToApprovals(status: PartnerChainStatus): Boolean = status != PartnerChainStatus.UNVERIFIED

/**
 * The one place a request status becomes a [PillTone] — with [requestStatusText] in the screen
 * this keeps the two halves of the pill (word and weight) from ever disagreeing.
 */
fun requestStatusTone(status: String): PillTone = when (status) {
    ApprovalRequest.STATUS_APPROVED -> PillTone.POSITIVE
    ApprovalRequest.STATUS_REJECTED -> PillTone.NEGATIVE
    else -> PillTone.QUIET
}

private const val RECENT_LIMIT = 5
private const val WEEK_DAYS = 7
