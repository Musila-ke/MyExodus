package com.example.myexodus.blocking

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import com.example.myexodus.BuildConfig
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/**
 * In-browser URL scanning (Enhanced Mode spec §8 Steps 7–8, Data Flow step 6): content-changed
 * events on browsers feed a 300ms debounce, then the address-bar node is extracted by view-ID,
 * canonicalized, and run through the [BlockDecisionEngine]. [resolveViewId] discovers a browser
 * by probing a small set of known toolbar view-IDs in its own tree — a package allowlist can
 * only cover browsers someone listed, and real devices carry arbitrary ones (user-raised
 * 2026-09-13). Every tree read (the accessibility binder IPC blocks for seconds when the tree
 * is busy — 2026-12-20 ANR, ADR #345) runs on [treeExecutor], never on the caller's thread; memo
 * hits answer without a tree read, and every callback lands on the main thread. The generation
 * captured at event time gates the debounced scan at result time —
 * a newer transition discards the result (stale-event protection via the state machine, plan
 * §9). The window root is resolved at fire time, not captured at event time: the content-changed
 * source node is the page subtree, which never contains the toolbar's address bar (observed
 * on-device 2026-08-27 — every scan came back empty until the root was resolved at fire time).
 * A view-ID lookup failure (browser update renamed the ID) is a silent no-op with a diagnostic
 * log — never a block, never a crash. Address-bar text that is not a page address (mid-typing
 * fragments, the omnibox's own hint) is also a no-op: deciding it would dismiss a live card
 * over a still-blocked page (device-caught 2026-09-13).
 */
