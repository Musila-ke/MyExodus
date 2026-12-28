// Step 8 unit coverage (plan §8.6, §9): ordered browser policy envelope verification —
// schema, pinned enrollment, ECDH/HKDF/AES-GCM, strict plaintext, Android signature,
// header binding and BigInt revision decisions against the shared cross-language vectors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  base64UrlToBytes,
  bytesToBase64Url,
  hexToBytes,
  utf8Encode,
} from '../../src/core/crypto/encoding.ts';
import { deriveSharedSecret, importEcdhPrivateKey } from '../../src/core/crypto/ecdh.ts';
import { encryptEnvelope, envelopeHeaderToJson, parseEnvelopeHeader } from '../../src/core/crypto/envelope.ts';
import {
  parsePolicySnapshot,
  policyDigestHex,
  policyJcsBytes,
  signedPolicyPayloadToJson,
} from '../../src/core/crypto/policy.ts';
import { canonicalize } from '../../src/core/crypto/jcs.ts';
import {
  MAX_POLICY_ENVELOPE_CIPHERTEXT_BYTES,
  verifyPolicyEnvelope,
} from '../../src/core/policy/verify.ts';

const vectors = JSON.parse(
  readFileSync(new URL('../../../app/src/main/assets/browser_extension/crypto_vectors.json', import.meta.url), 'utf8'),
);
const env = vectors.envelope;

const vectorEnrollment = {
  accountUid: env.header.accountUid,
  deviceId: env.header.deviceId,
  policyEpoch: env.header.policyEpoch,
  androidPolicyKeyId: env.header.androidPolicyKeyId,
  androidPolicyPublicKey: env.androidPolicyPublicKeyUncompressed,
};
const vectorEnvelope = {
  header: env.header,
  ciphertext: bytesToBase64Url(hexToBytes(env.ciphertextAndTagHex)),
};
const vectorInitialAnchor = {
  kind: 'initial_pairing',
  revision: env.header.revision,
  policyDigestHex: env.policyDigestHex,
};

const TEST_ACCOUNT = 'uid-synthetic-account';
const TEST_DEVICE = '11111111-2222-4333-8444-555555555555';
const TEST_EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const TEST_KEY_ID = 'android-policy-key-synthetic';

async function syntheticSigner() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicPoint = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  return { keys, publicKeyBase64Url: bytesToBase64Url(publicPoint) };
}

function syntheticEnrollment(signer, overrides = {}) {
  return {
    accountUid: TEST_ACCOUNT,
    deviceId: TEST_DEVICE,
    policyEpoch: TEST_EPOCH,
    androidPolicyKeyId: TEST_KEY_ID,
    androidPolicyPublicKey: signer.publicKeyBase64Url,
    ...overrides,
  };
}

function syntheticPolicy(revision, overrides = {}) {
  return {
    schemaVersion: 1,
    accountUid: TEST_ACCOUNT,
    deviceId: TEST_DEVICE,
    policyEpoch: TEST_EPOCH,
    revision,
    issuedAtUtc: '2026-12-28T10:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: true },
    personalRestrictions: [{ ruleId: 'rule-1', domain: 'example.com', expiresAtUtc: null }],
    allowList: ['allowed.example'],
    ...overrides,
  };
}

async function buildEnvelope({
  browserKeys,
  signer,
  policy,
  signedPolicy = null,
  headerOverrides = {},
  plaintextOverride = null,
  mutateSignature = null,
}) {
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephemeralPoint = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const parsedPolicy = parsePolicySnapshot(policy);
  const signingPolicy = signedPolicy === null ? parsedPolicy : parsePolicySnapshot(signedPolicy);
  let signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.keys.privateKey, policyJcsBytes(signingPolicy)),
  );
  if (mutateSignature !== null) signature = mutateSignature(signature);
  const header = parseEnvelopeHeader({
    protocol: 'myexodus-browser-v1',
    accountUid: TEST_ACCOUNT,
    deviceId: TEST_DEVICE,
    policyEpoch: TEST_EPOCH,
    revision: policy.revision,
    schemaVersion: 1,
    issuedAtUtc: '2026-12-28T10:00:00Z',
    androidPolicyKeyId: TEST_KEY_ID,
    ephemeralEcdhPublicKey: bytesToBase64Url(ephemeralPoint),
    nonce: bytesToBase64Url(nonce),
    ...headerOverrides,
  });
  const plaintext =
    plaintextOverride ??
    utf8Encode(
      canonicalize(
        signedPolicyPayloadToJson({ policy: parsedPolicy, signature: bytesToBase64Url(signature) }),
      ),
    );
  const shared = await deriveSharedSecret(browserKeys.privateKey, ephemeral.publicKey);
  const ciphertext = await encryptEnvelope(shared, header, plaintext);
  return {
    envelope: { header: envelopeHeaderToJson(header), ciphertext: bytesToBase64Url(ciphertext) },
    digestHex: await policyDigestHex(parsedPolicy),
  };
}

