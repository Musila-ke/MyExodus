package com.example.myexodus.di

import android.app.usage.UsageStatsManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.room3.Room
import com.example.myexodus.account.SessionFence
import com.example.myexodus.accountability.BilateralDeletion
import com.example.myexodus.accountability.EventCreator
import com.example.myexodus.accountability.approval.ApprovalFlow
import com.example.myexodus.accountability.crypto.AccountabilityKeyStore
import com.example.myexodus.accountability.crypto.AccountabilitySigner
import com.example.myexodus.accountability.crypto.AttestationVerifier
import com.example.myexodus.accountability.crypto.EventCipher
import com.example.myexodus.accountability.crypto.IdentityEpochStore
import com.example.myexodus.accountability.crypto.IdentityMigration
import com.example.myexodus.accountability.delivery.PartnerDeliveryCoordinator
import com.example.myexodus.accountability.delivery.PartnerEventProducer
import com.example.myexodus.accountability.delivery.PartnerMailboxReceiver
import com.example.myexodus.accountability.delivery.ServiceEventOutbox
import com.example.myexodus.accountability.enrollment.CekDerivation
import com.example.myexodus.accountability.enrollment.EnrollmentDao
import com.example.myexodus.accountability.enrollment.EnrollmentFlow
import com.example.myexodus.accountability.enrollment.PairingFlow
import com.example.myexodus.accountability.serialization.EventPayload
import com.example.myexodus.accountability.state.AccountabilityDatabase
import com.example.myexodus.accountability.state.ApprovalRequestDao
import com.example.myexodus.accountability.state.ChainEventDao
import com.example.myexodus.accountability.state.ChainStateStore
import com.example.myexodus.accountability.state.LocalWipeDetector
import com.example.myexodus.accountability.state.SessionKeyManager
import com.example.myexodus.accountability.state.UnpairState
import com.example.myexodus.accountability.sync.AccountCallables
import com.example.myexodus.accountability.sync.AppCheckInstaller
import com.example.myexodus.accountability.sync.ChainRepairCoordinator
import com.example.myexodus.accountability.sync.FirestoreMailboxReceiver
import com.example.myexodus.accountability.sync.FirestoreSchema
import com.example.myexodus.accountability.sync.await
import com.example.myexodus.accountability.sync.awaitReportingDenial
import com.example.myexodus.accountability.sync.MailboxEventProcessor
import com.example.myexodus.accountability.sync.MailboxMessageHandler
import com.example.myexodus.accountability.sync.MailboxOutboxDrainer
import com.example.myexodus.accountability.sync.MailboxRejectionChecker
import com.example.myexodus.accountability.sync.PairingExchange
import com.example.myexodus.accountability.sync.PairingRegistration
import com.example.myexodus.accountability.sync.PairingReachabilityStore
import com.example.myexodus.accountability.sync.PairUidResolver
import com.example.myexodus.accountability.sync.PartnerNotifications
import com.example.myexodus.accountability.sync.PartnerLiveSync
import com.example.myexodus.accountability.sync.displayNameOf
import com.example.myexodus.accountability.activity.PartnerActivityJournal
import com.example.myexodus.accountability.activity.PartnerActivityReceiver
import com.example.myexodus.accountability.monitoring.MonitoringSnapshotReceiver
import com.example.myexodus.accountability.monitoring.MonitoringSnapshotRecorder
import com.example.myexodus.accountability.monitoring.PartnerPermissionLossReporter
import com.example.myexodus.accountability.monitoring.PartnerDmsClient
import com.example.myexodus.accountability.monitoring.PartnerHeartbeatClient
import com.example.myexodus.accountability.monitoring.StandbyBucket
import com.example.myexodus.accountability.monitoring.parseHeartbeatReply
import com.example.myexodus.accountability.monitoring.parsePartnerStatus
import com.example.myexodus.accountability.rulecontrol.RuleControlReceiver
import com.example.myexodus.accountability.rulecontrol.RuleDeliveryTrace
import com.example.myexodus.accountability.serialization.AccessibilityGapCause
import com.example.myexodus.accountability.serialization.AccountabilityEventKind
import com.example.myexodus.accountability.serialization.MonitoringCapability
import com.example.myexodus.applock.AppLockCoordinator
import com.example.myexodus.settings.accessibilityUpdateSwapWaived
import com.example.myexodus.settings.isBlockerAccessibilityAvailable
import com.example.myexodus.settings.isBlockerAccessibilityEnabled
import com.example.myexodus.blocking.EnforcementForegroundService
import com.example.myexodus.blocking.OverlayController
import com.example.myexodus.blocking.hasUsageAccess
import com.example.myexodus.accountability.plan.PartnerPlanReceiver
import com.example.myexodus.accountability.plan.PartnerPlanRepository
import com.example.myexodus.accountability.serialization.PlanWire
import com.example.myexodus.accountability.sync.PartnerSyncCoordinator
import com.example.myexodus.accountability.sync.PartnerSyncTelemetry
import com.example.myexodus.streaks.HabitRepository
import com.example.myexodus.streaks.MilestoneAlerter
import com.example.myexodus.accountability.sync.PushInstallationRegistrar
import com.example.myexodus.accountability.sync.decodePublicKey
import com.example.myexodus.notifications.NotificationAccess
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.telemetry.ProductAnalytics
import com.example.myexodus.vpn.VpnLifecycle
import com.example.myexodus.domainintel.DomainIntelGate
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.prunePartnerActivity
import com.example.myexodus.data.db.LocalDatabaseMigration
import com.example.myexodus.data.db.entity.decodeMilestoneDays
import com.example.myexodus.secrets.SecretsRepository
import com.example.myexodus.accountability.sos.NudgeInboxRepository
import com.example.myexodus.accountability.sos.NudgeRepository
import com.example.myexodus.ui.partner.PartnerActivityUi
import com.example.myexodus.ui.partner.PartnerDashboardSource
import com.example.myexodus.ui.partner.PartnerStreakUi
import com.example.myexodus.ui.partner.PartnerSelection
import com.example.myexodus.BuildConfig
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.FirebaseFirestoreSettings
import com.google.firebase.firestore.MemoryCacheSettings
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.Timestamp
import com.google.firebase.messaging.FirebaseMessaging
import dagger.Lazy
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import java.io.File
import java.util.Base64
import javax.inject.Provider
import javax.inject.Singleton
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow

/**
 * §7.5 wiring for the Accountability-Partner Protocol. The sync engines are provided as
 * singletons; UI consumption lands with the V1 accountability screens. FirebaseFirestore
 * resolves lazily (first injector wins) so the graph stays buildable until the
 * google-services.json + Firebase init step lands (§18).
 */
@Module
@InstallIn(SingletonComponent::class)
object AccountabilityModule {

    private const val TAG = "MyExodusAccountabilityModule"
    private const val TAG_NUDGE = "MyExodusNudgeInbox"

    /** 30-day retention holds few rows: 100 makes the live-rule fold exact. */
    private const val RULE_FEED_LIMIT = 100

    /** The scope guard mirrors [AppRulesStoreFactory.openInternal]: a worker's graph can build
     *  this provider before MyExodusApp.onCreate reaches LocalDatabaseMigration.start, and Room
     *  freezes the name at construction — an empty process cache binds the legacy store and the
     *  live pair reports a false pairing-loss (2026-11-28, partner phone). */
    @Provides @Singleton
    fun provideAccountabilityDatabase(@ApplicationContext context: Context): AccountabilityDatabase {
        LocalDatabaseMigration.start(context)
        return Room.databaseBuilder(
            context,
            AccountabilityDatabase::class.java,
            LocalDatabaseMigration.accountabilityDbName(context),
        )
            .addMigrations(*AccountabilityDatabase.ALL_MIGRATIONS)
            .build()
    }

    @Provides
    fun provideChainEventDao(db: AccountabilityDatabase): ChainEventDao = db.chainEventDao()

    @Provides
    fun provideEnrollmentDao(db: AccountabilityDatabase): EnrollmentDao = db.enrollmentDao()

