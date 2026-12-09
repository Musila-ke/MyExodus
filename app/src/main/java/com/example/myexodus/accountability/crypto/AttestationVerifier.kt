package com.example.myexodus.accountability.crypto

import javax.inject.Inject
import org.bouncycastle.asn1.ASN1Enumerated
import org.bouncycastle.asn1.ASN1Integer
import org.bouncycastle.asn1.ASN1OctetString
import org.bouncycastle.asn1.ASN1Primitive
import org.bouncycastle.asn1.ASN1Sequence
import org.bouncycastle.asn1.ASN1Set
import org.bouncycastle.asn1.ASN1TaggedObject
import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.security.cert.CertPathValidator
import java.security.cert.CertificateFactory
import java.security.cert.PKIXParameters
import java.security.cert.X509Certificate
import java.util.Arrays

/**
 * §10 Android Key Attestation verification. Verifies the signing key's certificate chain
 * (PKIX to the Google Hardware Attestation Root) and the KeyDescription extension:
 * origin GENERATED, purpose includes SIGN, securityLevel StrongBox or TrustedEnvironment.
 */
open class AttestationVerifier @Inject constructor() {

    enum class SecurityLevel { SOFTWARE, TRUSTED_ENVIRONMENT, STRONG_BOX }

    sealed interface VerificationResult {
        data class Verified(val securityLevel: SecurityLevel) : VerificationResult
        data class Rejected(val reason: String) : VerificationResult
    }

    open fun verify(chain: List<X509Certificate>, expectedChallenge: ByteArray): VerificationResult {
        if (chain.isEmpty()) return VerificationResult.Rejected("empty certificate chain")
        val leaf = chain[0]
        val keyLevel = keySecurityLevelOf(leaf)
        if (keyLevel == SecurityLevel.SOFTWARE) return VerificationResult.Rejected("key security level is SOFTWARE")

        val keyDescription = keyDescriptionOf(leaf)
            ?: return VerificationResult.Rejected("attestation extension missing or malformed")
        val challenge = challengeOf(keyDescription)
            ?: return VerificationResult.Rejected("attestation challenge missing")
        if (!Arrays.equals(challenge, expectedChallenge)) {
            return VerificationResult.Rejected("attestation challenge mismatch")
        }
        val origin = originOf(keyDescription) ?: return VerificationResult.Rejected("origin missing")
        if (origin != ORIGIN_GENERATED) return VerificationResult.Rejected("key origin is not GENERATED (was $origin)")
        val purposes = purposesOf(keyDescription)
        if (PURPOSE_SIGN !in purposes) return VerificationResult.Rejected("purpose does not include SIGN")

        if (!validateChain(chain)) return VerificationResult.Rejected("certificate chain failed PKIX validation")

        return VerificationResult.Verified(keyLevel)
    }

    companion object {
        /** Extension OID of the KeyDescription (hardware attestation extension). */
        const val KEY_DESCRIPTION_OID = "1.3.6.1.4.1.11129.2.1.17"

        private const val ORIGIN_GENERATED = 0
        private const val PURPOSE_SIGN = 2
        private const val ATTESTATION_SECURITY_LEVEL_INDEX = 1
        private const val CHALLENGE_INDEX = 4
        private const val SOFTWARE_ENFORCED_INDEX = 6
        private const val TEE_ENFORCED_INDEX = 7
        private const val ORIGIN_TAG = 702
        private const val PURPOSE_TAG = 1

        /** Security level from the leaf's KeyDescription without full chain verification. */
        @JvmStatic
        fun keySecurityLevelOf(cert: X509Certificate): SecurityLevel {
            val desc = keyDescriptionOf(cert) ?: return SecurityLevel.SOFTWARE
            return securityLevelOf(desc, ATTESTATION_SECURITY_LEVEL_INDEX) ?: SecurityLevel.SOFTWARE
        }

        /**
         * §10: the challenge this device baked into its own signing key's KeyDescription at
         * keygen. Never persisted — re-extract from the leaf certificate when building an
         * exchange payload.
         */
        @JvmStatic
        fun embeddedChallengeOf(cert: X509Certificate): ByteArray? {
            val desc = keyDescriptionOf(cert) ?: return null
            return challengeOf(desc)
        }

        internal fun trustAnchors(): List<X509Certificate> = listOf(
            pemToCertificate(GOOGLE_ATTESTATION_ROOT_PEM),
            pemToCertificate(GOOGLE_ATTESTATION_ROOT_2_PEM),
        )

        internal fun validateChain(
            chain: List<X509Certificate>,
            anchors: List<X509Certificate> = trustAnchors(),
        ): Boolean {
            return try {
                val certFactory = CertificateFactory.getInstance("X.509")
                val path = certFactory.generateCertPath(chain)
                val trustStore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
                    load(null)
                    anchors.forEachIndexed { i, cert ->
                        setCertificateEntry("trust_anchor_$i", cert)
                    }
                }
                val params = PKIXParameters(trustStore)
                params.isRevocationEnabled = false
                CertPathValidator.getInstance("PKIX").validate(path, params)
                true
            } catch (e: Exception) {
                false
            }
        }

