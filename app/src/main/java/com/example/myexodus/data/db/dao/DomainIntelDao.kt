package com.example.myexodus.data.db.dao

import androidx.room3.Dao
import androidx.room3.Insert
import androidx.room3.OnConflictStrategy
import androidx.room3.Query
import androidx.room3.Transaction
import com.example.myexodus.data.db.entity.DeviceDailyCategoryEvent
import com.example.myexodus.data.db.entity.DeviceDailyCategorySite
import com.example.myexodus.data.db.entity.DomainDatasetActivation
import com.example.myexodus.data.db.entity.DomainIntelConsentAudit
import com.example.myexodus.data.db.entity.GlobalCategoryPreference
import com.example.myexodus.data.db.entity.ProtectionSharingPreference

/**
 * Domain-intelligence consent, daily aggregates and the dataset pointer (plan §4.2, §4.10,
 * §8.10). Every write here is small and transactional; all calls run off the DNS threads on
 * the runtime's bounded database executor.
 */
@Dao
abstract class DomainIntelDao {

    // ---- category preferences + consent audit ----

    @Query("SELECT * FROM global_category_preference")
    abstract suspend fun preferences(): List<GlobalCategoryPreference>

    @Query("SELECT * FROM global_category_preference WHERE category_id = :categoryId")
    abstract suspend fun preference(categoryId: Int): GlobalCategoryPreference?

    @Query(
        "INSERT INTO global_category_preference " +
            "(category_id, taxonomy_version, global_category_block_enabled, share_with_partner, consent_version, updated_at) " +
            "VALUES (:categoryId, :taxonomyVersion, :enabled, 0, :consentVersion, :now) " +
            "ON CONFLICT(category_id) DO UPDATE SET " +
            "global_category_block_enabled = :enabled, taxonomy_version = :taxonomyVersion, " +
            "consent_version = :consentVersion, updated_at = :now",
    )
    protected abstract suspend fun upsertBlockFlag(
        categoryId: Int,
        taxonomyVersion: Int,
        enabled: Boolean,
        consentVersion: Int,
        now: Long,
    )

    @Query(
        "UPDATE global_category_preference SET share_with_partner = :share, " +
            "consent_version = :consentVersion, updated_at = :now WHERE category_id = :categoryId",
    )
    protected abstract suspend fun updateShareFlag(
        categoryId: Int,
        share: Boolean,
        consentVersion: Int,
        now: Long,
    )

    @Insert
    protected abstract suspend fun insertAudit(audit: DomainIntelConsentAudit)

    /** Explicit opt-in/opt-out for global blocking; never touches the sharing flag. */
    @Transaction
    open suspend fun setCategoryBlockEnabled(
        categoryId: Int,
        taxonomyVersion: Int,
        enabled: Boolean,
        consentVersion: Int,
        now: Long,
    ) {
        upsertBlockFlag(categoryId, taxonomyVersion, enabled, consentVersion, now)
        insertAudit(
            DomainIntelConsentAudit(
                categoryId = categoryId,
                action = if (enabled) ACTION_CATEGORY_BLOCK_ON else ACTION_CATEGORY_BLOCK_OFF,
                consentVersion = consentVersion,
                atUtc = now,
            ),
        )
    }

    /** Sharing requires an existing row; the UI only offers it after local opt-in. */
    @Transaction
    open suspend fun setCategorySharing(
        categoryId: Int,
        share: Boolean,
        consentVersion: Int,
        now: Long,
    ) {
        updateShareFlag(categoryId, share, consentVersion, now)
        insertAudit(
            DomainIntelConsentAudit(
                categoryId = categoryId,
                action = if (share) ACTION_CATEGORY_SHARE_ON else ACTION_CATEGORY_SHARE_OFF,
                consentVersion = consentVersion,
                atUtc = now,
            ),
        )
    }

    // ---- protection-status sharing + age gate ----

