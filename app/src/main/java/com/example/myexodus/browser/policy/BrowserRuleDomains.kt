package com.example.myexodus.browser.policy

import com.example.myexodus.blocking.UrlPattern

/**
 * The domain form the browser extension's DNR compiler accepts (`ruleCompiler.ts` validateDomain:
 * lowercase ASCII labels in `[a-z0-9-]`, 2+ labels, not all numeric, at most 253 chars). One
 * domain the compiler rejects makes the extension discard the WHOLE policy (owner report
 * 2026-12-30: the phone saved `Instagram.com` verbatim → policy_invalid → compile_failed → no
 * ack), so the editors normalize at save and the projection only emits what passes here.
 */
object BrowserRuleDomains {

    private val LABEL = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
    private val NUMERIC = Regex("^[0-9]+$")
    private const val MAX_DOMAIN_LENGTH = 253

    /** The bare-host contract the extension compiler and server enforce (no scheme, port or
     *  path). Used for hosts arriving in push wakes (site-blocked alerts, #220). */
    fun isValidHost(host: String): Boolean = validated(host) != null

    /**
     * The lowercase punycode domain a website-rule target stands for, or null when the target
     * pins a scheme, port or path (DNR requestDomains cannot express those — the same line the
     * DNS blocklist draws) or the host is not a valid domain.
     */
    fun domainOfTarget(rawTarget: String): String? {
        val structure = UrlPattern.parseStructure(rawTarget) ?: return null
        if (structure.scheme != null || structure.port != null || structure.pathPrefix != null) return null
        return validated(structure.hostAscii)
    }

    /**
     * The website-rule target as stored: the host lowercased (punycode for IDN), the typed
     * scheme, port and path kept in the canonical form [UrlPattern.parseStructure] matches.
     * Null when the target is unparseable or its host is not a valid domain.
     */
    fun normalizedTarget(rawTarget: String): String? {
        val structure = UrlPattern.parseStructure(rawTarget) ?: return null
        if (validated(structure.hostAscii) == null) return null
        val out = StringBuilder()
        if (structure.scheme != null) out.append(structure.scheme).append("://")
        out.append(structure.hostAscii)
        if (structure.port != null) out.append(':').append(structure.port)
        if (structure.pathPrefix != null) out.append(structure.pathPrefix)
        return out.toString()
    }

    private fun validated(host: String): String? {
        if (host.isEmpty() || host.length > MAX_DOMAIN_LENGTH) return null
        val labels = host.split('.')
        if (labels.size < 2) return null
        if (labels.any { !LABEL.matches(it) }) return null
        if (labels.all { NUMERIC.matches(it) }) return null
        return host
    }
}
