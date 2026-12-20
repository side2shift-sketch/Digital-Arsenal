/* Digital Arsenal — Stage 3A: IndexedDB Local Persistence Adapter
 *
 * Stores the canonical Digital Arsenal library (resources, collections, tags,
 * notes, statuses, archive metadata, and intelligence) plus migration metadata
 * in IndexedDB. Accepts an injectable indexedDB factory for deterministic tests.
 */

export const IDB_DB_NAME = 'digital_arsenal_db';
export const IDB_DB_VERSION = 1;
export const IDB_LIBRARY_STORE = 'library';
export const IDB_META_STORE = 'meta';
export const IDB_LIBRARY_KEY = 'canonical';
export const IDB_MIGRATION_KEY = 'migration';

function getDefaultIndexedDB() {
  if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

export function isIndexedDbAvailable(factory = getDefaultIndexedDB()) {
  return Boolean(factory && typeof factory.open === 'function');
}

export function createIndexedDbAdapter({
  indexedDBFactory = getDefaultIndexedDB(),
  dbName = IDB_DB_NAME,
  dbVersion = IDB_DB_VERSION
} = {}) {
  let dbPromise = null;

  function openDb() {
    if (!isIndexedDbAvailable(indexedDBFactory)) {
      return Promise.reject(new Error('IndexedDB is unavailable in this environment.'));
    }
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDBFactory.open(dbName, dbVersion);
      } catch (err) {
        dbPromise = null;
        reject(err);
        return;
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_LIBRARY_STORE)) {
          db.createObjectStore(IDB_LIBRARY_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_META_STORE)) {
          db.createObjectStore(IDB_META_STORE);
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error('Failed to open IndexedDB database.'));
      };

      req.onblocked = () => {
        dbPromise = null;
        reject(new Error('IndexedDB database upgrade was blocked by another open tab.'));
      };
    });

    return dbPromise;
  }

  return {
    name: 'indexedDB',

    async readLibrary() {
      const db = await openDb();
      const tx = db.transaction(IDB_LIBRARY_STORE, 'readonly');
      const done = txDone(tx);
      const store = tx.objectStore(IDB_LIBRARY_STORE);
      const result = await requestToPromise(store.get(IDB_LIBRARY_KEY));
      await done;
      return result || null;
    },

    async writeLibrary(record) {
      const db = await openDb();
      const tx = db.transaction(IDB_LIBRARY_STORE, 'readwrite');
      const done = txDone(tx);
      const store = tx.objectStore(IDB_LIBRARY_STORE);
      store.put(record, IDB_LIBRARY_KEY);
      await done;
      return record;
    },

    async readMeta(key) {
      const db = await openDb();
      const tx = db.transaction(IDB_META_STORE, 'readonly');
      const done = txDone(tx);
      const store = tx.objectStore(IDB_META_STORE);
      const result = await requestToPromise(store.get(key));
      await done;
      return result || null;
    },

    async writeMeta(key, value) {
      const db = await openDb();
      const tx = db.transaction(IDB_META_STORE, 'readwrite');
      const done = txDone(tx);
      const store = tx.objectStore(IDB_META_STORE);
      store.put(value, key);
      await done;
      return value;
    },

    async readMigrationMeta() {
      return this.readMeta(IDB_MIGRATION_KEY);
    },

    async writeMigrationMeta(meta) {
      return this.writeMeta(IDB_MIGRATION_KEY, meta);
    },

    async clearLibrary() {
      const db = await openDb();
      const tx = db.transaction(IDB_LIBRARY_STORE, 'readwrite');
      const done = txDone(tx);
      tx.objectStore(IDB_LIBRARY_STORE).delete(IDB_LIBRARY_KEY);
      await done;
    },

    async close() {
      if (!dbPromise) return;
      try {
        const db = await dbPromise;
        db.close();
      } catch {
        // ignore close errors
      } finally {
        dbPromise = null;
      }
    }
  };
}