test('envelope ciphertext bound mirrors the 512 KiB backend and Android limit', () => {
  assert.equal(MAX_POLICY_ENVELOPE_CIPHERTEXT_BYTES, 512 * 1024);
});

test('baseline vector envelope activates under the initial pairing trust anchor', async () => {
  const browserKey = await importEcdhPrivateKey(env.browserPrivateJwk);
  const result = await verifyPolicyEnvelope({
    envelope: vectorEnvelope,
    enrollment: vectorEnrollment,
    browserEcdhPrivateKey: browserKey,
    anchor: vectorInitialAnchor,
  });
  assert.equal(result.ok, true);
  assert.equal(result.decision, 'activate');
  assert.equal(result.revision, '7');
  assert.equal(result.policyDigestHex, env.policyDigestHex);
  assert.deepEqual(result.policy, parsePolicySnapshot(env.signedPayload.policy));
  assert.deepEqual(result.header, parseEnvelopeHeader(env.header));
});

test('initial pairing anchor rejects a different revision or digest', async () => {
  const browserKey = await importEcdhPrivateKey(env.browserPrivateJwk);
  for (const anchor of [
    { ...vectorInitialAnchor, revision: '6' },
    { ...vectorInitialAnchor, policyDigestHex: '0'.repeat(64) },
  ]) {
    const result = await verifyPolicyEnvelope({
      envelope: vectorEnvelope,
      enrollment: vectorEnrollment,
      browserEcdhPrivateKey: browserKey,
      anchor,
    });
    assert.deepEqual(result, { ok: false, code: 'initial_policy_mismatch' });
  }
});

test('frozen decision cases resolve replay, integrity conflict and lower revision', async () => {
  const browserKey = await importEcdhPrivateKey(env.browserPrivateJwk);
  const failureCode = {
    integrity_failure: 'revision_integrity_failure',
    revision_lower_rejected: 'revision_lower_rejected',
  };
  const seen = new Set();
  for (const c of env.decisionCases) {
    seen.add(c.expect);
    const result = await verifyPolicyEnvelope({
      envelope: { header: c.header, ciphertext: c.ciphertext },
      enrollment: vectorEnrollment,
      browserEcdhPrivateKey: browserKey,
      anchor: { kind: 'current', revision: c.currentRevision, policyDigestHex: c.currentPolicyDigestHex },
    });
    if (c.expect === 'activate' || c.expect === 'idempotent_refresh') {
      assert.equal(result.ok, true, c.name);
      assert.equal(result.decision, c.expect, c.name);
      assert.equal(result.policyDigestHex, c.policyDigestHex, c.name);
    } else {
      assert.deepEqual(result, { ok: false, code: failureCode[c.expect] }, c.name);
    }
  }
  assert.deepEqual(seen, new Set(['idempotent_refresh', 'integrity_failure', 'revision_lower_rejected']));
});

