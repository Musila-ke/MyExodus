package com.example.myexodus.ui.partner

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ToggleOff
import androidx.compose.material.icons.outlined.ToggleOn
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.example.myexodus.R
import com.example.myexodus.browser.api.BrowserCategoryCount
import com.example.myexodus.browser.api.BrowserSummary
import com.example.myexodus.browser.api.BrowserSummarySite
import com.example.myexodus.domainintel.CategoryCount
import com.example.myexodus.domainintel.CategoryDigestReport
import com.example.myexodus.domainintel.PartnerInbox
import com.example.myexodus.domainintel.PartnerProtectionStatus
import com.example.myexodus.domainintel.PartnerSharingEvent
import com.example.myexodus.domainintel.PartnerSharingState
import com.example.myexodus.ui.PillTone
import com.example.myexodus.ui.StatusPill
import com.example.myexodus.ui.relativeTimeText
import com.example.myexodus.ui.settings.categoryNameRes
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * Plan §8.14/AR-08: the partner's view of the server-authoritative category digests. Fetched
 * on open over the authenticated callable — the server revalidates the relationship and live
 * consent, so a revoked digest never renders even if this phone still shows an older wake.
 *
 * Copy contract (§8.14): every line says "device-reported blocked DNS requests" and explains
 * that background requests may contribute; nothing here claims the subject intentionally
 * visited a site or category. Category names appear only after this authenticated fetch,
 * never in a notification.
 *
 * Owner decision 2026-12-12: the read is scoped to the selected pairing ([pairId] is a fetch
 * key, so switching partners refetches the whole report), so every card on the page describes
 * the one partner the hub is showing. Rows still carry the subject uid for dedupe and
 * diagnostics.
 *
 * Owner directive 2026-12-11: the reply also carries the live sharing state and the recent
 * toggle changes, so flipping a toggle off is visible feedback to the partner, not silence.
 *
 * Layout redesigned 2026-12-12 (owner: "the ui is super ugly", cognitive overload). The page
 * reads in the order the questions are asked — what is shared right now, what changed, then
 * the newest day's report as a hero with proportional bars; older days compress to one card.
 * Long lists disclose on demand (four rows, then a Show-all toggle). The host already pads
 * the page, so this view adds none; type scales through the theme, chips wrap, and every bar
 * carries its number beside it (never color alone).
 */
