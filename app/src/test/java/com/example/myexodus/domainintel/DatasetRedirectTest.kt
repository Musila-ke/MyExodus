package com.example.myexodus.domainintel

import java.net.URI
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Regression guard for the live-device failure where GitHub's signed asset redirect
 * (`release-assets.githubusercontent.com/...?sp=r&sv=...&sig=...`) was rejected because the
 * hop carried a query. The update channel already tolerated the query; the dataset channel
 * must too, while still pinning the initial URL and banning user-info and fragments.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DatasetRedirectTest {

    private val downloader = DatasetDownloader()

    @Test
    fun initialHop_isPinnedToGithubWithoutQuery() {
        assertTrue(downloader.hopAllowed(URI(DATASET_URL), hops = 0))
        assertTrue(downloader.hopAllowed(URI("https://github.com/a/b"), hops = 0))
        assertFalse(downloader.hopAllowed(URI("$DATASET_URL?raw=1"), hops = 0))
        assertFalse(downloader.hopAllowed(URI("https://evil.example/a.json"), hops = 0))
        assertFalse(downloader.hopAllowed(URI("http://github.com/a/b"), hops = 0))
        assertFalse(downloader.hopAllowed(URI("https://u@g.github.com/a/b"), hops = 0))
    }

    @Test
    fun signedAssetRedirect_isAllowed() {
        val signed = URI(
            "https://release-assets.githubusercontent.com/github-production-release-asset/" +
                "1/2/dataset-root.json?sp=r&sv=2018-11-09&sig=abc%3D&jwt=eyJhbGci",
        )
        assertTrue(downloader.hopAllowed(signed, hops = 1))
        assertTrue(downloader.hopAllowed(URI("https://github.com/a/b?x=1"), hops = 1))
    }

    @Test
    fun redirectHop_stillRejectsForeignHostsAndUserInfo() {
        assertFalse(downloader.hopAllowed(URI("https://evil.example/x?sp=r"), hops = 1))
        assertFalse(downloader.hopAllowed(URI("http://release-assets.githubusercontent.com/x"), hops = 1))
        assertFalse(
            downloader.hopAllowed(
                URI("https://u:p@release-assets.githubusercontent.com/x?sig=1"),
                hops = 1,
            ),
        )
        assertFalse(
            downloader.hopAllowed(
                URI("https://release-assets.githubusercontent.com/x?sig=1#frag"),
                hops = 1,
            ),
        )
    }

    private companion object {
        const val DATASET_URL =
            "https://github.com/Musila-ke/MyExodus-Releases/releases/latest/download/dataset-root.json"
    }
}
