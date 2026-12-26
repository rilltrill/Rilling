import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_NOTES_KEPT, withNotes } from '../../worker/protocol';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * What an import report says besides its counts, from the file to the screen: with the real
 * importers, the real engine, the real store and a real (in-memory) database. The only stand-in is
 * the worker thread (see library.test.ts, whose harness this repeats).
 *
 * A note ("2 files in the folder routes were left out") is not a file that was skipped: it is
 * not counted as one, and no number of files that really were skipped can push it out of the
 * report.
 */

interface WorkerScope {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(event: unknown): void;
}

async function startEngine(): Promise<void> {
  let page: { onmessage: ((e: { data: unknown }) => void) | null } | null = null;
  const scope: WorkerScope = {
    onmessage: null,
    postMessage: (event) => {
      const data = structuredClone(event);
      setTimeout(() => page?.onmessage?.({ data }), 0);
    },
  };
  class SameThreadWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    constructor() {
      page = this;
    }
    postMessage(message: unknown): void {
      const data = structuredClone(message);
      setTimeout(() => scope.onmessage?.({ data }), 0);
    }
    terminate(): void {}
  }
  vi.stubGlobal('self', scope);
  vi.stubGlobal('Worker', SameThreadWorker);
  const script: string = '../../worker/engine.worker';
  await import(/* @vite-ignore */ script);
}

class MemoryStorage {
  private readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, String(value));
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

/** A square lap of about 600 m a side as a GPX file: with recorded times, or (a plan) without. */
function gpx(name: string, eastM: number, start: number | null): string {
  const lat0 = 48.14;
  const lng0 = 11.56 + eastM / 74_300;
  const dLat = 600 / 111_320;
  const dLng = 600 / 74_300;
  const corners: [number, number][] = [
    [lat0, lng0],
    [lat0, lng0 + dLng],
    [lat0 + dLat, lng0 + dLng],
    [lat0 + dLat, lng0],
    [lat0, lng0],
  ];
  const points: string[] = [];
  let n = 0;
  const point = (lat: number, lng: number): void => {
    const time = start === null ? '' : `<time>${new Date(start + n * 10_000).toISOString()}</time>`;
    points.push(`<trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}">${time}</trkpt>`);
    n++;
  };
  for (let c = 0; c + 1 < corners.length; c++) {
    const [aLat, aLng] = corners[c]!;
    const [bLat, bLng] = corners[c + 1]!;
    for (let i = 0; i < 30; i++) {
      point(aLat + ((bLat - aLat) * i) / 30, aLng + ((bLng - aLng) * i) / 30);
    }
  }
  point(lat0, lng0);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">' +
    `<trk><name>${name}</name><trkseg>${points.join('')}</trkseg></trk></gpx>\n`
  );
}

type Actions = typeof import('../actions');
type Store = typeof import('../store');

let actions: Actions;
let store: Store;

const T0 = Date.UTC(2026, 10, 30, 7, 12, 44);
const names = () =>
  store
    .getState()
    .activities.map((a) => a.name)
    .sort();