@Composable
internal fun CategoryReportsView(
    pairId: String,
    onLoad: suspend (String) -> PartnerInbox?,
    onLoadBrowserSummary: suspend (String) -> BrowserSummary? = { null },
) {
    var attempt by remember { mutableIntStateOf(0) }
    var loading by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    var inbox by remember { mutableStateOf(PartnerInbox(emptyList(), emptyList())) }
    var browserSummary by remember { mutableStateOf<BrowserSummary?>(null) }

    // pairId is a key, not just an argument: the subpage deliberately stays open across a
    // partner switch (#96), so without this the previous partner's report would sit under
    // the new partner's context line until a manual retry.
    LaunchedEffect(attempt, pairId) {
        loading = true
        failed = false
        browserSummary = null
        val loaded = runCatching { onLoad(pairId) }.getOrNull()
        inbox = loaded ?: PartnerInbox(emptyList(), emptyList())
        failed = loaded == null
        loading = false
        // Loaded after the page resolves so a slow browser-summary call never delays the
        // digests; the card is additive and appears only when the fetch succeeds.
        browserSummary = runCatching { onLoadBrowserSummary(pairId) }.getOrNull()
    }

    // Scrolls with the hub's own scroller; a nested verticalScroll here crashed with an
    // infinite-height constraint (2026-12-11).
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when {
            loading -> LoadingSkeleton()
            failed -> PartnerSurface(tone = CardTone.ALERT) {
                Text(
                    stringResource(R.string.partner_reports_error_title),
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(
                    stringResource(R.string.partner_reports_error_body),
                    style = MaterialTheme.typography.bodyMedium,
                )
                Button(onClick = { attempt++ }) {
                    Text(stringResource(R.string.partner_reports_retry))
                }
            }
            else -> {
                inbox.sharing.forEach { state -> SharingCard(state) }
                inbox.protectionStatus.forEach { status -> ProtectionCard(status) }
                if (inbox.sharingEvents.isNotEmpty()) SharingUpdatesCard(inbox.sharingEvents)
                if (inbox.digests.isEmpty()) {
                    PartnerSurface(spacing = 8.dp) {
                        Text(
                            stringResource(R.string.partner_reports_empty_title),
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            stringResource(R.string.partner_reports_empty_body),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                } else {
                    DigestHero(inbox.digests.first())
                    if (inbox.digests.size > 1) EarlierDigests(inbox.digests.drop(1))
                    val note = when {
                        inbox.digests.all { it.countBasis == "websites" } ->
                            R.string.partner_reports_source_note_websites
                        inbox.digests.none { it.countBasis == "websites" } ->
                            R.string.partner_reports_source_note
                        else -> R.string.partner_reports_source_note_mixed
                    }
                    Text(
                        stringResource(note),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                browserSummary?.let { BrowserSummaryCard(it) }
            }
        }
    }
}

/** Static skeleton shaped like the loaded page — no spinner, no shimmer (reduced motion). */
@Composable
private fun LoadingSkeleton() {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        repeat(2) {
            PartnerSurface(spacing = 12.dp) {
                SkeletonBar(widthFraction = 0.45f, heightDp = 18)
                SkeletonBar(widthFraction = 0.9f, heightDp = 14)
                SkeletonBar(widthFraction = 0.6f, heightDp = 14)
            }
        }
        Text(
            stringResource(R.string.partner_reports_loading),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun SkeletonBar(widthFraction: Float, heightDp: Int) {
    Box(
        modifier = Modifier
            .fillMaxWidth(widthFraction)
            .height(heightDp.dp)
            .clip(MaterialTheme.shapes.small)
            .background(MaterialTheme.colorScheme.surfaceContainerHighest),
    )
}

/** Owner directive 2026-12-11: what is shared right now, so a toggle-off is never inferred
 *  from missing reports alone. Category names are allowed here — this is the authenticated
 *  inbox, never a notification. */
@Composable
private fun SharingCard(state: PartnerSharingState) {
    PartnerSurface(spacing = 12.dp) {
        Text(
            stringResource(R.string.partner_reports_sharing_title),
            style = MaterialTheme.typography.titleMedium,
        )
        if (state.categories.isEmpty()) {
            Text(
                stringResource(R.string.partner_reports_sharing_categories_none),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                state.categories.forEach { id -> CategoryChip(id) }
            }
        }
        HorizontalDivider()
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                stringResource(R.string.partner_reports_protection_sharing_row),
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            StatusPill(
                text = stringResource(
                    if (state.protectionSharing) R.string.partner_reports_shared
                    else R.string.partner_reports_not_shared,
                ),
                tone = if (state.protectionSharing) PillTone.POSITIVE else PillTone.QUIET,
            )
        }
    }
}

@Composable
private fun CategoryChip(id: Int) {
    Surface(
        color = MaterialTheme.colorScheme.secondaryContainer,
        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        shape = MaterialTheme.shapes.small,
    ) {
        Text(
            stringResource(categoryNameRes(id)),
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
        )
    }
}

/** Owner directive 2026-12-11: the recorded toggle changes the wakes alerted. An unknown
 *  kind renders nothing — the server vocabulary is closed and this build never guesses.
 *  Four newest by default; the rest sit behind one toggle instead of stretching the page.
 *
 *  Owner ask 2026-12-12 ("too squeezed, everything the same shade"): the title now stands
 *  apart behind a divider, rows breathe at 16dp, and each change leads with an on/off glyph
 *  in one fixed slot, so direction reads before the sentence — which sits quieter
 *  (onSurfaceVariant) than the onSurface title. */
@Composable
private fun SharingUpdatesCard(events: List<PartnerSharingEvent>) {
    var showAll by rememberSaveable { mutableStateOf(false) }
    val visible = if (showAll) events else events.take(UPDATE_PREVIEW_COUNT)
    PartnerSurface(spacing = 12.dp) {
        Text(
            stringResource(R.string.partner_reports_updates_title),
            style = MaterialTheme.typography.titleMedium,
        )
        HorizontalDivider()
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            visible.forEach { event ->
                shareEventLabel(event)?.let { label -> SharingUpdateRow(event, label) }
            }
        }
        if (events.size > UPDATE_PREVIEW_COUNT) {
            TextButton(onClick = { showAll = !showAll }) {
                Text(
                    if (showAll) stringResource(R.string.partner_reports_show_fewer)
                    else pluralStringResource(R.plurals.partner_reports_show_all_changes, events.size, events.size),
                )
            }
        }
    }
}

/** One recorded change: direction glyph, sentence, time. The glyph is a visual anchor only
 *  (null content description) — the sentence always states the state, never tint alone. */
@Composable
private fun SharingUpdateRow(event: PartnerSharingEvent, label: String) {
    val active = event.kind == "CATEGORY_ON" || event.kind == "PROTECTION_ON"
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Icon(
            imageVector = if (active) Icons.Outlined.ToggleOn else Icons.Outlined.ToggleOff,
            contentDescription = null,
            tint = if (active) {
                MaterialTheme.colorScheme.primary
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            },
            modifier = Modifier.size(20.dp),
        )
        Text(
            label,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f),
        )
        Text(
            relativeTimeText(LocalPartnerNowMillis.current, event.atMs),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.End,
        )
    }
}

@Composable
private fun shareEventLabel(event: PartnerSharingEvent): String? {
    val names = event.categoryIds.map { stringResource(categoryNameRes(it)) }.joinToString(", ")
    return when (event.kind) {
        "CATEGORY_ON" -> stringResource(R.string.partner_reports_event_category_on, names)
        "CATEGORY_OFF" -> stringResource(R.string.partner_reports_event_category_off, names)
        "PROTECTION_ON" -> stringResource(R.string.partner_reports_event_protection_on)
        "PROTECTION_OFF" -> stringResource(R.string.partner_reports_event_protection_off)
        else -> null
    }
}

/** §4.12: the consented protection reading as the server computed it on read. The unknown
 *  sentence is fixed by the plan — silence must never read as deliberate disabling.
 *  Owner ask 2026-12-22: the hub reuses this card (not only behind the Reports subpage).
 *
 *  Owner incident 2026-12-13: a check-in the partner was notified about ("phone checked in
 *  again") sat beside "no recent device check-in". The entry now carries the liveness
 *  check-in time, so the unknown branch says what is known — the phone is alive and/or when
 *  protection last reported — without ever inventing a protection state from liveness. */
@Composable
internal fun ProtectionCard(status: PartnerProtectionStatus) {
    val body = when (status.state) {
        "ACTIVE" -> stringResource(R.string.partner_protection_active)
        "DEGRADED" -> stringResource(R.string.partner_protection_degraded)
        "STOPPED" -> stringResource(R.string.partner_protection_stopped)
        "DISABLED" -> stringResource(R.string.partner_protection_disabled)
        else -> {
            val now = LocalPartnerNowMillis.current
            val checkIn = status.lastCheckInAtMs
            val reported = status.lastReceivedAtMs
            when {
                checkIn != null && reported != null -> stringResource(
                    R.string.partner_protection_checkin_and_report,
                    relativeTimeText(now, checkIn),
                    relativeTimeText(now, reported),
                )
                checkIn != null -> stringResource(
                    R.string.partner_protection_checkin_only,
                    relativeTimeText(now, checkIn),
                )
                reported != null -> stringResource(
                    R.string.partner_protection_report_only,
                    relativeTimeText(now, reported),
                )
                else -> stringResource(R.string.partner_protection_unknown)
            }
        }
    }
    val (pillRes, tone) = when (status.state) {
        "ACTIVE" -> R.string.partner_reports_state_on to PillTone.POSITIVE
        "DEGRADED" -> R.string.partner_reports_state_limited to PillTone.NEGATIVE
        "STOPPED", "DISABLED" -> R.string.partner_reports_state_off to PillTone.QUIET
        else -> R.string.partner_reports_state_unknown to PillTone.QUIET
    }
    PartnerSurface(spacing = 8.dp) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                stringResource(R.string.partner_protection_title),
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f),
            )
            StatusPill(text = stringResource(pillRes), tone = tone)
        }
        Text(body, style = MaterialTheme.typography.bodyMedium)
    }
}

