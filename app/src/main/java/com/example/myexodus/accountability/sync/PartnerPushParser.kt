package com.example.myexodus.accountability.sync

import com.example.myexodus.browser.policy.BrowserRuleDomains

/**
 * Plan Step 9 (§8.12): the complete client-side contract for a push payload. A wake is a
 * generic synchronization trigger — never content — so the only decisions are "run the sync
 * pass, optionally handling this message first", "force a heartbeat", "render the availability
 * notice", and "nothing to do". The DMS notice and the liveness probe are data-only — the
 * service renders the notice (named, with a real tap route) and the probe's silent status
 * entry, never anything the provider displayed.
 *
 * A missing `messageId` is a valid generic wake (§8.12's own example has none): the pass then
 * reconciles the whole mailbox. A present id must look like the Firestore document id the
 * relay/outbox paths generate — bounded `[A-Za-z0-9_-]` — before it rides into work input
 * data; anything else is ignored, never repaired.
 */
internal sealed interface PartnerPushWake {
    /** [messageId] is null for a whole-mailbox reconcile. */
    data class Sync(val messageId: String?) : PartnerPushWake

    /** Silent server wake for a missed heartbeat. [probeId] is present once the server runs
     *  the signed-contact evaluator; null is the legacy DMS probe (no id, forced heartbeat),
     *  still accepted until Phase 7 retires that worker. */
    data class LivenessProbe(val probeId: String?) : PartnerPushWake

    /** Owner ruling 2026-11-12: the DMS availability/enforcement notice is data-only and
     *  rendered locally — [pairId] is this phone's pairing-label lookup key (malformed or
     *  absent only costs the name) and [noticeType] picks the copy. */
    data class Availability(val pairId: String?, val noticeType: String) : PartnerPushWake

    /** Plan §8.14: a category digest exists in the server inbox. The id is opaque (no
     *  category/count/uid in the payload); a retried wake carrying the same id maps to the
     *  same tray entry — duplicate pushes never create duplicate visible reports. [pairId]
     *  is routing data (owner report 2026-12-19): the tap opens that pair's reports page
     *  and the local pairing label names the partner. */
    data class CategoryReport(val notificationId: String, val pairId: String? = null) : PartnerPushWake

    /** Owner directive 2026-12-11: a partner flipped a share toggle. Owner directive
     *  2026-12-12: the wake names what changed — [scope] is CATEGORY or PROTECTION and, for
     *  CATEGORY, [categoryIds] carries the stable taxonomy ids (never names; the label
     *  renders locally from CategoryTaxonomy). Null scope or empty ids is an older payload
     *  and keeps the generic copy. Owner report 2026-12-19: [pairId] routes the tap to that
     *  pair's reports page. */
    data class SharingUpdate(
        val notificationId: String,
        val active: Boolean,
        val scope: String? = null,
        val categoryIds: List<Int> = emptyList(),
        val pairId: String? = null,
    ) : PartnerPushWake

    /** ADR #350: the phone's protection turned off (STOPPED), stayed limited past the
     *  server's debounce (DEGRADED), or the announced episode ended (RECOVERED, ADR #355).
     *  Closed state vocabulary; [cause] (ADR #355) is a closed DEGRADED-only token and null
     *  means the generic limited copy applies. Opaque [notificationId]; [pairId] routes the
     *  tap to that pair's reports page. */
    data class ProtectionUpdate(
        val notificationId: String,
        val state: String,
        val pairId: String? = null,
        val cause: String? = null,
    ) : PartnerPushWake

    /** #187 (ADR #378): the browser on the laptop reported a removal signal
     *  (PARTNER_UNINSTALL_SIGNAL) or lost an important permission (PARTNER_BROWSER_ALERT,
     *  closed [kind] vocabulary from /sync transitions). Opaque [notificationId]; [pairId]
     *  routes the tap to that pair's Rules & blocks page (owner directive 2026-12-30).
     *  #220 (owner directive 2026-12-31): SITE_BLOCKED alerts carry the personal-rule
     *  [host] the browser blocked (validated domain, never null for that kind). */
    data class BrowserAlert(
        val notificationId: String,
        val kind: String,
        val pairId: String? = null,
        val host: String? = null,
    ) : PartnerPushWake

