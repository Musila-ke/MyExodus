// Step 6 unit coverage (plan §8.5, §10.2, §8.14): non-extractable browser key generation,
// device-key record schema, usability checks and the recovery_required lifecycle.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDeviceKeyRecord,
  deleteDeviceKeyRecord,
  isUsableDeviceKeyRecord,
  listDeviceKeyRecords,
  loadActiveDeviceKeys,
  parseDeviceKeyRecord,
  readDeviceKeyRecord,
  saveDeviceKeyRecord,
} from '../../src/core/crypto/deviceKeys.ts';
import { readStoredStatus, writeStoredStatus } from '../../src/core/persistence/repositories.ts';
import { INITIAL_STORED_STATUS } from '../../src/core/status/snapshot.ts';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const KEY_ID = 'android-policy-key-1';
const EPOCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

// Minimal in-memory IndexedDB stand-in covering the single-store request shapes the
// repositories use (get/put/delete/getAll + transaction completion after the request).
function fakeDb() {
  const stores = new Map([
    ['deviceKeys', new Map()],
    ['meta', new Map()],
  ]);
  function transaction(name) {
    const map = stores.get(name);
    if (!map) throw new Error(`unknown store: ${name}`);
    let pending = 0;
    let completeTimer = null;
    const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
    function scheduleComplete() {
      if (completeTimer !== null) return;
      completeTimer = setTimeout(() => {
        if (pending === 0 && typeof tx.oncomplete === 'function') tx.oncomplete();
      }, 0);
    }
    function run(execute) {
      pending += 1;
      const request = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        try {
          request.result = execute();
          pending -= 1;
          request.onsuccess?.();
        } catch (error) {
          request.error = error;
          pending -= 1;
          request.onerror?.();
        }
        scheduleComplete();
      });
      return request;
    }
    tx.objectStore = (storeName) => {
      if (storeName !== name) throw new Error('cross-store access is not supported');
      return {
        get: (id) => run(() => (map.has(id) ? structuredClone(map.get(id)) : undefined)),
        put: (record) => run(() => {
          const id = record.id ?? record.key;
          map.set(id, structuredClone(record));
          return id;
        }),
        delete: (id) => run(() => { map.delete(id); return undefined; }),
        getAll: () => run(() => [...map.values()].map((value) => structuredClone(value))),
      };
    };
    return tx;
  }
  return { stores, transaction };
}

function storedRecordOf(db, deviceId) {
  return db.stores.get('deviceKeys').get(deviceId);
}

function putRawRecord(db, record) {
  db.stores.get('deviceKeys').set(record.id, record);
}

test('createDeviceKeyRecord generates distinct non-extractable P-256 key pairs', async () => {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 1000,
  });
  assert.equal(record.id, DEVICE_ID);
  assert.equal(record.deviceId, DEVICE_ID);
  assert.equal(record.androidPolicyKeyId, KEY_ID);
  assert.equal(record.policyEpoch, EPOCH);
  assert.equal(record.createdAtMs, 1000);
  assert.equal(record.state, 'active');
  assert.ok(record.ecdhPrivateKey instanceof CryptoKey);
  assert.ok(record.signingPrivateKey instanceof CryptoKey);
  assert.equal(record.ecdhPrivateKey.extractable, false);
  assert.equal(record.signingPrivateKey.extractable, false);
  assert.equal(record.ecdhPrivateKey.type, 'private');
  assert.equal(record.signingPrivateKey.type, 'private');
  assert.deepEqual(record.ecdhPrivateKey.algorithm, { name: 'ECDH', namedCurve: 'P-256' });
  assert.deepEqual(record.signingPrivateKey.algorithm, { name: 'ECDSA', namedCurve: 'P-256' });
  assert.deepEqual(record.ecdhPrivateKey.usages, ['deriveBits']);
  assert.deepEqual(record.signingPrivateKey.usages, ['sign']);
  for (const point of [record.ecdhPublicKey, record.signingPublicKey]) {
    const bytes = Buffer.from(point.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    assert.equal(bytes.length, 65);
    assert.equal(bytes[0], 0x04);
  }
  assert.notEqual(record.ecdhPublicKey, record.signingPublicKey);
  assert.ok(isUsableDeviceKeyRecord(record));
  assert.deepEqual(parseDeviceKeyRecord(record), record);

  const second = await createDeviceKeyRecord({ deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH });
  assert.notEqual(second.signingPublicKey, record.signingPublicKey);
  assert.notEqual(second.ecdhPublicKey, record.ecdhPublicKey);
  assert.ok(Number.isSafeInteger(second.createdAtMs));
});

