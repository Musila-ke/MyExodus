package com.example.myexodus.data.db.dao

import androidx.room3.Dao
import androidx.room3.Insert
import androidx.room3.OnConflictStrategy
import androidx.room3.Query
import com.example.myexodus.data.db.entity.PartnerRuleChange

@Dao
interface PartnerRuleChangeDao {

    /** Redelivered events collide on (pair, event) and are ignored, never duplicated.
     *  Returns the new row id, or -1 when the collision was ignored. */
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insert(row: PartnerRuleChange): Long

    @Query(
        "SELECT * FROM partner_rule_change WHERE pair_id = :pairId AND expires_at_ms > :nowMs " +
            "ORDER BY occurred_at_minute DESC LIMIT :limit",
    )
    suspend fun recent(pairId: String, nowMs: Long, limit: Int): List<PartnerRuleChange>

    @Query("DELETE FROM partner_rule_change WHERE expires_at_ms <= :nowMs")
    suspend fun deleteExpired(nowMs: Long): Int

    /** The live row supersedes a backfill restatement that arrived ahead of it (one mailbox
     *  batch, createdAt tie broken by event-id order); the rule's story is the live row. */
    @Query("DELETE FROM partner_rule_change WHERE pair_id = :pairId AND event_id = :eventId")
    suspend fun deleteByEventId(pairId: String, eventId: String): Int

    /** Backfill dedupe: whether this rule's story already reached the feed (live or
     *  history row), so a restated history row is skipped rather than doubled. */
    @Query(
        "SELECT COUNT(*) FROM partner_rule_change WHERE pair_id = :pairId " +
            "AND rule_id = :ruleId AND expires_at_ms > :nowMs",
    )
    suspend fun countForRule(pairId: String, ruleId: String, nowMs: Long): Int

    @Query("DELETE FROM partner_rule_change WHERE pair_id IN (:pairIds)")
    suspend fun deleteFor(pairIds: List<String>): Int
}