test('tampered and cross-device envelope vectors fail closed before any policy is returned', async () => {
  const browserKey = await importEcdhPrivateKey(env.browserPrivateJwk);
  const ciphertextBytes = hexToBytes(env.ciphertextAndTagHex);
  const withHeader = (overrides) => ({ header: { ...env.header, ...overrides }, ciphertext: vectorEnvelope.ciphertext });
  const flipByte = (index) => {
    const mutated = new Uint8Array(ciphertextBytes);
    mutated[index] ^= 0xff;
    return { header: env.header, ciphertext: bytesToBase64Url(mutated) };
  };
  const cases = [
    ['tampered-ciphertext', flipByte(0), 'decrypt_failed'],
    ['tampered-tag', flipByte(ciphertextBytes.length - 1), 'decrypt_failed'],
    ['tampered-aad', withHeader({ issuedAtUtc: '2026-12-27T10:00:01Z' }), 'decrypt_failed'],
    ['wrong-nonce', withHeader({ nonce: bytesToBase64Url(new Uint8Array(12).fill(7)) }), 'decrypt_failed'],
    ['wrong-revision', withHeader({ revision: '8' }), 'decrypt_failed'],
    ['wrong-device-id-header', withHeader({ deviceId: '7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70' }), 'enrollment_mismatch'],
    ['wrong-account-uid-header', withHeader({ accountUid: 'uid-vector-account-2' }), 'enrollment_mismatch'],
    ['wrong-epoch-header', withHeader({ policyEpoch: 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e70' }), 'enrollment_mismatch'],
    ['wrong-key-id-header', withHeader({ androidPolicyKeyId: 'android-policy-key-vector-2' }), 'enrollment_mismatch'],
  ];
  for (const [name, envelope, code] of cases) {
    const result = await verifyPolicyEnvelope({
      envelope,
      enrollment: vectorEnrollment,
      browserEcdhPrivateKey: browserKey,
      anchor: vectorInitialAnchor,
    });
    assert.deepEqual(result, { ok: false, code }, name);
  }

  for (const [name, enrollment] of [
    ['wrong-device-id-enrollment', { ...vectorEnrollment, deviceId: '7b0e6c3a-2f1d-4a6e-9c5b-1a2b3c4d5e70' }],
    ['wrong-account-uid-enrollment', { ...vectorEnrollment, accountUid: 'uid-vector-account-2' }],
    ['wrong-epoch-enrollment', { ...vectorEnrollment, policyEpoch: 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e70' }],
  ]) {
    const result = await verifyPolicyEnvelope({
      envelope: vectorEnvelope,
      enrollment,
      browserEcdhPrivateKey: browserKey,
      anchor: vectorInitialAnchor,
    });
    assert.deepEqual(result, { ok: false, code: 'enrollment_mismatch' }, name);
  }

  const otherBrowserKey = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const wrongKey = await verifyPolicyEnvelope({
    envelope: vectorEnvelope,
    enrollment: vectorEnrollment,
    browserEcdhPrivateKey: otherBrowserKey.privateKey,
    anchor: vectorInitialAnchor,
  });
  assert.deepEqual(wrongKey, { ok: false, code: 'decrypt_failed' }, 'wrong-key');
});

test('wrong pinned Android policy key fails signature verification', async () => {
  const browserKey = await importEcdhPrivateKey(env.browserPrivateJwk);
  const wrongPinned = await verifyPolicyEnvelope({
    envelope: vectorEnvelope,
    enrollment: { ...vectorEnrollment, androidPolicyPublicKey: env.browserPublicUncompressed },
    browserEcdhPrivateKey: browserKey,
    anchor: vectorInitialAnchor,
  });
  assert.deepEqual(wrongPinned, { ok: false, code: 'signature_invalid' }, 'wrong-policy-key');

  const malformedPinned = await verifyPolicyEnvelope({
    envelope: vectorEnvelope,
    enrollment: { ...vectorEnrollment, androidPolicyPublicKey: 'not-base64url!' },
    browserEcdhPrivateKey: browserKey,
    anchor: vectorInitialAnchor,
  });
  assert.deepEqual(malformedPinned, { ok: false, code: 'signature_invalid' }, 'malformed pinned key');
});

test('malformed envelopes fail the shape gate', async () => {
  const browserKey = await importEcdhPrivateKey(env.browserPrivateJwk);
  const withHeader = (overrides) => ({ header: { ...env.header, ...overrides }, ciphertext: vectorEnvelope.ciphertext });
  const cases = [
    ['missing-ciphertext', { header: env.header }],
    ['extra-envelope-field', { ...vectorEnvelope, extra: true }],
    ['envelope-not-object', 'envelope'],
    ['invalid-base64url', { header: env.header, ciphertext: '***' }],
    ['ciphertext-shorter-than-tag', { header: env.header, ciphertext: bytesToBase64Url(new Uint8Array(15)) }],
    [
      'ciphertext-over-512kib',
      { header: env.header, ciphertext: bytesToBase64Url(new Uint8Array(MAX_POLICY_ENVELOPE_CIPHERTEXT_BYTES + 1)) },
    ],
    ['wrong-protocol', withHeader({ protocol: 'myexodus-browser-v2' })],
    ['wrong-schema-version', withHeader({ schemaVersion: 2 })],
    ['non-canonical-revision', withHeader({ revision: '07' })],
    ['extra-header-field', withHeader({ extra: 'x' })],
    ['missing-header-field', { header: { ...env.header, nonce: undefined }, ciphertext: vectorEnvelope.ciphertext }],
    ['non-point-ephemeral-key', withHeader({ ephemeralEcdhPublicKey: 'AAAA' })],
    ['short-nonce', withHeader({ nonce: bytesToBase64Url(new Uint8Array(11)) })],
  ];
  for (const [name, envelope] of cases) {
    const result = await verifyPolicyEnvelope({
      envelope,
      enrollment: vectorEnrollment,
      browserEcdhPrivateKey: browserKey,
      anchor: vectorInitialAnchor,
    });
    assert.deepEqual(result, { ok: false, code: 'envelope_malformed' }, name);
  }
});

test('synthetic signed envelopes follow the full revision decision table with BigInt precision', async () => {
  const browserKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signer = await syntheticSigner();
  const enrollment = syntheticEnrollment(signer);
  const build = (revision) => buildEnvelope({ browserKeys, signer, policy: syntheticPolicy(revision) });

  const v7 = await build('7');
  const v8 = await build('8');
  const v9 = await build('9');

  const activate = await verifyPolicyEnvelope({
    envelope: v8.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '7', policyDigestHex: v7.digestHex },
  });
  assert.equal(activate.ok, true);
  assert.equal(activate.decision, 'activate');
  assert.equal(activate.revision, '8');
  assert.equal(activate.policyDigestHex, v8.digestHex);

  const refresh = await verifyPolicyEnvelope({
    envelope: v8.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '8', policyDigestHex: v8.digestHex },
  });
  assert.equal(refresh.ok, true);
  assert.equal(refresh.decision, 'idempotent_refresh');

  const integrity = await verifyPolicyEnvelope({
    envelope: v9.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '9', policyDigestHex: v8.digestHex },
  });
  assert.deepEqual(integrity, { ok: false, code: 'revision_integrity_failure' });

  const lower = await verifyPolicyEnvelope({
    envelope: v7.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '8', policyDigestHex: v8.digestHex },
  });
  assert.deepEqual(lower, { ok: false, code: 'revision_lower_rejected' });

  const high = await build('9007199254740993');
  const beyondSafeInteger = await verifyPolicyEnvelope({
    envelope: high.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '9007199254740992', policyDigestHex: v7.digestHex },
  });
  assert.equal(beyondSafeInteger.ok, true);
  assert.equal(beyondSafeInteger.decision, 'activate');

  const max = await build('18446744073709551615');
  const maxRefresh = await verifyPolicyEnvelope({
    envelope: max.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '18446744073709551615', policyDigestHex: max.digestHex },
  });
  assert.equal(maxRefresh.ok, true);
  assert.equal(maxRefresh.decision, 'idempotent_refresh');

  const maxBelow = await verifyPolicyEnvelope({
    envelope: max.envelope,
    enrollment,
    browserEcdhPrivateKey: browserKeys.privateKey,
    anchor: { kind: 'current', revision: '18446744073709551614', policyDigestHex: v7.digestHex },
  });
  assert.equal(maxBelow.ok, true);
  assert.equal(maxBelow.decision, 'activate');
});

