package com.example.myexodus.data.db.entity

import androidx.room3.ColumnInfo
import androidx.room3.Entity
import androidx.room3.Index

/**
 * Recipient-local record of a desktop-browser alert delivered by push (owner directive
 * 2026-12-30: extension removal signals and permission losses belong in Recent activity and
 * Rules & blocks, clickable through to Rules & blocks — a tray notification alone is gone
 * once dismissed). Browser alerts travel as FCM wakes only (no mailbox document), so neither
 * feed source could see them. One row per delivered alert; detail is retained 30 days,
 * matching the journal.
 */
@Entity(
    tableName = "partner_browser_alert",
    primaryKeys = ["pair_id", "event_id"],
    indices = [Index(value = ["occurred_at_ms"])],
)
data class PartnerBrowserAlert(
    @ColumnInfo(name = "pair_id") val pairId: String,
    /** The push's opaque alert id — an at-least-once redelivery collides on it and is ignored. */
    @ColumnInfo(name = "event_id") val eventId: String,
    /** Closed wire kind: `UNINSTALL`, `HOST_ACCESS_LOST`, `PRIVATE_WINDOW_LOST`, or
     *  `SITE_BLOCKED` (personal-rule site blocked on the laptop browser, #220). */
    @ColumnInfo(name = "kind") val kind: String,
    /** The blocked personal-rule host for `SITE_BLOCKED` rows; null for every other kind. */
    @ColumnInfo(name = "host") val host: String? = null,
    @ColumnInfo(name = "occurred_at_ms") val occurredAtMs: Long,
    @ColumnInfo(name = "expires_at_ms") val expiresAtMs: Long,
)