        private fun keyDescriptionOf(cert: X509Certificate): ASN1Sequence? {
            return try {
                val extValue = cert.getExtensionValue(KEY_DESCRIPTION_OID) ?: return null
                // getExtensionValue returns a DER OCTET STRING wrapping the KeyDescription.
                val octets = ASN1OctetString.getInstance(ASN1Primitive.fromByteArray(extValue)).octets
                ASN1Sequence.getInstance(ASN1Primitive.fromByteArray(octets))
            } catch (e: Exception) {
                null
            }
        }

        private fun securityLevelOf(desc: ASN1Sequence, index: Int): SecurityLevel? {
            val level = try {
                ASN1Enumerated.getInstance(desc.getObjectAt(index)).value.toInt()
            } catch (e: Exception) {
                return null
            }
            return when (level) {
                0 -> SecurityLevel.SOFTWARE
                1 -> SecurityLevel.TRUSTED_ENVIRONMENT
                2 -> SecurityLevel.STRONG_BOX
                else -> null
            }
        }

        private fun challengeOf(desc: ASN1Sequence): ByteArray? = try {
            ASN1OctetString.getInstance(desc.getObjectAt(CHALLENGE_INDEX)).octets
        } catch (e: Exception) {
            null
        }

        /** AuthorizationList origin: 0=GENERATED, 1=DERIVED, 2=IMPORTED, 3=UNKNOWN. */
        private fun originOf(desc: ASN1Sequence): Int? =
            taggedIntegerInEitherList(desc, ORIGIN_TAG)?.value?.toInt()

        private fun purposesOf(desc: ASN1Sequence): Set<Int> {
            val result = mutableSetOf<Int>()
            for (listIndex in listOf(SOFTWARE_ENFORCED_INDEX, TEE_ENFORCED_INDEX)) {
                val list = authorizationList(desc, listIndex) ?: continue
                for (i in 0 until list.size()) {
                    val tagged = list.getObjectAt(i) as? ASN1TaggedObject ?: continue
                    if (tagged.tagNo == PURPOSE_TAG) {
                        purposeValuesOf(tagged)?.let { result.addAll(it) }
                    }
                }
            }
            return result
        }

        /**
         * Keymaster emits the purpose tag as `[1] EXPLICIT SET OF INTEGER`; the DER parser
         * surfaces the SET as an ASN1Set, which BC's strict ASN1Sequence.getInstance(tagged,
         * true) rejects (IllegalStateException "unexpected explicit encoding", caught on the
         * X6532 2026-08-30). Read the unwrapped content and accept either collection type.
         */
        private fun purposeValuesOf(tagged: ASN1TaggedObject): List<Int>? {
            val values = mutableListOf<Int>()
            when (val content = tagged.getBaseObject()) {
                is ASN1Sequence -> for (j in 0 until content.size()) {
                    try {
                        values.add(ASN1Integer.getInstance(content.getObjectAt(j)).value.toInt())
                    } catch (e: Exception) {
                        return null
                    }
                }
                is ASN1Set -> for (j in 0 until content.size()) {
                    try {
                        values.add(ASN1Integer.getInstance(content.getObjectAt(j)).value.toInt())
                    } catch (e: Exception) {
                        return null
                    }
                }
                else -> return null
            }
            return values
        }