test('createDeviceKeyRecord rejects invalid binding fields', async () => {
  const good = { deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH };
  await assert.rejects(createDeviceKeyRecord({ ...good, deviceId: EPOCH.toUpperCase() }));
  await assert.rejects(createDeviceKeyRecord({ ...good, deviceId: 'not-a-uuid' }));
  await assert.rejects(createDeviceKeyRecord({ ...good, androidPolicyKeyId: 'short' }));
  await assert.rejects(createDeviceKeyRecord({ ...good, androidPolicyKeyId: 'bad key id!' }));
  await assert.rejects(createDeviceKeyRecord({ ...good, policyEpoch: 'epoch' }));
  await assert.rejects(createDeviceKeyRecord({ ...good, createdAtMs: -1 }));
  await assert.rejects(createDeviceKeyRecord({ ...good, createdAtMs: 1.5 }));
});

test('parseDeviceKeyRecord rejects malformed or tampered records', async () => {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 5,
  });
  assert.equal(parseDeviceKeyRecord(null), null);
  assert.equal(parseDeviceKeyRecord([]), null);
  assert.equal(parseDeviceKeyRecord('junk'), null);
  assert.equal(parseDeviceKeyRecord({ ...record, extra: true }), null);
  const missing = { ...record };
  delete missing.state;
  assert.equal(parseDeviceKeyRecord(missing), null);
  assert.equal(parseDeviceKeyRecord({ ...record, id: EPOCH }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, deviceId: EPOCH.toUpperCase() }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, androidPolicyKeyId: 'x' }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, policyEpoch: 'nope' }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, signingPublicKey: record.ecdhPublicKey + 'A' }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, ecdhPublicKey: record.ecdhPublicKey.slice(0, -1) + '-' + 'A' }), null);
  const compressed = Buffer.from(record.ecdhPublicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  compressed[0] = 0x02;
  assert.equal(parseDeviceKeyRecord({ ...record, ecdhPublicKey: compressed.toString('base64url') }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, createdAtMs: -1 }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, createdAtMs: 1.5 }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, state: 'revoked' }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, ecdhPrivateKey: null }), null);
  assert.equal(parseDeviceKeyRecord({ ...record, signingPrivateKey: 'key' }), null);
});

test('isUsableDeviceKeyRecord rejects non-CryptoKey or extractable keys', async () => {
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 5,
  });
  const fakeKey = {
    type: 'private',
    extractable: false,
    algorithm: { name: 'ECDSA', namedCurve: 'P-256' },
    usages: ['sign'],
  };
  assert.equal(isUsableDeviceKeyRecord({ ...record, signingPrivateKey: fakeKey }), false);
  assert.equal(isUsableDeviceKeyRecord({ ...record, ecdhPrivateKey: fakeKey }), false);
  assert.equal(isUsableDeviceKeyRecord({ ...record, ecdhPrivateKey: record.signingPrivateKey }), false);
  assert.equal(isUsableDeviceKeyRecord({ ...record, signingPrivateKey: record.ecdhPrivateKey }), false);
  const extractablePair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  assert.equal(isUsableDeviceKeyRecord({ ...record, signingPrivateKey: extractablePair.privateKey }), false);
  const validEcdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  assert.equal(isUsableDeviceKeyRecord({ ...record, ecdhPrivateKey: validEcdh.privateKey }), true);
});

