package com.example.myexodus.vpn

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.VpnService
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.Settings
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import android.util.Log
import androidx.core.app.NotificationCompat
import com.example.myexodus.BuildConfig
import com.example.myexodus.MainActivity
import com.example.myexodus.R
import com.example.myexodus.blocking.BlockerAccessibilityService
import com.example.myexodus.blocking.RulesSnapshotPublisher
import com.example.myexodus.blocking.SnapshotState
import com.example.myexodus.contentprotection.NetworkSafeSearchController
import com.example.myexodus.contentprotection.SafeSearchManifest
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.domainintel.DomainIntelRuntime
import com.example.myexodus.domainintel.enqueueProtectionHeartbeatNow
import com.example.myexodus.domainusage.ClientDataResult
import com.example.myexodus.domainusage.DnsQueryResult
import com.example.myexodus.domainusage.DomainRuleProvider
import com.example.myexodus.domainusage.DomainUsageEngine
import com.example.myexodus.domainusage.DomainUsageHost
import com.example.myexodus.domainusage.EngineMode
import com.example.myexodus.domainusage.FlowControl
import com.example.myexodus.domainusage.FlowOwner
import com.example.myexodus.domainusage.FlowTap
import com.example.myexodus.domainusage.OwnedBytes
import com.example.myexodus.domainusage.PassThroughTap
import com.example.myexodus.domainusage.UdpAdmission
import com.example.myexodus.notifications.NotificationTapTarget
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.diagnosticsRecorderOrNull
import dagger.hilt.android.AndroidEntryPoint
import java.io.Closeable
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.Random
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.inject.Inject
import kotlin.concurrent.thread
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Slice 3 VPN PoC spike (plan §7 step 3, §8.4) — full-tunnel DNS sinkhole:
 *  - TUN 192.0.2.1/32 + fd00:14:14::1/128, routes 0.0.0.0/0 + ::/0, MTU 1500 (ADR #186),
 *    addDnsServer() advertising resolvers on the TUN subnet (plan §6).
 *    TUN_V4 is TEST-NET (RFC 5737), never used on real networks: on the X6532 the
 *    carrier APN (ccmni1) owns a kernel 10.0.0.0/8 route, so a 10.x TUN address
 *    (and its DNS-server traffic) is hijacked away from the TUN; 192.0.2.1 is
 *    immune to every LAN/carrier collision by reservation.
 *  - DNS design (OEM-independent, no privileged ports): the advertised resolvers
 *    (192.0.2.53 / fd00:14:14::53) are on the TUN subnet but are NOT TUN addresses,
 *    so the resolver's queries take the full-tunnel default route INTO the TUN
 *    device and hit handleDns. A query to a TUN's OWN address is delivered locally
 *    by the kernel and never traverses the TUN — and a local port-53 listener is
 *    EACCES on OEM builds with ip_unprivileged_port_start > 0 (XOS sets 1024).
 *  - UDP/53: blocked qnames answered locally with NXDOMAIN; mapped SafeSearch owner names are
 *    answered with a synthesized CNAME/NODATA while the Adult-category opt-in is on
 *    (content-level plan §8.3); all other queries forwarded to
 *    upstream resolvers over protect()-ed sockets with network-DNS fallback, bounded retry
 *    and a local SERVFAIL on exhaustion (ADR #318); replies re-addressed and keyed by
 *    transaction id.
 *  - Everything else (all non-53 traffic, including TCP) is forwarded byte-for-byte over
 *    protect()-ed sockets (transparent TCP relay with per-flow workers) so the device's
 *    general connectivity is preserved — the plan's hard requirement, §8.4.
 *  - Private DNS (DoT) detected via Settings.Global at start; reported, not intercepted.
 *  - onRevoke: state REVOKED + notification that is replaced in place once the tunnel is back,
 *    no auto-rebind (plan §8.4).
 *
 * Engine scope (Slice 4, plan §8.4): STOPPED/STARTING/ACTIVE/DEGRADED/FAILED/REVOKED health
 * machine classified by [EngineHealth] — "VPN interface up" and "filtering functioning" are
 * checked independently; ACTIVE requires TUN up AND both DNS loops alive AND policy loaded AND
 * no Private DNS bypass. Blocked domains come from the policy snapshot (Room WEBSITE rules via
 * [RulesSnapshotPublisher]) — see [DomainBlocklist] for matching semantics and its documented
 * ceilings (no time-window evaluation at DNS layer; path-pinned rules are the Accessibility
 * engine's job). TCP/53 and TCP/853 ride the transparent relay byte-for-byte (no TCP-DNS
 * parsing); ICMP and IP fragments are dropped. The relay's device-facing send side honours the
 * device's advertised window and retransmits unacknowledged segments ([TcpSendWindow], ADR #175);
 * the engine's inspection hold is the only device-side buffering.
 */
enum class VpnEngineState { STOPPED, STARTING, ACTIVE, DEGRADED, FAILED, REVOKED }

@AndroidEntryPoint
class DnsSinkholeVpnService : VpnService() {

    @Inject lateinit var publisher: RulesSnapshotPublisher
    @Inject lateinit var engine: DomainUsageEngine
    @Inject lateinit var ruleProvider: DomainRuleProvider
    @Inject lateinit var usageHost: DomainUsageHost
    @Inject lateinit var storeFactory: AppRulesStoreFactory
    @Inject lateinit var domainIntel: DomainIntelRuntime

    companion object {
        const val TAG = "MyExodusVpn"
        const val ACTION_START = "com.example.myexodus.vpn.START"
        const val ACTION_STOP = "com.example.myexodus.vpn.STOP"
        const val TUN_V4 = "192.0.2.1" // TEST-NET: see class doc — a 10.x TUN collided with the carrier APN on X6532 NOSONAR
        const val TUN_V6 = "fd00:14:14::1" // NOSONAR: TUN-local ULA, by design
        // Advertised DNS server: on the TUN subnet but NOT a TUN address, so the resolver's
        // queries route into the TUN device (a query to a TUN's own address is delivered
        // locally instead, and binding port 53 is EACCES on XOS: ip_unprivileged_port_start=1024).
        const val DNS_V4 = "192.0.2.53" // NOSONAR: TEST-NET sinkhole resolver, by design
        const val DNS_V6 = "fd00:14:14::53" // NOSONAR: TUN-local ULA, by design
        const val UPSTREAM_DNS_V4 = "8.8.8.8" // NOSONAR: documented upstream resolver
        const val UPSTREAM_DNS_V6 = "2001:4860:4860::8888" // NOSONAR: documented upstream resolver
        const val FLOW_IDLE_SWEEP_MS = 300_000L

        /** Retry-watchdog tick; the per-query cadence is [DnsUpstreamPolicy.RETRY_INTERVAL_MS]. */
        const val DNS_RETRY_TICK_MS = 250L

        /** Clean window before a down upstream family reads healthy again (ADR #339). */
        const val UPSTREAM_RECOVERY_HOLD_MS = 30_000L

        /** Network-DNS fallback cache: DNS bursts must not repeat binder round-trips per query. */
        const val NETWORK_DNS_TTL_MS = 15_000L

        /** Observability directive 2026-12-22: cadence of the closed-token DNS health row. */
        const val DNS_COUNTERS_PERIOD_MS = 6 * 60 * 60 * 1000L

        /** Bounded upstream reads: an idle flow still gets its hole-repair timer run. */
        const val RELAY_READ_TIMEOUT_MS = 1_000

        /** Window-full polling slice on the relay thread (never a busy wait). */
        const val SEND_WAIT_SLICE_MS = 100L

        /** Bounded wait for the tail to be acknowledged before FIN + teardown. */
        const val FIN_DRAIN_MS = 2_000L
        const val DRAIN_POLL_MS = 50L

        /** Idle poll slice before re-checking `running` (data wakes the poll immediately). */
        const val TUN_POLL_TIMEOUT_MS = 250L

        /** Backoff when the TUN read returns 0 (non-blocking fd EAGAIN, ADR #347). */
        const val TUN_ZERO_READ_BACKOFF_MS = 10L

        /** SOS §8.13: GMS is disallowed from the TUN so FCM push delivery is never
         *  sinkholed (no runtime permission needed for a disallow entry). */
        const val GMS_PACKAGE = "com.google.android.gms"

        /** Shared by the revoke spike and its recovery replacement so recovery updates in place. */
        private const val VPN_SPIKE_NOTIFICATION_ID = 1
        private const val VPN_SPIKE_CHANNEL = "vpn_spike"

        @Volatile var state: VpnEngineState = VpnEngineState.STOPPED; private set
        @Volatile var stateChangedAtElapsedRealtime: Long = 0L; private set
        @Volatile var reason: String = ""; private set
        /** Last [EngineHealth] code; companion-read by the protection heartbeat (ADR #355). */
        @Volatile var healthCode: String = ""; private set
        @Volatile var privateDnsMode: String = ""; private set
        @Volatile var privateDnsSpecifier: String = ""; private set

        private val isnRandom = Random()

        /** Single write point for [state] so the last transition stamp never drifts from it. */
        private fun setState(newState: VpnEngineState) {
            if (state == newState) return
            state = newState
            stateChangedAtElapsedRealtime = SystemClock.elapsedRealtime()
        }
    }

    private val flows = ConcurrentHashMap<String, TcpFlow>()
    private val udpFlows = ConcurrentHashMap<String, UdpFlow>()

    /** ADR #189: per-flow owner lookup, initialized on the first relayed flow after onCreate. */
    private val flowOwners by lazy { FlowOwnerClassifier(this) }
    private val diagnostics by lazy { diagnosticsRecorderOrNull(this) }
    private val pendingDns = ConcurrentHashMap<String, PendingDns>()

    /**
     * Observability directive 2026-12-22: 6 h DNS health counters, emitted as one ledger row.
     * INV-7: counts and a derived average only — never names, addresses, or per-query rows.
     * shortcut: counters reset when the service stops (periodic row only while running);
     * upgrade if per-session totals ever matter.
     */
    private val dnsQueries = AtomicLong()
    private val dnsAnswered = AtomicLong()
    private val dnsRetried = AtomicLong()
    private val dnsExhaustedCount = AtomicLong()
    private val dnsLatencyCount = AtomicLong()
    private val dnsLatencySumMs = AtomicLong()
    private val dnsNetCacheHits = AtomicLong()
    private val dnsNetCacheMisses = AtomicLong()
    /** ADR #356: answers accepted from an earlier candidate after the retry moved on. */
    private val dnsLate = AtomicLong()
    @Volatile private var dnsCountersSinceMs = SystemClock.elapsedRealtime()

    /**
     * Support report 2027-01-02: per-segment flow rows (`flow_unknown_rst` 344 in 3 h) cycled
     * the 500-entry ledger out and evicted weeks of history. Resets are counted and emitted
     * once per [DNS_COUNTERS_PERIOD_MS] window as `flow_counters` (counts only); the first
     * occurrence of each reset code per process still records its detail row.
     */
    private val flowUnknownRstCount = AtomicLong()
    private val flowSweptCount = AtomicLong()
    private val flowRelayResetCount = AtomicLong()
    private val flowWriteResetCount = AtomicLong()
    private val flowDetailLogged: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** Set when a query exhausted every upstream candidate; cleared after a clean recovery window (ADR #339). */
    @Volatile private var upstreamDown4 = false
    @Volatile private var upstreamDown6 = false
    private val recoveryHold4 = UpstreamRecoveryHold(UPSTREAM_RECOVERY_HOLD_MS)
    private val recoveryHold6 = UpstreamRecoveryHold(UPSTREAM_RECOVERY_HOLD_MS)
    private val exhaustionGate4 = UpstreamExhaustionGate()
    private val exhaustionGate6 = UpstreamExhaustionGate()

    private data class NetworkDns(val servers: List<InetAddress>, val v6Available: Boolean, val atMs: Long)
    @Volatile private var networkDnsCache: NetworkDns? = null
    private val sinkholeResolvers by lazy {
        setOf(InetAddress.getByName(DNS_V4), InetAddress.getByName(DNS_V6))
    }

    /**
     * §4.3's two single-thread executors: `domainusage-tick` owns the ledger pass, `domainusage-db`
     * every Room touch of the feature. The executor spawns its thread on the first task, so an
     * `OFF`-mode session starts neither; both are shut down in [stopAll].
     */
    private val tickExecutor: ExecutorService =
        Executors.newSingleThreadExecutor { Thread(it, "domainusage-tick") }
    private val dbExecutor: ExecutorService =
        Executors.newSingleThreadExecutor { Thread(it, "domainusage-db") }
    private val tickDispatcher: CoroutineDispatcher = tickExecutor.asCoroutineDispatcher()
    private val dbDispatcher: CoroutineDispatcher = dbExecutor.asCoroutineDispatcher()

    @Volatile private var blocklist: DomainBlocklist = DomainBlocklist.EMPTY
    @Volatile private var dnsLoop4Alive = false
    @Volatile private var dnsLoop6Alive = false

    @Volatile private var running = false
    // Volatile so the start worker's publication and stopAll's teardown of these fields form
    // the Dekker-style handshake that [startSinkhole] and [stopAll] rely on (finding #21).
    @Volatile private var tunFd: ParcelFileDescriptor? = null
    @Volatile private var tunOut: FileOutputStream? = null
    @Volatile private var dnsSocket4: DatagramSocket? = null
    @Volatile private var dnsSocket6: DatagramSocket? = null
    /** ADR #396: watches for a new underlying network so the DNS sockets can be rebound. */
    @Volatile private var dnsRebindCallback: ConnectivityManager.NetworkCallback? = null

    /** Bumped by every [stopAll]; a start worker captured it before its establish (finding #21). */
    @Volatile private var stopGeneration = 0L

    /**
     * §12.6: a Private DNS switch while the tunnel is up must surface the bypass, not leave a
     * stale "On for plain DNS only". The mode is read at start only, so watch it live here.
     */
    @Volatile private var privateDnsObserverRegistered = false
    private val privateDnsObserver = object : ContentObserver(Handler(Looper.getMainLooper())) {
        override fun onChange(selfChange: Boolean) {
            detectPrivateDns()
            evaluateHealth()
            domainIntel.requestRebuild()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> stopSinkhole()
            // START is accepted from any non-running terminal state: STOPPED (fresh), FAILED
            // (the retry row), REVOKED (post re-consent recovery). STARTING/ACTIVE/DEGRADED
            // are already up — a second establish would only churn the tunnel.
            else -> if (state != VpnEngineState.STARTING && state != VpnEngineState.ACTIVE &&
                state != VpnEngineState.DEGRADED
            ) {
                // Claimed here (main thread), not inside the worker: two START commands in
                // quick succession must not both spawn an establish while the first worker's
                // own assignment is still pending (finding #21).
                setState(VpnEngineState.STARTING)
                thread(name = "vpn-start") { startSinkhole() }
            }
        }
        // START_NOT_STICKY: no auto-restart — plan §8.4 forbids rebind loops.
        return START_NOT_STICKY
    }

    private fun startSinkhole() {
        // Generation captured before any work: a STOP that lands while this worker is
        // mid-establish bumps it, and the handshake below then unwinds instead of letting a
        // late `running = true` re-assert a tunnel no owner knows about (finding #21). The
        // STARTING state itself is claimed by onStartCommand on the main thread.
        val generation = stopGeneration
        try {
            detectPrivateDns()
            if (!privateDnsObserverRegistered) {
                contentResolver.registerContentObserver(
                    Settings.Global.getUriFor("private_dns_mode"), false, privateDnsObserver,
                )
                privateDnsObserverRegistered = true
            }
            publisher.loadFastPath() // sync policy cache first; authoritative reload follows async
            domainIntel.ensureLoaded() // category policy load (§6.1); forwarding until ready
            // Owner directive 2026-12-21: warm the YouTube-restricted pref off the TUN pump thread.
            runCatching { domainIntel.youtubeRestricted }
            rebuildBlocklist()
            scope.launch { publisher.loadFromDb() }
            val fd = Builder().apply {
                // INV-9: the app's own traffic must never enter the TUN — it would be metered
                // against its own rules and could deadlock the upstream DNS sockets.
                addDisallowedApplication(BuildConfig.APPLICATION_ID)
                // SOS §8.13: GMS stays outside the TUN so FCM push wake-ups (the nudge
                // transport) are never subject to the sinkhole. Every other app's traffic
                // remains filtered. NameNotFoundException = GMS-less device, nothing to
                // exclude.
                try {
                    addDisallowedApplication(GMS_PACKAGE)
                } catch (_: PackageManager.NameNotFoundException) {
                    // GMS-less device: nothing to exclude from the TUN.
                }
                // Q+ apps default to a METERED VPN network (official Builder docs), so every
                // allowed app's traffic looked metered even over Wi-Fi. Declare the tunnel
                // unmetered. This did not fix the 2026-11-27 update stall: that job was
                // stranded by its uid-bound connectivity check (ADR #321).
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) setMetered(false)
                addAddress(TUN_V4, 32)
                addAddress(TUN_V6, 128)
                addRoute("0.0.0.0", 0)
                addRoute("::", 0)
                // Advertised resolvers are on the TUN subnet but are NOT TUN addresses, so
                // queries route through the default route into the TUN device (see class doc).
                addDnsServer(DNS_V4)
                addDnsServer(DNS_V6)
                setMtu(VpnPacket.MTU)
            }.establish()
            if (fd == null) { fail("${EngineHealth.FAILED_TUN_SETUP} prepare-consent-missing"); return }
            val s4: DatagramSocket
            val s6: DatagramSocket
            try {
                s4 = DatagramSocket().also { protect(it) }
                s6 = DatagramSocket().also { protect(it) }
            } catch (e: IOException) {
                fd.closeQuietly()
                fail("${EngineHealth.FAILED_DNS_BIND} ${e.javaClass.simpleName}")
                return
            }
            tunFd = fd
            tunOut = FileOutputStream(fd.fileDescriptor)
            dnsSocket4 = s4
            dnsSocket6 = s6
            running = true
            // Dekker-style handshake with stopAll: it bumps stopGeneration before reading the
            // tunnel fields; this worker publishes them (all volatile) before reading the
            // generation — so at least one side sees the other. Only then may the loops spawn.
            if (generation != stopGeneration) {
                // Losing side: STOP raced the establish. Tear down what was published,
                // identity-checked so a newer START that already took the fields is untouched.
                if (tunFd === fd) {
                    running = false
                    tunFd = null; tunOut = null; dnsSocket4 = null; dnsSocket6 = null
                }
                fd.closeQuietly()
                s4.closeQuietly()
                s6.closeQuietly()
                diagnostics?.record(DiagnosticArea.VPN, "start_raced_stop")
                return
            }
            replaceRevokeNotificationIfShowing()
            thread(name = "vpn-tun") { pump(fd) }
            thread(name = "vpn-dns4") { dnsReceiveLoop(isV6 = false) }
            thread(name = "vpn-dns6") { dnsReceiveLoop(isV6 = true) }
            thread(name = "vpn-dns-retry") { dnsRetryLoop() }
            thread(name = "vpn-sweep") { sweepLoop() }
            registerDnsRebindCallback()
            launchDomainUsage()
            observePolicy()
            evaluateHealth()
            runCatching {
                val tun = NetworkInterface.getNetworkInterfaces().toList().firstOrNull { it.name.contains("tun") }
                // A-04/INV-7: interface addresses are device IPs — debug diagnostics only.
                if (BuildConfig.DEBUG) Log.i(TAG, "tun iface ${tun?.name} addresses=${tun?.inetAddresses?.toList()?.joinToString { it.hostAddress } ?: "NONE"}")
            }
        } catch (e: Exception) {
            Log.e(TAG, "start failed", e)
            fail("exception: ${e.javaClass.simpleName}")
        }
    }

    /**
     * §8 S7.3: the Engine's startup, once the TUN is established so no rule can enforce against a
     * day whose totals were never loaded. The load itself runs on `domainusage-db` and retries
     * there; until it succeeds every hook stays pass-through (fail open), so this never delays
     * the relay. Cancelled with [scope] when the service stops.
     */
    private fun launchDomainUsage() {
        scope.launch {
            engine.start(
                rules = ruleProvider.rules,
                seedRevisions = ruleProvider::seedRevisions,
                // §6.8: re-attempts the open too — the rules store can fail into recovery.
                dao = { storeFactory.open()?.ruleUsageDao() },
                host = usageHost,
                tickDispatcher = tickDispatcher,
                dbDispatcher = dbDispatcher,
            )
        }
    }

    /** Plan §6: engines reload their in-memory snapshot as policy changes. */
    private fun observePolicy() {
        scope.launch {
            publisher.state.collect { s ->
                when (s) {
                    is SnapshotState.Ready -> { rebuildBlocklist(); evaluateHealth() }
                    is SnapshotState.Degraded -> evaluateHealth() // policy lost -> DEGRADED
                    else -> Unit // Uninitialized/Loading: last snapshot still in force
                }
            }
        }
    }

    private fun rebuildBlocklist() {
        blocklist = DomainBlocklist.fromUrlPatterns(publisher.snapshot.urlRules)
        Log.i(TAG, "policy blocklist: ${blocklist.size} host rules (snapshot v${publisher.snapshot.version})")
    }

    /** Plan §8.4: never conflate "TUN up" with "filtering functioning". */
    // ADR #356: callers span the dns4/dns6/retry threads, the policy coroutine and the settings
    // observer. Unsynchronized, two calls both passed the change guard on a stale STARTING and
    // the slower one overwrote the newer state/healthCode — a phantom DEGRADED row on X6532
    // (16:42:44, ACTIVE then DNS_LOOP_DOWN 1 ms apart) or a stuck DEGRADED (false partner wake).
    @Synchronized
    private fun evaluateHealth() {
        if (!running) return
        val privateDnsActive = EngineHealth.strictPrivateDns(privateDnsMode)
        // A dead v4 upstream is always a real outage; a dead v6 upstream only when the
        // underlying network actually has a v6 path (v4-only networks never expect v6 DNS).
        val upstreamHealthy = !upstreamDown4 && !(upstreamDown6 && networkDns().v6Available)
        val (newState, code) = EngineHealth.decide(
            tunUp = tunFd != null,
            dnsLoopsAlive = dnsLoop4Alive && dnsLoop6Alive,
            policyLoaded = publisher.state.value !is SnapshotState.Degraded,
            upstreamHealthy = upstreamHealthy,
            privateDnsActive = privateDnsActive,
        )
        // Report on (state, code) change, not state alone: DEGRADED(DNS_LOOP_DOWN) must
        // re-classify to DEGRADED(PRIVATE_DNS_ACTIVE) once the loops come up.
        if (newState == state && code == healthCode) return
        val stateChanged = newState != state
        setState(newState)
        healthCode = code
        // §4.12 "on VPN start, every state transition": the engine moving between running
        // states (STARTING→ACTIVE, ACTIVE↔DEGRADED, →FAILED) is a protection-state change.
        if (stateChanged) enqueueProtectionHeartbeatNow(this)
        diagnostics?.record(DiagnosticArea.VPN, newState.name.lowercase(), code)
        reason = if (code.isEmpty()) "" else "$code private-dns=$privateDnsMode${if (privateDnsSpecifier.isNotEmpty()) " specifier=$privateDnsSpecifier" else ""}"
        Log.i(TAG, "MARKER: vpn-state $newState $code")
    }

    private fun detectPrivateDns() {
        if (Build.VERSION.SDK_INT < 28) { privateDnsMode = "unsupported(<28)"; return }
        // Literal setting keys: the constants were trimmed from the compileSdk 37 stubs
        // (see memory: compileSdk 37 stub removals). Keys are the documented values.
        privateDnsMode = Settings.Global.getString(contentResolver, "private_dns_mode") ?: "unknown"
        privateDnsSpecifier = Settings.Global.getString(contentResolver, "private_dns_specifier") ?: ""
    }

    // ---- TUN pump ----

    private fun pump(fd: ParcelFileDescriptor) {
        val buf = ByteArray(2048)
        try {
            FileInputStream(fd.fileDescriptor).use { input ->
                // X6532 Android 14 hands out a non-blocking TUN fd: IoBridge.read maps EAGAIN
                // to 0, so a bare read loop spun one core at 100% for hours (ADR #347). Poll
                // first: an idle tunnel blocks in the kernel instead of throwing per iteration.
                val pollFds = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    arrayOf(StructPollfd().apply {
                        this.fd = fd.fileDescriptor
                        events = OsConstants.POLLIN.toShort()
                    })
                } else {
                    null
                }
                while (running) {
                    if (pollFds != null) {
                        val ready = try {
                            Os.poll(pollFds, TUN_POLL_TIMEOUT_MS.toInt())
                        } catch (e: ErrnoException) {
                            Log.w(TAG, "tun poll failed: ${e.message ?: e.javaClass.simpleName}")
                            break
                        }
                        if (ready <= 0) continue
                    }
                    val n = input.read(buf)
                    if (n == -1) { Log.w(TAG, "tun read EOF"); break }
                    if (n == 0) {
                        // Readable poll that still yields EAGAIN (or API < 28): back off, never spin.
                        try {
                            Thread.sleep(TUN_ZERO_READ_BACKOFF_MS)
                        } catch (e: InterruptedException) {
                            Thread.currentThread().interrupt()
                            break
                        }
                        continue
                    }
                    dispatch(buf.copyOf(n))
                }
            }
        } catch (e: IOException) {
            Log.w(TAG, "tun read failed: ${e.message ?: e.javaClass.simpleName}")
        } finally {
            if (running) stopSinkhole()
        }
    }

    private var dnsQueriesSeen = 0

    /** Content-level plan §8.3: transition latch for the SafeSearch mapping ledger rows. */
    @Volatile private var safeSearchActiveLatched = false
    /** §14.1: bounded per-provider-per-process hit latch; provider identifiers only, never qnames. */
    private val safeSearchHitsSeen = java.util.Collections.synchronizedSet(HashSet<String>())

    private var pktLog = 0
    private var firstSegHex = true

    private fun dispatch(packet: ByteArray) {
        val ip = VpnPacket.parseIp(packet)
        if (ip == null) {
            if (++pktLog <= 10 && BuildConfig.DEBUG) Log.w(TAG, "tun drop parse v${packet[0].toInt() ushr 4} len=${packet.size} hex=${packet.take(48).joinToString("") { "%02x".format(it) }}")
            return
        }
        if (ip.protocol != VpnPacket.PROTO_UDP && ip.protocol != VpnPacket.PROTO_TCP && ++pktLog <= 10) {
            Log.i(TAG, "tun pkt v${ip.version} proto=${ip.protocol} len=${packet.size}")
        }
        when (ip.protocol) {
            VpnPacket.PROTO_TCP -> handleTcp(ip, packet)
            VpnPacket.PROTO_UDP -> {
                val udp = VpnPacket.parseUdp(ip, packet)
                if (udp?.dstPort == 53 && ++dnsQueriesSeen <= 5 && BuildConfig.DEBUG) {
                    Log.i(TAG, "tun dns query v${ip.version} src=${ip.src[ip.src.size - 1]} size=${packet.size}")
                }
                handleUdp(ip, packet)
            }
            // ICMP and other protocols dropped (ponytail: not needed by the spike gates)
        }
    }

    private fun writeTun(packet: ByteArray): Boolean {
        return try { tunOut?.write(packet); true } catch (e: IOException) {
            Log.w(TAG, "tun write failed: ${e.message ?: e.javaClass.simpleName}")
            false // tun closed — the pump thread notices and tears down
        }
    }

    // ---- DNS ----

    private fun handleUdp(ip: VpnPacket.IpHeader, packet: ByteArray) {
        val udp = VpnPacket.parseUdp(ip, packet) ?: return
        if (udp.dstPort == 53) { handleDns(ip, udp, packet); return }
        forwardUdp(ip, udp, packet) // non-53 UDP: byte-for-byte forward (plan §6)
    }

    /** TUN-traversing DNS (queries addressed to a non-TUN resolver, e.g. hardcoded DNS apps). */
    private fun handleDns(ip: VpnPacket.IpHeader, udp: VpnPacket.UdpHeader, packet: ByteArray) {
        val query = DnsMessages.parseQuery(packet, udp.payloadOffset)
        if (query == null) {
            // Plan §5: unparseable queries are answered FORMERR when a header exists — never
            // classified, never silently forwarded as bytes we could not read.
            val header = DnsMessages.parseHeader(packet, udp.payloadOffset)
            if (header != null) {
                val reply = DnsMessages.buildFormErr(header)
                val out = VpnPacket.buildUdpPacket(ip.dst, ip.src, udp.dstPort, udp.srcPort, reply)
                if (BuildConfig.DEBUG) Log.i(TAG, "formerr v${ip.version} len=${packet.size} written=${writeTun(out)}") else writeTun(out)
            }
            return
        }
        // Two decision sites compose here (S0 hazard 1): the policy blocklist stays authoritative
        // and answers first; the usage shaper only sees queries the blocklist did not answer, so a
        // query is never answered twice.
        if (blocklist.isBlocked(query.qname, System.currentTimeMillis())) {
            val reply = DnsMessages.buildNxDomain(query, packet, udp.payloadOffset)
            val out = VpnPacket.buildUdpPacket(ip.dst, ip.src, udp.dstPort, udp.srcPort, reply)
            val written = writeTun(out)
            // A-04/INV-7: the qname is user DNS data — debug diagnostics only.
            if (BuildConfig.DEBUG) Log.i(TAG, "nxdomain ${query.qname} v${ip.version} rule=policy written=$written")
            return
        }
        val payload = packet.copyOfRange(udp.payloadOffset, udp.payloadOffset + udp.payloadLength)
        val decision = engine.onDnsQuery(payload, payload.size)
        if (decision is DnsQueryResult.Respond) {
            val out = VpnPacket.buildUdpPacket(ip.dst, ip.src, udp.dstPort, udp.srcPort, decision.bytes, 0, decision.length)
            // INV-7: no qname/IP in this feature's logs — only sizes and outcomes.
            Log.i(TAG, "dns shaped v${ip.version} len=${decision.length} written=${writeTun(out)}")
            return
        }
        // Content-level plan §8.3 / FR-02: while the user's explicit Adult-category opt-in is
        // on, exact mapped owner names get a synthesized SafeSearch CNAME/NODATA (the blocklist
        // above stays authoritative; unmapped names fall through unchanged). Owner directive
        // 2026-12-21: YouTube Strict additionally follows its own default-on switch.
        val safeSearchActive = domainIntel.safeSearchActive
        if (safeSearchActive != safeSearchActiveLatched) {
            safeSearchActiveLatched = safeSearchActive
            diagnostics?.record(
                DiagnosticArea.VPN,
                if (safeSearchActive) "safesearch_on" else "safesearch_off",
                if (safeSearchActive) "udp53_only" else null,
            )
        }
        // A/AAAA cannot be answered with a bare CNAME (Bionic won't chase it): resolve the
        // canonical target upstream through the normal pending machinery, then compose.
        val youtubeRestricted = domainIntel.youtubeRestricted
        val chaseMapping = NetworkSafeSearchController.chaseMapping(query, safeSearchActive, youtubeRestricted)
        if (chaseMapping != null) {
            noteSafeSearchHit(query)
            // INV-7: qname is user DNS data — outcomes and types only.
            if (BuildConfig.DEBUG) Log.i(TAG, "safesearch chase qtype=${query.qtype} v${ip.version}")
            startSafeSearchChase(ip, udp, packet, query, chaseMapping.canonicalTarget)
            return
        }
        val safeAnswer = NetworkSafeSearchController.answer(query, packet, udp.payloadOffset, safeSearchActive, youtubeRestricted)
        if (safeAnswer != null) {
            val out = VpnPacket.buildUdpPacket(ip.dst, ip.src, udp.dstPort, udp.srcPort, safeAnswer)
            val written = writeTun(out)
            noteSafeSearchHit(query)
            // INV-7: qname is user DNS data — outcomes and types only.
            if (BuildConfig.DEBUG) Log.i(TAG, "safesearch qtype=${query.qtype} v${ip.version} written=$written")
            return
        }
        // Domain-intel §4.7 step 5: only NO_MATCH is classified, and the lookup (SQLite)
        // runs on the runtime's bounded executor — never on this TUN pump thread. With no
        // enforceable category the path below is byte-for-byte the pre-feature behaviour.
        if (domainIntel.enforceableNow) {
            domainIntel.dnsExecutor.execute {
                runCatching { classifyThenForward(ip, udp, packet, query) }
                    .onFailure { Log.w(TAG, "category classify failed: ${it.javaClass.simpleName}") }
            }
            return
        }
        startPending(ip, udp, packet, query)
    }

    /** Runs on the domain-intel executor: classify, answer NXDOMAIN, or forward unchanged. */
    private fun classifyThenForward(
        ip: VpnPacket.IpHeader,
        udp: VpnPacket.UdpHeader,
        packet: ByteArray,
        query: DnsMessages.Query,
    ) {
        val matched = domainIntel.classify(query.qname, query.qtype)
        if (matched.isNotEmpty()) {
            val reply = DnsMessages.buildCategoryNxDomain(query, packet, udp.payloadOffset)
            val out = VpnPacket.buildUdpPacket(ip.dst, ip.src, udp.dstPort, udp.srcPort, reply)
            val written = writeTun(out)
            // §4.10 daily count moved to BlockerAccessibilityService.noteCategorySite: one per
            // distinct website the user navigated to, not per matched DNS QNAME.
            showCategoryBlockCard(query.qname, matched)
            // A-04/INV-7: qname is user DNS data — debug diagnostics only.
            if (BuildConfig.DEBUG) {
                Log.i(TAG, "category nxdomain ${query.qname} cats=${matched.size} v${ip.version} written=$written")
            }
            return
        }
        startPending(ip, udp, packet, query)
    }

    /**
     * §14.1: one ledger row per provider mapping + response type per process (bounded); the
     * finite manifest provider identifier is recorded, never the queried hostname.
     */
    private fun noteSafeSearchHit(query: DnsMessages.Query) {
        val provider = SafeSearchManifest.lookup(query.qname)?.provider ?: return
        val kind = when (query.qtype) {
            NetworkSafeSearchController.QTYPE_SVCB, NetworkSafeSearchController.QTYPE_HTTPS -> "nodata"
            else -> "cname"
        }
        if (safeSearchHitsSeen.add("${provider}_$kind")) {
            diagnostics?.record(DiagnosticArea.VPN, "safesearch_hit", "${provider}_${kind}_udp53")
        }
    }

    /** Owner-directed 2026-12-11: the browser's bare NXDOMAIN page explained nothing. The
     *  accessibility host shows the category block card when a discovered browser is the
     *  foreground app; unbound (Basic mode) or a non-browser foreground stays silent. */
    private fun showCategoryBlockCard(qname: String, categoryIds: IntArray) {
        BlockerAccessibilityService.instance?.showCategoryBlock(qname, categoryIds)
    }

    /** Pre-feature forward tail (ADR #318): hold the query for retries, then send it. */
    private fun startPending(
        ip: VpnPacket.IpHeader,
        udp: VpnPacket.UdpHeader,
        packet: ByteArray,
        query: DnsMessages.Query,
    ) {
        val payload = packet.copyOfRange(udp.payloadOffset, udp.payloadOffset + udp.payloadLength)
        // ADR #356: v6 client queries ride the v4 transport unless the network routes v6; the
        // key family is the transport family the receive loops match on.
        val transportV6 = DnsUpstreamPolicy.transportV6For(ip.isV6, networkDns().v6Available)
        val key = "${if (transportV6) 6 else 4}:${query.id}"
        dnsQueries.incrementAndGet()
        // ADR #356: a client retransmission (same transport key and question) re-sends the
        // live entry instead of replacing it — replacing orphaned the in-flight chain and
        // restarted attempts at 1, leaving both attempts unanswered.
        val existing = pendingDns[key]
        if (existing != null && existing.chase == null &&
            existing.query.qname == query.qname &&
            existing.query.qtype == query.qtype &&
            existing.query.qclass == query.qclass
        ) {
            sendPending(existing, key)
            return
        }
        // Hold the query bytes + a prebuilt SERVFAIL so the retry and exhaustion paths need
        // nothing from this packet afterwards.
        val pending = PendingDns(
            deviceIp = ip.src,
            devicePort = udp.srcPort,
            dnsIp = ip.dst,
            transportV6 = transportV6,
            queryBytes = payload,
            // Offset-0 copy: the receive path rebuilds responses from queryBytes alone.
            query = query.copy(questionEnd = query.questionEnd - udp.payloadOffset),
            servFailBytes = DnsMessages.buildServFail(query, packet, udp.payloadOffset),
        )
        pendingDns[key] = pending
        sendPending(pending, key)
    }

    /**
     * Plan §8.3: query the canonical SafeSearch target upstream through the same pending/retry
     * machinery under a fresh transaction id; the answer is composed onto the client's query
     * in [dnsReceiveLoop]. Exhaustion answers SERVFAIL for the original query.
     */
    private fun startSafeSearchChase(
        ip: VpnPacket.IpHeader,
        udp: VpnPacket.UdpHeader,
        packet: ByteArray,
        query: DnsMessages.Query,
        target: String,
    ) {
        val transportV6 = DnsUpstreamPolicy.transportV6For(ip.isV6, networkDns().v6Available)
        var chaseId: Int
        var key: String
        var tries = 0
        do {
            chaseId = java.util.concurrent.ThreadLocalRandom.current().nextInt(0x10000)
            key = "${if (transportV6) 6 else 4}:$chaseId"
        } while (pendingDns.containsKey(key) && ++tries < 64)
        if (pendingDns.containsKey(key)) return // client retries
        val chaseBytes = DnsMessages.buildQuery(target, chaseId, query.qtype)
        val chaseQuery = DnsMessages.parseQuery(chaseBytes, 0) ?: return
        val pending = PendingDns(
            deviceIp = ip.src,
            devicePort = udp.srcPort,
            dnsIp = ip.dst,
            transportV6 = transportV6,
            queryBytes = chaseBytes,
            query = chaseQuery,
            servFailBytes = DnsMessages.buildServFail(query, packet, udp.payloadOffset),
            chase = SafeSearchChase(query, packet, udp.payloadOffset, target),
        )
        pendingDns[key] = pending
        dnsQueries.incrementAndGet()
        sendPending(pending, key)
    }

    /**
     * Send (or re-send) one pending query to the candidate for the current attempt. A send
     * failure is not fatal: the retry watchdog moves to the next candidate, and exhaustion
     * answers SERVFAIL. The old behavior — dropping the pending entry on the first
     * IOException — left the device to time out, which is the public-Wi-Fi defect (ADR #318).
     */
    private fun sendPending(pending: PendingDns, key: String) {
        val socket = (if (pending.transportV6) dnsSocket6 else dnsSocket4) ?: return
        val candidates = candidatesFor(pending.transportV6)
        val upstream = DnsUpstreamPolicy.pick(candidates, pending.attempts - 1) ?: return
        try {
            socket.send(DatagramPacket(pending.queryBytes, pending.queryBytes.size, upstream, 53))
            // §4.7 step 8: only endpoints this query was sent to can answer it (ADR #356: the
            // whole sent set, not just the latest attempt's endpoint).
            pending.sentTo = pending.sentTo + upstream
            pending.lastSentTo = upstream
        } catch (e: IOException) {
            // Next attempt tries the next candidate; exhaustion answers SERVFAIL.
        }
        // INV-7: family and attempt counts only — the retry trail is the field evidence that a
        // network is blocking its primary upstream (ADR #318).
        if (pending.attempts > 1) {
            Log.i(TAG, "dns upstream retry v${if (pending.transportV6) 6 else 4} attempt=${pending.attempts}/${DnsUpstreamPolicy.maxAttempts(candidates)}")
        }
        pending.lastSentAtMs = SystemClock.elapsedRealtime()
    }

    private fun candidatesFor(isV6: Boolean): List<InetAddress> {
        val primary = InetAddress.getByName(if (isV6) UPSTREAM_DNS_V6 else UPSTREAM_DNS_V4)
        return DnsUpstreamPolicy.candidates(primary, networkDns().servers, isV6, sinkholeResolvers)
    }

    /**
     * The active non-VPN network's resolvers, so a network that blocks the hardcoded upstream
     * still resolves. While the tunnel is up, activeNetwork IS the VPN, whose LinkProperties
     * point back at our own sinkhole — hence the TRANSPORT_VPN filter.
     */
    private fun networkDns(): NetworkDns {
        val now = SystemClock.elapsedRealtime()
        val cached = networkDnsCache
        if (cached != null && now - cached.atMs < NETWORK_DNS_TTL_MS) {
            dnsNetCacheHits.incrementAndGet()
            return cached
        }
        dnsNetCacheMisses.incrementAndGet()
        val servers = ArrayList<InetAddress>()
        var v6Available = false
        try {
            val cm = getSystemService(ConnectivityManager::class.java)
            for (network in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(network) ?: continue
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
                val lp = cm.getLinkProperties(network) ?: continue
                servers += lp.dnsServers
                if (DnsUpstreamPolicy.hasGlobalV6Path(lp.linkAddresses.map { it.address })) v6Available = true
            }
        } catch (e: Exception) {
            // SecurityException/an unexpected ConnectivityService failure: primary-only fallback.
            if (BuildConfig.DEBUG) Log.w(TAG, "network dns lookup failed: ${e.javaClass.simpleName}")
        }
        return NetworkDns(servers, v6Available, now).also { networkDnsCache = it }
    }

    /**
     * ADR #396: the upstream sockets are bound to the network that was default at establish; a
     * Wi-Fi/network switch leaves them timing out on every query (all-app DNS outage, 2027-01-02:
     * extender switch at 10:04, DNS dead until protection was restarted). Watch for a new
     * underlying network and rebind the sockets to it — the VPN's own network is excluded by
     * NOT_VPN (a VPN network is the default while the tunnel is up).
     */
    private fun registerDnsRebindCallback() {
        if (dnsRebindCallback != null) return
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { rebindDnsSockets("network") }
        }
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        try {
            cm.registerNetworkCallback(request, cb)
        } catch (e: Exception) {
            Log.w(TAG, "dns rebind callback register failed: ${e.javaClass.simpleName}")
            return
        }
        dnsRebindCallback = cb
        if (!running) {
            // stopAll raced the registration: release the callback it never saw.
            runCatching { cm.unregisterNetworkCallback(cb) }
            dnsRebindCallback = null
        }
    }

    /**
     * ADR #396: swap both upstream sockets for fresh protect()-ed ones bound to the current
     * network and drop the cached network DNS. The receive loops re-read [dnsSocket4]/[dnsSocket6]
     * — the closed socket's blocked receive() throws and the loop continues on the new one.
     * Triggers are closed tokens: "network" (onAvailable) and "exhausted" (outage trip, once per
     * episode — the self-heal for any path onAvailable misses).
     */
    @Synchronized
    private fun rebindDnsSockets(trigger: String) {
        if (!running) return
        val s4: DatagramSocket
        val s6: DatagramSocket
        try {
            s4 = DatagramSocket().also { protect(it) }
            s6 = DatagramSocket().also { protect(it) }
        } catch (e: Exception) {
            // Broad like startSinkhole's catch: onAvailable runs on a ConnectivityManager thread,
            // where an escaped exception would kill the process (and the tunnel with it).
            diagnostics?.record(DiagnosticArea.VPN, "dns_sockets_rebind_failed", trigger)
            return
        }
        val old4 = dnsSocket4
        val old6 = dnsSocket6
        dnsSocket4 = s4
        dnsSocket6 = s6
        networkDnsCache = null
        old4.closeQuietly()
        old6.closeQuietly()
        diagnostics?.record(DiagnosticArea.VPN, "dns_sockets_rebound", trigger)
        Log.i(TAG, "dns upstream sockets rebound trigger=$trigger")
    }

    /**
     * Bounded retransmission (ADR #318, ADR #350): the first re-send goes out after
     * [DnsUpstreamPolicy.FIRST_RETRY_HEDGE_MS], later ones every [DnsUpstreamPolicy.RETRY_INTERVAL_MS]
     * ([DnsUpstreamPolicy.retryDelayMs]) — an unanswered pending query advances to the next
     * candidate, covering lost UDP and upstreams that are unreachable (send throws) or
     * silently blocked. Once the full chain is spent ([DnsUpstreamPolicy.maxAttempts]) the
     * device is answered SERVFAIL locally so it fails fast and re-queries instead of timing out.
     */
    private fun dnsRetryLoop() {
        while (running) {
            Thread.sleep(DNS_RETRY_TICK_MS)
            val now = SystemClock.elapsedRealtime()
            for ((key, pending) in pendingDns) {
                if (now - pending.lastSentAtMs < DnsUpstreamPolicy.retryDelayMs(pending.attempts)) continue
                if (pending.attempts >= DnsUpstreamPolicy.maxAttempts(candidatesFor(pending.transportV6))) {
                    dnsExhausted(pending, key)
                    continue
                }
                pending.attempts++
                dnsRetried.incrementAndGet()
                sendPending(pending, key) // stamps lastSentAtMs
            }
            emitDnsCounters(now)
            if (upstreamDown4 && recoveryHold4.recovered(now)) {
                upstreamDown4 = false
                evaluateHealth()
            }
            if (upstreamDown6 && recoveryHold6.recovered(now)) {
                upstreamDown6 = false
                evaluateHealth()
            }
        }
    }

    private fun emitDnsCounters(now: Long) {
        if (now - dnsCountersSinceMs < DNS_COUNTERS_PERIOD_MS) return
        dnsCountersSinceMs = now
        val q = dnsQueries.getAndSet(0)
        val ok = dnsAnswered.getAndSet(0)
        val rt = dnsRetried.getAndSet(0)
        val ex = dnsExhaustedCount.getAndSet(0)
        val latSum = dnsLatencySumMs.getAndSet(0)
        val latN = dnsLatencyCount.getAndSet(0)
        val hit = dnsNetCacheHits.getAndSet(0)
        val miss = dnsNetCacheMisses.getAndSet(0)
        val late = dnsLate.getAndSet(0)
        fun c(v: Long) = v.coerceIn(0, 99999)
        if (q != 0L || rt != 0L || ex != 0L) {
            val avg = if (latN > 0) latSum / latN else 0L
            diagnostics?.record(
                DiagnosticArea.VPN, "dns_counters",
                "q${c(q)}_ok${c(ok)}_rt${c(rt)}_ex${c(ex)}_avg${c(avg)}_ch${c(hit)}_cm${c(miss)}_lt${c(late)}",
            )
        }
        emitFlowCounters()
    }

    private fun emitFlowCounters() {
        val ur = flowUnknownRstCount.getAndSet(0)
        val sw = flowSweptCount.getAndSet(0)
        val rr = flowRelayResetCount.getAndSet(0)
        val rw = flowWriteResetCount.getAndSet(0)
        if (ur == 0L && sw == 0L && rr == 0L && rw == 0L) return
        fun c(v: Long) = v.coerceIn(0, 99999)
        diagnostics?.record(
            DiagnosticArea.VPN, "flow_counters",
            "ur${c(ur)}_sw${c(sw)}_rr${c(rr)}_rw${c(rw)}",
        )
    }

    private fun dnsExhausted(pending: PendingDns, key: String) {
        // Identity-checked: an answer that landed first already removed the entry and was
        // delivered — failing it now would post a stray SERVFAIL and a false DEGRADED.
        if (!pendingDns.remove(key, pending)) return
        dnsExhaustedCount.incrementAndGet()
        val reply = VpnPacket.buildUdpPacket(pending.dnsIp, pending.deviceIp, 53, pending.devicePort, pending.servFailBytes)
        val written = writeTun(reply)
        // INV-7: family and attempt counts only — no addresses or names.
        Log.w(TAG, "dns upstream exhausted v${if (pending.transportV6) 6 else 4} attempts=${pending.attempts} servfail-written=$written")
        val wasDown = if (pending.transportV6) upstreamDown6 else upstreamDown4
        if (pending.transportV6) {
            recoveryHold6.onExhaustion()
        } else {
            recoveryHold4.onExhaustion()
        }
        // The flag rises only after consecutive exhaustions with no accepted answer between
        // them (owner-approved 2026-12-31): one query missing its windows on a slow Wi-Fi path
        // used to flip the whole device DEGRADED.
        val tripped = if (pending.transportV6) exhaustionGate6.onExhaustion() else exhaustionGate4.onExhaustion()
        if (!wasDown && tripped) {
            if (pending.transportV6) upstreamDown6 = true else upstreamDown4 = true
            // Episode entry only (support report 2026-12-09): a dead upstream fails every query,
            // and a per-query row cycled the 500-entry ledger out within hours — erasing the
            // 30-day timeline the report promises. One row per family per outage; the family flag
            // clears only after a clean window with no exhaustion (ADR #339).
            diagnostics?.record(DiagnosticArea.VPN, "dns_upstream_exhausted", "v${if (pending.transportV6) 6 else 4}")
            evaluateHealth()
            // ADR #396: one rebind per outage episode — self-heals a stale socket on paths the
            // network callback missed.
            rebindDnsSockets("exhausted")
        }
    }

    private fun dnsReceiveLoop(isV6: Boolean) {
        if (isV6) dnsLoop6Alive = true else dnsLoop4Alive = true
        evaluateHealth() // the loop is up now — may flip an early DEGRADED(DNS_LOOP_DOWN) to ACTIVE
        // EDNS0 answers can exceed any MTU-sized buffer (DNSSEC records); a short buffer truncates
        // them silently (recvfrom(2)), handing the resolver a malformed reply.
        val buf = ByteArray(VpnPacket.MAX_UDP_DATAGRAM)
        try {
            while (running) {
                val socket = (if (isV6) dnsSocket6 else dnsSocket4) ?: break
                val dp = DatagramPacket(buf, buf.size)
                try { socket.receive(dp) } catch (e: IOException) {
                    // ADR #396: a rebind closes the socket this call was blocked on — continue on
                    // the current one. A failure on the current socket still ends the loop.
                    if (dnsReceiveLoopContinues(running, socket, if (isV6) dnsSocket6 else dnsSocket4)) continue
                    break
                }
                if (dp.length < 12) continue
                val id = VpnPacket.readShort(buf, 0) and 0xFFFF
                val key = "${if (isV6) 6 else 4}:$id"
                val pending = pendingDns[key] ?: continue
                // §4.7 step 8: a response is accepted only when it comes from an endpoint this
                // query was sent to AND answers exactly the held question. ADR #356: the whole
                // sent set, not just the latest attempt's endpoint — a late answer that lands
                // after the 1 s retry moved on is still the answer to our own query. Anything
                // else is ignored without consuming the pending entry.
                if (!DnsUpstreamPolicy.acceptsAnswer(pending.sentTo, dp.address)) continue
                val payload = buf.copyOf(dp.length)
                val query = pending.query
                if (!DnsMessages.matchesResponse(payload, query.qname, query.qtype, query.qclass)) continue
                if (!pendingDns.remove(key, pending)) continue
                dnsAnswered.incrementAndGet()
                if (isV6) exhaustionGate6.onAnswer() else exhaustionGate4.onAnswer()
                if (dp.address != pending.lastSentTo) dnsLate.incrementAndGet()
                dnsLatencyCount.incrementAndGet()
                dnsLatencySumMs.addAndGet(SystemClock.elapsedRealtime() - pending.startedAtMs)
                // An answer arms this family's recovery window (ADR #339): the flag clears in
                // dnsRetryLoop only after a clean hold with no exhaustion, so a half-working
                // upstream no longer flips health and the ledger per query.
                if (if (isV6) upstreamDown6 else upstreamDown4) {
                    val nowMs = SystemClock.elapsedRealtime()
                    if (isV6) recoveryHold6.onAnswer(nowMs) else recoveryHold4.onAnswer(nowMs)
                }
                val chase = pending.chase
                if (chase != null) {
                    // Plan §8.3: compose the client's reply from the real upstream answer for
                    // the canonical target; none of the client-query observation below applies.
                    val reply = DnsMessages.buildSafeSearchChase(
                        chase.query, chase.packet, chase.offset, chase.target, payload,
                    )
                    writeTun(VpnPacket.buildUdpPacket(pending.dnsIp, pending.deviceIp, 53, pending.devicePort, reply))
                    if (BuildConfig.DEBUG) {
                        Log.i(TAG, "safesearch chase answered qtype=${chase.query.qtype} rcode=${DnsMessages.rcode(payload, 0)}")
                    }
                    continue
                }
                engine.onDnsResponse(payload, payload.size) // §6.2: observe the real answer first
                if (domainIntel.enforceableNow) {
                    when (val verdict = DnsCategoryFilter.inspect(payload, query.qname) { host ->
                        domainIntel.classify(host, query.qtype)
                    }) {
                        is DnsCategoryFilter.Verdict.Block -> {
                            // §4.7 step 9: discard the positive answer, NXDOMAIN the original.
                            val reply = DnsMessages.buildCategoryNxDomain(query, pending.queryBytes, 0)
                            writeTun(
                                VpnPacket.buildUdpPacket(
                                    pending.dnsIp, pending.deviceIp, 53, pending.devicePort, reply,
                                ),
                            )
                            showCategoryBlockCard(query.qname, verdict.categoryIds)
                            // A-04/INV-7: qname is user DNS data — debug diagnostics only.
                            if (BuildConfig.DEBUG) Log.i(TAG, "category cname block ${query.qname} cats=${verdict.categoryIds.size}")
                            continue
                        }
                        DnsCategoryFilter.Verdict.Malformed -> {
                            // §5 error table: an uninspectable answer fails closed, fast.
                            writeTun(
                                VpnPacket.buildUdpPacket(
                                    pending.dnsIp, pending.deviceIp, 53, pending.devicePort, pending.servFailBytes,
                                ),
                            )
                            Log.w(TAG, "dns answer malformed for an outstanding query; servfail")
                            continue
                        }
                        DnsCategoryFilter.Verdict.PassOverDepth -> {
                            // §9: valid chain over eight links — forward unchanged, record coverage.
                            diagnostics?.record(DiagnosticArea.DOMAIN_INTEL, "cname_over_depth")
                        }
                        DnsCategoryFilter.Verdict.Pass -> Unit
                    }
                }
                writeTun(VpnPacket.buildUdpPacket(pending.dnsIp, pending.deviceIp, 53, pending.devicePort, payload))
            }
        } finally {
            if (isV6) dnsLoop6Alive = false else dnsLoop4Alive = false
            if (running) evaluateHealth() // loop died while running: filtering is degraded
        }
    }

    /** One protect()-ed upstream socket per 5-tuple (ADR #70): two apps sharing a server and port
     *  get their replies back to the right requester. The Engine decides admission once per tuple. */
    private fun forwardUdp(ip: VpnPacket.IpHeader, udp: VpnPacket.UdpHeader, packet: ByteArray) {
        val key = udpKey(ip, udp)
        var flow = udpFlows[key]
        if (flow == null) {
            val candidate = UdpFlow(ip.src, udp.srcPort, ip.dst, udp.dstPort)
            val owner = if (engine.mode == EngineMode.OFF) FlowOwner.UNKNOWN
            else flowOwners.udpOwner(ip.src, udp.srcPort, ip.dst, udp.dstPort)
            when (val admission = engine.udpFlowOpened(ip.dst, udp.dstPort, candidate, owner)) {
                // §6.4/§6.10: attributed to an exhausted rule under ENFORCE. No socket is opened
                // for it; the datagram is refused with an ICMP Port-Unreachable instead of a
                // silent drop, so QUIC clients fall back to TCP within a second, not a timeout.
                UdpAdmission.Drop -> {
                    nudgePortUnreachable(ip, packet)
                    return
                }
                is UdpAdmission.Allow -> {
                    val s = DatagramSocket().also { protect(it) }
                    candidate.socket = s
                    candidate.tap = admission.tap
                    udpFlows[key] = candidate
                    thread(name = "vpn-udp-$key") { udpReceiveLoop(candidate) }
                    flow = candidate
                }
            }
        }
        val result = flow.tap.onClientData(packet, udp.payloadOffset, udp.payloadLength)
        val bytes: ByteArray
        val offset: Int
        val length: Int
        var owned: OwnedBytes? = null
        when (result) {
            // §8 S6.3: a mid-tuple Reset is the moment the rule exhausted — drop after the nudge.
            ClientDataResult.Reset -> {
                nudgePortUnreachable(ip, packet)
                return
            }
            ClientDataResult.Hold -> return // consumed (TLS inspection holds it)
            is ClientDataResult.Forward -> {
                owned = result.data
                bytes = result.data.bytes
                offset = 0
                length = result.data.length
            }
            ClientDataResult.PassThrough -> {
                bytes = packet
                offset = udp.payloadOffset
                length = udp.payloadLength
            }
        }
        try {
            flow.socket!!.send(DatagramPacket(bytes, offset, length, InetAddress.getByAddress(ip.dst), udp.dstPort))
            flow.lastActivity = System.currentTimeMillis()
        } catch (e: IOException) {
            // upstream unreachable — drop; the device retries
        } finally {
            owned?.release() // INV-13: released only after the datagram was written out
        }
    }

    /**
     * §6.10: refuse one datagram that an exhausted rule owns. Part of the TUN/relay thread's
     * normal drop path, so it may never throw or block — a construction failure is counted
     * (`icmp_build_fail`, INV-14) and falls back to the silent drop it replaced.
     */
    private fun nudgePortUnreachable(ip: VpnPacket.IpHeader, packet: ByteArray) {
        val icmp = VpnPacket.buildIcmpPortUnreachable(ip, packet)
        engine.onIcmpNudge(icmp != null && writeTun(icmp))
    }

    private fun udpKey(ip: VpnPacket.IpHeader, udp: VpnPacket.UdpHeader): String =
        "${ip.version}:${InetAddress.getByAddress(ip.src).hostAddress}:${udp.srcPort}->" +
            "${InetAddress.getByAddress(ip.dst).hostAddress}:${udp.dstPort}"

    private fun udpReceiveLoop(flow: UdpFlow) {
        // Protocol maximum, never [VpnPacket.MTU]: see [VpnPacket.MAX_UDP_DATAGRAM].
        val buf = ByteArray(VpnPacket.MAX_UDP_DATAGRAM)
        while (running) {
            val dp = DatagramPacket(buf, buf.size)
            try { flow.socket!!.receive(dp) } catch (e: IOException) { break }
            flow.tap.onServerData(dp.length)
            writeTun(VpnPacket.buildUdpPacket(flow.dstIp, flow.deviceIp, flow.dstPort, flow.devicePort, buf.copyOf(dp.length)))
        }
    }

    // ---- transparent TCP relay ----

    private fun handleTcp(ip: VpnPacket.IpHeader, packet: ByteArray) {
        val tcp = VpnPacket.parseTcp(ip, packet)
        if (tcp == null) {
            if (++pktLog <= 10 && BuildConfig.DEBUG) Log.w(TAG, "tun drop tcp-parse v${ip.version} len=${packet.size} hex=${packet.take(64).joinToString("") { "%02x".format(it) }}")
            return
        }
        val key = tcpKey(ip, tcp)
        val flow = flows[key]

        if (tcp.syn && !tcp.ackFlag) {
            if (flow != null) {
                if (BuildConfig.DEBUG) Log.i(TAG, "tcp syn retransmit key=$key payload=${tcp.payloadLength}")
                if (flow.connected.get() && tcp.payloadLength == 0) sendSynAck(flow) // SYN retransmit after connect
                return
            }
            // ISN chosen once per flow: re-randomizing it on SYN retransmit made the device
            // challenge every re-sent SYN-ACK (out-of-window SYN -> TCPSYNChallenge storm).
            val f = TcpFlow(
                key, ip.src, tcp.srcPort, ip.dst, tcp.dstPort, ip.isV6,
                tcp.seq + 1, isnRandom.nextInt(), tcp.window,
            )
            flows[key] = f
            // After the map insert: an exhausted-rule admission resets the flow, and that reset
            // must find (and remove) the flow it decided against.
            val owner = if (engine.mode == EngineMode.OFF) FlowOwner.UNKNOWN
            else flowOwners.tcpOwner(ip.src, tcp.srcPort, ip.dst, tcp.dstPort)
            f.tap = engine.tcpFlowOpened(ip.dst, tcp.dstPort, f, owner)
            if (BuildConfig.DEBUG) Log.i(TAG, "tcp syn flow $key seq=${tcp.seq} payload=${tcp.payloadLength} win=${tcp.window} hex=${packet.take(64).joinToString("") { "%02x".format(it) }}")
            thread(name = "vpn-connect-$key") { connectUpstream(f) }
            return
        }
        if (flow == null) {
            // Never saw the SYN, or this flow's relay was swept/reset: RFC 793 §3.2 says answer
            // with RST so the device fails fast and the app reconnects, instead of retransmitting
            // into a flow the relay has forgotten.
            if (!tcp.rst) sendUnknownRst(ip, tcp)
            return
        }

        if (tcp.rst) { if (BuildConfig.DEBUG) Log.i(TAG, "tcp dev rst key=$key ack=${tcp.ack} win=${tcp.window}"); teardown(flow); return }
        // Every ACK-bearing segment carries the device's current receive window; the send side
        // reserves sequence space from it. Ignoring these is what wedged downloads on a
        // zero window (device-proven 2026-10-18, ADR #175).
        if (tcp.ackFlag) {
            flow.sendWindow.onAck(tcp.seq, tcp.ack, tcp.window, SystemClock.elapsedRealtime())
        }
        if (tcp.payloadLength > 0 && flow.connected.get()) {
            when {
                Integer.compareUnsigned(tcp.seq, flow.ackToDevice) < 0 ->
                    sendAck(flow) // device retransmit: re-ACK only, never re-forward
                Integer.compareUnsigned(tcp.seq, flow.ackToDevice) > 0 ->
                    Unit // gap: drop; the device retransmits from the lost byte
                else -> {
                    // The Engine may hold these bytes (TLS SNI inspection) or hand back a copy to
                    // forward instead; either way the device is acked as if forwarded, so a
                    // retransmit is re-acked (never re-inspected) rather than replayed.
                    // Each accepted segment is ACKed immediately. Nothing else acks the device on
                    // this path when the upstream stays silent (a plain upload): the piggyback in
                    // relayLoop only exists while data flows back, and the retransmit re-ACK only
                    // fires after the device's RTO. Without this the device's window advances one
                    // RTO at a time — uploads crawled at ~1.5 KB/s (PF-1, 2026-09-21).
                    // Bytes are only QUEUED here — the flow's writer thread moves them upstream.
                    // A blocking write on this (the single TUN pump) thread let one stalled
                    // upstream freeze every flow, every ACK and every DNS query in the tunnel.
                    when (val r = flow.tap.onClientData(packet, tcp.payloadOffset, tcp.payloadLength)) {
                        ClientDataResult.Hold -> acceptPayload(flow, tcp)
                        is ClientDataResult.Forward -> {
                            // INV-13: released once written or queued — a refused chunk is
                            // released too; its retransmit comes back through the tap.
                            val queued = flow.writer!!.offer(r.data.bytes, 0, r.data.length)
                            r.data.release()
                            if (queued) acceptPayload(flow, tcp)
                        }
                        ClientDataResult.PassThrough -> {
                            // Queue full = upstream stalled: refuse WITHOUT acking, so the
                            // device retransmits this chunk later (TCP backpressure).
                            if (flow.writer!!.offer(packet, tcp.payloadOffset, tcp.payloadLength)) {
                                acceptPayload(flow, tcp)
                            }
                        }
                        ClientDataResult.Reset -> Unit // the Engine already RST the device
                    }
                }
            }
        }
        if (tcp.fin && flow.connected.get() && !flow.finSeen &&
            Integer.compareUnsigned(tcp.seq + tcp.payloadLength, flow.ackToDevice) == 0
        ) {
            // FIN is acceptable only at the accepted end of the stream: `seq + payloadLength
            // == ackToDevice` also covers a payload chunk refused above (queue full) — its
            // retransmit carries the FIN again.
            if (!flow.writer!!.offerFin()) { teardown(flow); return }
            flow.finSeen = true
            flow.ackToDevice = tcp.seq + tcp.payloadLength + 1 // FIN consumes a sequence number
            flow.lastActivity = System.currentTimeMillis()
            sendAck(flow)
        }
    }

    /** The device's chunk was accepted (held or queued upstream): advance its ACK. */
    private fun acceptPayload(flow: TcpFlow, tcp: VpnPacket.TcpHeader) {
        flow.ackToDevice = tcp.seq + tcp.payloadLength
        flow.lastActivity = System.currentTimeMillis()
        sendAck(flow)
    }

    /**
     * RFC 793 §3.2 reset for a segment whose flow the relay does not track: with an ACK field
     * the RST takes its sequence number from that field; otherwise seq 0 and ack =
     * SEG.SEQ + SEG.LEN.
     */
    private fun sendUnknownRst(ip: VpnPacket.IpHeader, tcp: VpnPacket.TcpHeader) {
        val rst = if (tcp.ackFlag) {
            VpnPacket.buildTcpSegment(
                src = ip.dst, dst = ip.src,
                srcPort = tcp.dstPort, dstPort = tcp.srcPort,
                seq = tcp.ack, ack = 0,
                rst = true,
            )
        } else {
            val segLen = tcp.payloadLength +
                (if (tcp.syn) 1 else 0) + (if (tcp.fin) 1 else 0)
            VpnPacket.buildTcpSegment(
                src = ip.dst, dst = ip.src,
                srcPort = tcp.dstPort, dstPort = tcp.srcPort,
                seq = 0, ack = tcp.seq + segLen,
                rst = true, ackFlag = true,
            )
        }
        val written = writeTun(rst)
        engine.onRstNudge(written)
        if (written) flowUnknownRstCount.incrementAndGet()
    }

    private fun connectUpstream(flow: TcpFlow) {
        val socket = Socket()
        val dstHost = InetAddress.getByAddress(flow.dstIp).hostAddress
        if (BuildConfig.DEBUG) Log.i(TAG, "tcp connect upstream dst=$dstHost:${flow.dstPort} v6=${flow.isV6}")
        try {
            socket.tcpNoDelay = true
            protect(socket)
            socket.connect(InetSocketAddress(InetAddress.getByAddress(flow.dstIp), flow.dstPort), 5_000)
            // Bounded reads: an upstream that has gone quiet must still let the relay run its
            // retransmission timer (SocketTimeoutException in relayLoop), else a hole under a
            // tail segment would wait on read() for data that will never come.
            socket.soTimeout = RELAY_READ_TIMEOUT_MS
            if (BuildConfig.DEBUG) Log.i(TAG, "tcp connect upstream OK dst=$dstHost:${flow.dstPort}")
        } catch (e: IOException) {
            // Address family unreachable on the physical network (e.g. v4-only carrier):
            // RST the device's connect so its stack falls back to the next address
            // (RFC 8305 / libcore iterates on ConnectException) instead of hanging.
            if (BuildConfig.DEBUG) Log.w(TAG, "tcp connect upstream FAIL dst=$dstHost:${flow.dstPort} err=${e.message ?: e.javaClass.simpleName}")
            sendRst(flow)
            teardown(flow)
            return
        }
        if (flow.closed.get()) {
            // Reset while we were connecting (an exhausted-rule admission): the RST is already on
            // its way to the device, so answer nothing and leave no socket behind.
            socket.closeQuietly()
            return
        }
        flow.socket = socket
        val writer = UpstreamWriter(flow, socket)
        flow.writer = writer
        flow.connected.set(true)
        thread(name = "vpn-write-${flow.key}") { writer.run() }
        sendSynAck(flow)
        thread(name = "vpn-relay-${flow.key}") { relayLoop(flow) }
    }

    /** Abort the device-side connect when the upstream address family is unreachable. */
    private fun sendRst(flow: TcpFlow) {
        val rst = VpnPacket.buildTcpSegment(
            src = flow.dstIp, dst = flow.deviceIp,
            srcPort = flow.dstPort, dstPort = flow.devicePort,
            seq = flow.seqToDevice, ack = flow.ackToDevice,
            rst = true, ackFlag = true,
        )
        engine.onRstNudge(writeTun(rst))
    }

    private fun sendSynAck(flow: TcpFlow) {
        // No options advertised (no MSS/WS): the device keeps its default MSS (536), safely
        // below the TUN MTU. Our ISN is chosen locally.
        // The SYN-ACK segment sits at seq=ISN (it consumes that byte); seqToDevice = ISN+1
        // is where the first data/FIN segment starts. ISN was fixed at flow creation, so a
        // SYN retransmit re-sends an identical SYN-ACK (TCP requires an identical reply).
        val synAck = VpnPacket.buildTcpSegment(
            src = flow.dstIp, dst = flow.deviceIp,
            srcPort = flow.dstPort, dstPort = flow.devicePort,
            seq = flow.seqToDevice - 1, ack = flow.ackToDevice,
            syn = true, ackFlag = true,
        )
        val written = writeTun(synAck)
        // A-04/INV-7: flow key embeds both IPs and hex is packet content — debug only.
        if (BuildConfig.DEBUG) Log.i(TAG, "tcp synack key=${flow.key} seq=${flow.seqToDevice - 1} ack=${flow.ackToDevice} ok=$written hex=${synAck.take(60).joinToString("") { "%02x".format(it) }}")
    }

    private fun sendAck(flow: TcpFlow) {
        writeTun(
            VpnPacket.buildTcpSegment(
                src = flow.dstIp, dst = flow.deviceIp,
                srcPort = flow.dstPort, dstPort = flow.devicePort,
                seq = flow.seqToDevice, ack = flow.ackToDevice,
                ackFlag = true,
            ),
        )
    }

    private fun relayLoop(flow: TcpFlow) {
        val buf = ByteArray(VpnPacket.MAX_TCP_SEGMENT)
        try {
            while (running && !flow.closed.get()) {
                val n = try {
                    flow.socket!!.inputStream.read(buf)
                } catch (e: SocketTimeoutException) {
                    // Upstream idle: run the repair timer so a hole cannot wedge the flow.
                    flow.sendWindow.dueRetransmit(SystemClock.elapsedRealtime())
                        ?.let { sendRelaySegment(flow, it, psh = false) }
                    continue
                }
                if (n <= 0) break // upstream closed -> inject FIN
                flow.tap.onServerData(n)
                var off = 0
                while (off < n) {
                    if (!running || flow.closed.get()) return
                    val now = SystemClock.elapsedRealtime()
                    val seg = flow.sendWindow.reserveSend(buf, off, n - off, SEND_WAIT_SLICE_MS, now)
                    if (seg != null) {
                        sendRelaySegment(flow, seg, psh = true)
                        off += seg.length
                        continue
                    }
                    // Window full: repair a hole, or probe a zero window so the device
                    // re-advertises it (RFC 1122 §4.2.2.17).
                    flow.sendWindow.dueRetransmit(now)?.let { sendRelaySegment(flow, it, psh = false) }
                    flow.sendWindow.reserveProbe(buf, off, now)?.let {
                        sendRelaySegment(flow, it, psh = false)
                        off += 1
                    }
                }
            }
            if (flow.closed.get()) return
            drainUnacked(flow)
            writeTun(
                VpnPacket.buildTcpSegment(
                    src = flow.dstIp, dst = flow.deviceIp,
                    srcPort = flow.dstPort, dstPort = flow.devicePort,
                    seq = flow.seqToDevice, ack = flow.ackToDevice,
                    fin = true, ackFlag = true,
                ),
            )
        } catch (e: IOException) {
            // Upstream read died while the flow was live (a graceful close is the n<=0 path
            // above). The device still believes the socket is ESTABLISHED: RST it so the app
            // reconnects now instead of retransmitting into a flow the relay has forgotten.
            // A teardown the relay initiated itself has closed=true (or running=false) already.
            if (running && !flow.closed.get()) {
                resetFlow(flow, "flow_relay_reset", flowRelayResetCount, e.javaClass.simpleName)
            }
        } finally {
            teardown(flow)
        }
    }

    /**
     * Bounded wait for the tail to be acknowledged before FIN. Teardown follows the FIN, so a
     * hole left under it would be the same permanent wedge the flow-control fix removes: the
     * device would keep ACKing the hole and nothing would be left to retransmit.
     */
    private fun drainUnacked(flow: TcpFlow) {
        val deadline = SystemClock.elapsedRealtime() + FIN_DRAIN_MS
        while (running && !flow.closed.get() && flow.sendWindow.hasUnacked() &&
            SystemClock.elapsedRealtime() < deadline
        ) {
            flow.sendWindow.dueRetransmit(SystemClock.elapsedRealtime())
                ?.let { sendRelaySegment(flow, it, psh = false) }
            try {
                Thread.sleep(DRAIN_POLL_MS)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                return
            }
        }
    }

    private fun sendRelaySegment(flow: TcpFlow, seg: TcpSendWindow.Segment, psh: Boolean) {
        val packet = VpnPacket.buildTcpSegment(
            src = flow.dstIp, dst = flow.deviceIp,
            srcPort = flow.dstPort, dstPort = flow.devicePort,
            seq = seg.seq, ack = flow.ackToDevice,
            psh = psh, ackFlag = true,
            payload = seg.payload, payloadOffset = 0, payloadLength = seg.length,
        )
        if (firstSegHex) {
            firstSegHex = false
            val base = if (flow.isV6) 40 else 20
            if (BuildConfig.DEBUG) Log.i(TAG, "tcp seghex PRE ${packet.size}B cksum=${VpnPacket.readShort(packet, base + 16)} hex=${packet.joinToString("") { "%02x".format(it) }}")
        }
        writeTun(packet)
        flow.lastActivity = System.currentTimeMillis()
    }

    /**
     * RST the device then drop the flow. Without the RST the device keeps an ESTABLISHED
     * socket retransmitting into a flow the relay no longer tracks — a silent stall that only
     * ends when the app's own TCP timeout fires.
     */
    private fun resetFlow(flow: TcpFlow, code: String, count: AtomicLong, detail: String? = null) {
        if (flow.closed.get()) return
        sendRst(flow)
        teardown(flow)
        count.incrementAndGet()
        // First occurrence per code per process keeps its detail row (exception class); the
        // 6 h flow_counters row carries the totals (support report 2027-01-02).
        if (flowDetailLogged.add(code)) diagnostics?.record(DiagnosticArea.VPN, code, detail)
    }

    private fun teardown(flow: TcpFlow) {
        if (flow.closed.getAndSet(true)) return
        flow.writer?.close() // wakes the per-flow writer so it exits
        flow.tap.onClosed() // exactly once: releases a held inspection buffer, leaves FlowRegistry
        flow.socket.closeQuietly()
        flows.remove(flow.key, flow) // identity-checked: a reset must not evict a same-key retry
    }

    /** Teardown close: an already-dead socket or fd is expected, not a failure. */
    private fun Closeable?.closeQuietly() {
        try {
            this?.close()
        } catch (e: IOException) {
            if (BuildConfig.DEBUG) Log.w(TAG, "close failed: ${e.message}")
        }
    }

    private fun tcpKey(ip: VpnPacket.IpHeader, tcp: VpnPacket.TcpHeader): String =
        "${ip.version}:${InetAddress.getByAddress(ip.src).hostAddress}:${tcp.srcPort}->" +
            "${InetAddress.getByAddress(ip.dst).hostAddress}:${tcp.dstPort}"

    private fun sweepLoop() {
        while (running) {
            Thread.sleep(120_000)
            val now = System.currentTimeMillis()
            for (flow in flows.values) {
                if (now - flow.lastActivity > FLOW_IDLE_SWEEP_MS) {
                    // A connected flow is still ESTABLISHED on the device: RST it (and record
                    // the sweep) so the app reconnects instead of writing into the void.
                    if (flow.connected.get()) resetFlow(flow, "flow_swept", flowSweptCount)
                    else teardown(flow)
                }
            }
            udpFlows.entries.removeIf { (key, flow) ->
                if (now - flow.lastActivity > FLOW_IDLE_SWEEP_MS) {
                    flow.tap.onClosed()
                    flow.socket.closeQuietly()
                    if (BuildConfig.DEBUG) Log.d(TAG, "swept udp flow $key")
                    true
                } else false
            }
        }
    }

    // ---- lifecycle ----

    override fun onRevoke() {
        Log.w(TAG, "MARKER: vpn-state REVOKED")
        diagnostics?.record(DiagnosticArea.VPN, "revoked")
        // ADR #344: the revoke must outlive this process — a fresh process reads STOPPED, and
        // on OEMs that keep the consent the background re-ensure would reclaim the slot.
        VpnLifecycle.markRevoked(this)
        setState(VpnEngineState.REVOKED)
        // FR-17: explicit turn-off beat (the worker is consent-gated); periodic beats keep
        // reporting STOPPED after this, and the 75-minute window only applies if beats stop.
        enqueueProtectionHeartbeatNow(this, stateOverride = "STOPPED")
        reason = "onRevoke"
        engine.onVpnRevoked() // §14 tamper counter, before the engine's shutdown
        postRevokeNotification()
        stopAll()
    }

    override fun onDestroy() {
        runCatching { contentResolver.unregisterContentObserver(privateDnsObserver) }
        stopAll()
        super.onDestroy()
    }

    private fun stopSinkhole() {
        if (state == VpnEngineState.STOPPED || state == VpnEngineState.REVOKED) { stopSelf(); return }
        diagnostics?.record(DiagnosticArea.VPN, "stopped")
        setState(VpnEngineState.STOPPED)
        enqueueProtectionHeartbeatNow(this, stateOverride = "STOPPED")
        reason = ""
        stopAll()
        Log.i(TAG, "MARKER: vpn-state STOPPED")
    }

    private fun fail(why: String) {
        diagnostics?.record(DiagnosticArea.VPN, "failed", why)
        setState(VpnEngineState.FAILED)
        enqueueProtectionHeartbeatNow(this)
        reason = why
        stopAll()
        Log.e(TAG, "MARKER: vpn-state FAILED $why")
    }

    private fun stopAll() {
        // First, before any teardown: the start worker's Dekker handshake reads this after
        // publishing the tunnel fields (finding #21).
        stopGeneration++
        running = false
        dnsRebindCallback?.let { cb ->
            runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
        }
        dnsRebindCallback = null
        scope.cancel()
        // §6.9: the Engine's single shutdown — bounded final flush, monitor unregister and the
        // "Website limits paused" notification. Reached from onDestroy, onRevoke, STOP, fail and
        // the pump's EOF path; the Engine's lifecycle guard makes every repeat a no-op.
        engine.stop()
        tunFd.closeQuietly()
        dnsSocket4.closeQuietly()
        dnsSocket6.closeQuietly()
        for (flow in flows.values) {
            flow.writer?.close() // stop the per-flow writer before its socket goes
            flow.tap.onClosed() // returns any held inspection buffer to the pool
            flow.socket.closeQuietly()
        }
        flows.clear()
        for (flow in udpFlows.values) {
            flow.tap.onClosed()
            flow.socket.closeQuietly()
        }
        udpFlows.clear()
        pendingDns.clear()
        recoveryHold4.reset()
        recoveryHold6.reset()
        exhaustionGate4.reset()
        exhaustionGate6.reset()
        tunFd = null; tunOut = null; dnsSocket4 = null; dnsSocket6 = null
        // After engine.stop()'s flush has run: releases the two threads.
        tickExecutor.shutdown()
        dbExecutor.shutdown()
        stopSelf()
    }

    /** Plan §8.4: REVOKED surfaces as a persistent notification. Suppressed without POST_NOTIFICATIONS — in-app surfacing is the Slice 4 engine's job (§9). */
    private fun postRevokeNotification() = postVpnSpikeNotification(
        getString(R.string.vpn_revoked_title),
        getString(R.string.vpn_revoked_text),
    )

    /**
     * Replaces the revoke spike once the tunnel is genuinely back, so the shade stops claiming
     * protection is off. Only when that notification is still showing: one the user dismissed is
     * not re-raised.
     */
    private fun replaceRevokeNotificationIfShowing() {
        try {
            val nm = getSystemService(NotificationManager::class.java)
            if (nm.activeNotifications.none { it.id == VPN_SPIKE_NOTIFICATION_ID }) return
            postVpnSpikeNotification(
                getString(R.string.vpn_restored_title),
                getString(R.string.vpn_restored_text),
            )
        } catch (e: Exception) {
            Log.d(TAG, "revoke notification refresh skipped: ${e.javaClass.simpleName}")
        }
    }

    private fun postVpnSpikeNotification(title: String, text: String) {
        try {
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(
                    VPN_SPIKE_CHANNEL,
                    getString(R.string.vpn_revoked_channel_name),
                    NotificationManager.IMPORTANCE_HIGH,
                ),
            )
            nm.notify(
                VPN_SPIKE_NOTIFICATION_ID,
                NotificationCompat.Builder(this, VPN_SPIKE_CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_sys_warning)
                    .setContentTitle(title)
                    .setContentText(text)
                    // #26: the copy says "Re-enable protection from the app." — the tap must
                    // land on Rules, where the activation row and consent dialog live.
                    .setContentIntent(
                        PendingIntent.getActivity(
                            this,
                            0,
                            Intent(this, MainActivity::class.java)
                                // Data = PendingIntent identity (extras are not): without
                                // it this shares request code 0 + a bare MainActivity intent
                                // with the protection/domain-usage taps and rewrites their
                                // tab extra (owner warning 2026-10-23).
                                .setData(NotificationTapTarget.of("vpn-spike"))
                                .putExtra(MainActivity.EXTRA_START_TAB, MainActivity.TAB_RULES)
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                        ),
                    )
                    .setAutoCancel(true)
                    .build(),
            )
        } catch (e: Exception) {
            Log.d(TAG, "vpn notification suppressed: ${e.javaClass.simpleName}")
        }
    }

    /**
     * Per-flow upstream writer: the TUN pump only enqueues (bounded, never blocks) and this
     * thread drains the queue into the upstream socket in order, including the device's FIN
     * half-close after the queued bytes. A stalled upstream therefore stalls only its own
     * flow — the queue fills, the device's chunks go unacknowledged and are retransmitted —
     * instead of the single pump thread that serves every flow and all DNS parsing.
     */
    private inner class UpstreamWriter(private val flow: TcpFlow, private val socket: Socket) {
        private val queue = OutboundQueue()

        /** Non-blocking; false = not accepted (queue full or closed) — the caller skips the ACK. */
        fun offer(data: ByteArray, off: Int, len: Int): Boolean = queue.offer(data, off, len)

        /** Ordered after accepted payload: [run] half-closes the socket once drained. */
        fun offerFin(): Boolean = queue.offerFin()

        /** Teardown: the writer exits without touching the socket again. */
        fun close() = queue.close()

        fun run() {
            try {
                while (true) {
                    when (val item = queue.take()) {
                        is OutboundQueue.Item.Chunk -> socket.outputStream.write(item.bytes)
                        OutboundQueue.Item.Fin -> {
                            // The device half-closed; the relay thread keeps reading the
                            // response side.
                            socket.shutdownOutput()
                            return
                        }
                        OutboundQueue.Item.Closed -> return
                    }
                }
            } catch (e: IOException) {
                // Upstream write died while the flow was live: RST the device (it still
                // believes the socket is ESTABLISHED) instead of going silent.
                if (running && !flow.closed.get()) {
                    resetFlow(flow, "flow_write_reset", flowWriteResetCount, e.javaClass.simpleName)
                }
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }

    private inner class TcpFlow(
        val key: String,
        val deviceIp: ByteArray,
        val devicePort: Int,
        val dstIp: ByteArray,
        val dstPort: Int,
        val isV6: Boolean,
        initialAckToDevice: Int,
        isn: Int,
        deviceWindow: Int,
    ) : FlowControl {
        val connected = AtomicBoolean(false)
        val closed = AtomicBoolean(false)
        @Volatile var ackToDevice: Int = initialAckToDevice

        /** Send-side sequence and window state ([TcpSendWindow]); [seqToDevice] is its next seq. */
        val sendWindow = TcpSendWindow(isn, deviceWindow)
        val seqToDevice: Int get() = sendWindow.nextSeq

        @Volatile var socket: Socket? = null
        /** Per-flow upstream writer; set before [connected] flips true. */
        @Volatile var writer: UpstreamWriter? = null
        @Volatile var finSeen: Boolean = false
        @Volatile var lastActivity: Long = System.currentTimeMillis()

        /** Set by [handleTcp] on the packet thread, before the device can send payload. */
        @Volatile var tap: FlowTap = PassThroughTap

        /**
         * Baseline Contract P2(c), added by S0: RST|ACK the device at the current sequence
         * numbers, then drop the flow. Safe from any thread — the single-syscall TUN write
         * and the atomic [closed] guard are the synchronization (the baseline has no
         * per-flow owner queue to post to; direct calls are equivalent here).
         */
        override fun reset() {
            if (closed.get()) return
            sendRst(this)
            teardown(this)
        }
    }

    /**
     * Created before the socket: the Engine decides admission (and may drop the tuple outright,
     * in which case no socket is ever opened). [reset] is a no-op for UDP — a datagram path has no
     * per-flow thread to signal, so the Engine's per-datagram exhaustion check is the enforcement
     * point (see `UdpActivityTap`); the registry sweep still reaches it for symmetry.
     */
    private inner class UdpFlow(
        val deviceIp: ByteArray,
        val devicePort: Int,
        val dstIp: ByteArray,
        val dstPort: Int,
    ) : FlowControl {
        @Volatile var socket: DatagramSocket? = null
        @Volatile var tap: FlowTap = PassThroughTap
        @Volatile var lastActivity: Long = System.currentTimeMillis()

        override fun reset() = Unit
    }

    /** Plan §8.3 SafeSearch chase context: the client query this upstream answer composes onto. */
    private class SafeSearchChase(
        val query: DnsMessages.Query,
        val packet: ByteArray,
        val offset: Int,
        val target: String,
    )

    private class PendingDns(
        val deviceIp: ByteArray,
        val devicePort: Int,
        val dnsIp: ByteArray,
        /** Upstream transport family (ADR #356); the reply family comes from the saved client addresses. */
        val transportV6: Boolean,
        val queryBytes: ByteArray,
        /** Parsed question, offsets relative to [queryBytes] (message at 0). */
        val query: DnsMessages.Query,
        val servFailBytes: ByteArray,
        /** Non-null when this pending entry is a SafeSearch target chase. */
        val chase: SafeSearchChase? = null,
    ) {
        /** Sends so far; the retry watchdog increments before each re-send. */
        @Volatile var attempts = 1
        @Volatile var lastSentAtMs = SystemClock.elapsedRealtime()

        /** First-send stamp for the 6 h latency average (observability directive 2026-12-22). */
        val startedAtMs = SystemClock.elapsedRealtime()

        /** Every endpoint this query was sent to (§4.7, ADR #356); only they may answer it. */
        @Volatile var sentTo: Set<InetAddress> = emptySet()

        /** Endpoint of the latest successful send; anything else accepted is a late answer. */
        @Volatile var lastSentTo: InetAddress? = null
    }
}

/**
 * ADR #396: after receive() threw on [failed], the loop survives only when a rebind already
 * swapped a different socket in; a failure on the current socket still ends the loop.
 */
internal fun dnsReceiveLoopContinues(running: Boolean, failed: DatagramSocket, current: DatagramSocket?): Boolean =
    running && current != null && failed !== current