/** The newest day leads with its total and one proportional bar per category; the number and
 *  the bar always travel together, so nothing is encoded by color or length alone. */
@Composable
private fun DigestHero(digest: CategoryDigestReport) {
    val total = digest.categories.sumOf { it.count }
    val maxCount = digest.categories.maxOfOrNull { it.count } ?: 0L
    PartnerSurface(spacing = 16.dp) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(16.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            Text(
                digestDay(digest.utcDate),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            Column(horizontalAlignment = Alignment.End) {
                Text(
                    total.toString(),
                    style = MaterialTheme.typography.headlineLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.primary,
                )
                Text(
                    blockedCountLabel(digest.countBasis, total),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            digest.categories.forEach { category -> CategoryBar(category, maxCount, digest.countBasis) }
        }
    }
}

/** Schema-v2 digests count distinct blocked websites; legacy schema-1 digests counted DNS
 *  requests — each keeps its own unit so a day's number is never mislabeled. */
@Composable
private fun blockedCountLabel(countBasis: String, count: Long): String = pluralStringResource(
    if (countBasis == "websites") R.plurals.partner_reports_blocked_websites
    else R.plurals.partner_reports_blocked_count,
    count.toInt(),
    count,
)

@Composable
private fun CategoryBar(category: CategoryCount, maxCount: Long, countBasis: String) {
    val fraction = if (maxCount > 0) {
        (category.count.toFloat() / maxCount).coerceIn(0.04f, 1f)
    } else {
        0f
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                stringResource(categoryNameRes(category.categoryId)),
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.weight(1f),
            )
            Text(
                blockedCountLabel(countBasis, category.count),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp)
                .clip(RoundedCornerShape(3.dp))
                .background(MaterialTheme.colorScheme.surfaceContainerHighest),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth(fraction)
                    .fillMaxHeight()
                    .background(MaterialTheme.colorScheme.primary),
            )
        }
    }
}