    @Provides
    fun provideApprovalRequestDao(db: AccountabilityDatabase): ApprovalRequestDao = db.approvalRequestDao()

    @Provides @Singleton
    fun provideChainStateStore(db: AccountabilityDatabase, crashReporting: CrashReporting): ChainStateStore =
        ChainStateStore(db, onSecuritySignal = { event -> crashReporting.nonFatal(event) })

    /** §8 Step 15 (AD-12): rotation policy over the chain heads. */
    @Provides @Singleton
    fun provideSessionKeyManager(store: ChainStateStore): SessionKeyManager = SessionKeyManager(store)

    /** §8 Step 17 (AD-22, NFR7): the app-start wipe detector. The signal is the dedicated
     *  pairing canary — minted only on a durable enrollment and destroyed with the last
     *  unpair, so canary-present + enrollment-absent is never a normal end. (The identity
     *  agreement key cannot serve: aborted ceremonies mint it before the server round-trip —
     *  AVD-caught 2026-10-23.)
     *
     *  The keystore is resolved lazily *inside* the lambdas: it cannot be constructed on
     *  every surface this provider graphs into (JVM/Robolectric, and a broken keystore on a real
     *  device), and resolving there puts any such failure inside the detector's own
     *  signal-check guard instead of at app-startup injection.
     *
     *  The database and store are [Provider]s for a hard reason, not style: this detector is
     *  field-injected into [MyExodusApp], so a direct parameter built the Room store during
     *  `super.onCreate()` — BEFORE `LocalDatabaseMigration.start()` chooses the scope. Room
     *  binds its file name at construction, so the live store stayed on the pre-split legacy
     *  name while every deletion path treated that name as a disposable rollback copy. That is
     *  the 2026-11-10 enrollment wipe (X6532, proven by `dumpsys dbinfo`). Resolving inside the
     *  lambdas keeps the store unbuilt until after the scope decision. */
    @Provides @Singleton
    fun provideLocalWipeDetector(
        db: Provider<AccountabilityDatabase>,
        keystore: Lazy<AccountabilityKeyStore>,
        store: Provider<ChainStateStore>,
        diagnostics: DiagnosticsRecorder,
    ): LocalWipeDetector = LocalWipeDetector(
        hasPriorPairingSignal = { keystore.get().hasPairCanary() },
        enrollments = {
            // Backfill for installs paired before the canary existed (2026-10-23): a live
            // enrollment is proof a pairing completed, so mint the marker the check keys on.
            // Best effort — a failure simply retries on the next start.
            db.get().enrollmentDao().all().also { rows ->
                if (rows.isNotEmpty()) runCatching { keystore.get().ensurePairCanary() }
            }
        },
        wipeOrphanPairData = { store.get().wipeAllPairData() },
        onWipeDetected = { detail ->
            diagnostics.record(DiagnosticArea.PARTNER, "wipe_detected", detail)
        },
    )

    @Provides @Singleton
    fun provideEventCipher(): EventCipher = EventCipher()

    @Provides @Singleton
    fun provideCekDerivation(): CekDerivation = CekDerivation()

    @Provides @Singleton
    fun provideMailboxEventProcessor(
        signer: AccountabilitySigner,
        eventCipher: EventCipher,
    ): MailboxEventProcessor = MailboxEventProcessor(signer, eventCipher)

    /** B-10 (2026-10-15): with default persistence the SDK keeps a local SQLite, and ENOSPC
     *  inside it surfaced as uncaught Firestore-internal RuntimeExceptions that killed the
     *  process (B7 disk-fill: "cannot rollback - no transaction is active"). Memory cache
     *  removes the on-disk store by construction; durable offline state is the app's own Room
     *  stores, and every Firestore read path either waits for server snapshots (PartnerLiveSync
     *  skips isFromCache) or is guarded + retried next tick (mailbox pull). */
    @Provides @Singleton
    fun provideFirebaseFirestore(): FirebaseFirestore =
        FirebaseFirestore.getInstance().apply {
            firestoreSettings = memoryOnlyFirestoreSettings()
        }

    /** Extracted so the cache decision is JVM-pinnable (the builder is JVM-constructible). */
    fun memoryOnlyFirestoreSettings(): FirebaseFirestoreSettings =
        FirebaseFirestoreSettings.Builder()
            .setLocalCacheSettings(MemoryCacheSettings.newBuilder().build())
            .build()

    @Provides @Singleton
    fun provideFirebaseMessaging(): FirebaseMessaging = FirebaseMessaging.getInstance()

    /**
     * SOS Step 8 (§6.1/§8.15, table A2): the Reach out sender path. The target pair follows
     * the §19.5 persisted selection (else the newest enrollment — the dashboard's own rule);
     * the CEK is the same in-memory derivation the dashboard's decoder uses; the callable
     * rides the shared region-pinned [FirebaseFunctions] instance. FR-3's preflight demands a
     * *validated* network (captive portals and dead links fail it), stricter than the
     * INTERNET-only check the sync pass uses — an offline tap must not fire a doomed callable.
     */
    @Provides @Singleton
    fun provideNudgeRepository(
        @ApplicationContext context: Context,
        db: AccountabilityDatabase,
        functions: FirebaseFunctions,
        keystore: AccountabilityKeyStore,
        cekDerivation: CekDerivation,
        uidResolver: PairUidResolver,
        partnerSelection: PartnerSelection,
        eventCipher: EventCipher,
        diagnostics: DiagnosticsRecorder,
    ): NudgeRepository = NudgeRepository(
        enrollments = db.enrollmentDao()::all,
        selectedPairId = { partnerSelection.selectedPairId },
        ensureUid = { uidResolver.ensureUid() },
        deriveCek = { enrollment ->
            cekDerivation.deriveCek(
                enrollment.pairId,
                keystore.agreementPrivateKeyFor(enrollment.myAgreementKeyAlias),
                decodePublicKey(enrollment.partnerAgreementPubKey),
            )
        },
        callSendNudge = { wire -> functions.getHttpsCallable("sendNudge").call(wire).await().data },
        validatedNetwork = {
            val cm = context.getSystemService(ConnectivityManager::class.java)
            val caps = cm?.activeNetwork?.let(cm::getNetworkCapabilities)
            caps != null &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        },
        cipher = eventCipher,
        ledger = { code, detail -> diagnostics.record(DiagnosticArea.SOS, code, detail) },
    )

    /**
     * SOS Step 9 (§6.9/§8.16): the recipient inbox. The listener carries the exact §6.9
     * query ([FirestoreSchema.nudgeInboxQuery]); the ack is one WriteBatch of the rules'
     * one allowed mutation ([FirestoreSchema.nudgeAckData], ≤10 writes against the 500
     * limit); notifications are cancelled by the repository only after that batch commits.
     * The unreadable-document report is the house telemetry contract — event + cause only
     * (§6.9 "safe metadata only"; never envelope, pair, uid, or plaintext).
     */
    @Provides @Singleton
    fun provideNudgeInboxRepository(
        @ApplicationContext context: Context,
        firestore: FirebaseFirestore,
        db: AccountabilityDatabase,
        keystore: AccountabilityKeyStore,
        cekDerivation: CekDerivation,
        uidResolver: PairUidResolver,
        partnerSelection: PartnerSelection,
        eventCipher: EventCipher,
        crashReporting: CrashReporting,
    ): NudgeInboxRepository = NudgeInboxRepository(
        enrollments = db.enrollmentDao()::all,
        selectedPairId = { partnerSelection.selectedPairId },
        ensureUid = { uidResolver.ensureUid() },
        deriveCek = { enrollment ->
            cekDerivation.deriveCek(
                enrollment.pairId,
                keystore.agreementPrivateKeyFor(enrollment.myAgreementKeyAlias),
                decodePublicKey(enrollment.partnerAgreementPubKey),
            )
        },
        listenNudges = { pairId, uid ->
            callbackFlow {
                Log.d(TAG_NUDGE, "attach")
                val registration = FirestoreSchema.nudgeInboxQuery(firestore, pairId, uid)
                    .addSnapshotListener { snapshot, error ->
                        Log.d(
                            TAG_NUDGE,
                            "snapshot docs=${snapshot?.documents?.size} " +
                                "cache=${snapshot?.metadata?.isFromCache} error=${error?.javaClass?.simpleName}",
                        )
                        if (error != null) {
                            close(error)
                            return@addSnapshotListener
                        }
                        // Account plan §8.7: a cache-only snapshot must never render after a
                        // transition; wait for the server's own answer.
                        if (snapshot?.metadata?.isFromCache == true) return@addSnapshotListener
                        trySend(snapshot?.documents?.map(::nudgeDocOf).orEmpty())
                    }
                awaitClose { registration.remove() }
            }
        },
        ackBatch = { pairId, nudgeIds ->
            val batch = firestore.batch()
            nudgeIds.forEach { nudgeId ->
                batch.update(
                    FirestoreSchema.nudgeDocument(firestore, pairId, nudgeId),
                    FirestoreSchema.nudgeAckData(),
                )
            }
            batch.commit().awaitReportingDenial(crashReporting, "nudge_ack")
        },
        cancelNotifications = { PartnerNotifications.cancelPartnerNudge(context) },
        reportUnreadable = { cause ->
            Log.d(TAG_NUDGE, "unreadable doc: $cause")
            crashReporting.nonFatal("partner_nudge_card", cause)
        },
        cipher = eventCipher,
    )

