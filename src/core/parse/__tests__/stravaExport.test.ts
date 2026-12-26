import { gzipSync, strToU8, zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { ParsedActivity, SourceKind } from '../../types';
import { growth, proportional } from '../../__tests__/cost';
import { importStravaExport, isStravaExport } from '../stravaExport';
import type { ImportProgress, ImportSink, ImportSkip, ZipArchive, ZipEntry } from '../types';
import { ZipError, openZip } from '../zip';

// Whole exports are built, packed and imported here: on a busy machine a test may take many
// times longer than usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// Nothing is mocked here: archives are built in memory, opened with the real ZIP reader and their
// members go through the real GPX, TCX and FIT parsers, because the point of this importer is how
// those pieces fit together.

// ---------------------------------------------------------------------------------------------
// Recordings
// ---------------------------------------------------------------------------------------------

interface GpxOptions {
  /** ISO time of the first point; one point per second after it. Omit for a file without times. */
  start?: string;
  points?: number;
  name?: string;
  type?: string;
}

function gpx(opts: GpxOptions = {}): string {
  const startMs = opts.start === undefined ? undefined : Date.parse(opts.start);
  let points = '';
  for (let i = 0; i < (opts.points ?? 4); i++) {
    const time =
      startMs === undefined ? '' : `<time>${new Date(startMs + i * 1000).toISOString()}</time>`;
    points += `<trkpt lat="${(48.1 + i * 0.0001).toFixed(4)}" lon="${(11.5 + i * 0.0001).toFixed(4)}">${time}</trkpt>`;
  }
  const name = opts.name === undefined ? '' : `<name>${opts.name}</name>`;
  const type = opts.type === undefined ? '' : `<type>${opts.type}</type>`;
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">' +
    `<trk>${name}${type}<trkseg>${points}</trkseg></trk></gpx>\n`
  );
}

interface TcxActivity {
  /** ISO time: the activity's <Id> and the time of its first point. */
  start: string;
  points?: number;
  sport?: string;
  distanceM?: number;
  seconds?: number;
}

function tcx(...activities: TcxActivity[]): string {
  const body = activities
    .map((a) => {
      const startMs = Date.parse(a.start);
      let points = '';
      for (let i = 0; i < (a.points ?? 4); i++) {
        points +=
          `<Trackpoint><Time>${new Date(startMs + i * 1000).toISOString()}</Time>` +
          `<Position><LatitudeDegrees>${(52.1 + i * 0.0001).toFixed(4)}</LatitudeDegrees>` +
          `<LongitudeDegrees>${(4.5 + i * 0.0001).toFixed(4)}</LongitudeDegrees></Position></Trackpoint>`;
      }
      const totals =
        (a.seconds === undefined ? '' : `<TotalTimeSeconds>${a.seconds}</TotalTimeSeconds>`) +
        (a.distanceM === undefined ? '' : `<DistanceMeters>${a.distanceM}</DistanceMeters>`);
      return (
        `<Activity Sport="${a.sport ?? 'Running'}"><Id>${a.start}</Id>` +
        `<Lap StartTime="${a.start}">${totals}<Track>${points}</Track></Lap></Activity>`
      );
    })
    .join('');
  // The run of spaces in front is how Strava's own exported TCX files begin.
  return (
    '          <?xml version="1.0" encoding="UTF-8"?>\n' +
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">' +
    `<Activities>${body}</Activities></TrainingCenterDatabase>\n`
  );
}

/** Seconds from the Unix epoch (1970) to the FIT epoch (1989-12-31). */
const FIT_EPOCH_S = 631065600;

interface FitOptions {
  /** ISO time of the first record; one record per second after it. */
  start: string;
  points?: number;
  /** FIT sport number: 1 running, 2 cycling. */
  sport?: number;
  /** False for an indoor recording: records carry the "no position" filler. */
  positions?: boolean;
}

/** A minimal FIT file: 12-byte header, records (timestamp, lat, lng) and one session. */
function fit(opts: FitOptions): Uint8Array {
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const fitStart = Date.parse(opts.start) / 1000 - FIT_EPOCH_S;
  const points = opts.points ?? 4;
  // definition: local type 0, little endian, global 20 (record): timestamp, lat, lng
  const messages = [0x40, 0, 0, 20, 0, 3, 253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85];
  for (let i = 0; i < points; i++) {
    const hasPosition = opts.positions !== false;
    messages.push(
      0,
      ...u32(fitStart + i),
      ...u32(hasPosition ? 573_000_000 + i * 1000 : 0x7fffffff),
      ...u32(hasPosition ? 137_000_000 + i * 1000 : 0x7fffffff),
    );
  }
  // definition: local type 1, global 18 (session): sport; then one session message
  messages.push(0x41, 0, 0, 18, 0, 1, 5, 1, 0x00, 1, opts.sport ?? 1);
  const header = [12, 0x20, 0x54, 0x08, ...u32(messages.length), 0x2e, 0x46, 0x49, 0x54];
  return Uint8Array.from([...header, ...messages, 0, 0]); // the checksum is not checked
}

// ---------------------------------------------------------------------------------------------
// activities.csv
// ---------------------------------------------------------------------------------------------

/** The columns of a real export that matter here, in their real order (a real one has 100 more). */
const ENGLISH_HEADER = [
  'Activity ID',
  'Activity Date',
  'Activity Name',
  'Activity Type',
  'Activity Description',
  'Elapsed Time',
  'Distance',
  'Max Heart Rate',
  'Relative Effort',
  'Commute',
  'Activity Private Note',
  'Activity Gear',
  'Filename',
  'Athlete Weight',
  'Bike Weight',
  'Elapsed Time',
  'Moving Time',
  'Distance',
  'Max Speed',
] as const;

/** The same columns as an account set to German gets them. */
const GERMAN_HEADER = [
  'Aktivitäts-ID',
  'Aktivitätsdatum',
  'Name der Aktivität',
  'Aktivitätsart',
  'Beschreibung der Aktivität',
  'Verstrichene Zeit',
  'Distanz',
  'Max. Herzfrequenz',
  'Relative Anstrengung',
  'Arbeitsweg',
  'Private Notiz zur Aktivität',
  'Ausrüstung',
  'Dateiname',
  'Gewicht des Athleten',
  'Fahrradgewicht',
  'Verstrichene Zeit',
  'Bewegungszeit',
  'Distanz',
  'Höchstgeschwindigkeit',
] as const;

interface Row {
  id?: string;
  date?: string;
  name?: string;
  type?: string;
  description?: string;
  /** First block: what the website shows (seconds, kilometres). */
  shownElapsed?: string;
  shownDistance?: string;
  file?: string;
  /** Second block: seconds and metres. */
  elapsed?: string;
  moving?: string;
  distance?: string;
}

/** The cells of one row, in the order of the two headers above. */
function cells(row: Row): string[] {
  return [
    row.id ?? '',
    row.date ?? '',
    row.name ?? '',
    row.type ?? '',
    row.description ?? '',
    row.shownElapsed ?? '',
    row.shownDistance ?? '',
    '',
    '',
    'false',
    '',
    '',
    row.file ?? '',
    '',
    '',
    row.elapsed ?? '',
    row.moving ?? '',
    row.distance ?? '',
    '',
  ];
}

/** Writes CSV the way RFC 4180 asks for: quotes only where needed, doubled inside. */
function csvText(lines: readonly (readonly string[])[], lineBreak = '\n'): string {
  return (
    lines
      .map((line) =>
        line.map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(','),
      )
      .join(lineBreak) + lineBreak
  );
}

function englishCsv(...rows: Row[]): string {
  return csvText([ENGLISH_HEADER, ...rows.map(cells)]);
}

// ---------------------------------------------------------------------------------------------
// Archives and sinks
// ---------------------------------------------------------------------------------------------

type Files = Record<string, string | Uint8Array>;

async function archive(files: Files, opts: { stored?: boolean } = {}): Promise<ZipArchive> {
  const zippable: Zippable = {};
  for (const [name, content] of Object.entries(files)) {
    const bytes = typeof content === 'string' ? strToU8(content) : content;
    zippable[name] = opts.stored ? [bytes, { level: 0 }] : bytes;
  }
  return openZip(new Blob([zipSync(zippable).slice()]));
}

/** The same archive, with a note of every member that is opened. */
function watched(zip: ZipArchive): { zip: ZipArchive; opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    zip: {
      entries: zip.entries,
      read(entry) {
        opened.push(entry.name);
        return zip.read(entry);
      },
      stream(entry, onChunk) {
        opened.push(entry.name);
        return zip.stream(entry, onChunk);
      },
    },
  };
}