    /** Not ours, an unknown schema version, or a malformed id. */
    object Ignored : PartnerPushWake
}

internal object PartnerPushParser {

    const val KEY_VERSION = "v"
    const val KEY_TYPE = "type"
    const val KEY_MESSAGE_ID = "messageId"
    const val KEY_PROBE_ID = "probeId"
    const val KEY_PAIR_ID = "pairId"
    const val KEY_NOTICE_TYPE = "noticeType"
    const val KEY_ID = "id"

    const val VERSION = "1"
    const val TYPE_SYNC_AVAILABLE = "SYNC_AVAILABLE"
    const val TYPE_LEGACY_DOMAIN_EVENT = "domain-event"
    const val TYPE_LIVENESS_PROBE = "LIVENESS_PROBE"

    /** §8.6 Phase 5: the partner notifier's data-only wake (its `eventId` key is content-free
     *  routing data; the mailbox pull reconciles by receipt watermark, so there is no
     *  expedited-id path to take here). */
    const val TYPE_PARTNER_EVENT = "PARTNER_EVENT"

    /** Owner ruling 2026-11-12: the DMS notice (data-only since the provider's fixed copy and
     *  bare launcher tap could not name the partner or land on their page). */
    const val TYPE_PARTNER_AVAILABILITY = "PARTNER_AVAILABILITY"

    /** Plan §8.14: functions/category-inbox-logic.js buildCategoryWakeData — `{v, type, id}`
     *  plus the routing `pairId` (owner report 2026-12-19); no category, count or uid. */
    const val TYPE_PARTNER_CATEGORY_DIGEST = "PARTNER_CATEGORY_DIGEST"

    /** Owner directive 2026-12-12: functions/category-inbox-logic.js buildSharingWakeData —
     *  `{v, type, id, change, scope, categoryIds?}`; ids are a comma-joined string because
     *  FCM data values are strings. No names, counts or uid ride the payload. */
    const val TYPE_PARTNER_SHARING_UPDATE = "PARTNER_SHARING_UPDATE"
    const val KEY_CHANGE = "change"
    const val KEY_SCOPE = "scope"
    const val KEY_CATEGORY_IDS = "categoryIds"
    const val SCOPE_CATEGORY = "CATEGORY"
    const val SCOPE_PROTECTION = "PROTECTION"
    private const val CHANGE_ON = "ON"
    private const val CHANGE_OFF = "OFF"

    /** The taxonomy is six ids; anything beyond a bounded list is not ours. */
    private const val MAX_SHARING_CATEGORY_IDS = 8

    /** ADR #350: functions/category-inbox-logic.js buildProtectionWakeData —
     *  `{v, type, id, state, pairId?, cause?}` (ADR #355 adds RECOVERED and the closed
     *  DEGRADED cause); no device, installation or account data. */
    const val TYPE_PARTNER_PROTECTION_UPDATE = "PARTNER_PROTECTION_UPDATE"
    const val KEY_STATE = "state"
    const val KEY_CAUSE = "cause"
    const val STATE_STOPPED = "STOPPED"
    const val STATE_DEGRADED = "DEGRADED"
    const val STATE_RECOVERED = "RECOVERED"
    const val CAUSE_DNS_UPSTREAM_UNREACHABLE = "DNS_UPSTREAM_UNREACHABLE"
    const val CAUSE_PRIVATE_DNS_ACTIVE = "PRIVATE_DNS_ACTIVE"
    const val CAUSE_DNS_LOOP_DOWN = "DNS_LOOP_DOWN"
    const val CAUSE_FILTER_DATA = "FILTER_DATA"
    private val PROTECTION_STATES = setOf(STATE_STOPPED, STATE_DEGRADED, STATE_RECOVERED)
    private val PROTECTION_CAUSES = setOf(
        CAUSE_DNS_UPSTREAM_UNREACHABLE,
        CAUSE_PRIVATE_DNS_ACTIVE,
        CAUSE_DNS_LOOP_DOWN,
        CAUSE_FILTER_DATA,
    )

