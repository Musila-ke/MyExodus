package com.example.myexodus.domainintel

import android.os.SystemClock
import java.net.HttpURLConnection
import java.net.URL
import java.net.UnknownHostException
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Regression guard for the 2026-12-15 FATAL (ADR #345): offline, the first call that connects
 * (`conn.responseCode`) throws UnknownHostException, which used to escape
 * [DatasetDownloader.fetchEnvelope] and crash the process through the ViewModel's
 * fire-and-forget check. An unreachable host is a closed failure code, never a crash.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DatasetOfflineTest {

    @Test
    fun fetchEnvelope_offline_isAClosedFailureCode() {
        val downloader = DatasetDownloader { url -> FailingConnection(url) }
        val deadline = SystemClock.elapsedRealtime() + 30_000L
        val result = downloader.fetchEnvelope(MANIFEST_URL, deadline)
        assertEquals(DatasetDownloader.Result.Failure("metadata_unreachable"), result)
    }

    private class FailingConnection(url: URL) : HttpURLConnection(url) {
        override fun getResponseCode(): Int = throw UnknownHostException("test: offline")
        override fun connect() = throw UnknownHostException("test: offline")
        override fun disconnect() = Unit
        override fun usingProxy(): Boolean = false
    }

    private companion object {
        const val MANIFEST_URL =
            "https://github.com/Musila-ke/MyExodus-Releases/releases/latest/download/dataset-root.json"
    }
}
