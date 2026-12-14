package com.example.myexodus.domainintel

import com.example.myexodus.vpn.VpnEngineState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
    fun stateOf_joinsRuntimeStatusWithTheLiveEngineState() {
        assertEquals(
            "ACTIVE",
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.ACTIVE_UDP_DNS_ONLY,
                VpnEngineState.ACTIVE,
            ),
        )
        assertEquals(
            "DEGRADED",
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.DEGRADED_STALE_DATASET,
                VpnEngineState.ACTIVE,
            ),
        )
        // Engine degraded lowers an active claim; non-protection states pass through.
        assertEquals(
            "DEGRADED",
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.ACTIVE_UDP_DNS_ONLY,
                VpnEngineState.DEGRADED,
            ),
        )
        assertEquals(
            "STOPPED",
            ProtectionHeartbeatWire.stateOf(DomainIntelStatus.STOPPED, VpnEngineState.DEGRADED),
        )
        assertEquals(
            "DISABLED",
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.REMOTE_DISABLED,
                VpnEngineState.DEGRADED,
            ),
        )
        // Tunnel down: an active claim is not protection the device has.
        listOf(VpnEngineState.STOPPED, VpnEngineState.FAILED, VpnEngineState.REVOKED).forEach {
            assertEquals(
                "STOPPED",
                ProtectionHeartbeatWire.stateOf(DomainIntelStatus.ACTIVE_UDP_DNS_ONLY, it),
            )
            assertEquals(
                "STOPPED",
                ProtectionHeartbeatWire.stateOf(
                    DomainIntelStatus.DEGRADED_DATASET_MISSING,
                    it,
                ),
            )
            assertEquals(
                "STOPPED",
                ProtectionHeartbeatWire.stateOf(DomainIntelStatus.STOPPED, it),
            )
            assertEquals(
                "DISABLED",
                ProtectionHeartbeatWire.stateOf(DomainIntelStatus.REMOTE_DISABLED, it),
            )
        }
        // STARTING has no reading yet and may not claim running protection.
        assertNull(
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.ACTIVE_UDP_DNS_ONLY,
                VpnEngineState.STARTING,
            ),
        )
        assertNull(
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.DEGRADED_STALE_DATASET,
                VpnEngineState.STARTING,
            ),
        )
        assertEquals(
            "STOPPED",
            ProtectionHeartbeatWire.stateOf(DomainIntelStatus.STOPPED, VpnEngineState.STARTING),
        )
        assertEquals(
            "DISABLED",
            ProtectionHeartbeatWire.stateOf(
                DomainIntelStatus.REMOTE_DISABLED,
                VpnEngineState.STARTING,
            ),
        )
        assertNull(ProtectionHeartbeatWire.stateOf(DomainIntelStatus.STARTING, VpnEngineState.ACTIVE))
    }

    @Test
    fun stateOf_neverClaimsActiveUnlessStatusAndEngineAreBothActive() {
        val vocabulary = setOf("ACTIVE", "DEGRADED", "STOPPED", "DISABLED")
        for (status in DomainIntelStatus.values()) {
            for (engine in VpnEngineState.values()) {
                val wire = ProtectionHeartbeatWire.stateOf(status, engine)
                if (wire != null) {
                    assertTrue("$wire for $status/$engine", wire in vocabulary)
                }
                if (wire == "ACTIVE") {
                    assertEquals(DomainIntelStatus.ACTIVE_UDP_DNS_ONLY, status)
                    assertEquals(VpnEngineState.ACTIVE, engine)
                }
                if (status == DomainIntelStatus.STARTING) assertNull(wire)
                // An engine still starting cannot back any protection claim, whatever the
                // runtime status says.
                if (engine == VpnEngineState.STARTING) {
                    val claimsProtection = status == DomainIntelStatus.ACTIVE_UDP_DNS_ONLY ||
                        status.name.startsWith("DEGRADED") ||
                        status == DomainIntelStatus.ERROR
                    if (claimsProtection) assertNull(wire)
                }
            }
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