    /** #187 (ADR #378): functions/browser-extension/browser-alerts.js buildWakeData —
     *  `{v, type, id, pairId}` for the uninstall removal signal and `{v, type, id, kind,
     *  pairId}` for a permission loss; no device or account data. #220 adds the host-carrying
     *  `{v, type, id, kind: SITE_BLOCKED, host, pairId}` wake (owner directive 2026-12-31). */
    const val TYPE_PARTNER_UNINSTALL_SIGNAL = "PARTNER_UNINSTALL_SIGNAL"
    const val TYPE_PARTNER_BROWSER_ALERT = "PARTNER_BROWSER_ALERT"
    const val KEY_KIND = "kind"
    const val KEY_HOST = "host"
    const val KIND_BROWSER_UNINSTALL = "UNINSTALL"
    const val KIND_HOST_ACCESS_LOST = "HOST_ACCESS_LOST"
    const val KIND_PRIVATE_WINDOW_LOST = "PRIVATE_WINDOW_LOST"
    const val KIND_SITE_BLOCKED = "SITE_BLOCKED"
    private val PERMISSION_ALERT_KINDS = setOf(KIND_HOST_ACCESS_LOST, KIND_PRIVATE_WINDOW_LOST)

    /** The notice types `functions/dms-processor.js` dispatches — the app picks the copy. */
    const val NOTICE_AVAILABILITY_6H = "AVAILABILITY_6H"
    const val NOTICE_RECOVERY = "RECOVERY"
    const val NOTICE_DEVICE_UNAVAILABLE = "DEVICE_UNAVAILABLE"
    const val NOTICE_DEVICE_RECONNECTED = "DEVICE_RECONNECTED"
    const val NOTICE_ENFORCEMENT_DEGRADED = "ENFORCEMENT_DEGRADED"
    const val NOTICE_ENFORCEMENT_RESTORED = "ENFORCEMENT_RESTORED"

    private val NOTICE_TYPES = setOf(
        NOTICE_AVAILABILITY_6H,
        NOTICE_RECOVERY,
        NOTICE_DEVICE_UNAVAILABLE,
        NOTICE_DEVICE_RECONNECTED,
        NOTICE_ENFORCEMENT_DEGRADED,
        NOTICE_ENFORCEMENT_RESTORED,
    )

    private val MESSAGE_ID = Regex("^[A-Za-z0-9_-]{1,128}$")

    /** Mirror of the server's PROBE_ID; an absent id is the legacy probe, a malformed one is
     *  ignored (never repaired into a contact the server would reject). */
    private val PROBE_ID = Regex("^[A-Za-z0-9_-]{8,160}$")