    @Query("SELECT * FROM protection_sharing_preference WHERE id = 0")
    abstract suspend fun protectionSharing(): ProtectionSharingPreference?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    protected abstract suspend fun upsertProtectionSharing(pref: ProtectionSharingPreference)

    @Insert
    protected abstract suspend fun insertProtectionAudit(audit: DomainIntelConsentAudit)

    @Transaction
    open suspend fun setProtectionSharing(enabled: Boolean, consentVersion: Int, now: Long) {
        val current = protectionSharing()
        upsertProtectionSharing(
            ProtectionSharingPreference(
                enabled = enabled,
                ageVerified = current?.ageVerified ?: false,
                consentVersion = consentVersion,
                updatedAt = now,
            ),
        )
        insertProtectionAudit(
            DomainIntelConsentAudit(
                categoryId = null,
                action = if (enabled) ACTION_PROTECTION_SHARE_ON else ACTION_PROTECTION_SHARE_OFF,
                consentVersion = consentVersion,
                atUtc = now,
            ),
        )
    }

    /** The 18+ confirmation required before any sensitive-category sharing (plan AR-02). */
    @Transaction
    open suspend fun setAgeVerified(verified: Boolean, consentVersion: Int, now: Long) {
        val current = protectionSharing()
        upsertProtectionSharing(
            ProtectionSharingPreference(
                enabled = current?.enabled ?: false,
                ageVerified = verified,
                consentVersion = consentVersion,
                updatedAt = now,
            ),
        )
        insertProtectionAudit(
            DomainIntelConsentAudit(
                categoryId = null,
                action = if (verified) ACTION_AGE_VERIFIED else ACTION_AGE_REVOKED,
                consentVersion = consentVersion,
                atUtc = now,
            ),
        )
    }

    // ---- immutable daily aggregates ----

    /** Transactional increment of the open UTC-day row; a closed row is never mutated. */
    @Query(
        "INSERT INTO device_daily_category_event " +
            "(device_installation_id, category_id, utc_date, taxonomy_version, blocked_count, " +
            "first_observed_at, last_observed_at, policy_generation, dataset_sequence, app_version, " +
            "schema_version, upload_state, submitted_at) " +
            "VALUES (:installationId, :categoryId, :utcDate, :taxonomyVersion, 1, :now, :now, " +
            ":policyGeneration, :datasetSequence, :appVersion, :schemaVersion, 'OPEN', NULL) " +
            "ON CONFLICT(device_installation_id, category_id, utc_date) DO UPDATE SET " +
            "blocked_count = device_daily_category_event.blocked_count + 1, " +
            "last_observed_at = :now " +
            "WHERE device_daily_category_event.upload_state = 'OPEN'",
    )
    abstract suspend fun incrementDaily(
        installationId: String,
        categoryId: Int,
        utcDate: String,
        taxonomyVersion: Int,
        now: Long,
        policyGeneration: Long,
        datasetSequence: Long,
        appVersion: String,
        schemaVersion: Int,
    )

    /** Closes every earlier open day; the row becomes immutable from here on. */
    @Query(
        "UPDATE device_daily_category_event SET upload_state = 'CLOSED' " +
            "WHERE utc_date < :todayUtc AND upload_state = 'OPEN'",
    )
    abstract suspend fun closeDaysBefore(todayUtc: String)

    /** Plan §6.4: only immutable closed rows of currently shared categories are uploaded,
     *  oldest first, in bounded batches. Unshared rows would be refused NOT_SHARED and, sitting
     *  at the head of an oldest-first queue, would starve newer shared rows indefinitely. */
    @Query(
        "SELECT * FROM device_daily_category_event WHERE upload_state = 'CLOSED' " +
            "AND device_installation_id = :installationId AND category_id IN (:categoryIds) " +
            "ORDER BY utc_date ASC, category_id ASC LIMIT :limit",
    )
    abstract suspend fun closedEventsForUpload(
        installationId: String,
        categoryIds: List<Int>,
        limit: Int,
    ): List<DeviceDailyCategoryEvent>

