import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Activity, ActivityLoops, Territory } from '../core/types';
import { isNative } from './platform';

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

/** How long the browser gets to open the database before the app carries on without it. */
const OPEN_TIMEOUT_MS = 10_000;

function db(): Promise<IDBPDatabase<Schema>> {
  if (!dbPromise) {
    const opening = openDB<Schema>(DB_NAME, DB_VERSION, {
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
        void dbPromise?.then((d) => d.close()).catch(() => undefined);
        dbPromise = null;
      },
      terminated() {
        dbPromise = null;
      },
    });
    // A database that never opens (held by a tab that will not let go) must not leave the app
    // waiting for ever: give up, say so, and let the next call try afresh.
    const mine: Promise<IDBPDatabase<Schema>> = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('The browser did not open its storage in time.')),
        OPEN_TIMEOUT_MS,
      );
      opening.then(
        (d) => {
          clearTimeout(timer);
          resolve(d);
          // Opened after we had stopped waiting: do not keep a connection nobody uses.
          if (dbPromise !== mine) d.close();
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
    dbPromise = mine;
    // If opening fails (private mode on some browsers), let the next call try again.
    mine.catch(() => {
      if (dbPromise === mine) dbPromise = null;
    });
  }
  return dbPromise;
}

/** True for the errors a connection gives once the browser has dropped it. */
function connectionLost(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'InvalidStateError' ||
    /connection (is closing|to indexed database server lost)|database connection/i.test(err.message)
  );
}

/**
 * For one request inside a transaction. Whether the write happened is read from the transaction
 * as a whole (`tx.done`); when that fails, each request in it fails too, and those failures would
 * otherwise each surface as an error nobody handled.
 */
function quiet(request: Promise<unknown>): void {
  request.catch(() => undefined);
}

/**
 * Do `work` on the database. A phone drops the connection of an app left in the background, and
 * every call on it fails from then on; a fresh connection works again, so try once more on one.
 * Safe for writes: each is a single transaction, which has either happened or not.
 */
async function withDb<T>(work: (d: IDBPDatabase<Schema>) => Promise<T>): Promise<T> {
  try {
    return await work(await db());
  } catch (err) {
    if (!connectionLost(err)) throw err;
    const dead = dbPromise;
    dbPromise = null;
    void dead?.then((d) => d.close()).catch(() => undefined);
    return work(await db());
  }
}

export function loadAll(): Promise<{ activities: Activity[]; loops: ActivityLoops[] }> {
  return withDb(async (d) => {
    const tx = d.transaction(['activities', 'loops'], 'readonly');
    const [activities, loops] = await Promise.all([
      tx.objectStore('activities').getAll(),
      tx.objectStore('loops').getAll(),
    ]);
    await tx.done;
    return { activities, loops };
  });
}

/**
 * Store and delete in one transaction, so an interrupted import never leaves half a merge.
 *
 * `update` holds runs that were stored before and are stored again as they now stand (a choice
 * was made about them). They are written only where storage still holds the run: another tab
 * may have deleted it since this one last read, and then it stays deleted.
 */
export async function writeActivities(
  put: readonly Activity[],
  remove: readonly string[] = [],
  loops: readonly ActivityLoops[] = [],
  update: readonly Activity[] = [],
): Promise<void> {
  if (!put.length && !remove.length && !loops.length && !update.length) return;
  await withDb(async (d) => {
    const tx = d.transaction(['activities', 'loops'], 'readwrite');
    quiet(tx.done); // a request that throws leaves `done` unawaited
    const a = tx.objectStore('activities');
    const l = tx.objectStore('loops');
    for (const id of remove) {
      quiet(a.delete(id));
      quiet(l.delete(id));
    }
    for (const activity of put) quiet(a.put(activity));
    for (const activity of update) {
      if ((await a.getKey(activity.id)) !== undefined) quiet(a.put(activity));
    }
    for (const loop of loops) quiet(l.put(loop));
    await tx.done;
  });
}

export async function writeLoops(loops: readonly ActivityLoops[]): Promise<void> {
  if (!loops.length) return;
  await withDb(async (d) => {
    const tx = d.transaction('loops', 'readwrite');
    quiet(tx.done); // a request that throws leaves `done` unawaited
    for (const loop of loops) quiet(tx.store.put(loop));
    await tx.done;
  });
}

export function clearAll(): Promise<void> {
  return withDb(async (d) => {
    const tx = d.transaction(['activities', 'loops', 'kv'], 'readwrite');
    quiet(tx.done); // a request that throws leaves `done` unawaited
    quiet(tx.objectStore('activities').clear());
    quiet(tx.objectStore('loops').clear());
    quiet(tx.objectStore('kv').clear());
    await tx.done;
  });
}

