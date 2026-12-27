package com.example.myexodus.browser.pairing

import org.junit.Assert.assertEquals
import org.junit.Test

class PolicyKeyRegistrationTest {

    // Frozen from functions/browser-extension/protocol.js keyRegisterSigningMessage (Node),
    // generated 2026-12-28 with the same fields — the Kotlin bytes must match it verbatim.
    @Test
    fun signingMessageMatchesTheNodeProtocolImplementation() {
        val message = PolicyKeyRegistration.signingMessage(
            accountUid = "acct-uid-fixed-1",
            keyId = "keyid-fixed-0001",
            policyEpoch = "11111111-2222-3333-4444-555555555555",
            algorithm = "ES256-P256",
            publicKey = "PUBLICKEY",
            requestId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        )
        assertEquals(
            "MYEXODUS-ANDROID-POLICY-KEY-REGISTER-V1\n" +
                "{\"accountUid\":\"acct-uid-fixed-1\",\"algorithm\":\"ES256-P256\"," +
                "\"keyId\":\"keyid-fixed-0001\",\"policyEpoch\":\"11111111-2222-3333-4444-555555555555\"," +
                "\"publicKey\":\"PUBLICKEY\",\"requestId\":\"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"}",
            String(message, Charsets.UTF_8),
        )
    }
}
