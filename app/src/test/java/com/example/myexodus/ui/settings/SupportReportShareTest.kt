package com.example.myexodus.ui.settings

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class SupportReportShareTest {

    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun reportBeyondTwentyThousandCharsIsSharedAsAFileAttachment() {
        val report = "MyExodus support report\n" +
            "2026-12-19 09:51:22 update: check_ok (seq:48_OFFER_ver:76)\n".repeat(500)
        assertTrue(report.length > 20_000)

        val intent = supportReportShareIntent(context, report)

        assertEquals(Intent.ACTION_SEND, intent.action)
        assertEquals("text/plain", intent.type)
        assertNull(intent.getStringExtra(Intent.EXTRA_TEXT))
        assertNotNull(intent.clipData)
        assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        @Suppress("DEPRECATION")
        val uri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
        assertNotNull(uri)
        val read = context.contentResolver.openInputStream(uri!!)!!
            .bufferedReader().use { it.readText() }
        assertEquals(report, read)
    }
}
