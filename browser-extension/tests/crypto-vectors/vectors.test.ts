import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  utf8Decode,
  utf8Encode,
} from '../../src/core/crypto/encoding.ts';
import { parseStrictJson, StrictJsonError } from '../../src/core/crypto/json.ts';
import { canonicalize } from '../../src/core/crypto/jcs.ts';
import { derToP1363, p1363ToDer, P1363_SIGNATURE_LENGTH } from '../../src/core/crypto/p1363.ts';
import {
  computeSharedSecret,
  P256_SHARED_SECRET_LENGTH,
  uncompressedPointFromJwk,
} from '../../src/core/crypto/ecdh.ts';
import {
  derivePolicyKey,
  envelopeSalt,
  hkdfSha256,
  POLICY_ENVELOPE_INFO,
  POLICY_ENVELOPE_LABEL,
  revisionToUint64Be,
} from '../../src/core/crypto/hkdf.ts';
import { verifyEcdsaP256 } from '../../src/core/crypto/ecdsa.ts';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  decideRevision,
  decryptEnvelope,
  envelopeHeaderAad,
  parseEnvelopeHeader,
} from '../../src/core/crypto/envelope.ts';
import {
  parseSignedPolicyPayload,
  policyDigestHex,
  policyJcsBytes,
  signedPolicyPayloadToJson,
} from '../../src/core/crypto/policy.ts';
import { computeSasResult, parseSasTranscript, SAS_LABEL } from '../../src/core/crypto/sas.ts';

const vectors = JSON.parse(
  readFileSync(new URL('../../../app/src/main/assets/browser_extension/crypto_vectors.json', import.meta.url), 'utf8'),
);

test('vector file format and section sizes match the frozen vector set', () => {
  assert.equal(vectors.format, 'myexodus-browser-crypto-vectors-v1');
  assert.equal(vectors.jcs.cases.length, 8);
  assert.equal(vectors.jcs.reject.length, 13);
  assert.equal(vectors.p1363.cases.length, 6);
  assert.equal(vectors.p1363.rejectVerify.length, 2);
  assert.equal(vectors.ecdh.length, 3);
  assert.equal(vectors.hkdf.rfc5869.length, 2);
  assert.equal(vectors.hkdf.policyKey.length, 3);
  assert.equal(vectors.aesGcm.cases.length, 1);
  assert.equal(vectors.negative.decryptFailures.length, 9);
  assert.equal(vectors.negative.signatureFailures.length, 3);
  assert.equal(vectors.envelope.decisionCases.length, 3);
  assert.equal(vectors.sas.vectors.length, 14);
  assert.equal(POLICY_ENVELOPE_LABEL, vectors.hkdfConstants.label);
  assert.equal(POLICY_ENVELOPE_INFO, vectors.hkdfConstants.infoUtf8);
  assert.equal(SAS_LABEL, vectors.hkdfConstants.sasLabelPrefix);
});

test('JCS canonicalizes every accepted case and rejects every invalid input', () => {
  for (const c of vectors.jcs.cases) {
    assert.equal(canonicalize(parseStrictJson(c.inputText)), c.expected, c.name);
  }
  for (const c of vectors.jcs.reject) {
    assert.throws(() => parseStrictJson(c.inputText), StrictJsonError, c.name);
  }
});

test('ECDSA DER to P1363 conversion and verification match vectors', async () => {
  assert.equal(P1363_SIGNATURE_LENGTH, 64);
  for (const c of vectors.p1363.cases) {
    const der = hexToBytes(c.derHex);
    const p1363 = hexToBytes(c.p1363Hex);
    assert.equal(bytesToHex(derToP1363(der)), c.p1363Hex, `${c.name} der->p1363`);
    assert.equal(bytesToHex(p1363ToDer(p1363)), c.derHex, `${c.name} p1363->der`);
    assert.equal(
      await verifyEcdsaP256(base64UrlToBytes(c.publicKeyUncompressed), hexToBytes(c.messageHex), p1363),
      true,
      `${c.name} verify`,
    );
  }
  for (const c of vectors.p1363.rejectVerify) {
    assert.equal(
      await verifyEcdsaP256(
        base64UrlToBytes(c.publicKeyUncompressed),
        hexToBytes(c.messageHex),
        hexToBytes(c.p1363Hex),
      ),
      false,
      c.name,
    );
  }
});

