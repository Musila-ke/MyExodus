package com.example.myexodus.blocking

import android.util.Log
import com.example.myexodus.accountability.serialization.AccountabilityEventWire
import com.example.myexodus.accountability.serialization.RuleChange
import com.example.myexodus.accountability.serialization.RuleIdentity
import com.example.myexodus.accountability.serialization.RuleSchedule
import com.example.myexodus.accountability.serialization.RuleTargetType
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.ProtectedPackageException
import com.example.myexodus.data.db.dao.RestrictionRuleDao
import com.example.myexodus.data.db.entity.PairProfileSharing
import com.example.myexodus.data.db.entity.PartnerEventJournal
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.UserProfile
import com.example.myexodus.data.db.entity.isExpiredAt
import com.example.myexodus.data.db.entity.toSchedule
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow

/** Rejects a rule write past the snapshot caps (plan §8 Step 2); the UI maps [message]. */
class RulesetLimitException(message: String) : Exception(message)

/**
 * The single write path for restriction rules (blocking-core plan §6: "Room transaction
 * commits new rule + increments PolicyVersion"). Enforces the 2,000-app / 2,000-URL caps with
 * an explanatory message, bumps [com.example.myexodus.data.db.entity.PolicyVersion] in the
 * same transaction as the rule write (a failed write never advances the version), and
 * republishes the snapshot after every successful transaction. Reads for the engine go
 * through [RulesSnapshotPublisher] — this repository is used by write sites and the UI only.
 *
 * Staleness window (plan §6): writes synchronously reload the snapshot via
 * [RulesSnapshotPublisher.loadFromDb] before returning, so an engine observes the new
 * version immediately after the write completes — no background propagation delay.
 */
