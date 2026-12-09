package com.example.myexodus.accountability.enrollment

/**
 * Typed-await shorthand for the instrumented pairing harnesses: the happy path returns the
 * verified material; anything else fails with the rejection reason (or "timed out").
 */
internal suspend fun PairingFlow.awaitPartnerReady(
    token: PairingToken,
    timeoutMillis: Long,
): PairingFlow.InitiatorAwait = when (val result = awaitPartner(token, timeoutMillis)) {
    is PairingFlow.InitiatorAwaitResult.Ready -> result.await
    is PairingFlow.InitiatorAwaitResult.Rejected ->
        throw AssertionError("awaitPartner rejected: ${result.reason}")
    PairingFlow.InitiatorAwaitResult.TimedOut -> throw AssertionError("awaitPartner timed out")
}
