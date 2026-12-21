package com.example.myexodus.contentprotection

import android.content.Context
import androidx.core.content.edit
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Owner directive 2026-12-21: YouTube Strict is a per-provider switch inside the Adult opt-in.
 * Default on; off leaves the other SafeSearch providers enforced and lets YouTube resolve
 * normally.
 */
@Singleton
class SafeSearchSettings @Inject constructor(
    @ApplicationContext private val appContext: Context,
) {
    // Lazy: the Hilt graph can be constructed before first unlock (CE SharedPreferences throw).
    private val prefs by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    var youtubeRestricted: Boolean
        get() = prefs.getBoolean(KEY_YOUTUBE_RESTRICTED, true)
        set(value) {
            prefs.edit { putBoolean(KEY_YOUTUBE_RESTRICTED, value) }
        }

    private companion object {
        const val PREFS_NAME = "safe_search_settings"
        const val KEY_YOUTUBE_RESTRICTED = "youtube_restricted"
    }
}
