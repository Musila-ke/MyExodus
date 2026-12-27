package com.example.myexodus.browser.crypto

import java.io.File
import java.math.BigInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Runs the same cross-language corpus as browser-extension/tests/crypto-vectors/vectors.test.ts
 * (plan §7 step 2, §8.6). The corpus file is app/src/main/assets/browser_extension/crypto_vectors.json;
 * Gradle's test working directory is the app module, so it is read from disk.
 */
class CryptoVectorsTest {

    private val vectors: Map<String, JsonValue> = obj(Json.parse(
        File("src/main/assets/browser_extension/crypto_vectors.json").readText()
    ))

    private fun obj(value: JsonValue): Map<String, JsonValue> = (value as JsonValue.Obj).value
    private fun arr(value: JsonValue): List<JsonValue> = (value as JsonValue.Arr).value
    private fun str(value: JsonValue): String = (value as JsonValue.Str).value
    private fun num(value: JsonValue): Long = (value as JsonValue.Num).value
    private fun section(container: Map<String, JsonValue>, key: String): Map<String, JsonValue> =
        obj(container.getValue(key))

    private fun jwkScalar(jwk: Map<String, JsonValue>): ByteArray =
        Base64Url.decode(str(jwk.getValue("d")))

    private fun jwkUncompressedPoint(jwk: Map<String, JsonValue>): ByteArray = Ecdh.uncompressedPoint(
        BigInteger(1, Base64Url.decode(str(jwk.getValue("x")))),
        BigInteger(1, Base64Url.decode(str(jwk.getValue("y")))),
    )

    @Test
    fun vectorFileFormatAndSectionSizesMatchFrozenSet() {
        assertEquals("myexodus-browser-crypto-vectors-v1", str(vectors.getValue("format")))
        assertEquals(8, arr(section(vectors, "jcs").getValue("cases")).size)
        assertEquals(13, arr(section(vectors, "jcs").getValue("reject")).size)
        assertEquals(6, arr(section(vectors, "p1363").getValue("cases")).size)
        assertEquals(2, arr(section(vectors, "p1363").getValue("rejectVerify")).size)
        assertEquals(3, arr(vectors.getValue("ecdh")).size)
        assertEquals(2, arr(section(vectors, "hkdf").getValue("rfc5869")).size)
        assertEquals(3, arr(section(vectors, "hkdf").getValue("policyKey")).size)
        assertEquals(1, arr(section(vectors, "aesGcm").getValue("cases")).size)
        assertEquals(9, arr(section(vectors, "negative").getValue("decryptFailures")).size)
        assertEquals(3, arr(section(vectors, "negative").getValue("signatureFailures")).size)
        assertEquals(3, arr(section(vectors, "envelope").getValue("decisionCases")).size)
        assertEquals(14, arr(section(vectors, "sas").getValue("vectors")).size)
        val constants = section(vectors, "hkdfConstants")
        assertEquals(Hkdf.POLICY_ENVELOPE_LABEL, str(constants.getValue("label")))
        assertEquals(Hkdf.POLICY_ENVELOPE_INFO, str(constants.getValue("infoUtf8")))
        assertEquals(Sas.LABEL, str(constants.getValue("sasLabelPrefix")))
    }

