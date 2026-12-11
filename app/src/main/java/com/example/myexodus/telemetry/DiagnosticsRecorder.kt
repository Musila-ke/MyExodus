package com.example.myexodus.telemetry

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.core.content.edit
import com.example.myexodus.BuildConfig
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import javax.inject.Inject
import javax.inject.Singleton
import org.json.JSONArray
import org.json.JSONObject

/** Closed areas for the diagnostics ledger. [wire] appears in the local support export and in
 *  the Crashlytics breadcrumb; it never contains user content. */
enum class DiagnosticArea(val wire: String) {
    VPN("vpn"),
    APP_LOCK("app_lock"),
    BACKUP("backup"),
    PARTNER("partner"),
    PLAN("plan"),
    RECOVERY("recovery"),
    UPDATE("update"),
    ACCESSIBILITY("accessibility"),
    PERMISSIONS("permissions"),
    DATABASE("database"),
    NOTIFICATIONS("notifications"),
    SOS("sos"),
    BLOCKING("blocking"),
    DOMAIN_USAGE("domain_usage"),
    DOMAIN_INTEL("domain_intel"),
    WIDGET("widget"),
    ACCOUNT("account"),
    STREAKS("streaks"),
}

data class DiagnosticEntry(
    val atMs: Long,
    val area: String,
    val code: String,
    val detail: String?,
)

/**
 * Owner direction 2026-12-05: one bounded, privacy-safe outcome ledger for every feature, so a
 * remote user's "X doesn't work" is diagnosed from a shared support export instead of a guess.
 * Callers pass closed-vocabulary constants for [record]'s code and detail — never labels,
 * package names, partner names, rule names, or any user text (Decision-12 contract). The same
 * entry also goes to Crashlytics through [CrashReporting.featureOutcome], which honors the
 * Settings opt-out; the local ledger is only ever read by the user's own support export.
 */
@Singleton
class DiagnosticsRecorder @Inject constructor(
    @ApplicationContext context: Context,
    private val crashReporting: CrashReporting,
) {
    private val app = context.applicationContext

    // CE storage: a pre-unlock process cannot touch these prefs; the remote hop still runs.
    private val prefs by lazy {
        runCatching { app.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }.getOrNull()
    }

    fun record(area: DiagnosticArea, code: String, detail: String? = null) {
        recordAt(area, code, detail, System.currentTimeMillis())
    }

    fun entries(): List<DiagnosticEntry> = synchronized(LOCK) {
        val array = runCatching { read() }.getOrDefault(JSONArray())
        val cutoff = System.currentTimeMillis() - RETENTION_MS
        buildList {
            for (i in 0 until array.length()) {
                val entry = array.optJSONObject(i) ?: continue
                // The export promises at most 30 days; pruning on write alone would leak
                // older rows into an export taken after a long idle stretch.
                if (entry.optLong(K_TIME) < cutoff) continue
                add(
                    DiagnosticEntry(
                        atMs = entry.optLong(K_TIME),
                        area = entry.optString(K_AREA),
                        code = entry.optString(K_CODE),
                        detail = entry.optString(K_DETAIL).takeIf { it.isNotBlank() },
                    ),
                )
            }
        }
    }

    /** The plain-text support bundle: header facts plus the retained entries, newest last. */
    fun exportText(nowMs: Long = System.currentTimeMillis()): String {
        val format = timeFormat()
        return buildString {
            appendLine("MyExodus support report")
            appendLine(
                "Generated: ${format.format(Instant.ofEpochMilli(nowMs))} " +
                    "(${ZoneId.systemDefault().id})",
            )
            appendLine("App: ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
            appendLine(
                "Device: ${Build.MANUFACTURER} ${Build.MODEL} · " +
                    "Android ${Build.VERSION.SDK_INT}",
            )
            appendLine("Events below are closed-vocabulary; retained at most 30 days.")
            entries().forEach { entry ->
                append(format.format(Instant.ofEpochMilli(entry.atMs)))
                append(' ').append(entry.area).append(": ").append(entry.code)
                entry.detail?.let { append(" (").append(it).append(')') }
                appendLine()
            }
        }
    }

    @Suppress("VisibleForTests")
    internal fun recordAt(
        area: DiagnosticArea,
        code: String,
        detail: String?,
        atMs: Long,
    ) {
        // A detail that sanitizes to punctuation only ("_") carries no information; store it
        // as absent so the export never shows a token the caller never meant.
        val cleanDetail = detail?.let(::clean)?.takeIf { it.any(Char::isLetterOrDigit) }
        val entry = JSONObject()
            .put(K_TIME, atMs)
            .put(K_AREA, area.wire)
            .put(K_CODE, clean(code))
            .apply { cleanDetail?.let { put(K_DETAIL, it) } }
        runCatching {
            synchronized(LOCK) {
                // An unreadable ledger starts over instead of permanently refusing writes —
                // the support export must keep working after one corrupted row.
                val kept = runCatching { pruned(read(), atMs) }.getOrDefault(JSONArray())
                kept.put(entry)
                while (kept.length() > MAX_ENTRIES) kept.remove(0)
                prefs?.edit { putString(KEY, kept.toString()) }
            }
        }.onFailure { Log.w(TAG, "diagnostics write failed", it) }
        crashReporting.featureOutcome(
            event = "diag/${area.wire}",
            outcome = clean(code),
            reason = cleanDetail,
        )
    }

    private fun read(): JSONArray {
        val raw = prefs?.getString(KEY, null) ?: return JSONArray()
        return JSONArray(raw)
    }

    private fun pruned(array: JSONArray, nowMs: Long): JSONArray {
        val kept = JSONArray()
        for (i in 0 until array.length()) {
            val entry = array.optJSONObject(i) ?: continue
            if (nowMs - entry.optLong(K_TIME) <= RETENTION_MS) kept.put(entry)
        }
        return kept
    }

    /** Keeps only characters a closed-vocabulary token can carry; caps the length. */
    private fun clean(value: String): String =
        value.replace(NON_TOKEN, "_").take(MAX_FIELD_LENGTH)

    private fun timeFormat(): DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss").withZone(ZoneId.systemDefault())

    companion object {
        private const val TAG = "MyExodusDiagnostics"
        private const val PREFS = "diagnostics_ledger"
        private const val KEY = "entries"
        private const val K_TIME = "t"
        private const val K_AREA = "a"
        private const val K_CODE = "c"
        private const val K_DETAIL = "d"
        private const val MAX_ENTRIES = 500
        private const val MAX_FIELD_LENGTH = 64
        private const val RETENTION_MS = 30L * 24 * 60 * 60 * 1000
        private val NON_TOKEN = Regex("[^A-Za-z0-9_.:+-]")
        private val LOCK = Any()
    }
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface DiagnosticsEntryPoint {
    fun diagnosticsRecorder(): DiagnosticsRecorder
}

/** For static holders (e.g. VpnLifecycle) that cannot take constructor injection. */
fun diagnosticsRecorderOrNull(context: Context): DiagnosticsRecorder? = runCatching {
    EntryPointAccessors.fromApplication(
        context.applicationContext,
        DiagnosticsEntryPoint::class.java,
    ).diagnosticsRecorder()
}.getOrNull()
