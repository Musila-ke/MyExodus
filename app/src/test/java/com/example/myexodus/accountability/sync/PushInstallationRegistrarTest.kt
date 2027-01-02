package com.example.myexodus.accountability.sync

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Plan §8 Step 7 (client) / AD-18a / §8.12 (SOS Step 5). The registrar's collaborators are
 *  fakes — no Firebase, no FCM — so the orchestration rules are pinned: nothing writes
 *  without uid + FID + token, the write lands under (uid, FID) with the exact rules key set
 *  including the pushEligible snapshot, the legacy ANDROID_ID document is removed only
 *  AFTER the replacement landed, and no failure path throws (registration is best-effort;
 *  AD-05 sync still delivers). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PushInstallationRegistrarTest {

    private data class Write(val uid: String, val installationId: String, val data: Map<String, Any>)

    private class Fake(
        val uid: String? = "uid-a",
        val fid: String? = "fid-1",
        var token: String? = "tok-1",
        var eligible: Boolean = true,
    ) {
        val writes = mutableListOf<Write>()
        val recipientWrites = mutableListOf<Write>()
        val legacyDeletes = mutableListOf<Pair<String, String>>()
        var uidCalls = 0
        var fidCalls = 0
        var tokenCalls = 0

        fun registrar(
            writeFails: Boolean = false,
            uidThrows: Boolean = false,
            fidThrows: Boolean = false,
            tokenThrows: Boolean = false,
            deleteLegacyFails: Boolean = false,
            legacyInstallationId: String? = "android-id-legacy",
            sessionActive: Boolean = true,
            recipientId: String? = "svc-inst-1",
            recipientThrows: Boolean = false,
            writeRecipientFails: Boolean = false,
            outcomes: MutableList<Pair<String, String?>>? = null,
        ) = PushInstallationRegistrar(
            onOutcome = { code, detail -> outcomes?.add(code to detail) },
            ensureInstallationId = {
                fidCalls++
                if (fidThrows) throw IllegalStateException("installations down")
                fid
            },
            platform = "android",
            appVersion = "9.9",
            ensureUid = {
                uidCalls++
                if (uidThrows) throw IllegalStateException("auth down")
                uid
            },
            fetchToken = {
                tokenCalls++
                if (tokenThrows) throw IllegalStateException("fcm down")
                token
            },
            pushEligible = { eligible },
            write = { uid, installationId, data ->
                if (writeFails) throw IllegalStateException("permission denied")
                writes += Write(uid, installationId, data)
            },
            sessionActive = { sessionActive },
            legacyInstallationId = legacyInstallationId,
            deleteLegacy = { uid, installationId ->
                if (deleteLegacyFails) throw IllegalStateException("delete denied")
                legacyDeletes += uid to installationId
            },
            recipientInstallationId = {
                if (recipientThrows) throw IllegalStateException("outbox down")
                recipientId
            },
            writeRecipient = { uid, installationId, data ->
                if (writeRecipientFails) throw IllegalStateException("mirror denied")
                recipientWrites += Write(uid, installationId, data)
            },
        )
    }

    @Test
    fun register_writesTheInstallationUnderUidAndFidWithTheRulesKeySet() = runBlocking {
        val fake = Fake()
        assertTrue(fake.registrar().register())

        val write = fake.writes.single()
        assertEquals("uid-a", write.uid)
        assertEquals("fid-1", write.installationId)
        assertEquals(
            setOf(
                "provider", "token", "platform", "appVersion", "pushEligible",
                "registrationKind", "updatedAt", "createdAt",
            ),
            write.data.keys,
        )
        assertEquals("fcm", write.data["provider"])
        assertEquals("tok-1", write.data["token"])
        assertEquals("android", write.data["platform"])
        assertEquals("9.9", write.data["appVersion"])
        assertEquals(true, write.data["pushEligible"])
        assertEquals("TOKEN", write.data["registrationKind"])
    }

    @Test
    fun register_mirrorsTheSameTokenUnderTheServiceInstallationId() = runBlocking {
        // §8.6: the partner notifier dispatches to the service installation id, not the FID.
        val fake = Fake()
        assertTrue(fake.registrar().register())

        val mirror = fake.recipientWrites.single()
        assertEquals("uid-a", mirror.uid)
        assertEquals("svc-inst-1", mirror.installationId)
        assertEquals(fake.writes.single().data, mirror.data)
    }

    @Test
    fun register_skipsTheMirror_whenTheServiceIdIsTheFid() = runBlocking {
        val fake = Fake()
        assertTrue(fake.registrar(recipientId = "fid-1").register())
        assertEquals(1, fake.writes.size)
        assertEquals(0, fake.recipientWrites.size)
    }

    @Test
    fun register_skipsTheMirror_whenNoServiceInstallationExistsYet() = runBlocking {
        val fake = Fake()
        assertTrue(fake.registrar(recipientId = null).register())
        assertEquals(1, fake.writes.size)
        assertEquals(0, fake.recipientWrites.size)
    }

    @Test
    fun register_succeeds_whenOnlyTheMirrorFails() = runBlocking {
        // The mailbox pull converges without push wake, so a mirror miss must not fail the pass.
        assertTrue(Fake().registrar(writeRecipientFails = true).register())
        assertTrue(Fake().registrar(recipientThrows = true).register())
    }

    @Test
    fun register_doesNotMirror_whenThePrimaryWriteFailed() = runBlocking {
        val fake = Fake()
        assertFalse(fake.registrar(writeFails = true).register())
        assertEquals(0, fake.recipientWrites.size)
    }

    @Test
    fun register_carriesAPushIneligibleSnapshotWithoutGatingTheWrite() = runBlocking {
        val fake = Fake(eligible = false)
        assertTrue(fake.registrar().register())
        assertEquals(false, fake.writes.single().data["pushEligible"])
    }

    @Test
    fun register_successRow_emitsOnFirstSuccess_flipAndRecoveryOnly() = runBlocking {
        // Support report 2027-01-02: one ok row per sync pass put 63 rows in the 500-entry
        // ledger in 3 h; the success row belongs to the state change, not to each pass.
        val outcomes = mutableListOf<Pair<String, String?>>()
        val fake = Fake()
        val registrar = fake.registrar(outcomes = outcomes)

        assertTrue(registrar.register())
        assertTrue(registrar.register())
        assertTrue(registrar.register())
        assertEquals(listOf("push_registration" to "ok_eligible"), outcomes)

        fake.eligible = false
        assertTrue(registrar.register())
        assertTrue(registrar.register())
        assertEquals(
            listOf("push_registration" to "ok_eligible", "push_registration" to "ok_ineligible"),
            outcomes,
        )

        fake.eligible = true
        assertTrue(registrar.register())
        assertEquals("ok_eligible", outcomes.last().second)

        // A terminal failure clears the latch: the next good pass re-emits its ok row once.
        fake.token = null
        assertFalse(registrar.register())
        fake.token = "tok-1"
        assertTrue(registrar.register())
        assertTrue(registrar.register())
        assertEquals(
            listOf(
                "push_registration" to "ok_eligible",
                "push_registration" to "ok_ineligible",
                "push_registration" to "ok_eligible",
                "push_registration" to "no_token",
                "push_registration" to "ok_eligible",
            ),
            outcomes,
        )
    }

    @Test
    fun register_repeatedIdenticalFailure_emitsOncePerEpisode() = runBlocking {
        // ADR #397: during the 2027-01-02 DNS outage every sync pass failed identically —
        // 26 rows in the first hour; a repeated identical failure is one episode row.
        val outcomes = mutableListOf<Pair<String, String?>>()
        val fake = Fake()
        val registrar = fake.registrar(outcomes = outcomes)

        fake.token = null
        assertFalse(registrar.register())
        assertFalse(registrar.register())
        assertFalse(registrar.register())
        assertEquals(listOf("push_registration" to "no_token"), outcomes)

        // A different failure detail is a new episode row.
        val failingWrite = Fake().registrar(writeFails = true, outcomes = outcomes)
        assertFalse(failingWrite.register())
        assertEquals("exception_IllegalStateException", outcomes.last().second)
        assertFalse(failingWrite.register())
        assertEquals(2, outcomes.size)

        // Recovery emits its ok row once (clearing the latch); the same failure after it emits again.
        fake.token = "tok-1"
        assertTrue(registrar.register())
        assertTrue(registrar.register())
        assertEquals(
            listOf(
                "push_registration" to "no_token",
                "push_registration" to "exception_IllegalStateException",
                "push_registration" to "ok_eligible",
            ),
            outcomes,
        )
        fake.token = null
        assertFalse(registrar.register())
        assertEquals("no_token", outcomes.last().second)
        assertEquals(4, outcomes.size)
    }

    @Test
    fun register_withoutUid_skipsTheWriteWithoutFetchingAnythingElse() = runBlocking {
        val fake = Fake(uid = null)
        assertFalse(fake.registrar().register())
        assertEquals(0, fake.writes.size)
        assertEquals(0, fake.fidCalls) // no point resolving an identity for a device that cannot claim it
        assertEquals(0, fake.tokenCalls)
    }

    @Test
    fun register_withoutFid_skipsTheWriteWithoutFetchingAToken() = runBlocking {
        val fake = Fake(fid = null)
        assertFalse(fake.registrar().register())
        assertEquals(0, fake.writes.size)
        assertEquals(0, fake.tokenCalls)
        assertEquals(0, fake.legacyDeletes.size) // nothing replaced it, so nothing may remove it
    }

    @Test
    fun register_withoutToken_skipsTheWrite() = runBlocking {
        val fake = Fake(token = null)
        assertFalse(fake.registrar().register())
        assertEquals(0, fake.writes.size)
    }

    @Test
    fun register_withBlankToken_skipsTheWrite() = runBlocking {
        val fake = Fake(token = "   ")
        assertFalse(fake.registrar().register())
        assertEquals(0, fake.writes.size)
    }

    @Test
    fun register_deletesTheLegacyDocumentOnceWhenItDiffersFromTheFid() = runBlocking {
        val fake = Fake()
        assertTrue(fake.registrar().register())
        assertEquals(listOf("uid-a" to "android-id-legacy"), fake.legacyDeletes)
    }

    @Test
    fun register_neverDeletesTheDocumentItJustWrote() = runBlocking {
        val fake = Fake(fid = "same-id")
        assertTrue(fake.registrar(legacyInstallationId = "same-id").register())
        assertEquals(0, fake.legacyDeletes.size)
    }

    @Test
    fun register_withoutALegacyId_deletesNothing() = runBlocking {
        val fake = Fake()
        assertTrue(fake.registrar(legacyInstallationId = null).register())
        assertEquals(0, fake.legacyDeletes.size)
    }

    @Test
    fun register_keepsTheLegacyDocument_whenTheReplacementWriteFailed() = runBlocking {
        val fake = Fake()
        assertFalse(fake.registrar(writeFails = true).register())
        assertEquals(0, fake.legacyDeletes.size) // removing first would leave the device unregistered
    }

    @Test
    fun register_succeeds_whenOnlyTheLegacyCleanupFails() = runBlocking {
        val fake = Fake()
        assertTrue(fake.registrar(deleteLegacyFails = true).register())
        assertEquals(1, fake.writes.size)
    }

    @Test
    fun register_neverThrows_whenAnyStepFails() = runBlocking {
        assertFalse(Fake().registrar(uidThrows = true).register())
        assertFalse(Fake().registrar(fidThrows = true).register())
        assertFalse(Fake().registrar(tokenThrows = true).register())
        assertFalse(Fake().registrar(writeFails = true).register())
    }

    @Test
    fun register_afterTheSessionMoved_writesNothingUnderTheOldIdentity() = runBlocking {
        val fake = Fake()
        // Account plan §7 step 10: the identity resolved a moment ago is no longer current.
        assertFalse(fake.registrar(sessionActive = false).register())
        assertEquals(0, fake.writes.size)
        assertEquals("nothing replaced the legacy document either", 0, fake.legacyDeletes.size)
    }
}

/** §8.12 pushEligible formula against the real (Robolectric) NotificationManager: the
 *  snapshot is enabled AND channel-exists AND importance != NONE. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PushEligibleOfTest {

    private val context: Application = org.robolectric.RuntimeEnvironment.getApplication()
    private val manager = context.getSystemService(NotificationManager::class.java)

    private fun createChannel(importance: Int) {
        manager.createNotificationChannel(
            NotificationChannel(PartnerNotifications.CHANNEL_PARTNER_NUDGES, "Nudges", importance),
        )
    }

    @Test
    fun eligible_onlyOnceTheChannelExistsWithNonNoneImportance() {
        assertFalse("no channel yet", PushInstallationRegistrar.pushEligibleOf(context))

        // The real startup creator, not a hand-rolled channel: §8.14's channel is what makes
        // a fresh install push-eligible (§8.12).
        PartnerNotifications.ensurePartnerNudgesChannel(context)
        assertTrue(PushInstallationRegistrar.pushEligibleOf(context))

        // The user silencing the channel is the one thing that un-eligibles this device.
        createChannel(NotificationManager.IMPORTANCE_NONE)
        assertFalse(PushInstallationRegistrar.pushEligibleOf(context))
    }
}
