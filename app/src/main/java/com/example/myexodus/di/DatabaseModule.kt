package com.example.myexodus.di

import android.content.Context
import com.example.myexodus.accountability.sync.enqueuePartnerSyncNow
import com.example.myexodus.applock.AppLockCoordinator
import com.example.myexodus.applock.VaultDatabase
import com.example.myexodus.applock.VaultDekSource
import com.example.myexodus.applock.VaultStoreKeys
import com.example.myexodus.applock.crypto.VaultEnvelopeStore
import com.example.myexodus.applock.crypto.VaultKeyManager
import com.example.myexodus.blocking.RulesRepository
import com.example.myexodus.blocking.RulesSnapshotPublisher
import com.example.myexodus.browser.policy.enqueueBrowserPolicyPublishNow
import com.example.myexodus.domainintel.enqueueCategorySyncNow
import com.example.myexodus.data.db.ActivityLogKeyManager
import com.example.myexodus.data.db.ActivityLogStore
import com.example.myexodus.data.db.AndroidDatabaseKeyManager
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.DatabaseHealthStore
import com.example.myexodus.data.db.DatabaseKeyManager
import com.example.myexodus.data.db.DatabaseMigration
import com.example.myexodus.data.db.RecoveryManager
import com.example.myexodus.data.db.RulesStoreEncryption
import com.example.myexodus.data.db.RulesStoreKeyManager
import com.example.myexodus.data.db.SqlCipherVaultKeys
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.telemetry.ProductAnalytics
import dagger.Lazy
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object DatabaseModule {

    /** Key source for the pre-split combined database; consumed by [DatabaseMigration]. */
    @Provides @Singleton
    fun provideLegacyKeyManager(@ApplicationContext context: Context): DatabaseKeyManager =
        AndroidDatabaseKeyManager(context)

    @Provides @Singleton
    fun provideActivityLogKeyManager(@ApplicationContext context: Context): ActivityLogKeyManager =
        ActivityLogKeyManager(context)

    @Provides @Singleton
    fun provideHealthStore(): DatabaseHealthStore = DatabaseHealthStore()

    /** Key source for the rules store, encrypted at rest since the habit-streaks plan (§8 Step 1). */
    @Provides @Singleton
    fun provideRulesStoreKeyManager(@ApplicationContext context: Context): RulesStoreKeyManager =
        RulesStoreKeyManager(context)

    @Provides @Singleton
    fun provideRecoveryManager(
        @ApplicationContext context: Context,
        legacyKeyManager: DatabaseKeyManager,
        activityLogKeyManager: ActivityLogKeyManager,
        rulesStoreKeyManager: RulesStoreKeyManager,
        healthStore: DatabaseHealthStore,
    ): RecoveryManager =
        RecoveryManager(context, legacyKeyManager, activityLogKeyManager, rulesStoreKeyManager, healthStore)

    @Provides @Singleton
    fun provideRulesStoreEncryption(
        rulesStoreKeyManager: RulesStoreKeyManager,
        recoveryManager: RecoveryManager,
        vaultDekSource: VaultDekSource,
    ): RulesStoreEncryption = RulesStoreEncryption(
        rulesStoreKeyManager,
        recoveryManager,
        vaultDek = { vaultDekSource.dek(VaultDatabase.RULES) },
        vaultManaged = { vaultDekSource.isEnabled() },
    )

    @Provides @Singleton
    fun provideAppRulesStoreFactory(
        @ApplicationContext context: Context,
        recoveryManager: RecoveryManager,
        healthStore: DatabaseHealthStore,
        encryption: RulesStoreEncryption,
        appLock: Lazy<AppLockCoordinator>,
        vaultDekSource: VaultDekSource,
    ): AppRulesStoreFactory = AppRulesStoreFactory(
        context,
        recoveryManager,
        healthStore,
        encryption,
        // §8.3 gate. Lazy: the coordinator reads credential-encrypted prefs, which are
        // unreadable in a locked-boot process that never touches the vault anyway.
        // OPENING also admits access: §8.3 item 6 forces the real open and verification
        // before UNLOCKED is published.
        vaultAccessAllowed = { appLock.get().state.value.allowsVaultAccess },
        // §9: while the vault owns the keys, a failed open is a key/format mismatch or
        // corruption to diagnose — never a reason to rename, recreate, or revert to plaintext.
        vaultManaged = { vaultDekSource.isEnabled() },
    )

    @Provides @Singleton
    fun provideActivityLogStore(
        @ApplicationContext context: Context,
        keyManager: ActivityLogKeyManager,
        vaultDekSource: VaultDekSource,
    ): ActivityLogStore = ActivityLogStore(
        context,
        keyManager,
        vaultDek = { vaultDekSource.dek(VaultDatabase.ACTIVITY) },
    )

    /** Auth-bound vault wrapping key and envelope store (§8.4); no-backup, Keystore-backed. */
    @Provides @Singleton
    fun provideVaultKeyManager(): VaultKeyManager = VaultKeyManager()

    @Provides @Singleton
    fun provideVaultEnvelopeStore(@ApplicationContext context: Context): VaultEnvelopeStore =
        VaultEnvelopeStore(context)

    /** Wrap-only migration seam (§8.7 route 1) over the two SQLCipher stores. */
    @Provides @Singleton
    fun provideVaultStoreKeys(@ApplicationContext context: Context): VaultStoreKeys =
        SqlCipherVaultKeys(context)

    @Provides @Singleton
    fun provideDatabaseMigration(
        @ApplicationContext context: Context,
        legacyKeyManager: DatabaseKeyManager,
        recoveryManager: RecoveryManager,
        activityLogKeyManager: ActivityLogKeyManager,
        storeFactory: AppRulesStoreFactory,
    ): DatabaseMigration =
        DatabaseMigration(context, legacyKeyManager, recoveryManager, activityLogKeyManager, storeFactory)

    @Provides @Singleton
    fun provideRulesSnapshotPublisher(
        @ApplicationContext context: Context,
        storeFactory: AppRulesStoreFactory,
    ): RulesSnapshotPublisher = RulesSnapshotPublisher(context, storeFactory)

    @Provides @Singleton
    fun provideRulesRepository(
        @ApplicationContext context: Context,
        storeFactory: AppRulesStoreFactory,
        publisher: RulesSnapshotPublisher,
        crashReporting: CrashReporting,
        diagnostics: DiagnosticsRecorder,
        analytics: ProductAnalytics,
    ): RulesRepository = RulesRepository(
        storeFactory,
        publisher,
        onJournaled = {
            com.example.myexodus.accountability.sync.PartnerSyncSignals.ruleChangesJournaled.tryEmit(Unit)
            enqueuePartnerSyncNow(context)
            // Owner directive 2026-12-15: category-report recipients follow rule assignment —
            // a rule change must re-mirror the recipient map without waiting for the 6 h pass.
            enqueueCategorySyncNow(context)
        },
        labelOf = { _, target -> com.example.myexodus.ui.appLabel(context, target) },
        featureTelemetry = { event, outcome, reason ->
            crashReporting.featureOutcome(event, outcome, reason)
            diagnostics.record(DiagnosticArea.BLOCKING, event, listOfNotNull(outcome, reason).joinToString(":"))
            if (outcome == "ok") {
                val analyticsEvent = when (event) {
                    "rule_create" -> ProductAnalytics.EVENT_RULE_CREATED
                    "rule_update" -> ProductAnalytics.EVENT_RULE_UPDATED
                    "rule_delete" -> ProductAnalytics.EVENT_RULE_DELETED
                    "rule_expire" -> ProductAnalytics.EVENT_RULE_EXPIRED
                    "rule_batch_create" -> ProductAnalytics.EVENT_BATCH_CREATED
                    "rule_batch_update" -> ProductAnalytics.EVENT_BATCH_UPDATED
                    "rule_batch_delete" -> ProductAnalytics.EVENT_BATCH_DELETED
                    "rule_assign" -> ProductAnalytics.EVENT_RULE_ASSIGNED
                    else -> null
                }
                if (analyticsEvent != null) analytics.logEvent(analyticsEvent)
            }
        },
        onBrowserPolicyChanged = { enqueueBrowserPolicyPublishNow(context) },
    )
}
