package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity
import androidx.room3.PrimaryKey

/**
 * Append-only consent audit (plan §4.2 "audit record for consent changes"). Holds no domains,
 * URLs or counts: category id, action vocabulary, consent version, timestamp.
 */
@Entity(tableName = "domain_intel_consent_audit")
data class DomainIntelConsentAudit(
    @PrimaryKey(autoGenerate = true) @ColumnInfo(name = "id") val id: Long = 0,
    @ColumnInfo(name = "category_id") val categoryId: Int?,
    @ColumnInfo(name = "action") val action: String,
    @ColumnInfo(name = "consent_version") val consentVersion: Int,
    @ColumnInfo(name = "at_utc") val atUtc: Long,
)