test('ECDH yields fixed-width 32-byte shared secrets including leading-zero vectors', async () => {
  for (const c of vectors.ecdh) {
    const forward = await computeSharedSecret(c.browserPrivateJwk, base64UrlToBytes(c.ephemeralPublicUncompressed));
    assert.equal(forward.length, P256_SHARED_SECRET_LENGTH, c.name);
    assert.equal(bytesToHex(forward), c.sharedSecretHex, `${c.name} forward`);
    const reverse = await computeSharedSecret(c.ephemeralPrivateJwk, base64UrlToBytes(c.browserPublicUncompressed));
    assert.equal(bytesToHex(reverse), c.sharedSecretHex, `${c.name} reverse`);
    let zeroRun = 0;
    while (zeroRun < forward.length && forward[zeroRun] === 0) zeroRun++;
    assert.equal(zeroRun, c.leadingZeroBytes, `${c.name} leading zero byte count`);
    assert.equal(bytesToBase64Url(uncompressedPointFromJwk(c.browserPrivateJwk)), c.browserPublicUncompressed, c.name);
    assert.equal(
      bytesToBase64Url(uncompressedPointFromJwk(c.ephemeralPrivateJwk)),
      c.ephemeralPublicUncompressed,
      c.name,
    );
  }
});

test('HKDF matches RFC 5869 and the policy envelope salt/key derivation', async () => {
  for (const c of vectors.hkdf.rfc5869) {
    const okm = await hkdfSha256(
      hexToBytes(c.ikmHex),
      hexToBytes(c.saltHex),
      hexToBytes(c.infoHex),
      c.lengthBytes,
    );
    assert.equal(bytesToHex(okm), c.okmHex, c.name);
  }
  assert.equal(bytesToHex(revisionToUint64Be('1')), '0000000000000001');
  assert.equal(bytesToHex(revisionToUint64Be('18446744073709551615')), 'ffffffffffffffff');
  for (const c of vectors.hkdf.policyKey) {
    const shared = hexToBytes(c.sharedSecretHex);
    assert.equal(bytesToHex(await envelopeSalt(c.deviceId, c.policyEpoch, c.revision)), c.saltHex, `${c.name} salt`);
    assert.equal(bytesToHex(await derivePolicyKey(shared, c.deviceId, c.policyEpoch, c.revision)), c.keyHex, `${c.name} key`);
    const info = utf8Encode(c.infoUtf8);
    const wrongSalt = await envelopeSalt(`${c.deviceId}-wrong`, c.policyEpoch, c.revision);
    const wrongSaltKey = await hkdfSha256(shared, wrongSalt, info, 32);
    assert.equal(bytesToHex(wrongSaltKey), c.wrongSaltKeyHex, `${c.name} wrong-salt key`);
    const wrongInfoKey = await hkdfSha256(shared, hexToBytes(c.saltHex), utf8Encode(`${c.infoUtf8}/wrong`), 32);
    assert.equal(bytesToHex(wrongInfoKey), c.wrongInfoKeyHex, `${c.name} wrong-info key`);
  }
});

test('AES-256-GCM encrypt/decrypt round-trips with canonical AAD', async () => {
  for (const c of vectors.aesGcm.cases) {
    const key = hexToBytes(c.keyHex);
    const nonce = hexToBytes(c.nonceHex);
    const aad = utf8Encode(c.aadText);
    const plaintext = utf8Encode(c.plaintextText);
    const ciphertextAndTag = await aesGcmEncrypt(key, nonce, aad, plaintext);
    assert.equal(bytesToHex(ciphertextAndTag), c.ciphertextAndTagHex, c.name);
    assert.equal(utf8Decode(await aesGcmDecrypt(key, nonce, aad, ciphertextAndTag)), c.plaintextText, c.name);
  }
});

