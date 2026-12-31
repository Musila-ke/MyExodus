package com.example.myexodus.accountability.sync

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Plan Step 9 (§8.12) payload contract, client side: the wake is a generic sync trigger, the
 * message id is optional, the legacy type still routes, an unknown schema version or malformed
 * id is ignored, and the silent liveness probe maps to a forced heartbeat (never a visible
 * notification).
 */
class PartnerPushParserTest {

    @Test
    fun genericWakeWithMessageId_routesThatMessageFirst() {
        assertEquals(
            PartnerPushWake.Sync(MESSAGE_ID),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "SYNC_AVAILABLE", "messageId" to MESSAGE_ID),
            ),
        )
    }

    @Test
    fun genericWakeWithoutMessageId_runsAFullSyncPass() {
        assertEquals(
            PartnerPushWake.Sync(null),
            PartnerPushParser.parse(mapOf("v" to "1", "type" to "SYNC_AVAILABLE")),
        )
        assertEquals(
            PartnerPushWake.Sync(null),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "SYNC_AVAILABLE", "messageId" to ""),
            ),
        )
    }

    @Test
    fun preVersioningPayload_stillRoutes() {
        assertEquals(
            PartnerPushWake.Sync(MESSAGE_ID),
            PartnerPushParser.parse(
                mapOf("type" to "domain-event", "messageId" to MESSAGE_ID),
            ),
        )
    }

    @Test
    fun unknownSchemaVersion_isIgnoredRatherThanGuessed() {
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf("v" to "2", "type" to "SYNC_AVAILABLE", "messageId" to MESSAGE_ID),
            ),
        )
    }

    @Test
    fun legacyTypeWithoutAnId_isIgnored() {
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(mapOf("type" to "domain-event")),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(mapOf("type" to "domain-event", "messageId" to "")),
        )
    }

    @Test
    fun malformedMessageId_isIgnored_neverSanitized() {
        for (id in listOf("has space", "has/slash", "has.dot", "a".repeat(129), "?", "ümlaut")) {
            assertEquals(
                "id=$id",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf("v" to "1", "type" to "SYNC_AVAILABLE", "messageId" to id),
                ),
            )
        }
    }

    @Test
    fun checkinReminder_hasNothingToPull() {
        // Legacy DMS probe carries no probeId; the signed-contact evaluator's probe does.
        assertEquals(
            PartnerPushWake.LivenessProbe(null),
            PartnerPushParser.parse(mapOf("v" to "1", "type" to "LIVENESS_PROBE")),
        )
        assertEquals(
            PartnerPushWake.LivenessProbe(PROBE_ID),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "LIVENESS_PROBE", "probeId" to PROBE_ID),
            ),
        )
    }

    @Test
    fun malformedProbeId_isIgnored_neverRepaired() {
        for (id in listOf("short", "has space", "has/slash", "a".repeat(161), "ümlaut")) {
            assertEquals(
                "id=$id",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf("v" to "1", "type" to "LIVENESS_PROBE", "probeId" to id),
                ),
            )
        }
    }

    @Test
    fun partnerEventWake_runsASyncPassThatPullsTheMailbox() {
        // functions/partner-notify.js wake: data { v:'1', type:'PARTNER_EVENT', eventId }.
        // The event id is not a message id — the mailbox pull reconciles by receipt watermark.
        assertEquals(
            PartnerPushWake.Sync(null),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_EVENT", "eventId" to "evt-1"),
            ),
        )
    }

    @Test
    fun availabilityNotice_carriesTheLocalLookupKeys() {
        // Owner ruling 2026-11-12 (D16 precedent): the DMS notice is data-only; the app
        // renders the named copy and owns the tap. functions/dms-processor.js buildDmsMessage
        // emits exactly these keys.
        assertEquals(
            PartnerPushWake.Availability(PAIR_ID, PartnerPushParser.NOTICE_AVAILABILITY_6H),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1",
                    "type" to "PARTNER_AVAILABILITY",
                    "pairId" to PAIR_ID,
                    "noticeType" to PartnerPushParser.NOTICE_AVAILABILITY_6H,
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.Availability(PAIR_ID, PartnerPushParser.NOTICE_ENFORCEMENT_DEGRADED),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1",
                    "type" to "PARTNER_AVAILABILITY",
                    "pairId" to PAIR_ID,
                    "noticeType" to PartnerPushParser.NOTICE_ENFORCEMENT_DEGRADED,
                ),
            ),
        )
    }

    @Test
    fun availabilityNoticeWithAnUnusablePairId_stillShows_genericCopy() {
        // Same contract as the nudge: a malformed pair id only costs the name.
        assertEquals(
            PartnerPushWake.Availability(null, PartnerPushParser.NOTICE_RECOVERY),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1",
                    "type" to "PARTNER_AVAILABILITY",
                    "pairId" to "not a pair id",
                    "noticeType" to PartnerPushParser.NOTICE_RECOVERY,
                ),
            ),
        )
    }

    @Test
    fun availabilityNoticeWithAnUnknownType_isIgnored() {
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1",
                    "type" to "PARTNER_AVAILABILITY",
                    "pairId" to PAIR_ID,
                    "noticeType" to "SOMETHING_NEW",
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_AVAILABILITY", "pairId" to PAIR_ID),
            ),
        )
    }

    @Test
    fun categoryDigestWake_carriesOnlyTheOpaqueId() {
        // Plan §8.14: functions/category-inbox-logic.js buildCategoryWakeData emits exactly
        // { v, type, id } — no category, count, or uid rides in the payload.
        assertEquals(
            PartnerPushWake.CategoryReport(MESSAGE_ID),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_CATEGORY_DIGEST", "id" to MESSAGE_ID),
            ),
        )
    }

    @Test
    fun categoryDigestWake_withoutAUsableId_isIgnored() {
        // This type exists only to point at one digest; unlike SYNC_AVAILABLE there is no
        // generic-wake meaning, and an id must be a Firestore-shaped document id.
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(mapOf("v" to "1", "type" to "PARTNER_CATEGORY_DIGEST")),
        )
        for (id in listOf("", "has space", "has/slash", "a".repeat(129), "ümlaut")) {
            assertEquals(
                "id=$id",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf("v" to "1", "type" to "PARTNER_CATEGORY_DIGEST", "id" to id),
                ),
            )
        }
    }

    @Test
    fun categoryDigestWake_carriesTheRoutingPairId() {
        // Owner report 2026-12-19: pairId rides along so the tap opens that pair's reports
        // page and the copy can name the partner; an unusable value only costs the routing.
        assertEquals(
            PartnerPushWake.CategoryReport(MESSAGE_ID, PAIR_ID),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_CATEGORY_DIGEST", "id" to MESSAGE_ID,
                    "pairId" to PAIR_ID,
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.CategoryReport(MESSAGE_ID, null),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_CATEGORY_DIGEST", "id" to MESSAGE_ID,
                    "pairId" to "has space",
                ),
            ),
        )
    }

    @Test
    fun sharingUpdateWake_legacyPayload_carriesDirectionAndOpaqueIdOnly() {
        // Pre-2026-12-12 payloads have no scope: keep the event and render the generic copy.
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, true, null, emptyList()),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID, "change" to "ON"),
            ),
        )
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, false, null, emptyList()),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID, "change" to "OFF"),
            ),
        )
    }

    @Test
    fun sharingUpdateWake_parsesScopeAndCategoryIds() {
        // Owner directive 2026-12-12: {scope, categoryIds} name what changed; ids are a
        // comma-joined string because FCM data values are strings.
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, true, PartnerPushParser.SCOPE_CATEGORY, listOf(2)),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID,
                    "change" to "ON", "scope" to "CATEGORY", "categoryIds" to "2",
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, false, PartnerPushParser.SCOPE_CATEGORY, listOf(1, 3)),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID,
                    "change" to "OFF", "scope" to "CATEGORY", "categoryIds" to "1,3",
                ),
            ),
        )
        // Protection scope ignores any stray ids.
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, true, PartnerPushParser.SCOPE_PROTECTION, emptyList()),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID,
                    "change" to "ON", "scope" to "PROTECTION", "categoryIds" to "2",
                ),
            ),
        )
        // An unknown scope keeps the event but falls back to the generic copy.
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, true, null, emptyList()),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID,
                    "change" to "ON", "scope" to "COUNT", "categoryIds" to "2",
                ),
            ),
        )
        // Malformed ids are dropped, never repaired into someone else's category.
        assertEquals(
            PartnerPushWake.SharingUpdate(MESSAGE_ID, true, PartnerPushParser.SCOPE_CATEGORY, listOf(2)),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID,
                    "change" to "ON", "scope" to "CATEGORY", "categoryIds" to " 2,abc,-1,",
                ),
            ),
        )
    }

    @Test
    fun sharingUpdateWake_carriesTheRoutingPairId() {
        // Owner report 2026-12-19: pairId routes the tap to that pair's reports page.
        assertEquals(
            PartnerPushWake.SharingUpdate(
                MESSAGE_ID, true, PartnerPushParser.SCOPE_CATEGORY, listOf(2), PAIR_ID,
            ),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE", "id" to MESSAGE_ID,
                    "change" to "ON", "scope" to "CATEGORY", "categoryIds" to "2",
                    "pairId" to PAIR_ID,
                ),
            ),
        )
    }

    @Test
    fun sharingUpdateWake_withAnUnknownDirectionOrBadId_isIgnored() {
        for (change in listOf("on", "TOGGLED", "", "1")) {
            assertEquals(
                "change=$change",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf(
                        "v" to "1", "type" to "PARTNER_SHARING_UPDATE",
                        "id" to MESSAGE_ID, "change" to change,
                    ),
                ),
            )
        }
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(mapOf("v" to "1", "type" to "PARTNER_SHARING_UPDATE", "change" to "ON")),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_SHARING_UPDATE",
                    "id" to "has space", "change" to "ON",
                ),
            ),
        )
    }

    @Test
    fun protectionUpdateWake_parsesStoppedAndDegradedWithRouting() {
        // ADR #350: the closed two-value state vocabulary plus the routing pairId.
        assertEquals(
            PartnerPushWake.ProtectionUpdate(MESSAGE_ID, PartnerPushParser.STATE_STOPPED, PAIR_ID),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                    "state" to "STOPPED", "pairId" to PAIR_ID,
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.ProtectionUpdate(MESSAGE_ID, PartnerPushParser.STATE_DEGRADED),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                    "state" to "DEGRADED",
                ),
            ),
        )
    }

    @Test
    fun protectionUpdateWake_carriesTheClosedCauseOnlyForDegraded() {
        // ADR #355: DEGRADED carries a closed cause token; an unknown cause or a cause on a
        // non-DEGRADED state is dropped to null (generic copy) without losing the event.
        val degraded = PartnerPushParser.parse(
            mapOf(
                "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                "state" to "DEGRADED", "cause" to "DNS_UPSTREAM_UNREACHABLE",
            ),
        )
        assertEquals(
            PartnerPushWake.ProtectionUpdate(
                MESSAGE_ID, PartnerPushParser.STATE_DEGRADED, null,
                PartnerPushParser.CAUSE_DNS_UPSTREAM_UNREACHABLE,
            ),
            degraded,
        )
        assertEquals(
            PartnerPushWake.ProtectionUpdate(MESSAGE_ID, PartnerPushParser.STATE_DEGRADED),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                    "state" to "DEGRADED", "cause" to "FREE TEXT",
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.ProtectionUpdate(MESSAGE_ID, PartnerPushParser.STATE_STOPPED),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                    "state" to "STOPPED", "cause" to "DNS_UPSTREAM_UNREACHABLE",
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.ProtectionUpdate(MESSAGE_ID, PartnerPushParser.STATE_RECOVERED),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                    "state" to "RECOVERED",
                ),
            ),
        )
        for (cause in listOf(
            "DNS_UPSTREAM_UNREACHABLE", "PRIVATE_DNS_ACTIVE", "DNS_LOOP_DOWN", "FILTER_DATA",
        )) {
            assertEquals(
                cause,
                (PartnerPushParser.parse(
                    mapOf(
                        "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "id" to MESSAGE_ID,
                        "state" to "DEGRADED", "cause" to cause,
                    ),
                ) as PartnerPushWake.ProtectionUpdate).cause,
            )
        }
    }

    @Test
    fun protectionUpdateWake_withAnUnknownStateOrBadId_isIgnored() {
        for (state in listOf("ACTIVE", "DISABLED", "stopped", "", "ON")) {
            assertEquals(
                "state=$state",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf(
                        "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE",
                        "id" to MESSAGE_ID, "state" to state,
                    ),
                ),
            )
        }
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_PROTECTION_UPDATE", "state" to "STOPPED"),
            ),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_PROTECTION_UPDATE",
                    "id" to "has space", "state" to "STOPPED",
                ),
            ),
        )
    }

    @Test
    fun browserAlertWake_parsesUninstallSignalAndPermissionKinds() {
        // #187 (ADR #378): the uninstall removal signal and the closed permission-loss kinds.
        assertEquals(
            PartnerPushWake.BrowserAlert(
                MESSAGE_ID, PartnerPushParser.KIND_BROWSER_UNINSTALL, PAIR_ID,
            ),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_UNINSTALL_SIGNAL", "id" to MESSAGE_ID,
                    "pairId" to PAIR_ID,
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.BrowserAlert(MESSAGE_ID, PartnerPushParser.KIND_BROWSER_UNINSTALL),
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_UNINSTALL_SIGNAL", "id" to MESSAGE_ID),
            ),
        )
        for (kind in listOf(
            PartnerPushParser.KIND_HOST_ACCESS_LOST,
            PartnerPushParser.KIND_PRIVATE_WINDOW_LOST,
        )) {
            assertEquals(
                PartnerPushWake.BrowserAlert(MESSAGE_ID, kind, PAIR_ID),
                PartnerPushParser.parse(
                    mapOf(
                        "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to MESSAGE_ID,
                        "kind" to kind, "pairId" to PAIR_ID,
                    ),
                ),
            )
        }
    }

    @Test
    fun browserAlertWake_withAnUnknownKindOrBadId_isIgnored() {
        // The alert type carries only the two permission kinds; UNINSTALL rides its own type.
        for (kind in listOf("UNINSTALL", "host_access_lost", "", "FREE TEXT")) {
            assertEquals(
                "kind=$kind",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf(
                        "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to MESSAGE_ID,
                        "kind" to kind,
                    ),
                ),
            )
        }
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_BROWSER_ALERT", "kind" to "HOST_ACCESS_LOST"),
            ),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to "has space",
                    "kind" to "HOST_ACCESS_LOST",
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(mapOf("v" to "1", "type" to "PARTNER_UNINSTALL_SIGNAL")),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf("v" to "1", "type" to "PARTNER_UNINSTALL_SIGNAL", "id" to "has space"),
            ),
        )
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf("v" to "2", "type" to "PARTNER_UNINSTALL_SIGNAL", "id" to MESSAGE_ID),
            ),
        )
    }

    @Test
    fun browserAlertWake_siteBlockedCarriesAValidatedHost() {
        // #220 (owner directive 2026-12-31): SITE_BLOCKED names the personal-rule host the
        // laptop browser blocked; the host must satisfy the domain contract.
        assertEquals(
            PartnerPushWake.BrowserAlert(
                MESSAGE_ID, PartnerPushParser.KIND_SITE_BLOCKED, PAIR_ID, "instagram.com",
            ),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to MESSAGE_ID,
                    "kind" to PartnerPushParser.KIND_SITE_BLOCKED,
                    "host" to "instagram.com", "pairId" to PAIR_ID,
                ),
            ),
        )
        assertEquals(
            PartnerPushWake.BrowserAlert(
                MESSAGE_ID, PartnerPushParser.KIND_SITE_BLOCKED, null, "sub.a-b.example.com",
            ),
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to MESSAGE_ID,
                    "kind" to PartnerPushParser.KIND_SITE_BLOCKED,
                    "host" to "sub.a-b.example.com",
                ),
            ),
        )
        for (host in listOf(
            "Instagram.com", "localhost", "1.2.3.4", "a..example", "-bad.example",
            "bad-.example", "bad_label.example", "a.example.", "",
        )) {
            assertEquals(
                "host=$host",
                PartnerPushWake.Ignored,
                PartnerPushParser.parse(
                    mapOf(
                        "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to MESSAGE_ID,
                        "kind" to PartnerPushParser.KIND_SITE_BLOCKED, "host" to host,
                    ),
                ),
            )
        }
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(
                mapOf(
                    "v" to "1", "type" to "PARTNER_BROWSER_ALERT", "id" to MESSAGE_ID,
                    "kind" to PartnerPushParser.KIND_SITE_BLOCKED,
                ),
            ),
        )
    }

    @Test
    fun unknownOrAbsentType_isIgnored() {
        assertEquals(PartnerPushWake.Ignored, PartnerPushParser.parse(emptyMap()))
        assertEquals(PartnerPushWake.Ignored, PartnerPushParser.parse(mapOf("v" to "1")))
        assertEquals(
            PartnerPushWake.Ignored,
            PartnerPushParser.parse(mapOf("v" to "1", "type" to "SOMETHING_ELSE")),
        )
    }

    @Test
    fun theServerPayloadConstantsAgree() {
        // functions/dms-processor.js and functions/relay-logic.js build exactly these keys.
        assertEquals("SYNC_AVAILABLE", PartnerPushParser.TYPE_SYNC_AVAILABLE)
        assertEquals("LIVENESS_PROBE", PartnerPushParser.TYPE_LIVENESS_PROBE)
        assertEquals("messageId", PartnerPushParser.KEY_MESSAGE_ID)
    }

    private companion object {
        const val MESSAGE_ID = "3f0a2f0e-9a51-4f4d-8c3e-2c9b0a6d1e77"
        const val PROBE_ID = "probe-ep-3f0a2f0e9a514f4d8c3e2c9b0a6d1e77"
        const val PAIR_ID = "P9XVqUX138cSgaFSUsyhFyrz5Sp2_ylUBz1E5uteZyZFUmTdn7Zbak6p2"
    }
}