test('a validly signed policy that disagrees with its header is a binding mismatch', async () => {
  const browserKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signer = await syntheticSigner();
  const enrollment = syntheticEnrollment(signer);
  const anchor = { kind: 'initial_pairing', revision: '1', policyDigestHex: '0'.repeat(64) };

  const foreignDevice = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8', { deviceId: '99999999-2222-4333-8444-555555555555' }),
  });
  const foreignRevision = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('9'),
    headerOverrides: { revision: '8' },
  });
  const foreignIssuedAt = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8'),
    headerOverrides: { issuedAtUtc: '2026-12-28T10:00:01Z' },
  });
  for (const [name, built] of [
    ['deviceId', foreignDevice],
    ['revision', foreignRevision],
    ['issuedAtUtc', foreignIssuedAt],
  ]) {
    const result = await verifyPolicyEnvelope({
      envelope: built.envelope,
      enrollment,
      browserEcdhPrivateKey: browserKeys.privateKey,
      anchor,
    });
    assert.deepEqual(result, { ok: false, code: 'policy_binding_mismatch' }, name);
  }
});

test('malformed plaintext and invalid signatures fail closed', async () => {
  const browserKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signer = await syntheticSigner();
  const enrollment = syntheticEnrollment(signer);
  const anchor = { kind: 'initial_pairing', revision: '1', policyDigestHex: '0'.repeat(64) };
  const verify = (envelope) =>
    verifyPolicyEnvelope({
      envelope,
      enrollment,
      browserEcdhPrivateKey: browserKeys.privateKey,
      anchor,
    });

  const duplicateKeys = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8'),
    plaintextOverride: utf8Encode('{"policy":{},"policy":{},"signature":"AAAA"}'),
  });
  assert.deepEqual(await verify(duplicateKeys.envelope), { ok: false, code: 'plaintext_invalid' }, 'duplicate keys');

  const wrongSchema = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8'),
    plaintextOverride: utf8Encode('{"policy":{},"signature":"AAAA","extra":1}'),
  });
  assert.deepEqual(await verify(wrongSchema.envelope), { ok: false, code: 'plaintext_invalid' }, 'unknown field');

  const invalidUtf8 = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8'),
    plaintextOverride: new Uint8Array([0xff, 0xfe]),
  });
  assert.deepEqual(await verify(invalidUtf8.envelope), { ok: false, code: 'plaintext_invalid' }, 'invalid utf-8');

  const tamperedPolicy = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8', { allowList: ['tampered.example'] }),
    signedPolicy: syntheticPolicy('8'),
  });
  assert.deepEqual(await verify(tamperedPolicy.envelope), { ok: false, code: 'signature_invalid' }, 'tampered policy');

  const tamperedSignature = await buildEnvelope({
    browserKeys,
    signer,
    policy: syntheticPolicy('8'),
    mutateSignature: (bytes) => {
      const copy = new Uint8Array(bytes);
      copy[0] ^= 0xff;
      return copy;
    },
  });
  assert.deepEqual(
    await verify(tamperedSignature.envelope),
    { ok: false, code: 'signature_invalid' },
    'tampered signature',
  );

  const otherSigner = await syntheticSigner();
  const foreignSigned = await buildEnvelope({ browserKeys, signer: otherSigner, policy: syntheticPolicy('8') });
  assert.deepEqual(await verify(foreignSigned.envelope), { ok: false, code: 'signature_invalid' }, 'wrong signing key');
});

