package com.example.myexodus.contentprotection

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Owner directive 2026-12-21: the YouTube Strict switch defaults on and persists. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SafeSearchSettingsTest {

    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun youtubeIsRestrictedByDefault() {
        assertTrue(SafeSearchSettings(context).youtubeRestricted)
    }

    @Test
    fun turningYoutubeOffPersistsAcrossInstances() {
        SafeSearchSettings(context).youtubeRestricted = false
        assertFalse(SafeSearchSettings(context).youtubeRestricted)
    }

    @Test
    fun turningYoutubeBackOnPersists() {
        SafeSearchSettings(context).youtubeRestricted = false
        SafeSearchSettings(context).youtubeRestricted = true
        assertTrue(SafeSearchSettings(context).youtubeRestricted)
    }
}
