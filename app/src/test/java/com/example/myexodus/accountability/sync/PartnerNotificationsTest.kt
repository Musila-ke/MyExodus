package com.example.myexodus.accountability.sync

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.MainActivity
import com.example.myexodus.R
import com.example.myexodus.accountability.serialization.AccessibilityGapCause
import com.example.myexodus.accountability.serialization.ActivityStateAfter
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.accountability.serialization.PlanBody
import com.example.myexodus.accountability.serialization.PlanWire
import com.example.myexodus.accountability.serialization.RuleChange
import com.example.myexodus.accountability.serialization.RuleIdentity
import com.example.myexodus.accountability.serialization.RuleTargetType
import com.example.myexodus.ui.partner.VIEW_ACTIVITY
import com.example.myexodus.ui.partner.VIEW_CHECKINS
import com.example.myexodus.ui.partner.VIEW_REPORTS
import com.example.myexodus.ui.partner.VIEW_REQUESTS
import com.example.myexodus.ui.partner.VIEW_RULES
import java.text.DateFormat
import java.util.Date
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * Plan §12 line 523 (notification-permission-denied path: banner appears, no crash when a
 * notification is attempted while denied) and the channel spec: Step 9's immutable
 * `partner_accountability_events_v2` HIGH + vibration (old `partner_alerts`/v1 retired),
 * Step 8's `availability_alerts_v3` HIGH + vibration (v2 retired 2027-01-01 with the old
 * label), Step 16's `approval_requests` HIGH,
 * `sync_status` LOW + debug-only. `checkin_reminders_v1` is retired: check-in is silent
 * (data-only probe, ADR #223) and upgrades delete the dead channel at startup. The banner
 * itself is a composition; the device leg covers it — this pins the posting gate and
 * channel shape.
 * Owner ruling 2026-09-29: every post names the partner it concerns and is keyed per pair
 * (§19.5), while the lockscreen public copy stays generic (FR-13) — all pinned here.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PartnerNotificationsTest {

    private lateinit var context: Context
    private lateinit var manager: NotificationManager

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        manager = context.getSystemService(NotificationManager::class.java)
    }

    @Test
    fun deniedPermission_postIsSilentNoOp() {
        shadowOf(context as Application).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_RELAPSE_RECORDED),
        )
        assertTrue(manager.activeNotifications.isEmpty())
        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS))
    }

    @Test
    fun granted_partnerAlertsChannelIsHighImportance() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_RELAPSE_RECORDED),
        )
        assertEquals(
            NotificationManager.IMPORTANCE_HIGH,
            manager.getNotificationChannel(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS)!!.importance,
        )
        assertEquals(1, manager.activeNotifications.size)
    }

    @Test
    fun granted_approvalRequestsChannelIsHighImportance() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        PartnerNotifications.notifyApprovalRequest(context, PAIR_ID, PARTNER_NAME)
        PartnerNotifications.notifyApprovalDecision(context, PAIR_ID, PARTNER_NAME)
        assertEquals(
            NotificationManager.IMPORTANCE_HIGH,
            manager.getNotificationChannel(PartnerNotifications.CHANNEL_APPROVAL_REQUESTS)!!.importance,
        )
        assertEquals(2, manager.activeNotifications.size)
        // Owner ask 2026-11-02: an approval tap lands on the Requests queue that holds it.
        val requestTap = shadowOf(
            manager.activeNotifications.first {
                it.id == PartnerNotifications.idFor(PartnerNotifications.NOTIF_APPROVAL_REQUEST, PAIR_ID)
            }.notification.contentIntent,
        ).savedIntent
        assertEquals(
            VIEW_REQUESTS,
            requestTap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW),
        )
    }

    /**
     * Owner ruling 2026-10-31: every partner event must alert on screen, never update the
     * shade silently. Owner report 2026-11-22 (critical): the per-pair tray key collapsed a
     * burst into one entry whose copy a later event overwrote — each event now keeps its own
     * entry, and only a redelivery of the SAME event replaces in place. Approval items keep
     * their own alert-every-time contract.
     */
    @Test
    fun partnerEvent_alertsOnEveryPost_andKeepsOneTrayEntryPerEvent() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_RELAPSE_RECORDED), eventKey = "m1",
        )
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_MOTIVATIONAL_MESSAGE, text = "proud of you for keeping going"),
            eventKey = "m2",
        )
        // A mailbox redelivery of an already-notified event replaces, never stacks.
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_RELAPSE_RECORDED), eventKey = "m1",
        )
        PartnerNotifications.notifyApprovalRequest(context, PAIR_ID, PARTNER_NAME)

        val partnerEvents = manager.activeNotifications.filter {
            it.id == PartnerNotifications.idFor(PartnerNotifications.NOTIF_PARTNER_EVENT, PAIR_ID)
        }
        assertEquals("one tray entry per event, not per pair", 2, partnerEvents.size)
        for (event in partnerEvents) {
            assertEquals(
                "every partner event must alert, never update the shade silently",
                0,
                event.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE,
            )
        }
        val approval = manager.activeNotifications.first {
            it.id == PartnerNotifications.idFor(PartnerNotifications.NOTIF_APPROVAL_REQUEST, PAIR_ID)
        }
        assertEquals(
            "approval requests never suppress the alert",
            0,
            approval.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE,
        )
    }

    /** Owner report 2026-11-22 (#2): a daily streak snapshot or coaching tick is page
     *  bookkeeping the feed itself drops — the old generic "New activity" tray copy opened a
     *  page with nothing new. Both must stay silent. */
    @Test
    fun noiseTypes_neverPostTheGenericNewActivityCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_STREAK_UPDATED), eventKey = "m1",
        )
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_COACHING_STEP_UPDATED), eventKey = "m2",
        )

        assertTrue(manager.activeNotifications.isEmpty())
    }

    /** FR-13 / NFR2: the lockscreen shows a generic copy rather than the app's own text, and the
     *  content is private so the system does not fall back to rendering it in full. */
    @Test
    fun partnerEvent_isPrivateWithAGenericPublicVersion() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_RELAPSE_RECORDED),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(
            "the unlocked tray copy names the partner",
            context.getString(R.string.partner_event_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        val publicVersion = notification.publicVersion
        assertTrue("lockscreen renders the generic public copy", publicVersion != null)
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_event_title),
            publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
    }

    /** ADR #299 (owner directive 2026-11-10): a lost grant names the partner, each lost grant's
     *  real effect and the affected rules — three rules then "N more" — while the lockscreen
     *  keeps the generic copy (FR-13). */
    @Test
    fun permissionLost_namesPartnerEffectsAndRules_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPermissionLost(
            context,
            PAIR_ID,
            PARTNER_NAME,
            mapOf(
                MonitoringCapability.ACCESSIBILITY to listOf("YouTube", "Games", "Bank", "Mail"),
                MonitoringCapability.WEBSITE_FILTER to listOf("Adult sites"),
            ),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_permission_lost_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        val text = notification.extras.getString(Notification.EXTRA_TEXT)!!
        assertTrue(text.contains(context.getString(R.string.partner_permission_lost_accessibility)))
        assertTrue(
            text.contains(
                context.resources.getQuantityString(
                    R.plurals.partner_permission_lost_more, 1, "YouTube, Games, Bank", 1,
                ),
            ),
        )
        assertTrue(text.contains(context.getString(R.string.partner_permission_lost_vpn)))
        assertTrue(text.contains("Adult sites"))
        // Owner ruling 2026-11-10: the tap lands on Their phone, not Rules & blocks.
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(VIEW_CHECKINS, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_event_title),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
    }

    /** Wire v4 (owner direction 2026-12-05): the sender's stated cause picks the copy — the
     *  toggle-off line only when the sender proved the grant itself is gone. */
    @Test
    fun permissionLost_statedCausePicksTheCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPermissionLost(
            context,
            PAIR_ID,
            PARTNER_NAME,
            mapOf(MonitoringCapability.ACCESSIBILITY to listOf("YouTube")),
            AccessibilityGapCause.GRANT_OFF,
        )
        val offText = manager.activeNotifications.single().notification
            .extras.getString(Notification.EXTRA_TEXT)!!
        assertTrue(
            offText.contains(context.getString(R.string.partner_permission_lost_accessibility_off)),
        )

        for (cause in listOf(AccessibilityGapCause.SERVICE_DOWN, null)) {
            PartnerNotifications.notifyPermissionLost(
                context,
                PAIR_ID,
                PARTNER_NAME,
                mapOf(MonitoringCapability.ACCESSIBILITY to listOf("YouTube")),
                cause,
            )
            val neutral = manager.activeNotifications.single().notification
                .extras.getString(Notification.EXTRA_TEXT)!!
            assertTrue(
                "$cause keeps the neutral copy",
                neutral.contains(context.getString(R.string.partner_permission_lost_accessibility)),
            )
        }
    }

    /** Owner ruling 2026-11-12: the availability notice is rendered locally from the
     *  data-only push — the unlocked copy names the partner, the tap opens their check-ins
     *  page (the defect was a provider-rendered notice whose tap went nowhere), and the
     *  lockscreen public version keeps the generic body (FR-13). */
    @Test
    fun availabilityNotice_namesPartner_routesToTheirCheckins_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyAvailabilityNotice(
            context,
            PAIR_ID,
            PARTNER_NAME,
            PartnerPushParser.NOTICE_AVAILABILITY_6H,
        )

        val posted = manager.activeNotifications.single()
        val notification = posted.notification
        assertEquals(PartnerNotifications.CHANNEL_AVAILABILITY_ALERTS, notification.channelId)
        assertEquals(
            PartnerNotifications.partnerTag("availability", PAIR_ID),
            posted.tag,
        )
        assertEquals(
            context.getString(R.string.partner_availability_title),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_availability_body_silent_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(VIEW_CHECKINS, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_availability_body_silent),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    @Test
    fun availabilityNoticeWithoutALabel_keepsTheGenericCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyAvailabilityNotice(
            context,
            null,
            null,
            PartnerPushParser.NOTICE_RECOVERY,
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_availability_body_recovered),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** #11 (owner feedback 2026-10-01): a motivational message names the sender and shows the
     *  message itself in the unlocked tray — the lockscreen public version stays generic
     *  (FR-13), body included. */
    @Test
    fun motivationalMessage_showsTheBodyUnlocked_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_MOTIVATIONAL_MESSAGE, text = "Thinking of you today."),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_message_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_message_quoted, "Thinking of you today."),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val publicVersion = notification.publicVersion
        assertTrue("lockscreen renders the generic public copy", publicVersion != null)
        assertEquals(
            context.getString(R.string.partner_event_title),
            publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            "the message body never reaches the lockscreen (FR-13)",
            context.getString(R.string.partner_event_text),
            publicVersion.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** A blank body (never our composer's output) must not render as an empty quotation —
     *  the post degrades to the generic named copy. */
    @Test
    fun blankMotivationalBody_degradesToTheGenericCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_MOTIVATIONAL_MESSAGE, text = "   "),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_event_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_event_text),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Owner ruling 2026-11-09: un-sharing a streak alerts the partner and names the streak
     *  that left their view. A nameless body is still the honest signal, never the generic
     *  "new activity" copy. */
    @Test
    fun streakSharingStopped_namesThePartner_andTheStreakThatLeftTheirView() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val state = ActivityStateAfter(
            daysFree = 7, relapseCount = 0, milestonesReached = emptyList(), coachingProgress = 0,
            eventOccurredAtMs = OCCURRED_AT, habitLabel = "Instagram",
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_STREAK_SHARING_STOPPED, stateAfter = state),
        )
        val labeled = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_sharing_stopped_title_named, PARTNER_NAME),
            labeled.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_sharing_stopped_body_labeled, "Instagram"),
            labeled.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_event_title),
            labeled.publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_STREAK_SHARING_STOPPED, stateAfter = null),
        )
        val unlabeled = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_sharing_stopped_body),
            unlabeled.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Owner ruling 2026-11-10: switching blocked-app check-ins off alerts the partner, names
     *  who did it, and says the alerts stop — the lockscreen stays generic (FR-13). */
    @Test
    fun checkinsSharingStopped_namesThePartner_andSaysTheAlertsStop() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_CHECKINS_SHARING_STOPPED, text = ""),
        )
        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_checkins_stopped_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_checkins_stopped_body),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_event_title),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
    }

    /** Owner ruling 2026-11-12: switching device availability off alerts the partner, names
     *  who did it, and says what they stop seeing — the lockscreen stays generic (FR-13). */
    @Test
    fun availabilitySharingStopped_namesThePartner_andSaysWhatStops() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_AVAILABILITY_SHARING_STOPPED, text = ""),
        )
        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_availability_stopped_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_availability_stopped_body),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_event_title),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
    }

    /** §19.5 multi-partner (owner ruling 2026-09-29): N pairs' items coexist in the tray, each
     *  named for its own partner and keyed by its own id — one partner's entry can never
     *  silently replace another's. */
    @Test
    fun twoPairs_coexist_eachNamedForItsOwnPartner() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyApprovalRequest(context, "pair-alpha", "Mama")
        PartnerNotifications.notifyApprovalRequest(context, "pair-beta", "Ada")

        val posted = manager.activeNotifications
        assertEquals(2, posted.size)
        assertEquals(
            setOf(
                PartnerNotifications.idFor(PartnerNotifications.NOTIF_APPROVAL_REQUEST, "pair-alpha"),
                PartnerNotifications.idFor(PartnerNotifications.NOTIF_APPROVAL_REQUEST, "pair-beta"),
            ),
            posted.map { it.id }.toSet(),
        )
        assertEquals(
            setOf(
                context.getString(R.string.approval_request_title_named, "Mama"),
                context.getString(R.string.approval_request_title_named, "Ada"),
            ),
            posted.map { it.notification.extras.getString(Notification.EXTRA_TITLE) }.toSet(),
        )
    }

    /** Owner warning 2026-10-23 ("we don't want collisions"): ids are `base + pairId.hashCode()`
     *  over consecutive bases, so a pair whose hash is one higher lands exactly on the NEXT
     *  category's id for another pair. "BB" (hash 2112) and "Ab" (hash 2113) are the smallest
     *  such pair: request(B) and decision(A) both compute 4015. The (tag, id) key keeps both
     *  entries alive — with the old id-only key the decision silently replaced the request. */
    @Test
    fun idCollisionAcrossPairsAndCategories_entriesStillCoexist() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val pairA = "BB"
        val pairB = "Ab"
        val requestId = PartnerNotifications.idFor(PartnerNotifications.NOTIF_APPROVAL_REQUEST, pairB)
        val decisionId = PartnerNotifications.idFor(PartnerNotifications.NOTIF_APPROVAL_DECISION, pairA)
        assertEquals("the rigged pair must collide on id", requestId, decisionId)

        PartnerNotifications.notifyApprovalRequest(context, pairB, "Ada")
        PartnerNotifications.notifyApprovalDecision(context, pairA, "Mama")

        val posted = manager.activeNotifications
        assertEquals(2, posted.size)
        assertEquals(
            setOf(
                PartnerNotifications.partnerTag("request", pairB),
                PartnerNotifications.partnerTag("decision", pairA),
            ),
            posted.map { it.tag }.toSet(),
        )
        assertEquals(
            setOf(
                context.getString(R.string.approval_request_title_named, "Ada"),
                context.getString(R.string.approval_decision_title_named, "Mama"),
            ),
            posted.map { it.notification.extras.getString(Notification.EXTRA_TITLE) }.toSet(),
        )
    }

    /** Owner warning 2026-10-23: PendingIntent identity ignores extras and every post here
     *  shared one request code, so a later partner-event post under FLAG_UPDATE_CURRENT
     *  rewrote the reach-out notification's tap — its nudge routing extras vanished. The data
     *  URI now scopes each tag to its own PendingIntent; an event post must not touch the
     *  nudge tap (nor inherit its routing). */
    @Test
    fun nudgeTapExtras_surviveALaterPartnerEventPost() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val nudgeId = "123e4567-e89b-42d3-a456-426614174000"

        PartnerNotifications.notifyPartnerNudge(context, nudgeId)
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, payload(EventPayload.TYPE_RELAPSE_RECORDED),
        )

        val posted = manager.activeNotifications
        assertEquals(2, posted.size)
        val nudgeTap = shadowOf(
            posted.first { it.tag == PartnerNudgePush.TAG }.notification.contentIntent,
        ).savedIntent
        assertEquals(PartnerNudgePush.TYPE_PARTNER_NUDGE, nudgeTap.getStringExtra(PartnerNudgePush.TYPE_KEY))
        assertEquals(nudgeId, nudgeTap.getStringExtra(PartnerNudgePush.NUDGE_ID_KEY))
        val eventTap = shadowOf(
            posted.first { it.tag == PartnerNotifications.partnerTag("event", PAIR_ID) }
                .notification.contentIntent,
        ).savedIntent
        assertNull(
            "the partner-event tap must never inherit nudge routing",
            eventTap.getStringExtra(PartnerNudgePush.TYPE_KEY),
        )
    }

    /** Owner report 2026-12-19: the category-digest wake names the partner in the unlocked
     *  copy and its tap switches to that pair's reports page (the complaint: a vague "Category
     *  report" that landed on whichever partner was already selected). The lockscreen public
     *  version stays generic (FR-13), and a wake redelivery replaces instead of stacking. */
    @Test
    fun categoryReport_namesPartner_routesToTheirReports_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyCategoryReport(context, NOTIFICATION_ID, PAIR_ID, PARTNER_NAME)

        val posted = manager.activeNotifications.single()
        val notification = posted.notification
        assertEquals(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS, notification.channelId)
        assertEquals(PartnerNotifications.partnerTag("category-report", NOTIFICATION_ID), posted.tag)
        assertEquals(
            context.getString(R.string.partner_category_report_title),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_category_report_text_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(VIEW_REPORTS, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(
            "the lockscreen copy stays generic (FR-13)",
            context.getString(R.string.partner_category_report_text),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyCategoryReport(context, NOTIFICATION_ID, PAIR_ID, PARTNER_NAME)
        assertEquals("a redelivery replaces, never stacks", 1, manager.activeNotifications.size)
    }

    @Test
    fun categoryReport_withoutALabel_keepsTheGenericCopyAndNoPairRouting() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyCategoryReport(context, NOTIFICATION_ID)

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_category_report_text),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(VIEW_REPORTS, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertNull(tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
    }

    /** Owner directive 2026-12-11: a partner flipped a share toggle. Owner directive
     *  2026-12-12: the copy names the changed category (rendered locally from taxonomy ids)
     *  or protection status, on the lockscreen too. The tap opens the reports page (owner
     *  report 2026-12-19: of the pair the wake names), and a wake redelivery replaces
     *  instead of stacking. */
    @Test
    fun sharingUpdate_namesTheChange_andRedeliveryReplaces() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifySharingUpdate(
            context, NOTIFICATION_ID, active = true,
            scope = PartnerPushParser.SCOPE_CATEGORY, categoryIds = listOf(2),
            pairId = PAIR_ID,
        )
        val onPosted = manager.activeNotifications.single()
        assertEquals(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS, onPosted.notification.channelId)
        assertEquals(PartnerNotifications.NOTIF_SHARING_UPDATE, onPosted.id)
        assertEquals(PartnerNotifications.partnerTag("sharing-update", NOTIFICATION_ID), onPosted.tag)
        assertEquals(
            context.getString(R.string.partner_sharing_update_title),
            onPosted.notification.extras.getString(Notification.EXTRA_TITLE),
        )
        val adultOn = context.getString(
            R.string.partner_sharing_update_category_on,
            context.getString(R.string.category_name_adult),
        )
        assertEquals(adultOn, onPosted.notification.extras.getString(Notification.EXTRA_TEXT))
        val tap = shadowOf(onPosted.notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(VIEW_REPORTS, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(Notification.VISIBILITY_PRIVATE, onPosted.notification.visibility)
        assertEquals(
            "owner override 2026-12-12: the named copy is the lockscreen version",
            adultOn,
            onPosted.notification.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifySharingUpdate(
            context, NOTIFICATION_ID, active = true,
            scope = PartnerPushParser.SCOPE_CATEGORY, categoryIds = listOf(2),
        )
        assertEquals("a redelivery replaces, never stacks", 1, manager.activeNotifications.size)

        PartnerNotifications.notifySharingUpdate(
            context, "second-event-id", active = false,
            scope = PartnerPushParser.SCOPE_PROTECTION,
        )
        assertEquals("a different change keeps its own entry", 2, manager.activeNotifications.size)
        val off = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("sharing-update", "second-event-id")
        }.notification
        assertEquals(
            context.getString(R.string.partner_sharing_update_protection_off),
            off.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    @Test
    fun sharingUpdate_withoutSpecifics_keepsTheGenericCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        // Legacy payload (no scope) and a category scope with no usable ids both fall back.
        val cases = listOf<Triple<String?, List<Int>, Int>>(
            Triple(null, emptyList(), R.string.partner_sharing_update_text_on),
            Triple(PartnerPushParser.SCOPE_CATEGORY, emptyList(), R.string.partner_sharing_update_text_on),
        )
        for ((index, wake) in cases.withIndex()) {
            PartnerNotifications.notifySharingUpdate(
                context, "event-$index", active = true, scope = wake.first, categoryIds = wake.second,
            )
            val posted = manager.activeNotifications.first {
                it.tag == PartnerNotifications.partnerTag("sharing-update", "event-$index")
            }.notification
            assertEquals(
                context.getString(wake.third),
                posted.extras.getString(Notification.EXTRA_TEXT),
            )
            assertEquals(
                context.getString(wake.third),
                posted.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
            )
        }
    }

    /** ADR #350: the phone's protection turned off (STOPPED) or stayed limited past the
     *  server's debounce (DEGRADED). The unlocked copy names the partner from the local
     *  pairing label, the tap opens that pair's reports page, the lockscreen public version
     *  keeps the state line without the name, and a redelivery replaces instead of stacking. */
    @Test
    fun protectionUpdate_carriesTheState_namesThePartner_andRedeliveryReplaces() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyProtectionUpdate(
            context, NOTIFICATION_ID, PartnerPushParser.STATE_STOPPED, PAIR_ID, PARTNER_NAME,
        )
        val stopped = manager.activeNotifications.single()
        val notification = stopped.notification
        assertEquals(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS, notification.channelId)
        assertEquals(PartnerNotifications.NOTIF_PROTECTION_UPDATE, stopped.id)
        assertEquals(PartnerNotifications.partnerTag("protection-update", NOTIFICATION_ID), stopped.tag)
        assertEquals(
            context.getString(R.string.partner_protection_update_title),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_protection_update_text_stopped_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(VIEW_REPORTS, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(
            "the lockscreen copy keeps the state without the name",
            context.getString(R.string.partner_protection_update_text_stopped),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyProtectionUpdate(
            context, NOTIFICATION_ID, PartnerPushParser.STATE_STOPPED, PAIR_ID, PARTNER_NAME,
        )
        assertEquals("a redelivery replaces, never stacks", 1, manager.activeNotifications.size)

        PartnerNotifications.notifyProtectionUpdate(
            context, "second-event-id", PartnerPushParser.STATE_DEGRADED,
        )
        assertEquals("a different event keeps its own entry", 2, manager.activeNotifications.size)
        val degraded = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("protection-update", "second-event-id")
        }.notification
        assertEquals(
            context.getString(R.string.partner_protection_update_text_degraded),
            degraded.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_protection_update_text_degraded),
            degraded.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** ADR #355: the DEGRADED wake's closed cause picks the cause-specific copy; RECOVERED
     *  gets the "back to normal" copy; an unknown cause keeps the generic limited line. */
    @Test
    fun protectionUpdate_causeSpecificDegradedAndRecoveredCopies() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyProtectionUpdate(
            context, "cause-dns", PartnerPushParser.STATE_DEGRADED, PAIR_ID, PARTNER_NAME,
            PartnerPushParser.CAUSE_DNS_UPSTREAM_UNREACHABLE,
        )
        val dns = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_protection_update_text_degraded_dns_named, PARTNER_NAME),
            dns.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_protection_update_text_degraded_dns),
            dns.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        val expected = mapOf(
            PartnerPushParser.CAUSE_PRIVATE_DNS_ACTIVE to R.string.partner_protection_update_text_degraded_private_dns,
            PartnerPushParser.CAUSE_DNS_LOOP_DOWN to R.string.partner_protection_update_text_degraded_loop,
            PartnerPushParser.CAUSE_FILTER_DATA to R.string.partner_protection_update_text_degraded_filter_data,
        )
        expected.forEach { (cause, textRes) ->
            PartnerNotifications.notifyProtectionUpdate(
                context, "cause-$cause", PartnerPushParser.STATE_DEGRADED, PAIR_ID, null, cause,
            )
            val posted = manager.activeNotifications.first {
                it.tag == PartnerNotifications.partnerTag("protection-update", "cause-$cause")
            }.notification
            assertEquals(cause, context.getString(textRes), posted.extras.getString(Notification.EXTRA_TEXT))
        }

        PartnerNotifications.notifyProtectionUpdate(
            context, "cause-unknown", PartnerPushParser.STATE_DEGRADED, PAIR_ID, PARTNER_NAME,
        )
        assertEquals(
            context.getString(R.string.partner_protection_update_text_degraded_named, PARTNER_NAME),
            manager.activeNotifications.first {
                it.tag == PartnerNotifications.partnerTag("protection-update", "cause-unknown")
            }.notification.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyProtectionUpdate(
            context, "recovered-1", PartnerPushParser.STATE_RECOVERED, PAIR_ID, PARTNER_NAME,
        )
        val recovered = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("protection-update", "recovered-1")
        }.notification
        assertEquals(
            context.getString(R.string.partner_protection_update_text_recovered_named, PARTNER_NAME),
            recovered.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_protection_update_text_recovered),
            recovered.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** #187 (ADR #378): the uninstall removal signal — plan §14.3 exact wording stays the
     *  body named or not; the unlocked title names the partner, the tap routes to that
     *  pair's Rules & blocks page (owner directive 2026-12-30), the lockscreen public
     *  version is generic, and a redelivery replaces instead of stacking. */
    @Test
    fun browserAlertUninstall_keepsExactWording_namesThePartner_andRedeliveryReplaces() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyBrowserAlert(
            context, NOTIFICATION_ID, PartnerPushParser.KIND_BROWSER_UNINSTALL, PAIR_ID, PARTNER_NAME,
        )
        val posted = manager.activeNotifications.single()
        val notification = posted.notification
        assertEquals(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS, notification.channelId)
        assertEquals(PartnerNotifications.NOTIF_BROWSER_ALERT, posted.id)
        assertEquals(PartnerNotifications.partnerTag("browser-alert", NOTIFICATION_ID), posted.tag)
        assertEquals(
            context.getString(R.string.partner_browser_alert_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_browser_alert_uninstall),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(VIEW_RULES, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(
            context.getString(R.string.partner_browser_alert_title),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_browser_alert_uninstall),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyBrowserAlert(
            context, NOTIFICATION_ID, PartnerPushParser.KIND_BROWSER_UNINSTALL, PAIR_ID, PARTNER_NAME,
        )
        assertEquals("a redelivery replaces, never stacks", 1, manager.activeNotifications.size)

        PartnerNotifications.notifyBrowserAlert(
            context, "second-alert-id", PartnerPushParser.KIND_BROWSER_UNINSTALL,
        )
        assertEquals("a different alert keeps its own entry", 2, manager.activeNotifications.size)
        val generic = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("browser-alert", "second-alert-id")
        }.notification
        assertEquals(
            context.getString(R.string.partner_browser_alert_title),
            generic.extras.getString(Notification.EXTRA_TITLE),
        )
    }

    /** #187 (ADR #378): a lost permission picks its closed-kind copy; the unlocked body names
     *  the partner from the local pairing label, the lockscreen public version stays generic. */
    @Test
    fun browserAlertPermissionKinds_useKindCopy_publicStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyBrowserAlert(
            context, "host-loss", PartnerPushParser.KIND_HOST_ACCESS_LOST, PAIR_ID, PARTNER_NAME,
        )
        val host = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("browser-alert", "host-loss")
        }.notification
        assertEquals(
            context.getString(R.string.partner_browser_alert_host_access_lost_named, PARTNER_NAME),
            host.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_browser_alert_host_access_lost),
            host.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyBrowserAlert(
            context, "private-window-loss", PartnerPushParser.KIND_PRIVATE_WINDOW_LOST, PAIR_ID,
            PARTNER_NAME,
        )
        val privateWindow = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("browser-alert", "private-window-loss")
        }.notification
        assertEquals(
            context.getString(
                R.string.partner_browser_alert_private_window_lost_named, PARTNER_NAME,
            ),
            privateWindow.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_browser_alert_private_window_lost),
            privateWindow.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyBrowserAlert(
            context, "host-loss-generic", PartnerPushParser.KIND_HOST_ACCESS_LOST,
        )
        val generic = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("browser-alert", "host-loss-generic")
        }.notification
        assertEquals(
            context.getString(R.string.partner_browser_alert_host_access_lost),
            generic.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** #220 (owner directive 2026-12-31): a personal-rule site blocked on the laptop browser
     *  names the host in the body; unlocked names the partner, the lockscreen public copy
     *  stays the generic host sentence, and a hostless site alert posts nothing. */
    @Test
    fun browserAlertSiteBlocked_namesTheHost_andHostlessPostsNothing() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyBrowserAlert(
            context, "site-blocked", PartnerPushParser.KIND_SITE_BLOCKED, PAIR_ID, PARTNER_NAME,
            "instagram.com",
        )
        val named = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("browser-alert", "site-blocked")
        }.notification
        assertEquals(
            context.getString(
                R.string.partner_browser_alert_site_blocked_named, PARTNER_NAME, "instagram.com",
            ),
            named.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_browser_alert_site_blocked, "instagram.com"),
            named.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )
        val tap = shadowOf(named.contentIntent).savedIntent
        assertEquals(VIEW_RULES, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))

        PartnerNotifications.notifyBrowserAlert(
            context, "site-blocked-generic", PartnerPushParser.KIND_SITE_BLOCKED, host = "tiktok.com",
        )
        val generic = manager.activeNotifications.first {
            it.tag == PartnerNotifications.partnerTag("browser-alert", "site-blocked-generic")
        }.notification
        assertEquals(
            context.getString(R.string.partner_browser_alert_title),
            generic.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_browser_alert_site_blocked, "tiktok.com"),
            generic.extras.getString(Notification.EXTRA_TEXT),
        )

        val before = manager.activeNotifications.size
        PartnerNotifications.notifyBrowserAlert(
            context, "site-blocked-hostless", PartnerPushParser.KIND_SITE_BLOCKED, PAIR_ID,
            PARTNER_NAME,
        )
        assertEquals("a hostless site alert posts nothing", before, manager.activeNotifications.size)
    }

    @Test
    fun syncStatusChannel_isLowImportance() {
        // Unit tests run the debug variant (BuildConfig.DEBUG = true), so the debug gate
        // passes here; in release the function returns before any channel is created.
        PartnerNotifications.ensureSyncStatusChannel(context)
        assertEquals(
            NotificationManager.IMPORTANCE_LOW,
            manager.getNotificationChannel(PartnerNotifications.CHANNEL_SYNC_STATUS)!!.importance,
        )
        assertTrue(manager.activeNotifications.isEmpty())
    }

    /** SOS §8.14: the check-ins channel is created at application startup — IMPORTANCE_HIGH
     *  (owner ruling 2026-10-04: a reach-out must surface as a heads-up banner, the plan's
     *  DEFAULT was device-verified as tray-only), VISIBILITY_PRIVATE for the lockscreen,
     *  vibration enabled on first creation. */
    @Test
    fun ensurePartnerNudgesChannel_hasThePlanShape() {
        PartnerNotifications.ensurePartnerNudgesChannel(context)
        val channel = manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES)!!
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertEquals(Notification.VISIBILITY_PRIVATE, channel.lockscreenVisibility)
        assertTrue("vibration enabled on first creation", channel.shouldVibrate())
        assertEquals(
            context.getString(R.string.partner_channel_nudges_name),
            channel.name.toString(),
        )
    }

    /** Plan Step 9: the accountability-events channel is created at startup (not lazily on the
     *  first post), HIGH, vibrates (owner report 2026-12-18: v1 had no vibration and the
     *  vibrate-mode fallback pulse went unnoticed) — and the retired `partner_alerts` and
     *  v1 ids are deleted in the same call so system settings never lists two
     *  partner-activity channels. */
    @Test
    fun ensureAccountabilityEventsChannel_isHigh_andRetiresTheLegacyId() {
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_PARTNER_ALERTS_LEGACY, "legacy",
                NotificationManager.IMPORTANCE_DEFAULT,
            ),
        )
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS_V1, "v1",
                NotificationManager.IMPORTANCE_HIGH,
            ),
        )

        PartnerNotifications.ensureAccountabilityEventsChannel(context)

        val channel = manager.getNotificationChannel(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS)!!
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertTrue("vibration enabled on first creation", channel.shouldVibrate())
        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_ALERTS_LEGACY))
        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_ACCOUNTABILITY_EVENTS_V1))
        assertEquals(
            context.getString(R.string.partner_channel_activity_name),
            channel.name.toString(),
        )
    }

    /** Owner report 2026-12-18: the availability channel takes the same v2 shape — HIGH,
     *  vibration enabled at creation — and the v1 id is deleted at startup. Owner report
     *  2027-01-01: the wording fix ships a v3 id with the new "partner phone status" label;
     *  v1 and v2 are both deleted at startup (channels are create-only, so upgrades get the
     *  new label only through a new id). */
    @Test
    fun ensureAvailabilityAlertsChannel_isHigh_vibrates_andRetiresV1AndV2() {
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_AVAILABILITY_ALERTS_V1, "v1",
                NotificationManager.IMPORTANCE_HIGH,
            ),
        )
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_AVAILABILITY_ALERTS_V2, "v2",
                NotificationManager.IMPORTANCE_HIGH,
            ),
        )

        PartnerNotifications.ensureAvailabilityAlertsChannel(context)

        val channel = manager.getNotificationChannel(PartnerNotifications.CHANNEL_AVAILABILITY_ALERTS)!!
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertTrue("vibration enabled on first creation", channel.shouldVibrate())
        assertEquals(
            context.getString(R.string.partner_channel_availability_name),
            channel.name.toString(),
        )
        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_AVAILABILITY_ALERTS_V1))
        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_AVAILABILITY_ALERTS_V2))
    }

    /** Owner ruling 2026-10-28: check-in is automatic. The old tray-visible reminder channel
     *  is retired — a device upgrading keeps no dead channel in system settings. */
    @Test
    fun deleteLegacyCheckinChannel_removesTheRetiredChannel() {
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_CHECKIN_REMINDERS_LEGACY, "legacy",
                NotificationManager.IMPORTANCE_DEFAULT,
            ),
        )

        PartnerNotifications.deleteLegacyCheckinChannel(context)

        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_CHECKIN_REMINDERS_LEGACY))
    }

    /** The `_v3` id migration's other half: a dented pre-v3 channel cannot be raised in
     *  place, so its id is retired by deletion at startup — without this, the settings
     *  screen would list duplicate check-in channels. */
    @Test
    fun ensurePartnerNudgesChannel_retiresTheLegacyChannelIds() {
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_PARTNER_NUDGES_LEGACY, "legacy",
                NotificationManager.IMPORTANCE_DEFAULT,
            ),
        )
        manager.createNotificationChannel(
            NotificationChannel(
                PartnerNotifications.CHANNEL_PARTNER_NUDGES_V2, "v2",
                NotificationManager.IMPORTANCE_DEFAULT,
            ),
        )

        PartnerNotifications.ensurePartnerNudgesChannel(context)

        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES_LEGACY))
        assertNull(manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES_V2))
        assertEquals(
            NotificationManager.IMPORTANCE_HIGH,
            manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES)!!.importance,
        )
    }

    /** Device-observed 2026-10-04 (both rig devices): the nudge post's channel-create call
     *  rewrote the LIVE v2 channel's importance HIGH→DEFAULT (XOS honors app importance
     *  updates on non-user-locked channels), so every later post was tray-only — the exact
     *  reported defect. The post path must create a channel only when missing, never rewrite
     *  an existing one's importance. */
    @Test
    fun nudgePost_neverDemotesTheExistingChannel() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        PartnerNotifications.ensurePartnerNudgesChannel(context)
        assertEquals(
            NotificationManager.IMPORTANCE_HIGH,
            manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES)!!.importance,
        )

        PartnerNotifications.notifyPartnerNudge(context, "123e4567-e89b-42d3-a456-426614174000")

        assertEquals(
            "a nudge post must not rewrite the channel's importance",
            NotificationManager.IMPORTANCE_HIGH,
            manager.getNotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES)!!.importance,
        )
    }

    /** SOS §8.17/FR-19/FR-20: the foreground nudge posts immediately on the check-ins
     *  channel under the fixed FR-19 tag + id (one replaceable tray entry), with the plan's
     *  generic copy only — no partner name, no ciphertext, nothing from the push side. */
    @Test
    fun partnerNudge_postsGenericCopyUnderTheFixedTag() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val nudgeId = "123e4567-e89b-42d3-a456-426614174000"

        PartnerNotifications.notifyPartnerNudge(context, nudgeId)

        val posted = manager.activeNotifications.single()
        assertEquals(PartnerNudgePush.TAG, posted.tag)
        assertEquals(PartnerNotifications.NOTIF_PARTNER_NUDGE, posted.id)
        assertEquals(PartnerNotifications.CHANNEL_PARTNER_NUDGES, posted.notification.channelId)
        assertEquals(
            context.getString(R.string.partner_nudge_title),
            posted.notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_nudge_text),
            posted.notification.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(Notification.VISIBILITY_PRIVATE, posted.notification.visibility)
    }

    /** D16 (owner ruling 2026-10-23): the unlocked receipt names the sender from this phone's
     *  own pairing label; the lockscreen public version stays generic (FR-13), title and body. */
    @Test
    fun partnerNudge_namesTheSender_unlocked_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val nudgeId = "123e4567-e89b-42d3-a456-426614174000"

        PartnerNotifications.notifyPartnerNudge(context, nudgeId, PARTNER_NAME)

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_nudge_title),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_nudge_text_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val publicVersion = notification.publicVersion
        assertTrue("lockscreen renders the generic public copy", publicVersion != null)
        assertEquals(
            context.getString(R.string.partner_nudge_title),
            publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            "the partner's name never reaches the lockscreen (FR-13)",
            context.getString(R.string.partner_nudge_text),
            publicVersion.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** §8.18 parity: the foreground post's tap carries the same launcher extras the
     *  background system path delivers, so MainActivity's routing is identical. */
    @Test
    fun partnerNudge_tapCarriesTheLauncherExtras() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val nudgeId = "123e4567-e89b-42d3-a456-426614174000"

        PartnerNotifications.notifyPartnerNudge(context, nudgeId)

        val tap = shadowOf(manager.activeNotifications.single().notification.contentIntent).savedIntent
        assertEquals(PartnerNudgePush.TYPE_PARTNER_NUDGE, tap.getStringExtra(PartnerNudgePush.TYPE_KEY))
        assertEquals(nudgeId, tap.getStringExtra(PartnerNudgePush.NUDGE_ID_KEY))
    }

    /** Denied permission skips the post entirely — the FCM callback must not crash (plan
     *  §12 line 523's denied-permission path). */
    @Test
    fun partnerNudge_deniedPermissionIsASilentNoOp() {
        shadowOf(context as Application).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        PartnerNotifications.notifyPartnerNudge(context, "123e4567-e89b-42d3-a456-426614174000")
        assertTrue(manager.activeNotifications.isEmpty())
    }

    /** Owner mandate 2026-10-04: a relapse alert states which streak and when it happened —
     *  unlocked copy only; the lockscreen public version stays fully generic (FR-13). */
    @Test
    fun relapse_namesTheStreakDaysAndTime_unlocked_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val state = ActivityStateAfter(
            daysFree = 0, relapseCount = 3, milestonesReached = emptyList(), coachingProgress = 0,
            eventOccurredAtMs = OCCURRED_AT, habitLabel = "Gambling", endedDays = 5,
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_RELAPSE_RECORDED, stateAfter = state),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_relapse_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(
                R.string.partner_event_time_suffix,
                "Gambling · " + context.getString(R.string.partner_relapse_ended_days, 5),
                DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(OCCURRED_AT)),
            ),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val publicVersion = notification.publicVersion
        assertTrue("lockscreen renders the generic public copy", publicVersion != null)
        assertEquals(
            context.getString(R.string.partner_event_title),
            publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            "the streak name and day-count never reach the lockscreen (FR-13)",
            context.getString(R.string.partner_event_text),
            publicVersion.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Wire-v1 degradation (ADR #134): a body without the v2 fields keeps the generic named
     *  copy — never a title promising a streak name the body cannot show. */
    @Test
    fun relapse_withoutV2Fields_degradesToTheGenericCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val state = ActivityStateAfter(
            daysFree = 0, relapseCount = 3, milestonesReached = emptyList(), coachingProgress = 0,
            eventOccurredAtMs = OCCURRED_AT,
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_RELAPSE_RECORDED, stateAfter = state),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_event_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_event_text),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** #16: the partner ended the partnership and this device's shared data was shredded —
     *  the responder is told who, when, and that the erase happened (owner-observed defect:
     *  the roster silently dropped with nothing on the other device). This test is the only
     *  coverage of the ended-notification's copy contract; the caller is the deletion
     *  composition in DI. */
    @Test
    fun partnershipEnded_namesWhoAndWhen_unlocked_lockscreenStaysGeneric() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnershipEnded(context, PAIR_ID, PARTNER_NAME, OCCURRED_AT)

        val posted = manager.activeNotifications.single()
        assertEquals(
            PartnerNotifications.idFor(PartnerNotifications.NOTIF_PARTNERSHIP_ENDED, PAIR_ID),
            posted.id,
        )
        val notification = posted.notification
        assertEquals(
            context.getString(R.string.partner_ended_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(
                R.string.partner_ended_text_named,
                DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(OCCURRED_AT)),
            ),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        val publicVersion = notification.publicVersion
        assertTrue("lockscreen renders the generic public copy", publicVersion != null)
        assertEquals(
            context.getString(R.string.partner_ended_title),
            publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            "who and when never reach the lockscreen (FR-13)",
            context.getString(R.string.partner_ended_text),
            publicVersion.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** A deletion request without a server timestamp (hand-written document, missing field)
     *  still posts the named copy — with the no-time body, never an empty date. */
    @Test
    fun partnershipEnded_withoutATimestamp_usesTheNoTimeCopy() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnershipEnded(context, PAIR_ID, PARTNER_NAME, endedAtEpochMillis = null)

        assertEquals(
            context.getString(R.string.partner_ended_text_named_no_time),
            manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** A milestone alert names the streak and the day reached (owner mandate 2026-10-04). */
    @Test
    fun milestone_namesTheStreakAndDay() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val state = ActivityStateAfter(
            daysFree = 30, relapseCount = 1, milestonesReached = listOf(30), coachingProgress = 0,
            eventOccurredAtMs = OCCURRED_AT, habitLabel = "Alcohol", milestoneDay = 30,
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_MILESTONE_REACHED, stateAfter = state),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_milestone_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        // A partner event lands on that partner's activity, whichever roster entry is selected.
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
        assertEquals(VIEW_ACTIVITY, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
        assertNull(tap.getStringExtra(MainActivity.EXTRA_OPEN_PLAN))
        assertEquals(
            context.getString(
                R.string.partner_event_time_suffix,
                "Alcohol · " + context.resources.getQuantityString(
                    R.plurals.partner_milestone_reached_days, 30, 30,
                ),
                DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(OCCURRED_AT)),
            ),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Owner ruling 2026-11-05: an attempt alert says which act and which app (and batch),
     *  matching the named, specific rule alerts — not the generic "new activity" copy. The
     *  lockscreen public version keeps the generic copy (FR-13). */
    @Test
    fun blockedAttempt_namesTheActTheAppAndTheBatch() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(
                EventPayload.TYPE_ACTIVITY,
                text = "blocked:com.instagram.android|Social media",
                appLabel = "Instagram",
            ),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_activity_blocked_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_activity_blocked_in_batch, "Instagram", "Social media"),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            context.getString(R.string.partner_event_text),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    @Test
    fun blockedAttemptOutsideABatch_hasNoBatchTail() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_ACTIVITY, text = "blocked:com.instagram.android", appLabel = "Instagram"),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_activity_blocked_body, "Instagram"),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Owner report 2026-11-23: a block queued on the partner's offline phone arrived two
     *  hours later reading like a fresh event. A visibly delayed attempt states the wire's
     *  occurrence instant; a prompt one keeps the short body. */
    @Test
    fun delayedAttempt_statesWhenItHappened() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val body = context.getString(R.string.partner_activity_blocked_body, "Instagram")
        val attempt = payload(
            EventPayload.TYPE_ACTIVITY, text = "blocked:com.instagram.android", appLabel = "Instagram",
        )

        val twoHoursAgo = System.currentTimeMillis() - 2 * 60 * 60_000L
        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, attempt, eventKey = "e1", occurredAtMs = twoHoursAgo,
        )
        assertEquals(
            context.getString(
                R.string.partner_event_time_suffix,
                body,
                DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(twoHoursAgo)),
            ),
            manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME, attempt, eventKey = "e2",
            occurredAtMs = System.currentTimeMillis() - 60_000L,
        )
        assertEquals(
            "a prompt delivery keeps the short copy",
            body,
            manager.activeNotifications.first {
                it.tag == PartnerNotifications.partnerTag("event", "$PAIR_ID/e2")
            }.notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Owner report 2026-11-23: the delayed marker applies to rule changes too — the wire's
     *  semantic `occurredAtMinute` is the only honest time to state. */
    @Test
    fun delayedRuleChange_statesWhenItHappened() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val threeHoursAgo = System.currentTimeMillis() - 3 * 60 * 60_000L

        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.DISABLED, null,
            eventKey = "evt-whatsapp", occurredAtMs = threeHoursAgo,
        )

        assertEquals(
            context.getString(
                R.string.partner_event_time_suffix,
                context.getString(R.string.partner_rule_event_disabled),
                DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(threeHoursAgo)),
            ),
            manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    @Test
    fun overrideAttempt_namesTheOverride() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_ACTIVITY, text = "override:com.instagram.android", appLabel = "Instagram"),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_activity_override_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_activity_override_body, "Instagram"),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    @Test
    fun recoveryStep_namesTheTechniqueAndOutcome() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(EventPayload.TYPE_ACTIVITY, text = "recovery:urge_surfing:completed"),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_activity_recovery_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(
                R.string.partner_activity_recovery_body,
                context.getString(com.example.myexodus.R.string.recovery_tech_urge_surfing_title),
                context.getString(com.example.myexodus.R.string.recovery_history_completed),
            ),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** ADR #193 §6: a new or edited plan is the one plan event worth an alert. It names the
     *  plan's own title, and unlike an activity burst it alerts again on an edit
     *  (`onlyAlertOnce = false`) while the lockscreen keeps the generic public copy. */
    @Test
    fun planPublished_namesThePlanTitle_andReAlertsOnEdit() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val plan = PlanBody(
            planId = "plan-1",
            title = "Evening wind-down",
            revision = 2,
            updatedAtMs = OCCURRED_AT,
        )

        PartnerNotifications.notifyPartnerEvent(
            context, PAIR_ID, PARTNER_NAME,
            payload(PlanWire.TYPE_PLAN_PUBLISHED, text = "", plan = plan),
        )

        val notification = manager.activeNotifications.single().notification
        assertEquals(
            context.getString(R.string.partner_plan_title_named, PARTNER_NAME),
            notification.extras.getString(Notification.EXTRA_TITLE),
        )
        assertEquals(
            context.getString(R.string.partner_plan_body_named, "Evening wind-down"),
            notification.extras.getString(Notification.EXTRA_TEXT),
        )
        assertEquals(
            "a plan edit must alert again",
            0,
            notification.flags and Notification.FLAG_ONLY_ALERT_ONCE,
        )
        assertEquals(
            context.getString(R.string.partner_event_title),
            notification.publicVersion!!.extras.getString(Notification.EXTRA_TITLE),
        )
        // Owner report 2026-10-31: the tap opened Home, where the plan is unreachable. It must
        // land on the Partner tab with the named plan already open.
        val tap = shadowOf(notification.contentIntent).savedIntent
        assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
        assertEquals(plan.planId, tap.getStringExtra(MainActivity.EXTRA_OPEN_PLAN))
    }

    /** §8.4 owner report 2026-10-31: assigning a partner to a rule produced a feed row and no
     *  alert — the event never reached the notify path. Every verb must post the named copy,
     *  and the tap must land on the Partner tab where the change is listed. */
    @Test
    fun ruleChanged_everyVerbPostsNamedCopy_andOpensThePartnerTab() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        val expected = mapOf(
            RuleChange.CREATED to R.string.partner_rule_event_created,
            RuleChange.ASSIGNED to R.string.partner_rule_event_assigned,
            RuleChange.UNASSIGNED to R.string.partner_rule_event_unassigned,
            RuleChange.UPDATED to R.string.partner_rule_event_updated,
            RuleChange.DISABLED to R.string.partner_rule_event_disabled,
            RuleChange.ENABLED to R.string.partner_rule_event_enabled,
            RuleChange.DELETED to R.string.partner_rule_event_deleted,
            RuleChange.EXPIRED to R.string.partner_rule_event_expired,
        )
        for ((change, body) in expected) {
            PartnerNotifications.notifyRuleChanged(context, PAIR_ID, PARTNER_NAME, change, null)

            val notification = manager.activeNotifications.last().notification
            assertEquals(
                context.getString(R.string.partner_rule_event_title_named, PARTNER_NAME),
                notification.extras.getString(Notification.EXTRA_TITLE),
            )
            assertEquals(context.getString(body), notification.extras.getString(Notification.EXTRA_TEXT))
            val tap = shadowOf(notification.contentIntent).savedIntent
            assertEquals(MainActivity.TAB_PARTNER, tap.getStringExtra(MainActivity.EXTRA_START_TAB))
            assertNull(tap.getStringExtra(MainActivity.EXTRA_OPEN_PLAN))
            // Owner report 2026-10-31: the tap must select the pair the post concerns.
            assertEquals(PAIR_ID, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER))
            // Owner ask 2026-11-02: and land on Rules & blocks, where the change is listed.
            assertEquals(VIEW_RULES, tap.getStringExtra(MainActivity.EXTRA_OPEN_PARTNER_VIEW))
            // Without an event key the per-pair entry still replaces in place: never stacks.
            assertEquals(1, manager.activeNotifications.size)
        }
    }

    /** Owner report 2026-11-22 (critical): Instagram/WhatsApp/Chrome re-enables each posted
     *  to the same per-pair tray entry, so a burst collapsed and changes were unseen. With
     *  the wire event id as key, every change keeps its own entry and its own named copy. */
    @Test
    fun ruleChanged_distinctEventsKeepDistinctTrayEntries() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.ENABLED, null, eventKey = "evt-instagram",
        )
        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.ENABLED, null, eventKey = "evt-whatsapp",
        )
        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.ENABLED, null, eventKey = "evt-instagram",
        )

        val entries = manager.activeNotifications.filter {
            it.id == PartnerNotifications.idFor(PartnerNotifications.NOTIF_PARTNER_EVENT, PAIR_ID)
        }
        assertEquals("two events, one redelivery -> two entries", 2, entries.size)
        assertEquals(
            setOf(
                PartnerNotifications.partnerTag("event", "$PAIR_ID/evt-instagram"),
                PartnerNotifications.partnerTag("event", "$PAIR_ID/evt-whatsapp"),
            ),
            entries.map { it.tag }.toSet(),
        )
        assertEquals(
            "a re-enable reads switched on, never updated",
            context.getString(R.string.partner_rule_event_enabled),
            entries.first().notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    /** Owner report 2026-10-31 ("what have I been added to?"): the body names the app, and a
     *  member of a named batch names the batch; a batch-level row states its size. */
    @Test
    fun ruleChanged_namedIdentityAndBatchContext() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)

        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.CREATED,
            RuleIdentity(label = "Instagram", targetType = RuleTargetType.APP, batchLabel = "Social media"),
        )
        assertEquals(
            context.getString(R.string.partner_rule_event_added_in_batch, "Instagram", "Social media"),
            manager.activeNotifications.last().notification.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.CREATED,
            RuleIdentity(label = "Social media", targetType = RuleTargetType.BATCH, itemCount = 4),
        )
        assertEquals(
            context.resources.getQuantityString(
                R.plurals.partner_rule_event_added_batched, 4, "Social media", 4,
            ),
            manager.activeNotifications.last().notification.extras.getString(Notification.EXTRA_TEXT),
        )

        PartnerNotifications.notifyRuleChanged(
            context, PAIR_ID, PARTNER_NAME, RuleChange.EXPIRED,
            RuleIdentity(label = "TikTok", targetType = RuleTargetType.APP),
        )
        assertEquals(
            context.getString(R.string.partner_rule_event_expired_labeled, "TikTok"),
            manager.activeNotifications.last().notification.extras.getString(Notification.EXTRA_TEXT),
        )
    }

    private fun payload(
        type: String,
        text: String = "streak:7",
        stateAfter: ActivityStateAfter? = null,
        plan: PlanBody? = null,
        appLabel: String? = null,
    ) = EventPayload(type = type, text = text, stateAfter = stateAfter, plan = plan, appLabel = appLabel)

    private companion object {
        const val PAIR_ID = "pair-alpha"
        const val PARTNER_NAME = "Mama"
        const val OCCURRED_AT = 1_758_000_000_000L
        const val NOTIFICATION_ID = "3f0a2f0e-9a51-4f4d-8c3e-2c9b0a6d1e77"
    }
}
