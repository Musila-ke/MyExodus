package com.example.myexodus.domainintel

import com.google.firebase.functions.FirebaseFunctionsException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Robolectric: loading Firebase's exception class needs the android runtime under test. */
@RunWith(RobolectricTestRunner::class)
class ProtectionHeartbeatConsentTest {

    @Test
    fun consentRequired_isTheOnlyTerminalConsentRejection() {
        val denied = FirebaseFunctionsException.Code.PERMISSION_DENIED
        assertTrue(ProtectionHeartbeat.isTerminalConsentRejection(denied, "CONSENT_REQUIRED"))
        assertFalse(ProtectionHeartbeat.isTerminalConsentRejection(denied, "INSTALL_NOT_REGISTERED"))
        assertFalse(ProtectionHeartbeat.isTerminalConsentRejection(denied, "ACCOUNT_DELETING"))
        assertFalse(
            ProtectionHeartbeat.isTerminalConsentRejection(
                FirebaseFunctionsException.Code.INTERNAL,
                "CONSENT_REQUIRED",
            ),
        )
    }
}
