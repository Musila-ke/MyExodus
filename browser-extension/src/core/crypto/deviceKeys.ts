// Browser device key lifecycle (plan §8.5, §10.2, §8.14): independent non-extractable
// P-256 ECDH + ECDSA key pairs stored as CryptoKey objects in IndexedDB, bound to device
// ID, Android policy key ID and policy epoch. Only public points are exported.
import { bytesToBase64Url, base64UrlToBytes, type Bytes } from './encoding.ts';
import { P256_UNCOMPRESSED_POINT_LENGTH } from './ecdh.ts';
import { KEY_ID_RE, UUID_RE } from './schema.ts';
import {
  deleteStoreRecord,
  readAllStoreRecords,
  readStoredStatus,
  readStoreRecord,
  writeStoreRecord,
  writeStoredStatus,
} from '../persistence/repositories.ts';

export const DEVICE_KEYS_STORE = 'deviceKeys';
export const DEVICE_KEY_STATES = ['active', 'recovery_required'] as const;
export type DeviceKeyState = (typeof DEVICE_KEY_STATES)[number];

export interface DeviceKeyRecord {
  id: string;
  deviceId: string;
  androidPolicyKeyId: string;
  policyEpoch: string;
  ecdhPublicKey: string;
  signingPublicKey: string;
  ecdhPrivateKey: CryptoKey;
  signingPrivateKey: CryptoKey;
  createdAtMs: number;
  state: DeviceKeyState;
}

const RECORD_KEYS = [
  'id', 'deviceId', 'androidPolicyKeyId', 'policyEpoch', 'ecdhPublicKey', 'signingPublicKey',
  'ecdhPrivateKey', 'signingPrivateKey', 'createdAtMs', 'state',
] as const;

function isPointBase64Url(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const bytes = base64UrlToBytes(value);
    return bytes.length === P256_UNCOMPRESSED_POINT_LENGTH && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

function isUsablePrivateKey(key: unknown, algorithmName: 'ECDH' | 'ECDSA', usage: KeyUsage): boolean {
  if (!(key instanceof CryptoKey)) return false;
  const algorithm = key.algorithm as { name?: unknown; namedCurve?: unknown } | null;
  return key.type === 'private' &&
    key.extractable === false &&
    algorithm !== null && typeof algorithm === 'object' &&
    algorithm.name === algorithmName &&
    algorithm.namedCurve === 'P-256' &&
    Array.isArray(key.usages) && key.usages.includes(usage);
}

export function isUsableDeviceKeyRecord(record: DeviceKeyRecord): boolean {
  return isUsablePrivateKey(record.ecdhPrivateKey, 'ECDH', 'deriveBits') &&
    isUsablePrivateKey(record.signingPrivateKey, 'ECDSA', 'sign');
}

export function parseDeviceKeyRecord(raw: unknown): DeviceKeyRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== RECORD_KEYS.length || RECORD_KEYS.some((key) => !(key in value))) return null;
  if (typeof value.id !== 'string' || typeof value.deviceId !== 'string' || value.id !== value.deviceId) return null;
  if (!UUID_RE.test(value.deviceId)) return null;
  if (typeof value.androidPolicyKeyId !== 'string' || !KEY_ID_RE.test(value.androidPolicyKeyId)) return null;
  if (typeof value.policyEpoch !== 'string' || !UUID_RE.test(value.policyEpoch)) return null;
  if (!isPointBase64Url(value.ecdhPublicKey) || !isPointBase64Url(value.signingPublicKey)) return null;
  if (typeof value.createdAtMs !== 'number' || !Number.isSafeInteger(value.createdAtMs) || value.createdAtMs < 0) {
    return null;
  }
  if (typeof value.state !== 'string' || !(DEVICE_KEY_STATES as readonly string[]).includes(value.state)) return null;
  if (typeof value.ecdhPrivateKey !== 'object' || value.ecdhPrivateKey === null) return null;
  if (typeof value.signingPrivateKey !== 'object' || value.signingPrivateKey === null) return null;
  return {
    id: value.id,
    deviceId: value.deviceId,
    androidPolicyKeyId: value.androidPolicyKeyId,
    policyEpoch: value.policyEpoch,
    ecdhPublicKey: value.ecdhPublicKey,
    signingPublicKey: value.signingPublicKey,
    ecdhPrivateKey: value.ecdhPrivateKey as CryptoKey,
    signingPrivateKey: value.signingPrivateKey as CryptoKey,
    createdAtMs: value.createdAtMs,
    state: value.state as DeviceKeyState,
  };
}