    /**
     * Plan §8 Step 7 (client) / AD-18a / §8.12: this device's push installation. `ensureUid`
     * is [PairUidResolver.ensureUid] itself — the one single-flighted anonymous sign-in (a
     * second concurrent sign-in path here is what minted duplicate anonymous accounts and
     * starved identity-pinned writes of their token, device-caught 2026-10-01); the token
     * fetch is FCM's cached getToken (a Task); the write is a full replace (no merge — a
     * server-set `stale` must clear, see [FirestoreSchema.pushInstallationData]). The
     * document id is the FID (§8.12, SOS Step 5): the same identity the push dispatcher
     * multicasts to and AD-18b acks key on. The legacy ANDROID_ID-keyed document (pre-SOS
     * releases) is deleted once, best-effort, after the first successful FID write — a
     * device reporting no FID (offline first run) registers nothing and keeps it (AD-05
     * sync fallback applies).
     */
    @Provides @Singleton
    fun providePushInstallationRegistrar(
        @ApplicationContext context: Context,
        firestore: FirebaseFirestore,
        messaging: FirebaseMessaging,
        resolver: PairUidResolver,
        crashReporting: CrashReporting,
        sessionFence: SessionFence,
        outbox: ServiceEventOutbox,
        diagnostics: DiagnosticsRecorder,
    ): PushInstallationRegistrar = PushInstallationRegistrar(
        ensureInstallationId = { PushInstallationRegistrar.installationIdOf() },
        platform = "android",
        appVersion = BuildConfig.VERSION_NAME,
        ensureUid = { resolver.ensureUid() },
        fetchToken = { messaging.token.await() },
        pushEligible = { PushInstallationRegistrar.pushEligibleOf(context) },
        // Account plan §7 step 10: never mint a mapping under a session that changed
        // while the FID/token were resolving.
        sessionActive = { sessionFence.current() != null },
        write = { uid, installationId, data ->
            FirestoreSchema.pushInstallationDocument(firestore, uid, installationId)
                .set(data)
                .awaitReportingDenial(crashReporting, "push_installation")
        },
        legacyInstallationId = PushInstallationRegistrar.androidIdOf(context),
        deleteLegacy = { uid, installationId ->
            FirestoreSchema.pushInstallationDocument(firestore, uid, installationId)
                .delete()
                .awaitReportingDenial(crashReporting, "push_installation_delete")
        },
        // §8.6 Phase 5: the partner notifier dispatches to the owner-bound service
        // installation id (partnerRecipientKeys), so the same token is mirrored there.
        recipientInstallationId = { uid -> outbox.ensureInstallation(uid).installationId },
        writeRecipient = { uid, installationId, data ->
            FirestoreSchema.pushInstallationDocument(firestore, uid, installationId)
                .set(data)
                .awaitReportingDenial(crashReporting, "push_installation_recipient")
        },
        onOutcome = { code, detail -> diagnostics.record(DiagnosticArea.PARTNER, code, detail) },
    )

    /** Plan §7 item 9 / §6 steps 3+8 (AD-06b): the v2 drain writes to the partner's mailbox.
     *  Release 0: the write is the `appendUserEvent` callable (server-mediated, rate-limited,
     *  rules deny direct client mailbox create). [AccountCallables.appendUserEvent] translates
     *  the callable error into the Firestore code space the drainer already classifies. */
    @Provides @Singleton
    fun provideMailboxOutboxDrainer(
        db: AccountabilityDatabase,
        store: ChainStateStore,
        functions: FirebaseFunctions,
        crashReporting: CrashReporting,
        sessionFence: SessionFence,
    ): MailboxOutboxDrainer {
        val dao = db.outboxDao()
        return MailboxOutboxDrainer(
            pendingRows = { pairId, nowEpochMillis, limit ->
                dao.pendingForDrain(pairId, nowEpochMillis, limit)
            },
            stillAuthorized = store::stillAuthorized,
            markSent = dao::markSent,
            recordAttempt = { messageId, atEpochMillis, nextAttemptAtEpochMillis, errorCode ->
                dao.recordAttempt(messageId, atEpochMillis, nextAttemptAtEpochMillis, errorCode)
            },
            expireDue = dao::expireDue,
            write = { _, messageId, data ->
                AccountCallables.appendUserEvent(functions, messageId, data)
            },
            // §7 step 10: a mid-drain identity switch stops the batch; rows stay PENDING.
            stillCurrent = { authorUid -> sessionFence.current()?.uid == authorUid },
            onSendLatency = { millis ->
                crashReporting.nonFatal(
                    "${PartnerSyncTelemetry.EVENT_T1_MS} bucket=${PartnerSyncTelemetry.latencyBucket(millis)}",
                )
            },
        )
    }

    /**
     * §8 Step 18: reads the relay's rejection marker back off the sender's own mailbox
     * documents — the author-read the amended mailbox read clause grants (task #33 deploy
     * gate). A marker-less document and a cleaned-up one are both simply "no rejection".
     */
    @Provides @Singleton
    fun provideMailboxRejectionChecker(
        db: AccountabilityDatabase,
        firestore: FirebaseFirestore,
    ): MailboxRejectionChecker {
        val dao = db.outboxDao()
        return MailboxRejectionChecker(
            dueRows = dao::relayCheckDue,
            relayStatusOf = { partnerUid, messageId ->
                val snap = FirestoreSchema.mailboxMessageDocument(firestore, partnerUid, messageId).get().await()
                if (snap.exists()) snap.getString("relayStatus") else null
            },
            stampCheck = dao::stampRelayCheck,
        )
    }

    @Provides @Singleton
    fun provideIdentityEpochStore(db: AccountabilityDatabase): IdentityEpochStore =
        IdentityEpochStore(db.identityEpochDao())

    /** Step 13 (§8 Step 12, AD-07/AD-16): the disable-approval epoch-bound state machine. */
    @Provides @Singleton
    fun provideApprovalFlow(
        @ApplicationContext context: Context,
        dao: ApprovalRequestDao,
        enrollmentDao: EnrollmentDao,
        creator: EventCreator,
    ): ApprovalFlow = ApprovalFlow(
        dao = dao,
        enrollmentDao = enrollmentDao,
        creator = creator,
        // Copy names the other party (owner ruling 2026-09-29) — a supporter device can hold
        // several users' requests at once, each under its own per-pair notification id.
        notifyRequest = { enrollment ->
            PartnerNotifications.notifyApprovalRequest(context, enrollment.pairId, displayNameOf(enrollment))
        },
        notifyDecision = { enrollment ->
            PartnerNotifications.notifyApprovalDecision(context, enrollment.pairId, displayNameOf(enrollment))
        },
    )

