package com.example.myexodus.accountability.enrollment

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * §14 bullet 1 (task #37): the wire vocabulary is a query contract — Crashlytics-side counts
 * group by these exact strings, so a silent rename would split a metric's history. Pinned here.
 */
class PairingCeremonyTelemetryTest {

    @Test
    fun everyOutcome_reportsTheDocumentedWireString() {
        val events = mutableListOf<String>()
        val telemetry = PairingCeremonyTelemetry(report = { events += it })

        telemetry.outcome(PairingCeremonyTelemetry.Outcome.PAIRED)
        telemetry.outcome(PairingCeremonyTelemetry.Outcome.SAS_MISMATCH)
        telemetry.outcome(PairingCeremonyTelemetry.Outcome.EXPIRED)
        telemetry.outcome(PairingCeremonyTelemetry.Outcome.TOKEN_USED)
        telemetry.outcome(PairingCeremonyTelemetry.Outcome.CANCELLED)
        telemetry.outcome(PairingCeremonyTelemetry.Outcome.FAILED)

        assertEquals(
            listOf(
                "pairing_ceremony_outcome outcome=paired",
                "pairing_ceremony_outcome outcome=sas_mismatch",
                "pairing_ceremony_outcome outcome=expired",
                "pairing_ceremony_outcome outcome=token_used",
                "pairing_ceremony_outcome outcome=cancelled",
                "pairing_ceremony_outcome outcome=failed",
            ),
            events,
        )
    }

    @Test
    fun failureReasons_mapToClosedTokensOnBothRails() {
        val events = mutableListOf<String>()
        val ledger = mutableListOf<Pair<PairingCeremonyTelemetry.Outcome, String?>>()
        val telemetry = PairingCeremonyTelemetry(
            report = { events += it },
            ledger = { outcome, reason -> ledger += outcome to reason },
        )

        val cases = listOf(
            "attestation: certificate chain failed PKIX validation" to "verify_chain",
            "attestation: key attests SOFTWARE" to "verify_software",
            "sessionId mismatch" to "verify_session",
            "SAME_KEY" to "same_key",
            "something nobody anticipated" to "other",
        )
        cases.forEach { (reason, _) -> telemetry.outcome(PairingCeremonyTelemetry.Outcome.FAILED, reason) }

        assertEquals(
            cases.map { (_, token) -> "pairing_ceremony_outcome outcome=failed reason=$token" },
            events,
        )
        assertEquals(cases.map { (_, token) -> PairingCeremonyTelemetry.Outcome.FAILED to token }, ledger)
    }
}