test('device key records round-trip through the deviceKeys store', async () => {
  const db = fakeDb();
  assert.deepEqual(await listDeviceKeyRecords(db), []);
  assert.equal(await readDeviceKeyRecord(db, DEVICE_ID), null);

  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 42,
  });
  await saveDeviceKeyRecord(db, record);
  const loaded = await readDeviceKeyRecord(db, DEVICE_ID);
  assert.ok(loaded);
  assert.equal(loaded.deviceId, DEVICE_ID);
  assert.equal(loaded.androidPolicyKeyId, KEY_ID);
  assert.equal(loaded.policyEpoch, EPOCH);
  assert.equal(loaded.ecdhPublicKey, record.ecdhPublicKey);
  assert.equal(loaded.signingPublicKey, record.signingPublicKey);
  assert.equal(loaded.createdAtMs, 42);
  assert.equal(loaded.state, 'active');
  assert.ok(isUsableDeviceKeyRecord(loaded));
  assert.deepEqual(await listDeviceKeyRecords(db), [loaded]);

  putRawRecord(db, { ...storedRecordOf(db, DEVICE_ID), state: 'junk' });
  assert.equal(await readDeviceKeyRecord(db, DEVICE_ID), null);
  assert.deepEqual(await listDeviceKeyRecords(db), []);

  await deleteDeviceKeyRecord(db, DEVICE_ID);
  assert.equal(storedRecordOf(db, DEVICE_ID), undefined);
});

test('loadActiveDeviceKeys returns usable keys for an active stored record', async () => {
  const db = fakeDb();
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 7,
  });
  await saveDeviceKeyRecord(db, record);
  const result = await loadActiveDeviceKeys(db);
  assert.equal(result.state, 'usable');
  assert.equal(result.record.signingPublicKey, record.signingPublicKey);
  assert.equal(storedRecordOf(db, DEVICE_ID).state, 'active');
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'unpaired');
});

test('loadActiveDeviceKeys reports unpaired when nothing is stored', async () => {
  const db = fakeDb();
  const result = await loadActiveDeviceKeys(db);
  assert.deepEqual(result, { state: 'unpaired' });
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'unpaired');
  assert.deepEqual(await listDeviceKeyRecords(db), []);
});

test('loadActiveDeviceKeys marks recovery_required when IndexedDB lost the key under a paired device', async () => {
  const db = fakeDb();
  await writeStoredStatus(db, { ...INITIAL_STORED_STATUS, deviceAuthorization: 'paired' });
  const result = await loadActiveDeviceKeys(db);
  assert.deepEqual(result, { state: 'recovery_required' });
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'recovery_required');
  assert.deepEqual(await listDeviceKeyRecords(db), []);
});

test('loadActiveDeviceKeys marks unusable stored keys recovery_required and persists it', async () => {
  const db = fakeDb();
  await writeStoredStatus(db, { ...INITIAL_STORED_STATUS, deviceAuthorization: 'paired' });
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 9,
  });
  await saveDeviceKeyRecord(db, record);
  const raw = storedRecordOf(db, DEVICE_ID);
  putRawRecord(db, {
    ...raw,
    signingPrivateKey: {
      type: 'private',
      extractable: false,
      algorithm: { name: 'ECDSA', namedCurve: 'P-256' },
      usages: ['sign'],
    },
  });
  const result = await loadActiveDeviceKeys(db);
  assert.deepEqual(result, { state: 'recovery_required' });
  assert.equal(storedRecordOf(db, DEVICE_ID).state, 'recovery_required');
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'recovery_required');
  assert.equal((await listDeviceKeyRecords(db)).length, 1);
});

test('loadActiveDeviceKeys keeps a recovery_required record from being reported usable', async () => {
  const db = fakeDb();
  const record = await createDeviceKeyRecord({
    deviceId: DEVICE_ID, androidPolicyKeyId: KEY_ID, policyEpoch: EPOCH, createdAtMs: 11,
  });
  await saveDeviceKeyRecord(db, record);
  putRawRecord(db, { ...storedRecordOf(db, DEVICE_ID), state: 'recovery_required' });
  const result = await loadActiveDeviceKeys(db);
  assert.deepEqual(result, { state: 'recovery_required' });
  assert.equal((await readStoredStatus(db)).deviceAuthorization, 'recovery_required');
});
