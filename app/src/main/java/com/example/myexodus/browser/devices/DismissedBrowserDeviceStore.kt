package com.example.myexodus.browser.devices

import android.content.Context
import androidx.core.content.edit
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/** Browser device IDs the owner deleted from the device list, per account. Local only: the
 *  server keeps the revocation record, so deleting a revoked/removed device hides the row. */
@Singleton
class DismissedBrowserDeviceStore @Inject constructor(
    @ApplicationContext context: Context,
) {
    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun list(accountUid: String): Set<String> =
        prefs.getStringSet(prefKey(accountUid), null)?.toSet().orEmpty()

    @Synchronized
    fun add(accountUid: String, deviceId: String) {
        prefs.edit { putStringSet(prefKey(accountUid), list(accountUid) + deviceId) }
    }

    private fun prefKey(accountUid: String): String = "$PREFIX$accountUid"

    private companion object {
        const val PREFS = "browser_dismissed_devices"
        const val PREFIX = "acct:"
    }
}