class BrowserUrlScanner(
    private val engine: BlockDecisionEngine,
    private val stateMachine: ForegroundStateMachine,
    private val onResult: (generation: Long, decision: BlockDecision, canonical: CanonicalUrl?, packageName: String) -> Unit,
    /** Today's metered usage for the matched URL rule; null until the metering ledger attaches —
     *  the quota then fails open (never a block on missing data). Without this input the URL
     *  path can only enforce schedules, expiry and always-on, which is why an exhausted daily
     *  limit went unblocked in the browser (device-caught 2026-10-17). */
    private val usageTodayMs: (ruleId: String) -> Long? = { null },
    /** The address-bar node's text and focus state, read at fire time. Focus is the edit-session
     *  signal: the omnibox writes autocomplete completions into the same node this scan reads,
     *  so a typed "insta" previewing "instagram.com" is textually indistinguishable from a
     *  committed navigation — deciding it blocked a site the user never opened, over and over
     *  (device-caught 2026-10-17). A node that never reports focus fails open (scan decides as
     *  before), so this gate can only suppress a false block, never a real one. */
    private val extractUrlField: (root: AccessibilityNodeInfo?, viewId: String) -> UrlField? = { root, viewId ->
        defaultExtractUrlField(root, viewId)
    },
    private val hasView: (root: AccessibilityNodeInfo, viewId: String) -> Boolean = { root, viewId ->
        root.findAccessibilityNodeInfosByViewId(viewId).isNotEmpty()
    },
    /** Tree reads run here, never on the caller's thread: the accessibility binder IPC behind
     *  `rootInActiveWindow` / `findAccessibilityNodeInfosByViewId` blocks for seconds when the
     *  tree is busy (ANR 2026-12-20, ADR #345). Tests inject an inline executor. */
    private val treeExecutor: Executor = DEFAULT_TREE_EXECUTOR,
    /** Fail-open scan outcomes (support diagnostics, 2026-12-22): a scan that could not read
     *  the bar looks identical to an unblocked site from every other vantage point. Closed
     *  vocabulary: tree_read_threw / dispatch_failed / no_address_bar. */
    private val onScanAnomaly: (reason: String) -> Unit = {},
) {
    private val handler = Handler(Looper.getMainLooper())
    private var pending: Runnable? = null

    // Main-thread only (accessibility dispatch + the scanner's handler post there).
    private var cancelled = false
    private val viewIdByPackage = HashMap<String, String>()
    private val lastProbeAt = HashMap<String, Long>()
    private val probing = HashSet<String>()

    /**
     * The package's address-bar view-ID, discovered on first sight: the existence of any known
     * toolbar ID in the package's own tree marks it a browser and names its bar — nothing to
     * maintain per browser package. A failed probe is retried after [PROBE_RETRY_MS], so a
     * browser whose toolbar was absent at probe time (fullscreen video, first paint) cannot
     * stay invisible for the process lifetime — a silent bypass of every URL rule. Probes run
     * only against the package's own tree: a background package's content change must not be
     * judged (and mis-cached) by whichever app is in the foreground. The root provider is not
     * invoked on memo hits, keeping the content-changed hot path free of tree lookups. The
     * probe's tree read runs on [treeExecutor]; [onResolved] is called exactly once, on the
     * main thread (synchronously for a memo hit, when throttled, or when a probe for the
     * package is already in flight). A tree that belongs to another package or cannot be read
     * is inconclusive — never throttled, so the next event retries immediately.
     */
    fun resolveViewId(
        packageName: String,
        root: () -> AccessibilityNodeInfo?,
        onResolved: (String?) -> Unit,
    ) {
        viewIdByPackage[packageName]?.let { onResolved(it); return }
        if (packageName in probing) {
            onResolved(null)
            return
        }
        val now = SystemClock.uptimeMillis()
        val probedAt = lastProbeAt[packageName]
        if (probedAt != null && now - probedAt < PROBE_RETRY_MS) {
            onResolved(null)
            return
        }
        probing.add(packageName)
        val dispatched = runCatching {
            treeExecutor.execute {
                val outcome = try {
                    val tree = root()
                    val treePackage = tree?.packageName?.toString()
                    when {
                        tree == null || (treePackage != null && treePackage != packageName) ->
                            ProbeOutcome.Inconclusive
                        else -> ADDRESS_BAR_IDS
                            .map { "$packageName:id/$it" }
                            .firstOrNull { hasView(tree, it) }
                            ?.let { ProbeOutcome.Found(it) } ?: ProbeOutcome.NoBar
                    }
                } catch (e: Exception) {
                    ProbeOutcome.Inconclusive
                }
                postMain { deliverProbe(packageName, outcome, onResolved) }
            }
        }
        if (dispatched.isFailure) {
            probing.remove(packageName)
            onResolved(null)
        }
    }

    private sealed interface ProbeOutcome {
        data class Found(val viewId: String) : ProbeOutcome
        object NoBar : ProbeOutcome
        object Inconclusive : ProbeOutcome
    }

    private fun deliverProbe(packageName: String, outcome: ProbeOutcome, onResolved: (String?) -> Unit) {
        probing.remove(packageName)
        when (outcome) {
            is ProbeOutcome.Found -> {
                if (BuildConfig.DEBUG) Log.d(TAG, "address bar discovered: $packageName -> ${outcome.viewId}")
                viewIdByPackage[packageName] = outcome.viewId
                onResolved(outcome.viewId)
            }
            ProbeOutcome.NoBar -> {
                lastProbeAt[packageName] = SystemClock.uptimeMillis()
                onResolved(null)
            }
            ProbeOutcome.Inconclusive -> onResolved(null)
        }
    }

    /**
     * The host the address bar currently shows, or null when the bar holds no page-like
     * address (new tab, omnibox hint) or is mid-edit (same focus evidence rule as
     * [onContentChanged]). Used to bind a category block card to the page the user is
     * actually visiting: a DNS lookup for a blocked subresource must not wall an unrelated
     * page (owner report 2026-12-14: Jumia's ad requests raised the Adult card).
     */
    fun pageHost(root: AccessibilityNodeInfo?, viewId: String): String? {
        val field = extractUrlField(root, viewId) ?: return null
        if (field.focused) return null
        val canonical = UrlPattern.canonicalizeCandidate(field.text) ?: return null
        if (!isPageLike(canonical)) return null
        return canonical.hostUnicode
    }

    fun onContentChanged(
        packageName: String,
        viewId: String,
        activeWindowRoot: () -> AccessibilityNodeInfo?,
        generation: Long,
    ) {
        if (!stateMachine.isCurrent(generation)) return
        pending?.let { handler.removeCallbacks(it) }
        val task = Runnable {
            pending = null
            if (!stateMachine.isCurrent(generation)) {
                if (BuildConfig.DEBUG) Log.i(TAG, "url scan dropped: stale gen=$generation ($packageName)")
                return@Runnable
            }
            val dispatched = runCatching {
                treeExecutor.execute {
                    var readRoot: AccessibilityNodeInfo? = null
                    var readField: UrlField? = null
                    try {
                        readRoot = activeWindowRoot()
                        readField = extractUrlField(readRoot, viewId)
                    } catch (e: Exception) {
                        onScanAnomaly("tree_read_threw")
                        if (BuildConfig.DEBUG) {
                            Log.i(TAG, "url scan no-op: tree read threw for $packageName ($viewId) ${e.javaClass.simpleName}")
                        }
                    }
                    val root = readRoot
                    val field = readField
                    postMain { deliverScan(packageName, viewId, generation, root, field) }
                }
            }
            if (dispatched.isFailure) {
                onScanAnomaly("dispatch_failed")
                if (BuildConfig.DEBUG) Log.w(TAG, "url scan dropped: tree dispatch failed ($packageName)")
            }
        }
        pending = task
        handler.postDelayed(task, DEBOUNCE_MS)
    }

    private fun deliverScan(
        packageName: String,
        viewId: String,
        generation: Long,
        root: AccessibilityNodeInfo?,
        field: UrlField?,
    ) {
        if (!stateMachine.isCurrent(generation)) {
            if (BuildConfig.DEBUG) Log.i(TAG, "url scan dropped: stale gen=$generation ($packageName)")
            return
        }
        if (field == null) {
            onScanAnomaly("no_address_bar")
            if (BuildConfig.DEBUG) {
                Log.i(TAG, "url scan no-op: no address-bar text for $packageName ($viewId) root=${root?.packageName}")
            }
            return
        }
        // No decision while the bar is being edited — not even Allow, which would dismiss
        // a still-blocked page's card. The commit itself reloads the page and schedules a
        // fresh scan once focus leaves the bar.
        if (field.focused) {
            if (BuildConfig.DEBUG) {
                Log.i(TAG, "url scan deferred: address bar edit session active ($packageName)")
            }
            return
        }
        val text = field.text
        // Non-page text is not evidence (device-caught 2026-09-13): mid-typing fragments
        // ("ex") and the omnibox's own hint ("Search or type URL") canonicalize to a
        // dotless host, match nothing, and used to Allow — dismissing the card over a
        // still-blocked page. Only page-like text (explicit scheme or dotted host)
        // decides, unless a rule matches it outright. A scheme-prefixed non-URL
        // (about:blank — the "different site" target —, chrome://, file://) has no
        // canonical form and is a navigation, so it is always allowed.
        val canonical = UrlPattern.canonicalizeCandidate(text)
        val rule = canonical?.let { engine.matchingUrlRule(it) }
        val decision = when {
            canonical == null ->
                if (SCHEME_PREFIX.containsMatchIn(text.trim())) BlockDecision.Allow
                else {
                    // A-04/INV-7: address-bar text is a URL — debug diagnostics only.
                    if (BuildConfig.DEBUG) Log.d(TAG, "url scan no-op: unparseable, not a scheme navigation '$text'")
                    return
                }
            !isPageLike(canonical) && rule == null -> {
                if (BuildConfig.DEBUG) Log.d(TAG, "url scan no-op: not a page-like address '$text'")
                return
            }
            else -> engine.decideUrlFor(
                rule,
                System.currentTimeMillis(),
                rule?.let { usageTodayMs(it.ruleId) },
            )
        }
        if (BuildConfig.DEBUG) {
            Log.i(TAG, "url scan gen=$generation focused=${field.focused} '$text' -> ${decision.javaClass.simpleName}")
        }
        onResult(generation, decision, canonical, packageName)
    }

    /**
     * Reads the foreground browser's address bar for the category-card check — root, toolbar
     * view-ID and page host — with every tree read on [treeExecutor]; [onRead] lands on the
     * main thread. null = the foreground root could not be read. A [ForegroundBar] with a null
     * packageName means the root carried none, a null viewId means not a browser, and a null
     * pageHost means the bar holds no page-like address.
     */
    fun inspectForeground(activeRoot: () -> AccessibilityNodeInfo?, onRead: (ForegroundBar?) -> Unit) {
        val dispatched = runCatching {
            treeExecutor.execute {
                val root = try {
                    activeRoot()
                } catch (e: Exception) {
                    null
                }
                val packageName = runCatching { root?.packageName?.toString() }.getOrNull()
                val windowId = runCatching { root?.windowId ?: -1 }.getOrDefault(-1)
                postMain {
                    when {
                        root == null -> onRead(null)
                        packageName.isNullOrEmpty() -> onRead(ForegroundBar(null, windowId, null, null))
                        else -> resolveViewId(packageName, { root }) { viewId ->
                            if (viewId == null) {
                                onRead(ForegroundBar(packageName, windowId, null, null))
                            } else {
                                readPageHost(root, packageName, windowId, viewId, onRead)
                            }
                        }
                    }
                }
            }
        }
        if (dispatched.isFailure) onRead(null)
    }

    private fun readPageHost(
        root: AccessibilityNodeInfo,
        packageName: String,
        windowId: Int,
        viewId: String,
        onRead: (ForegroundBar?) -> Unit,
    ) {
        val dispatched = runCatching {
            treeExecutor.execute {
                val host = try {
                    pageHost(root, viewId)
                } catch (e: Exception) {
                    null
                }
                postMain { onRead(ForegroundBar(packageName, windowId, viewId, host)) }
            }
        }
        if (dispatched.isFailure) postMain { onRead(ForegroundBar(packageName, windowId, viewId, null)) }
    }

    /** Deliver a tree-read continuation on the main thread; inline when already there (inline
     *  test executors stay synchronous). Nothing is delivered after [cancelPending]. */
    private fun postMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            if (!cancelled) block()
        } else {
            handler.post { if (!cancelled) block() }
        }
    }

    /** Drop any pending scan and suppress late tree-read deliveries (service disconnect). */
    fun cancelPending() {
        pending?.let { handler.removeCallbacks(it) }
        pending = null
        cancelled = true
    }

    private companion object {
        const val TAG = "MyExodusUrlScan"
        const val DEBOUNCE_MS = 300L

        /** Shared daemon pool for tree reads: a read can block for seconds in the
         *  accessibility binder, and none of it may run on the main thread (ADR #345). */
        val DEFAULT_TREE_EXECUTOR: Executor = Executors.newCachedThreadPool { r ->
            Thread(r, "MyExodusUrlTree").apply { isDaemon = true }
        }

        /** Re-probe cadence for packages whose first probe showed no toolbar ([resolveViewId]). */
        const val PROBE_RETRY_MS = 10_000L

        /** Toolbar view-IDs probed across all packages (name, not full id — the package
         *  prefix comes from the event's package). Chrome/Brave/Chromium forks use `url_bar`,
         *  Firefox `url_bar_text`, Samsung Internet `location_bar_text`; a browser using a
         *  different ID needs it appended here (plan §16 ongoing maintenance). */
        val ADDRESS_BAR_IDS = listOf("url_bar", "url_bar_text", "location_bar_text")

        /** Any `scheme:` prefix — marks a navigation to a non-web page (no canonical form). */
        private val SCHEME_PREFIX = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")

        /** A page address states its scheme or has a dotted host (registrable domain or IP). */
        private fun isPageLike(canonical: CanonicalUrl): Boolean =
            canonical.scheme != null || canonical.hostUnicode.contains('.')

        /** Platform walk; null when the view-ID is missing or has no text (silent no-op upstream).
         *  Focus is read from the same node and fails open: a recycled node or a browser that
         *  never reports focus must not disable URL blocking. */
        private fun defaultExtractUrlField(root: AccessibilityNodeInfo?, viewId: String): UrlField? {
            val matches = root?.findAccessibilityNodeInfosByViewId(viewId) ?: return null
            val node = matches.firstOrNull { !it.text.isNullOrBlank() } ?: return null
            return UrlField(
                text = node.text.toString(),
                focused = runCatching { node.isFocused }.getOrDefault(false),
            )
        }
    }
}

/** Address-bar content as read at scan time: [text] is what the omnibox shows, [focused] is
 *  whether the bar owns input focus (an edit session is active). */
data class UrlField(val text: String, val focused: Boolean)

/** Foreground-browser facts for the category-card check, read off the main thread by
 *  [BrowserUrlScanner.inspectForeground]. Null fields are the skip reasons: no package on the
 *  root, not a browser ([viewId]), or the bar holds no page-like address ([pageHost]). */
data class ForegroundBar(
    val packageName: String?,
    val windowId: Int,
    val viewId: String?,
    val pageHost: String?,
)
