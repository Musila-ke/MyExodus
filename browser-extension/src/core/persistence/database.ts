import { DATABASE_NAME, DATABASE_VERSION, migrateDatabase } from './migrations.ts';

let databasePromise: Promise<IDBDatabase> | null = null;

export function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = (event) => {
      try {
        migrateDatabase(request.result, event.oldVersion);
      } catch (error) {
        request.transaction?.abort();
        reject(error);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('failed to open browser extension database'));
    request.onblocked = () => reject(new Error('browser extension database upgrade is blocked'));
  });
}

export function getDatabase(): Promise<IDBDatabase> {
  if (!databasePromise) {
    const opening = openDatabase();
    databasePromise = opening;
    opening.catch(() => {
      if (databasePromise === opening) databasePromise = null;
    });
  }
  return databasePromise;
}