interface Recorder {
  sink: ImportSink;
  activities: ParsedActivity[];
  sources: SourceKind[];
  skips: ImportSkip[];
  progress: ImportProgress[];
}

function recorder(overrides: Partial<ImportSink> = {}): Recorder {
  const rec: Recorder = {
    activities: [],
    sources: [],
    skips: [],
    progress: [],
    sink: {
      activity(parsed, source) {
        rec.activities.push(parsed);
        rec.sources.push(source);
      },
      skip(skip) {
        rec.skips.push(skip);
      },
      progress(progress) {
        rec.progress.push(progress);
      },
      ...overrides,
    },
  };
  return rec;
}

async function run(files: Files, overrides: Partial<ImportSink> = {}): Promise<Recorder> {
  const rec = recorder(overrides);
  await importStravaExport(await archive(files), rec.sink);
  return rec;
}

function pointCount(activity: ParsedActivity): number {
  return activity.segments.reduce((n, s) => n + s.lat.length, 0);
}

/** What matters about an emitted activity, small enough to compare at a glance. */
function brief(activity: ParsedActivity) {
  return {
    id: activity.sourceId,
    name: activity.name,
    sport: activity.sport,
    start:
      activity.startTime === undefined ? undefined : new Date(activity.startTime).toISOString(),
    distanceM: activity.distanceM,
    durationS: activity.durationS,
    points: pointCount(activity),
  };
}

const utc = (iso: string) => new Date(iso).toISOString();

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe('isStravaExport', () => {
  const names = async (...members: string[]) =>
    archive(Object.fromEntries(members.map((m) => [m, m.endsWith('/') ? new Uint8Array(0) : 'x'])));

  it('recognises activities.csv next to a filled activities folder', async () => {
    expect(isStravaExport(await names('activities.csv', 'activities/1.fit.gz'))).toBe(true);
    expect(
      isStravaExport(
        await names(
          'profile.csv',
          'media/a.jpg',
          'routes/1.gpx',
          'activities/1.gpx',
          'activities.csv',
        ),
      ),
    ).toBe(true);
  });

  it('accepts one folder around everything, and ignores the case of the two names', async () => {
    expect(
      isStravaExport(await names('export_123/activities.csv', 'export_123/activities/1.fit.gz')),
    ).toBe(true);
    expect(isStravaExport(await names('Activities.CSV', 'ACTIVITIES/1.fit.gz'))).toBe(true);
    expect(
      isStravaExport(await names('activities/activities.csv', 'activities/activities/1.gpx')),
    ).toBe(true);
    expect(
      isStravaExport(await names('My Export/Activities.csv', 'my export/Activities/1.gpx')),
    ).toBe(true);
  });

  it('wants both the table and at least one file in the folder', async () => {
    expect(isStravaExport(await names('activities.csv'))).toBe(false);
    expect(isStravaExport(await names('activities/1.fit.gz', 'activities/2.gpx'))).toBe(false);
    expect(isStravaExport(await names('activities.csv', 'activities/'))).toBe(false);
    expect(isStravaExport(await names('activities.csv', 'media/1.jpg', 'routes/1.gpx'))).toBe(
      false,
    );
    expect(isStravaExport(await names('run1.gpx', 'run2.gpx'))).toBe(false);
    expect(isStravaExport(await names('readme.txt'))).toBe(false);
  });

  it('wants them next to each other, however many folders they were wrapped in', async () => {
    expect(isStravaExport(await names('a/activities.csv', 'b/activities/1.gpx'))).toBe(false);
    expect(isStravaExport(await names('activities.csv', 'old/activities/1.gpx'))).toBe(false);
    expect(isStravaExport(await names('deep/er/activities.csv', 'activities/1.gpx'))).toBe(false);
    expect(isStravaExport(await names('a/activities.csv', 'a/b/activities/1.gpx'))).toBe(false);
    expect(isStravaExport(await names('my-activities.csv', 'activities/1.gpx'))).toBe(false);
    // Unpacked, moved into a folder, and that folder's parent zipped again.
    expect(isStravaExport(await names('a/b/activities.csv', 'a/b/activities/1.gpx'))).toBe(true);
    expect(
      isStravaExport(
        await names(
          'Downloads/Strava/export_1/Activities.csv',
          'downloads/strava/EXPORT_1/activities/1.gpx',
        ),
      ),
    ).toBe(true);
  });

  it('is not fooled by what macOS adds to a hand-made archive', async () => {
    expect(
      isStravaExport(
        await names('__MACOSX/activities.csv', '__MACOSX/activities/._1.gpx', 'notes.txt'),
      ),
    ).toBe(false);
    expect(isStravaExport(await names('activities.csv', 'activities/.DS_Store'))).toBe(false);
    expect(
      isStravaExport(
        await names(
          '__MACOSX/export_9/._activities.csv',
          '__MACOSX/export_9/activities/._1.gpx',
          'export_9/.DS_Store',
          'export_9/activities.csv',
          'export_9/activities/1.gpx',
        ),
      ),
    ).toBe(true);
  });

  it('copes with an archive that has no members', async () => {
    expect(isStravaExport(await archive({}))).toBe(false);
  });
});