/**
 * Bring storage in line with the page after writes that failed: everything the page holds is
 * written again, and what it dropped in the meantime is removed. One transaction, so storage is
 * never left further behind than it was.
 */
export function resave(
  held: {
    activities: readonly Activity[];
    loops: readonly ActivityLoops[];
    kv: Readonly<Record<string, unknown>>;
  },
  remove: readonly string[],
  clearFirst: boolean,
): Promise<void> {
  return withDb(async (d) => {
    const tx = d.transaction(['activities', 'loops', 'kv'], 'readwrite');
    quiet(tx.done); // a request that throws leaves `done` unawaited
    const a = tx.objectStore('activities');
    const l = tx.objectStore('loops');
    const kv = tx.objectStore('kv');
    if (clearFirst) {
      quiet(a.clear());
      quiet(l.clear());
      quiet(kv.clear());
    }
    for (const id of remove) {
      quiet(a.delete(id));
      quiet(l.delete(id));
    }
    for (const activity of held.activities) quiet(a.put(activity));
    for (const loop of held.loops) quiet(l.put(loop));
    for (const [key, value] of Object.entries(held.kv)) quiet(kv.put(value, key));
    await tx.done;
  });
}

/**
 * Make good what writes that failed should have stored, and nothing else: unlike `resave` this
 * does not put the page's picture over what is stored, which another tab may have changed since
 * this one read it. One transaction, so either all of it is settled or none.
 *
 *  - `put` are runs to store whatever storage holds; `update` are stored only where storage
 *    still holds the run (see `writeActivities`).
 *  - `loops` are stored for runs that storage holds once the runs above are in.
 *  - `kv` brings a stored record up to date on the strength of what it holds now, and of which
 *    of the runs in `ask` storage holds once the runs above are in.
 */
export function mend(owed: {
  remove: readonly string[];
  put: readonly Activity[];
  update: readonly Activity[];
  loops: readonly ActivityLoops[];
  kv: Readonly<Record<string, (stored: unknown, held: ReadonlySet<string>) => unknown>>;
  ask?: readonly string[];
}): Promise<void> {
  return withDb(async (d) => {
    const tx = d.transaction(['activities', 'loops', 'kv'], 'readwrite');
    quiet(tx.done); // a request that throws leaves `done` unawaited
    const a = tx.objectStore('activities');
    const l = tx.objectStore('loops');
    const kv = tx.objectStore('kv');
    for (const id of owed.remove) {
      quiet(a.delete(id));
      quiet(l.delete(id));
    }
    for (const activity of owed.put) quiet(a.put(activity));
    for (const activity of owed.update) {
      if ((await a.getKey(activity.id)) !== undefined) quiet(a.put(activity));
    }
    for (const loop of owed.loops) {
      if ((await a.getKey(loop.activityId)) !== undefined) quiet(l.put(loop));
    }
    const held = new Set<string>();
    for (const id of owed.ask ?? []) {
      if ((await a.getKey(id)) !== undefined) held.add(id);
    }
    for (const [key, change] of Object.entries(owed.kv)) {
      quiet(kv.put(change(await kv.get(key), held), key));
    }
    await tx.done;
  });
}

export function kvGet<T>(key: string): Promise<T | undefined> {
  return withDb(async (d) => (await d.get('kv', key)) as T | undefined);
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await withDb((d) => d.put('kv', value, key));
}

/**
 * Change one stored record on the strength of what it holds now. Read and written in a single
 * transaction, so that what another tab stored in the meantime is built on, not overwritten.
 */
export async function kvUpdate<T>(
  key: string,
  change: (stored: T | undefined) => T,
): Promise<void> {
  await withDb(async (d) => {
    const tx = d.transaction('kv', 'readwrite');
    quiet(tx.done); // a request that throws leaves `done` unawaited
    const stored = (await tx.store.get(key)) as T | undefined;
    quiet(tx.store.put(change(stored), key));
    await tx.done;
  });
}

export async function kvDelete(key: string): Promise<void> {
  await withDb((d) => d.delete('kv', key));
}

/**
 * Ask the browser not to evict our data under storage pressure. Browsers grant this silently or
 * not at all; either way the app keeps working, so the answer is only used for display.
 */
export async function requestPersistence(): Promise<boolean> {
  // The app from the App Store keeps its data in its own space, which iOS does not clear.
  if (isNative()) return true;
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