    @Provides @Singleton
    fun provideEventCreator(
        store: ChainStateStore,
        enrollmentDao: EnrollmentDao,
        cekDerivation: CekDerivation,
        eventCipher: EventCipher,
        signer: AccountabilitySigner,
        epochStore: IdentityEpochStore,
        keystore: AccountabilityKeyStore,
        sessionKeyManager: SessionKeyManager,
    ): EventCreator = EventCreator(
        store = store,
        enrollmentDao = enrollmentDao,
        cekDerivation = cekDerivation,
        eventCipher = eventCipher,
        signer = signer,
        epochStore = epochStore,
        agreementPrivateKey = keystore::agreementPrivateKeyFor,
        sessionKeyManager = sessionKeyManager,
    )

    /** §8 Step 13 (AD-13a/b) + §10: the unpair protocol — journal, unconditional local shred,
     *  ack-based remote confirmation, rules-pinned revocation. */
    @Provides @Singleton
    fun provideBilateralDeletion(
        @ApplicationContext context: Context,
        db: AccountabilityDatabase,
        creator: EventCreator,
        enrollmentDao: EnrollmentDao,
        store: ChainStateStore,
        outbox: ServiceEventOutbox,
        keystore: AccountabilityKeyStore,
        exchange: PairingExchange,
        firestore: FirebaseFirestore,
        functions: FirebaseFunctions,
        crashReporting: CrashReporting,
        storeFactory: AppRulesStoreFactory,
        diagnostics: DiagnosticsRecorder,
    ): BilateralDeletion {
        return BilateralDeletion(
            creator = creator,
            enrollmentDao = enrollmentDao,
            store = store,
            journal = db.unpairStateDao(),
            onEvent = { code, detail -> diagnostics.record(DiagnosticArea.PARTNER, code, detail) },
            cancelPendingPartnerEvents = { pairId, atMs -> outbox.rejectUnsentForPair(pairId, atMs) },
            prunePartnerActivity = { pairId -> storeFactory.open()?.prunePartnerActivity(listOf(pairId)) },
            destroyPairAgreementKey = keystore::destroyPairAgreementKey,
            destroyDeviceAgreementKey = keystore::destroyAgreementKey,
            terminatePair = exchange::terminatePair,
            deliverRequest = { _, row ->
                val uid = FirebaseAuth.getInstance().currentUser?.uid
                val senderId = row.senderKeyId
                if (uid == null || senderId == null) {
                    false
                } else {
                    AppCheckInstaller.install(context)
                    try {
                        // Release 0: the same appendUserEvent callable as the outbox drain —
                        // direct client mailbox writes are denied by the rules.
                        AccountCallables.appendUserEvent(
                            functions,
                            row.messageId,
                            mapOf(
                                "senderId" to senderId,
                                "senderUid" to uid,
                                "pairId" to row.pairId,
                                "payload" to Base64.getEncoder().encodeToString(row.requestEnvelope),
                                "keyEpoch" to row.keyEpoch,
                            ),
                        )
                        true
                    } catch (e: FirebaseFirestoreException) {
                        // ALREADY_EXISTS: delivered by a crashed earlier attempt. Denied: the
                        // pair already terminated or this uid is no longer a member — see the
                        // drainer's ambiguity note; retrying is pointless either way and the
                        // remote-erasure claim never rests on this flag.
                        e.code == FirebaseFirestoreException.Code.ALREADY_EXISTS ||
                            e.code == FirebaseFirestoreException.Code.PERMISSION_DENIED
                    } catch (e: Exception) {
                        false
                    }
                }
            },
            pollPartnerAck = { partnerUid, messageId ->
                AppCheckInstaller.install(context)
                FirestoreSchema.mailboxMessageDocument(firestore, partnerUid, messageId)
                    .collection(FirestoreSchema.ACKS_COLLECTION).limit(1).get().await()
                    .isEmpty.not()
            },
            ackReceived = { messageId ->
                val uid = FirebaseAuth.getInstance().currentUser?.uid
                when {
                    uid == null -> false

                    else -> {
                        // FID at ack time (§8.12/AD-18b): the ack keys on the same
                        // installation identity the push dispatcher multicasts to.
                        val installationId = PushInstallationRegistrar.installationIdOf()
                        if (installationId == null) {
                            // No installation id: nothing this device can write; the AD-18b
                            // 30-day cap still bounds retention (same contract as the
                            // handler's ack seam).
                            true
                        } else {
                            AppCheckInstaller.install(context)
                            try {
                                FirestoreSchema.mailboxAckDocument(firestore, uid, messageId, installationId)
                                    .set(FirestoreSchema.mailboxAckData())
                                    .awaitReportingDenial(crashReporting, "unpair_ack")
                                true
                            } catch (e: FirebaseFirestoreException) {
                                // The acks rules hold no update rule: a retried ack is denied —
                                // "already acked" and "denied" are the same reading here, and this
                                // device is the only legitimate writer, so treat both as done.
                                e.code == FirebaseFirestoreException.Code.ALREADY_EXISTS ||
                                    e.code == FirebaseFirestoreException.Code.PERMISSION_DENIED
                            } catch (e: Exception) {
                                false
                            }
                        }
                    }
                }
            },
        )
    }

    @Provides @Singleton
    fun providePairingExchange(
        @ApplicationContext context: Context,
        firestore: FirebaseFirestore,
        functions: FirebaseFunctions,
    ): PairingExchange = PairingExchange(context, firestore, functions)

    /** AD-17b: region must equal the deployed function's region and the Firestore database region. */
    @Provides @Singleton
    fun provideFirebaseFunctions(): FirebaseFunctions = FirebaseFunctions.getInstance(PairingRegistration.REGION)

    @Provides @Singleton
    fun providePairingRegistration(
        @ApplicationContext context: Context,
        functions: FirebaseFunctions,
    ): PairingRegistration = PairingRegistration(context, functions)

    @Provides @Singleton
    fun provideEnrollmentFlow(
        signer: AccountabilitySigner,
        attestationVerifier: AttestationVerifier,
        cekDerivation: CekDerivation,
    ): EnrollmentFlow = EnrollmentFlow(signer, attestationVerifier, cekDerivation)

    @Provides @Singleton
    fun providePairingFlow(
        enrollmentFlow: EnrollmentFlow,
        keystore: AccountabilityKeyStore,
        enrollmentDao: EnrollmentDao,
        exchange: PairingExchange,
        registration: PairingRegistration,
        secretsRepository: SecretsRepository,
        storeFactory: AppRulesStoreFactory,
        reachability: PairingReachabilityStore,
        partnerDelivery: Lazy<PartnerDeliveryCoordinator>,
        appLock: Lazy<AppLockCoordinator>,
    ): PairingFlow = PairingFlow(
        enrollmentFlow = enrollmentFlow,
        enrollmentDao = enrollmentDao,
        exchange = exchange,
        registration = registration,
        secretsRepository = secretsRepository,
        nowEpochMillis = System::currentTimeMillis,
        ensureIdentityKeys = { keystore.ensureKeys() },
        signingCertificateChain = keystore::signingCertificateChain,
        signingPublicKey = keystore::signingPublicKey,
        generateAgreementKey = keystore::generatePairAgreementKey,
        agreementPublicKey = keystore::pairAgreementPublicKey,
        agreementPrivateKey = keystore::pairAgreementPrivateKey,
        destroyAgreementKey = keystore::destroyPairAgreementKey,
        markPairingCompleted = keystore::ensurePairCanary,
        // Owner mandate 2026-10-04 (v16/ADR #135): a fresh pair owns no consent rows, so the
        // pair-complete snapshot it replaced is gone by construction — the catch-up snapshot
        // now fires from the sharing toggle that first makes a habit visible to the pair.
        onEnrolled = { pairId ->
            // OPD #30(b): AD-02 pair ids are deterministic, so re-pairing reuses the id — a
            // denial flag from the orphaned pairing would otherwise outlive the fix and put a
            // false re-pair card on a brand-new, working pairing.
            reachability.markReachable(pairId)
            // The ceremony just minted this pair's agreement key; until a foreground
            // registration pass runs, the server still advertises the previous enrollment's
            // recipient key and a partner reply (holding the new key) cannot be accepted.
            // Kicked, not awaited: registration is network-bound and must not stall pairing.
            partnerDelivery.get().kickForegroundDrain(
                allowRegistration = appLock.get().state.value.allowsVaultAccess,
            )
        },
        prunePartnerActivity = { pairId -> storeFactory.open()?.prunePartnerActivity(listOf(pairId)) },
    )