/** Browser plan §4.13/§8.12; Decision 12 amendment 2026-12-31 (owner directive): the
 *  approximate reported block-page displays for the server-received account-local day. The
 *  title is the exact metric label the plan requires ("reported block-page displays received
 *  on this date"). Personal-rule blocks list the blocked site hosts with count and
 *  last-received age; the personal-rule bar stays only when no site rows arrived (older
 *  extensions report counts only). The note explains that offline reports may have been
 *  displayed earlier and that these counts never change recovery state. */
@Composable
private fun BrowserSummaryCard(summary: BrowserSummary) {
    val sites = summary.sites
    val barCategories = if (sites.isEmpty()) {
        summary.categories
    } else {
        summary.categories.filterNot { it.categoryId == "personal_rule" }
    }
    val maxCount = barCategories.maxOfOrNull { it.count } ?: 0L
    PartnerSurface(spacing = 12.dp) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                stringResource(R.string.partner_reports_browser_title),
                style = MaterialTheme.typography.titleMedium,
            )
            Text(
                digestDay(summary.receivedDay),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            barCategories.forEach { category -> BrowserCategoryBar(category, maxCount) }
        }
        if (sites.isNotEmpty()) BrowserSummarySites(sites)
        Text(
            stringResource(R.string.partner_reports_browser_note),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (summary.telemetryIncomplete) {
            Text(
                stringResource(R.string.partner_reports_browser_incomplete),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }
    }
}

/** Personal-rule block sites, newest first (server order); disclosed four rows at a time like
 *  the other long lists on this page. */
