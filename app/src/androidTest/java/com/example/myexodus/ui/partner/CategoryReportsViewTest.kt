package com.example.myexodus.ui.partner

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.example.myexodus.R
import com.example.myexodus.browser.api.BrowserCategoryCount
import com.example.myexodus.browser.api.BrowserSummary
import com.example.myexodus.domainintel.CategoryCount
import com.example.myexodus.domainintel.CategoryDigestReport
import com.example.myexodus.domainintel.CategoryTaxonomy
import com.example.myexodus.domainintel.PartnerInbox
import com.example.myexodus.domainintel.PartnerProtectionStatus
import com.example.myexodus.domainintel.PartnerSharingEvent
import com.example.myexodus.domainintel.PartnerSharingState
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The partner's reports page in its three states, rendered in the hub's real topology (a
 * verticalScroll column — the exact shape that crashed 2026-12-11 when the view scrolled
 * itself a second time). Copy contract §8.14: counts are "blocked requests", never visits.
 */
@RunWith(AndroidJUnit4::class)
class CategoryReportsViewTest {

    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private fun str(resId: Int, vararg args: Any): String = compose.activity.getString(resId, *args)

    private fun render(onLoad: suspend () -> PartnerInbox?) {
        compose.setContent {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                CategoryReportsView(pairId = "pair-a", onLoad = { onLoad() })
            }
        }
    }

    /** Owner decision 2026-12-12: switching partners with the page open refetches for the new
     *  pair — the previous partner's report never survives under the new context line. */
    @Test
    fun partnerSwitch_refetchesTheReportForTheNewPair() {
        val requested = mutableListOf<String>()
        var pairId by mutableStateOf("pair-a")
        compose.setContent {
            CategoryReportsView(
                pairId = pairId,
                onLoad = {
                    requested += it
                    emptyInbox()
                },
            )
        }
        compose.waitUntil { requested.isNotEmpty() }
        assertEquals(listOf("pair-a"), requested)

        pairId = "pair-b"
        compose.waitUntil { requested.size == 2 }
        assertEquals(listOf("pair-a", "pair-b"), requested)
    }

    private fun emptyInbox() = PartnerInbox(digests = emptyList(), protectionStatus = emptyList())

    private fun day(iso: String): String =
        LocalDate.parse(iso).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM))

    /** Owner incident 2026-12-13: the check-in the partner was notified about must replace
     *  the "no recent device check-in" claim, while the state stays honestly unknown. */
    @Test
    fun protectionCheckIn_surfacesWithoutFakingAProtectionState() {
        val now = 1_760_000_000_000L
        compose.setContent {
            CompositionLocalProvider(LocalPartnerNowMillis provides now) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    CategoryReportsView(pairId = "pair-a", onLoad = {
                        PartnerInbox(
                            digests = emptyList(),
                            protectionStatus = listOf(
                                PartnerProtectionStatus(
                                    subjectUid = "subject",
                                    state = "NO_RECENT_CHECK_IN",
                                    freshness = "NONE",
                                    datasetSequence = 0,
                                    lastReceivedAtMs = null,
                                    lastCheckInAtMs = now - 5 * 60 * 1000,
                                    source = "device_reported",
                                ),
                            ),
                        )
                    })
                }
            }
        }

        compose.onNodeWithText(
            compose.activity.getString(R.string.partner_protection_checkin_only, "5m ago"),
        ).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_protection_unknown)).assertDoesNotExist()
        compose.onNodeWithText(str(R.string.partner_reports_state_unknown)).assertIsDisplayed()
    }

    @Test
    fun empty_showsTheExplanation_insideTheHubScroll() {
        render { emptyInbox() }

        compose.onNodeWithText(str(R.string.partner_reports_empty_title)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_empty_body)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_error_title)).assertDoesNotExist()
    }

    @Test
    fun failure_showsTheError_andRetryRerunsTheLoad() {
        var attempts = 0
        render {
            attempts++
            if (attempts == 1) null else emptyInbox()
        }

        compose.onNodeWithText(str(R.string.partner_reports_error_title)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_retry)).performClick()
        compose.onNodeWithText(str(R.string.partner_reports_empty_title)).assertIsDisplayed()
        assertEquals(2, attempts)
    }

    @Test
    fun digest_showsTheCategoryAndBlockedRequestCount_withTheSourceNote() {
        render {
            PartnerInbox(
                digests = listOf(
                    CategoryDigestReport(
                        utcDate = "2026-12-10",
                        notificationId = "0f0f0f0f-0000-4000-8000-000000000001",
                        subjectUid = "subject",
                        categories = listOf(CategoryCount(CategoryTaxonomy.BETTING, 3)),
                        generatedAtMs = 0,
                        source = "device",
                    ),
                ),
                protectionStatus = emptyList(),
            )
        }

        compose.onNodeWithText(str(R.string.category_name_betting)).assertIsDisplayed()
        // The hero total and the category row both carry the same plural sentence.
        compose.onAllNodesWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_blocked_count, 3, 3,
            ),
        ).assertCountEquals(2)
        compose.onNodeWithText(str(R.string.partner_reports_source_note)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_empty_title)).assertDoesNotExist()
        compose.onNodeWithText(day("2026-12-10")).assertIsDisplayed()
    }

    /** Owner directive 2026-12-15: schema-v2 digests count distinct blocked websites — the
     *  hero and the category row state websites, and the note explains that basis. */
    @Test
    fun websiteBasisDigest_showsWebsites_notRequests() {
        render {
            PartnerInbox(
                digests = listOf(
                    CategoryDigestReport(
                        utcDate = "2026-12-15",
                        notificationId = "0f0f0f0f-0000-4000-8000-000000000002",
                        subjectUid = "subject",
                        categories = listOf(CategoryCount(CategoryTaxonomy.ADULT, 5)),
                        generatedAtMs = 0,
                        source = "device_reported",
                        countBasis = "websites",
                    ),
                ),
                protectionStatus = emptyList(),
            )
        }

        compose.onAllNodesWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_blocked_websites, 5, 5,
            ),
        ).assertCountEquals(2)
        compose.onNodeWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_blocked_count, 5, 5,
            ),
        ).assertDoesNotExist()
        compose.onNodeWithText(str(R.string.partner_reports_source_note_websites)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_source_note)).assertDoesNotExist()
    }

    /** Mixed history: a legacy request-basis day and a website-basis day each keep their own
     *  unit, and the note explains both instead of mislabeling either day. */
    @Test
    fun mixedBasisDigests_eachDayKeepsItsOwnUnit() {
        render {
            PartnerInbox(
                digests = listOf(
                    CategoryDigestReport(
                        utcDate = "2026-12-15",
                        notificationId = "0f0f0f0f-0000-4000-8000-000000000003",
                        subjectUid = "subject",
                        categories = listOf(CategoryCount(CategoryTaxonomy.ADULT, 4)),
                        generatedAtMs = 0,
                        source = "device_reported",
                        countBasis = "websites",
                    ),
                    CategoryDigestReport(
                        utcDate = "2026-12-14",
                        notificationId = "0f0f0f0f-0000-4000-8000-000000000004",
                        subjectUid = "subject",
                        categories = listOf(CategoryCount(CategoryTaxonomy.ADULT, 518)),
                        generatedAtMs = 0,
                        source = "device_reported",
                    ),
                ),
                protectionStatus = emptyList(),
            )
        }

        compose.onAllNodesWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_blocked_websites, 4, 4,
            ),
        ).assertCountEquals(2)
        compose.onAllNodesWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_blocked_count, 518, 518,
            ),
        ).assertCountEquals(1)
        compose.onNodeWithText(str(R.string.partner_reports_source_note_mixed)).assertIsDisplayed()
    }

    /** Owner directive 2026-12-12: older days compress into one card under the newest-day hero. */
    @Test
    fun multipleDigests_olderDays_compressUnderTheHero() {
        val digest = { date: String, count: Long ->
            CategoryDigestReport(
                utcDate = date,
                notificationId = "0f0f0f0f-0000-4000-8000-0000000000$count",
                subjectUid = "subject",
                categories = listOf(CategoryCount(CategoryTaxonomy.BETTING, count)),
                generatedAtMs = 0,
                source = "device",
            )
        }
        render {
            PartnerInbox(
                digests = listOf(digest("2026-12-10", 3), digest("2026-12-09", 5)),
                protectionStatus = emptyList(),
            )
        }

        compose.onNodeWithText(day("2026-12-10")).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_earlier_days)).assertIsDisplayed()
        compose.onNodeWithText(day("2026-12-09")).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_source_note)).assertIsDisplayed()
    }

    /** Owner directive 2026-12-11: the partner sees what is shared right now and the recent
     *  toggle changes — a switch flipped off is feedback, not silence. */
    @Test
    fun sharingStateAndRecentChanges_renderTheFeedback() {
        render {
            PartnerInbox(
                digests = emptyList(),
                protectionStatus = emptyList(),
                sharing = listOf(
                    PartnerSharingState(
                        subjectUid = "subject",
                        categories = listOf(CategoryTaxonomy.ADULT),
                        protectionSharing = true,
                    ),
                ),
                sharingEvents = listOf(
                    PartnerSharingEvent(
                        subjectUid = "subject",
                        kind = "CATEGORY_ON",
                        categoryIds = listOf(CategoryTaxonomy.ADULT),
                        atMs = 1_758_000_000_000L,
                    ),
                ),
            )
        }

        val adult = compose.activity.getString(R.string.category_name_adult)
        compose.onNodeWithText(str(R.string.partner_reports_sharing_title)).assertIsDisplayed()
        compose.onNodeWithText(adult).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_shared)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_updates_title)).assertIsDisplayed()
        compose.onNodeWithText(
            str(R.string.partner_reports_event_category_on, adult),
        ).assertIsDisplayed()
    }

    /** Browser plan §4.13/§8.12: the browser summary card carries the plan's exact metric
     *  label, the received date, the four categories and the incomplete-telemetry note;
     *  it never blocks or replaces the digests when the fetch fails (null). */
    @Test
    fun browserSummary_showsApproximateReportedDisplaysWithTheRequiredLabel() {
        compose.setContent {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                CategoryReportsView(
                    pairId = "pair-a",
                    onLoad = { emptyInbox() },
                    onLoadBrowserSummary = {
                        BrowserSummary(
                            timeZone = "Africa/Nairobi",
                            receivedDay = "2026-12-28",
                            metric = "reported_block_page_displays",
                            approximate = true,
                            categories = listOf(
                                BrowserCategoryCount("adult", 4),
                                BrowserCategoryCount("gambling", 0),
                                BrowserCategoryCount("social", 2),
                                BrowserCategoryCount("personal_rule", 1),
                            ),
                            telemetryIncomplete = true,
                        )
                    },
                )
            }
        }

        compose.onNodeWithText(str(R.string.partner_reports_browser_title)).assertIsDisplayed()
        compose.onNodeWithText(day("2026-12-28")).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.category_name_adult)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.category_name_betting)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.category_name_social)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_browser_personal_rule)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_browser_note)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_browser_incomplete)).assertIsDisplayed()
    }

    /** Owner directive 2026-12-12 (cognitive load): changes disclose four at a time. */
    @Test
    fun moreThanFourChanges_hideBehindOneToggle() {
        val categories = listOf(
            CategoryTaxonomy.SOCIAL, CategoryTaxonomy.ADULT, CategoryTaxonomy.BETTING,
            CategoryTaxonomy.VIDEO, CategoryTaxonomy.NEWS,
        )
        render {
            PartnerInbox(
                digests = emptyList(),
                protectionStatus = emptyList(),
                sharingEvents = categories.mapIndexed { index, id ->
                    PartnerSharingEvent(
                        subjectUid = "subject",
                        kind = "CATEGORY_ON",
                        categoryIds = listOf(id),
                        atMs = 1_758_000_000_000L + index,
                    )
                },
            )
        }

        val news = compose.activity.getString(R.string.category_name_news)
        val newsLine = str(R.string.partner_reports_event_category_on, news)
        compose.onNodeWithText(newsLine).assertDoesNotExist()
        compose.onNodeWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_show_all_changes, 5, 5,
            ),
        ).performClick()
        compose.onNodeWithText(newsLine).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_show_fewer)).performClick()
        compose.onNodeWithText(newsLine).assertDoesNotExist()
    }
}
