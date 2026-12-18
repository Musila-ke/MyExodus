package com.example.myexodus.contentprotection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SafeSearchManifestTest {

    @Test
    fun entriesMatchTheManifestContract() {
        val expected = mapOf(
            "www.google.com" to "forcesafesearch.google.com",
            "www.google.co.ke" to "forcesafesearch.google.com",
            "www.bing.com" to "strict.bing.com",
            "edgeservices.bing.com" to "strict.bing.com",
            "duckduckgo.com" to "safe.duckduckgo.com",
            "yandex.ru" to "familysearch.yandex.ru",
            "www.yandex.ru" to "familysearch.yandex.ru",
            "yandex.com" to "familysearch.yandex.ru",
            "www.yandex.com" to "familysearch.yandex.ru",
            "www.youtube.com" to "restrict.youtube.com",
            "m.youtube.com" to "restrict.youtube.com",
            "youtubei.googleapis.com" to "restrict.youtube.com",
            "youtube.googleapis.com" to "restrict.youtube.com",
            "www.youtube-nocookie.com" to "restrict.youtube.com",
        )
        assertEquals(expected.size, SafeSearchManifest.entries.size)
        assertEquals(expected, SafeSearchManifest.entries.associate { it.qname to it.canonicalTarget })
    }

    @Test
    fun lookupIsExactCaseInsensitiveAndTrailingDotTolerant() {
        assertEquals("strict.bing.com", SafeSearchManifest.lookup("WWW.Bing.COM")?.canonicalTarget)
        assertEquals("forcesafesearch.google.com", SafeSearchManifest.lookup("www.google.com.")?.canonicalTarget)
        assertNull(SafeSearchManifest.lookup("google.com"))
        assertNull(SafeSearchManifest.lookup("sub.www.google.com"))
        assertNull(SafeSearchManifest.lookup("www.google.com.evil.net"))
        assertNull(SafeSearchManifest.lookup("m.bing.com"))
        assertNull(SafeSearchManifest.lookup("bing.com"))
        assertNull(SafeSearchManifest.lookup("images.yandex.com"))
        assertNull(SafeSearchManifest.lookup("yandex.net"))
        assertEquals("familysearch.yandex.ru", SafeSearchManifest.lookup("Yandex.COM")?.canonicalTarget)
        assertNull(SafeSearchManifest.lookup(""))
    }

    @Test
    fun excludedNamesNeverMatch() {
        for (name in SafeSearchManifest.excludedNames) {
            assertNull("$name must stay unmapped", SafeSearchManifest.lookup(name))
        }
        assertTrue(
            SafeSearchManifest.excludedNames.containsAll(
                listOf("youtube.com", "s.ytimg.com", "youtu.be", "googleapis.com", "youtubeeducation.com"),
            ),
        )
    }

    @Test
    fun everyEntryCarriesProvenance() {
        assertEquals(1, SafeSearchManifest.SCHEMA_VERSION)
        for (entry in SafeSearchManifest.entries) {
            assertTrue(entry.provider.isNotBlank())
            assertTrue(entry.documentationUrl.startsWith("https://"))
            assertTrue(entry.verifiedOn.matches(Regex("\\d{4}-\\d{2}-\\d{2}")))
            assertEquals(MappingAction.CNAME, entry.action)
            assertEquals(entry.qname.lowercase(), entry.qname)
            assertEquals(entry.canonicalTarget.lowercase(), entry.canonicalTarget)
        }
        assertEquals(
            "no duplicate owner names",
            SafeSearchManifest.entries.size,
            SafeSearchManifest.entries.map { it.qname }.toSet().size,
        )
    }

    @Test
    fun ownerNamesAndTargetsAreEncodableWireNames() {
        for (name in SafeSearchManifest.entries.flatMap { listOf(it.qname, it.canonicalTarget) }) {
            assertTrue(name, name.length <= 253)
            for (label in name.split('.')) {
                assertTrue("$name label length", label.isNotEmpty() && label.length <= 63)
                assertTrue("$name ASCII only", label.all { it.code <= 0x7F })
            }
        }
    }
}
