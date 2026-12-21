package com.example.myexodus.vpn

import android.app.Application
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.blocking.RulesSnapshotPublisher
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.KeyFailure
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreKeyManager
import com.example.myexodus.data.db.entity.RestrictionRule
import com.example.myexodus.data.db.entity.UserProfile
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowVpnService

/**
 * ADR #344: every post-unlock process start re-ensures the website tunnel from the published
 * snapshot — a process death takes the in-process VPN service with it (START_NOT_STICKY), so
 * without this hook the tunnel stayed down until the app was next opened (Arsene, 2026-12-21:
 * 02:01 → 08:42 EAT). The revoke hold keeps that re-ensure from reclaiming a slot the user
 * took back (plan §8.4).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class VpnProcessStartEnsureTest {

    private lateinit var context: Application
    private lateinit var recovery: RecoveryManager
    private lateinit var factory: AppRulesStoreFactory
    private lateinit var publisher: RulesSnapshotPublisher

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        ShadowVpnService.setPrepareResult(null) // consent on file
        val healthStore = DatabaseHealthStore()
        recovery = RecoveryManager(
            context,
            FakeKeyManager(),
            ActivityLogKeyManager(context),
            RulesStoreKeyManager(context),
            healthStore,
        )
        recovery.resetAllData()
        factory = AppRulesStoreFactory(context, recovery, healthStore)
        publisher = RulesSnapshotPublisher(context, factory)
        VpnLifecycle.markUserPresent(context)
    }

    @After
    fun tearDown() {
        VpnLifecycle.markUserPresent(context)
        recovery.resetAllData()
        ShadowVpnService.reset()
    }

    @Test
    fun processStart_withLiveWebsiteRule_startsTheTunnel() = runBlocking {
        seedWebsiteRule("example.com")
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        val started = shadowOf(context).nextStartedService
        assertEquals(DnsSinkholeVpnService::class.java.name, started?.component?.className)
        assertEquals(DnsSinkholeVpnService.ACTION_START, started?.action)
    }

    @Test
    fun processStart_withoutWebsiteRules_startsNothing() = runBlocking {
        seedProfile()
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        assertNull(shadowOf(context).nextStartedService)
    }

    @Test
    fun processStart_withoutConsent_startsNothing() = runBlocking {
        seedWebsiteRule("example.com")
        ShadowVpnService.setPrepareResult(Intent("needs-consent"))
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        assertNull(shadowOf(context).nextStartedService)
    }

    @Test
    fun revokedProcessStart_holdsTheTunnel_untilTheUserIsPresent() = runBlocking {
        seedWebsiteRule("example.com")
        VpnLifecycle.markRevoked(context)
        assertTrue(VpnLifecycle.isRevoked(context))
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        assertNull(
            "a revoke on record is never reclaimed in the background",
            shadowOf(context).nextStartedService,
        )

        VpnLifecycle.ensureByUser(context, hasRules = true)
        assertFalse(VpnLifecycle.isRevoked(context))
        assertEquals(DnsSinkholeVpnService.ACTION_START, shadowOf(context).nextStartedService?.action)
    }

    @Test
    fun revokedHold_clearedByUserPresence_startsOnTheNextBackgroundPass() = runBlocking {
        seedWebsiteRule("example.com")
        VpnLifecycle.markRevoked(context)
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        assertNull(shadowOf(context).nextStartedService)

        VpnLifecycle.markUserPresent(context)
        assertFalse(VpnLifecycle.isRevoked(context))
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        assertEquals(DnsSinkholeVpnService.ACTION_START, shadowOf(context).nextStartedService?.action)
    }

    @Test
    fun revokedHold_survivesRepeatedWakes_startsNothing() = runBlocking {
        seedWebsiteRule("example.com")
        VpnLifecycle.markRevoked(context)
        repeat(20) {
            VpnLifecycle.ensureFromSnapshot(context, publisher)
        }
        assertNull(shadowOf(context).nextStartedService)
        assertTrue(VpnLifecycle.isRevoked(context))
    }

    @Test
    fun revokedHold_noRulesPass_keepsTheHold() = runBlocking {
        seedProfile()
        VpnLifecycle.markRevoked(context)
        VpnLifecycle.ensureFromSnapshot(context, publisher)
        assertNull(shadowOf(context).nextStartedService)
        assertTrue(VpnLifecycle.isRevoked(context))
    }

    private suspend fun seedProfile() {
        factory.open()!!.userProfileDao().insert(
            UserProfile(
                userId = PROFILE_ID,
                name = "Test",
                email = "t@example.com",
                phoneNumber = null,
                dateOfBirth = 0L,
                hasAccessibilityPermission = false,
                hasUsageStatsPermission = false,
                hasVpnPermission = false,
                hasNotificationPermission = false,
                hasDeviceAdminPermission = false,
                devicePublicKey = null,
                recoveryEscrowKey = null,
                isActive = true,
            ),
        )
    }

    private suspend fun seedWebsiteRule(host: String) {
        seedProfile()
        factory.open()!!.restrictionRuleDao().insert(
            RestrictionRule(
                ruleId = UUID.randomUUID().toString(),
                profileId = PROFILE_ID,
                blockedPackage = host,
                targetType = "WEBSITE",
                isAlwaysOn = true,
                dailyLimitMs = 0L,
                timeRangeStart = null,
                timeRangeEnd = null,
                activeDaysOfWeek = "1111111",
                blockExpiresAt = 0L,
                severityLevel = "HIGH",
            ),
        )
    }

    private class FakeKeyManager : DatabaseKeyManager {
        override fun getOrCreateDek(): ByteArray = ByteArray(32)
        override fun classifyFailure(e: Throwable): KeyFailure = KeyFailure.DatabaseIssue
        override fun resetKeyMaterial() {}
    }

    private companion object {
        const val PROFILE_ID = "p-1"
    }
}
