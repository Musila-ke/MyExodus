package com.example.myexodus.blocking

import android.view.accessibility.AccessibilityNodeInfo
import java.time.Duration
import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Debounce, generation gating, browser discovery, view-ID extraction, and URL decisions
 *  (plan §8 Steps 7–8). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BrowserUrlScannerTest {

    private lateinit var engine: BlockDecisionEngine
    private lateinit var stateMachine: ForegroundStateMachine
    private val results = mutableListOf<Pair<Long, BlockDecision>>()
    private val canonicals = mutableListOf<CanonicalUrl?>()
    private val extractedViewIds = mutableListOf<String>()

    /** Fake platform trees: each browser package exposes exactly one toolbar id. */
    private val browserBars = mapOf(
        "com.android.chrome" to "url_bar",
        "com.brave.browser" to "url_bar",
        "org.mozilla.firefox" to "url_bar_text",
        "com.opera.browser" to "url_bar",
    )

    @Before
    fun setUp() {
        engine = BlockDecisionEngine { snapshot }
        stateMachine = ForegroundStateMachine()
    }

    private val snapshot = RulesSnapshot(
        appRules = emptyMap(),
        urlRules = listOf(
            UrlPattern.from(
                com.example.myexodus.data.db.entity.RestrictionRule(
                    ruleId = "r1", profileId = "p-1",
                    blockedPackage = "https://betting.example.com",
                    targetType = "WEBSITE", isAlwaysOn = true,
                    dailyLimitMs = 0L, timeRangeStart = null, timeRangeEnd = null,
                    activeDaysOfWeek = "1111111", blockExpiresAt = 0L,
                    severityLevel = "CRITICAL",
                ),
            )!!,
            UrlPattern.from(
                com.example.myexodus.data.db.entity.RestrictionRule(
                    ruleId = "r2", profileId = "p-1",
                    blockedPackage = "https://limited.example.com",
                    targetType = "WEBSITE", isAlwaysOn = false,
                    dailyLimitMs = 60_000L, timeRangeStart = null, timeRangeEnd = null,
                    activeDaysOfWeek = "1111111", blockExpiresAt = 0L,
                    severityLevel = "HIGH",
                ),
            )!!,
        ),
        version = 1L,
    )

    /** Fake platform seams: [extractUrlField] records the view-ID asked for and returns [text]
     *  with the bar's focused state (null root → null); [hasView] reports a toolbar only when
     *  the qualified id matches the package's entry in [browserBars]. The real tree walks are
     *  exercised on-device (§12); Robolectric cannot drive them. */
    private fun scanner(
        text: String?,
        usageTodayMs: (String) -> Long? = { null },
        focused: () -> Boolean = { false },
        treeExecutor: Executor = Executor { it.run() },
        onScanAnomaly: (String) -> Unit = {},
    ): BrowserUrlScanner = BrowserUrlScanner(
        engine, stateMachine,
        onResult = { g, d, c, _ -> results.add(g to d); canonicals.add(c) },
        usageTodayMs = usageTodayMs,
        extractUrlField = { root, viewId ->
            extractedViewIds.add(viewId)
            if (root == null) null else text?.let { UrlField(it, focused()) }
        },
        hasView = { _, viewId ->
            browserBars[viewId.substringBefore(":id/")] == viewId.substringAfter(":id/")
        },
        treeExecutor = treeExecutor,
        onScanAnomaly = onScanAnomaly,
    )

    /** [BrowserUrlScanner.resolveViewId] under the inline test executor: answers inline. */
    private fun BrowserUrlScanner.viewIdNow(packageName: String, root: () -> AccessibilityNodeInfo?): String? {
        var answer: String? = null
        var called = false
        resolveViewId(packageName, root) { answer = it; called = true }
        assertTrue("resolveViewId must answer synchronously under the inline test executor", called)
        return answer
    }

    private fun chromeRoot(text: String): AccessibilityNodeInfo = AccessibilityNodeInfo.obtain().apply {
        setViewIdResourceName("com.android.chrome:id/url_bar")
        this.text = text
    }

    private fun idle() = idleFor(Duration.ofMillis(500))

    // --- Browser discovery (no package allowlist: probe toolbar ids in the package's tree) ---

    @Test
    fun discovery_unlistedBrowser_findsItsAddressBar() {
        val scanner = scanner("https://betting.example.com")
        assertEquals("com.opera.browser:id/url_bar", scanner.viewIdNow("com.opera.browser") { chromeRoot("x") })
    }

    @Test
    fun discovery_firefox_usesUrlBarText() {
        val scanner = scanner("https://betting.example.com")
        assertEquals("org.mozilla.firefox:id/url_bar_text", scanner.viewIdNow("org.mozilla.firefox") { chromeRoot("x") })
    }

    @Test
    fun discovery_brave_usesUrlBar() {
        val scanner = scanner("https://betting.example.com")
        assertEquals("com.brave.browser:id/url_bar", scanner.viewIdNow("com.brave.browser") { chromeRoot("x") })
    }

    @Test
    fun discovery_success_probesOnce() {
        val scanner = scanner("https://betting.example.com")
        var reads = 0
        scanner.viewIdNow("com.opera.browser") { reads++; chromeRoot("x") }
        scanner.viewIdNow("com.opera.browser") { reads++; chromeRoot("x") }
        assertEquals(1, reads) // second call is a memo hit: no tree read
    }

    @Test
    fun discovery_failure_notReprobedWithinRetryWindow() {
        val scanner = scanner("https://betting.example.com")
        var reads = 0
        assertNull(scanner.viewIdNow("com.instagram.android") { reads++; chromeRoot("x") })
        assertNull(scanner.viewIdNow("com.instagram.android") { reads++; chromeRoot("x") })
        assertEquals(1, reads)
    }

    @Test
    fun discovery_failure_retriedAfterWindow() {
        val scanner = scanner("https://betting.example.com")
        var reads = 0
        assertNull(scanner.viewIdNow("com.instagram.android") { reads++; chromeRoot("x") })
        // A browser whose toolbar was missing at first probe (fullscreen video, first paint)
        // must not stay unscanned for the process lifetime — that would silently bypass
        // every URL rule.
        idleFor(Duration.ofSeconds(11))
        assertNull(scanner.viewIdNow("com.instagram.android") { reads++; chromeRoot("x") })
        assertEquals(2, reads)
    }

    @Test
    fun discovery_foreignTree_isNotProbedOrCached() {
        val scanner = scanner("https://betting.example.com")
        val foreign = chromeRoot("x").apply { packageName = "com.other.app" }
        assertNull(scanner.viewIdNow("com.opera.browser") { foreign })
        // The package's own tree still discovers it: the foreign probe cached nothing.
        assertEquals("com.opera.browser:id/url_bar", scanner.viewIdNow("com.opera.browser") { chromeRoot("x") })
    }

    @Test
    fun discovery_unknownPackageTreeRoot_isProbed() {
        // Robolectric roots carry no package name; a null tree package must not block the probe.
        val scanner = scanner("https://betting.example.com")
        assertEquals("com.brave.browser:id/url_bar", scanner.viewIdNow("com.brave.browser") { chromeRoot("x") })
    }

    // --- Scanning ---

    @Test
    fun matchingUrl_blocksAfterDebounce() {
        val scanner = scanner("https://betting.example.com/sports")
        val viewId = scanner.viewIdNow("com.android.chrome") { chromeRoot("x") }!!
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner.onContentChanged("com.android.chrome", viewId, { chromeRoot("x") }, gen)
        assertTrue(results.isEmpty()) // debounce: nothing before the delay elapses
        idle()
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Block("CRITICAL", true), results[0].second)
        assertEquals(gen, results[0].first)
        assertEquals(listOf("com.android.chrome:id/url_bar"), extractedViewIds)
    }

    @Test
    fun newerGeneration_discardsResult() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        val scanner = scanner("https://betting.example.com")
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        stateMachine.advance("com.instagram.android", 2, detectionTimeNanos = 2L)
        idle()
        assertTrue(results.isEmpty())
    }

    @Test
    fun rapidEvents_debounceIntoOneScan() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        val scanner = scanner("https://betting.example.com")
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("a") }, gen)
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("b") }, gen)
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("c") }, gen)
        idle()
        assertEquals(1, results.size) // three events collapse into one scan
    }

    @Test
    fun noAddressBarText_isSilentNoOp() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        val anomalies = mutableListOf<String>()
        scanner(null, onScanAnomaly = anomalies::add)
            .onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertTrue(results.isEmpty())
        assertEquals(listOf("no_address_bar"), anomalies)
    }

    @Test
    fun treeReadThrow_reportsAnomalyAndStaysFailOpen() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        val anomalies = mutableListOf<String>()
        scanner("https://betting.example.com", onScanAnomaly = anomalies::add)
            .onContentChanged("com.android.chrome", CHROME_BAR, { throw IllegalStateException("binder") }, gen)
        idle()
        assertTrue(results.isEmpty())
        assertTrue("a tree read that threw must leave a diagnostics reason", anomalies.contains("tree_read_threw"))
    }

    @Test
    fun treeDispatchFailure_reportsAnomaly() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        val anomalies = mutableListOf<String>()
        scanner("https://betting.example.com", treeExecutor = Executor { throw RuntimeException("rejected") },
            onScanAnomaly = anomalies::add)
            .onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertTrue(results.isEmpty())
        assertEquals(listOf("dispatch_failed"), anomalies)
    }

    @Test
    fun nullRoot_isSilentNoOp() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner("https://betting.example.com").onContentChanged("com.android.chrome", CHROME_BAR, { null }, gen)
        idle()
        assertTrue(results.isEmpty())
    }

    @Test
    fun omniboxHintText_isNoOp() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner("Search or type URL").onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        // Dotless host, matches no pattern: deciding it would Allow and dismiss a live card
        // over a still-blocked page (device-caught 2026-09-13).
        assertTrue(results.isEmpty())
    }

    @Test
    fun partialHostWhileTyping_isNoOp() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner("ex").onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertTrue(results.isEmpty())
    }

    @Test
    fun schemeNavigation_allowsWithNoCanonical() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner("about:blank").onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Allow, results[0].second)
        assertNull(canonicals[0])
    }

    @Test
    fun unblockedSite_allows() {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner("https://example.com").onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Allow, results[0].second)
    }

    // --- Daily-limit quota through the URL path (device-caught 2026-10-17) ---

    private fun scanLimitedSite(usageTodayMs: (String) -> Long?) {
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner("https://limited.example.com", usageTodayMs)
            .onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
    }

    @Test
    fun exhaustedDailyLimit_blocksTheUrlScan() {
        scanLimitedSite { if (it == "r2") 60_000L else null }
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Block("HIGH", true), results[0].second)
    }

    @Test
    fun exhaustedLimit_blocksTheSameSiteInEveryDiscoveredBrowser() {
        // Usage is metered per domain, not per browser: whichever browser the user is in, the
        // same rule and the same exhausted counter decide. Discovery finds each browser's own
        // toolbar ID (Chrome/Brave url_bar, Firefox url_bar_text).
        val scanner = scanner("https://limited.example.com", usageTodayMs = { if (it == "r2") 60_000L else null })
        for (pkg in listOf("com.android.chrome", "com.brave.browser", "org.mozilla.firefox")) {
            val gen = stateMachine.advance(pkg, 1, detectionTimeNanos = 1L)
            val viewId = scanner.viewIdNow(pkg) { chromeRoot("x") }!!
            scanner.onContentChanged(pkg, viewId, { chromeRoot("x") }, gen)
            idle()
        }
        assertEquals(3, results.size)
        assertTrue(results.all { it.second == BlockDecision.Block("HIGH", true) })
    }

    @Test
    fun underDailyLimit_allowsTheUrlScan() {
        scanLimitedSite { if (it == "r2") 59_999L else null }
        assertEquals(listOf(BlockDecision.Allow), results.map { it.second })
    }

    @Test
    fun usageUnavailable_failsOpen() {
        scanLimitedSite { null }
        assertEquals(listOf(BlockDecision.Allow), results.map { it.second })
    }

    // --- Page host for scoping category cards to the visited page (owner report 2026-12-14) ---

    @Test
    fun pageHost_readsSchemeLessAddressBarText() {
        val scanner = scanner("jumia.co.ke")
        assertEquals("jumia.co.ke", scanner.pageHost(chromeRoot("x"), CHROME_BAR))
    }

    @Test
    fun pageHost_readsFullUrlHost() {
        val scanner = scanner("https://www.example.com/path?q=1")
        assertEquals("www.example.com", scanner.pageHost(chromeRoot("x"), CHROME_BAR))
    }

    @Test
    fun pageHost_nullWhileAddressBarEditing() {
        // An omnibox autocomplete preview is not a committed page.
        val scanner = scanner("pornhub.com", focused = { true })
        assertNull(scanner.pageHost(chromeRoot("x"), CHROME_BAR))
    }

    @Test
    fun pageHost_nullForNonPageText() {
        val scanner = scanner("Search or type URL")
        assertNull(scanner.pageHost(chromeRoot("x"), CHROME_BAR))
        assertNull(scanner("pornhub").pageHost(chromeRoot("x"), CHROME_BAR))
        assertNull(scanner("about:blank").pageHost(chromeRoot("x"), CHROME_BAR))
        assertNull(scanner(null).pageHost(chromeRoot("x"), CHROME_BAR))
    }

    // --- Address-bar edit session (device-caught 2026-10-17) ---

    @Test
    fun editing_autocompletePreview_defersTheScan() {
        // Chrome writes "instagram.com" into the bar while the user types "insta"; the page
        // never loads. A decision here blocked a site the user never opened.
        val scanner = scanner("https://betting.example.com", focused = { true })
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertTrue(results.isEmpty())
    }

    @Test
    fun editing_commitAfterEditing_blocksNormally() {
        var focused = true
        val scanner = scanner("https://betting.example.com", focused = { focused })
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertTrue(results.isEmpty())
        focused = false // the user committed; focus left the bar and the page is loading
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Block("CRITICAL", true), results[0].second)
    }

    @Test
    fun editing_evaluatedAtFireTime_notEventTime() {
        // A commit inside the debounce window must decide: the state is read at fire time.
        var focused = true
        val scanner = scanner("https://betting.example.com", focused = { focused })
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        focused = false
        idle()
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Block("CRITICAL", true), results[0].second)
    }

    // --- Tree reads off the main thread (ANR 2026-12-20, ADR #345) ---

    @Test
    fun resolveViewId_probeRunsOffTheCallerThread() {
        val queued = ArrayDeque<Runnable>()
        val scanner = scanner("https://betting.example.com", treeExecutor = Executor { queued.add(it) })
        val caller = Thread.currentThread()
        var probeThread: Thread? = null
        var resolved: String? = null
        var resolvedOn: Thread? = null
        val root = chromeRoot("x")
        scanner.resolveViewId("com.android.chrome", { probeThread = Thread.currentThread(); root }) {
            resolved = it
            resolvedOn = Thread.currentThread()
        }
        // The probe was queued, not run on the caller's thread.
        assertNull(resolved)
        assertNull(probeThread)
        assertEquals(1, queued.size)
        val worker = Thread(queued.removeFirst())
        worker.start()
        worker.join()
        assertTrue("tree read ran on the main thread", probeThread !== caller)
        assertNull("answer must be posted to main, not called from the worker", resolved)
        idle()
        assertEquals(CHROME_BAR, resolved)
        assertEquals(caller, resolvedOn)
    }

    @Test
    fun onContentChanged_treeReadRunsOffTheCallerThread() {
        val queued = ArrayDeque<Runnable>()
        val scanner = scanner("https://betting.example.com", treeExecutor = Executor { queued.add(it) })
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        val caller = Thread.currentThread()
        var readThread: Thread? = null
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, {
            readThread = Thread.currentThread()
            chromeRoot("x")
        }, gen)
        idle() // debounce fires on main and dispatches the tree read; it does not run here
        assertEquals(1, queued.size)
        assertNull(readThread)
        assertTrue(results.isEmpty())
        val worker = Thread(queued.removeFirst())
        worker.start()
        worker.join()
        assertTrue("tree read ran on the main thread", readThread !== caller)
        assertTrue("result must be posted to main", results.isEmpty())
        idle()
        assertEquals(1, results.size)
        assertEquals(BlockDecision.Block("CRITICAL", true), results[0].second)
    }

    @Test
    fun cancelledScan_dropsTheLateTreeRead() {
        val queued = ArrayDeque<Runnable>()
        val scanner = scanner("https://betting.example.com", treeExecutor = Executor { queued.add(it) })
        val gen = stateMachine.advance("com.android.chrome", 1, detectionTimeNanos = 1L)
        scanner.onContentChanged("com.android.chrome", CHROME_BAR, { chromeRoot("x") }, gen)
        idle()
        assertEquals(1, queued.size)
        scanner.cancelPending() // service teardown while the read is in flight
        queued.removeFirst().run()
        idle()
        assertTrue(results.isEmpty())
    }

    @Test
    fun inspectForeground_readsOffTheCallerThreadAndAnswersOnMain() {
        val queued = ArrayDeque<Runnable>()
        val scanner = scanner("https://www.example.com/page", treeExecutor = Executor { queued.add(it) })
        val caller = Thread.currentThread()
        val root = chromeRoot("x").apply { packageName = "com.android.chrome" }
        var readThread: Thread? = null
        var page: ForegroundBar? = null
        var answeredOn: Thread? = null
        fun runQueued() {
            while (queued.isNotEmpty()) {
                val worker = Thread(queued.removeFirst())
                worker.start()
                worker.join()
            }
        }
        scanner.inspectForeground({ readThread = Thread.currentThread(); root }) {
            page = it
            answeredOn = Thread.currentThread()
        }
        // Root read -> (main) probe -> (main) page-host read -> (main) ForegroundBar. Each hop
        // runs off main and delivers on main; nothing answers early.
        assertNull(page)
        runQueued()
        idle()
        assertTrue("root read ran on the main thread", readThread !== caller)
        assertNull(page)
        runQueued()
        idle()
        assertNull(page)
        runQueued()
        idle()
        assertEquals(
            ForegroundBar("com.android.chrome", root.windowId, CHROME_BAR, "www.example.com"),
            page,
        )
        assertEquals(caller, answeredOn)
    }

    @Test
    fun resolveViewId_probeAlreadyInFlight_answersNullWithoutReadingTheTreeAgain() {
        val queued = ArrayDeque<Runnable>()
        val scanner = scanner("https://betting.example.com", treeExecutor = Executor { queued.add(it) })
        val root = chromeRoot("x")
        var reads = 0
        var first: String? = null
        var firstCalled = false
        scanner.resolveViewId("com.android.chrome", { reads++; root }) { first = it; firstCalled = true }
        assertEquals(1, queued.size)
        var second: String? = null
        var secondCalled = false
        scanner.resolveViewId("com.android.chrome", { reads++; root }) { second = it; secondCalled = true }
        assertTrue("a probe already in flight must answer immediately", secondCalled)
        assertNull(second)
        assertEquals(1, queued.size)
        queued.removeFirst().run()
        idle()
        assertTrue(firstCalled)
        assertEquals(CHROME_BAR, first)
        assertEquals(1, reads)
    }

    @Test
    fun cancelledProbe_dropsTheLateAnswer() {
        val queued = ArrayDeque<Runnable>()
        val scanner = scanner("https://betting.example.com", treeExecutor = Executor { queued.add(it) })
        var resolved: String? = null
        var called = false
        scanner.resolveViewId("com.android.chrome", { chromeRoot("x") }) { resolved = it; called = true }
        scanner.cancelPending()
        queued.removeFirst().run()
        idle()
        assertTrue("late probe delivery after cancelPending must be dropped", !called)
        assertNull(resolved)
    }

    private fun idleFor(duration: Duration) =
        shadowOf(android.os.Looper.getMainLooper()).idleFor(duration)

    private companion object {
        const val CHROME_BAR = "com.android.chrome:id/url_bar"
    }
}