        private fun taggedIntegerInEitherList(desc: ASN1Sequence, tagNo: Int): ASN1Integer? {
            for (listIndex in listOf(SOFTWARE_ENFORCED_INDEX, TEE_ENFORCED_INDEX)) {
                val list = authorizationList(desc, listIndex) ?: continue
                for (i in 0 until list.size()) {
                    val tagged = list.getObjectAt(i) as? ASN1TaggedObject ?: continue
                    if (tagged.tagNo == tagNo) {
                        // Unwrap the content directly — works whether the tag is EXPLICIT or IMPLICIT.
                        return try {
                            ASN1Integer.getInstance(tagged.getBaseObject())
                        } catch (e: Exception) {
                            null
                        }
                    }
                }
            }
            return null
        }

        private fun authorizationList(desc: ASN1Sequence, index: Int): ASN1Sequence? = try {
            ASN1Sequence.getInstance(desc.getObjectAt(index))
        } catch (e: Exception) {
            null
        }

        private fun pemToCertificate(pem: String): X509Certificate {
            val der = android.util.Base64.decode(
                pem.replace("-----BEGIN CERTIFICATE-----", "")
                    .replace("-----END CERTIFICATE-----", "")
                    .replace("\n", ""),
                android.util.Base64.DEFAULT,
            )
            return CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(der)) as X509Certificate
        }

        /**
         * Google Hardware Attestation roots pinned as PKIX anchors — Google's current
         * documented set from https://android.googleapis.com/attestation/root, byte-identical
         * to functions/attestation.js (both fetched 2026-12-09).
         * Root 1: RSA, serial F1C172A699EAF51D, subject serialNumber f92009e853b6b045, valid
         * 2022-03-20..2042-03-15 — the 2022 re-issue of the 2016 factory root (same subject
         * and public key, so a chain embedding the old root still validates).
         * Root 2: ECDSA, CN=Key Attestation CA1 (Remote Key Provisioning), serial
         * 84A9D0297B0EB58AE7FF0E80DE760605, valid 2025-07-17..2035-07-15.
         * The previous pins (2016 RSA root, expired 2026-05-24, and the 2018 RSA root 2)
         * omitted the RKP root: an RKP-provisioned partner passed the server verifier but
         * was rejected here as PKIX-untrusted — the 2026-12-09 pairing incident (ADR #325).
         */
        private val GOOGLE_ATTESTATION_ROOT_PEM = """
-----BEGIN CERTIFICATE-----
MIIFHDCCAwSgAwIBAgIJAPHBcqaZ6vUdMA0GCSqGSIb3DQEBCwUAMBsxGTAXBgNV
BAUTEGY5MjAwOWU4NTNiNmIwNDUwHhcNMjIwMzIwMTgwNzQ4WhcNNDIwMzE1MTgw
NzQ4WjAbMRkwFwYDVQQFExBmOTIwMDllODUzYjZiMDQ1MIICIjANBgkqhkiG9w0B
AQEFAAOCAg8AMIICCgKCAgEAr7bHgiuxpwHsK7Qui8xUFmOr75gvMsd/dTEDDJdS
Sxtf6An7xyqpRR90PL2abxM1dEqlXnf2tqw1Ne4Xwl5jlRfdnJLmN0pTy/4lj4/7
tv0Sk3iiKkypnEUtR6WfMgH0QZfKHM1+di+y9TFRtv6y//0rb+T+W8a9nsNL/ggj
nar86461qO0rOs2cXjp3kOG1FEJ5MVmFmBGtnrKpa73XpXyTqRxB/M0n1n/W9nGq
C4FSYa04T6N5RIZGBN2z2MT5IKGbFlbC8UrW0DxW7AYImQQcHtGl/m00QLVWutHQ
oVJYnFPlXTcHYvASLu+RhhsbDmxMgJJ0mcDpvsC4PjvB+TxywElgS70vE0XmLD+O
JtvsBslHZvPBKCOdT0MS+tgSOIfga+z1Z1g7+DVagf7quvmag8jfPioyKvxnK/Eg
sTUVi2ghzq8wm27ud/mIM7AY2qEORR8Go3TVB4HzWQgpZrt3i5MIlCaY504LzSRi
igHCzAPlHws+W0rB5N+er5/2pJKnfBSDiCiFAVtCLOZ7gLiMm0jhO2B6tUXHI/+M
RPjy02i59lINMRRev56GKtcd9qO/0kUJWdZTdA2XoS82ixPvZtXQpUpuL12ab+9E
aDK8Z4RHJYYfCT3Q5vNAXaiWQ+8PTWm2QgBR/bkwSWc+NpUFgNPN9PvQi8WEg5Um
AGMCAwEAAaNjMGEwHQYDVR0OBBYEFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMB8GA1Ud
IwQYMBaAFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgIEMA0GCSqGSIb3DQEBCwUAA4ICAQB8cMqTllHc8U+qCrOlg3H7
174lmaCsbo/bJ0C17JEgMLb4kvrqsXZs01U3mB/qABg/1t5Pd5AORHARs1hhqGIC
W/nKMav574f9rZN4PC2ZlufGXb7sIdJpGiO9ctRhiLuYuly10JccUZGEHpHSYM2G
tkgYbZba6lsCPYAAP83cyDV+1aOkTf1RCp/lM0PKvmxYN10RYsK631jrleGdcdkx
oSK//mSQbgcWnmAEZrzHoF1/0gso1HZgIn0YLzVhLSA/iXCX4QT2h3J5z3znluKG
1nv8NQdxei2DIIhASWfu804CA96cQKTTlaae2fweqXjdN1/v2nqOhngNyz1361mF
mr4XmaKH/ItTwOe72NI9ZcwS1lVaCvsIkTDCEXdm9rCNPAY10iTunIHFXRh+7KPz
lHGewCq/8TOohBRn0/NNfh7uRslOSZ/xKbN9tMBtw37Z8d2vvnXq/YWdsm1+JLVw
n6yYD/yacNJBlwpddla8eaVMjsF6nBnIgQOf9zKSe06nSTqvgwUHosgOECZJZ1Eu
zbH4yswbt02tKtKEFhx+v+OTge/06V+jGsqTWLsfrOCNLuA8H++z+pUENmpqnnHo
vaI47gC+TNpkgYGkkBT6B/m/U01BuOBBTzhIlMEZq9qkDWuM2cA5kW5V3FJUcfHn
w1IdYIg2Wxg7yHcQZemFQg==
-----END CERTIFICATE-----
""".trimIndent()

        private val GOOGLE_ATTESTATION_ROOT_2_PEM = """
-----BEGIN CERTIFICATE-----
MIICIjCCAaigAwIBAgIRAISp0Cl7DrWK5/8OgN52BgUwCgYIKoZIzj0EAwMwUjEc
MBoGA1UEAwwTS2V5IEF0dGVzdGF0aW9uIENBMTEQMA4GA1UECwwHQW5kcm9pZDET
MBEGA1UECgwKR29vZ2xlIExMQzELMAkGA1UEBhMCVVMwHhcNMjUwNzE3MjIzMjE4
WhcNMzUwNzE1MjIzMjE4WjBSMRwwGgYDVQQDDBNLZXkgQXR0ZXN0YXRpb24gQ0Ex
MRAwDgYDVQQLDAdBbmRyb2lkMRMwEQYDVQQKDApHb29nbGUgTExDMQswCQYDVQQG
EwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABCPaI3FO3z5bBQo8cuiEas4HjqCt
G/mLFfRT0MsIssPBEEU5Cfbt6sH5yOAxqEi5QagpU1yX4HwnGb7OtBYpDTB57uH5
Eczm34A5FNijV3s0/f0UPl7zbJcTx6xwqMIRq6NCMEAwDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFFIyuyz7RkOb3NaBqQ5lZuA0QepA
MAoGCCqGSM49BAMDA2gAMGUCMETfjPO/HwqReR2CS7p0ZWoD/LHs6hDi422opifH
EUaYLxwGlT9SLdjkVpz0UUOR5wIxAIoGyxGKRHVTpqpGRFiJtQEOOTp/+s1GcxeY
uR2zh/80lQyu9vAFCj6E4AXc+osmRg==
-----END CERTIFICATE-----
""".trimIndent()
    }
}
