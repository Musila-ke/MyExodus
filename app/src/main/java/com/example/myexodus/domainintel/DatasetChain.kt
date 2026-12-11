package com.example.myexodus.domainintel

/**
 * Pure binding rules for the signed dataset chain (plan §8.9, DR-07): every role document is
 * signature-verified against the root's delegated keys, versions may never move below the
 * persisted floors, no role may be expired at the trusted time, timestamp must bind the exact
 * snapshot payload bytes, snapshot must bind the exact targets payload bytes, and the targets
 * must match this app's dataset schema and minimum app version. Kept free of Android and
 * network so every rejection path is unit-testable.
 */
object DatasetChain {

    data class VersionFloors(
        val timestamp: Long = 0,
        val snapshot: Long = 0,
        val targets: Long = 0,
    )

    sealed class Outcome {
        data class Verified(
            val timestampVersion: Long,
            val snapshotVersion: Long,
            val targetsVersion: Long,
            val expiresAtUtc: Long,
            val targets: DatasetMetadata.TargetsMeta,
        ) : Outcome()

        /** Closed diagnostic code; details never carry payload content. */
        data class Rejected(val code: String) : Outcome()
    }

    fun verify(
        root: DatasetMetadata.TrustedRoot,
        timestampEnvelope: String,
        snapshotEnvelope: String,
        targetsEnvelope: String,
        repository: String,
        floors: VersionFloors,
        nowUtc: Long,
        appVersionCode: Int,
    ): Outcome {
        val timestampRole = root.authorized(DatasetMetadata.ROLE_TIMESTAMP)
            ?: return Outcome.Rejected("root_role_missing")
        val snapshotRole = root.authorized(DatasetMetadata.ROLE_SNAPSHOT)
            ?: return Outcome.Rejected("root_role_missing")
        val targetsRole = root.authorized(DatasetMetadata.ROLE_TARGETS)
            ?: return Outcome.Rejected("root_role_missing")

        val timestamp = DatasetMetadata.verifyEnvelope(
            timestampEnvelope, timestampRole.first, timestampRole.second,
        ) ?: return Outcome.Rejected("metadata_unverifiable")
        val snapshot = DatasetMetadata.verifyEnvelope(
            snapshotEnvelope, snapshotRole.first, snapshotRole.second,
        ) ?: return Outcome.Rejected("metadata_unverifiable")
        val targets = DatasetMetadata.verifyEnvelope(
            targetsEnvelope, targetsRole.first, targetsRole.second,
        ) ?: return Outcome.Rejected("metadata_unverifiable")

        val timestampMeta = DatasetMetadata.parseTimestamp(timestamp.payload)
            ?: return Outcome.Rejected("metadata_malformed")
        val snapshotMeta = DatasetMetadata.parseSnapshot(snapshot.payload)
            ?: return Outcome.Rejected("metadata_malformed")
        val targetsMeta = DatasetMetadata.parseTargets(targets.payload, repository)
            ?: return Outcome.Rejected("metadata_malformed")

        if (nowUtc >= timestampMeta.expiresAtUtc || nowUtc >= snapshotMeta.expiresAtUtc ||
            nowUtc >= targetsMeta.expiresAtUtc
        ) {
            return Outcome.Rejected("metadata_expired")
        }
        if (timestampMeta.version < floors.timestamp || snapshotMeta.version < floors.snapshot ||
            targetsMeta.version < floors.targets
        ) {
            return Outcome.Rejected("metadata_rollback")
        }
        if (timestampMeta.snapshotVersion != snapshotMeta.version ||
            timestampMeta.snapshotSha256 != DatasetMetadata.sha256Hex(snapshot.payloadBytes)
        ) {
            return Outcome.Rejected("metadata_binding")
        }
        if (snapshotMeta.targetsVersion != targetsMeta.version ||
            snapshotMeta.targetsSha256 != DatasetMetadata.sha256Hex(targets.payloadBytes)
        ) {
            return Outcome.Rejected("metadata_binding")
        }
        if (targetsMeta.dataset.schemaVersion != DatasetUpdateConfig.SUPPORTED_DATASET_SCHEMA) {
            return Outcome.Rejected("unsupported_schema")
        }
        if (targetsMeta.dataset.minimumAppVersionCode > appVersionCode) {
            return Outcome.Rejected("app_update_required")
        }
        return Outcome.Verified(
            timestampVersion = timestampMeta.version,
            snapshotVersion = snapshotMeta.version,
            targetsVersion = targetsMeta.version,
            expiresAtUtc = minOf(
                timestampMeta.expiresAtUtc, snapshotMeta.expiresAtUtc, targetsMeta.expiresAtUtc,
            ),
            targets = targetsMeta,
        )
    }
}
