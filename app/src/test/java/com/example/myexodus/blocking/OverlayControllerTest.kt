package com.example.myexodus.blocking

import android.app.Application
import android.app.Dialog
import android.graphics.Rect
import android.os.DeadObjectException
import android.os.Looper
import android.view.WindowManager
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.BuildConfig
import com.example.myexodus.R
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowDisplayManager
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

/** Overlay lifecycle, generation gating, and pure decision logic (plan §8 Step 5).
 *  Touch consumption and FrameMetrics are exercised on-device (§12 suite). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OverlayControllerTest {

    private lateinit var controller: OverlayController
    private lateinit var stateMachine: ForegroundStateMachine
    private val closedPackages = mutableListOf<String>()
    private val shownDuringClose = mutableListOf<Boolean>()
    private val differentSites = mutableListOf<String>()

    @Before
    fun setUp() {
        stateMachine = ForegroundStateMachine()
        controller = OverlayController(
            appContext = ApplicationProvider.getApplicationContext(),
            stateMachine = stateMachine,
            profiler = LatencyProfiler(Application(), sampleDenominator = 1),
            onOpenRecovery = {},
            onDifferentSite = { differentSites += it },
            onWallClose = { pkg ->
                closedPackages += pkg
                shownDuringClose += controller.isShown(0)
            },
        )
    }

    private fun advance(): Long = stateMachine.advance("com.instagram.android", 1, detectionTimeNanos = 1L)

    private fun cover() = OverlayContent.AppBlocked("com.instagram.android", "r-instagram")

    // --- generation gating ---

    @Test
    fun staleGeneration_showIsANoOp() {
        val stale = stateMachine.advance("com.instagram.android", 1, detectionTimeNanos = 1L)
        stateMachine.advance("com.tiktok.android", 2, detectionTimeNanos = 2L) // real transition
        controller.show(stale, displayId = 0, bounds = fullScreen(), content = cover())
        assertFalse(controller.isShown(0))
    }

    @Test
    fun staleGeneration_hideIsANoOp() {
        val g1 = stateMachine.advance("com.instagram.android", 1, detectionTimeNanos = 1L)
        controller.show(g1, displayId = 0, bounds = fullScreen(), content = cover())
        assertTrue(controller.isShown(0))
        val g2 = stateMachine.advance("com.tiktok.android", 2, detectionTimeNanos = 2L) // real transition
        controller.hide(g1, displayId = 0) // stale hide must not dismiss a newer block
        assertTrue(controller.isShown(0))
        controller.hide(g2, displayId = 0)
        assertFalse(controller.isShown(0))
    }

    @Test
    fun categoryCard_closeHidesWithoutEviction() {
        val gen = advance()
        controller.show(
            gen,
            displayId = 0,
            bounds = fullScreen(),
            content = OverlayContent.CategoryBlocked("www.example.test", "Adult content", "com.android.chrome"),
        )
        assertTrue(controller.isShown(0))
        assertTrue(controller.debugClickDismiss(0))
        assertFalse(controller.isShown(0))
        // The browser was never evicted (only its NXDOMAIN page was covered): no close-behind.
        assertTrue(closedPackages.isEmpty())
    }

    @Test
    fun categoryCard_differentSiteLoadsTheBrowser_butDoesNotLeaveTheCardOverIt() {
        // The card persists through URL scans (only its Close lifts it), so the exit action
        // must dismiss it itself — otherwise the user lands on about:blank still covered
        // (owner-directed 2026-12-11: all card buttons must work on screen).
        val gen = advance()
        controller.show(
            gen,
            displayId = 0,
            bounds = fullScreen(),
            content = OverlayContent.CategoryBlocked("www.example.test", "Adult content", "com.android.chrome"),
        )
        differentSiteButton().performClick()
        assertEquals(listOf("com.android.chrome"), differentSites)
        assertFalse(controller.isShown(0))
        assertTrue(closedPackages.isEmpty())
    }

    private fun differentSiteButton(): android.widget.Button =
        view(0).let { v ->
            (0 until v.childCount).flatMap { i ->
                val row = v.getChildAt(i) as android.view.ViewGroup
                (0 until row.childCount).mapNotNull { row.getChildAt(it) as? android.widget.Button }
            }.first { it.text == ApplicationProvider.getApplicationContext<android.content.Context>().getString(R.string.overlay_different_site) }
        }

    // --- show/hide lifecycle ---

    @Test
    fun showThenHide_tracksShownState() {
        val gen = advance()
        assertFalse(controller.isShown(0))
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        assertTrue(controller.isShown(0))
        controller.hide(gen, displayId = 0)
        assertFalse(controller.isShown(0))
    }

    @Test
    fun secondShowOnSameDisplay_reBoundsInsteadOfSkipping() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        // The service follows its display-bounds show with the restricted window's bounds
        // (multi-window pass); the already-shown cover must follow, or it freezes at
        // whole-display size and swallows the allowed pane (emulator-5554 split, 2026-09-14).
        controller.show(gen, displayId = 0, bounds = Rect(0, 1000, 1080, 2400), content = cover())
        assertTrue(controller.isShown(0))
        val attributes = dialog(0).window!!.attributes
        assertEquals(1080, attributes.width)
        assertEquals(1400, attributes.height)
        assertEquals(1000, attributes.y)
        controller.hide(gen, displayId = 0)
        assertFalse(controller.isShown(0))
    }

    @Test
    fun displayConfigurationChange_reBoundsAShownWallToTheNewOrientation() {
        val gen = advance()
        controller.show(
            gen,
            displayId = 0,
            bounds = Rect(0, 0, 2400, 1080),
            content = OverlayContent.DailyLimitBlocked("com.google.android.gm"),
        )
        assertEquals(2400, dialog(0).window!!.attributes.width)

        ShadowDisplayManager.changeDisplay(0, "w1080dp-h2400dp-port")
        val portrait = controller.displayBounds(0)
        assertTrue("expected a portrait display", portrait.height() > portrait.width())

        controller.refreshDisplayBounds()

        // Regression (S49-E3, AVD 2026-10-23): a wall kept its landscape show-time width on
        // a portrait display — text and controls sat off-screen until the next rotation.
        val attributes = dialog(0).window!!.attributes
        assertEquals(portrait.width(), attributes.width)
        assertEquals(portrait.height(), attributes.height)
        assertEquals(portrait.left, attributes.x)
        assertEquals(portrait.top, attributes.y)
    }

    @Suppress("UNCHECKED_CAST")
    private fun dialog(displayId: Int): Dialog {
        val dialogs = ReflectionHelpers.getField<Any>(controller, "dialogs") as Map<Int, Dialog>
        return dialogs[displayId]!!
    }

    @Test
    fun currentContent_tracksTheVisibleCard() {
        val gen = advance()
        assertNull(controller.currentContent(0))
        val card = OverlayContent.UrlBlocked("example.com", "r1", "com.android.chrome")
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = card)
        assertEquals(card, controller.currentContent(0))
        controller.hide(gen, displayId = 0)
        // The service's browser-WSC gate reads this: a stale card type would re-scan for a
        // lifted app block (or hide a live URL card).
        assertNull(controller.currentContent(0))
    }

    @Test
    fun detachAll_hidesEverything() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        assertTrue(controller.isShown(0))
        controller.detachAll()
        assertFalse(controller.isShown(0))
    }

    private fun fullScreen() = Rect(0, 0, 1080, 2400)

    // --- daily-limit content: transitions, flags, dismiss (§8 Steps 4/10) ---

    private fun limitCard() = OverlayContent.DailyLimitBlocked("com.instagram.android")

    private fun banner(level: Int = 1) =
        OverlayContent.Warning("com.instagram.android", level, remainingMs = 10 * 60_000L)

    @Suppress("UNCHECKED_CAST")
    private fun view(displayId: Int): BlockOverlayView {
        val views = ReflectionHelpers.getField<Any>(controller, "dialogViews") as Map<Int, BlockOverlayView>
        return views[displayId]!!
    }

    @Test
    fun bannerOverBlock_neverDowngrades() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        controller.show(gen, displayId = 0, bounds = Rect(0, 0, 1080, 300), content = banner())
        assertEquals(cover(), controller.currentContent(0))
        // The dropped banner must not touch the cover's flags: still non-focusable, still
        // touch-transparent outside its bounds (the 2026-09-27 nav-bar fix), no FLAG_SECURE.
        val flags = dialog(0).window!!.attributes.flags
        assertTrue(flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE != 0)
        assertTrue(flags and WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL != 0)
        assertEquals(0, flags and WindowManager.LayoutParams.FLAG_SECURE)
    }

    @Test
    fun blockOverBanner_upgradesInPlace_withBlockFlagsAndBounds() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = Rect(0, 0, 1080, 300), content = banner())
        assertTrue(controller.currentContent(0) is OverlayContent.Warning)
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = limitCard())
        assertEquals(limitCard(), controller.currentContent(0))
        // §8 Step 4: the limit block is focusable (no FLAG_NOT_FOCUSABLE) and — release
        // builds only — FLAG_SECURE (the debug visual-QA lift drops it; the pure test below
        // pins both modes) — plus the block's bounds, not the banner's.
        val attributes = dialog(0).window!!.attributes
        assertEquals(0, attributes.flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        val expectedSecure = if (BuildConfig.DEBUG) 0 else WindowManager.LayoutParams.FLAG_SECURE
        assertEquals(expectedSecure, attributes.flags and WindowManager.LayoutParams.FLAG_SECURE)
        assertEquals(1080, attributes.width)
        assertEquals(2400, attributes.height)
    }

    @Test
    fun bannerThenBanner_rebindsToTheNewerLevel() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = banner(level = 1))
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = banner(level = 2))
        assertEquals(banner(level = 2), controller.currentContent(0))
        val flags = dialog(0).window!!.attributes.flags
        assertTrue(flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE != 0)
        assertTrue(flags and WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL != 0)
    }

    @Test
    fun banner_autoDismissesAfterFiveSeconds() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = banner())
        assertTrue(controller.isShown(0))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
        assertFalse(controller.isShown(0))
    }

    @Test
    fun bannerTimer_doesNotDismissABlockThatReplacedTheBanner() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = banner())
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = limitCard())
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
        assertTrue("the stale banner timer must not lift the block", controller.isShown(0))
        assertEquals(limitCard(), controller.currentContent(0))
    }

    @Test
    fun tap_dismissesOnlyBanners() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = banner())
        view(0).performClick()
        assertFalse(controller.isShown(0))
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        view(0).performClick()
        assertTrue(controller.isShown(0))
    }

    @Test
    fun wall_dismissesFromItsOwnCloseAction_onTheEvictingHostOnly() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = limitCard())
        // Path A (this host) evicts, so its wall carries the Close action. Path B's controller
        // passes no callback (canEvict=false) and the view renders no action — pinned by
        // BlockOverlayViewTest.dailyLimitBlock_withoutAnEvictingHost_hasNoActions_showsTheHintOnly.
        val close = closeButton()
        assertEquals(android.view.View.VISIBLE, close.visibility)
        close.performClick()
        assertFalse("Close is the wall's only dismissal (user ruling 2026-09-27)", controller.isShown(0))
    }

    @Test
    fun appBlockCard_dismissesFromItsOwnCloseAction_too() {
        // Device-caught 2026-10-03: the card rendered and wired its Close (owner ruling
        // 2026-10-03 made it persistent), but this controller gate accepted only
        // DailyLimitBlocked — the button was dead on the X6532. Both wall kinds dismiss.
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        val close = closeButton()
        assertEquals(android.view.View.VISIBLE, close.visibility)
        close.performClick()
        assertFalse("the app-block card dismisses from its Close", controller.isShown(0))
    }

    @Test
    fun wallClose_closesTheAppBehindTheWall_beforeHiding() {
        // ADR #93 decision 2: Close lands on the launcher with the app already gone. Both wall
        // kinds run the host's close first; a hide-first ordering would reveal the live app
        // for the duration of the HOME transition (device-caught 2026-11-19).
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = limitCard())
        closeButton().performClick()
        assertEquals(listOf("com.instagram.android"), closedPackages)
        assertEquals("the close runs while the wall still covers the app", listOf(true), shownDuringClose)
        assertFalse(controller.isShown(0))

        controller.show(
            gen, displayId = 0, bounds = fullScreen(),
            content = OverlayContent.AppBlocked("Instagram", "r-instagram", "com.instagram.android"),
        )
        closeButton().performClick()
        assertEquals(
            listOf("com.instagram.android", "com.instagram.android"),
            closedPackages,
        )
        assertFalse(controller.isShown(0))
    }

    @Test
    fun bannerDismiss_neverRunsTheWallClose() {
        val gen = advance()
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = banner())
        view(0).performClick()
        assertTrue(closedPackages.isEmpty())
        // The app-block card's URL-race fallback has no target to close.
        controller.show(gen, displayId = 0, bounds = fullScreen(), content = cover())
        view(0).performClick()
        assertTrue(closedPackages.isEmpty())
    }

    private fun closeButton(): android.widget.Button =
        view(0).let { v ->
            (0 until v.childCount).flatMap { i ->
                val row = v.getChildAt(i) as android.view.ViewGroup
                (0 until row.childCount).mapNotNull { row.getChildAt(it) as? android.widget.Button }
            }.first { it.text == ApplicationProvider.getApplicationContext<android.content.Context>().getString(R.string.overlay_wall_dismiss) }
        }

    @Test
    fun flagsForContent_perModel() {
        val coverFlags = OverlayController.flagsForContent(cover())
        assertTrue(coverFlags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE != 0)
        assertTrue(coverFlags and WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL != 0)
        assertEquals(0, coverFlags and WindowManager.LayoutParams.FLAG_SECURE)

        val blockFlags = OverlayController.flagsForContent(limitCard())
        assertEquals(0, blockFlags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        assertTrue(blockFlags and WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL != 0)
        assertTrue(blockFlags and WindowManager.LayoutParams.FLAG_SECURE != 0)

        // Debug-build visual-QA lift (user-approved 2026-09-15): capture allowed,
        // everything else identical.
        val debugBlockFlags =
            OverlayController.flagsForContent(limitCard(), debugAllowsCapture = true)
        assertEquals(0, debugBlockFlags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        assertTrue(debugBlockFlags and WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN != 0)
        assertEquals(0, debugBlockFlags and WindowManager.LayoutParams.FLAG_SECURE)

        val bannerFlags = OverlayController.flagsForContent(banner())
        assertTrue(bannerFlags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE != 0)
        assertTrue(bannerFlags and WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL != 0)
        assertEquals(0, bannerFlags and WindowManager.LayoutParams.FLAG_SECURE)
    }

    // --- failure categorization (pure) ---

    @Test
    fun failureCategories_areExactPerException() {
        assertEquals("bad-token", OverlayController.categorizeShowFailure(WindowManager.BadTokenException()))
        assertEquals("revoked-permission", OverlayController.categorizeShowFailure(SecurityException()))
        assertEquals("already-attached", OverlayController.categorizeShowFailure(IllegalStateException()))
        assertEquals("dead-system-server", OverlayController.categorizeShowFailure(DeadObjectException()))
        assertEquals("unknown(ArithmeticException)", OverlayController.categorizeShowFailure(ArithmeticException()))
    }

    // --- OEM touch-passthrough exception (pure) ---

    @Test
    fun takeFocus_matchesManufacturerAndSdk() {
        val overrides = setOf("samsung" to 33, "xiaomi" to null)
        assertTrue(OverlayController.shouldTakeFocus("SAMSUNG", 33, overrides))
        assertTrue(OverlayController.shouldTakeFocus("xiaomi", 35, overrides)) // any sdk
        assertFalse(OverlayController.shouldTakeFocus("samsung", 34, overrides))
        assertFalse(OverlayController.shouldTakeFocus("google", 33, overrides))
        assertFalse(OverlayController.shouldTakeFocus(null, 33, overrides))
        assertFalse(OverlayController.shouldTakeFocus("samsung", 33, emptySet()))
    }

    // --- window-mechanism selection (pure, enforcement plan v2 §8 Step 5) ---

    @Test
    fun applicationOverlayHost_alwaysUsesApplicationOverlay() {
        // Path B holds no accessibility token, so its host is addView on every OEM —
        // including stock Android (applicationOverlayHost = true, transsion = false).
        assertTrue(OverlayController.usesApplicationOverlay(applicationOverlayHost = true, transsion = false))
        assertTrue(OverlayController.usesApplicationOverlay(applicationOverlayHost = true, transsion = true))
    }

    @Test
    fun accessibilityHost_usesApplicationOverlayOnlyOnTranssion() {
        assertFalse(OverlayController.usesApplicationOverlay(applicationOverlayHost = false, transsion = false))
        assertTrue(OverlayController.usesApplicationOverlay(applicationOverlayHost = false, transsion = true))
    }
}