describe('importStravaExport: an English export', () => {
  it('imports gzipped and plain files of all three formats', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1001', name: 'Plain GPX', type: 'Run', file: 'activities/1001.gpx' },
        { id: '1002', name: 'Zipped GPX', type: 'Trail Run', file: 'activities/1002.gpx.gz' },
        { id: '1003', name: 'Plain TCX', type: 'Ride', file: 'activities/1003.tcx' },
        { id: '1004', name: 'Zipped TCX', type: 'Walk', file: 'activities/1004.tcx.gz' },
        { id: '1005', name: 'Plain FIT', type: 'Hike', file: 'activities/1005.fit' },
        { id: '1006', name: 'Zipped FIT', type: 'Run', file: 'activities/1006.fit.gz' },
      ),
      'profile.csv': 'Athlete ID\n42\n',
      'activities/1001.gpx': gpx({ start: '2025-01-01T07:00:01Z', points: 3 }),
      'activities/1002.gpx.gz': gzipSync(
        strToU8(gpx({ start: '2025-01-02T07:00:02Z', points: 4 })),
      ),
      'activities/1003.tcx': tcx({ start: '2025-01-03T07:00:03Z', points: 5 }),
      'activities/1004.tcx.gz': gzipSync(
        strToU8(tcx({ start: '2025-01-04T07:00:04Z', points: 6 })),
      ),
      'activities/1005.fit': fit({ start: '2025-01-05T07:00:05Z', points: 7 }),
      'activities/1006.fit.gz': gzipSync(fit({ start: '2025-01-06T07:00:06Z', points: 8 })),
    });

    expect(rec.skips).toEqual([]);
    expect(rec.activities.map(brief)).toEqual([
      {
        id: '1001',
        name: 'Plain GPX',
        sport: 'run',
        start: utc('2025-01-01T07:00:01Z'),
        points: 3,
      },
      {
        id: '1002',
        name: 'Zipped GPX',
        sport: 'trail-run',
        start: utc('2025-01-02T07:00:02Z'),
        points: 4,
      },
      {
        id: '1003',
        name: 'Plain TCX',
        sport: 'ride',
        start: utc('2025-01-03T07:00:03Z'),
        points: 5,
      },
      {
        id: '1004',
        name: 'Zipped TCX',
        sport: 'walk',
        start: utc('2025-01-04T07:00:04Z'),
        points: 6,
      },
      {
        id: '1005',
        name: 'Plain FIT',
        sport: 'hike',
        start: utc('2025-01-05T07:00:05Z'),
        points: 7,
      },
      {
        id: '1006',
        name: 'Zipped FIT',
        sport: 'run',
        start: utc('2025-01-06T07:00:06Z'),
        points: 8,
      },
    ]);
    expect(rec.sources).toEqual(Array(6).fill('strava'));
    for (const activity of rec.activities) {
      expect(activity.detail).toBe('full');
      expect(activity.externalUrl).toBe(`https://www.strava.com/activities/${activity.sourceId}`);
    }
  });

  it('reads members that are stored without compression just the same', async () => {
    const rec = recorder();
    const zip = await archive(
      {
        'activities.csv': englishCsv(
          { id: '1', type: 'Run', file: 'activities/1.gpx' },
          { id: '2', type: 'Run', file: 'activities/2.fit.gz' },
        ),
        'activities/1.gpx': gpx({ start: '2025-02-01T10:00:00Z' }),
        'activities/2.fit.gz': gzipSync(fit({ start: '2025-02-02T10:00:00Z' })),
      },
      { stored: true },
    );
    await importStravaExport(zip, rec.sink);
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, pointCount(a)])).toEqual([
      ['1', 4],
      ['2', 4],
    ]);
  });

  it('keeps ids of any length exactly as written', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '9007199254740993', type: 'Run', file: 'activities/a.gpx' },
        { id: '12345678901234567890123', type: 'Run', file: 'activities/a.gpx' },
        { id: ' 98765432109876543210 ', name: 'No file' },
      ),
      'activities/a.gpx': gpx({ start: '2025-02-01T10:00:00Z' }),
    });
    expect(rec.activities.map((a) => a.sourceId)).toEqual([
      '9007199254740993',
      '12345678901234567890123',
      '98765432109876543210',
    ]);
    expect(rec.activities.map((a) => a.externalUrl)).toEqual([
      'https://www.strava.com/activities/9007199254740993',
      'https://www.strava.com/activities/12345678901234567890123',
      'https://www.strava.com/activities/98765432109876543210',
    ]);
  });

  it('takes name and type from the table, and falls back to the file for both', async () => {
    const file = gpx({ start: '2025-03-01T08:00:00Z', name: 'Name in the file', type: 'cycling' });
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Name in the table', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: '', type: '', file: 'activities/1.gpx' },
        { id: '3', name: 'Odd type', type: 'Quidditch', file: 'activities/1.gpx' },
        { id: '4', name: 'Not on real ground', type: 'Virtual Ride', file: 'activities/1.gpx' },
        // Neither says anything: both are left for the engine to fill in.
        { id: '5', name: '', type: '', file: 'activities/555.gpx' },
      ),
      'activities/1.gpx': file,
      'activities/555.gpx': gpx({ start: '2025-03-01T08:00:00Z' }),
    });
    expect(rec.activities.map((a) => [a.sourceId, a.name, a.sport])).toEqual([
      ['1', 'Name in the table', 'run'],
      ['2', 'Name in the file', 'ride'],
      ['3', 'Odd type', 'ride'],
      ['4', 'Not on real ground', 'other'],
      ['5', undefined, undefined],
    ]);
  });

  it('prefers the start time of the recording over the Activity Date column', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        {
          id: '1',
          date: 'Jan 5, 2025, 6:30:00 PM',
          type: 'Run',
          file: 'activities/timed.gpx',
        },
        {
          id: '2',
          date: 'Jan 5, 2025, 6:30:00 PM',
          type: 'Run',
          file: 'activities/untimed.gpx',
        },
        { id: '3', date: 'Dec 31, 2024, 12:00:00 AM', type: 'Workout' },
        { id: '4', date: 'not a date', type: 'Run', file: 'activities/untimed.gpx' },
      ),
      'activities/timed.gpx': gpx({ start: '2025-01-05T18:30:09Z' }),
      'activities/untimed.gpx': gpx(),
    });
    expect(rec.activities.map((a) => [a.sourceId, a.startTime])).toEqual([
      ['1', Date.parse('2025-01-05T18:30:09Z')],
      ['2', Date.parse('2025-01-05T18:30:00Z')],
      ['3', Date.parse('2024-12-31T00:00:00Z')],
      ['4', undefined],
    ]);
  });

  it('uses the LAST Distance and Elapsed Time columns, and Moving Time before either', async () => {
    const recording = tcx({ start: '2025-04-01T06:00:00Z', distanceM: 4990, seconds: 1490 });
    const rec = await run({
      'activities.csv': englishCsv(
        {
          id: '1',
          file: 'activities/1.tcx',
          shownElapsed: '1600',
          shownDistance: '5.01',
          elapsed: '1620.0',
          moving: '1500.5',
          distance: '5012.3',
        },
        // No moving time: the later of the two elapsed times.
        {
          id: '2',
          file: 'activities/1.tcx',
          shownElapsed: '1600',
          shownDistance: '5.01',
          elapsed: '1620.0',
          distance: '5012.3',
        },
        // Nothing usable in the second block: what the recording says, not the first block.
        {
          id: '3',
          file: 'activities/1.tcx',
          shownElapsed: '1600',
          shownDistance: '5.01',
          elapsed: '0',
          moving: '',
          distance: '0.0',
        },
        { id: '4', file: 'activities/1.tcx', moving: 'n/a', distance: '5,012.3' },
        // No file to fall back on.
        { id: '5', moving: '1800', distance: '6000' },
        { id: '6' },
      ),
      'activities/1.tcx': recording,
    });
    expect(rec.activities.map((a) => [a.sourceId, a.distanceM, a.durationS])).toEqual([
      ['1', 5012.3, 1500.5],
      ['2', 5012.3, 1620],
      ['3', 4990, 1490],
      ['4', 4990, 1490],
      ['5', 6000, 1800],
      ['6', undefined, undefined],
    ]);
  });

  it('does not trust a single Distance column, whose unit is unknown', async () => {
    const rec = await run({
      'activities.csv': csvText([
        ['Activity ID', 'Activity Name', 'Activity Type', 'Elapsed Time', 'Distance', 'Filename'],
        ['1', 'Short table', 'Run', '1600', '5.01', 'activities/1.tcx'],
        ['2', 'No file', 'Run', '1700', '6.2', ''],
      ]),
      'activities/1.tcx': tcx({ start: '2025-04-01T06:00:00Z', distanceM: 4990, seconds: 1490 }),
    });
    expect(rec.activities.map((a) => [a.sourceId, a.name, a.distanceM, a.durationS])).toEqual([
      ['1', 'Short table', 4990, 1600],
      ['2', 'No file', undefined, 1700],
    ]);
  });

  it('finds the columns whatever the case and spacing of the titles', async () => {
    const rec = await run({
      'activities.csv': csvText([
        ['filename', ' ACTIVITY  NAME ', 'activity id', 'Activity type'],
        ['activities/1.gpx', 'Reordered', '77', 'Hike'],
      ]),
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.activities.map(brief)).toEqual([
      { id: '77', name: 'Reordered', sport: 'hike', start: utc('2025-04-01T06:00:00Z'), points: 4 },
    ]);
  });

  it('keeps names with commas, quotes and line breaks in one piece', async () => {
    const description =
      'Felt great, mostly.\r\nSecond line with "quotes", commas, and a trailing quote"\n\n' +
      '99,Jan 1, 2020, 1:00:00 AM,Fake row,Run,,,,,,,,,activities/1.gpx';
    const rec = await run({
      'activities.csv': englishCsv(
        {
          id: '1',
          name: 'Lunch "Run", part 2\nwith a second line',
          type: 'Run',
          description,
          file: 'activities/1.gpx',
        },
        { id: '2', name: '"Quoted"', type: 'Ride', description: '"', file: 'activities/1.gpx' },
        { id: '3', name: ',', type: 'Walk', description: ',\n,', file: 'activities/1.gpx' },
      ),
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, a.name, a.sport])).toEqual([
      ['1', 'Lunch "Run", part 2 with a second line', 'run'],
      ['2', '"Quoted"', 'ride'],
      ['3', ',', 'walk'],
    ]);
  });

  it('reads a table with a byte-order mark, Windows line breaks and no final line break', async () => {
    const table = csvText(
      [ENGLISH_HEADER, cells({ id: '1', name: 'First', type: 'Run', file: 'activities/1.gpx' })],
      '\r\n',
    );
    const rec = await run({
      'activities.csv': `﻿${table}${cells({ id: '2', name: 'Last', type: 'Run' }).join(',')}`,
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.activities.map((a) => [a.sourceId, a.name, pointCount(a)])).toEqual([
      ['1', 'First', 4],
      ['2', 'Last', 0],
    ]);
  });

  it('cuts absurdly long names without splitting a character', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: `${'x'.repeat(199)}😀 and so on`, file: 'activities/1.gpx' },
        { id: '2', name: `  ${'long '.repeat(100_000)}`, file: 'activities/1.gpx' },
      ),
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.activities[0]?.name).toBe('x'.repeat(199));
    expect(rec.activities[1]?.name?.length).toBeLessThanOrEqual(200);
    expect(rec.activities[1]?.name?.startsWith('long long')).toBe(true);
  });
});