const zipFile = (name: string, members: Record<string, Uint8Array>): File =>
  new File([zipSync(members) as BlobPart], name);

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('navigator', { language: 'en-GB', onLine: true, userAgent: 'test' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.resetModules();
  await startEngine();
  store = await import('../store');
  actions = await import('../actions');
  await actions.init();
  await actions.territorySettled();
  expect(store.getState().storageError).toBeNull();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a note in an import report', () => {
  it('is not counted as a skipped file, and a long list of those does not push it out', async () => {
    // A Strava export whose table of activities was taken out, with its photos: 150 files that
    // cannot be used, more than the report lists by name.
    const members: Record<string, Uint8Array> = {
      'activities/1.gpx': strToU8(gpx('Morning lap', 0, T0)),
      'routes/Planned.gpx': strToU8(gpx('A plan', 3000, null)),
      'routes/Another plan.gpx': strToU8(gpx('Another plan', 6000, null)),
    };
    for (let i = 0; i < 150; i++) members[`media/${i}.jpg`] = strToU8(`\xff\xd8\xff photo ${i}`);

    await actions.importFiles([zipFile('export_1.zip', members)]);

    expect(names()).toEqual(['Morning lap']);
    const summary = store.getState().importReport!.summary;
    expect(summary.added).toBe(1);
    expect(summary.skippedCount).toBe(150);
    expect(summary.skipped).toHaveLength(100);
    expect(summary.skipped.every((skip) => skip.name.startsWith('export_1.zip/media/'))).toBe(true);
    expect(summary.notes).toEqual([
      {
        name: 'export_1.zip',
        text:
          '2 files in the folder "routes" left out: without recorded times, and in a Strava ' +
          'export that folder holds routes that were planned, not runs. To import them anyway, ' +
          'choose those files on their own',
      },
    ]);
    expect(actions.summaryText(summary)).toBe('1 run added · 150 files skipped');
    // The message that pops up has no room for the note; it says where it is.
    expect(store.getState().toasts.at(-1)?.text).toBe(
      '1 run added · 150 files skipped. A note on what was left out is under Add runs.',
    );
  });

  it('is all the report says of a folder of plans next to a run, and counts no file as skipped', async () => {
    await actions.importFiles([
      zipFile('two.zip', {
        'run.gpx': strToU8(gpx('Evening lap', 0, T0)),
        'routes/plan.gpx': strToU8(gpx('A plan', 3000, null)),
      }),
    ]);
    const summary = store.getState().importReport!.summary;
    expect(names()).toEqual(['Evening lap']);
    expect(summary.skippedCount).toBe(0);
    expect(summary.notes).toHaveLength(1);
    expect(actions.summaryText(summary)).toBe('1 run added');
  });

  it('imports the runs somebody keeps in a folder called "routes"', async () => {
    await actions.importFiles([
      zipFile('My GPS.zip', {
        'My GPS/readme.txt': strToU8('my runs'),
        'My GPS/routes/2026-11-30.gpx': strToU8(gpx('Lap one', 0, T0)),
        'My GPS/routes/2026-12-01.gpx': strToU8(gpx('Lap two', 3000, T0 + 86_400_000)),
      }),
    ]);
    const summary = store.getState().importReport!.summary;
    expect(names()).toEqual(['Lap one', 'Lap two']);
    expect(summary.added).toBe(2);
    expect(summary.notes).toBeUndefined();
    expect(summary.skippedCount).toBe(1);
  });

  it('is kept from every file of one import, each once', async () => {
    const archive = (name: string): File =>
      zipFile(name, {
        'run.gpx': strToU8(gpx(`Lap of ${name}`, name.length * 3000, T0 + name.length * 3_600_000)),
        'routes/plan.gpx': strToU8(gpx('A plan', 90_000, null)),
      });
    await actions.importFiles([archive('a.zip'), archive('bb.zip')]);
    const summary = store.getState().importReport!.summary;
    expect(summary.added).toBe(2);
    expect(summary.notes?.map((note) => note.name)).toEqual(['a.zip', 'bb.zip']);
    expect(store.getState().toasts.at(-1)?.text).toBe(
      '2 runs added. 2 notes on what was left out are under Add runs.',
    );
  });
});

describe('withNotes', () => {
  const note = (n: number) => ({ name: `file ${n}`, text: 'left out' });

  it('adds nothing twice and keeps what was there', () => {
    expect(withNotes(undefined, undefined)).toBeUndefined();
    expect(withNotes(undefined, [])).toBeUndefined();
    expect(withNotes([note(1)], undefined)).toEqual([note(1)]);
    expect(withNotes([note(1)], [note(1), note(2), note(2)])).toEqual([note(1), note(2)]);
  });

  it('keeps no more than the report shows', () => {
    const many = Array.from({ length: MAX_NOTES_KEPT + 5 }, (_, i) => note(i));
    expect(withNotes(undefined, many)).toHaveLength(MAX_NOTES_KEPT);
    expect(withNotes(many.slice(0, MAX_NOTES_KEPT), [note(999)])).toHaveLength(MAX_NOTES_KEPT);
  });
});
