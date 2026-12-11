package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity
import androidx.room3.PrimaryKey

/**
 * Per-category explicit opt-in (plan FR-04, AR-01). Blocking and partner sharing are
 * independent flags: enabling a category never shares anything, and sharing never blocks.
 * Only rows with [globalCategoryBlockEnabled] participate in DNS classification. A row is
 * written only when the user acts; the absence of a row is "not enabled, not shared".
 */
@Entity(tableName = "global_category_preference")
data class GlobalCategoryPreference(
    @PrimaryKey @ColumnInfo(name = "category_id") val categoryId: Int,
    @ColumnInfo(name = "taxonomy_version") val taxonomyVersion: Int,
    @ColumnInfo(name = "global_category_block_enabled") val globalCategoryBlockEnabled: Boolean,
    @ColumnInfo(name = "share_with_partner") val shareWithPartner: Boolean,
    @ColumnInfo(name = "consent_version") val consentVersion: Int,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
)