describe('importStravaExport: rows without a usable file', () => {
  it('hands on rows with an empty or "#error#" Filename with no route, and reports none', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        {
          id: '1',
          date: 'Mar 3, 2024, 7:15:00 AM',
          name: 'Gym',
          type: 'Weight Training',
          moving: '3600',
        },
        { id: '2', name: 'Export bug', type: 'Run', file: '#error#' },
        { id: '3', name: 'Export bug, shouting', type: 'Run', file: ' #ERROR# ' },
        { id: '4', name: 'Real one', type: 'Run', file: 'activities/4.gpx' },
      ),
      'activities/4.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toEqual([
      {
        sourceId: '1',
        externalUrl: 'https://www.strava.com/activities/1',
        name: 'Gym',
        sport: 'other',
        startTime: Date.parse('2024-03-03T07:15:00Z'),
        durationS: 3600,
        segments: [],
        detail: 'full',
      },
      {
        sourceId: '2',
        externalUrl: 'https://www.strava.com/activities/2',
        name: 'Export bug',
        sport: 'run',
        segments: [],
        detail: 'full',
      },
      expect.objectContaining({ sourceId: '3', segments: [] }),
      expect.objectContaining({ sourceId: '4', name: 'Real one' }),
    ]);
    expect(pointCount(rec.activities[3]!)).toBe(4);
  });

  it('ignores lines that are neither an activity nor a file', async () => {
    const rec = await run({
      'activities.csv':
        englishCsv({ id: '1', name: 'Kept' }) +
        '\n\n' +
        ',,A name but nothing else,Run\n' +
        'not-an-id,,Still nothing\n' +
        '   \n' +
        '2,,Short row\n',
      'activities/x.gpx': gpx(),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, a.name])).toEqual([
      ['1', 'Kept'],
      ['2', 'Short row'],
      // The recording no row names comes along as a loose file (see "recordings the table does
      // not mention" below).
      [undefined, 'x'],
    ]);
  });

  it('imports a file whose row has lost its id, without inventing one', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '', name: 'No id', type: 'Run', file: 'activities/1.gpx' },
        { id: '1.23457E+16', name: 'Spreadsheet id', type: 'Run', file: 'activities/1.gpx' },
      ),
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(2);
    for (const activity of rec.activities) {
      expect(activity.sourceId).toBeUndefined();
      expect(activity.externalUrl).toBeUndefined();
      expect(pointCount(activity)).toBe(4);
    }
  });

  it('finds a file when the column and the archive disagree about ".gz" or about case', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Named .gz, stored plain', file: 'activities/1.fit.gz' },
        { id: '2', name: 'Named plain, stored .gz', file: 'activities/2.gpx' },
        { id: '3', name: 'Other case', file: 'Activities/3.GPX' },
        { id: '4', name: 'Other case and suffix', file: 'ACTIVITIES/4.TCX' },
        { id: '5', name: 'Exact wins', file: 'activities/5.GPX' },
        { id: '6', name: 'Sloppy path', file: ' ./activities//6.gpx ' },
        { id: '7', name: 'Backslash', file: 'activities\\6.gpx' },
      ),
      'activities/1.fit': fit({ start: '2025-05-01T06:00:00Z', points: 2 }),
      'activities/2.gpx.gz': gzipSync(strToU8(gpx({ start: '2025-05-02T06:00:00Z', points: 3 }))),
      'activities/3.gpx': gpx({ start: '2025-05-03T06:00:00Z', points: 4 }),
      'activities/4.tcx.gz': gzipSync(strToU8(tcx({ start: '2025-05-04T06:00:00Z', points: 5 }))),
      'activities/5.gpx': gpx({ start: '2025-05-05T06:00:00Z', points: 9 }),
      'activities/5.GPX': gpx({ start: '2025-05-05T06:00:00Z', points: 6 }),
      'activities/6.gpx': gpx({ start: '2025-05-06T06:00:00Z', points: 7 }),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, pointCount(a)])).toEqual([
      ['1', 2],
      ['2', 3],
      ['3', 4],
      ['4', 5],
      ['5', 6],
      ['6', 7],
      ['7', 7],
      // "5.gpx", which row 5 did not mean: a recording no row names, imported as a loose file.
      [undefined, 9],
    ]);
  });

  it('reports a row whose file is not in the archive and carries on', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Lost Run', type: 'Run', file: 'activities/3001.fit.gz' },
        { id: '2', name: '', type: 'Run', file: 'activities/3002.gpx' },
        { id: '', name: '', type: 'Run', file: 'activities/3003.tcx.gz' },
        { id: '4', name: 'Still here', type: 'Run', file: 'activities/4.gpx' },
      ),
      'activities/4.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
    });
    expect(rec.skips).toEqual([
      { name: 'Lost Run', reason: 'activities/3001.fit.gz: Not found in the export' },
      { name: 'Strava activity 2', reason: 'activities/3002.gpx: Not found in the export' },
      { name: 'activities/3003.tcx.gz', reason: 'activities/3003.tcx.gz: Not found in the export' },
    ]);
    expect(rec.activities.map((a) => a.sourceId)).toEqual(['4']);
  });

  it('tells files that are no recordings from recordings without positions', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Treadmill', type: 'Run', file: 'activities/1.fit.gz' },
        { id: '2', name: 'Empty track', type: 'Walk', file: 'activities/2.gpx' },
        { id: '3', name: 'Indoor TCX', type: 'Ride', file: 'activities/3.tcx.gz' },
        { id: '4', name: 'Gibberish', type: 'Run', file: 'activities/4.fit.gz' },
        { id: '5', name: 'Broken gzip', type: 'Run', file: 'activities/5.gpx.gz' },
        { id: '6', name: 'Web page', type: 'Run', file: 'activities/6.gpx' },
        { id: '7', name: 'Nothing in it', type: 'Run', file: 'activities/7.fit' },
        { id: '8', name: 'Fine', type: 'Run', file: 'activities/8.gpx' },
      ),
      'activities/1.fit.gz': gzipSync(
        fit({ start: '2025-06-01T06:00:00Z', points: 30, positions: false }),
      ),
      'activities/2.gpx':
        '<?xml version="1.0"?><gpx version="1.1" creator="t"><trk><name>x</name></trk></gpx>',
      'activities/3.tcx.gz': gzipSync(strToU8(tcx({ start: '2025-06-03T06:00:00Z', points: 0 }))),
      'activities/4.fit.gz': gzipSync(strToU8('this is not an activity file at all')),
      'activities/5.gpx.gz': Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff, 0xff]),
      'activities/6.gpx': '<!DOCTYPE html><html><body>Sign in to continue</body></html>',
      'activities/7.fit': new Uint8Array(0),
      'activities/8.gpx': gpx({ start: '2025-06-08T06:00:00Z' }),
    });

    expect(rec.activities.map((a) => [a.sourceId, a.name, a.sport, pointCount(a)])).toEqual([
      ['1', 'Treadmill', 'run', 0],
      ['2', 'Empty track', 'walk', 0],
      ['3', 'Indoor TCX', 'ride', 0],
      ['8', 'Fine', 'run', 4],
    ]);
    expect(rec.skips.map((s) => s.name)).toEqual([
      'Gibberish',
      'Broken gzip',
      'Web page',
      'Nothing in it',
    ]);
    // The parsers' own explanations, with the file they are about in front.
    expect(rec.skips[0]?.reason).toBe('activities/4.fit.gz: Not a GPX, TCX or FIT file');
    expect(rec.skips[1]?.reason).toMatch(/^activities\/5\.gpx\.gz: Could not be unpacked/);
    expect(rec.skips[2]?.reason).toMatch(/^activities\/6\.gpx: This is a web page/);
    expect(rec.skips[3]?.reason).toBe('activities/7.fit: The file is empty');
  });

  it('recognises a long indoor recording from the beginning of its gzipped file', async () => {
    const indoor = gzipSync(
      fit({ start: '2025-06-01T06:00:00Z', points: 120_000, positions: false }),
    );
    // Large enough that only part of it is unpacked to see what it is.
    expect(indoor.length).toBeGreaterThan(64 * 1024);
    const rec = await run({
      'activities.csv': englishCsv({
        id: '1',
        name: 'Long spin',
        type: 'Ride',
        file: 'activities/1.fit.gz',
      }),
      'activities/1.fit.gz': indoor,
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map(brief)).toEqual([
      { id: '1', name: 'Long spin', sport: 'ride', points: 0 },
    ]);
  });

  it('keeps the largest activity of a file that holds several', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Triathlon', type: '', file: 'activities/1.tcx' },
        { id: '2', name: 'Triathlon, typed', type: 'Run', file: 'activities/1.tcx' },
      ),
      'activities/1.tcx': tcx(
        { start: '2025-07-01T06:00:00Z', points: 3, sport: 'Other' },
        { start: '2025-07-01T07:00:00Z', points: 9, sport: 'Biking', distanceM: 40000 },
        { start: '2025-07-01T09:00:00Z', points: 5, sport: 'Running', distanceM: 10000 },
      ),
    });
    expect(rec.activities.map(brief)).toEqual([
      {
        id: '1',
        name: 'Triathlon',
        sport: 'ride',
        start: utc('2025-07-01T07:00:00Z'),
        distanceM: 40000,
        points: 9,
      },
      {
        id: '2',
        name: 'Triathlon, typed',
        sport: 'run',
        start: utc('2025-07-01T07:00:00Z'),
        distanceM: 40000,
        points: 9,
      },
    ]);
  });

  it('skips a member that claims to be enormous without reading it', async () => {
    const real = await archive({
      'activities.csv': englishCsv(
        { id: '1', name: 'Huge', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Normal', type: 'Run', file: 'activities/2.gpx' },
      ),
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
      'activities/2.gpx': gpx({ start: '2025-04-02T06:00:00Z' }),
    });
    const { zip, opened } = watched({
      entries: real.entries.map((e): ZipEntry =>
        e.name === 'activities/1.gpx' ? { ...e, uncompressedSize: 300 * 1024 * 1024 } : e,
      ),
      read: (entry) => real.read(entry),
      stream: (entry, onChunk) => real.stream(entry, onChunk),
    });
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    expect(rec.skips).toEqual([
      {
        name: 'Huge',
        reason: 'activities/1.gpx: Too large to import (300 MB; the limit is 256 MB)',
      },
    ]);
    expect(rec.activities.map((a) => a.sourceId)).toEqual(['2']);
    expect(opened).toEqual(['activities.csv', 'activities/2.gpx']);
  });

  it('survives a member that cannot be read, and a sink that fails on one activity', async () => {
    const real = await archive({
      'activities.csv': englishCsv(
        { id: '1', name: 'Damaged', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Exploding', type: 'Run', file: 'activities/2.gpx' },
        { id: '3', name: 'Rejected', type: 'Run', file: 'activities/3.gpx' },
        { id: '4', name: 'Fine', type: 'Run', file: 'activities/4.gpx' },
      ),
      'activities/1.gpx': gpx({ start: '2025-04-01T06:00:00Z' }),
      'activities/2.gpx': gpx({ start: '2025-04-02T06:00:00Z' }),
      'activities/3.gpx': gpx({ start: '2025-04-03T06:00:00Z' }),
      'activities/4.gpx': gpx({ start: '2025-04-04T06:00:00Z' }),
    });
    const zip: ZipArchive = {
      entries: real.entries,
      async read(entry) {
        if (entry.name === 'activities/1.gpx') {
          throw new ZipError('"activities/1.gpx" is damaged and could not be unpacked');
        }
        // Not even an Error: anything can be thrown.
        if (entry.name === 'activities/2.gpx') throw undefined;
        return real.read(entry);
      },
      stream: (entry, onChunk) => real.stream(entry, onChunk),
    };
    const rec: Recorder = recorder({
      activity(parsed) {
        if (parsed.sourceId === '3') throw new Error('The database\nis full');
        rec.activities.push(parsed);
      },
    });
    await importStravaExport(zip, rec.sink);
    expect(rec.skips).toEqual([
      { name: 'Damaged', reason: '"activities/1.gpx" is damaged and could not be unpacked' },
      { name: 'Exploding', reason: 'Could not be imported' },
      { name: 'Rejected', reason: 'Could not be imported (The database is full)' },
    ]);
    expect(rec.activities.map((a) => a.sourceId)).toEqual(['4']);
    expect(rec.progress.at(-1)).toEqual({ label: 'Reading Strava export', done: 4, total: 4 });
  });
});

