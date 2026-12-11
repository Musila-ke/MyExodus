package com.example.myexodus.ui.partner

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.example.myexodus.R
import com.example.myexodus.domainintel.CategoryCount
import com.example.myexodus.domainintel.CategoryDigestReport
import com.example.myexodus.domainintel.CategoryTaxonomy
import com.example.myexodus.domainintel.PartnerInbox
import com.example.myexodus.domainintel.PartnerSharingEvent
import com.example.myexodus.domainintel.PartnerSharingState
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
                CategoryReportsView(onLoad = onLoad)
            }
        }
    }

    private fun emptyInbox() = PartnerInbox(digests = emptyList(), protectionStatus = emptyList())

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
        compose.onNodeWithText(
            compose.activity.resources.getQuantityString(
                R.plurals.partner_reports_blocked_count, 3, 3,
            ),
        ).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_source_note)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_empty_title)).assertDoesNotExist()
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
        compose.onNodeWithText(
            str(R.string.partner_reports_sharing_categories, adult),
            substring = true,
        ).assertIsDisplayed()
        compose.onNodeWithText(
            str(R.string.partner_reports_sharing_protection_on),
            substring = true,
        ).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.partner_reports_updates_title)).assertIsDisplayed()
        compose.onNodeWithText(
            str(R.string.partner_reports_event_category_on, adult),
        ).assertIsDisplayed()
    }
}
