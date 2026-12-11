package com.example.myexodus.domainintel

import android.database.sqlite.SQLiteDatabase
import android.util.Log
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Read-only handle to one immutable dataset file (plan §4.3, §8.5). Open flags plus
 * `PRAGMA query_only` make writes impossible at both the OS and SQLite layers; the page cache
 * is capped at 8 MiB; every lookup is a bounded indexed query on the reversed-domain keys.
 *
 * Lifetime is lease-based (plan §4.6): the initial reference transfers to the published
 * snapshot, each lookup acquires a short lease, and the underlying SQLiteDatabase closes only
 * when the snapshot retires and the last lease is released — a swap never closes a handle
 * mid-query.
 */
class DomainDataset private constructor(
    private val db: SQLiteDatabase,
    val sequence: Long,
    val file: File,
    val rowCount: Long,
) {

    private val refs = AtomicInteger(1) // the runtime's own reference
    private val retired = AtomicBoolean(false)

    /** Acquire a lease; false once the handle is retired and drained. */
    fun tryAcquire(): Boolean {
        while (true) {
            val current = refs.get()
            if (current <= 0) return false
            if (refs.compareAndSet(current, current + 1)) return true
        }
    }

    fun release() {
        val left = refs.decrementAndGet()
        if (left == 0 && retired.get()) closeQuietly()
    }

    /** Drop the runtime's reference; closes once every lease is released. */
    fun retire() {
        if (!retired.compareAndSet(false, true)) return
        release()
    }

    /** Distinct category ids for any of the reversed candidates. Never throws. */
    fun lookupCategories(reversedCandidates: List<String>): IntArray {
        if (reversedCandidates.isEmpty()) return EMPTY
        val placeholders = reversedCandidates.joinToString(",") { "?" }
        val sql = "SELECT DISTINCT category_id FROM domain_category WHERE reversed_domain IN ($placeholders)"
        return runCatching {
            db.rawQuery(sql, reversedCandidates.toTypedArray()).use { cursor ->
                if (cursor.count == 0) return@use EMPTY
                val ids = IntArray(cursor.count)
                var i = 0
                while (cursor.moveToNext()) ids[i++] = cursor.getInt(0)
                ids
            }
        }.getOrElse {
            Log.w(TAG, "lookup failed: ${it.javaClass.simpleName}")
            EMPTY
        }
    }

    /**
     * Plan §4.8 step 5 content checks beyond the structural open: the declared row count,
     * category ids bounded to the taxonomy domain, and the indexed lookup present. Returns a
     * closed problem code, or null when the artifact is acceptable.
     */
    fun contentProblem(expectedRows: Long): String? = try {
        if (rowCount != expectedRows) {
            "rows_mismatch"
        } else {
            val bounds = db.rawQuery(
                "SELECT MIN(category_id), MAX(category_id), COUNT(DISTINCT category_id) " +
                    "FROM domain_category",
                null,
            ).use { cursor ->
                if (!cursor.moveToFirst()) return "categories_unreadable"
                intArrayOf(cursor.getInt(0), cursor.getInt(1), cursor.getInt(2))
            }
            when {
                bounds[0] < 1 || bounds[1] > DatasetUpdateConfig.MAX_CATEGORIES ||
                    bounds[2] < 1 -> "categories_invalid"
                else -> {
                    val indexes = db.rawQuery(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type='index' " +
                            "AND name='idx_domain_category_lookup'",
                        null,
                    ).use { if (it.moveToFirst()) it.getInt(0) else 0 }
                    if (indexes == 1) null else "index_missing"
                }
            }
        }
    } catch (e: Exception) {
        "content_check_failed"
    }

    private fun closeQuietly() {
        runCatching { db.close() }
    }

    companion object {
        const val TAG = "MyExodusDomainDataset"
        const val SCHEMA_VERSION = 1
        private val EMPTY = IntArray(0)

        /** Column in `PRAGMA user_version` the compiler stamps (tools/domain-dataset). */
        const val REQUIRED_USER_VERSION = 1

        /**
         * Opens and structurally validates a dataset file. Returns null on any failure —
         * callers keep the previous snapshot and surface DEGRADED_DATASET_INVALID. The caller
         * verifies the activation hash against the committed row first (§8.10); this check
         * covers presence, schema shape and a cheap `quick_check`.
         */
        fun open(file: File, sequence: Long): DomainDataset? {
            if (!file.isFile || file.length() == 0L) return null
            val db = runCatching {
                SQLiteDatabase.openDatabase(
                    file.path,
                    null,
                    SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
                )
            }.getOrNull() ?: return null
            return try {
                db.execSQL("PRAGMA query_only=1")
                db.execSQL("PRAGMA cache_size=-8192") // negative = KiB → 8 MiB
                val userVersion = db.rawQuery("PRAGMA user_version", null).use {
                    if (it.moveToFirst()) it.getInt(0) else -1
                }
                if (userVersion != REQUIRED_USER_VERSION) throw IllegalStateException("user_version=$userVersion")
                val tables = db.rawQuery(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name IN " +
                        "('domain_category','category','source_provenance')",
                    null,
                ).use { c -> buildSet { while (c.moveToNext()) add(c.getString(0)) } }
                if (tables.size != 3) throw IllegalStateException("schema tables=$tables")
                val quickCheck = db.rawQuery("PRAGMA quick_check", null).use {
                    if (it.moveToFirst()) it.getString(0) else "no-result"
                }
                if (quickCheck != "ok") throw IllegalStateException("quick_check=$quickCheck")
                val rowCount = db.rawQuery("SELECT count(*) FROM domain_category", null).use {
                    if (it.moveToFirst()) it.getLong(0) else 0L
                }
                DomainDataset(db, sequence, file, rowCount)
            } catch (e: Exception) {
                Log.w(TAG, "dataset rejected: ${e.javaClass.simpleName} ${e.message}")
                runCatching { db.close() }
                null
            }
        }
    }
}