describe('importStravaExport: other account languages', () => {
  it('reads a German table by column position and finds the file column by its content', async () => {
    const rec = await run({
      'activities.csv': csvText([
        GERMAN_HEADER,
        cells({
          id: '501',
          date: '05.01.2025, 18:30:00',
          name: 'Morgenlauf',
          type: 'Lauf',
          description: 'Kalt, aber schön',
          shownElapsed: '1.600',
          shownDistance: '5,01',
          file: 'activities/501.tcx.gz',
          elapsed: '1620.0',
          moving: '1500.0',
          distance: '5012.3',
        }),
        cells({
          id: '502',
          date: '06.01.2025, 07:00:00',
          name: 'Zur Arbeit',
          type: 'Radfahrt',
          file: 'activities/502.fit.gz',
        }),
        cells({
          id: '503',
          date: '07.01.2025, 07:00:00',
          name: 'Unbekannt',
          type: 'Quidditch',
          file: 'activities/503.gpx',
        }),
        cells({
          id: '504',
          date: '08.01.2025, 19:00:00',
          name: 'Im Studio',
          type: 'Krafttraining',
          moving: '3600.0',
          distance: '0.0',
        }),
      ]),
      'activities/501.tcx.gz': gzipSync(
        strToU8(tcx({ start: '2025-01-05T18:30:02Z', distanceM: 4990, seconds: 1490 })),
      ),
      'activities/502.fit.gz': gzipSync(fit({ start: '2025-01-06T07:00:03Z', sport: 1 })),
      'activities/503.gpx': gpx({ start: '2025-01-07T07:00:04Z', type: 'hiking' }),
    });

    expect(rec.skips).toEqual([]);
    expect(rec.activities.map(brief)).toEqual([
      // Distance and duration come from the recording: in a table whose titles cannot be read
      // there is no telling which of the many number columns holds them.
      {
        id: '501',
        name: 'Morgenlauf',
        sport: 'run',
        start: utc('2025-01-05T18:30:02Z'),
        distanceM: 4990,
        durationS: 1490,
        points: 4,
      },
      // The type chosen on Strava beats the sport the watch wrote into the file (running).
      {
        id: '502',
        name: 'Zur Arbeit',
        sport: 'ride',
        start: utc('2025-01-06T07:00:03Z'),
        points: 4,
      },
      // A type that is not understood: the file decides.
      {
        id: '503',
        name: 'Unbekannt',
        sport: 'hike',
        start: utc('2025-01-07T07:00:04Z'),
        points: 4,
      },
      // No file, and a date that cannot be read reliably: the start stays unknown.
      { id: '504', name: 'Im Studio', sport: 'other', points: 0 },
    ]);
  });

  it('finds the file column wherever it is, even when few rows have a file', async () => {
    const rec = await run({
      'activities.csv': csvText([
        ['ID', 'Datum', 'Naam', 'Type', 'Omschrijving', 'Uitrusting', 'Bestandsnaam', 'Afstand'],
        ['1', '5 jan 2025 18:30:00', 'Ochtendloop', 'Hardloopsessie', '', '', '', '5012'],
        ['2', '6 jan 2025 18:30:00', 'Wandeling', 'Wandeling', 'activities/2.gpx', '', '', ''],
        ['3', '7 mrt 2025 18:30:00', 'Rit', 'Fietsrit', '', '', 'activities/3.gpx', '20000'],
        ['4', '8 jan 2025 18:30:00', 'Rit 2', 'Fietsrit', '', '', 'activities/4.gpx.gz', ''],
      ]),
      'activities/2.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
      'activities/3.gpx': gpx(),
      'activities/4.gpx.gz': gzipSync(strToU8(gpx({ start: '2025-01-08T18:30:01Z' }))),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map(brief)).toEqual([
      // Day-first dates with a month that is spelt as in English are safe to read...
      { id: '1', name: 'Ochtendloop', sport: 'run', start: utc('2025-01-05T18:30:00Z'), points: 0 },
      // A file name in the description column does not make that the file column.
      { id: '2', name: 'Wandeling', sport: 'walk', start: utc('2025-01-06T18:30:00Z'), points: 0 },
      // ...and "mrt" is not, so a recording without times leaves the start unknown.
      { id: '3', name: 'Rit', sport: 'ride', points: 4 },
      { id: '4', name: 'Rit 2', sport: 'ride', start: utc('2025-01-08T18:30:01Z'), points: 4 },
      // The file row 2 only mentions in its description: not that row's, but not lost either.
      { start: utc('2025-01-06T18:30:00Z'), points: 4 },
    ]);
    expect(rec.sources).toEqual(['strava', 'strava', 'strava', 'strava', 'file']);
  });

  it('reads the short table with lower-case titles that early exports had', async () => {
    const rec = await run({
      'activities.csv':
        'id,date,name,type,description,elapsed_time,distance,commute,gear,filename\n' +
        '1234567,2018-03-11 09:15:27,Morning Ride,Ride,,3600,25000.0,false,,activities/1234567.gpx\n' +
        '1234568,2018-03-12 18:00:00,"Evening Run, short",Run,"said ""hi""",1800,5000.0,false,,\n',
      'activities/1234567.gpx': gpx({ points: 6 }),
    });
    expect(rec.skips).toEqual([]);
    // The units of this table's distance column are not known for certain, so it is not used.
    expect(rec.activities.map(brief)).toEqual([
      {
        id: '1234567',
        name: 'Morning Ride',
        sport: 'ride',
        start: utc('2018-03-11T09:15:27Z'),
        points: 6,
      },
      {
        id: '1234568',
        name: 'Evening Run, short',
        sport: 'run',
        start: utc('2018-03-12T18:00:00Z'),
        points: 0,
      },
    ]);
  });

  /** What is left of an export whose table is of no use: its one recording, as a loose file. */
  const looseRecording = (rec: Recorder) =>
    rec.activities.map((a, i) => [rec.sources[i], a.sourceId, a.externalUrl, pointCount(a)]);
  const ONE_LOOSE = [['file', undefined, undefined, 4]];

  it('gives one clear reason when the table is not a list of activities, and keeps the recordings', async () => {
    const noIds = await run({
      'activities.csv': csvText([
        ['Name', 'Date', 'Comment'],
        ['Morning Run', 'yesterday', 'activities/1.gpx'],
        ['Evening Run', 'today', 'activities/1.gpx'],
      ]),
      'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
    });
    expect(looseRecording(noIds)).toEqual(ONE_LOOSE);
    expect(noIds.skips).toEqual([
      {
        name: 'activities.csv',
        reason: 'Unexpected layout: no activity ID or file name column was found',
      },
    ]);

    const noFiles = await run({
      'activities.csv': csvText([
        ['Aktivitäts-ID', 'Aktivitätsdatum', 'Name der Aktivität', 'Aktivitätsart'],
        ['1', '05.01.2025, 18:30:00', 'Morgenlauf', 'Lauf'],
      ]),
      'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
    });
    expect(looseRecording(noFiles)).toEqual(ONE_LOOSE);
    expect(noFiles.skips).toHaveLength(1);
    expect(noFiles.skips[0]?.reason).toMatch(/^Unexpected layout/);

    // Everything in one column: what a spreadsheet program makes of the file in some locales.
    const oneColumn = await run({
      'activities.csv': '"Activity ID,Activity Name,Filename"\n"1,Run,activities/1.gpx"\n',
      'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
    });
    expect(looseRecording(oneColumn)).toEqual(ONE_LOOSE);
    expect(oneColumn.skips).toHaveLength(1);
  });

  it('says so when the table lists nothing', async () => {
    for (const table of ['', '﻿', '\n\n', csvText([ENGLISH_HEADER])]) {
      const rec = await run({ 'activities.csv': table, 'activities/1.gpx': gpx() });
      expect(looseRecording(rec)).toEqual(ONE_LOOSE);
      expect(rec.skips).toEqual([
        { name: 'activities.csv', reason: 'Lists no activities, so there was nothing to import' },
      ]);
    }
  });
});

describe('importStravaExport: dates the table writes in other ways', () => {
  // The "Activity Date" column is written for people, in the language of the account. Whatever
  // it says, and whether or not it can be read, every activity is imported, and its start is
  // the one its recording gives.

  /** The same columns as an account set to French gets them. */
  const FRENCH_HEADER = [
    "ID de l'activité",
    "Date de l'activité",
    "Nom de l'activité",
    "Type d'activité",
    "Description de l'activité",
    'Temps écoulé',
    'Distance',
    'Fréquence cardiaque max.',
    'Effort relatif',
    'Trajet domicile-travail',
    "Note privée de l'activité",
    "Matériel de l'activité",
    'Nom du fichier',
    "Poids de l'athlète",
    'Poids du vélo',
    'Temps écoulé',
    'Durée de déplacement',
    'Distance',
    'Vitesse max.',
  ] as const;

  const FRENCH = '5 déc. 2026 à 08:12:33';
  const GERMAN = '05.12.2026, 08:12:33';
  const AMERICAN = 'Dec 5, 2026, 8:12:33 AM';
  /** As newer date formatters write it: a narrow no-break space in front of "AM". */
  const AMERICAN_NARROW = 'Dec 5, 2026, 8:12:33\u202fAM';
  /** When the three say the activity began. */
  const TABLE_START = '2026-12-05T08:12:33.000Z';

  /** A GPX file without a time on any point, whose header says when the file was written. */
  const writtenGpx = (written: string): string =>
    '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="test">' +
    `<metadata><time>${written}</time></metadata><trk><trkseg>` +
    '<trkpt lat="48.1000" lon="11.5000"></trkpt><trkpt lat="48.1001" lon="11.5001"></trkpt>' +
    '<trkpt lat="48.1002" lon="11.5002"></trkpt></trkseg></trk></gpx>\n';

  /** Id, start, whether the start is only approximate, and how many points arrived. */
  const starts = (rec: Recorder) =>
    rec.activities.map((a) => [
      a.sourceId,
      a.startTime === undefined ? undefined : new Date(a.startTime).toISOString(),
      a.startApprox,
      pointCount(a),
    ]);

  it.each([
    ['French', FRENCH],
    ['German', GERMAN],
    ['American', AMERICAN],
    ['American, with a narrow no-break space', AMERICAN_NARROW],
    ['nothing', ''],
    ['nonsense', 'whenever'],
  ])('dates each run by its recording when the table says it in %s', async (_, date) => {
    // The watch's clock and the table differ by a few seconds here, which shows whose time it is.
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', date, name: 'GPX', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', date, name: 'TCX', type: 'Run', file: 'activities/2.tcx.gz' },
        { id: '3', date, name: 'FIT', type: 'Run', file: 'activities/3.fit.gz' },
      ),
      'activities/1.gpx': gpx({ start: '2026-12-05T08:12:41Z' }),
      'activities/2.tcx.gz': gzipSync(strToU8(tcx({ start: '2026-12-05T08:12:42Z' }))),
      'activities/3.fit.gz': gzipSync(fit({ start: '2026-12-05T08:12:43Z' })),
    });
    expect(rec.skips).toEqual([]);
    expect(starts(rec)).toEqual([
      ['1', '2026-12-05T08:12:41.000Z', undefined, 4],
      ['2', '2026-12-05T08:12:42.000Z', undefined, 4],
      ['3', '2026-12-05T08:12:43.000Z', undefined, 4],
    ]);
    expect(rec.activities.map((a) => a.sport)).toEqual(['run', 'run', 'run']);
  });

  it('imports a whole French table, every run with the time of its recording', async () => {
    const rec = await run({
      'activities.csv': csvText([
        FRENCH_HEADER,
        cells({
          id: '701',
          date: FRENCH,
          name: 'Course à pied matinale',
          type: 'Course à pied',
          file: 'activities/701.fit.gz',
        }),
        cells({
          id: '702',
          date: '6 déc. 2026 à 17:45:10',
          name: 'Sortie du soir',
          type: 'Course à pied',
          file: 'activities/702.gpx',
        }),
        cells({
          id: '703',
          date: '1 août 2026 à 06:00:00',
          name: 'Sans horloge',
          type: 'Randonnée',
          file: 'activities/703.gpx',
        }),
        cells({ id: '704', date: '7 févr. 2026 à 19:00:00', name: 'En salle', type: 'Yoga' }),
      ]),
      'activities/701.fit.gz': gzipSync(fit({ start: '2026-12-05T08:12:35Z' })),
      'activities/702.gpx': gpx({ start: '2026-12-06T17:45:12Z' }),
      'activities/703.gpx': gpx({}),
    });
    expect(rec.skips).toEqual([]);
    // Four rows, four activities. The third has no clock anywhere: it arrives without a start
    // (and is then filed as undated) instead of being left out or given a made-up one.
    expect(starts(rec)).toEqual([
      ['701', '2026-12-05T08:12:35.000Z', undefined, 4],
      ['702', '2026-12-06T17:45:12.000Z', undefined, 4],
      ['703', undefined, undefined, 4],
      ['704', undefined, undefined, 0],
    ]);
    expect(rec.activities.map((a) => a.name)).toEqual([
      'Course à pied matinale',
      'Sortie du soir',
      'Sans horloge',
      'En salle',
    ]);
  });

  it('falls back on the table only where it can be read, and never on a made-up time', async () => {
    const row = (id: string, date: string, file: string): Row => ({ id, date, name: id, file });
    const rec = await run({
      'activities.csv': englishCsv(
        // No clock in the recording: the table decides where it can be read...
        row('1', AMERICAN, 'activities/plain.gpx'),
        row('2', AMERICAN_NARROW, 'activities/plain.gpx'),
        // ...and where it cannot, the activity has no start at all...
        row('3', FRENCH, 'activities/plain.gpx'),
        row('4', GERMAN, 'activities/plain.gpx'),
        // ...or the day its file was written, marked as approximate.
        row('5', FRENCH, 'activities/written.gpx'),
        row('6', GERMAN, 'activities/written.gpx'),
        row('7', AMERICAN, 'activities/written.gpx'),
        // No recording either.
        row('8', FRENCH, ''),
        row('9', GERMAN, ''),
        row('10', AMERICAN, ''),
      ),
      'activities/plain.gpx': gpx({}),
      'activities/written.gpx': writtenGpx('2026-12-07T10:00:00Z'),
    });
    expect(rec.skips).toEqual([]);
    expect(starts(rec)).toEqual([
      ['1', TABLE_START, undefined, 4],
      ['2', TABLE_START, undefined, 4],
      ['3', undefined, undefined, 4],
      ['4', undefined, undefined, 4],
      ['5', '2026-12-07T10:00:00.000Z', true, 3],
      ['6', '2026-12-07T10:00:00.000Z', true, 3],
      ['7', TABLE_START, undefined, 3],
      ['8', undefined, undefined, 0],
      ['9', undefined, undefined, 0],
      ['10', TABLE_START, undefined, 0],
    ]);
    // Nothing was dated 1970, or anywhere near.
    for (const activity of rec.activities) {
      if (activity.startTime !== undefined) {
        expect(activity.startTime).toBeGreaterThan(Date.UTC(2026, 0, 1));
      }
    }
  });

  it.each([
    ['the zero of a computer clock', 'Jan 1, 1970, 12:00:00 AM'],
    ['the same in numbers', '1970-01-01 00:00:00'],
    ['a second after it', 'Jan 1, 1970, 12:00:01 AM'],
    ['a year before anyone carried a GPS receiver', 'Dec 31, 1989, 11:59:59 PM'],
    ['a year far ahead', 'Dec 5, 2126, 8:12:33 AM'],
    ['the last year four digits can say', '9999-12-31 23:59:59'],
  ])('does not believe a table date that is %s', async (_, date) => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', date, name: 'Clock', file: 'activities/1.gpx' },
        { id: '2', date, name: 'No clock', file: 'activities/2.gpx' },
        { id: '3', date, name: 'Written', file: 'activities/3.gpx' },
        { id: '4', date, name: 'By hand', file: '' },
      ),
      'activities/1.gpx': gpx({ start: '2026-12-05T08:12:41Z' }),
      'activities/2.gpx': gpx({}),
      'activities/3.gpx': writtenGpx('2026-12-07T10:00:00Z'),
    });
    expect(rec.skips).toEqual([]);
    expect(starts(rec)).toEqual([
      ['1', '2026-12-05T08:12:41.000Z', undefined, 4],
      ['2', undefined, undefined, 4],
      ['3', '2026-12-07T10:00:00.000Z', true, 3],
      ['4', undefined, undefined, 0],
    ]);
  });

  it('believes a table date from the first years of GPS watches, and one of today', async () => {
    const today = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', date: 'Jan 1, 1990, 12:00:00 AM', name: 'Early', file: 'activities/1.gpx' },
        { id: '2', date: today.slice(0, 19).replace('T', ' '), name: 'Now', file: '' },
      ),
      'activities/1.gpx': gpx({}),
    });
    expect(starts(rec)).toEqual([
      ['1', '1990-01-01T00:00:00.000Z', undefined, 4],
      ['2', today, undefined, 0],
    ]);
  });
});