    @Test
    fun jcsCanonicalizesEveryAcceptedCaseAndRejectsEveryInvalidInput() {
        val jcs = section(vectors, "jcs")
        for (caseValue in arr(jcs.getValue("cases"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            assertEquals(name, str(c.getValue("expected")), Jcs.canonicalize(Json.parse(str(c.getValue("inputText")))))
        }
        for (caseValue in arr(jcs.getValue("reject"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            assertThrows(name, CryptoFormatException::class.java) { Json.parse(str(c.getValue("inputText"))) }
        }
    }

    @Test
    fun ecdsaDerToP1363ConversionAndVerificationMatchVectors() {
        assertEquals(64, P1363.SIGNATURE_BYTES)
        val p1363 = section(vectors, "p1363")
        for (caseValue in arr(p1363.getValue("cases"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val der = Hex.decode(str(c.getValue("derHex")))
            val signature = Hex.decode(str(c.getValue("p1363Hex")))
            assertEquals("$name der->p1363", str(c.getValue("p1363Hex")), Hex.encode(P1363.derToP1363(der)))
            assertEquals("$name p1363->der", str(c.getValue("derHex")), Hex.encode(P1363.p1363ToDer(signature)))
            assertTrue(
                "$name verify",
                Ecdsa.verifyP256(
                    Base64Url.decode(str(c.getValue("publicKeyUncompressed"))),
                    Hex.decode(str(c.getValue("messageHex"))),
                    signature,
                ),
            )
        }
        for (caseValue in arr(p1363.getValue("rejectVerify"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            assertFalse(
                name,
                Ecdsa.verifyP256(
                    Base64Url.decode(str(c.getValue("publicKeyUncompressed"))),
                    Hex.decode(str(c.getValue("messageHex"))),
                    Hex.decode(str(c.getValue("p1363Hex"))),
                ),
            )
        }
    }

    @Test
    fun ecdhYieldsFixedWidth32ByteSharedSecretsIncludingLeadingZeroVectors() {
        for (caseValue in arr(vectors.getValue("ecdh"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val browserPrivate = obj(c.getValue("browserPrivateJwk"))
            val ephemeralPrivate = obj(c.getValue("ephemeralPrivateJwk"))
            val forward = Ecdh.computeSharedSecret(
                jwkScalar(browserPrivate),
                Base64Url.decode(str(c.getValue("ephemeralPublicUncompressed"))),
            )
            assertEquals(name, Ecdh.P256_SHARED_SECRET_BYTES, forward.size)
            assertEquals("$name forward", str(c.getValue("sharedSecretHex")), Hex.encode(forward))
            val reverse = Ecdh.computeSharedSecret(
                jwkScalar(ephemeralPrivate),
                Base64Url.decode(str(c.getValue("browserPublicUncompressed"))),
            )
            assertEquals("$name reverse", str(c.getValue("sharedSecretHex")), Hex.encode(reverse))
            var zeroRun = 0
            while (zeroRun < forward.size && forward[zeroRun] == 0.toByte()) zeroRun++
            assertEquals("$name leading zero byte count", num(c.getValue("leadingZeroBytes")).toInt(), zeroRun)
            assertEquals(
                name,
                str(c.getValue("browserPublicUncompressed")),
                Base64Url.encode(jwkUncompressedPoint(browserPrivate)),
            )
            assertEquals(
                name,
                str(c.getValue("ephemeralPublicUncompressed")),
                Base64Url.encode(jwkUncompressedPoint(ephemeralPrivate)),
            )
        }
    }

    @Test
    fun hkdfMatchesRfc5869AndPolicyEnvelopeSaltAndKeyDerivation() {
        val hkdf = section(vectors, "hkdf")
        for (caseValue in arr(hkdf.getValue("rfc5869"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val okm = Hkdf.sha256(
                Hex.decode(str(c.getValue("ikmHex"))),
                Hex.decode(str(c.getValue("saltHex"))),
                Hex.decode(str(c.getValue("infoHex"))),
                num(c.getValue("lengthBytes")).toInt(),
            )
            assertEquals(name, str(c.getValue("okmHex")), Hex.encode(okm))
        }
        assertEquals("0000000000000001", Hex.encode(Hkdf.revisionToUint64Be("1")))
        assertEquals("ffffffffffffffff", Hex.encode(Hkdf.revisionToUint64Be("18446744073709551615")))
        for (caseValue in arr(hkdf.getValue("policyKey"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val shared = Hex.decode(str(c.getValue("sharedSecretHex")))
            val deviceId = str(c.getValue("deviceId"))
            val policyEpoch = str(c.getValue("policyEpoch"))
            val revision = str(c.getValue("revision"))
            assertEquals("$name salt", str(c.getValue("saltHex")), Hex.encode(Hkdf.envelopeSalt(deviceId, policyEpoch, revision)))
            assertEquals(
                "$name key",
                str(c.getValue("keyHex")),
                Hex.encode(Hkdf.derivePolicyKey(shared, deviceId, policyEpoch, revision)),
            )
            val info = str(c.getValue("infoUtf8")).toByteArray(Charsets.UTF_8)
            val wrongSalt = Hkdf.envelopeSalt("$deviceId-wrong", policyEpoch, revision)
            assertEquals("$name wrong-salt key", str(c.getValue("wrongSaltKeyHex")), Hex.encode(Hkdf.sha256(shared, wrongSalt, info, 32)))
            val wrongInfo = (str(c.getValue("infoUtf8")) + "/wrong").toByteArray(Charsets.UTF_8)
            assertEquals(
                "$name wrong-info key",
                str(c.getValue("wrongInfoKeyHex")),
                Hex.encode(Hkdf.sha256(shared, Hex.decode(str(c.getValue("saltHex"))), wrongInfo, 32)),
            )
        }
    }

    @Test
    fun aes256GcmEncryptDecryptRoundTripsWithCanonicalAad() {
        for (caseValue in arr(section(vectors, "aesGcm").getValue("cases"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val key = Hex.decode(str(c.getValue("keyHex")))
            val nonce = Hex.decode(str(c.getValue("nonceHex")))
            val aad = str(c.getValue("aadText")).toByteArray(Charsets.UTF_8)
            val plaintext = str(c.getValue("plaintextText")).toByteArray(Charsets.UTF_8)
            val ciphertextAndTag = AesGcm.encrypt(key, nonce, aad, plaintext)
            assertEquals(name, str(c.getValue("ciphertextAndTagHex")), Hex.encode(ciphertextAndTag))
            assertEquals(name, str(c.getValue("plaintextText")), String(AesGcm.decrypt(key, nonce, aad, ciphertextAndTag), Charsets.UTF_8))
        }
    }

    @Test
    fun baselineEnvelopeHeaderAadKeyDecryptionPolicyDigestAndSignature() {
        val env = section(vectors, "envelope")
        val header = EnvelopeHeader.fromJson(env.getValue("header"))
        assertEquals(str(env.getValue("aadText")), String(header.aad(), Charsets.UTF_8))
        val browserPrivate = obj(env.getValue("browserPrivateJwk"))
        val shared = Ecdh.computeSharedSecret(jwkScalar(browserPrivate), Base64Url.decode(header.ephemeralEcdhPublicKey))
        assertEquals(str(env.getValue("sharedSecretHex")), Hex.encode(shared))
        assertEquals(
            str(env.getValue("keyHex")),
            Hex.encode(Hkdf.derivePolicyKey(shared, header.deviceId, header.policyEpoch, header.revision)),
        )
        val plaintext = PolicyEnvelope.decrypt(shared, header, Hex.decode(str(env.getValue("ciphertextAndTagHex"))))
        val plaintextText = String(plaintext, Charsets.UTF_8)
        assertEquals(str(env.getValue("plaintextText")), plaintextText)
        val payload = SignedPolicyPayload.fromJson(Json.parse(plaintextText))
        assertEquals(plaintextText, Jcs.canonicalize(env.getValue("signedPayload")))
        assertEquals(plaintextText, Jcs.canonicalize(payload.toJson()))
        assertEquals(header.accountUid, payload.policy.accountUid)
        assertEquals(header.deviceId, payload.policy.deviceId)
        assertEquals(header.policyEpoch, payload.policy.policyEpoch)
        assertEquals(header.revision, payload.policy.revision)
        assertEquals(header.issuedAtUtc, payload.policy.issuedAtUtc)
        assertEquals(str(env.getValue("policyDigestHex")), payload.policy.digestHex())
        assertTrue(
            Ecdsa.verifyP256(
                Base64Url.decode(str(env.getValue("androidPolicyPublicKeyUncompressed"))),
                payload.policy.jcsBytes(),
                Base64Url.decode(payload.signature),
            ),
        )
    }

    @Test
    fun everyNegativeDecryptCaseFailsAuthentication() {
        for (caseValue in arr(section(vectors, "negative").getValue("decryptFailures"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            assertThrows(name, CryptoFormatException::class.java) {
                AesGcm.decrypt(
                    Hex.decode(str(c.getValue("keyHex"))),
                    Hex.decode(str(c.getValue("nonceHex"))),
                    str(c.getValue("aadText")).toByteArray(Charsets.UTF_8),
                    Hex.decode(str(c.getValue("ciphertextAndTagHex"))),
                )
            }
        }
    }

    @Test
    fun everyNegativeSignatureCaseFailsVerification() {
        for (caseValue in arr(section(vectors, "negative").getValue("signatureFailures"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            assertFalse(
                name,
                Ecdsa.verifyP256(
                    Base64Url.decode(str(c.getValue("publicKeyUncompressed"))),
                    str(c.getValue("plaintextText")).toByteArray(Charsets.UTF_8),
                    Base64Url.decode(str(c.getValue("signatureBase64Url"))),
                ),
            )
        }
    }

    @Test
    fun revisionDecisionCasesResolveReplayedConflictingAndLowerRevisions() {
        val env = section(vectors, "envelope")
        val browserPrivate = obj(env.getValue("browserPrivateJwk"))
        val policyKey = Base64Url.decode(str(env.getValue("androidPolicyPublicKeyUncompressed")))
        for (caseValue in arr(env.getValue("decisionCases"))) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val header = EnvelopeHeader.fromJson(c.getValue("header"))
            val shared = Ecdh.computeSharedSecret(jwkScalar(browserPrivate), Base64Url.decode(header.ephemeralEcdhPublicKey))
            val plaintext = PolicyEnvelope.decrypt(shared, header, Base64Url.decode(str(c.getValue("ciphertext"))))
            val payload = SignedPolicyPayload.fromJson(Json.parse(String(plaintext, Charsets.UTF_8)))
            assertTrue(
                "$name inner signature",
                Ecdsa.verifyP256(policyKey, payload.policy.jcsBytes(), Base64Url.decode(payload.signature)),
            )
            assertEquals("$name header/policy revision", header.revision, payload.policy.revision)
            val digest = payload.policy.digestHex()
            assertEquals("$name digest", str(c.getValue("policyDigestHex")), digest)
            val decision = decideRevision(
                str(c.getValue("currentRevision")),
                str(c.getValue("currentPolicyDigestHex")),
                header.revision,
                digest,
            )
            assertEquals(name, str(c.getValue("expect")), decision.wireValue)
        }
    }

    @Test
    fun sasTranscriptVectorsProduceFrozenJcsDigestAnd8DigitCode() {
        val sasVectors = arr(section(vectors, "sas").getValue("vectors"))
        val baselineDigest = str(obj(sasVectors[0]).getValue("digestHex"))
        var sawLeadingZeroCode = false
        for (caseValue in sasVectors) {
            val c = obj(caseValue)
            val name = str(c.getValue("name"))
            val transcript = SasTranscript.fromJson(c.getValue("transcript"))
            val result = Sas.compute(transcript)
            assertEquals("$name jcs", str(c.getValue("jcs")), result.jcs)
            assertEquals("$name digest", str(c.getValue("digestHex")), result.digestHex)
            assertEquals("$name code", str(c.getValue("code")), result.code)
            assertTrue("$name code shape", Regex("^[0-9]{8}$").matches(result.code))
            if (c.getValue("changedField") !is JsonValue.Null) {
                assertFalse("$name distinct digest", result.digestHex == baselineDigest)
            }
            if (result.code.startsWith("0")) sawLeadingZeroCode = true
        }
        assertTrue("expected a leading-zero SAS code vector", sawLeadingZeroCode)
    }
}
