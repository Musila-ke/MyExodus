package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity
import androidx.room3.PrimaryKey

/**
 * Protection-status sharing consent and the 18+ gate (plan AR-02, FR-17, §4.2). Singleton row
 * id=0. The age confirmation is stored once and gates every sensitive-category sharing flag;
 * protecting/blocking locally never requires it.
 */
@Entity(tableName = "protection_sharing_preference")
data class ProtectionSharingPreference(
    @PrimaryKey @ColumnInfo(name = "id") val id: Int = 0,
    @ColumnInfo(name = "enabled") val enabled: Boolean = false,
    @ColumnInfo(name = "age_verified") val ageVerified: Boolean = false,
    @ColumnInfo(name = "consent_version") val consentVersion: Int = 0,
    @ColumnInfo(name = "updated_at") val updatedAt: Long = 0L,
)
