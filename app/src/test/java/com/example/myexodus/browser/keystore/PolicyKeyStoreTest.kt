package com.example.myexodus.browser.keystore

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.example.myexodus.browser.SoftwarePolicyKeyBackend
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class PolicyKeyStoreTest {

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val backend = SoftwarePolicyKeyBackend()
    private var keySeq = 0
    private var epochSeq = 0

    private fun store(): PolicyKeyStore = PolicyKeyStore.forTest(
        context = context,
        backend = backend,
        newKeyId = { "key-id-${++keySeq}" },
        newEpoch = { "11111111-0000-4000-8000-${(++epochSeq).toString().padStart(12, '0')}" },
        now = { 1_700_000_000_000L },
    )

    @Test
    fun ensureActiveMintsOnceAndPersistsTheRecordAcrossStoreInstances() {
        val first = store().ensureActive("uid-a")
        assertTrue(backend.hasKey(first.alias))
        assertEquals("uid-a", first.accountUid)
        assertEquals(1_700_000_000_000L, first.createdAtMs)
        assertNull(first.registeredAtServerMs)
        assertEquals(first, store().active("uid-a"))
        assertEquals(first, store().ensureActive("uid-a"))
        assertEquals(1, keySeq)
        assertEquals(1, epochSeq)
    }

    @Test
    fun rotateDiscardsThePriorRecordAndKeystoreKey() {
        val s = store()
        val first = s.ensureActive("uid-a")
        val rotated = s.rotate("uid-a")
        assertNotEquals(first.keyId, rotated.keyId)
        assertNotEquals(first.policyEpoch, rotated.policyEpoch)
        assertNotEquals(first.alias, rotated.alias)
        assertFalse(backend.hasKey(first.alias))
        assertEquals(listOf(first.alias), backend.deletedAliases)
        assertTrue(backend.hasKey(rotated.alias))
        assertEquals(rotated, s.active("uid-a"))
    }

    @Test
    fun activeIsNullWhenTheKeystoreKeyIsGoneAndEnsureActiveMintsAFreshKeyEpoch() {
        val s = store()
        val first = s.ensureActive("uid-a")
        backend.deleteKey(first.alias)
        assertNull(s.active("uid-a"))
        val fresh = s.ensureActive("uid-a")
        assertNotEquals(first.keyId, fresh.keyId)
        assertNotEquals(first.policyEpoch, fresh.policyEpoch)
        assertTrue(backend.hasKey(fresh.alias))
        assertEquals(fresh, s.active("uid-a"))
    }

    @Test
    fun markRegisteredPersistsTheServerTimestamp() {
        val s = store()
        val record = s.ensureActive("uid-a")
        val registered = s.markRegistered(record, 1_700_000_123_456L)
        assertEquals(1_700_000_123_456L, registered.registeredAtServerMs)
        assertEquals(registered, store().active("uid-a"))
    }

    @Test
    fun eachAccountGetsItsOwnKey() {
        val s = store()
        val a = s.ensureActive("uid-a")
        val b = s.ensureActive("uid-b")
        assertNotEquals(a.alias, b.alias)
        assertNotEquals(a.keyId, b.keyId)
        assertEquals(a, s.active("uid-a"))
        assertEquals(b, s.active("uid-b"))
        assertFalse(s.publicPointB64u(a).isEmpty())
        assertFalse(s.publicPointB64u(b).isEmpty())
        assertNotEquals(s.publicPointB64u(a), s.publicPointB64u(b))
    }
}