    @Provides @Singleton
    fun provideIdentityMigration(
        enrollmentDao: EnrollmentDao,
        epochStore: IdentityEpochStore,
    ): IdentityMigration = IdentityMigration(
        enrollmentDao = enrollmentDao,
        epochStore = epochStore,
    )

    @Provides @Singleton
    fun providePairUidResolver(
        @ApplicationContext context: Context,
        firestore: FirebaseFirestore,
        reachability: PairingReachabilityStore,
        functions: FirebaseFunctions,
        sessionFence: SessionFence,
    ): PairUidResolver = PairUidResolver(
        context,
        firestore,
        reachability,
        // Release 0: every protected callable requires the ACTIVE profile this creates.
        ensureProfile = { AccountCallables.initializeUserProfile(functions) },
        // §7 step 10: a signed-out or transitioning session must never mint a guest.
        fence = sessionFence,
    )

    /** Owner mandate 2026-10-04: the foreground realtime doorbell (see [PartnerLiveSync]). */
    @Provides @Singleton
    fun providePartnerLiveSync(
        firestore: FirebaseFirestore,
        db: AccountabilityDatabase,
        outbox: ServiceEventOutbox,
        enrollmentDao: EnrollmentDao,
        resolver: PairUidResolver,
    ): PartnerLiveSync = PartnerLiveSync(
        firestore = firestore,
        enrollmentDao = enrollmentDao,
        mailboxDao = db.partnerMailboxDao(),
        ensureUid = resolver::ensureUid,
        recipientInstallationId = { uid -> outbox.ensureInstallation(uid).installationId },
    )

    /** Plan §8 Step 10 / AD-08: requester-side cadence + escalation and the AD-08b responder. */
    @Provides @Singleton
    fun provideChainRepairCoordinator(
        enrollmentDao: EnrollmentDao,
        store: ChainStateStore,
        creator: EventCreator,
        signer: AccountabilitySigner,
    ): ChainRepairCoordinator = ChainRepairCoordinator(
        enrollmentDao = enrollmentDao,
        store = store,
        creator = creator,
        signer = signer,
    )

    /**
     * §7 item 12 (FR3): the dashboard's cache-first read model. Re-decoding a stored envelope
     * goes through the same production verify-then-decrypt pipeline the receive path uses
     * ([MailboxEventProcessor]), with CEK derivation mirroring [FirestoreMailboxReceiver]; a
     * row that no longer verifies decodes to null and is skipped, never presented.
     */
    @Provides @Singleton
    fun providePartnerDashboardSource(
        db: AccountabilityDatabase,
        store: ChainStateStore,
        storeFactory: AppRulesStoreFactory,
        keystore: AccountabilityKeyStore,
        cekDerivation: CekDerivation,
        processor: MailboxEventProcessor,
        reachability: PairingReachabilityStore,
    ): PartnerDashboardSource {
        val enrollmentDao = db.enrollmentDao()
        val eventDao = db.chainEventDao()
        val approvalDao = db.approvalRequestDao()
        return PartnerDashboardSource(
            enrollments = enrollmentDao::all,
            head = { pairId, senderKeyId -> store.localHead(pairId, senderKeyId) },
            receivedSince = eventDao::receivedSince,
            approvals = { pairId -> approvalDao.recentFor(pairId, 20) },
            unpairRows = db.unpairStateDao()::all,
            // AD-22: same signal as the startup detector — the dedicated canary, never the
            // identity keys (an aborted ceremony mints those).
            hasPriorPairingKeys = keystore::hasPairCanary,
            // OPD #30(b): the denied-pairing flag the resolver records, read for the re-pair card.
            pairingDeniedAt = reachability::deniedAt,
            // Owner report 2026-10-31: a successfully answered pairing read also counts as
            // "synced" for the tile, so a quiet pair cannot read "Never synced" forever.
            pairingContactAt = reachability::contactAt,
            rejectionsSince = db.outboxDao()::rejectionCountSince,
            // §7 Step 11: a local Room read of the partner's shared aggregate — the dashboard
            // never waits on Firestore for a number the mailbox already delivered (plan §1).
            partnerActivity = { pairId ->
                storeFactory.open()?.partnerActivityDao()?.let { dao ->
                    dao.projection(pairId)?.let { row ->
                        PartnerActivityUi(
                            daysFree = row.daysFree,
                            milestonesReached = decodeMilestoneDays(row.milestonesReached),
                            relapseCount = row.relapseCount,
                            coachingProgress = row.coachingProgress,
                            // 0 = no applied state: placeholder rows and the cleared aggregate
                            // a stop/delete leaves behind once nothing is shared (2026-11-09).
                            lastEventOccurredAtEpochMillis = row.lastEventOccurredAtMs
                                .takeIf { row.lastSequence > 0 && row.lastEventOccurredAtMs > 0 },
                            pinnedMessageText = row.pinnedMessageText,
                            pinnedMessageAtEpochMillis = row.pinnedMessageAtMs,
                            // Owner directive 2026-11-09: the per-streak selector's rows.
                            streaks = dao.streaksFor(pairId).map { streak ->
                                PartnerStreakUi(
                                    habitId = streak.habitId,
                                    label = streak.habitLabel,
                                    daysFree = streak.daysFree,
                                    milestonesReached = decodeMilestoneDays(streak.milestonesReached),
                                    relapseCount = streak.relapseCount,
                                    lastEventOccurredAtEpochMillis = streak.lastEventOccurredAtMs,
                                )
                            },
                        )
                    }
                }
            },
            // Owner ask 2026-10-01: the sender's own latest message, read back from the
            // journal (ADR #115's table) — the Activity subpage shows the writer what they
            // last sent this partner.
            latestSentMessage = { pairId ->
                storeFactory.open()?.partnerActivityDao()
                    ?.latestSentMessageText(pairId, EventPayload.TYPE_MOTIVATIONAL_MESSAGE)
            },
            // §7 Step 7: the recipient-local snapshot the receive half wrote — a SQLCipher
            // read, never a server round-trip (the server cannot read this body).
            monitoring = { pairId ->
                storeFactory.open()?.partnerMonitoringSnapshotDao()?.byPair(pairId)
            },
            // §8.4 RULE_CONTROL: the receiver's feed rows; 100 covers every live row (30-day
            // retention, rule changes are infrequent) so the week filter in load() is exact.
            ruleChanges = { pairId ->
                storeFactory.open()?.partnerRuleChangeDao()
                    ?.recent(pairId, System.currentTimeMillis(), RULE_FEED_LIMIT)
                    ?: emptyList()
            },
            // Owner ask 2026-11-10: the permission-loss rows the receive hook writes, shown on
            // Rules & blocks and the feed (30-day retention, same as rule changes).
            protectionGaps = { pairId ->
                storeFactory.open()?.partnerProtectionGapDao()
                    ?.recent(pairId, System.currentTimeMillis(), RULE_FEED_LIMIT)
                    ?: emptyList()
            },
            // Owner battery 2026-11-12: staged blocked/override attempts write no chain rows —
            // this is their Rules & blocks row (30-day retention, same as rule changes).
            attemptAlerts = { pairId ->
                storeFactory.open()?.partnerAttemptAlertDao()
                    ?.recent(pairId, System.currentTimeMillis(), RULE_FEED_LIMIT)
                    ?: emptyList()
            },
            // Owner ask 2026-11-13: the consent-revoke rows the receive hook writes, shown on
            // Rules & blocks and the feed (30-day retention, same as rule changes).
            sharingAlerts = { pairId ->
                storeFactory.open()?.partnerSharingAlertDao()
                    ?.recent(pairId, System.currentTimeMillis(), RULE_FEED_LIMIT)
                    ?: emptyList()
            },
            // Rig finding 2026-11-15: delivered relapses/milestones write no chain rows —
            // these are their "Recent activity" rows and the per-day chart's source.
            activityAlerts = { pairId ->
                storeFactory.open()?.partnerActivityAlertDao()
                    ?.recent(pairId, System.currentTimeMillis(), RULE_FEED_LIMIT)
                    ?: emptyList()
            },
            // Owner directive 2026-12-30: browser alerts delivered by push write no chain
            // rows — this is their feed/Rules row (30-day retention, same as rule changes).
            browserAlerts = { pairId ->
                storeFactory.open()?.partnerBrowserAlertDao()
                    ?.recent(pairId, System.currentTimeMillis(), RULE_FEED_LIMIT)
                    ?: emptyList()
            },
            decoderFor = { enrollment ->
                val cek = cekDerivation.deriveCek(
                    enrollment.pairId,
                    keystore.agreementPrivateKeyFor(enrollment.myAgreementKeyAlias),
                    decodePublicKey(enrollment.partnerAgreementPubKey),
                )
                val partnerSigningKey = decodePublicKey(enrollment.partnerSigningPubKey)
                val decode: (ByteArray) -> EventPayload? = { envelope ->
                    // Step 15: stored rows may span epochs. This is a local re-read of the
                    // device's own history, not an ingress decision — resolve whatever epoch
                    // the envelope declares (the receive policy governs new traffic only).
                    val result = processor.process(
                        partnerSigningKey,
                        { epoch -> cekDerivation.deriveSessionKey(cek, epoch) },
                        envelope,
                    )
                    (result as? MailboxEventProcessor.EnvelopeResult.Valid)?.payload
                }
                decode
            },
        )
    }