describe('importStravaExport: the archive around the table', () => {
  it('reads an export that was unpacked and zipped again on a Mac', async () => {
    const real = await archive({
      '__MACOSX/export_12345/._activities.csv': Uint8Array.from([0, 5, 22, 7, 0, 2, 0, 0]),
      '__MACOSX/export_12345/activities/._1.gpx': Uint8Array.from([0, 5, 22, 7, 0, 2, 0, 0]),
      'export_12345/.DS_Store': Uint8Array.from([0, 0, 0, 1, 66, 117, 100, 49]),
      'export_12345/activities/.DS_Store': Uint8Array.from([0, 0, 0, 1, 66, 117, 100, 49]),
      'export_12345/activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
      'export_12345/activities/2.fit.gz': gzipSync(fit({ start: '2025-01-07T18:30:00Z' })),
      'export_12345/activities.csv': englishCsv(
        { id: '1', name: 'In a folder', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Also in a folder', type: 'Ride', file: 'activities/2.fit.gz' },
        { id: '3', name: 'Mac clutter is no file', type: 'Run', file: 'activities/._1.gpx' },
      ),
      'export_12345/media/photo.jpg': Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]),
    });
    expect(isStravaExport(real)).toBe(true);

    const { zip, opened } = watched(real);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    expect(rec.activities.map((a) => [a.sourceId, a.name, pointCount(a)])).toEqual([
      ['1', 'In a folder', 4],
      ['2', 'Also in a folder', 4],
    ]);
    expect(rec.skips).toEqual([
      { name: 'Mac clutter is no file', reason: 'activities/._1.gpx: Not found in the export' },
    ]);
    expect(opened).toEqual([
      'export_12345/activities.csv',
      'export_12345/activities/1.gpx',
      'export_12345/activities/2.fit.gz',
    ]);
  });

  it('never opens planned routes or media, even when the table points at them', async () => {
    const real = await archive({
      'activities.csv': englishCsv(
        { id: '1', name: 'A real run', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Points at a route', type: 'Run', file: 'routes/900.gpx' },
        { id: '3', name: 'Points at a photo', type: 'Run', file: 'media/photo.gpx' },
        { id: '4', name: 'Climbs out', type: 'Run', file: 'activities/../routes/900.gpx' },
        { id: '5', name: 'Points at the table', type: 'Run', file: 'activities.csv' },
      ),
      'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
      'routes/900.gpx': gpx({ name: 'Planned: round the lake', points: 50 }),
      'routes/901.gpx': gpx({ name: 'Planned: hill repeats', points: 50 }),
      'media/photo.gpx': gpx({ name: 'Not a photo at all', points: 50 }),
      'media/video.mp4': new Uint8Array(1000),
      'profile.csv': 'Athlete ID\n42\n',
    });
    const { zip, opened } = watched(real);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);

    expect(rec.activities.map((a) => a.name)).toEqual(['A real run']);
    expect(rec.skips.map((s) => [s.name, s.reason])).toEqual([
      ['Points at a route', 'routes/900.gpx: Not found in the export'],
      ['Points at a photo', 'media/photo.gpx: Not found in the export'],
      ['Climbs out', 'activities/../routes/900.gpx: Not found in the export'],
      ['Points at the table', 'activities.csv: Not found in the export'],
    ]);
    expect(opened).toEqual(['activities.csv', 'activities/1.gpx']);
  });

  it('prefers the export at the top of the archive over a copy in a folder', async () => {
    const rec = await run({
      'backup/activities.csv': englishCsv({ id: '1', name: 'Copy', file: 'activities/1.gpx' }),
      'backup/activities/1.gpx': gpx({ points: 2 }),
      'activities.csv': englishCsv({ id: '2', name: 'Original', file: 'activities/1.gpx' }),
      'activities/1.gpx': gpx({ points: 5 }),
    });
    expect(rec.activities.map((a) => [a.name, pointCount(a)])).toEqual([['Original', 5]]);
  });

  it('explains itself when handed an archive that is no export', async () => {
    const rec = await run({ 'run.gpx': gpx() });
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toHaveLength(1);
    expect(rec.progress).toEqual([]);
  });

  it('reports an unreadable table once, and imports the recordings without it', async () => {
    const real = await archive({
      'activities.csv': englishCsv({
        id: '1',
        name: 'Named in the table',
        file: 'activities/1.gpx',
      }),
      'activities/1.gpx': gpx(),
      'activities/2.fit.gz': gzipSync(fit({ start: '2025-01-07T18:30:00Z' })),
      'activities/notes.txt': 'not a recording',
      'activities/older/3.gpx': gpx(),
      'routes/9.gpx': gpx({ name: 'Planned' }),
    });
    const rec = recorder();
    const opened: string[] = [];
    await importStravaExport(
      {
        entries: real.entries,
        read: async (entry) => {
          opened.push(entry.name);
          if (entry.name === 'activities.csv') {
            throw new ZipError('"activities.csv" is password-protected and cannot be read');
          }
          return real.read(entry);
        },
        stream: (entry, onChunk) => real.stream(entry, onChunk),
      },
      rec.sink,
    );
    // Only what lies directly in activities/, where Strava puts every recording.
    expect(opened).toEqual([
      'activities.csv',
      'activities/1.gpx',
      'activities/2.fit.gz',
      'activities/notes.txt',
    ]);
    // Loose files: no Strava id, no link, and not the name only the table knew.
    expect(
      rec.activities.map((a, i) => [rec.sources[i], a.sourceId, a.externalUrl, pointCount(a)]),
    ).toEqual([
      ['file', undefined, undefined, 4],
      ['file', undefined, undefined, 4],
    ]);
    expect(rec.activities.map((a) => a.name)).not.toContain('Named in the table');
    expect(rec.skips).toEqual([
      {
        name: 'activities.csv',
        reason: '"activities.csv" is password-protected and cannot be read',
      },
      { name: 'activities/notes.txt', reason: expect.any(String) as string },
    ]);
  });

  it('imports the recording of a row that lost its file name, as a loose file next to the row', async () => {
    // Strava has shipped exports whose Filename cell says "#error#" although the file is there.
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Intact', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Hit by the bug', type: 'Run', file: '#error#' },
      ),
      'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
      'activities/2.gpx': gpx({ start: '2025-01-07T18:30:00Z', points: 6 }),
    });
    expect(rec.skips).toEqual([]);
    expect(
      rec.activities.map((a, i) => [rec.sources[i], a.sourceId, a.name, pointCount(a)]),
    ).toEqual([
      ['strava', '1', 'Intact', 4],
      ['strava', '2', 'Hit by the bug', 0], // counted as "had no GPS route"...
      ['file', undefined, undefined, 6], // ...while its route still claims its ground
    ]);
  });

  it('asks for nothing twice: a file that a row names is not a loose file as well', async () => {
    const real = await archive({
      'activities.csv': englishCsv(
        { id: '1', name: 'A', file: 'activities/1.gpx' },
        { id: '2', name: 'B', file: 'ACTIVITIES/2.GPX.gz' },
        { id: '3', name: 'Same file again', file: 'activities/1.gpx' },
      ),
      'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
      'activities/2.gpx': gpx({ start: '2025-01-07T18:30:00Z' }),
    });
    const { zip, opened } = watched(real);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    expect(rec.sources).toEqual(['strava', 'strava', 'strava']);
    expect(opened).toEqual([
      'activities.csv',
      'activities/1.gpx',
      'activities/2.gpx',
      'activities/1.gpx',
    ]);
  });
});

