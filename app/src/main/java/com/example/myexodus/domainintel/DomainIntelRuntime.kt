package com.example.myexodus.domainintel

import android.content.Context
import android.os.Build
import android.provider.Settings
import android.util.Log
import com.example.myexodus.BuildConfig
import com.example.myexodus.blocking.RulesSnapshotPublisher
import com.example.myexodus.browser.policy.enqueueBrowserPolicyPublishNow
import com.example.myexodus.contentprotection.SafeSearchSettings
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.domainusage.PublicSuffixList
import com.example.myexodus.data.db.entity.DomainDatasetActivation
import com.example.myexodus.data.db.entity.GlobalCategoryPreference
import androidx.core.content.edit
import com.example.myexodus.telemetry.DiagnosticsRecorder
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import java.security.MessageDigest
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * The plan §4.6 policy build coordinator plus everything the DNS stage needs from it:
 * serialized generation-aware snapshot publication, the §4.7 short-lived decision cache,
 * the §4.10 local daily aggregates, and a status flow a UI can show truthfully.
 *
 * Concurrency model: `dnsExecutor` is the only place the request-path database work runs
 * (plan §8: "Run database queries on a bounded IO executor, not on the VPN packet reader
 * thread"). The engine hands each `NO_MATCH` DNS query to it while any category is
 * enforceable; `classify` may be called from its threads or from the sinkhole's DNS receive
 * threads, both of which are off the TUN pump thread. [noteCategorySite] is called from the
 * accessibility service only after the visited page host is confirmed.
 *
 * The signed dataset channel's transport lives in [DatasetUpdater]; this class only consumes
 * its persisted results (kill switch, clock trust, metadata expiry) when building the policy.
 */
@Singleton
class DomainIntelRuntime @Inject constructor(
    @ApplicationContext private val context: Context,
    private val storeFactory: AppRulesStoreFactory,
    private val rulesPublisher: RulesSnapshotPublisher,
    private val fixtureInstaller: FixtureDatasetInstaller,
    private val diagnostics: DiagnosticsRecorder,
    private val updateState: DatasetUpdateState,
    private val activationMac: DatasetStateMac,
    private val psl: PublicSuffixList,
    private val safeSearchSettings: SafeSearchSettings,
) {

    companion object {
        const val TAG = "MyExodusDomainIntel"
        const val DATASET_DIR = "domain_intel"

        /** Scope-confirmation copy version the UI must have shown before an opt-in is stored. */
        const val CONSENT_VERSION = 1

        /** §4.10 event schema version written with every daily aggregate. v2 = the count is
         *  distinct blocked websites, not DNS requests (owner directive 2026-12-15). */
        const val EVENT_SCHEMA_VERSION = 2

        /** §4.7 "configured short TTL" for the classification decision cache. */
        const val DECISION_TTL_MS = 60_000L
        private const val DECISION_CACHE_MAX = 2048
        private const val IDENTITY_PREFS = "domain_intel_identity"
        private const val KEY_INSTALLATION_ID = "installation_id"
        private const val MAX_BUILD_ROUNDS = 3
        private val EMPTY = IntArray(0)
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val rebuildMutex = Mutex()
    private val loadRequested = AtomicBoolean(false)
    private val identityPrefs by lazy {
        context.getSharedPreferences(IDENTITY_PREFS, Context.MODE_PRIVATE)
    }
    private val lastClosedDay = AtomicLong(0)

    /** Bumped before any policy-affecting write; a candidate built under an old value is
     *  discarded at publication (plan §4.6). */
    private val policyGeneration = AtomicLong(1)

    /** Bumped before a dataset-activation commit; same discard rule. */
    private val datasetGeneration = AtomicLong(0)

    @Volatile private var snapshot: DomainPolicySnapshot? = null

    /** FR-16: STARTING until the first build publishes a real reading. */
    private val _status = MutableStateFlow(DomainIntelStatus.STARTING)
    val status: StateFlow<DomainIntelStatus> = _status.asStateFlow()

    /** FR-17: dataset freshness as of the last publish (FRESH/STALE/INVALID/MISSING/NONE). */
    @Volatile private var lastFreshness: String = "NONE"

    /** The facts a protection heartbeat reports; STARTING is filtered by the caller. */
    data class ProtectionFacts(
        val datasetSequence: Long,
        val policyGeneration: Long,
        val freshness: String,
    )

    fun protectionFacts(): ProtectionFacts = snapshot?.let {
        ProtectionFacts(it.datasetSequence, it.policyGeneration, lastFreshness)
    } ?: ProtectionFacts(0, 0, "NONE")

    /** Startup hash verification is once per immutable file per process, not per rebuild. */
    private val verifiedHashes = java.util.Collections.synchronizedSet(HashSet<String>())

    private class CachedDecision(val categories: IntArray, val expiresAtMs: Long)
    private val decisions = ConcurrentHashMap<String, CachedDecision>()

    /**
     * Bounded request-path executor (§8). Two threads: one classification task at a time is
     * microseconds; the second slot keeps a slow first (cold page cache) lookup from queuing
     * every later query behind it. Threads are named for support logs.
     */
    val dnsExecutor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
        Thread(runnable, "domainintel-dns").apply { isDaemon = true }
    }
    private val dnsDispatcher = dnsExecutor.asCoroutineDispatcher()

    /** Cheap volatile gate the sinkhole checks per query; false = forward as before. */
    val enforceableNow: Boolean
        get() = snapshot.let { it != null && it.hasEnabledCategories && it.datasetUsable }

    /**
     * Content-level plan §8.3 SafeSearch gate: the DNS SafeSearch mapping tier runs only
     * while the user's explicit Adult content category opt-in is on (FR-01: existing
     * user-selected categories; no inferred opt-in). Independent of dataset usability — the
     * mapping manifest needs no dataset.
     */
    val safeSearchActive: Boolean
        get() = snapshot?.isCategoryEnabled(CategoryTaxonomy.ADULT) == true

    /**
     * Owner directive 2026-12-21: the YouTube Strict provider inside the SafeSearch tier has
     * its own default-on switch; off leaves the other providers enforced.
     */
    var youtubeRestricted: Boolean
        get() = safeSearchSettings.youtubeRestricted
        set(value) {
            safeSearchSettings.youtubeRestricted = value
            // The browser policy mirrors the phone toggle; the publisher skips a revision
            // when the projected content is unchanged.
            enqueueBrowserPolicyPublishNow(context)
        }

    /** True when a dataset snapshot is published — raw classification is possible. */
    val classificationReady: Boolean
        get() = snapshot?.datasetUsable == true

    /** Ensures the first policy build ran before a caller computes a recipient map from
     *  [classifyAny]; one serialized round is enough even when it fails (a degraded snapshot
     *  is still published). */
    suspend fun awaitPolicy() {
        ensureLoaded()
        if (snapshot == null) withContext(Dispatchers.IO) { rebuildOnce() }
    }

    fun datasetDir(): File = File(context.filesDir, DATASET_DIR)

    fun datasetFile(name: String): File = File(datasetDir(), name)

    /** Idempotent app-scoped kick; the VPN service calls this from onCreate. */
    fun ensureLoaded() {
        if (loadRequested.compareAndSet(false, true)) requestRebuild()
    }

    /** Schedule a serialized rebuild (generation rules inside). */
    fun requestRebuild() {
        scope.launch { rebuildOnce() }
    }

    private suspend fun rebuildOnce() = rebuildMutex.withLock {
        // §4.8/§8.10 local half: the bundled seed installs once, before the first build reads
        // the activation row; afterwards this is one null-check per rebuild.
        runCatching { fixtureInstaller.installIfNeeded() }
            .onFailure { Log.w(TAG, "fixture install failed: ${it.javaClass.simpleName}") }
        var round = 0
        while (true) {
            val gen = policyGeneration.get()
            val datasetGen = datasetGeneration.get()
            val built = buildCandidate(gen)
            val stale = policyGeneration.get() != gen || datasetGeneration.get() != datasetGen
            if (!stale || ++round >= MAX_BUILD_ROUNDS) {
                publish(built)
                return@withLock
            }
            built.snapshot.close() // discarded before publication (§4.6)
        }
    }

    private class Built(
        val snapshot: DomainPolicySnapshot,
        val status: DomainIntelStatus,
        val freshness: String,
    )

    private suspend fun buildCandidate(gen: Long): Built {
        val now = System.currentTimeMillis()
        val read = runCatching {
            storeFactory.open()?.domainIntelDao()?.let { dao -> dao.preferences() to dao.activation() }
        }
        val pair = read.getOrNull()
        if (pair == null) {
            val degraded = DomainPolicySnapshot(gen, 0, "", CategoryTaxonomy.VERSION, EMPTY, null, now)
            degraded.policyUnavailable = true
            return Built(degraded, DomainIntelStatus.DEGRADED_POLICY_UNAVAILABLE, "NONE")
        }
        val enabledIds = pair.first
            .filter { it.globalCategoryBlockEnabled }
            .map { it.categoryId }
            .sorted()
            .toIntArray()
        val activation = pair.second
        if (activation == null) {
            val snap = DomainPolicySnapshot(gen, 0, "", CategoryTaxonomy.VERSION, enabledIds, null, now)
            val status = if (enabledIds.isEmpty()) DomainIntelStatus.STOPPED
                         else DomainIntelStatus.DEGRADED_DATASET_MISSING
            return Built(snap, status, "NONE")
        }
        // §8.10: the committed row's Keystore MAC (when present) and the file hash are checked
        // before use (hash once per file per process; files are immutable and uniquely named).
        val macTampered = activation.stateMac.isNotBlank() &&
            activationMac.verify(activation) == DatasetStateMac.Check.MISMATCH
        // §8.11: a signed revocation/kill covers the active snapshot; local rules still run.
        val remoteBlocked = updateState.remoteBlocked(activation.activeSequence)
        val file = datasetFile(activation.activeFileName)
        val fileOk = hashVerified(file, activation.activeHash)
        // Opened even with zero opt-ins — FR-03 suggestions need the index — except when a
        // remote kill disables the global feature entirely or the row failed its MAC.
        val dataset = if (!macTampered && !remoteBlocked && fileOk) {
            DomainDataset.open(file, activation.activeSequence)
        } else {
            null
        }
        val snap = DomainPolicySnapshot(
            policyGeneration = gen,
            datasetSequence = activation.activeSequence,
            datasetHash = activation.activeHash,
            taxonomyVersion = activation.taxonomyVersion,
            enabledCategoryIds = enabledIds,
            dataset = dataset,
            builtAtUtc = now,
        )
        // §4.9: signed expiry is checked against the trusted clock (wall clock + last trusted
        // server date); a backward clock move marks TIME_UNTRUSTED. Both only degrade
        // visibility — last-known-good stays enforced.
        val effectiveNow = maxOf(now, updateState.serverDateUtc)
        val stale = activation.metadataExpiresAtUtc > 0 &&
            (effectiveNow >= activation.metadataExpiresAtUtc || updateState.timeUntrusted)
        val status = when {
            enabledIds.isEmpty() -> DomainIntelStatus.STOPPED
            remoteBlocked -> DomainIntelStatus.REMOTE_DISABLED
            macTampered || dataset == null -> DomainIntelStatus.DEGRADED_DATASET_INVALID
            stale -> DomainIntelStatus.DEGRADED_STALE_DATASET
            // §8.8: strict Private DNS (DoT) bypasses UDP-53 inspection; port 853 is never
            // blocked, so the state is surfaced instead of blocking anything.
            strictPrivateDnsActive() -> DomainIntelStatus.DEGRADED_PRIVATE_DNS
            else -> DomainIntelStatus.ACTIVE_UDP_DNS_ONLY
        }
        // FR-17: what the consented partner sees about the dataset, independent of the state.
        val freshness = when {
            macTampered -> "INVALID"
            !fileOk -> "MISSING"
            stale -> "STALE"
            else -> "FRESH"
        }
        return Built(snap, status, freshness)
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun hashVerified(file: File, expected: String): Boolean {
        if (expected.isBlank() || !file.isFile) return false
        val cacheKey = file.name + ":" + expected
        if (verifiedHashes.contains(cacheKey)) return true
        val actual = runCatching { sha256(file) }.getOrNull() ?: return false
        if (!actual.equals(expected, ignoreCase = true)) {
            Log.w(TAG, "dataset hash mismatch — refusing to activate")
            return false
        }
        verifiedHashes.add(cacheKey)
        return true
    }

    /** Literal key: the Settings.Global constant was trimmed from the compileSdk 37 stubs. */
    private fun strictPrivateDnsActive(): Boolean = runCatching {
        Build.VERSION.SDK_INT >= 28 &&
            Settings.Global.getString(context.contentResolver, "private_dns_mode") == "hostname"
    }.getOrDefault(false)

    private fun publish(built: Built) {
        val previous = snapshot
        snapshot = built.snapshot
        previous?.close()
        decisions.clear()
        lastFreshness = built.freshness
        _status.value = built.status
        DomainIntelGate.publish(
            context,
            if (built.snapshot.hasEnabledCategories && built.snapshot.datasetUsable) {
                built.snapshot.enabledCategoryCount
            } else {
                0
            },
        )
        Log.i(TAG, "policy v${built.snapshot.policyGeneration} ds=${built.snapshot.datasetSequence} " +
            "enabled=${built.snapshot.enabledCategoryCount} status=${built.status}")
    }

    /**
     * §4.7 classification: cached by normalized-in-lookup QNAME + QTYPE + dataset sequence +
     * policy generation + local-rule generation; the cache is cleared on every publish and a
     * hit older than [DECISION_TTL_MS] is never used. Callers must have already established
     * that no local rule decided this query.
     */
    fun classify(rawHost: String, qtype: Int): IntArray {
        val snap = snapshot ?: return EMPTY
        if (!snap.hasEnabledCategories || !snap.datasetUsable) return EMPTY
        val key = rawHost + "|" + qtype + "|" + snap.policyGeneration + "|" +
            snap.datasetSequence + "|" + rulesPublisher.snapshot.version
        val now = System.currentTimeMillis()
        decisions[key]?.let { hit ->
            if (now < hit.expiresAtMs) return hit.categories
            decisions.remove(key, hit)
        }
        val matched = snap.lookupEnabledCategories(rawHost)
        if (decisions.size >= DECISION_CACHE_MAX) decisions.clear()
        decisions[key] = CachedDecision(matched, now + DECISION_TTL_MS)
        return matched
    }

    /** Raw classification for FR-03 suggestions (ignores opt-ins; dataset must be installed). */
    fun classifyAny(rawHost: String): IntArray = snapshot?.lookupAnyCategories(rawHost) ?: EMPTY

    /**
     * Schema v2 (owner directive 2026-12-15): counts one distinct blocked website — the
     * registrable domain of the confirmed page host — once per enabled category per UTC day.
     * Called from the accessibility service only after the browser's page host matched the
     * blocked query; raw DNS subresources never reach this. Nothing is uploaded here: the
     * hostname is hashed into the local dedupe ledger only (AR-07).
     */
    fun noteCategorySite(rawPageHost: String) {
        val snap = snapshot ?: return
        if (!snap.hasEnabledCategories || !snap.datasetUsable) return
        val matched = snap.lookupEnabledCategories(rawPageHost)
        if (matched.isEmpty()) return
        val host = DomainNormalizer.normalize(rawPageHost) ?: return
        val site = psl.registrableDomain(host) ?: return
        val siteHash = MessageDigest.getInstance("SHA-256")
            .digest(site.toByteArray())
            .joinToString("") { "%02x".format(it) }
        val ids = matched.copyOf()
        val taxonomyVersion = snap.taxonomyVersion
        val policyGen = snap.policyGeneration
        val datasetSeq = snap.datasetSequence
        scope.launch(dnsDispatcher) {
            runCatching { recordSite(ids, site, siteHash, taxonomyVersion, policyGen, datasetSeq) }
                .onFailure { Log.w(TAG, "site count write failed: ${it.javaClass.simpleName}") }
        }
    }

    private suspend fun recordSite(
        ids: IntArray,
        site: String,
        siteHash: String,
        taxonomyVersion: Int,
        policyGen: Long,
        datasetSeq: Long,
    ) {
        val dao = storeFactory.open()?.domainIntelDao() ?: return
        val today = LocalDate.now(ZoneOffset.UTC).toString()
        val epochDay = LocalDate.parse(today).toEpochDay()
        if (lastClosedDay.getAndSet(epochDay) != epochDay) {
            dao.closeDaysBefore(today) // §4.10: a past UTC day never mutates once closed
            // §8.12: rows are kept at most 30 days, whatever their upload state is.
            val shared = dao.preferences().filter { it.shareWithPartner }.map { it.categoryId }
            retainCategoryEvents(dao, diagnostics, shared)
        }
        val now = System.currentTimeMillis()
        val installationId = installationId()
        var count: Long? = null
        for (id in ids) {
            val stored = dao.recordCategorySite(
                installationId = installationId,
                categoryId = id,
                utcDate = today,
                siteHash = siteHash,
                taxonomyVersion = taxonomyVersion,
                now = now,
                policyGeneration = policyGen,
                datasetSequence = datasetSeq,
                appVersion = BuildConfig.VERSION_NAME,
                schemaVersion = EVENT_SCHEMA_VERSION,
            )
            if (stored != null) count = stored
        }
        Log.i(
            TAG,
            "category site host=$site cats=${ids.joinToString(",")} day=$today " +
                "count=${count ?: "duplicate"}",
        )
    }

    /**
     * The FID, so local daily rows and the server's installation registration share one
     * identity (§4.10's deviceInstallationId). Only when the FID cannot be fetched (offline
     * first run) does a persisted local UUID stand in — those rows can never upload (the
     * server only knows the registered FID) and age out of the queue; the count itself is
     * never lost from the local aggregates.
     */
    private suspend fun installationId(): String {
        com.example.myexodus.accountability.sync.PushInstallationRegistrar.installationIdOf()
            ?.let { return it }
        identityPrefs.getString(KEY_INSTALLATION_ID, null)?.let { return it }
        val id = UUID.randomUUID().toString()
        // apply() is enough: a lost write only mints a fresh stand-in id for rows that can
        // never upload anyway (the server only knows the FID).
        identityPrefs.edit { putString(KEY_INSTALLATION_ID, id) }
        return id
    }

    // ---- consent and preference writes (UI surface) ----

    suspend fun preferences(): List<GlobalCategoryPreference> =
        storeFactory.withVaultSuspend { it.domainIntelDao().preferences() } ?: emptyList()

    suspend fun activation(): DomainDatasetActivation? =
        storeFactory.withVaultSuspend { it.domainIntelDao().activation() }

    /**
     * FR-04 explicit opt-in/out. The generation bump happens BEFORE the commit so a rebuild
     * already in flight can never publish a candidate that predates the user's change; the
     * returned Boolean is true only after a publish reflecting the change has happened.
     */
    suspend fun setCategoryBlockEnabled(categoryId: Int, enabled: Boolean): Boolean {
        policyGeneration.incrementAndGet()
        val ok = storeFactory.withVaultSuspend { store ->
            store.domainIntelDao().setCategoryBlockEnabled(
                categoryId = categoryId,
                taxonomyVersion = CategoryTaxonomy.VERSION,
                enabled = enabled,
                consentVersion = CONSENT_VERSION,
                now = System.currentTimeMillis(),
            )
        } != null
        if (ok) enqueueBrowserPolicyPublishNow(context)
        withContext(Dispatchers.IO) { rebuildOnce() }
        return ok
    }

    /** Partner sharing is independent of blocking (AR-01); no policy rebuild needed. The
     *  server mirror is what applies revocation, so every change syncs immediately (AR-09). */
    suspend fun setCategorySharing(categoryId: Int, share: Boolean): Boolean {
        val ok = storeFactory.withVaultSuspend { store ->
            store.domainIntelDao().setCategorySharing(
                categoryId = categoryId,
                share = share,
                consentVersion = CONSENT_VERSION,
                now = System.currentTimeMillis(),
            )
        } != null
        if (ok) enqueueCategorySyncNow(context)
        return ok
    }

    /** FR-17: sharing the protection status is its own consent. The mirror reaches the
     *  server immediately (a revocation deletes the status row there), and enabling sends the
     *  initial heartbeat (§6.1 step 8). */
    suspend fun setProtectionSharing(enabled: Boolean): Boolean {
        val ok = storeFactory.withVaultSuspend { store ->
            store.domainIntelDao().setProtectionSharing(
                enabled = enabled,
                consentVersion = CONSENT_VERSION,
                now = System.currentTimeMillis(),
            )
        } != null
        if (ok) {
            enqueueCategorySyncNow(context)
            if (enabled) enqueueProtectionHeartbeatNow(context)
        }
        return ok
    }

    suspend fun setAgeVerified(verified: Boolean): Boolean {
        val ok = storeFactory.withVaultSuspend { store ->
            store.domainIntelDao().setAgeVerified(
                verified = verified,
                consentVersion = CONSENT_VERSION,
                now = System.currentTimeMillis(),
            )
        } != null
        if (ok) enqueueCategorySyncNow(context)
        return ok
    }

    /**
     * §4.8 step 8: pointer + anti-rollback high-water in one transaction, then in-memory
     * publication. Callers (the signed updater, the bundled installer) verify the file and
     * compute the §4.8 state MAC before this; a blank MAC is the bundled installer's path.
     */
    suspend fun commitActivation(
        fileName: String,
        sequence: Long,
        hash: String,
        metadataExpiresAtUtc: Long,
        taxonomyVersion: Int,
        stateMac: String = "",
    ): Boolean {
        datasetGeneration.incrementAndGet()
        policyGeneration.incrementAndGet()
        val committed = storeFactory.withVaultSuspend { store ->
            store.domainIntelDao().commitActivation(
                fileName = fileName,
                sequence = sequence,
                hash = hash,
                schemaVersion = DomainDataset.SCHEMA_VERSION,
                taxonomyVersion = taxonomyVersion,
                metadataExpiresAtUtc = metadataExpiresAtUtc,
                now = System.currentTimeMillis(),
                stateMac = stateMac,
            )
        } ?: false
        if (committed) withContext(Dispatchers.IO) { rebuildOnce() }
        return committed
    }
}