    @Query(
        "UPDATE device_daily_category_event SET upload_state = 'UPLOADED', submitted_at = :at " +
            "WHERE device_installation_id = :installationId AND category_id = :categoryId " +
            "AND utc_date = :utcDate AND upload_state = 'CLOSED'",
    )
    abstract suspend fun markUploaded(installationId: String, categoryId: Int, utcDate: String, at: Long)

    /** Past the 30-day server window the row can never land; it expires instead of retrying. */
    @Query(
        "UPDATE device_daily_category_event SET upload_state = 'EXPIRED' " +
            "WHERE device_installation_id = :installationId AND category_id = :categoryId " +
            "AND utc_date = :utcDate AND upload_state = 'CLOSED'",
    )
    abstract suspend fun markExpired(installationId: String, categoryId: Int, utcDate: String)

    @Query("SELECT * FROM device_daily_category_event ORDER BY utc_date DESC, category_id")
    abstract suspend fun allEvents(): List<DeviceDailyCategoryEvent>

    @Query("SELECT * FROM device_daily_category_event WHERE utc_date = :utcDate")
    abstract suspend fun eventsForDay(utcDate: String): List<DeviceDailyCategoryEvent>

    @Query(
        "DELETE FROM device_daily_category_event " +
            "WHERE upload_state IN ('CLOSED', 'UPLOADED', 'EXPIRED') AND utc_date < :cutoffUtc",
    )
    abstract suspend fun deleteUploadedOrExpiredBefore(cutoffUtc: String)

    /** §4.10: how many uploadable-but-unsent rows the 30-day sweep is about to lose (count
     *  only). Rows of never-shared categories are excluded: they were never meant to upload,
     *  so their expiry is not a lost upload. */
    @Query(
        "SELECT COUNT(*) FROM device_daily_category_event " +
            "WHERE upload_state = 'CLOSED' AND utc_date < :cutoffUtc " +
            "AND category_id IN (:categoryIds)",
    )
    abstract suspend fun countUnsentBefore(cutoffUtc: String, categoryIds: List<Int>): Int

    @Query("UPDATE device_daily_category_event SET upload_state = 'CLOSED' WHERE upload_state = 'OPEN' AND utc_date < :todayUtc")
    abstract suspend fun closeStaleOpenDays(todayUtc: String)

    // ---- distinct-site dedupe (schema v2) ----

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    protected abstract suspend fun insertSite(site: DeviceDailyCategorySite): Long

    @Query(
        "SELECT * FROM device_daily_category_event " +
            "WHERE device_installation_id = :installationId AND category_id = :categoryId " +
            "AND utc_date = :utcDate",
    )
    protected abstract suspend fun dailyEvent(
        installationId: String,
        categoryId: Int,
        utcDate: String,
    ): DeviceDailyCategoryEvent?

    @Query(
        "INSERT OR REPLACE INTO device_daily_category_event " +
            "(device_installation_id, category_id, utc_date, taxonomy_version, blocked_count, " +
            "first_observed_at, last_observed_at, policy_generation, dataset_sequence, app_version, " +
            "schema_version, upload_state, submitted_at) " +
            "VALUES (:installationId, :categoryId, :utcDate, :taxonomyVersion, 1, :now, :now, " +
            ":policyGeneration, :datasetSequence, :appVersion, :schemaVersion, 'OPEN', NULL)",
    )
    protected abstract suspend fun startWebsiteBasisDay(
        installationId: String,
        categoryId: Int,
        utcDate: String,
        taxonomyVersion: Int,
        now: Long,
        policyGeneration: Long,
        datasetSequence: Long,
        appVersion: String,
        schemaVersion: Int,
    )

