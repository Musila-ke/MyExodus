package com.example.myexodus.browser.pairing

import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.JsonValue

/**
 * Proof-of-possession message for `POST /api/v1/android/browser-policy-key` (plan §8.5):
 * `MYEXODUS-ANDROID-POLICY-KEY-REGISTER-V1\n` + UTF-8 JCS bytes of
 * `{accountUid, algorithm, keyId, policyEpoch, publicKey, requestId}`. Mirrors the VPS
 * `keyRegisterSigningMessage` in `functions/browser-extension/protocol.js` byte for byte.
 */
object PolicyKeyRegistration {
    const val LABEL = "MYEXODUS-ANDROID-POLICY-KEY-REGISTER-V1"
    const val ALGORITHM = "ES256-P256"

    fun signingMessage(
        accountUid: String,
        keyId: String,
        policyEpoch: String,
        algorithm: String,
        publicKey: String,
        requestId: String,
    ): ByteArray = (
        "$LABEL\n" + Jcs.canonicalize(
            JsonValue.Obj(
                linkedMapOf(
                    "accountUid" to JsonValue.Str(accountUid),
                    "keyId" to JsonValue.Str(keyId),
                    "policyEpoch" to JsonValue.Str(policyEpoch),
                    "algorithm" to JsonValue.Str(algorithm),
                    "publicKey" to JsonValue.Str(publicKey),
                    "requestId" to JsonValue.Str(requestId),
                )
            )
        )
    ).toByteArray(Charsets.UTF_8)
}
