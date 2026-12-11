package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity

/**
 * One immutable aggregate per device installation, category and closed UTC day (plan §4.10,
 * AR-05). Holds category id + count + date + versions only — never a hostname, URL, IP, SNI or
 * domain HMAC (AR-07). [uploadState] vocabulary: OPEN, CLOSED, UPLOADED, EXPIRED.
 */
@Entity(
    tableName = "device_daily_category_event",
    primaryKeys = ["device_installation_id", "category_id", "utc_date"],
)
data class DeviceDailyCategoryEvent(
    @ColumnInfo(name = "device_installation_id") val deviceInstallationId: String,
    @ColumnInfo(name = "category_id") val categoryId: Int,
    @ColumnInfo(name = "utc_date") val utcDate: String,
    @ColumnInfo(name = "taxonomy_version") val taxonomyVersion: Int,
    @ColumnInfo(name = "blocked_count") val blockedCount: Long,
    @ColumnInfo(name = "first_observed_at") val firstObservedAt: Long,
    @ColumnInfo(name = "last_observed_at") val lastObservedAt: Long,
    @ColumnInfo(name = "policy_generation") val policyGeneration: Long,
    @ColumnInfo(name = "dataset_sequence") val datasetSequence: Long,
    @ColumnInfo(name = "app_version") val appVersion: String,
    @ColumnInfo(name = "schema_version") val schemaVersion: Int,
    @ColumnInfo(name = "upload_state") val uploadState: String,
    @ColumnInfo(name = "submitted_at") val submittedAt: Long?,
)
