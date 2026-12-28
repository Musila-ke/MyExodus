package com.example.myexodus.browser.summary

import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiException
import com.example.myexodus.browser.api.BrowserSummary
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

/** Plan §8.9/§8.12: the partner's approximate category-only reported block-page-display
 *  summary (server-received account-local day counts only). A failed read returns null — the
 *  card is additive to the reports page and never blocks the digests — and records one
 *  closed-code diagnostics row. */
@Singleton
class BrowserSummaryRepository @Inject constructor(
    private val api: BrowserApi,
    private val auth: BrowserAuth,
    private val diagnostics: DiagnosticsRecorder,
) {
    suspend fun summary(pairId: String?): BrowserSummary? {
        val token = auth.current() ?: run {
            diagnostics.record(DiagnosticArea.BROWSER, "browser_summary_failed", "code:NOT_SIGNED_IN")
            return null
        }
        return try {
            val summary = api.browserSummary(token, UUID.randomUUID().toString(), pairId)
            diagnostics.record(
                DiagnosticArea.BROWSER,
                "browser_summary_loaded",
                if (summary.telemetryIncomplete) "incomplete" else "complete",
            )
            summary
        } catch (e: BrowserApiException) {
            diagnostics.record(DiagnosticArea.BROWSER, "browser_summary_failed", "code:${e.code}")
            null
        }
    }
}