    /** §14 (Step 19): the periodic pass reports notification-denied state and outbox age.
     *  Wired to the worker only — the dashboard's manual pass must not inflate the counts. */
    @Provides @Singleton
    fun providePartnerSyncTelemetry(
        @ApplicationContext context: Context,
        db: AccountabilityDatabase,
        crashReporting: CrashReporting,
    ): PartnerSyncTelemetry = PartnerSyncTelemetry(
        canPost = { NotificationAccess.canPost(context) },
        oldestPendingCreatedAt = db.outboxDao()::oldestPendingCreatedAt,
        report = { event -> crashReporting.nonFatal(event) },
        oldestWaitingCreatedAt = db.serviceEventOutboxDao()::oldestWaitingCreatedAt,
    )

    @Provides @Singleton
    fun providePartnerSyncCoordinator(
        @ApplicationContext context: Context,
        db: AccountabilityDatabase,
        enrollmentDao: EnrollmentDao,
        storeFactory: AppRulesStoreFactory,
        creator: EventCreator,
        chain: ChainStateStore,
        signer: AccountabilitySigner,
        heartbeat: PartnerHeartbeatClient,
        drainer: MailboxOutboxDrainer,
        receiver: FirestoreMailboxReceiver,
        resolver: PairUidResolver,
        repair: ChainRepairCoordinator,
        approval: ApprovalFlow,
        deletion: BilateralDeletion,
        sessionKeyManager: SessionKeyManager,
        rejectionChecker: MailboxRejectionChecker,
        reachability: PairingReachabilityStore,
        dms: PartnerDmsClient,
        sessionFence: SessionFence,
        recipientMailbox: PartnerMailboxReceiver,
        eventProducer: PartnerEventProducer,
        habitRepository: HabitRepository,
        milestoneAlerter: MilestoneAlerter,
        diagnostics: DiagnosticsRecorder,
    ): PartnerSyncCoordinator = PartnerSyncCoordinator(
        enrollmentDao = enrollmentDao,
        storeFactory = storeFactory,
        creator = creator,
        chain = chain,
        signer = signer,
        diagnostics = diagnostics,
        resolveUids = resolver::resolve,
        drainOutbox = drainer::drain,
        pullMailbox = receiver::pull,
        repairPass = repair::repairPass,
        expireApprovals = approval::expireDue,
        resumeUnpairs = deletion::resumePending,
        // Owner mandate 2026-11-15: a pair the server ended (partner deleted their account,
        // switched a guest identity, or ended the partnership) must tell this user immediately
        // instead of silently going quiet. Name first (the shred destroys the enrollment), then
        // the shred, then the post — a notification failure never flips the shred result. A
        // REQUESTER journal row means this user ended it themselves and already has the card.
        handleTerminatedPair = { pairId ->
            val name = runCatching { enrollmentDao.getByPairId(pairId)?.let(::displayNameOf) }.getOrNull()
            val userInitiated = runCatching {
                db.unpairStateDao().get(pairId)?.role == UnpairState.ROLE_REQUESTER
            }.getOrDefault(false)
            val shredded = deletion.handleServerTermination(pairId)
            if (shredded && !userInitiated && name != null) {
                runCatching {
                    PartnerNotifications.notifyPartnershipEnded(
                        context, pairId, name, System.currentTimeMillis(),
                    )
                }.onFailure { Log.w(TAG, "partnership-ended notification failed pairId=$pairId", it) }
            }
            shredded
        },
        ruleChangeTransport = eventProducer::transport,
        stageEvent = eventProducer::stage,
        rotateKeys = { pairId, senderKeyId ->
            sessionKeyManager.rotateIfDue(pairId, senderKeyId, System.currentTimeMillis())
        },
        checkRejections = { pairId, partnerUid -> rejectionChecker.check(partnerUid, pairId) },
        pruneReachability = reachability::prune,
        consumeIdentityRotation = reachability::consumeIdentityRotation,
        checkIn = { force ->
            when (heartbeat.checkIn(force)) {
                PartnerHeartbeatClient.Outcome.FAILED ->
                    diagnostics.record(DiagnosticArea.PARTNER, "heartbeat_failed")
                PartnerHeartbeatClient.Outcome.RESYNCED ->
                    diagnostics.record(DiagnosticArea.PARTNER, "heartbeat_resynced")
                else -> Unit
            }
        },
        evaluateDueStreaks = {
            milestoneAlerter.deliverUnclaimedFor(habitRepository.evaluateDueStreaks())
        },
        pullPartnerEvents = { recipientMailbox.pull().delivered },
        syncAvailabilityConsent = { pairId, enabled -> dms.syncConsent(pairId, enabled) },
        fence = sessionFence,
        resolveRuleLabel = { _, target -> com.example.myexodus.ui.appLabel(context, target) },
    )

    /** Plan Step 8 (§8.10/§8.11): the DMS client half — consent convergence onto the authoritative
     *  pairing document and the coarse connection read the Partner tab renders. Both callables
     *  are the handlers the Firestore-emulator suite drives in `functions/dms.js`. */
    @Provides @Singleton
    fun providePartnerDmsClient(
        @ApplicationContext context: Context,
        resolver: PairUidResolver,
        functions: FirebaseFunctions,
    ): PartnerDmsClient = PartnerDmsClient(
        uid = { resolver.ensureUid() },
        requestConsent = { pairId, enabled ->
            AppCheckInstaller.install(context)
            runCatching {
                val answer = functions.getHttpsCallable("setAvailabilityConsent")
                    .call(mapOf("pairId" to pairId, "enabled" to enabled))
                    .await()
                    .data as? Map<*, *>
                // The handler echoes the pair it wrote; a foreign answer is not an ack.
                answer?.get("pairId") == pairId
            }.onFailure { Log.w(TAG, "setAvailabilityConsent call failed", it) }
                .getOrDefault(false)
        },
        readRemoteStatus = { pairId ->
            AppCheckInstaller.install(context)
            runCatching {
                parsePartnerStatus(
                    functions.getHttpsCallable("readPartnerStatus")
                        .call(mapOf("pairId" to pairId))
                        .await()
                        .data,
                )
            }.onFailure { Log.w(TAG, "readPartnerStatus call failed", it) }
                .getOrNull()
        },
    )

