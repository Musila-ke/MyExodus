package com.example.myexodus.domainintel

import android.os.SystemClock
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.GZIPInputStream

/**
 * Bounded HTTPS transport for the signed dataset channel (plan §8.9/§10.1): allowlisted
 * github.com redirects only, no user-info/query/fragment, per-response byte caps, an overall
 * deadline, and streaming SHA-256 verification of both the compressed artifact and the
 * decompressed SQLite file. Anything off-spec is a closed failure code, never a partial file
 * that could be mistaken for a candidate.
 */
internal class DatasetDownloader(
    /** Connection factory; a test seam for the offline case (a platform connection whose
     *  response code throws the DNS/connect failure — the 2026-12-15 FATAL, ADR #345). */
    private val openConnection: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
) {

    sealed class Result {
        data class Envelope(val json: String, val serverDateUtc: Long?) : Result()
        data class Artifact(val dbFile: File) : Result()
        data class Failure(val code: String) : Result()
    }

    fun fetchEnvelope(url: String, deadlineElapsedMs: Long): Result {
        val conn = open(url, deadlineElapsedMs) ?: return Result.Failure("metadata_unreachable")
        return try {
            val declared = conn.contentLengthLong
            if (declared > DatasetUpdateConfig.MAX_ENVELOPE_BYTES) {
                return Result.Failure("metadata_oversized")
            }
            val buffer = java.io.ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val chunk = ByteArray(4096)
                while (true) {
                    if (SystemClock.elapsedRealtime() > deadlineElapsedMs) {
                        return Result.Failure("metadata_timeout")
                    }
                    val n = input.read(chunk)
                    if (n < 0) break
                    if (buffer.size() + n > DatasetUpdateConfig.MAX_ENVELOPE_BYTES) {
                        return Result.Failure("metadata_oversized")
                    }
                    buffer.write(chunk, 0, n)
                }
            }
            val date = conn.getHeaderFieldDate("Date", 0L).takeIf { it > 0 }
            Result.Envelope(buffer.toString(Charsets.UTF_8.name()), date)
        } catch (e: Exception) {
            Result.Failure("metadata_unreachable")
        } finally {
            conn.disconnect()
        }
    }

    /**
     * Streams the pinned `.gz` asset to a unique staging file inside [dir], verifying the
     * declared compressed length and hash, then decompresses under the DR-06 caps into a
     * second staging path with the declared uncompressed length and hash. The caller owns and
     * must delete both files in every outcome.
     */
    fun downloadArtifact(
        target: DatasetMetadata.DatasetTarget,
        dir: File,
        deadlineElapsedMs: Long,
    ): Result {
        val staging = File(dir, "staging").apply { mkdirs() }
        val compressed = File(staging, "${target.fileName}.${UUID.randomUUID()}.tmp.gz")
        val db = File(staging, "${target.fileName}.${UUID.randomUUID()}.tmp")
        try {
            if (!copyStreaming(target.url, compressed, target.compressedSizeBytes,
                    DatasetUpdateConfig.MAX_COMPRESSED_BYTES, deadlineElapsedMs)
            ) {
                return Result.Failure("artifact_download_failed")
            }
            if (compressed.length() != target.compressedSizeBytes ||
                sha256(compressed) != target.compressedSha256
            ) {
                return Result.Failure("artifact_hash_mismatch")
            }
            if (!inflate(compressed, db, target, deadlineElapsedMs)) {
                return Result.Failure("artifact_extract_failed")
            }
            if (db.length() != target.sizeBytes || sha256(db) != target.sha256) {
                return Result.Failure("artifact_hash_mismatch")
            }
            return Result.Artifact(db)
        } finally {
            compressed.delete()
        }
    }

    private fun copyStreaming(
        url: String,
        destination: File,
        declaredBytes: Long,
        capBytes: Long,
        deadlineElapsedMs: Long,
    ): Boolean {
        val conn = open(url, deadlineElapsedMs) ?: return false
        return try {
            if (conn.contentLengthLong > capBytes) return false
            val digest = MessageDigest.getInstance("SHA-256")
            var written = 0L
            FileOutputStream(destination).use { out ->
                conn.inputStream.use { input ->
                    val chunk = ByteArray(64 * 1024)
                    while (true) {
                        if (SystemClock.elapsedRealtime() > deadlineElapsedMs) return false
                        val n = input.read(chunk)
                        if (n < 0) break
                        written += n
                        if (written > declaredBytes || written > capBytes) return false
                        digest.update(chunk, 0, n)
                        out.write(chunk, 0, n)
                    }
                }
                out.flush()
                out.fd.sync()
            }
            written == declaredBytes
        } catch (e: Exception) {
            false
        } finally {
            conn.disconnect()
        }
    }

    private fun inflate(
        compressed: File,
        destination: File,
        target: DatasetMetadata.DatasetTarget,
        deadlineElapsedMs: Long,
    ): Boolean {
        return try {
            var written = 0L
            FileOutputStream(destination).use { out ->
                GZIPInputStream(compressed.inputStream(), 64 * 1024).use { input ->
                    val chunk = ByteArray(64 * 1024)
                    while (true) {
                        if (SystemClock.elapsedRealtime() > deadlineElapsedMs) return false
                        val n = input.read(chunk)
                        if (n < 0) break
                        written += n
                        if (written > target.sizeBytes ||
                            written > DatasetUpdateConfig.MAX_UNCOMPRESSED_BYTES ||
                            written > target.compressedSizeBytes * DatasetUpdateConfig.MAX_DECOMPRESSION_RATIO
                        ) {
                            return false
                        }
                        out.write(chunk, 0, n)
                    }
                }
                out.flush()
                out.fd.sync()
            }
            written == target.sizeBytes
        } catch (e: Exception) {
            false
        }
    }

    /**
     * The initial URL must be our constructed github.com release path with no query. GitHub
     * redirects release assets to signed `release-assets.githubusercontent.com` URLs whose
     * query is load-bearing (and short-lived), so redirect hops forbid user-info and
     * fragments but must allow the signed query.
     */
    internal fun hopAllowed(current: URI, hops: Int): Boolean {
        if (!current.scheme.equals("https", ignoreCase = true)) return false
        val host = current.rawAuthority ?: return false
        if (current.userInfo != null || current.fragment != null) return false
        return if (hops == 0) {
            host.equals("github.com", ignoreCase = true) && current.query == null
        } else {
            DatasetUpdateConfig.allowedRedirectHost(host)
        }
    }

    /**
     * Opens an allowlisted response with manual redirect handling. The initial URL is the
     * pinned github.com release path; every hop must stay on the update channel's hosts.
     */
    private fun open(url: String, deadlineElapsedMs: Long): HttpURLConnection? {
        var current = try {
            URI(url)
        } catch (e: Exception) {
            return null
        }
        var hops = 0
        while (hops <= DatasetUpdateConfig.MAX_REDIRECTS) {
            if (!hopAllowed(current, hops)) return null
            val conn = try {
                openConnection(URL(current.toString()))
            } catch (e: Exception) {
                return null
            }
            conn.connectTimeout = DatasetUpdateConfig.CONNECT_TIMEOUT_MS
            conn.readTimeout = DatasetUpdateConfig.READ_TIMEOUT_MS
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("Accept-Encoding", "identity")
            // responseCode is the first call that connects: DNS, TLS and socket failures all
            // throw here (UnknownHostException etc.) — offline checks are a closed failure
            // code, never a process crash (the 2026-12-15 FATAL, ADR #345).
            val code = try {
                conn.responseCode
            } catch (e: Exception) {
                conn.disconnect()
                return null
            }
            when (code) {
                200 -> return conn
                in 300..399 -> {
                    val location = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (location.isNullOrBlank()) return null
                    current = try {
                        current.resolve(location)
                    } catch (e: Exception) {
                        return null
                    }
                    hops++
                }
                else -> {
                    conn.disconnect()
                    return null
                }
            }
            if (SystemClock.elapsedRealtime() > deadlineElapsedMs) return null
        }
        return null
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    companion object {
        fun metadataDeadline(): Long =
            SystemClock.elapsedRealtime() + DatasetUpdateConfig.OVERALL_METADATA_TIMEOUT_MS

        fun downloadDeadline(): Long =
            SystemClock.elapsedRealtime() + DatasetUpdateConfig.OVERALL_DOWNLOAD_TIMEOUT_MS
    }
}
