import { sanitizeStoredStatus, type StoredStatus } from '../status/snapshot.ts';

export const META_KEYS = Object.freeze({
  status: 'status',
  hostAccessObserved: 'hostAccessObserved',
  activeRuleState: 'activeRuleState',
  activeDataset: 'activeDataset',
  syncState: 'syncState',
  policyIntegrity: 'policyIntegrity',
  uninstallSignal: 'uninstallSignal',
  unpairRequest: 'unpairRequest',
  telemetryDedupe: 'telemetryDedupe',
  telemetryHourly: 'telemetryHourly',
  telemetryDegraded: 'telemetryDegraded',
  telemetryDiagnostics: 'telemetryDiagnostics',
  pairedBrowserLabel: 'pairedBrowserLabel',
});

export interface MetaRecord<T> {
  key: string;
  value: T;
}

export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexeddb request failed'));
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('indexeddb transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('indexeddb transaction aborted'));
  });
}

export async function readMeta<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  const transaction = db.transaction('meta', 'readonly');
  const record = await requestToPromise<MetaRecord<T> | undefined>(transaction.objectStore('meta').get(key));
  return record?.value;
}

export async function writeMeta<T>(db: IDBDatabase, key: string, value: T): Promise<void> {
  const transaction = db.transaction('meta', 'readwrite');
  await requestToPromise(transaction.objectStore('meta').put({ key, value } satisfies MetaRecord<T>));
  await transactionDone(transaction);
}

export async function readStoreRecord<T>(db: IDBDatabase, storeName: string, id: string): Promise<T | undefined> {
  const transaction = db.transaction(storeName, 'readonly');
  return requestToPromise<T | undefined>(transaction.objectStore(storeName).get(id));
}

export async function writeStoreRecord<T>(db: IDBDatabase, storeName: string, record: T): Promise<void> {
  const transaction = db.transaction(storeName, 'readwrite');
  await requestToPromise(transaction.objectStore(storeName).put(record));
  await transactionDone(transaction);
}

export async function deleteStoreRecord(db: IDBDatabase, storeName: string, id: string): Promise<void> {
  const transaction = db.transaction(storeName, 'readwrite');
  await requestToPromise(transaction.objectStore(storeName).delete(id));
  await transactionDone(transaction);
}

export async function readAllStoreRecords<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  const transaction = db.transaction(storeName, 'readonly');
  return requestToPromise<T[]>(transaction.objectStore(storeName).getAll());
}

export async function readStoredStatus(db: IDBDatabase): Promise<StoredStatus> {
  return sanitizeStoredStatus(await readMeta<unknown>(db, META_KEYS.status));
}

export async function writeStoredStatus(db: IDBDatabase, status: StoredStatus): Promise<void> {
  await writeMeta(db, META_KEYS.status, status);
}