    /**
     * Step 7 sender half: the FGS piggyback and the WorkManager fallback share this one
     * client. The liveness source is the FGS's own confirmation stamp — a check-in run while
     * the service is absent reports UNAVAILABLE, never `ACTIVE` (§8.13). `force` is reserved
     * for the check-ins the plan names; the cadence gate lives inside the client.
     */
    @Provides @Singleton
    fun providePartnerHeartbeatClient(
        @ApplicationContext context: Context,
        storeFactory: AppRulesStoreFactory,
        resolver: PairUidResolver,
        functions: FirebaseFunctions,
    ): PartnerHeartbeatClient = PartnerHeartbeatClient(
        storeFactory = storeFactory,
        uid = { resolver.ensureUid() },
        installId = { PushInstallationRegistrar.installationIdOf() },
        send = { installId, counter ->
            AppCheckInstaller.install(context)
            runCatching {
                parseHeartbeatReply(
                    functions.getHttpsCallable("submitHeartbeat")
                        .call(mapOf("installId" to installId, "counter" to counter))
                        .await()
                        .data,
                )
            }.onFailure { Log.w(TAG, "submitHeartbeat call failed", it) }
                .getOrNull()
        },
        standbyBucket = {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
                null
            } else {
                runCatching {
                    StandbyBucket.fromPlatform(
                        context.getSystemService(UsageStatsManager::class.java).appStandbyBucket,
                    )
                }.getOrNull()
            }
        },
    )

    @Provides @Singleton
    fun provideMonitoringSnapshotRecorder(
        @ApplicationContext context: Context,
        storeFactory: AppRulesStoreFactory,
        db: AccountabilityDatabase,
        diagnostics: DiagnosticsRecorder,
    ): MonitoringSnapshotRecorder = MonitoringSnapshotRecorder(
        storeFactory = storeFactory,
        outbox = db,
        liveness = { EnforcementForegroundService.livenessSnapshot(SystemClock.elapsedRealtime()) },
        // A probe that throws makes the whole set unknown (null): an unreadable grant state
        // must never be journaled as "all revoked".
        capabilities = {
            runCatching {
                buildSet {
                    // Operational availability with the rebind window settled: an unbound
                    // service the platform still grants is transient, not a lost capability
                    // (2026-12-05: an 8 s rebind pair alerted the partner "Accessibility is off").
                    if (isBlockerAccessibilityAvailable(context)) {
                        add(MonitoringCapability.ACCESSIBILITY)
                    }
                    if (context.hasUsageAccess()) add(MonitoringCapability.USAGE_ACCESS)
                    if (OverlayController.overlayPermissionGranted(context)) {
                        add(MonitoringCapability.OVERLAY)
                    }
                    // The tunnel, not the platform consent: consent survives a normal
                    // disconnect, so reading it reported the filter held while the VPN was
                    // off (2026-12-15). Live tunnel or a start-attempt settle window.
                    if (VpnLifecycle.isWebsiteFilterAvailable(context)) {
                        add(MonitoringCapability.WEBSITE_FILTER)
                    }
                }
            }.getOrNull()
        },
        // Only asked when ACCESSIBILITY just dropped: toggle off means the partner must
        // re-enable it; toggle on with the service down is an in-app fault. A probe that
        // throws states nothing, so the body degrades to the neutral copy instead of a guess.
        diagnostics = diagnostics,
        categoriesEnabled = { DomainIntelGate.hasEnabledCategories(context) },
        updateSwapWaived = { accessibilityUpdateSwapWaived(context) },
        accessibilityCause = {
            runCatching {
                if (isBlockerAccessibilityEnabled(context)) {
                    AccessibilityGapCause.SERVICE_DOWN
                } else {
                    AccessibilityGapCause.GRANT_OFF
                }
            }.getOrNull()
        },
    )

    @Provides @Singleton
    fun provideMonitoringSnapshotReceiver(
        storeFactory: AppRulesStoreFactory,
    ): MonitoringSnapshotReceiver = MonitoringSnapshotReceiver(storeFactory)

    @Provides @Singleton
    fun providePartnerPermissionLossReporter(
        @ApplicationContext context: Context,
        enrollmentDao: EnrollmentDao,
        storeFactory: AppRulesStoreFactory,
        diagnostics: DiagnosticsRecorder,
        analytics: ProductAnalytics,
    ): PartnerPermissionLossReporter = PartnerPermissionLossReporter(
        storeFactory = storeFactory,
        enrollmentDao = enrollmentDao,
        notifyLost = { pairId, partnerName, needing, cause ->
            PartnerNotifications.notifyPermissionLost(context, pairId, partnerName, needing, cause)
        },
        diagnostics = diagnostics,
        analytics = analytics,
    )

    @Provides @Singleton
    fun provideRuleControlReceiver(
        storeFactory: AppRulesStoreFactory,
    ): RuleControlReceiver = RuleControlReceiver(storeFactory)

    /** Owner report 2026-10-31: DEBUG-only receive-path breadcrumb (no-op in release). */
    @Provides @Singleton
    fun provideRuleDeliveryTrace(@ApplicationContext context: Context): RuleDeliveryTrace =
        RuleDeliveryTrace(File(context.filesDir, "rule-delivery.log"))

    /**
     * §7 item 10 receive pipeline: dedup (AD-10b), verify-then-decrypt, chain commit with the
     * processed marker in one transaction, AD-18b ack, generic notification (AD-11/NFR2).
     * The ack keys on the FID, fetched at ack time (§8.12) — the same installation identity
     * the push dispatcher multicasts to; a null FID (fetch failed) simply skips the ack and
     * the 30-day cap still bounds retention.
     */
    @Provides @Singleton
    fun providePartnerActivityReceiver(
        storeFactory: AppRulesStoreFactory,
    ): PartnerActivityReceiver = PartnerActivityReceiver(storeFactory)

    /** Partner plans (ADR #193): the receive half of `plan_published` / `plan_progress`. */
    @Provides @Singleton
    fun providePartnerPlanReceiver(
        storeFactory: AppRulesStoreFactory,
        diagnostics: DiagnosticsRecorder,
    ): PartnerPlanReceiver = PartnerPlanReceiver(storeFactory, diagnostics)

    @Provides @Singleton
    fun providePartnerPlanRepository(
        storeFactory: AppRulesStoreFactory,
    ): PartnerPlanRepository = PartnerPlanRepository(storeFactory)

    @Provides @Singleton
    fun provideMailboxMessageHandler(
        @ApplicationContext context: Context,
        db: AccountabilityDatabase,
        firestore: FirebaseFirestore,
        store: ChainStateStore,
        crashReporting: CrashReporting,
        processor: MailboxEventProcessor,
        repair: ChainRepairCoordinator,
        approval: ApprovalFlow,
        deletion: BilateralDeletion,
        activityReceiver: PartnerActivityReceiver,
        planReceiver: PartnerPlanReceiver,
        monitoringReceiver: MonitoringSnapshotReceiver,
        ruleControlReceiver: RuleControlReceiver,
        deliveryTrace: RuleDeliveryTrace,
        enrollmentDao: EnrollmentDao,
        storeFactory: AppRulesStoreFactory,
        permissionLoss: PartnerPermissionLossReporter,
    ): MailboxMessageHandler {
        val processedDao = db.processedEventDao()
        return MailboxMessageHandler(
            processed = processedDao::contains,
            process = processor::process,
            append = { pairId, messageId, signed, atEpochMillis ->
                store.receiveRemote(pairId, signed, messageId, atEpochMillis)
            },
            ack = { recipientUid, messageId ->
                PushInstallationRegistrar.installationIdOf()?.let { installationId ->
                    try {
                        FirestoreSchema.mailboxAckDocument(firestore, recipientUid, messageId, installationId)
                            .set(FirestoreSchema.mailboxAckData())
                            .awaitReportingDenial(crashReporting, "mailbox_ack")
                    } catch (e: FirebaseFirestoreException) {
                        // The ack rule is create-only (AD-18b). A denial therefore usually means
                        // the ack already exists — the processed-but-unacked crash window's
                        // re-delivery — and is "done", not a failure (S49-D3-3). Real transport
                        // errors still propagate to the caller's best-effort log.
                        if (e.code != FirebaseFirestoreException.Code.PERMISSION_DENIED) throw e
                    }
                }
            },
            // Step 13: approval messages own their notifications (ApprovalFlow posts them with
            // the right channel); the generic partner-event post skips those types. The other
            // party's label is read per post so the tray names which partner it concerns, and
            // the decoded payload rides along — a motivational message's own text, or a
            // wire-v2 relapse/milestone's streak name + time (owner mandate 2026-10-04).
            notify = { pairId, messageId, payload ->
                // Plan progress is bookkeeping the author's checklist repaints from — a
                // notification per checked line would be pure noise. Plan publishing DOES
                // notify (the recipient must learn the plan exists), handled below.
                if (payload.type != EventPayload.TYPE_APPROVAL_REQUEST &&
                    payload.type != EventPayload.TYPE_APPROVAL_RESPONSE &&
                    payload.type != PlanWire.TYPE_PLAN_PROGRESS
                ) {
                    enrollmentDao.getByPairId(pairId)?.let { enrollment ->
                        PartnerNotifications.notifyPartnerEvent(
                            context, pairId, displayNameOf(enrollment), payload,
                            eventKey = messageId,
                        )
                    }
                }
            },
            respondToRequest = { pairId, sequence, hash ->
                repair.respondToRequest(pairId, sequence, hash)
            },
            // §8 Step 13: verify -> shred -> ack, inside BilateralDeletion (the ack is only
            // written once the erase completed — AD-13b's no-over-claim rule). #16: the
            // responder must learn the partnership ended — the label is read BEFORE the call,
            // because the shred destroys the enrollment row the name lives on. The post is
            // wrapped so a notification failure can never flip the shred result (that would
            // leave the request unacked and re-deliverable).
            onDeletionRequest = { pairId, messageId, atEpochMillis ->
                val name = runCatching { enrollmentDao.getByPairId(pairId)?.let(::displayNameOf) }.getOrNull()
                val shredded = deletion.handleIncoming(pairId, messageId)
                if (shredded && name != null) {
                    runCatching {
                        PartnerNotifications.notifyPartnershipEnded(context, pairId, name, atEpochMillis)
                    }.onFailure { Log.w(TAG, "partnership-ended notification failed pairId=$pairId", it) }
                }
                shredded
            },
            flagTamperIfRepairing = store::flagTamperIfRepairing,
            onAppended = { pairId, senderKeyId, sequence, payload, serverTs ->
                when (payload.type) {
                    EventPayload.TYPE_APPROVAL_REQUEST ->
                        approval.onRequestAppended(pairId, senderKeyId, sequence, payload, serverTs)
                    EventPayload.TYPE_APPROVAL_RESPONSE ->
                        approval.applyResponse(pairId, payload, serverTs)
                    PlanWire.TYPE_PLAN_PUBLISHED, PlanWire.TYPE_PLAN_PROGRESS ->
                        planReceiver.applyAppended(pairId, payload)
                    // Non-activity types classify to NotActivity inside and are left untouched.
                    else -> activityReceiver.applyAppended(pairId, payload, sequence)
                }
            },
            // Step 7 receive half: a monitoring snapshot is recipient-local state, not an
            // alert — it never reaches the notification path. A rule lifecycle body is both:
            // the feed row (RuleControlReceiver) plus an alert (owner report 2026-10-31 —
            // "added a partner to a rule, the partner saw nothing"). Notify only when a row was
            // actually stored, so a mailbox redelivery cannot double-post.
            onAccountabilityEvent = { pairId, senderKeyId, event, _ ->
                val lost = monitoringReceiver.onEvent(pairId, senderKeyId, event)
                // Owner directive 2026-11-10: a grant the other phone lost only alerts when
                // a rule assigned to this partner needs it. The feed is this device's rule
                // state; a lost grant no live rule relies on stays silent.
                permissionLoss.report(
                    pairId,
                    event.eventId,
                    event.occurredAtMinute,
                    lost,
                    event.accessibilityCause,
                )
                val change = event.ruleChange
                val traced = event.kind == AccountabilityEventKind.RULE_CONTROL
                if (traced) {
                    deliveryTrace.record(
                        pairId,
                        event.eventId,
                        "stage=received change=${change?.wire ?: "-"} " +
                            "label=${event.ruleIdentity?.label ?: "-"}",
                    )
                }
                val stored = runCatching { ruleControlReceiver.onEvent(pairId, event) }
                    .onFailure { Log.w(TAG, "rule change store failed pairId=$pairId", it) }
                    .getOrDefault(false)
                if (traced) deliveryTrace.record(pairId, event.eventId, "stage=stored stored=$stored")
                if (stored && change != null) {
                    val enrollment = enrollmentDao.getByPairId(pairId)
                    if (enrollment == null) {
                        if (traced) {
                            deliveryTrace.record(
                                pairId, event.eventId, "stage=notify notify=skipped no-enrollment",
                            )
                        }
                    } else {
                        runCatching {
                            PartnerNotifications.notifyRuleChanged(
                                context, pairId, displayNameOf(enrollment), change,
                                event.ruleIdentity, event.eventId,
                                occurredAtMs = event.occurredAtMinute * 60_000L,
                            )
                        }.onSuccess {
                            if (traced) deliveryTrace.record(pairId, event.eventId, "stage=notify notify=posted")
                        }.onFailure {
                            Log.w(TAG, "rule change notification failed pairId=$pairId", it)
                            if (traced) {
                                deliveryTrace.record(
                                    pairId,
                                    event.eventId,
                                    "stage=notify notify=failed ${it.javaClass.simpleName}",
                                )
                            }
                        }
                    }
                }
            },
        )
    }

    @Provides @Singleton
    fun provideFirestoreMailboxReceiver(
        firestore: FirebaseFirestore,
        enrollmentDao: EnrollmentDao,
        store: ChainStateStore,
        keystore: AccountabilityKeyStore,
        cekDerivation: CekDerivation,
        sessionKeyManager: SessionKeyManager,
        handler: MailboxMessageHandler,
    ): FirestoreMailboxReceiver = FirestoreMailboxReceiver(
        enrollmentDao = enrollmentDao,
        store = store,
        keystore = keystore,
        cekDerivation = cekDerivation,
        sessionKeyManager = sessionKeyManager,
        handler = handler,
        queryMailbox = { myUid, afterEpochMillis, limit ->
            FirestoreSchema.mailboxDocsAfter(firestore, myUid, afterEpochMillis, limit)
        },
        fetchMessage = { myUid, messageId ->
            FirestoreSchema.mailboxDoc(firestore, myUid, messageId)
        },
    )
}

/** §4.3 nudge document → the inbox seam's record. Every field is cast defensively: a
 *  wrong-typed or missing field degrades to null, and the repository treats the document as
 *  unreadable rather than trusting it. */
private fun nudgeDocOf(snapshot: DocumentSnapshot): NudgeInboxRepository.NudgeDoc =
    NudgeInboxRepository.NudgeDoc(
        nudgeId = snapshot.id,
        senderUid = snapshot.get("senderUid") as? String,
        envelope = snapshot.get("envelope") as? String,
        createdAtMs = (snapshot.get("createdAtMs") as? Number)?.toLong(),
        expiresAtMillis = nudgeExpiryMillisOf(snapshot.get("expiresAt")),
        suppressed = snapshot.get("suppressedAt") != null,
        acked = snapshot.get("ackedAt") != null,
    )

/** A wrong-typed `expiresAt` must degrade to null, never throw: [nudgeDocOf] runs inside a
 *  Firestore snapshot listener, and a RuntimeException there reaches the main-thread executor
 *  uncaught — the SDK's typed getter throws instead of returning null (finding #64). */
internal fun nudgeExpiryMillisOf(value: Any?): Long? = (value as? Timestamp)?.toDate()?.time