    fun parse(data: Map<String, String>): PartnerPushWake {
        // Absent is the pre-versioning relay payload; a different version is a schema this
        // build cannot interpret — ignoring it is safer than guessing.
        val version = data[KEY_VERSION]
        if (version != null && version != VERSION) return PartnerPushWake.Ignored

        return when (data[KEY_TYPE]) {
            TYPE_SYNC_AVAILABLE -> {
                val id = data[KEY_MESSAGE_ID]
                when {
                    id.isNullOrEmpty() -> PartnerPushWake.Sync(null)
                    MESSAGE_ID.matches(id) -> PartnerPushWake.Sync(id)
                    else -> PartnerPushWake.Ignored
                }
            }
            // Legacy relay type — still accepted so an old backend rollout never goes silent.
            TYPE_LEGACY_DOMAIN_EVENT -> {
                val id = data[KEY_MESSAGE_ID]
                if (id != null && MESSAGE_ID.matches(id)) PartnerPushWake.Sync(id) else PartnerPushWake.Ignored
            }
            TYPE_LIVENESS_PROBE -> {
                val probeId = data[KEY_PROBE_ID]
                when {
                    probeId == null -> PartnerPushWake.LivenessProbe(null)
                    PROBE_ID.matches(probeId) -> PartnerPushWake.LivenessProbe(probeId)
                    else -> PartnerPushWake.Ignored
                }
            }
            TYPE_PARTNER_EVENT -> PartnerPushWake.Sync(null)
            TYPE_PARTNER_CATEGORY_DIGEST -> {
                val id = data[KEY_ID]
                if (id != null && MESSAGE_ID.matches(id)) {
                    // An unusable pair id only costs the name and the tap routing.
                    PartnerPushWake.CategoryReport(id, PartnerNudgePush.validPairId(data[KEY_PAIR_ID]))
                } else {
                    PartnerPushWake.Ignored
                }
            }
            TYPE_PARTNER_SHARING_UPDATE -> {
                val id = data[KEY_ID]
                val active = when (data[KEY_CHANGE]) {
                    CHANGE_ON -> true
                    CHANGE_OFF -> false
                    else -> return PartnerPushWake.Ignored
                }
                if (id != null && MESSAGE_ID.matches(id)) {
                    // An unknown scope is an older or newer schema: keep the event and fall
                    // back to the generic copy rather than guessing what changed.
                    val scope = data[KEY_SCOPE]?.takeIf { it == SCOPE_CATEGORY || it == SCOPE_PROTECTION }
                    val ids = if (scope == SCOPE_CATEGORY) {
                        data[KEY_CATEGORY_IDS].orEmpty()
                            .split(',')
                            .mapNotNull { it.trim().toIntOrNull()?.takeIf { n -> n > 0 } }
                            .take(MAX_SHARING_CATEGORY_IDS)
                    } else {
                        emptyList()
                    }
                    PartnerPushWake.SharingUpdate(
                        id, active, scope, ids, PartnerNudgePush.validPairId(data[KEY_PAIR_ID]),
                    )
                } else {
                    PartnerPushWake.Ignored
                }
            }
            TYPE_PARTNER_PROTECTION_UPDATE -> {
                val id = data[KEY_ID]
                val state = data[KEY_STATE]?.takeIf { it in PROTECTION_STATES }
                if (id != null && MESSAGE_ID.matches(id) && state != null) {
                    // Unknown cause is an older or newer schema: keep the event and let the
                    // notification fall back to the generic limited copy.
                    val cause = if (state == STATE_DEGRADED) {
                        data[KEY_CAUSE]?.takeIf { it in PROTECTION_CAUSES }
                    } else {
                        null
                    }
                    PartnerPushWake.ProtectionUpdate(
                        id, state, PartnerNudgePush.validPairId(data[KEY_PAIR_ID]), cause,
                    )
                } else {
                    PartnerPushWake.Ignored
                }
            }
            TYPE_PARTNER_UNINSTALL_SIGNAL -> {
                val id = data[KEY_ID]
                if (id != null && MESSAGE_ID.matches(id)) {
                    PartnerPushWake.BrowserAlert(
                        id, KIND_BROWSER_UNINSTALL, PartnerNudgePush.validPairId(data[KEY_PAIR_ID]),
                    )
                } else {
                    PartnerPushWake.Ignored
                }
            }
            TYPE_PARTNER_BROWSER_ALERT -> {
                val id = data[KEY_ID]
                when {
                    id == null || !MESSAGE_ID.matches(id) -> PartnerPushWake.Ignored
                    data[KEY_KIND] == KIND_SITE_BLOCKED -> {
                        // #220: a site-blocked alert is meaningless without its valid host.
                        val host = data[KEY_HOST]?.takeIf(BrowserRuleDomains::isValidHost)
                        if (host == null) {
                            PartnerPushWake.Ignored
                        } else {
                            PartnerPushWake.BrowserAlert(
                                id, KIND_SITE_BLOCKED,
                                PartnerNudgePush.validPairId(data[KEY_PAIR_ID]), host,
                            )
                        }
                    }
                    data[KEY_KIND] in PERMISSION_ALERT_KINDS -> PartnerPushWake.BrowserAlert(
                        id, data[KEY_KIND]!!, PartnerNudgePush.validPairId(data[KEY_PAIR_ID]),
                    )
                    else -> PartnerPushWake.Ignored
                }
            }
            TYPE_PARTNER_AVAILABILITY -> {
                val noticeType = data[KEY_NOTICE_TYPE]
                when {
                    noticeType !in NOTICE_TYPES -> PartnerPushWake.Ignored
                    else -> PartnerPushWake.Availability(
                        // An unusable pair id only costs the name, never the notice.
                        pairId = PartnerNudgePush.validPairId(data[KEY_PAIR_ID]),
                        noticeType = noticeType!!,
                    )
                }
            }
            else -> PartnerPushWake.Ignored
        }
    }
}
