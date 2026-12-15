package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity

/**
 * One distinct blocked website (eTLD+1) per device, category and UTC day — the dedupe ledger
 * behind the v2 blocked-website count (owner directive 2026-12-15: reports count websites
 * attempted, not raw DNS requests). [siteHash] is SHA-256 of the registrable domain: local
 * only, never uploaded (AR-07), pruned with the 30-day event sweep. This is a deliberate
 * deviation from plan §4.10's "do not persist domain HMACs" — without a per-day distinct-set
 * the server cannot tell 518 requests from 5 websites.
 */
@Entity(
    tableName = "device_daily_category_site",
    primaryKeys = ["device_installation_id", "category_id", "utc_date", "site_hash"],
)
data class DeviceDailyCategorySite(
    @ColumnInfo(name = "device_installation_id") val deviceInstallationId: String,
    @ColumnInfo(name = "category_id") val categoryId: Int,
    @ColumnInfo(name = "utc_date") val utcDate: String,
    @ColumnInfo(name = "site_hash") val siteHash: String,
    @ColumnInfo(name = "first_observed_at") val firstObservedAt: Long,
)