    /**
     * Schema v2 (owner directive 2026-12-15): counts one distinct blocked website. Returns the
     * new day count, or null when this website was already counted today or the day is closed.
     * The first site of a day replaces an OPEN legacy schema-1 row — request counts and
     * website counts are different bases and are never summed.
     */
    @Transaction
    open suspend fun recordCategorySite(
        installationId: String,
        categoryId: Int,
        utcDate: String,
        siteHash: String,
        taxonomyVersion: Int,
        now: Long,
        policyGeneration: Long,
        datasetSequence: Long,
        appVersion: String,
        schemaVersion: Int,
    ): Long? {
        val existing = dailyEvent(installationId, categoryId, utcDate)
        if (existing != null && existing.uploadState != "OPEN") return null
        val inserted = insertSite(
            DeviceDailyCategorySite(
                deviceInstallationId = installationId,
                categoryId = categoryId,
                utcDate = utcDate,
                siteHash = siteHash,
                firstObservedAt = now,
            ),
        )
        if (inserted == -1L) return null
        if (existing == null || existing.schemaVersion < 2) {
            startWebsiteBasisDay(
                installationId, categoryId, utcDate, taxonomyVersion, now,
                policyGeneration, datasetSequence, appVersion, schemaVersion,
            )
            return 1L
        }
        incrementDaily(
            installationId, categoryId, utcDate, taxonomyVersion, now,
            policyGeneration, datasetSequence, appVersion, schemaVersion,
        )
        return existing.blockedCount + 1
    }

    @Query("DELETE FROM device_daily_category_site WHERE utc_date < :cutoffUtc")
    abstract suspend fun deleteCategorySitesBefore(cutoffUtc: String)

    @Query("SELECT * FROM device_daily_category_site")
    abstract suspend fun allSites(): List<DeviceDailyCategorySite>

    // ---- dataset pointer + anti-rollback ----

    @Query("SELECT * FROM domain_dataset_activation WHERE id = 0")
    abstract suspend fun activation(): DomainDatasetActivation?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    protected abstract suspend fun writeActivation(row: DomainDatasetActivation)

    /**
     * Plan §8.10: pointer and high-water in one transaction, and a lower sequence than the
     * stored high-water is refused. Re-publishing known-good content requires a higher sequence.
     * [stateMac] is the §4.8 Keystore MAC the caller computed over the committed values
     * (blank only for the bundled installer, which has no signed chain to protect yet).
     */
    @Transaction
    open suspend fun commitActivation(
        fileName: String,
        sequence: Long,
        hash: String,
        schemaVersion: Int,
        taxonomyVersion: Int,
        metadataExpiresAtUtc: Long,
        now: Long,
        stateMac: String = "",
    ): Boolean {
        val current = activation()
        val highWater = current?.highestAcceptedSequence ?: -1L
        if (sequence < highWater || sequence < 0) return false
        writeActivation(
            DomainDatasetActivation(
                activeFileName = fileName,
                activeSequence = sequence,
                activeHash = hash,
                schemaVersion = schemaVersion,
                highestAcceptedSequence = maxOf(sequence, highWater),
                activatedAtUtc = now,
                metadataExpiresAtUtc = metadataExpiresAtUtc,
                taxonomyVersion = taxonomyVersion,
                stateMac = stateMac,
            ),
        )
        return true
    }

    /** Refresh a successful signed check on the already-active sequence (§8.9 chain expiry). */
    @Query(
        "UPDATE domain_dataset_activation SET metadata_expires_at_utc = :expiresAtUtc, " +
            "state_mac = :stateMac WHERE id = 0",
    )
    abstract suspend fun updateActivationMetadata(expiresAtUtc: Long, stateMac: String): Int

    companion object {
        const val ACTION_CATEGORY_BLOCK_ON = "category_block_on"
        const val ACTION_CATEGORY_BLOCK_OFF = "category_block_off"
        const val ACTION_CATEGORY_SHARE_ON = "category_share_on"
        const val ACTION_CATEGORY_SHARE_OFF = "category_share_off"
        const val ACTION_PROTECTION_SHARE_ON = "protection_share_on"
        const val ACTION_PROTECTION_SHARE_OFF = "protection_share_off"
        const val ACTION_AGE_VERIFIED = "age_verified"
        const val ACTION_AGE_REVOKED = "age_revoked"
    }
}