class RulesRepository(
    private val storeFactory: AppRulesStoreFactory,
    private val publisher: RulesSnapshotPublisher,
    /** A write journaled at least one partner-routed row — kicks an immediate partner-sync
     *  pass. Without it the change waits for the 15-minute worker, which an owner watching
     *  the partner's phone reads as "no notification" (owner report 2026-10-31). The pass is
     *  always silent: warm delivers, cold defers (ADR #294). */
    private val onJournaled: () -> Unit = {},
    /** Human name for a target as THIS device sees it (app label, website host). The partner
     *  must be told what changed (owner mandate 2026-10-31); DI wires this to the app-label
     *  resolver, the default keeps tests and any unwired call site honest. */
    private val labelOf: (targetType: String, target: String) -> String = { _, target -> target },
    private val now: () -> Long = System::currentTimeMillis,
    /** #7 (owner direction 2026-11-06): non-PII flow outcomes for remote testers — event,
     *  outcome, optional reason code. Defaulted so tests and unwired construction stay
     *  telemetry-free; must never throw into the write. */
    private val featureTelemetry: (event: String, outcome: String, reason: String?) -> Unit =
        { _, _, _ -> },
    /** Browser-extension policy (§8.9): a committed rule write may change the projected browser
     *  policy — enqueue a publish pass. Best-effort so it never throws into the write. */
    private val onBrowserPolicyChanged: () -> Unit = {},
) {
    private fun store() = storeFactory.open() ?: throw IllegalStateException("Rules store unavailable")

    /** Never the target, a label, or the cap message — only what went wrong. */
    private fun ruleCreateReason(failure: Exception): String = when (failure) {
        is RulesetLimitException -> "limit"
        is ProtectedPackageException -> "self_block"
        else -> failure.javaClass.simpleName
    }

    /** One outcome per rule write (observability directive 2026-12-22): closed tokens only —
     *  never the target, a label, or the cap message. Best-effort so telemetry never throws
     *  into the write. */
    private suspend fun <T> tracked(event: String, block: suspend () -> T): T {
        val result = try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            runCatching { featureTelemetry(event, "failed", ruleCreateReason(e)) }
            throw e
        }
        runCatching { featureTelemetry(event, "ok", null) }
        return result
    }

    private fun journaled(rows: List<PartnerEventJournal>) {
        if (rows.isEmpty()) return
        runCatching(onJournaled)
    }

    private fun browserPolicyChanged() {
        runCatching(onBrowserPolicyChanged)
    }

    suspend fun insertRule(rule: RestrictionRule) = tracked(EVENT_RULE_CREATE) {
        val db = store()
        val dao = db.restrictionRuleDao()
        requireCapacity(dao, rule.profileId, rule.targetType)
        val journal = journalRows(null, rule)
        dao.insertAndBump(rule, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        ensureCheckInsShared(rule.assignedPairId)
        journaled(journal)
    }

    suspend fun updateRule(rule: RestrictionRule) = tracked(EVENT_RULE_UPDATE) {
        val db = store()
        val old = db.restrictionRuleDao().getById(rule.ruleId)
        val journal = if (old == null) emptyList() else journalRows(old, rule)
        db.restrictionRuleDao().updateAndBump(rule, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        if (old?.assignedPairId != rule.assignedPairId) ensureCheckInsShared(rule.assignedPairId)
        journaled(journal)
    }

    suspend fun deleteRule(rule: RestrictionRule) = tracked(EVENT_RULE_DELETE) {
        val db = store()
        val journal = journalRows(rule, null)
        db.restrictionRuleDao().deleteAndBump(
            rule, db.policyVersionDao(), db.partnerEventJournalDao(), journal,
        )
        publisher.loadFromDb()
        browserPolicyChanged()
        journaled(journal)
    }

    /** Pause/resume (Rules screen): same transaction path as any rule write, so the
     *  enforcement snapshot republishes immediately and the engine stops/starts deciding. */
    suspend fun setEnabled(rule: RestrictionRule, enabled: Boolean) =
        updateRule(rule.copy(isEnabled = enabled))

    /**
     * #18 (owner ruling 2026-10-04): a lapsed duration flips the rule's own toggle off, so the
     * switch tells the same truth enforcement already acts on (engine Rule 3 ignores expired
     * rules). Idempotent and best-effort at its call sites: if a write fails the engine is
     * still correct, the next screen visit sweeps again.
     */
    suspend fun sweepExpired(nowMillis: Long) {
        val active = getActiveRules()
        val due = active.filter { it.isEnabled && it.isExpiredAt(nowMillis) }
        if (due.isEmpty()) return
        try {
            val db = store()
            val dao = db.restrictionRuleDao()
            val versionDao = db.policyVersionDao()
            val journalDao = db.partnerEventJournalDao()
            val allRows = mutableListOf<PartnerEventJournal>()
            // A batch whose every live member is expiring is told once ("Social media (12 items)
            // ended"), not twelve times; a partly expiring batch still reports per member.
            val wholeBatches = mutableListOf<Pair<List<RestrictionRule>, List<PartnerEventJournal>>>()
            due.mapNotNull { it.batchId }.toSet().forEach { batchId ->
                val members = active.filter { it.batchId == batchId }
                val live = members.filter { it.isEnabled }
                if (live.isNotEmpty() && live.all { it.isExpiredAt(nowMillis) }) {
                    val rows = batchJournalRows(members, RuleChange.EXPIRED)
                    if (rows.isNotEmpty()) wholeBatches += members to rows
                }
            }
            val handled = wholeBatches.flatMap { (members, _) -> members.map { it.ruleId } }.toSet()
            wholeBatches.forEach { (members, rows) ->
                allRows += rows
                dao.updateBatchAndBump(
                    members.filter { it.isEnabled }.map { it.copy(isEnabled = false) }, versionDao, journalDao, rows,
                )
            }
            // EXPIRED, not DISABLED: a set duration running out is not the owner switching the
            // block off, and the partner's copy says so (owner mandate 2026-10-31).
            due.filter { it.ruleId !in handled }.forEach { rule ->
                val rows = journalRows(rule, rule.copy(isEnabled = false), forcedChange = RuleChange.EXPIRED)
                allRows += rows
                dao.updateAndBump(rule.copy(isEnabled = false), versionDao, journalDao, rows)
            }
            publisher.loadFromDb()
            journaled(allRows)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            runCatching { featureTelemetry(EVENT_RULE_EXPIRE, "failed", ruleCreateReason(e)) }
            throw e
        }
        runCatching { featureTelemetry(EVENT_RULE_EXPIRE, "ok", "n${due.size}") }
    }

    /** #18 cleanup: delete a whole batch behind one snapshot reload — per-rule [deleteRule]
     *  would reload the enforcement snapshot once per rule. Each delete still bumps the policy
     *  version in its own transaction; the version only feeds change detection, so N bumps
     *  before the single reload are equivalent to one. */
    suspend fun deleteRules(rules: List<RestrictionRule>) {
        if (rules.isEmpty()) return
        tracked(EVENT_RULE_DELETE) {
            val db = store()
            val versionDao = db.policyVersionDao()
            val journalDao = db.partnerEventJournalDao()
            val allRows = mutableListOf<PartnerEventJournal>()
            rules.forEach {
                val rows = journalRows(it, null)
                allRows += rows
                db.restrictionRuleDao().deleteAndBump(it, versionDao, journalDao, rows)
            }
            publisher.loadFromDb()
            browserPolicyChanged()
            journaled(allRows)
        }
    }

    /**
     * Batch creation (owner mandate 2026-10-31): members and the ONE batch-level journal row
     * commit in a single transaction, so the partner learns about the batch as a whole and can
     * never see half of it. Caps are checked per target type before anything is written.
     */
    suspend fun insertBatch(rules: List<RestrictionRule>) = tracked(EVENT_RULE_BATCH_CREATE) {
        require(rules.isNotEmpty()) { "A batch needs at least one rule" }
        val batchId = rules.first().batchId ?: throw IllegalArgumentException("Batch rules need a batch_id")
        require(rules.all { it.batchId == batchId }) { "Batch members must share one batch_id" }
        val db = store()
        val dao = db.restrictionRuleDao()
        rules.groupingBy { it.targetType }.eachCount().forEach { (type, count) ->
            requireCapacity(dao, rules.first().profileId, type, adding = count.toLong())
        }
        val journal = batchJournalRows(rules, RuleChange.CREATED)
        dao.insertBatchAndBump(rules, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        rules.mapNotNull { it.assignedPairId }.distinct().forEach { ensureCheckInsShared(it) }
        journaled(journal)
    }

    /** Batch pause/resume (Rules screen): one batch-level row ("Social media (12 items)
     *  disabled"), never twelve member rows. The row describes the whole batch, so the
     *  identity is built from every member even when only some still needed switching. */
    suspend fun setBatchEnabled(batchId: String, enabled: Boolean) = tracked(EVENT_RULE_BATCH_UPDATE) {
        val db = store()
        val dao = db.restrictionRuleDao()
        val members = dao.getByBatch(batchId)
        val nowMs = now()
        val changed = members.filter { it.isEnabled != enabled }.map { member ->
            // Resume drops a lapsed end date (same #18 ruling as a single rule's toggle);
            // keeping it would leave the batch on-but-expired, and the sweep would flip it off.
            member.copy(
                isEnabled = enabled,
                blockExpiresAt = if (enabled && member.isExpiredAt(nowMs)) 0L else member.blockExpiresAt,
            )
        }
        if (changed.isEmpty()) return@tracked
        val journal = batchJournalRows(members, if (enabled) RuleChange.ENABLED else RuleChange.DISABLED)
        dao.updateBatchAndBump(changed, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        journaled(journal)
    }

    /** Revokes one rule's partner (What you share → Disconnect). The update journals
     *  UNASSIGNED, so the partner is told it left their view. */
    suspend fun unassignRule(ruleId: String) {
        val rule = store().restrictionRuleDao().getById(ruleId) ?: return
        if (rule.assignedPairId != null) updateRule(rule.copy(assignedPairId = null))
    }

    /** Removes the batch's assigned partner from every member in one write plus one
     *  batch-level UNASSIGNED row (owner mandate 2026-10-31: removing the partner from the
     *  block notifies them). Identity comes from the pre-write members — the route needs the
     *  pair id the rows are being cleared from. */
    suspend fun removeBatchPartner(batchId: String) = tracked(EVENT_RULE_ASSIGN) {
        val db = store()
        val dao = db.restrictionRuleDao()
        val members = dao.getByBatch(batchId)
        val changed = members.filter { it.assignedPairId != null }.map { it.copy(assignedPairId = null) }
        if (changed.isEmpty()) return@tracked
        val journal = batchJournalRows(members, RuleChange.UNASSIGNED)
        dao.updateBatchAndBump(changed, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        journaled(journal)
    }

    /** Gives an existing batch its partner in one write plus one batch-level ASSIGNED row
     *  (owner report 2026-11-11: a batch could lose a partner but never gain one — the
     *  editor exists only at creation). A mixed batch, reachable only by row mutation, first
     *  tells each old pair it lost its members. */
    suspend fun assignBatchPartner(batchId: String, pairId: String) = tracked(EVENT_RULE_ASSIGN) {
        val db = store()
        val dao = db.restrictionRuleDao()
        val members = dao.getByBatch(batchId)
        val changed = members.filter { it.assignedPairId != pairId }.map { it.copy(assignedPairId = pairId) }
        if (changed.isEmpty()) return@tracked
        val lost = members.filter { it.assignedPairId != null && it.assignedPairId != pairId }
        val journal = batchJournalRows(lost, RuleChange.UNASSIGNED) +
            batchJournalRows(changed, RuleChange.ASSIGNED)
        dao.updateBatchAndBump(changed, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        ensureCheckInsShared(pairId)
        journaled(journal)
    }

    /** Edits an existing batch — name, members, block settings, partner — in one transaction.
     *  The partner still sees the batch as one entity (ADR #249): one UPDATED row when its
     *  pair is unchanged, UNASSIGNED to a pair that loses it, ASSIGNED to the pair that gains
     *  it. Callers pass the full desired member list; ids kept mean "same member". */
    suspend fun updateBatch(batchId: String, rules: List<RestrictionRule>) = tracked(EVENT_RULE_BATCH_UPDATE) {
        require(rules.isNotEmpty()) { "A batch needs at least one rule" }
        require(rules.all { it.batchId == batchId }) { "Batch members must share one batch_id" }
        val db = store()
        val dao = db.restrictionRuleDao()
        val existing = dao.getByBatch(batchId)
        if (existing.isEmpty()) return@tracked
        val existingById = existing.associateBy { it.ruleId }
        val keptIds = rules.map { it.ruleId }.toSet()
        val removed = existing.filter { it.ruleId !in keptIds }
        val kept = rules.filter { it.ruleId in existingById }
        val added = rules.filter { it.ruleId !in existingById }
        added.groupingBy { it.targetType }.eachCount().forEach { (type, count) ->
            requireCapacity(dao, rules.first().profileId, type, adding = count.toLong())
        }
        val newPair = rules.firstNotNullOfOrNull { it.assignedPairId }
        val journal = batchJournalRows(existing.filter { it.assignedPairId != newPair }, RuleChange.UNASSIGNED) +
            when {
                newPair == null -> emptyList()
                existing.all { it.assignedPairId == newPair } ->
                    batchJournalRows(
                        rules, RuleChange.UPDATED,
                        previous = kept.mapNotNull { existingById[it.ruleId] },
                    )
                else -> batchJournalRows(rules, RuleChange.ASSIGNED)
            }
        dao.editBatchAndBump(removed, kept, added, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        ensureCheckInsShared(newPair)
        journaled(journal)
    }

    /** Deletes every member with one batch-level DELETED row, so the partner sees the batch
     *  disappear as one event instead of N deletions. */
    suspend fun deleteBatch(batchId: String) = tracked(EVENT_RULE_BATCH_DELETE) {
        val db = store()
        val dao = db.restrictionRuleDao()
        val members = dao.getByBatch(batchId)
        if (members.isEmpty()) return@tracked
        val journal = batchJournalRows(members, RuleChange.DELETED)
        dao.deleteBatchAndBump(members, db.policyVersionDao(), db.partnerEventJournalDao(), journal)
        publisher.loadFromDb()
        browserPolicyChanged()
        journaled(journal)
    }

    /**
     * Rule-lifecycle journal rows, in the rule's own transaction (plan §2.1 req 3). §8.4 routes
     * them to the rule's assigned partner only; an unassigned rule has no partner to tell.
     * Rule ids on this store are always minted as UUIDs, and the closed wire accepts nothing
     * else — an unparseable legacy id simply has no wire identity.
     */
    private fun journalRows(
        old: RestrictionRule?,
        new: RestrictionRule?,
        /** Natural expiry overrides the same-rule verb (owner mandate 2026-10-31). */
        forcedChange: RuleChange? = null,
    ): List<PartnerEventJournal> {
        val from = old?.assignedPairId
        val to = new?.assignedPairId
        val atMs = now()
        val minute = AccountabilityEventWire.minuteOf(atMs)
        val rows = mutableListOf<PartnerEventJournal>()

        fun record(
            pairId: String,
            ruleId: String,
            change: RuleChange,
            rule: RestrictionRule,
            schedule: RuleSchedule? = null,
            previousSchedule: RuleSchedule? = null,
        ) {
            // No wire identity (legacy id, pre-1970 clock) means nothing to journal — the
            // contract row would be rejected, and a broken clock must never block the write.
            if (minute < 1) return
            val uuid = runCatching { UUID.fromString(ruleId) }.getOrNull() ?: return
            rows += PartnerEventJournal.forRuleChange(
                eventId = AccountabilityEventWire.newEventId(),
                ruleId = uuid,
                change = change,
                routePairId = pairId,
                occurredAtMinute = minute,
                createdAtMs = atMs,
                identity = identityOf(rule),
                schedule = schedule,
                previousSchedule = previousSchedule,
            )
        }

        when {
            new == null -> if (old != null && from != null) record(from, old.ruleId, RuleChange.DELETED, old)
            old == null -> if (to != null) {
                record(to, new.ruleId, RuleChange.CREATED, new, schedule = new.toSchedule())
            }
            from != to -> {
                if (from != null) record(from, old.ruleId, RuleChange.UNASSIGNED, old)
                if (to != null) {
                    record(to, new.ruleId, RuleChange.ASSIGNED, new, schedule = new.toSchedule())
                }
            }
            to != null && old != new -> {
                // OPD #48: only an UPDATED row describes the before→after; a pause/resume or a
                // lapsed duration keeps the plain verb.
                val change = forcedChange ?: when {
                    old.isEnabled && !new.isEnabled -> RuleChange.DISABLED
                    !old.isEnabled && new.isEnabled -> RuleChange.ENABLED
                    else -> RuleChange.UPDATED
                }
                val describes = change == RuleChange.UPDATED
                record(
                    to,
                    new.ruleId,
                    change,
                    new,
                    schedule = if (describes) new.toSchedule() else null,
                    previousSchedule = if (describes) old.toSchedule() else null,
                )
            }
        }
        return rows
    }

    /** What the partner is told changed: the app label / host this device shows, plus the
     *  batch name when the rule belongs to one. */
    private fun identityOf(rule: RestrictionRule): RuleIdentity = RuleIdentity.of(
        targetType = rule.targetType,
        target = rule.blockedPackage,
        label = labelOf(rule.targetType, rule.blockedPackage),
        batchName = rule.batchName,
    )

    /** One batch-level journal row per assigned pair — the partner sees "Social media
     *  (12 items)", not twelve rows. [previous] is the members' before-state for an UPDATED. */
    private fun batchJournalRows(
        rules: List<RestrictionRule>,
        change: RuleChange,
        previous: List<RestrictionRule> = emptyList(),
    ): List<PartnerEventJournal> {
        val name = rules.firstNotNullOfOrNull { it.batchName?.takeIf(String::isNotBlank) } ?: return emptyList()
        val batchId = rules.firstNotNullOfOrNull { it.batchId } ?: return emptyList()
        val atMs = now()
        val minute = AccountabilityEventWire.minuteOf(atMs)
        if (minute < 1) return emptyList()
        val uuid = runCatching { UUID.fromString(batchId) }.getOrNull() ?: return emptyList()
        val identity = RuleIdentity(
            label = AccountabilityEventWire.sanitizeRuleLabel(name),
            targetType = RuleTargetType.BATCH,
            itemCount = rules.size.toLong(),
        )
        val describes = change in setOf(RuleChange.CREATED, RuleChange.ASSIGNED, RuleChange.UPDATED)
        return rules.groupBy { it.assignedPairId }.mapNotNull { (pairId, members) ->
            if (pairId == null) return@mapNotNull null
            PartnerEventJournal.forRuleChange(
                eventId = AccountabilityEventWire.newEventId(),
                ruleId = uuid,
                change = change,
                routePairId = pairId,
                occurredAtMinute = minute,
                createdAtMs = atMs,
                identity = identity.copy(itemCount = members.size.toLong()),
                schedule = if (describes) uniformSchedule(members) else null,
                previousSchedule = if (change == RuleChange.UPDATED) uniformSchedule(previous) else null,
            )
        }
    }

    /** shortcut: a batch row carries a schedule only when every member shares one — a mixed
     *  batch keeps the plain verb; per-member diffs need per-member after/before pairs,
     *  upgrade if the batch editor ever allows mixed block settings. */
    private fun uniformSchedule(rules: List<RestrictionRule>): RuleSchedule? =
        rules.map { it.toSchedule() }.toSet().singleOrNull()

    /**
     * Every rule FK-references a profile (`profile_id` is NOT NULL), but V1 ships no
     * onboarding yet — so the first launch creates the single local profile. Idempotent:
     * safe to call on app start and again before any write.
     */
    suspend fun ensureActiveProfile(): UserProfile {
        val dao = store().userProfileDao()
        return dao.getActive() ?: LOCAL_PROFILE.also { dao.insert(it) }
    }

    /** §19.5: the self-chosen name the pairing ceremony exchanges as this device's label.
     *  Callers pass an already-sanitized value ([com.example.myexodus.accountability.enrollment.PartnerLabel]). */
    suspend fun updateProfileName(name: String) {
        val dao = store().userProfileDao()
        dao.update(ensureActiveProfile().copy(name = name))
    }

    suspend fun getActiveRules(): List<RestrictionRule> = store().restrictionRuleDao().getActiveRules()

    fun observeRules(profileId: String): Flow<List<RestrictionRule>> =
        store().restrictionRuleDao().observeByProfile(profileId)

    /**
     * Owner ruling 2026-11-10: assigning a rule or batch to a partner switches that pair's
     * blocked-app check-ins on, so the partner watching the rules hears about violations
     * without a second setup step. Runs after the rule transaction — a consent write failure
     * must never undo the rule; the next assignment act retries. An already-on switch keeps
     * its watermark (no backlog leaks), a re-enable pins a fresh one.
     */
    private suspend fun ensureCheckInsShared(pairId: String?) {
        if (pairId == null) return
        runCatching {
            val db = store()
            val before = db.pairSharingDao().profileFor(pairId)
            if (before?.shareCheckins == true) return
            db.pairSharingDao().upsertProfile(
                (before ?: PairProfileSharing(pairId = pairId)).copy(
                    shareCheckins = true,
                    checkinsEnabledSinceMs = now(),
                ),
            )
        }.onFailure { Log.w(TAG, "check-in consent enable failed for $pairId", it) }
    }

    private suspend fun requireCapacity(
        dao: RestrictionRuleDao,
        profileId: String,
        targetType: String,
        adding: Long = 1,
    ) {
        val cap = capFor(targetType)
        if (dao.countByProfileAndType(profileId, targetType) + adding > cap) {
            throw RulesetLimitException(
                "The ${targetLabel(targetType)} rule limit of ${"%,d".format(cap)} rules has been reached. " +
                    "Delete an existing rule before adding a new one.",
            )
        }
    }

    private fun capFor(targetType: String): Int = when (targetType) {
        "APP" -> RulesSnapshot.MAX_APP_RULES
        "WEBSITE" -> RulesSnapshot.MAX_URL_RULES
        else -> throw IllegalArgumentException("Unknown target_type $targetType")
    }

    private fun targetLabel(targetType: String): String =
        if (targetType == "APP") "app" else "website"

    companion object {
        private const val TAG = "MyExodusRules"
        private const val EVENT_RULE_CREATE = "rule_create"
        private const val EVENT_RULE_UPDATE = "rule_update"
        private const val EVENT_RULE_DELETE = "rule_delete"
        private const val EVENT_RULE_EXPIRE = "rule_expire"
        private const val EVENT_RULE_BATCH_CREATE = "rule_batch_create"
        private const val EVENT_RULE_BATCH_UPDATE = "rule_batch_update"
        private const val EVENT_RULE_BATCH_DELETE = "rule_batch_delete"
        private const val EVENT_RULE_ASSIGN = "rule_assign"

        /** The placeholder for a device whose owner never chose a name — never sent as a
         *  pairing label; the ceremony shows an empty field until the owner types one. */
        const val DEFAULT_PROFILE_NAME = "You"

        /** Fixed id: a racing double-insert fails on the PK instead of creating two profiles. */
        private const val LOCAL_PROFILE_ID = "local"

        private val LOCAL_PROFILE = UserProfile(
            userId = LOCAL_PROFILE_ID,
            name = DEFAULT_PROFILE_NAME,
            email = "",
            phoneNumber = null,
            dateOfBirth = 0L,
            hasAccessibilityPermission = false,
            hasUsageStatsPermission = false,
            hasVpnPermission = false,
            hasNotificationPermission = false,
            hasDeviceAdminPermission = false,
            devicePublicKey = null,
            recoveryEscrowKey = null,
            isActive = true,
        )
    }
}
