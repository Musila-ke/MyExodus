package com.example.myexodus.domainintel

import java.io.File
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Runs the same corpus as tools/domain-dataset/verify-vectors.mjs (plan §12.2). The corpus file
 * is app/src/main/assets/domain_intelligence/uts46_golden_vectors.json; Gradle's test working
 * directory is the app module, so it is read from disk rather than through the asset manager.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DomainNormalizerTest {

    private fun vectors(): JSONArray =
        JSONArray(File("src/main/assets/domain_intelligence/uts46_golden_vectors.json").readText())

    @Test
    fun sharedGoldenVectors_matchTheCompilerProfile() {
        val array = vectors()
        var checked = 0
        for (i in 0 until array.length()) {
            val entry = array.getJSONObject(i)
            val input = entry.getString("input")
            val expected = if (entry.isNull("expected")) null else entry.getString("expected")
            assertEquals("vector[$i] input=$input", expected, DomainNormalizer.normalize(input))
            checked++
        }
        assertEquals("corpus size changed unexpectedly", 38, checked)
    }

    @Test
    fun reversedSuffixCandidates_areNewestLabelFirstAndNeverTheTld() {
        assertEquals(
            listOf("com.example.b.a", "com.example.b", "com.example"),
            DomainNormalizer.reversedSuffixCandidates("a.b.example.com"),
        )
        assertEquals(emptyList<String>(), DomainNormalizer.reversedSuffixCandidates("com"))
        assertEquals(listOf("com.example"), DomainNormalizer.reversedSuffixCandidates("example.com"))
    }

    /**
     * Android is deliberately stricter than WHATWG's domainToASCII for mixed-direction labels
     * (ICU applies UTS #46 Bidi; the Node half does not), so this case is not in the shared
     * corpus. Stricter is the safe direction: such a name is forwarded, never classified.
     * U+2603 is UTS #46 `valid` (only IDNA2008 disallows it), so the snowman form is accepted
     * by both halves — asserted so an ICU/library data change surfaces.
     */
    @Test
    fun androidProfile_rejectsBidiViolation_andKeepsUts46ValidSymbols() {
        assertNull(DomainNormalizer.normalize("aא.com"))
        assertEquals("xn--n3h.example", DomainNormalizer.normalize("☃.example"))
    }

    @Test
    fun idnHostname_roundTripsThroughItsALabel() {
        val ascii = DomainNormalizer.normalize("bücher.example")
        assertEquals("xn--bcher-kva.example", ascii)
        assertEquals(ascii, DomainNormalizer.normalize("xn--bcher-kva.example"))
    }
}