describe('importStravaExport: progress, order and cancelling', () => {
  /** `count` rows without files, plus the one member that makes the archive an export. */
  const manyRows = (count: number): Files => ({
    'activities.csv': englishCsv(
      ...Array.from({ length: count }, (_, i): Row => ({
        id: String(i + 1),
        name: `Row ${i + 1}`,
      })),
    ),
    'activities/unused.gpx': gpx(),
  });

  it('reports progress over the rows: now and then, and once at the end', async () => {
    const rec = await run(manyRows(120));
    const label = 'Reading Strava export';
    expect(rec.progress).toEqual([
      { label, done: 0, total: 0 },
      { label, done: 0, total: 120 },
      { label, done: 50, total: 120 },
      { label, done: 100, total: 120 },
      // Then the one recording no row asked for, which only now is known to be one.
      { label, done: 120, total: 121 },
      { label, done: 121, total: 121 },
    ]);
    expect(rec.activities).toHaveLength(121);
  });

  it('waits for a sink that works asynchronously, one activity at a time and in order', async () => {
    const log: string[] = [];
    let inFlight = 0;
    const rec = await run(
      {
        'activities.csv': englishCsv(
          { id: '1', name: 'A', file: 'activities/1.gpx' },
          { id: '2', name: 'B' },
          { id: '3', name: 'C', file: 'activities/3.fit.gz' },
          { id: '4', name: 'D', file: 'activities/missing.gpx' },
          { id: '5', name: 'E' },
        ),
        'activities/1.gpx': gpx({ start: '2025-01-06T18:30:00Z' }),
        'activities/3.fit.gz': gzipSync(fit({ start: '2025-01-07T18:30:00Z' })),
      },
      {
        async activity(parsed) {
          inFlight += 1;
          expect(inFlight).toBe(1);
          log.push(`start ${parsed.name}`);
          // The first ones take longest: if nothing waited, the order would turn around.
          await new Promise((resolve) => setTimeout(resolve, 25 - 5 * Number(parsed.sourceId)));
          log.push(`end ${parsed.name}`);
          inFlight -= 1;
        },
        skip(skip) {
          log.push(`skip ${skip.name}`);
        },
      },
    );
    expect(log).toEqual([
      'start A',
      'end A',
      'start B',
      'end B',
      'start C',
      'end C',
      'skip D',
      'start E',
      'end E',
    ]);
    expect(rec.progress.at(-1)).toEqual({ label: 'Reading Strava export', done: 5, total: 5 });
  });

  it('stops quietly when cancelled between rows', async () => {
    const rec: Recorder = recorder({ cancelled: () => rec.activities.length >= 3 });
    await importStravaExport(await archive(manyRows(200)), rec.sink);
    expect(rec.activities.map((a) => a.sourceId)).toEqual(['1', '2', '3']);
    expect(rec.skips).toEqual([]);
    // No "all done" at the end.
    expect(rec.progress.at(-1)).toEqual({ label: 'Reading Strava export', done: 0, total: 200 });
  });

  it('does not announce the end when cancelled during the very last row', async () => {
    const rec: Recorder = recorder({ cancelled: () => rec.activities.length >= 5 });
    await importStravaExport(await archive(manyRows(5)), rec.sink);
    expect(rec.activities).toHaveLength(5);
    expect(rec.progress.at(-1)).toEqual({ label: 'Reading Strava export', done: 0, total: 5 });
  });

  it('does nothing at all when cancelled before it starts', async () => {
    const { zip, opened } = watched(await archive(manyRows(5)));
    const rec = recorder({ cancelled: () => true });
    await importStravaExport(zip, rec.sink);
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toEqual([]);
    expect(rec.progress).toEqual([]);
    expect(opened).toEqual([]);
  });

  it('gets through a long table of rows, at a cost in proportion to its length', async () => {
    /** An export whose table lists `count` activities without a file, and one loose recording. */
    const exportOf = (count: number): Promise<ZipArchive> => {
      const rows = Array.from({ length: count }, (_, i): Row => ({
        id: String(10_000_000_000 + i),
        date: 'Jan 5, 2025, 6:30:00 PM',
        name: `Run number ${i}`,
        type: 'Run',
        description: 'A description, with "quotes" and\na second line. '.repeat(3),
        moving: '1500.0',
        distance: '5012.3',
      }));
      return archive({ 'activities.csv': englishCsv(...rows), 'activities/x.gpx': gpx() });
    };
    const ROWS = 19_200;
    const zip = await exportOf(ROWS);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);

    expect(rec.activities).toHaveLength(ROWS + 1); // and the one loose recording
    expect(rec.activities.at(-2)).toEqual({
      sourceId: '10000019199',
      externalUrl: 'https://www.strava.com/activities/10000019199',
      name: 'Run number 19199',
      sport: 'run',
      startTime: Date.parse('2025-01-05T18:30:00Z'),
      distanceM: 5012.3,
      durationS: 1500,
      segments: [],
      detail: 'full',
    });
    expect(rec.progress).toHaveLength(2 + ROWS / 50 + 1);
    // It takes a fraction of a second, and 64 times the rows take about 64 times as long: a
    // mistake that makes the work grow with the square of the table would take 64 x 64 times.
    const cost = await growth(
      [ROWS / 64, ROWS],
      (rows) => (rows === ROWS ? zip : exportOf(rows)),
      (table) => importStravaExport(table, recorder().sink),
      2,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });
});
