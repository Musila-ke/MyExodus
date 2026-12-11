package com.example.myexodus.domainintel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Plan §4.12 wire contract: `functions/protection-heartbeat-logic.js` validates exactly these
 * field names and the closed state/freshness vocabularies. AR-07: the payload must never carry
 * category activity, so the key-set assertion pins the whole allowed surface.
 */
class ProtectionHeartbeatWireTest {

    private val facts = DomainIntelRuntime.ProtectionFacts(
        datasetSequence = 4,
        policyGeneration = 2,
        freshness = "FRESH",
    )

    @Test
    fun stateOf_mapsEveryStatusToTheClosedVocabulary() {
        assertNull(ProtectionHeartbeatWire.stateOf(DomainIntelStatus.STARTING))
        assertEquals("STOPPED", ProtectionHeartbeatWire.stateOf(DomainIntelStatus.STOPPED))
        assertEquals(
            "ACTIVE",
            ProtectionHeartbeatWire.stateOf(DomainIntelStatus.ACTIVE_UDP_DNS_ONLY),
        )
        assertEquals(
            "DISABLED",
            ProtectionHeartbeatWire.stateOf(DomainIntelStatus.REMOTE_DISABLED),
        )
        listOf(
            DomainIntelStatus.DEGRADED_PRIVATE_DNS,
            DomainIntelStatus.DEGRADED_POLICY_UNAVAILABLE,
            DomainIntelStatus.DEGRADED_DATASET_MISSING,
            DomainIntelStatus.DEGRADED_DATASET_INVALID,
            DomainIntelStatus.DEGRADED_STALE_DATASET,
            DomainIntelStatus.ERROR,
        ).forEach {
            assertEquals("DEGRADED", ProtectionHeartbeatWire.stateOf(it))
        }
    }

    @Test
    fun payload_isExactlyTheHeartbeatFieldSet() {
        val payload = ProtectionHeartbeatWire.payload(
            facts = facts,
            state = "ACTIVE",
            installationId = "fid-1",
            appVersion = "1.1.60",
            pairingVersion = "pair-1:2",
            challenge = null,
        )
        assertEquals(
            setOf(
                "installationId",
                "state",
                "freshness",
                "datasetSequence",
                "policyGeneration",
                "appVersion",
                "pairingVersion",
            ),
            payload.keys,
        )
        assertEquals("fid-1", payload["installationId"])
        assertEquals("ACTIVE", payload["state"])
        assertEquals("FRESH", payload["freshness"])
        assertEquals(4L, payload["datasetSequence"])
        assertEquals(2L, payload["policyGeneration"])
        assertEquals("1.1.60", payload["appVersion"])
        assertEquals("pair-1:2", payload["pairingVersion"])
        assertFalse(payload.containsKey("challenge"))
    }

    @Test
    fun payload_carriesTheChallengeOnlyWhenKnown() {
        val payload = ProtectionHeartbeatWire.payload(
            facts = facts,
            state = "STOPPED",
            installationId = "fid-1",
            appVersion = "1.1.60",
            pairingVersion = "",
            challenge = "challenge_1234",
        )
        assertEquals("challenge_1234", payload["challenge"])
    }

    @Test
    fun pairingVersion_sortsByPairIdAndCapsAtTheWireLimit() {
        assertEquals(
            "pair-a:1,pair-b:3",
            ProtectionHeartbeatWire.pairingVersion(listOf("pair-b" to 3, "pair-a" to 1)),
        )
        val capped = ProtectionHeartbeatWire.pairingVersion((1..100).map { "p$it" to it })
        assertEquals(512, capped.length)
    }
}
