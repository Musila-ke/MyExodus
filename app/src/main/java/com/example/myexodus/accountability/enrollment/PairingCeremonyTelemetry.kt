package com.example.myexodus.accountability.enrollment

/**
 * Pairing plan §14 bullet 1 on the shipped surface: **one event per ceremony terminal**, so a
 * rising REJECTED rate is visible as the security signal the plan calls it (not just a UX dip).
 *
 * [reason] carries the failure cause as a closed-vocabulary token (Decision 12): raw developer
 * reasons name key-parsing and registration internals and can carry free text, so
 * [reasonTokenOf] maps them onto stable tokens. The same token goes to the support ledger —
 * that is what makes a remote "pairing didn't work" diagnosable without logcat (owner direction
 * 2026-12-09, ADR #325: a verification rejection used to record as `ceremony_expired` with no
 * cause, sending the owner chasing a TTL that never lapsed).
 *
 * The plan's reason vocabulary maps as follows (recorded in ADR #101):
 * - `user_cancelled` — the only shipped cancel reason; leaving mid-ceremony and tapping
 *   "Cancel invitation" are both explicit user actions against a live token.
 * - `superseded` — no shipped counterpart: the old model's single-active-session lock was
 *   superseded by the token-doc design, where every invitation is independent.
 * - `process_restart_required` — no shipped counterpart: the ceremony holds no keys across a
 *   process death (the pending payload is in-memory), so a restart drops the attempt cleanly
 *   and the token dies with its TTL. Nothing to require.
 *
 * Metadata only (Decision 12's data contract): an outcome token and a reason token, never a
 * pairId, label, uid, SAS, or any protocol material.
 */
class PairingCeremonyTelemetry(
    private val report: (String) -> Unit,
    /** Local support-ledger sink (owner 2026-12-05); the Crashlytics rail stays the default. */
    private val ledger: ((Outcome, String?) -> Unit)? = null,
) {

    fun outcome(outcome: Outcome, reason: String? = null) {
        val token = reason?.let(::reasonTokenOf)
        report("$EVENT_OUTCOME outcome=${outcome.wire}" + (token?.let { " reason=$it" } ?: ""))
        ledger?.invoke(outcome, token)
    }

    /** The shipped terminal set — every value is a terminal a human actually reaches. */
    enum class Outcome(val wire: String) {
        /** Both devices signed; the pairing activated. */
        PAIRED("paired"),

        /** The human said the SAS digits differ — the token is killed; neither side proceeds. */
        SAS_MISMATCH("sas_mismatch"),

        /** The 10-minute token TTL ran out (invite wait timeout, or expired at join/submit). */
        EXPIRED("expired"),

        /** A join found the code already consumed (someone else joined first). */
        TOKEN_USED("token_used"),

        /** The user abandoned the ceremony (back row with a live token, or an explicit cancel). */
        CANCELLED("cancelled"),

        /** Anything else terminal: transport/offline, verification rejection, registration failure. */
        FAILED("failed"),
    }

    companion object {
        const val EVENT_OUTCOME = "pairing_ceremony_outcome"

        /**
         * Maps every internal failure reason onto one stable token. The output set is closed:
         * the support report and Crashlytics chart these strings, and a raw reason must never
         * ride the wire (Decision 12). Unknown reasons collapse to `other` — the raw reason
         * stays in logcat for a developer.
         */
        fun reasonTokenOf(reason: String): String = when {
            reason == "SERVER_REJECTED" -> "server_rejected"
            reason == "not_signed_in" -> "not_signed_in"
            reason == "transport" -> "transport"
            reason.startsWith("attestation:") -> when {
                reason.contains("PKIX") || reason.contains("certificate chain") -> "verify_chain"
                reason.contains("challenge") -> "verify_challenge"
                reason.contains("SOFTWARE") -> "verify_software"
                reason.contains("origin") || reason.contains("purpose") -> "verify_key_description"
                else -> "verify_attestation"
            }
            reason == "sessionId mismatch" -> "verify_session"
            reason == "malformed certificate chain" -> "verify_chain_malformed"
            reason == "transcript signature invalid" -> "verify_signature"
            reason.startsWith("agreement key unparseable") ||
                reason.startsWith("initiator agreement key unparseable") -> "verify_agreement_key"
            reason == "SAME_KEY" -> "same_key"
            reason == "SELF_PAIRING" -> "self_pairing"
            reason == "PAIRING_ACTIVE" ||
                reason == "an active pairing with different material already exists" -> "pairing_active"
            reason == "TRANSCRIPT_MISMATCH" -> "transcript_mismatch"
            reason == "RATE_LIMITED" -> "rate_limited"
            reason == "PROTOCOL_VERSION_UNSUPPORTED" -> "protocol_unsupported"
            reason == "registration bound an unexpected pair id" -> "registration_mismatch"
            reason.startsWith("could not register pairing") -> "registration_failed"
            reason == "partner registration never completed — pairing aborted" -> "registration_pending"
            reason.startsWith("invalid invitation code") -> "code_invalid"
            reason.startsWith("malformed pairing QR") -> "code_malformed"
            else -> "other"
        }
    }
}