export async function exportPublicPointBase64Url(publicKey: CryptoKey): Promise<string> {
  const raw: Bytes = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
  if (raw.length !== P256_UNCOMPRESSED_POINT_LENGTH || raw[0] !== 0x04) {
    throw new Error('unexpected public key encoding');
  }
  return bytesToBase64Url(raw);
}

export interface GeneratedBrowserKeyMaterial {
  ecdhPrivateKey: CryptoKey;
  signingPrivateKey: CryptoKey;
  ecdhPublicKey: string;
  signingPublicKey: string;
}

// Generated before Android approval when the device ID is already known but the Android
// policy key ID and policy epoch are not yet part of the pairing session (§6.1 step 1).
export async function generateBrowserKeyMaterial(): Promise<GeneratedBrowserKeyMaterial> {
  const ecdhPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signingPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return {
    ecdhPrivateKey: ecdhPair.privateKey,
    signingPrivateKey: signingPair.privateKey,
    ecdhPublicKey: await exportPublicPointBase64Url(ecdhPair.publicKey),
    signingPublicKey: await exportPublicPointBase64Url(signingPair.publicKey),
  };
}

export interface CreateDeviceKeyInput {
  deviceId: string;
  androidPolicyKeyId: string;
  policyEpoch: string;
  createdAtMs?: number;
}

export async function createDeviceKeyRecord(input: CreateDeviceKeyInput): Promise<DeviceKeyRecord> {
  if (!UUID_RE.test(input.deviceId)) throw new Error('deviceId must be a lowercase UUID');
  if (!KEY_ID_RE.test(input.androidPolicyKeyId)) throw new Error('androidPolicyKeyId is invalid');
  if (!UUID_RE.test(input.policyEpoch)) throw new Error('policyEpoch must be a lowercase UUID');
  const createdAtMs = input.createdAtMs ?? Date.now();
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) {
    throw new Error('createdAtMs must be a non-negative integer');
  }
  const material = await generateBrowserKeyMaterial();
  return {
    id: input.deviceId,
    deviceId: input.deviceId,
    androidPolicyKeyId: input.androidPolicyKeyId,
    policyEpoch: input.policyEpoch,
    ecdhPublicKey: material.ecdhPublicKey,
    signingPublicKey: material.signingPublicKey,
    ecdhPrivateKey: material.ecdhPrivateKey,
    signingPrivateKey: material.signingPrivateKey,
    createdAtMs,
    state: 'active',
  };
}

export async function saveDeviceKeyRecord(db: IDBDatabase, record: DeviceKeyRecord): Promise<void> {
  await writeStoreRecord(db, DEVICE_KEYS_STORE, record);
}

export async function readDeviceKeyRecord(db: IDBDatabase, deviceId: string): Promise<DeviceKeyRecord | null> {
  return parseDeviceKeyRecord(await readStoreRecord<unknown>(db, DEVICE_KEYS_STORE, deviceId));
}

export async function listDeviceKeyRecords(db: IDBDatabase): Promise<DeviceKeyRecord[]> {
  const records: DeviceKeyRecord[] = [];
  for (const entry of await readAllStoreRecords<unknown>(db, DEVICE_KEYS_STORE)) {
    const parsed = parseDeviceKeyRecord(entry);
    if (parsed) records.push(parsed);
  }
  return records;
}

export async function deleteDeviceKeyRecord(db: IDBDatabase, deviceId: string): Promise<void> {
  await deleteStoreRecord(db, DEVICE_KEYS_STORE, deviceId);
}

export type DeviceKeyLoadResult =
  | { state: 'usable'; record: DeviceKeyRecord }
  | { state: 'recovery_required' }
  | { state: 'unpaired' };

// Never generates replacement keys: a missing or unusable stored key under an enrolled
// device marks recovery_required until Android approves a new pairing (§8.5).
export async function loadActiveDeviceKeys(db: IDBDatabase): Promise<DeviceKeyLoadResult> {
  const records = await listDeviceKeyRecords(db);
  for (const record of records) {
    if (record.state === 'active' && isUsableDeviceKeyRecord(record)) return { state: 'usable', record };
  }
  const stored = await readStoredStatus(db);
  const enrolled = stored.deviceAuthorization === 'paired' ||
    stored.deviceAuthorization === 'disconnected' ||
    stored.deviceAuthorization === 'recovery_required';
  if (!enrolled && records.length === 0) return { state: 'unpaired' };
  for (const record of records) {
    if (record.state !== 'recovery_required') {
      await saveDeviceKeyRecord(db, { ...record, state: 'recovery_required' });
    }
  }
  if (stored.deviceAuthorization !== 'recovery_required') {
    await writeStoredStatus(db, { ...stored, deviceAuthorization: 'recovery_required' });
  }
  return { state: 'recovery_required' };
}