@Composable
private fun BrowserSummarySites(sites: List<BrowserSummarySite>) {
    var showAll by rememberSaveable { mutableStateOf(false) }
    val visible = if (showAll) sites else sites.take(SITE_PREVIEW_COUNT)
    val now = LocalPartnerNowMillis.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            stringResource(R.string.partner_reports_browser_personal_rule),
            style = MaterialTheme.typography.titleSmall,
        )
        visible.forEach { site -> BrowserSummarySiteRow(site, now) }
        if (sites.size > SITE_PREVIEW_COUNT) {
            TextButton(onClick = { showAll = !showAll }) {
                Text(
                    if (showAll) stringResource(R.string.partner_reports_show_fewer)
                    else pluralStringResource(R.plurals.partner_reports_show_all_sites, sites.size, sites.size),
                )
            }
        }
    }
}

@Composable
private fun BrowserSummarySiteRow(site: BrowserSummarySite, nowMillis: Long) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                site.host,
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.weight(1f),
            )
            Text(
                site.count.toString(),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            stringResource(
                R.string.partner_reports_browser_site_last_received,
                relativeTimeText(nowMillis, site.lastReceivedAtMs),
            ),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** Same bar geometry as [CategoryBar]: name and number on the row, proportional bar under;
 *  a zero count draws no bar. */
@Composable
private fun BrowserCategoryBar(category: BrowserCategoryCount, maxCount: Long) {
    val fraction = if (maxCount > 0 && category.count > 0) {
        (category.count.toFloat() / maxCount).coerceIn(0.04f, 1f)
    } else {
        0f
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                browserCategoryLabel(category.categoryId),
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.weight(1f),
            )
            Text(
                category.count.toString(),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp)
                .clip(RoundedCornerShape(3.dp))
                .background(MaterialTheme.colorScheme.surfaceContainerHighest),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth(fraction)
                    .fillMaxHeight()
                    .background(MaterialTheme.colorScheme.primary),
            )
        }
    }
}

@Composable
private fun browserCategoryLabel(categoryId: String): String = when (categoryId) {
    "adult" -> stringResource(R.string.category_name_adult)
    "gambling" -> stringResource(R.string.category_name_betting)
    "social" -> stringResource(R.string.category_name_social)
    else -> stringResource(R.string.partner_reports_browser_personal_rule)
}

/** Older days stay scannable as one compact card: date and total on the row, the per-category
 *  counts as one quiet line. Same disclosure cap as the changes list. */
@Composable
private fun EarlierDigests(digests: List<CategoryDigestReport>) {
    var showAll by rememberSaveable { mutableStateOf(false) }
    val visible = if (showAll) digests else digests.take(DIGEST_PREVIEW_COUNT)
    PartnerSurface(spacing = 12.dp) {
        Text(
            stringResource(R.string.partner_reports_earlier_days),
            style = MaterialTheme.typography.titleMedium,
        )
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            visible.forEachIndexed { index, digest ->
                if (index > 0) HorizontalDivider()
                EarlierDayRow(digest)
            }
        }
        if (digests.size > DIGEST_PREVIEW_COUNT) {
            TextButton(onClick = { showAll = !showAll }) {
                Text(
                    if (showAll) stringResource(R.string.partner_reports_show_fewer)
                    else pluralStringResource(R.plurals.partner_reports_show_all_days, digests.size, digests.size),
                )
            }
        }
    }
}

@Composable
private fun EarlierDayRow(digest: CategoryDigestReport) {
    val total = digest.categories.sumOf { it.count }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                digestDay(digest.utcDate),
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.weight(1f),
            )
            Text(
                blockedCountLabel(digest.countBasis, total),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        val categoryLine = digest.categories
            .map { category -> "${stringResource(categoryNameRes(category.categoryId))} ${category.count}" }
            .joinToString(" · ")
        Text(
            categoryLine,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun digestDay(utcDate: String): String = runCatching {
    LocalDate.parse(utcDate).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM))
}.getOrDefault(utcDate)

private const val UPDATE_PREVIEW_COUNT = 4
private const val DIGEST_PREVIEW_COUNT = 4
private const val SITE_PREVIEW_COUNT = 4