test('policy snapshot accepts the legacy 9-key and youtubeRestricted 10-key shapes and round-trips exactly', async () => {
  const legacy = {
    schemaVersion: 1,
    accountUid: TEST_ACCOUNT,
    deviceId: TEST_DEVICE,
    policyEpoch: TEST_EPOCH,
    revision: '8',
    issuedAtUtc: '2026-12-28T09:00:00Z',
    categoryToggles: { adult: true, gambling: false, social: false },
    personalRestrictions: [],
    allowList: [],
  };
  const utf8 = (bytes) => new TextDecoder().decode(bytes);

  const parsedLegacy = parsePolicySnapshot(legacy);
  assert.equal('youtubeRestricted' in parsedLegacy, false);
  assert.equal(utf8(policyJcsBytes(parsedLegacy)), canonicalize(legacy));

  const withYoutube = { ...legacy, youtubeRestricted: true };
  const parsedWith = parsePolicySnapshot(withYoutube);
  assert.equal(parsedWith.youtubeRestricted, true);
  assert.equal(utf8(policyJcsBytes(parsedWith)), canonicalize(withYoutube));
  assert.notEqual(await policyDigestHex(parsedLegacy), await policyDigestHex(parsedWith));

  const explicitOff = { ...legacy, youtubeRestricted: false };
  const parsedOff = parsePolicySnapshot(explicitOff);
  assert.equal(parsedOff.youtubeRestricted, false);
  assert.equal(utf8(policyJcsBytes(parsedOff)), canonicalize(explicitOff));

  assert.throws(() => parsePolicySnapshot({ ...legacy, youtubeRestricted: 'yes' }), /youtubeRestricted/);
  assert.throws(() => parsePolicySnapshot({ ...legacy, youtubeRestricted: null }), /youtubeRestricted/);
  assert.throws(() => parsePolicySnapshot({ ...legacy, extra: true }), /unexpected field set/);
});
