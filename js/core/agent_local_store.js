// agent_local_store.js — Device-local state for agent ingest and Undo.
//
//   - Chunk store (IndexedDB `bookish-agent`): the exact entries array of a
//     batchCreate in flight, covers included, plus its idempotency key, so a
//     crash retry resends it verbatim. Too big for localStorage.
//   - Undo jobs and the write pacer (localStorage): small.
// Everything is keyed by the account's data lookup key and wiped on sign-out
// with the rest of the local book data.

const DB_NAME = 'bookish-agent';
const STORE = 'chunks';
const LS_PREFIX = 'bookish.agent.';

function openDb(idb = globalThis.indexedDB) {
  return new Promise((resolve, reject) => {
    const req = idb.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' }).createIndex('account', 'account');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** IndexedDB-backed chunk store for one account. */
export function createChunkStore(account) {
  let dbp = null;
  const db = () => (dbp ||= openDb());
  return {
    async list() {
      const d = await db();
      const rows = await tx(d, 'readonly', s => s.index('account').getAll(account));
      return (rows || []).map(r => r.value);
    },
    async put(value) {
      const d = await db();
      await tx(d, 'readwrite', s => s.put({ key: `${account}|${value.key}`, account, value }));
    },
    async delete(key) {
      const d = await db();
      await tx(d, 'readwrite', s => s.delete(`${account}|${key}`));
    },
  };
}

/** localStorage-backed Undo job list for one account. */
export function createUndoStore(account, storage = globalThis.localStorage) {
  const k = `${LS_PREFIX}undo.${account}`;
  const read = () => {
    try {
      const v = JSON.parse(storage.getItem(k) || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };
  const write = list => {
    try {
      if (list.length) storage.setItem(k, JSON.stringify(list));
      else storage.removeItem(k);
    } catch { /* best effort: the self-heal pass rebuilds lost jobs */ }
  };
  return {
    list: read,
    put(job) {
      write([...read().filter(j => j.importId !== job.importId), job]);
    },
    delete(importId) {
      write(read().filter(j => j.importId !== importId));
    },
  };
}

export function pacerStorageKey(account) {
  return `${LS_PREFIX}writes.${account}`;
}

/** Sign-out / failed-restore wipe. Never throws. */
export async function clearAgentLocalState({ storage = globalThis.localStorage, idb = globalThis.indexedDB } = {}) {
  try {
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key && key.startsWith(LS_PREFIX)) storage.removeItem(key);
    }
  } catch { /* ignore */ }
  if (!idb) return;
  try {
    const d = await openDb(idb);
    await tx(d, 'readwrite', s => s.clear());
    d.close();
  } catch { /* ignore */ }
}
