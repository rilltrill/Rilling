import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Activity, ActivityLoops, Territory } from '../core/types';

/**
 * Everything the app knows lives in the browser, in IndexedDB:
 *   activities  the imported runs (cleaned tracks)
 *   loops       the enclosed areas found for each run (a cache; can always be recomputed)
 *   kv          small odds and ends (cached territory, sync bookkeeping)
 */
interface Schema extends DBSchema {
  activities: { key: string; value: Activity };
  loops: { key: string; value: ActivityLoops };
  kv: { key: string; value: unknown };
}

export interface TerritoryCache {
  /** Identifies the exact inputs the territory was built from. */
  signature: string;
  territory: Territory;
  /** The inputs it was built from, oldest first (see TerritoryBase); absent in older caches. */
  order?: string[];
}

const DB_NAME = 'rilling';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<Schema>> | null = null;

function db(): Promise<IDBPDatabase<Schema>> {
  if (!dbPromise) {
    dbPromise = openDB<Schema>(DB_NAME, DB_VERSION, {
      upgrade(database) {
        if (!database.objectStoreNames.contains('activities')) {
          database.createObjectStore('activities', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('loops')) {
          database.createObjectStore('loops', { keyPath: 'activityId' });
        }
        if (!database.objectStoreNames.contains('kv')) database.createObjectStore('kv');
      },
      blocked() {
        // Another tab holds an older version open; it will be asked to close (see below).
      },
      blocking() {
        // A newer version of the app wants to upgrade: let it.
        void dbPromise?.then((d) => d.close());
        dbPromise = null;
      },
      terminated() {
        dbPromise = null;
      },
    });
    // If opening fails (private mode on some browsers), let the next call try again.
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

export async function loadAll(): Promise<{ activities: Activity[]; loops: ActivityLoops[] }> {
  const d = await db();
  const tx = d.transaction(['activities', 'loops'], 'readonly');
  const [activities, loops] = await Promise.all([
    tx.objectStore('activities').getAll(),
    tx.objectStore('loops').getAll(),
  ]);
  await tx.done;
  return { activities, loops };
}

/** Store and delete in one transaction, so an interrupted import never leaves half a merge. */
export async function writeActivities(
  put: readonly Activity[],
  remove: readonly string[] = [],
  loops: readonly ActivityLoops[] = [],
): Promise<void> {
  if (!put.length && !remove.length && !loops.length) return;
  const d = await db();
  const tx = d.transaction(['activities', 'loops'], 'readwrite');
  const a = tx.objectStore('activities');
  const l = tx.objectStore('loops');
  for (const id of remove) {
    void a.delete(id);
    void l.delete(id);
  }
  for (const activity of put) void a.put(activity);
  for (const loop of loops) void l.put(loop);
  await tx.done;
}

export async function writeLoops(loops: readonly ActivityLoops[]): Promise<void> {
  if (!loops.length) return;
  const d = await db();
  const tx = d.transaction('loops', 'readwrite');
  for (const loop of loops) void tx.store.put(loop);
  await tx.done;
}

export async function clearAll(): Promise<void> {
  const d = await db();
  const tx = d.transaction(['activities', 'loops', 'kv'], 'readwrite');
  void tx.objectStore('activities').clear();
  void tx.objectStore('loops').clear();
  void tx.objectStore('kv').clear();
  await tx.done;
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await (await db()).get('kv', key)) as T | undefined;
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await (await db()).put('kv', value, key);
}

export async function kvDelete(key: string): Promise<void> {
  await (await db()).delete('kv', key);
}

/**
 * Ask the browser not to evict our data under storage pressure. Browsers grant this silently or
 * not at all; either way the app keeps working, so the answer is only used for display.
 */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