test('baseline envelope: header, AAD, key, decryption, policy digest and signature', async () => {
  const env = vectors.envelope;
  const header = parseEnvelopeHeader(env.header);
  assert.equal(utf8Decode(envelopeHeaderAad(header)), env.aadText);
  const shared = await computeSharedSecret(env.browserPrivateJwk, base64UrlToBytes(header.ephemeralEcdhPublicKey));
  assert.equal(bytesToHex(shared), env.sharedSecretHex);
  assert.equal(bytesToHex(await derivePolicyKey(shared, header.deviceId, header.policyEpoch, header.revision)), env.keyHex);
  const plaintext = await decryptEnvelope(shared, header, hexToBytes(env.ciphertextAndTagHex));
  assert.equal(utf8Decode(plaintext), env.plaintextText);
  const payload = parseSignedPolicyPayload(parseStrictJson(env.plaintextText));
  assert.equal(canonicalize(env.signedPayload), env.plaintextText);
  assert.equal(canonicalize(signedPolicyPayloadToJson(payload)), env.plaintextText);
  assert.equal(payload.policy.accountUid, header.accountUid);
  assert.equal(payload.policy.deviceId, header.deviceId);
  assert.equal(payload.policy.policyEpoch, header.policyEpoch);
  assert.equal(payload.policy.revision, header.revision);
  assert.equal(payload.policy.issuedAtUtc, header.issuedAtUtc);
  assert.equal(await policyDigestHex(payload.policy), env.policyDigestHex);
  assert.equal(
    await verifyEcdsaP256(
      base64UrlToBytes(env.androidPolicyPublicKeyUncompressed),
      policyJcsBytes(payload.policy),
      base64UrlToBytes(payload.signature),
    ),
    true,
  );
});

test('every negative decrypt case fails authentication', async () => {
  for (const c of vectors.negative.decryptFailures) {
    await assert.rejects(
      aesGcmDecrypt(
        hexToBytes(c.keyHex),
        hexToBytes(c.nonceHex),
        utf8Encode(c.aadText),
        hexToBytes(c.ciphertextAndTagHex),
      ),
      /AES-GCM authentication failed/,
      c.name,
    );
  }
});

test('every negative signature case fails verification', async () => {
  for (const c of vectors.negative.signatureFailures) {
    assert.equal(
      await verifyEcdsaP256(
        base64UrlToBytes(c.publicKeyUncompressed),
        utf8Encode(c.plaintextText),
        base64UrlToBytes(c.signatureBase64Url),
      ),
      false,
      c.name,
    );
  }
});

test('revision decision cases resolve replayed, conflicting and lower revisions', async () => {
  const env = vectors.envelope;
  for (const c of vectors.envelope.decisionCases) {
    const header = parseEnvelopeHeader(c.header);
    const shared = await computeSharedSecret(env.browserPrivateJwk, base64UrlToBytes(header.ephemeralEcdhPublicKey));
    const plaintext = await decryptEnvelope(shared, header, base64UrlToBytes(c.ciphertext));
    const payload = parseSignedPolicyPayload(parseStrictJson(utf8Decode(plaintext)));
    assert.equal(
      await verifyEcdsaP256(
        base64UrlToBytes(env.androidPolicyPublicKeyUncompressed),
        policyJcsBytes(payload.policy),
        base64UrlToBytes(payload.signature),
      ),
      true,
      `${c.name} inner signature`,
    );
    assert.equal(payload.policy.revision, header.revision, `${c.name} header/policy revision`);
    const digest = await policyDigestHex(payload.policy);
    assert.equal(digest, c.policyDigestHex, `${c.name} digest`);
    assert.equal(
      decideRevision(c.currentRevision, c.currentPolicyDigestHex, header.revision, digest),
      c.expect,
      c.name,
    );
  }
});

test('SAS transcript vectors produce the frozen JCS, digest and 8-digit code', async () => {
  const baselineDigest = vectors.sas.vectors[0].digestHex;
  let sawLeadingZeroCode = false;
  for (const c of vectors.sas.vectors) {
    const transcript = parseSasTranscript(c.transcript);
    const result = await computeSasResult(transcript);
    assert.equal(result.jcs, c.jcs, `${c.name} jcs`);
    assert.equal(result.digestHex, c.digestHex, `${c.name} digest`);
    assert.equal(result.code, c.code, `${c.name} code`);
    assert.match(result.code, /^[0-9]{8}$/, `${c.name} code shape`);
    if (c.changedField !== null) assert.notEqual(result.digestHex, baselineDigest, `${c.name} distinct digest`);
    if (result.code.startsWith('0')) sawLeadingZeroCode = true;
  }
  assert.equal(sawLeadingZeroCode, true, 'expected a leading-zero SAS code vector');
});
