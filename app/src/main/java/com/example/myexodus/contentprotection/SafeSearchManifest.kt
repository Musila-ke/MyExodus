package com.example.myexodus.contentprotection

/**
 * Content-level plan §8.3 versioned v1 SafeSearch mapping manifest. Exact-QNAME lookup only:
 * no suffix matching, no wildcards. Documentation URLs verified on [entries]' `verifiedOn`
 * against the provider pages. Not wired to the resolver until Stage 0 passes.
 */

enum class MappingAction { CNAME }

data class SafeSearchMapping(
    val provider: String,
    val qname: String,
    val canonicalTarget: String,
    val action: MappingAction,
    val documentationUrl: String,
    val verifiedOn: String,
)

object SafeSearchManifest {

    const val SCHEMA_VERSION = 1

    private const val GOOGLE_SEARCH_DOC = "https://support.google.com/websearch/answer/186669"
    private const val BING_DOC = "https://support.microsoft.com/en-us/bing/blocking-explicit-content-with-safesearch"
    private const val DUCKDUCKGO_DOC = "https://duckduckgo.com/duckduckgo-help-pages/features/safe-search/"
    private const val YOUTUBE_DOC =
        "https://knowledge.workspace.google.com/admin/youtube/control-youtube-content-available-to-users"
    private const val VERIFIED_ON = "2026-12-18"

    /** Google country/region list is explicit and versioned; the full list awaits OQ #15. */
    val entries: List<SafeSearchMapping> = listOf(
        SafeSearchMapping("google_search", "www.google.com", "forcesafesearch.google.com", MappingAction.CNAME, GOOGLE_SEARCH_DOC, VERIFIED_ON),
        SafeSearchMapping("google_search", "www.google.co.ke", "forcesafesearch.google.com", MappingAction.CNAME, GOOGLE_SEARCH_DOC, VERIFIED_ON),
        SafeSearchMapping("bing_search", "www.bing.com", "strict.bing.com", MappingAction.CNAME, BING_DOC, VERIFIED_ON),
        SafeSearchMapping("edge_sidebar", "edgeservices.bing.com", "strict.bing.com", MappingAction.CNAME, BING_DOC, VERIFIED_ON),
        SafeSearchMapping("duckduckgo", "duckduckgo.com", "safe.duckduckgo.com", MappingAction.CNAME, DUCKDUCKGO_DOC, VERIFIED_ON),
        SafeSearchMapping("youtube_strict", "www.youtube.com", "restrict.youtube.com", MappingAction.CNAME, YOUTUBE_DOC, VERIFIED_ON),
        SafeSearchMapping("youtube_strict", "m.youtube.com", "restrict.youtube.com", MappingAction.CNAME, YOUTUBE_DOC, VERIFIED_ON),
        SafeSearchMapping("youtube_strict", "youtubei.googleapis.com", "restrict.youtube.com", MappingAction.CNAME, YOUTUBE_DOC, VERIFIED_ON),
        SafeSearchMapping("youtube_strict", "youtube.googleapis.com", "restrict.youtube.com", MappingAction.CNAME, YOUTUBE_DOC, VERIFIED_ON),
        SafeSearchMapping("youtube_strict", "www.youtube-nocookie.com", "restrict.youtube.com", MappingAction.CNAME, YOUTUBE_DOC, VERIFIED_ON),
    )

    /** Names the provider docs say must never be CNAMEd (YouTube's explicit exclusion list). */
    val excludedNames: List<String> = listOf(
        "youtube.com", "s.ytimg.com", "youtu.be", "googleapis.com", "youtubeeducation.com",
    )

    private val byQname: Map<String, SafeSearchMapping> = entries.associateBy { it.qname }

    /** Exact owner-name match (DNS case-insensitive, optional trailing dot); null otherwise. */
    fun lookup(qname: String): SafeSearchMapping? = byQname[qname.trimEnd('.').lowercase()]
}
