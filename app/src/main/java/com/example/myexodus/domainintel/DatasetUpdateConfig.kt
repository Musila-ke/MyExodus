package com.example.myexodus.domainintel

import com.example.myexodus.BuildConfig
import com.example.myexodus.update.UpdateConfig

/**
 * Plan §8.9/DR-07: the signed dataset channel. Metadata lives beside the app-update policy in
 * the releases-only repository (four small JSON assets on the latest release); the snapshot
 * itself is a version-pinned immutable asset on `dataset-v<sequence>`. Nothing here is
 * server-supplied or BuildConfig-overridable — the root keys are pinned in the APK.
 */
internal object DatasetUpdateConfig {

    /** Same public releases-only repository as the app-update channel (plan §8.2). */
    val releaseRepository: String = BuildConfig.UPDATE_RELEASE_REPOSITORY.trim().trim('/')

    val configured: Boolean
        get() = releaseRepository.isNotBlank() && ROOT_PUBLIC_KEY_1_BASE64.isNotBlank() &&
            ROOT_PUBLIC_KEY_2_BASE64.isNotBlank()

    const val ENVELOPE_FORMAT = "myexodus-dataset-metadata-v1"
    const val ROOT_ASSET = "domain_intelligence/dataset-root.json"
    const val ROOT_VERSION = 1L

    /** Latest-release asset names, one per TUF-style role. */
    const val ASSET_ROOT = "dataset-root.json"
    const val ASSET_TIMESTAMP = "dataset-timestamp.json"
    const val ASSET_SNAPSHOT = "dataset-snapshot.json"
    const val ASSET_TARGETS = "dataset-targets.json"

    /**
     * Pinned root role trust anchor (SPKI DER, base64). Two keys, threshold 2: a root change
     * must carry both signatures. The private halves live offline at
     * `~/.myexodus-dataset-key/root{1,2}.pem` and never enter the repo; key compromise of the
     * release role is contained by a new root-authorized delegation, while root-key compromise
     * requires an application update that ships a new trust anchor (documented boundary).
     */
    const val ROOT_PUBLIC_KEY_1_BASE64 =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEgcBr/Fbb7tQiKWUtH/KOjAklxvzYJUVtxvHVKTFsvPtRCkQp0BEQ8SEWgMYwBxFQrSiFxO1YwtheDWtHpdhD8Q=="
    const val ROOT_PUBLIC_KEY_2_BASE64 =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEgSPwW2fG2dAX3AW9Cq2sHLJBDNZUUa/ANqqQshKjIGEpfcfx5WSwTMrgZH4t3VOCyaXWOKBdcfVSzaN2XGEDjw=="

    fun manifestUrl(asset: String): String =
        "https://github.com/$releaseRepository/releases/latest/download/$asset"

    fun datasetUrl(sequence: Long, fileName: String): String =
        "https://github.com/$releaseRepository/releases/download/dataset-v$sequence/$fileName.gz"

    fun allowedRedirectHost(host: String): Boolean = UpdateConfig.allowedRedirectHost(host)

    // §8.9 metadata bounds: the envelopes are tiny signed JSON, never archives.
    const val MAX_ENVELOPE_BYTES = 32 * 1024
    const val MAX_PAYLOAD_BYTES = 16 * 1024
    const val MAX_SIGNATURE_BYTES = 512

    // DR-06 artifact limits, enforced before any activation.
    const val MAX_COMPRESSED_BYTES = 128L * 1024 * 1024
    const val MAX_UNCOMPRESSED_BYTES = 256L * 1024 * 1024
    const val MAX_DECOMPRESSION_RATIO = 20L
    const val MAX_ROWS = 3_000_000L
    const val MAX_CATEGORIES = 256
    const val STORAGE_MARGIN_BYTES = 64L * 1024 * 1024

    /** Dataset schema the client understands; an unknown value is never activated. */
    const val SUPPORTED_DATASET_SCHEMA = 1

    // §8.9: one check per 24 h; failures back off exponentially with jitter. §4.9: a
    // metadata-expired chain keeps enforcing its last-known-good snapshot as STALE.
    const val CHECK_INTERVAL_MS = 24L * 60 * 60 * 1000
    const val RETRY_BASE_MS = 6L * 60 * 60 * 1000
    const val RETRY_MAX_MS = 72L * 60 * 60 * 1000
    const val RETRY_JITTER_MS = 60L * 60 * 1000
    const val CLOCK_BACKWARD_TOLERANCE_MS = 5L * 60 * 1000
    const val PLANNED_EXPIRY_MAX_MS = 100L * 365 * 24 * 60 * 60 * 1000

    const val CONNECT_TIMEOUT_MS = 10_000
    const val READ_TIMEOUT_MS = 20_000
    const val OVERALL_METADATA_TIMEOUT_MS = 60_000L
    const val OVERALL_DOWNLOAD_TIMEOUT_MS = 10L * 60 * 1000
    const val MAX_REDIRECTS = 5
}
