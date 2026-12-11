package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity
import androidx.room3.PrimaryKey

/**
 * The committed dataset pointer + anti-rollback high-water mark, one row id=0 (plan §8.10).
 * Pointer and high-water are written in one transaction; the file named here is immutable.
 * [metadataExpiresAtUtc] = 0 means no signed expiry (bundled fixture builds).
 * [stateMac] is the plan §4.8 Keystore MAC over the other fields; blank for rows committed
 * by the bundled installer (no signed chain to protect yet).
 */
@Entity(tableName = "domain_dataset_activation")
data class DomainDatasetActivation(
    @PrimaryKey @ColumnInfo(name = "id") val id: Int = 0,
    @ColumnInfo(name = "active_file_name") val activeFileName: String,
    @ColumnInfo(name = "active_sequence") val activeSequence: Long,
    @ColumnInfo(name = "active_hash") val activeHash: String,
    @ColumnInfo(name = "schema_version") val schemaVersion: Int,
    @ColumnInfo(name = "highest_accepted_sequence") val highestAcceptedSequence: Long,
    @ColumnInfo(name = "activated_at_utc") val activatedAtUtc: Long,
    @ColumnInfo(name = "metadata_expires_at_utc") val metadataExpiresAtUtc: Long,
    @ColumnInfo(name = "taxonomy_version") val taxonomyVersion: Int,
    @ColumnInfo(name = "state_mac") val stateMac: String = "",
)
