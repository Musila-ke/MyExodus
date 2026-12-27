// IndexedDB schema v1 for all nine plan §8.14 stores.
// migrateDatabase runs inside the open request's version-change transaction: a throw aborts
// the whole upgrade and leaves the previous database untouched. Never delete the database
// or clear stores as a migration recovery shortcut — that would erase keys and rule state.

export const DATABASE_NAME = 'myexodus-browser-extension';
export const DATABASE_VERSION = 1;

export interface StoreDefinition {
  name: string;
  keyPath: string;
}

export const V1_STORES: readonly StoreDefinition[] = [
  { name: 'meta', keyPath: 'key' },
  { name: 'datasetStaging', keyPath: 'id' },
  { name: 'datasets', keyPath: 'id' },
  { name: 'policy', keyPath: 'id' },
  { name: 'deviceKeys', keyPath: 'id' },
  { name: 'activationJournal', keyPath: 'id' },
  { name: 'ruleSnapshots', keyPath: 'id' },
  { name: 'telemetryOutbox', keyPath: 'id' },
  { name: 'cleanupPending', keyPath: 'id' },
];

export function migrateDatabase(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    for (const store of V1_STORES) db.createObjectStore(store.name, { keyPath: store.keyPath });
  }
}
