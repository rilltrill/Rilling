import { gzipSync, strToU8, zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { ALL_SPORTS } from '../../types';
import type { ParsedActivity, SourceKind } from '../../types';
import { cost, cpuMs, growth, proportional } from '../../__tests__/cost';
import { importFiles } from '../import';
import { importStravaExport, isStravaExport, parseActivityDate, parseCsv } from '../stravaExport';
import type { ImportProgress, ImportSink, ImportSkip, ZipArchive } from '../types';
import { openZip } from '../zip';

// Thousands of damaged archives and tables of a hundred thousand rows: on a busy machine a test
// here may take many times longer than usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// An adversarial second look at the Strava export importer: archives and tables that are damaged,
// enormous, or merely odd in ways real exports and real users produce. Nothing is mocked; every
// archive is built in memory and opened with the real ZIP reader.
//
// Randomised tests use a seeded generator, so a failure names the variant and can be replayed.

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

/** A small deterministic random number generator (mulberry32): same seed, same sequence. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(items: readonly T[], rand: () => number): T {
  return items[Math.floor(rand() * items.length)] as T;
}

/** A GPX track of `points` points one second apart, starting at latitude `lat0`. */
function gpx(start: string | undefined, points = 4, lat0 = 48.1, head = ''): string {
  const startMs = start === undefined ? undefined : Date.parse(start);
  let body = '';
  for (let i = 0; i < points; i++) {
    const time =
      startMs === undefined ? '' : `<time>${new Date(startMs + i * 1000).toISOString()}</time>`;
    body += `<trkpt lat="${(lat0 + i * 0.0001).toFixed(4)}" lon="${(11.5 + i * 0.0001).toFixed(4)}">${time}</trkpt>`;
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">' +
    `${head}<trk><trkseg>${body}</trkseg></trk></gpx>\n`
  );
}

function tcx(start: string, points = 4, lat0 = 52.1): string {
  const startMs = Date.parse(start);
  let body = '';
  for (let i = 0; i < points; i++) {
    body +=
      `<Trackpoint><Time>${new Date(startMs + i * 1000).toISOString()}</Time>` +
      `<Position><LatitudeDegrees>${(lat0 + i * 0.0001).toFixed(4)}</LatitudeDegrees>` +
      `<LongitudeDegrees>${(4.5 + i * 0.0001).toFixed(4)}</LongitudeDegrees></Position></Trackpoint>`;
  }
  return (
    '          <?xml version="1.0" encoding="UTF-8"?>\n' +
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">' +
    `<Activities><Activity Sport="Running"><Id>${start}</Id>` +
    `<Lap StartTime="${start}"><Track>${body}</Track></Lap></Activity></Activities>` +
    '</TrainingCenterDatabase>\n'
  );
}

/** Seconds from the Unix epoch (1970) to the FIT epoch (1989-12-31). */
const FIT_EPOCH_S = 631065600;
/** One degree in the unit FIT stores positions in ("semicircles"). */
const SEMICIRCLES_PER_DEGREE = 2 ** 31 / 180;

/** A minimal FIT file: records of (timestamp, lat, lng) and one session saying "running". */
function fit(
  start: string,
  points = 4,
  opts: { positions?: boolean; lat0?: number } = {},
): Uint8Array {
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const fitStart = Date.parse(start) / 1000 - FIT_EPOCH_S;
  const lat0 = Math.round((opts.lat0 ?? 48) * SEMICIRCLES_PER_DEGREE);
  const messages = [0x40, 0, 0, 20, 0, 3, 253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85];
  for (let i = 0; i < points; i++) {
    const located = opts.positions !== false;
    messages.push(
      0,
      ...u32(fitStart + i),
      ...u32(located ? lat0 + i * 1000 : 0x7fffffff),
      ...u32(located ? 137_000_000 + i * 1000 : 0x7fffffff),
    );
  }
  messages.push(0x41, 0, 0, 18, 0, 1, 5, 1, 0x00, 1, 1);
  const header = [12, 0x20, 0x54, 0x08, ...u32(messages.length), 0x2e, 0x46, 0x49, 0x54];
  return Uint8Array.from([...header, ...messages, 0, 0]);
}

/** The columns of a real export that matter here, in their real order. */
const HEADER = [
  'Activity ID',
  'Activity Date',
  'Activity Name',
  'Activity Type',
  'Activity Description',
  'Elapsed Time',
  'Distance',
  'Filename',
  'Elapsed Time',
  'Moving Time',
  'Distance',
];

interface Row {
  id?: string;
  date?: string;
  name?: string;
  type?: string;
  description?: string;
  file?: string;
  moving?: string;
  distance?: string;
}

function cells(row: Row): string[] {
  return [
    row.id ?? '',
    row.date ?? '',
    row.name ?? '',
    row.type ?? '',
    row.description ?? '',
    '',
    '',
    row.file ?? '',
    '',
    row.moving ?? '',
    row.distance ?? '',
  ];
}

function csvLine(line: readonly string[]): string {
  return line.map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',');
}

function csvText(lines: readonly (readonly string[])[], lineBreak = '\n'): string {
  return lines.map(csvLine).join(lineBreak) + lineBreak;
}

function englishCsv(...rows: Row[]): string {
  return csvText([HEADER, ...rows.map(cells)]);
}

type Files = Record<string, string | Uint8Array>;

function zipBytes(files: Files, level: 0 | 6 = 6): Uint8Array {
  const zippable: Zippable = {};
  for (const [name, content] of Object.entries(files)) {
    zippable[name] = [typeof content === 'string' ? strToU8(content) : content, { level }];
  }
  return zipSync(zippable);
}

async function archive(files: Files, level: 0 | 6 = 6): Promise<ZipArchive> {
  return openZip(new Blob([zipBytes(files, level).slice()]));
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

function firstLat(activity: ParsedActivity): number | undefined {
  return activity.segments[0]?.lat[0];
}

/** Control characters, which have no business in anything shown to the user. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * What must hold for everything the importer hands on, whatever it was fed: only then can the
 * rest of the app trust it without looking again.
 */
function expectSaneOutput(rec: Recorder, what: string): void {
  for (const [index, activity] of rec.activities.entries()) {
    const where = `${what}, activity ${index}`;
    // 'file' for a recording that no row of the table named: it comes along as a loose file,
    // and then nothing of the table (id, link) may be attached to it.
    expect(['strava', 'file'], where).toContain(rec.sources[index]);
    if (rec.sources[index] === 'file') {
      expect(activity.sourceId, where).toBeUndefined();
      expect(pointCount(activity), where).toBeGreaterThan(0);
    }
    expect(activity.detail, where).toBe('full');
    expect(Array.isArray(activity.segments), where).toBe(true);
    if (activity.sourceId === undefined) {
      expect(activity.externalUrl, where).toBeUndefined();
    } else {
      expect(activity.sourceId, where).toMatch(/^[0-9]{1,32}$/);
      expect(activity.externalUrl, where).toBe(
        `https://www.strava.com/activities/${activity.sourceId}`,
      );
    }
    if (activity.name !== undefined) {
      expect(activity.name.length, where).toBeGreaterThan(0);
      expect(activity.name.length, where).toBeLessThanOrEqual(200);
      expect(CONTROL.test(activity.name), where).toBe(false);
    }
    if (activity.sport !== undefined) expect(ALL_SPORTS, where).toContain(activity.sport);
    // Not checked for being a sensible year: a damaged recording may claim any date, and what a
    // recording says about its own start is passed on as it is.
    if (activity.startTime !== undefined) {
      expect(Number.isFinite(activity.startTime), where).toBe(true);
    }
    for (const value of [activity.distanceM, activity.durationS]) {
      if (value === undefined) continue;
      expect(Number.isFinite(value), where).toBe(true);
      expect(value, where).toBeGreaterThan(0);
    }
    for (const segment of activity.segments) {
      expect(segment.lng.length, where).toBe(segment.lat.length);
      if (segment.time !== undefined) expect(segment.time.length, where).toBe(segment.lat.length);
      for (let i = 0; i < segment.lat.length; i++) {
        expect(Number.isFinite(segment.lat[i]) && Number.isFinite(segment.lng[i]), where).toBe(
          true,
        );
      }
    }
  }
  for (const [index, skip] of rec.skips.entries()) {
    const where = `${what}, skip ${index}`;
    expect(skip.name.length, where).toBeGreaterThan(0);
    expect(skip.name.length, where).toBeLessThanOrEqual(200);
    expect(CONTROL.test(skip.name), where).toBe(false);
    expect(skip.reason.length, where).toBeGreaterThan(0);
    expect(skip.reason.length, where).toBeLessThanOrEqual(400);
    expect(CONTROL.test(skip.reason), where).toBe(false);
  }
  let last = 0;
  for (const progress of rec.progress) {
    expect(progress.label, what).toBe('Reading Strava export');
    expect(progress.done, what).toBeGreaterThanOrEqual(last);
    expect(progress.done, what).toBeLessThanOrEqual(progress.total);
    last = progress.done;
  }
}

// ---------------------------------------------------------------------------------------------
// The CSV reader against an independent, slow and obvious one
// ---------------------------------------------------------------------------------------------

/**
 * A second CSV reader, written the plain way: one character at a time through four states. Slow,
 * but easy to check by eye, and it shares no code with the real one. The leniencies are the ones
 * the real reader documents (quotes only count at the start of a field; text after a closing
 * quote belongs to the field; an unclosed quote runs to the end; empty lines are dropped).
 */
function referenceCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let state: 'fieldStart' | 'plain' | 'quoted' = 'fieldStart';
  /** True once anything of the current record has been read (even just a comma or a quote). */
  let recordOpen = false;
  const endField = (): void => {
    row.push(field);
    field = '';
    state = 'fieldStart';
  };
  const endRecord = (): void => {
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
    recordOpen = false;
  };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text.charAt(i);
    recordOpen = true;
    if (state === 'quoted') {
      if (c !== '"') field += c;
      else if (text.charAt(i + 1) === '"') {
        field += '"';
        i += 1;
      } else state = 'plain';
    } else if (c === ',') {
      endField();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text.charAt(i + 1) === '\n') i += 1;
      endRecord();
    } else if (c === '"' && state === 'fieldStart') {
      state = 'quoted';
    } else {
      field += c;
      state = 'plain';
    }
  }
  if (recordOpen) endRecord();
  return rows;
}

describe('parseCsv, compared with a plain character-by-character reader', () => {
  it('agrees on the documented examples (the comparison itself is sound)', () => {
    for (const text of [
      '',
      'a,b\r\nc,d',
      '﻿a,"b ""x"", y\n z",c\n\n,\n',
      '"never closed\na,b',
      'x"y,"q"tail,"",\r\r\n"',
      ',',
      '"',
    ]) {
      expect(parseCsv(text), JSON.stringify(text)).toEqual(referenceCsv(text));
    }
  });

  it('agrees on 3000 random texts made of the characters that matter to CSV', () => {
    const rand = seeded(20261205);
    const alphabet = ['"', '"', ',', ',', '\n', '\r', '\r\n', 'a', 'b', ' ', '""', '﻿', '😀', ''];
    for (let variant = 0; variant < 3000; variant++) {
      const length = Math.floor(rand() * 40);
      let text = '';
      for (let i = 0; i < length; i++) text += pick(alphabet, rand);
      expect(parseCsv(text), `variant ${variant}: ${JSON.stringify(text)}`).toEqual(
        referenceCsv(text),
      );
    }
  });

  it('agrees on 400 damaged copies of a realistic table', () => {
    const rand = seeded(7);
    const table = csvText(
      [
        HEADER,
        cells({
          id: '11',
          date: 'Jan 5, 2025, 6:30:00 PM',
          name: 'A "quoted", name',
          file: 'activities/11.gpx',
        }),
        cells({
          id: '12',
          name: 'Two\r\nlines',
          description: 'x, "y"\n\nz',
          file: 'activities/12.fit.gz',
        }),
        cells({ id: '13', name: '', file: '#error#' }),
      ],
      '\r\n',
    );
    for (let variant = 0; variant < 400; variant++) {
      const text = damage(table, rand, CSV_SHRAPNEL);
      expect(parseCsv(text), `variant ${variant}: ${JSON.stringify(text)}`).toEqual(
        referenceCsv(text),
      );
    }
  });

  it('never loses or invents a character: rows written out again parse to the same rows', () => {
    const rand = seeded(99);
    const alphabet = ['"', ',', '\n', '\r', 'a', ' ', '', 'é', '😀', '\t'];
    for (let variant = 0; variant < 500; variant++) {
      const rows: string[][] = [];
      const rowCount = 1 + Math.floor(rand() * 5);
      for (let r = 0; r < rowCount; r++) {
        const row: string[] = [];
        const cellCount = 2 + Math.floor(rand() * 5);
        for (let c = 0; c < cellCount; c++) {
          let value = '';
          const length = Math.floor(rand() * 6);
          for (let i = 0; i < length; i++) value += pick(alphabet, rand);
          row.push(value);
        }
        rows.push(row);
      }
      expect(parseCsv(csvText(rows, pick(['\n', '\r\n'], rand))), `variant ${variant}`).toEqual(
        rows,
      );
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Damaging text
// ---------------------------------------------------------------------------------------------

/** Pieces that mean something to a CSV reader or to this importer, for inserting anywhere. */
const CSV_SHRAPNEL = [
  '"',
  '""',
  ',',
  ',,,,,,,,',
  '\n',
  '\r',
  '\r\n',
  ' ',
  '﻿',
  '\u0000',
  '\u001b[31m',
  '😀',
  'activities/',
  'activities/1001.gpx',
  '.gpx',
  '.gz',
  '#error#',
  '\\',
  '/',
  '../',
  'routes/1.gpx',
  'media/1.gpx',
  'Activity ID',
  'Filename',
  'Distance',
  '1e308',
  '-1',
  '99999999999999999999999999999999999',
  '‮',
  ';',
  '\t',
];

/** The same for XML recordings. */
const XML_SHRAPNEL = [
  '<',
  '>',
  '</',
  '/>',
  '&',
  '&amp;',
  '&#x110000;',
  '&#99999999999;',
  '<![CDATA[',
  ']]>',
  '<!--',
  '-->',
  '<?',
  '?>',
  '"',
  "'",
  '=',
  'lat="',
  'lon="91e999"',
  'NaN',
  'Infinity',
  '-0',
  '1e999',
  '<trkpt',
  '<trkpt lat="1" lon="2"/>',
  '</trkseg>',
  '<trkseg>',
  '<time>',
  '<time>9999-99-99T99:99:99Z</time>',
  '<Trackpoint>',
  '</Position>',
  '<Activity Sport="',
  '\u0000',
  '﻿',
  ' '.repeat(50),
  '<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa">]>',
];

/** Applies one to four random edits: cut, insert, repeat, truncate, overwrite or move a piece. */
function damage(text: string, rand: () => number, shrapnel: readonly string[]): string {
  let out = text;
  const edits = 1 + Math.floor(rand() * 4);
  for (let edit = 0; edit < edits; edit++) {
    const at = Math.floor(rand() * (out.length + 1));
    // Mostly short stretches, now and then a long one.
    const length = Math.floor(rand() * rand() * rand() * 400);
    switch (Math.floor(rand() * 6)) {
      case 0:
        out = out.slice(0, at) + out.slice(at + length);
        break;
      case 1:
        out = out.slice(0, at) + pick(shrapnel, rand) + out.slice(at);
        break;
      case 2:
        out = out.slice(0, at) + out.slice(at, at + length) + out.slice(at);
        break;
      case 3:
        // Cut off, as by an interrupted download; rarer than the other edits.
        if (rand() < 0.3) out = out.slice(0, at);
        break;
      case 4:
        out = out.slice(0, at) + pick(shrapnel, rand) + out.slice(at + 1);
        break;
      default: {
        const from = Math.floor(rand() * (out.length + 1));
        const piece = out.slice(from, from + length);
        out = out.slice(0, at) + piece + out.slice(at);
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Fuzzing the table
// ---------------------------------------------------------------------------------------------

/** Recordings whose first latitude says which file they are: file k starts at 10 + k degrees. */
const MARKED_FILES: Files = {
  'activities/9001.gpx': gpx('2025-01-01T07:00:00Z', 5, 11),
  'activities/9002.gpx.gz': gzipSync(strToU8(gpx('2025-01-02T07:00:00Z', 6, 12))),
  'activities/9003.tcx.gz': gzipSync(strToU8(tcx('2025-01-03T07:00:00Z', 7, 13))),
  'activities/9004.fit.gz': gzipSync(fit('2025-01-04T07:00:00Z', 8, { lat0: 14 })),
  'activities/9005.fit': fit('2025-01-05T07:00:00Z', 9, { lat0: 15 }),
  'activities/9006.fit.gz': gzipSync(fit('2025-01-06T07:00:00Z', 20, { positions: false })),
  'routes/1.gpx': gpx(undefined, 30, 70),
  'media/1.gpx': gpx('2025-01-01T07:00:00Z', 30, 71),
  'profile.csv': 'Athlete ID\n42\n',
};

/** Which marked file an id belongs to in MARKED_TABLE (ids are deliberately not the file names). */
const MARKED_LAT_BY_ID: Readonly<Record<string, number>> = {
  '501': 11,
  '502': 12,
  '503': 13,
  '504': 14,
  '505': 15,
};

const MARKED_ROWS: Row[] = [
  {
    id: '501',
    date: 'Jan 1, 2025, 9:30:00 PM',
    name: 'Plain, "quoted"',
    type: 'Run',
    file: 'activities/9001.gpx',
    moving: '1800.0',
    distance: '5012.3',
  },
  {
    id: '502',
    date: 'Jan 2, 2025, 9:30:00 PM',
    name: 'Two\nlines',
    type: 'Trail Run',
    description: 'a, b\r\n"c"',
    file: 'activities/9002.gpx.gz',
  },
  {
    id: '503',
    date: 'Jan 3, 2025, 9:30:00 PM',
    name: 'TCX 🏃',
    type: 'Walk',
    file: 'activities/9003.tcx.gz',
  },
  {
    id: '504',
    date: 'Jan 4, 2025, 9:30:00 PM',
    name: 'FIT',
    type: 'Hike',
    file: 'activities/9004.fit.gz',
  },
  {
    id: '505',
    date: 'Jan 5, 2025, 9:30:00 PM',
    name: 'Plain FIT',
    type: 'Ride',
    file: 'activities/9005.fit',
  },
  {
    id: '506',
    date: 'Jan 6, 2025, 9:30:00 PM',
    name: 'Treadmill',
    type: 'Run',
    file: 'activities/9006.fit.gz',
  },
  { id: '507', date: 'Jan 7, 2025, 7:00:00 AM', name: 'Yoga', type: 'Yoga', file: '' },
  { id: '508', date: 'Jan 8, 2025, 7:00:00 AM', name: 'Export bug', type: 'Run', file: '#error#' },
  {
    id: '509',
    date: 'Jan 9, 2025, 7:00:00 AM',
    name: 'Lost',
    type: 'Run',
    file: 'activities/404.fit.gz',
  },
  {
    id: '12345678901234567890123',
    date: 'Jan 10, 2025, 12:00:00 AM',
    name: 'From the future',
    type: 'Run',
    file: '',
  },
];

const MARKED_TABLE = englishCsv(...MARKED_ROWS);

/**
 * The titles an account set to German gets. Nothing in them is recognised, so the columns are
 * found the other way: the first four by position, the file column by what is in it.
 */
const GERMAN_HEADER = [
  'Aktivitäts-ID',
  'Aktivitätsdatum',
  'Name der Aktivität',
  'Aktivitätsart',
  'Beschreibung der Aktivität',
  'Verstrichene Zeit',
  'Distanz',
  'Dateiname',
  'Verstrichene Zeit',
  'Bewegungszeit',
  'Distanz',
];

const MARKED_HEADERS = [
  ['English titles', HEADER],
  ['German titles', GERMAN_HEADER],
] as const;

describe('importStravaExport: a table damaged in hundreds of ways', () => {
  it('reads the undamaged table as expected (the baseline of the fuzzing below)', async () => {
    const rec = await run({ 'activities.csv': MARKED_TABLE, ...MARKED_FILES });
    expectSaneOutput(rec, 'baseline');
    expect(rec.skips).toEqual([
      { name: 'Lost', reason: 'activities/404.fit.gz: Not found in the export' },
    ]);
    expect(rec.activities.map((a) => [a.sourceId, pointCount(a), firstLat(a)])).toEqual([
      ['501', 5, 11],
      ['502', 6, 12],
      ['503', 7, 13],
      ['504', 8, expect.closeTo(14, 4)],
      ['505', 9, expect.closeTo(15, 4)],
      ['506', 0, undefined],
      ['507', 0, undefined],
      ['508', 0, undefined],
      ['12345678901234567890123', 0, undefined],
    ]);
    // The table says 9:30 PM for the first six; where a recording has a clock, it is believed.
    expect(rec.activities.map((a) => new Date(a.startTime ?? NaN).toISOString())).toEqual([
      '2025-01-01T07:00:00.000Z',
      '2025-01-02T07:00:00.000Z',
      '2025-01-03T07:00:00.000Z',
      '2025-01-04T07:00:00.000Z',
      '2025-01-05T07:00:00.000Z',
      '2025-01-06T21:30:00.000Z',
      '2025-01-07T07:00:00.000Z',
      '2025-01-08T07:00:00.000Z',
      '2025-01-10T00:00:00.000Z',
    ]);
  });

  it('never throws, never reads outside activities/, and never hands on nonsense (700 variants)', async () => {
    const rand = seeded(424242);
    const digits = /[0-9]+/g;
    // The yardstick for what a variant may cost: the undamaged table, read right after it.
    const intact = await archive({ 'activities.csv': MARKED_TABLE, ...MARKED_FILES });
    let damagedMs = 0;
    let intactMs = 0;
    let dearest = { ms: 0, what: '' };
    for (let variant = 0; variant < 700; variant++) {
      const [language, header] = MARKED_HEADERS[variant % 2] ?? MARKED_HEADERS[0];
      const table = csvText([header, ...MARKED_ROWS.map(cells)]);
      const text = damage(table, rand, CSV_SHRAPNEL);
      const what = `${language}, variant ${variant}: ${JSON.stringify(text).slice(0, 300)}`;
      const { zip, opened } = watched(await archive({ 'activities.csv': text, ...MARKED_FILES }));
      const rec = recorder();
      const before = cpuMs();
      await importStravaExport(zip, rec.sink);
      const between = cpuMs();
      await importStravaExport(intact, recorder().sink);
      intactMs += cpuMs() - between;
      damagedMs += between - before;
      if (between - before > dearest.ms) dearest = { ms: between - before, what };

      expectSaneOutput(rec, what);
      for (const name of opened) {
        expect(name === 'activities.csv' || name.startsWith('activities/'), what).toBe(true);
      }
      // An id is copied from the table, digit for digit: never computed, rounded or made up.
      const idsInTable = new Set(text.match(digits) ?? []);
      for (const activity of rec.activities) {
        if (activity.sourceId !== undefined) {
          expect(idsInTable.has(activity.sourceId), `${what}: id ${activity.sourceId}`).toBe(true);
        }
        // A route comes from a file of activities/, never from routes/ (70°) or media/ (71°).
        const lat = firstLat(activity);
        if (lat !== undefined) expect(lat, what).toBeLessThan(20);
      }
    }
    // No damage makes the table expensive to read: all variants together cost no more than ten
    // times the undamaged table read as often, and no single one more than all 700 readings of
    // the undamaged table together.
    expect(damagedMs).toBeLessThan(intactMs * 10);
    expect(dearest.ms, dearest.what).toBeLessThan(intactMs);
  }, 120_000);

  it('keeps every route with its own row when whole rows are shuffled, repeated, dropped or padded', async () => {
    const rand = seeded(31337);
    const junkRows = [
      '',
      ',,,,,,,,,,',
      'not a row at all',
      '"',
      'Activity ID,Activity Date,Activity Name,Activity Type',
      '510,"Jan 9, 2025, 7:00:00 AM",No file column',
      ',,Nameless and idless,Run',
      '😀,😀,😀,😀,😀,😀,😀,😀',
    ];
    let withRoute = 0;
    for (let variant = 0; variant < 400; variant++) {
      const [language, header] = MARKED_HEADERS[variant % 2] ?? MARKED_HEADERS[0];
      const lines = MARKED_ROWS.map((row) => csvLine(cells(row)));
      const edits = 1 + Math.floor(rand() * 5);
      for (let edit = 0; edit < edits; edit++) {
        const at = Math.floor(rand() * (lines.length + 1));
        switch (Math.floor(rand() * 5)) {
          case 0:
            lines.splice(at, 1);
            break;
          case 1:
            if (lines.length > 0) lines.splice(at, 0, pick(lines, rand));
            break;
          case 2:
            lines.splice(at, 0, pick(junkRows, rand));
            break;
          case 3: {
            const other = Math.floor(rand() * lines.length);
            const moved = lines.splice(other, 1);
            lines.splice(at, 0, ...moved);
            break;
          }
          default:
            // Trailing empty cells added, as spreadsheet programs do.
            if (lines[at] !== undefined) lines[at] += ','.repeat(Math.floor(rand() * 6));
            break;
        }
      }
      // The junk row with an unclosed quote swallows what follows it; that is what CSV says.
      const text = `${csvLine(header)}\r\n${lines.join('\r\n')}${rand() < 0.5 ? '\r\n' : ''}`;
      const what = `${language}, variant ${variant}: ${JSON.stringify(text).slice(0, 400)}`;
      const rec = await run({ 'activities.csv': text, ...MARKED_FILES });
      expectSaneOutput(rec, what);
      const markedLats = Object.values(MARKED_LAT_BY_ID);
      for (const [index, activity] of rec.activities.entries()) {
        const lat = firstLat(activity);
        if (rec.sources[index] === 'file') {
          // A recording whose row was dropped or mangled: it comes along as a loose file, with
          // its own route and nothing of any row.
          expect(
            markedLats.some((marked) => Math.abs(marked - (lat as number)) < 0.001),
            `${what}: a loose file with a route that is no recording's`,
          ).toBe(true);
          continue;
        }
        const expected = MARKED_LAT_BY_ID[activity.sourceId ?? ''];
        if (lat === undefined) {
          // No route: fine for the rows that have none, never for one whose file is there.
          expect(expected, `${what}: ${activity.sourceId} lost its route`).toBeUndefined();
        } else {
          withRoute += 1;
          expect(expected, `${what}: ${activity.sourceId} got a route`).toBeDefined();
          expect(lat, `${what}: ${activity.sourceId} got another row's route`).toBeCloseTo(
            expected as number,
            3,
          );
        }
      }
    }
    // Most variants still import most of their routes: the checks above did run.
    expect(withRoute).toBeGreaterThan(1000);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// Damaged recordings
// ---------------------------------------------------------------------------------------------

/** A table of `count` rows, row k (id 7000 + k, name "Row k") pointing at activities/k<suffix>. */
function numberedTable(count: number, suffix: string): string {
  const rows: Row[] = [];
  for (let k = 0; k < count; k++) {
    rows.push({
      id: String(7000 + k),
      name: `Row ${k}`,
      type: 'Run',
      file: `activities/${k}${suffix}`,
    });
  }
  return englishCsv(...rows);
}

let ordinaryExport: Promise<ZipArchive> | undefined;

/**
 * What importing an ordinary small export costs on this machine at this moment (processor time,
 * milliseconds): a hundred rows, each with a short GPX recording of its own. The yardstick for
 * imports of damaged members, measured anew next to each of them so that a busy or slow machine
 * moves both alike.
 */
async function ordinaryImportMs(): Promise<number> {
  ordinaryExport ??= (() => {
    const files: Files = { 'activities.csv': numberedTable(100, '.gpx') };
    for (let k = 0; k < 100; k++) {
      files[`activities/${k}.gpx`] = strToU8(gpx('2025-01-01T07:00:00Z', 30, 11));
    }
    return archive(files);
  })();
  const zip = await ordinaryExport;
  return cost(() => importStravaExport(zip, recorder().sink));
}

/**
 * Imports `members` (one per row of a numbered table) and checks that every row is accounted
 * for exactly once: handed on under its own id, or reported under its own name. The parsers
 * promise never to throw, so "Could not be imported", the wording for a caught exception, must
 * not appear either.
 */
async function importNumbered(
  members: readonly Uint8Array[],
  suffix: string,
  what: string,
): Promise<Recorder> {
  const files: Files = { 'activities.csv': numberedTable(members.length, suffix) };
  members.forEach((bytes, k) => {
    files[`activities/${k}${suffix}`] = bytes;
  });
  const zip = await archive(files);
  const rec = recorder();
  const took = await cost(() => importStravaExport(zip, rec.sink));
  // Whatever the members are, importing them must not cost more than a hundred ordinary exports
  // of a hundred recordings each (it costs about as much as one): see `ordinaryImportMs`.
  expect(took, what).toBeLessThan(100 * (await ordinaryImportMs()));
  expectSaneOutput(rec, what);

  const outcome = new Map<number, string>();
  for (const activity of rec.activities) {
    const k = Number(activity.sourceId) - 7000;
    expect(outcome.has(k), `${what}: row ${k} handed on twice`).toBe(false);
    outcome.set(k, 'activity');
    expect(activity.name, what).toBe(`Row ${k}`);
  }
  for (const skip of rec.skips) {
    const k = Number(/^Row (\d+)$/.exec(skip.name)?.[1]);
    expect(Number.isInteger(k), `${what}: skip named ${skip.name}`).toBe(true);
    expect(outcome.has(k), `${what}: row ${k} both handed on and skipped`).toBe(false);
    outcome.set(k, 'skip');
    expect(skip.reason, `${what}: row ${k}`).not.toMatch(/^Could not be imported/);
    expect(skip.reason.startsWith(`activities/${k}${suffix}: `), `${what}: ${skip.reason}`).toBe(
      true,
    );
  }
  expect(outcome.size, what).toBe(members.length);
  expect(rec.progress.at(-1), what).toEqual({
    label: 'Reading Strava export',
    done: members.length,
    total: members.length,
  });
  return rec;
}

function damageBytes(bytes: Uint8Array, rand: () => number): Uint8Array {
  let out = bytes.slice();
  const edits = 1 + Math.floor(rand() * 4);
  for (let edit = 0; edit < edits; edit++) {
    const at = Math.floor(rand() * out.length);
    switch (Math.floor(rand() * 5)) {
      case 0:
        out[at] = Math.floor(rand() * 256);
        break;
      case 1:
        out[at] = (out[at] ?? 0) ^ (1 << Math.floor(rand() * 8));
        break;
      case 2:
        // Cut off; rarer than the other edits.
        if (rand() < 0.3) out = out.slice(0, at);
        break;
      case 3: {
        // A stretch overwritten with one value (0x00 and 0xFF are what dying flash writes).
        const fill = pick([0x00, 0xff, Math.floor(rand() * 256)], rand);
        out.fill(fill, at, at + Math.floor(rand() * 24));
        break;
      }
      default: {
        // A stretch removed, so that everything behind it shifts.
        const length = Math.floor(rand() * 8);
        const shifted = new Uint8Array(out.length - Math.min(length, out.length - at));
        shifted.set(out.subarray(0, at));
        shifted.set(out.subarray(at + length), at);
        out = shifted;
        break;
      }
    }
  }
  return out;
}

describe('importStravaExport: recordings damaged in hundreds of ways', () => {
  const BATCH = 50;

  it('accounts for every row when GPX and TCX text is mangled (800 variants)', async () => {
    const rand = seeded(1001);
    const sources = [
      gpx(
        '2025-02-01T07:00:00Z',
        25,
        48.1,
        '<metadata><name>N &amp; M</name><time>2025-02-01T07:00:00Z</time></metadata>',
      ),
      tcx('2025-02-02T07:00:00Z', 25),
    ];
    for (let batch = 0; batch < 16; batch++) {
      const members: Uint8Array[] = [];
      for (let k = 0; k < BATCH; k++) {
        const text = damage(pick(sources, rand), rand, XML_SHRAPNEL);
        // Every other one gzipped, as most members of a real export are.
        members.push(k % 2 === 0 ? strToU8(text) : gzipSync(strToU8(text)));
      }
      await importNumbered(members, '.gpx', `XML batch ${batch}`);
    }
  }, 120_000);

  it('accounts for every row when FIT bytes are mangled (600 variants)', async () => {
    const rand = seeded(1002);
    const sources = [
      fit('2025-02-03T07:00:00Z', 40),
      fit('2025-02-04T07:00:00Z', 40, { positions: false }),
    ];
    for (let batch = 0; batch < 12; batch++) {
      const members: Uint8Array[] = [];
      for (let k = 0; k < BATCH; k++) {
        const bytes = damageBytes(pick(sources, rand), rand);
        members.push(k % 2 === 0 ? bytes : gzipSync(bytes));
      }
      await importNumbered(members, '.fit', `FIT batch ${batch}`);
    }
  }, 120_000);

  it('accounts for every row when the gzip wrapping itself is mangled (600 variants)', async () => {
    const rand = seeded(1003);
    const sources = [
      gzipSync(strToU8(gpx('2025-02-05T07:00:00Z', 60))),
      gzipSync(fit('2025-02-06T07:00:00Z', 60)),
      gzipSync(fit('2025-02-07T07:00:00Z', 60, { positions: false })),
      // Stored without compression: damage reaches the content itself, not just its coding.
      gzipSync(strToU8(tcx('2025-02-08T07:00:00Z', 12)), { level: 0 }),
    ];
    for (let batch = 0; batch < 12; batch++) {
      const members: Uint8Array[] = [];
      for (let k = 0; k < BATCH; k++) members.push(damageBytes(pick(sources, rand), rand));
      await importNumbered(members, '.fit.gz', `gzip batch ${batch}`);
    }
  }, 120_000);

  it('gives a prefix of the route, never something else, wherever a GPX file is cut off', async () => {
    const whole = gpx('2025-03-01T07:00:00Z', 6, 48.1);
    const lats = [48.1, 48.1001, 48.1002, 48.1003, 48.1004, 48.1005];
    const members: Uint8Array[] = [];
    for (let length = 0; length <= whole.length; length++)
      members.push(strToU8(whole.slice(0, length)));
    const rec = await importNumbered(members, '.gpx', 'GPX cut at every length');

    let previous = 0;
    for (const activity of rec.activities) {
      const length = Number(activity.sourceId) - 7000;
      const got = activity.segments.flatMap((s) => s.lat);
      expect(got, `cut at ${length}`).toEqual(lats.slice(0, got.length));
      // More of the file never means less of the route.
      expect(got.length, `cut at ${length}`).toBeGreaterThanOrEqual(previous);
      previous = got.length;
    }
    expect(previous).toBe(6);
    // Nothing before the root element is a GPX file at all; that is the only thing reported.
    for (const skip of rec.skips) {
      expect(Number(/\d+/.exec(skip.name)?.[0])).toBeLessThan(whole.indexOf('<gpx') + 5);
    }
  });

  it('gives a prefix of the route wherever a gzipped FIT file is cut off', async () => {
    const points = 40;
    const whole = gzipSync(fit('2025-03-02T07:00:00Z', points, { lat0: 30 }));
    const members: Uint8Array[] = [];
    for (let length = 0; length <= whole.length; length++) members.push(whole.slice(0, length));
    const rec = await importNumbered(members, '.fit.gz', 'FIT.gz cut at every length');

    let previous = 0;
    for (const activity of rec.activities) {
      const length = Number(activity.sourceId) - 7000;
      const got = activity.segments.flatMap((s) => s.lat);
      got.forEach((lat, i) => {
        expect(lat, `cut at ${length}, point ${i}`).toBeCloseTo(
          30 + (i * 1000) / SEMICIRCLES_PER_DEGREE,
          6,
        );
      });
      expect(got.length, `cut at ${length}`).toBeGreaterThanOrEqual(previous);
      previous = got.length;
      // The start time is that of the recording, however little of it is left.
      if (got.length > 0) expect(activity.startTime).toBe(Date.parse('2025-03-02T07:00:00Z'));
    }
    expect(previous).toBe(points);
  });

  it('recognises an indoor recording whatever its gzipped size, around the 64 KiB that is looked at', async () => {
    // Stored (level 0), so the gzipped size follows the number of records and can be steered to
    // straddle the amount that is unpacked to see what kind of file this is.
    const members: Uint8Array[] = [];
    const sizes: number[] = [];
    for (let records = 5028; records <= 5048; records++) {
      const member = gzipSync(fit('2025-03-03T07:00:00Z', records, { positions: false }), {
        level: 0,
      });
      members.push(member);
      sizes.push(member.length);
    }
    expect(Math.min(...sizes)).toBeLessThan(64 * 1024);
    expect(Math.max(...sizes)).toBeGreaterThan(64 * 1024);
    const rec = await importNumbered(members, '.fit.gz', 'indoor FIT around 64 KiB');
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map(pointCount)).toEqual(members.map(() => 0));
  });

  it('recognises an indoor recording behind a gzip header longer than what is looked at', async () => {
    // A gzip file may carry the original file name in its header, of any length. With 70 000
    // characters of it in front, the first 64 KiB contain none of the recording.
    const plain = gzipSync(fit('2025-03-04T07:00:00Z', 50, { positions: false }));
    const name = new Uint8Array(70_001).fill(0x61);
    name[70_000] = 0; // the name ends with a zero byte
    const withName = new Uint8Array(plain.length + name.length);
    withName.set(plain.subarray(0, 10));
    withName[3] = (withName[3] ?? 0) | 0x08; // the flag that says "a file name follows"
    withName.set(name, 10);
    withName.set(plain.subarray(10), 10 + name.length);

    const rec = await importNumbered([withName, plain], '.fit.gz', 'long gzip header');
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map(pointCount)).toEqual([0, 0]);
  });

  it('does not take a large gzipped file for a recording because its beginning says little', async () => {
    // Neither is a recording: text that is not XML, stored and compressed. Both are larger than
    // what is looked at, and both must be reported, not counted as runs without a route.
    const prose = strToU8('It was a dark and stormy night. '.repeat(40_000));
    const noise = new Uint8Array(200_000);
    const rand = seeded(64);
    for (let i = 0; i < noise.length; i++) noise[i] = 0x20 + Math.floor(rand() * 0x5f);
    const rec = await importNumbered(
      [
        gzipSync(prose, { level: 0 }),
        gzipSync(prose),
        gzipSync(noise, { level: 0 }),
        gzipSync(noise),
      ],
      '.fit.gz',
      'large gzipped non-recordings',
    );
    expect(rec.activities).toEqual([]);
    expect(rec.skips.map((s) => s.reason.replace(/^[^:]+: /, ''))).toEqual(
      Array(4).fill('Not a GPX, TCX or FIT file'),
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Damaged archives
// ---------------------------------------------------------------------------------------------

/** Where the index (central directory) of a ZIP made by `zipBytes` starts. */
function directoryStart(zip: Uint8Array): number {
  // The end record is the last 22 bytes (no comment); its bytes 16-19 hold the offset.
  return new DataView(zip.buffer, zip.byteOffset, zip.byteLength).getUint32(zip.length - 6, true);
}

describe('importStravaExport: damaged archives', () => {
  const rows: Row[] = [];
  const files: Files = {};
  for (let k = 0; k < 12; k++) {
    const kind = k % 3;
    const file = `activities/${k}${['.gpx', '.fit.gz', '.tcx.gz'][kind]}`;
    rows.push({ id: String(7000 + k), name: `Row ${k}`, type: 'Run', file });
    files[file] =
      kind === 0
        ? gpx('2025-04-01T07:00:00Z', 30)
        : kind === 1
          ? gzipSync(fit('2025-04-02T07:00:00Z', 30))
          : gzipSync(strToU8(tcx('2025-04-03T07:00:00Z', 30)));
  }
  const allFiles: Files = { 'activities.csv': englishCsv(...rows), ...files };

  it('never throws when bytes of the members are overwritten (400 variants, index intact)', async () => {
    const rand = seeded(2001);
    for (const level of [0, 6] as const) {
      const pristine = zipBytes(allFiles, level);
      const dataEnd = directoryStart(pristine);
      for (let variant = 0; variant < 200; variant++) {
        const bytes = pristine.slice();
        const hits = 1 + Math.floor(rand() * 6);
        for (let hit = 0; hit < hits; hit++) {
          const at = Math.floor(rand() * dataEnd);
          if (rand() < 0.5) bytes[at] = Math.floor(rand() * 256);
          else bytes.fill(0, at, Math.min(dataEnd, at + Math.floor(rand() * 200)));
        }
        const what = `level ${level}, variant ${variant}`;
        const zip = await openZip(new Blob([bytes]));
        expect(isStravaExport(zip), what).toBe(true);
        const rec = recorder();
        await importStravaExport(zip, rec.sink);
        expectSaneOutput(rec, what);
        // Something is always said: runs handed on, or a reason why not.
        expect(rec.activities.length + rec.skips.length, what).toBeGreaterThan(0);
      }
    }
  }, 120_000);

  it('never throws when the index of the archive is damaged too (400 variants)', async () => {
    const rand = seeded(2002);
    const pristine = zipBytes(allFiles);
    const dataEnd = directoryStart(pristine);
    let opened = 0;
    for (let variant = 0; variant < 400; variant++) {
      const bytes = pristine.slice();
      const hits = 1 + Math.floor(rand() * 3);
      for (let hit = 0; hit < hits; hit++) {
        const at = dataEnd + Math.floor(rand() * (bytes.length - dataEnd));
        bytes[at] =
          rand() < 0.5
            ? Math.floor(rand() * 256)
            : (bytes[at] ?? 0) ^ (1 << Math.floor(rand() * 8));
      }
      let zip: ZipArchive;
      try {
        zip = await openZip(new Blob([bytes]));
      } catch {
        continue; // an index too damaged to open is the ZIP reader's business, not ours
      }
      opened += 1;
      const what = `variant ${variant}`;
      const rec = recorder();
      if (isStravaExport(zip)) await importStravaExport(zip, rec.sink);
      expectSaneOutput(rec, what);
    }
    // The test is only worth something if most damaged archives still open.
    expect(opened).toBeGreaterThan(200);
  }, 120_000);

  it('reports each row once when a stretch of the archive is blank (a bad sector)', async () => {
    const pristine = zipBytes(allFiles, 0);
    const dataEnd = directoryStart(pristine);
    // The table is the first member and is left alone; what is blanked lies behind it and spans
    // several recordings, the headers in front of them included.
    const tableEnd = 30 + 'activities.csv'.length + strToU8(englishCsv(...rows)).length;
    const blankFrom = tableEnd + 200;
    const blankTo = Math.min(dataEnd, blankFrom + 4000);
    expect(blankTo - blankFrom).toBeGreaterThan(3000);
    const bytes = pristine.slice();
    bytes.fill(0, blankFrom, blankTo);

    const zip = await openZip(new Blob([bytes]));
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    expectSaneOutput(rec, 'blank stretch');
    expect(rec.activities.length + rec.skips.length).toBe(12);
    expect(new Set(rec.activities.map((a) => a.sourceId)).size).toBe(rec.activities.length);
    expect(rec.skips.length).toBeGreaterThan(0);
    for (const skip of rec.skips) expect(skip.name).toMatch(/^Row \d+$/);
    expect(rec.progress.at(-1)).toEqual({ label: 'Reading Strava export', done: 12, total: 12 });
  });

  it('copes with member names that are hostile in themselves', async () => {
    const table = englishCsv(
      { id: '1', name: 'Fine', type: 'Run', file: 'activities/1.gpx' },
      { id: '2', name: 'Climbs out', type: 'Run', file: 'activities/../routes/1.gpx' },
      { id: '3', name: 'Absolute', type: 'Run', file: '/etc/passwd' },
      { id: '4', name: 'Elsewhere', type: 'Run', file: '../activities/1.gpx' },
      { id: '5', name: 'Planned', type: 'Run', file: 'routes/1.gpx' },
      { id: '6', name: 'Photo', type: 'Run', file: 'media/1.gpx' },
      { id: '7', name: 'The table', type: 'Run', file: 'activities.csv' },
      { id: '8', name: 'A folder', type: 'Run', file: 'activities/' },
      { id: '9', name: 'Dotted', type: 'Run', file: 'activities/./1.gpx' },
      { id: '10', name: 'Backslashed', type: 'Run', file: '.\\activities\\\\1.gpx' },
    );
    const { zip, opened } = watched(
      await archive({
        'activities.csv': table,
        'activities/1.gpx': gpx('2025-05-01T07:00:00Z', 4, 11),
        'activities/../routes/1.gpx': gpx(undefined, 4, 70),
        'routes/1.gpx': gpx(undefined, 4, 70),
        'media/1.gpx': gpx(undefined, 4, 71),
        '../activities/1.gpx': gpx(undefined, 4, 72),
        '/etc/passwd': gpx(undefined, 4, 73),
      }),
    );
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    expectSaneOutput(rec, 'hostile names');
    expect(rec.activities.map((a) => [a.sourceId, firstLat(a)])).toEqual([
      ['1', 11],
      ['9', 11],
      ['10', 11],
    ]);
    expect(rec.skips.map((s) => s.name)).toEqual([
      'Climbs out',
      'Absolute',
      'Elsewhere',
      'Planned',
      'Photo',
      'The table',
      'A folder',
    ]);
    for (const skip of rec.skips) expect(skip.reason).toMatch(/: Not found in the export$/);
    expect(new Set(opened)).toEqual(new Set(['activities.csv', 'activities/1.gpx']));
  });

  it('keeps what it shows short and on one line, however the archive names things', async () => {
    const longFolder = `${'evil\n\u0000\u001b[2J'.repeat(40)}${'x'.repeat(60_000)}`;
    const zip = await archive({
      [`${longFolder}/activities.csv`]: 'nothing,useful\n1,2\n',
      [`${longFolder}/activities/1.gpx`]: gpx('2025-05-01T07:00:00Z'),
    });
    expect(isStravaExport(zip)).toBe(true);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    // The table is of no use; the recording next to it is imported as a loose file.
    expect(rec.sources).toEqual(['file']);
    expect(rec.skips).toHaveLength(1);
    expectSaneOutput(rec, 'long folder name');
    // Still recognisable as being about the table.
    expect(rec.skips[0]?.name).toMatch(/activities\.csv$/);
  });
});

// ---------------------------------------------------------------------------------------------
// Which file belongs to which row
// ---------------------------------------------------------------------------------------------

describe('importStravaExport: the right route for the right row', () => {
  it('joins on the Filename column, not on numbers that happen to match', async () => {
    // File names of a real export are upload numbers, not activity ids, and one row's file can
    // carry the number that is another row's id.
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1001', name: 'A', type: 'Run', file: 'activities/1002.gpx' },
        { id: '1002', name: 'B', type: 'Run', file: 'activities/1001.gpx' },
        { id: '1003', name: 'C', type: 'Run', file: 'activities/1002.gpx.gz' },
        { id: '1004', name: 'D', type: 'Run', file: 'activities/1003.gpx' },
      ),
      'activities/1001.gpx': gpx('2025-01-01T07:00:00Z', 4, 11),
      'activities/1002.gpx': gpx('2025-01-02T07:00:00Z', 4, 12),
      'activities/1002.gpx.gz': gzipSync(strToU8(gpx('2025-01-03T07:00:00Z', 4, 13))),
      'activities/1004.gpx': gpx('2025-01-04T07:00:00Z', 4, 14),
    });
    expect(rec.activities.map((a) => [a.sourceId, firstLat(a)])).toEqual([
      ['1001', 12],
      ['1002', 11],
      ['1003', 13],
      [undefined, 14],
    ]);
    expect(rec.sources.at(-1)).toBe('file');
    // Row D names a file that is not there. The file that carries D's id belongs to no row and
    // must not be handed to D on the strength of its name: it is imported as a loose file, with
    // no id at all.
    expect(rec.skips).toEqual([
      { name: 'D', reason: 'activities/1003.gpx: Not found in the export' },
    ]);
  });

  it('takes the member that is named exactly before any that is merely similar', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'upper', file: 'activities/A.gpx' },
        { id: '2', name: 'lower', file: 'activities/a.gpx' },
        { id: '3', name: 'lower gz', file: 'activities/a.gpx.gz' },
        { id: '4', name: 'other case', file: 'activities/B.gpx' },
        { id: '5', name: 'other case and suffix', file: 'ACTIVITIES/B.GPX.GZ' },
        { id: '6', name: 'suffix only', file: 'activities/c.fit.gz' },
        { id: '7', name: 'suffix the other way', file: 'activities/d.fit' },
      ),
      'activities/a.gpx.gz': gzipSync(strToU8(gpx('2025-01-03T07:00:00Z', 4, 23))),
      'activities/a.gpx': gpx('2025-01-02T07:00:00Z', 4, 22),
      'activities/A.gpx': gpx('2025-01-01T07:00:00Z', 4, 21),
      'activities/b.GPX': gpx('2025-01-04T07:00:00Z', 4, 24),
      'activities/c.fit': fit('2025-01-05T07:00:00Z', 4, { lat0: 25 }),
      'activities/d.fit.gz': gzipSync(fit('2025-01-06T07:00:00Z', 4, { lat0: 26 })),
    });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, Math.round(firstLat(a) ?? 0)])).toEqual([
      ['1', 21],
      ['2', 22],
      ['3', 23],
      ['4', 24],
      ['5', 24],
      ['6', 25],
      ['7', 26],
    ]);
  });

  it('reads an export whose one surrounding folder is itself called "activities"', async () => {
    const zip = await archive({
      'activities/activities.csv': englishCsv(
        { id: '1', name: 'Inner', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Not a recording', type: 'Run', file: 'activities.csv' },
      ),
      'activities/activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 11),
      'activities/routes/1.gpx': gpx(undefined, 4, 70),
      '__MACOSX/activities/._activities.csv': 'Mac clutter',
      '__MACOSX/activities/activities/._1.gpx': 'Mac clutter',
    });
    expect(isStravaExport(zip)).toBe(true);
    const { zip: observed, opened } = watched(zip);
    const rec = recorder();
    await importStravaExport(observed, rec.sink);
    expect(rec.activities.map((a) => [a.sourceId, firstLat(a)])).toEqual([['1', 11]]);
    expect(rec.skips).toEqual([
      { name: 'Not a recording', reason: 'activities.csv: Not found in the export' },
    ]);
    expect(opened).toEqual(['activities/activities.csv', 'activities/activities/1.gpx']);
  });

  it('never borrows a file from another export in the same archive', async () => {
    const table = englishCsv(
      { id: '1', name: 'Mine', type: 'Run', file: 'activities/1.gpx' },
      { id: '2', name: 'Not mine', type: 'Run', file: 'activities/2.gpx' },
    );
    for (const [what, files] of [
      [
        'two folders',
        {
          'first/activities.csv': table,
          'first/activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 11),
          'second/activities.csv': table,
          'second/activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 31),
          'second/activities/2.gpx': gpx('2025-01-02T07:00:00Z', 4, 32),
        },
      ],
      [
        'top level and a backup copy',
        {
          'activities.csv': table,
          'activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 11),
          'backup/activities.csv': table,
          'backup/activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 31),
          'backup/activities/2.gpx': gpx('2025-01-02T07:00:00Z', 4, 32),
          'activities/backup/activities/2.gpx': gpx('2025-01-02T07:00:00Z', 4, 33),
        },
      ],
    ] as const) {
      const rec = await run(files);
      expect(
        rec.activities.map((a) => [a.sourceId, firstLat(a)]),
        what,
      ).toEqual([['1', 11]]);
      expect(rec.skips, what).toEqual([
        { name: 'Not mine', reason: 'activities/2.gpx: Not found in the export' },
      ]);
    }
  });

  it('gives two rows that name the same file the same route, each under its own id', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', name: 'Original', type: 'Run', file: 'activities/1.gpx' },
        { id: '2', name: 'Copy', type: 'Walk', file: 'activities/1.gpx' },
      ),
      'activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 11),
    });
    expect(rec.activities.map((a) => [a.sourceId, a.name, a.sport, firstLat(a)])).toEqual([
      ['1', 'Original', 'run', 11],
      ['2', 'Copy', 'walk', 11],
    ]);
    // Two activities must not share their arrays: the engine cleans tracks in place.
    expect(rec.activities[0]?.segments).not.toBe(rec.activities[1]?.segments);
  });
});

// ---------------------------------------------------------------------------------------------
// Tables that went through other programs
// ---------------------------------------------------------------------------------------------

describe('importStravaExport: tables that people opened and saved again', () => {
  const FILES: Files = {
    'activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 11),
    'activities/2.fit.gz': gzipSync(fit('2025-01-02T07:00:00Z', 4, { lat0: 12 })),
  };

  it('imports the routes, without ids, when a spreadsheet turned the ids into rounded numbers', async () => {
    // What Excel makes of long numbers: 1.23457E+15. Such an id names no activity any more, and
    // a wrong id would be worse than none (it could overwrite another run).
    const table =
      '\ufeff' +
      csvText(
        [
          [...HEADER, '', ''],
          [
            ...cells({
              id: '1.23457E+15',
              date: '1/1/2025 7:00',
              name: 'Rounded',
              type: 'Run',
              file: 'activities/1.gpx',
            }),
            '',
            '',
          ],
          [
            ...cells({
              id: '1234567890123460000.0',
              date: '1/2/2025 7:00',
              name: 'Floated',
              type: 'Run',
              file: 'activities/2.fit.gz',
            }),
            '',
            '',
          ],
          [
            ...cells({
              id: '1.23457E+15',
              date: '1/3/2025 7:00',
              name: 'No file either',
              type: 'Yoga',
              file: '',
            }),
            '',
            '',
          ],
        ],
        '\r\n',
      );
    const rec = await run({ 'activities.csv': table, ...FILES });
    expect(rec.skips).toEqual([]);
    expect(
      rec.activities.map((a) => [a.sourceId, a.externalUrl, a.name, Math.round(firstLat(a) ?? 0)]),
    ).toEqual([
      [undefined, undefined, 'Rounded', 11],
      [undefined, undefined, 'Floated', 12],
    ]);
    // "1/1/2025" could be January 1 or 1 January elsewhere: the recordings' own times are used.
    expect(rec.activities.map((a) => a.startTime)).toEqual([
      Date.parse('2025-01-01T07:00:00Z'),
      Date.parse('2025-01-02T07:00:00Z'),
    ]);
  });

  it('reads a table saved as UTF-16 (PowerShell) or with old Mac line breaks', async () => {
    const table = englishCsv(
      { id: '1', name: 'Größe 😀', type: 'Run', file: 'activities/1.gpx' },
      { id: '2', name: 'Zwei', type: 'Run', file: 'activities/2.fit.gz' },
    );
    const utf16 = new Uint8Array(2 + table.length * 2);
    utf16.set([0xff, 0xfe]);
    for (let i = 0; i < table.length; i++) {
      const unit = table.charCodeAt(i);
      utf16[2 + i * 2] = unit & 0xff;
      utf16[3 + i * 2] = unit >> 8;
    }
    for (const [what, bytes] of [
      ['UTF-16', utf16],
      ['old Mac line breaks', strToU8(table.replace(/\n/g, '\r'))],
    ] as const) {
      const rec = await run({ 'activities.csv': bytes, ...FILES });
      expect(rec.skips, what).toEqual([]);
      expect(
        rec.activities.map((a) => [a.sourceId, a.name, pointCount(a)]),
        what,
      ).toEqual([
        ['1', 'Größe 😀', 4],
        ['2', 'Zwei', 4],
      ]);
    }
  });

  it('still imports when the table is no longer valid UTF-8 (saved in a Windows code page)', async () => {
    const table = strToU8(
      englishCsv({ id: '1', name: 'Caf_ au lait', type: 'Run', file: 'activities/1.gpx' }),
    );
    table[table.indexOf(0x5f)] = 0xe9; // "é" in Windows-1252, not valid UTF-8 on its own
    const rec = await run({ 'activities.csv': table, ...FILES });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, pointCount(a)])).toEqual([
      ['1', 4],
      [undefined, 4], // the recording this table does not mention, as a loose file
    ]);
    expect(rec.activities[0]?.name).toMatch(/^Caf. au lait$/u);
  });

  it('says once that it cannot read a table saved with semicolons, and imports the recordings without it', async () => {
    const table = [HEADER, cells({ id: '1', name: 'Eins', type: 'Lauf', file: 'activities/1.gpx' })]
      .map((line) => line.join(';'))
      .join('\r\n');
    const rec = await run({ 'activities.csv': table, ...FILES });
    // (A FIT file keeps positions in its own unit, so the second comes back a hair off 12.)
    expect(
      rec.activities.map((a, i) => [rec.sources[i], a.sourceId, Math.round(firstLat(a) ?? 0)]),
    ).toEqual([
      ['file', undefined, 11],
      ['file', undefined, 12],
    ]);
    expect(rec.skips).toEqual([
      {
        name: 'activities.csv',
        reason: 'Unexpected layout: no activity ID or file name column was found',
      },
    ]);
  });

  it('loses no run and reports no phantom when the title row is missing, repeated or out of place', async () => {
    const one = csvLine(
      cells({ id: '1', name: 'One', type: 'Run', file: 'activities/1.gpx', distance: '5000' }),
    );
    const two = csvLine(
      cells({ id: '2', name: 'Two', type: 'Ride', file: 'activities/2.fit.gz', distance: '6000' }),
    );
    const titles = csvLine(HEADER);
    for (const [what, lines, rowCount, distances] of [
      // Cut off by hand: the first line is an activity, not the titles.
      ['no title row', [one, two], 2, [undefined, undefined]],
      // Sorted in a spreadsheet program together with the activities.
      ['title row in the middle', [one, titles, two], 3, [undefined, undefined]],
      ['title row at the end', [one, two, titles], 3, [undefined, undefined]],
      [
        'German title row in the middle',
        [one, csvLine(GERMAN_HEADER), two],
        3,
        [undefined, undefined],
      ],
      // Two tables pasted together.
      ['title row twice', [titles, one, titles, two], 3, [5000, 6000]],
      // A hint for Excel that some programs write in front of everything.
      ['"sep=," before the title row', ['sep=,', titles, one, two], 3, [undefined, undefined]],
    ] as const) {
      const rec = await run({ 'activities.csv': `${lines.join('\r\n')}\r\n`, ...FILES });
      // In particular no "Filename: Not found in the export" for the title row.
      expect(rec.skips, what).toEqual([]);
      expect(
        rec.activities.map((a) => [a.sourceId, a.name, a.sport, Math.round(firstLat(a) ?? 0)]),
        what,
      ).toEqual([
        ['1', 'One', 'run', 11],
        ['2', 'Two', 'ride', 12],
      ]);
      // Metres are only taken from a column that is known to hold them: one with the English
      // title, which a table without titles in its first line does not have.
      expect(
        rec.activities.map((a) => a.distanceM),
        what,
      ).toEqual(distances);
      // Every line but a leading title row counts as a row to get through.
      expect(rec.progress.at(-1), what).toEqual({
        label: 'Reading Strava export',
        done: rowCount,
        total: rowCount,
      });
    }
  });

  it('trims what surrounds ids and file names, and takes nothing else for an id', async () => {
    const lines = [
      HEADER,
      cells({ id: ' 101 ', name: 'Spaces', file: '  activities/1.gpx  ' }),
      cells({ id: '\t102\u00a0', name: 'Tab and no-break space', file: './activities//1.gpx' }),
      cells({ id: '+103', name: 'Plus', file: 'activities/1.gpx' }),
      cells({ id: '-104', name: 'Minus', file: 'activities/1.gpx' }),
      cells({ id: '１０５', name: 'Full-width digits', file: 'activities/1.gpx' }),
      cells({ id: '1 06', name: 'Space inside', file: 'activities/1.gpx' }),
      cells({ id: '0x6b', name: 'Hex', file: 'activities/1.gpx' }),
      cells({ id: '1e3', name: 'Exponent', file: 'activities/1.gpx' }),
      cells({ id: '109.0', name: 'Decimal', file: 'activities/1.gpx' }),
      cells({ id: '0110', name: 'Leading zero', file: 'activities/1.gpx' }),
      cells({ id: '9'.repeat(33), name: 'Too long to be an id', file: 'activities/1.gpx' }),
    ];
    const rec = await run({ 'activities.csv': csvText(lines), ...FILES });
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.name, a.sourceId, a.externalUrl])).toEqual([
      ['Spaces', '101', 'https://www.strava.com/activities/101'],
      ['Tab and no-break space', '102', 'https://www.strava.com/activities/102'],
      ['Plus', undefined, undefined],
      ['Minus', undefined, undefined],
      ['Full-width digits', undefined, undefined],
      ['Space inside', undefined, undefined],
      ['Hex', undefined, undefined],
      ['Exponent', undefined, undefined],
      ['Decimal', undefined, undefined],
      ['Leading zero', '0110', 'https://www.strava.com/activities/0110'],
      ['Too long to be an id', undefined, undefined],
      [undefined, undefined, undefined], // the second recording, which no row names
    ]);
    for (const activity of rec.activities) expect(pointCount(activity)).toBe(4);
  });

  it('takes distance and time from the table only when they are plain positive numbers', async () => {
    const tableWith = (moving: string, distance: string): string =>
      englishCsv({ id: '1', name: 'x', type: 'Run', file: 'activities/1.gpx', moving, distance });
    for (const [moving, distance, expectedS, expectedM] of [
      ['1800', '5000.5', 1800, 5000.5],
      [' 1800.0 ', '5e3', 1800, 5000],
      ['0', '0', undefined, undefined],
      ['-5', '-1', undefined, undefined],
      ['30:00', '5,000.5', undefined, undefined],
      ['1800 s', '5 km', undefined, undefined],
      ['NaN', 'Infinity', undefined, undefined],
      ['1e999', '1e999', undefined, undefined],
      ['0x10', '१२३', undefined, undefined],
    ] as const) {
      const rec = await run({ 'activities.csv': tableWith(moving, distance), ...FILES });
      const what = `${moving} / ${distance}`;
      expect(rec.activities[0]?.durationS, what).toBe(expectedS);
      expect(rec.activities[0]?.distanceM, what).toBe(expectedM);
    }
  });

  it('uses the Activity Date as UTC for rows whose recording has no clock, whatever the computer', async () => {
    const previous = process.env.TZ;
    try {
      for (const zone of ['Pacific/Kiritimati', 'America/Los_Angeles', 'UTC']) {
        process.env.TZ = zone;
        const rec = await run({
          'activities.csv': englishCsv(
            {
              id: '1',
              date: 'Mar 30, 2025, 1:30:00 AM',
              name: 'Timeless',
              file: 'activities/1.gpx',
            },
            { id: '2', date: 'Dec 31, 2024, 11:59:59 PM', name: 'By hand', file: '' },
            {
              id: '3',
              date: '30.03.2025, 01:30:00',
              name: 'German date',
              file: 'activities/1.gpx',
            },
            { id: '4', date: '3/4/2025, 1:30:00 AM', name: 'Ambiguous', file: '' },
          ),
          'activities/1.gpx': gpx(undefined, 4, 11),
        });
        expect(
          rec.activities.map((a) => a.startTime),
          zone,
        ).toEqual([
          Date.UTC(2025, 2, 30, 1, 30, 0),
          Date.UTC(2024, 11, 31, 23, 59, 59),
          undefined,
          undefined,
        ]);
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});

describe('importStravaExport: a recording that only guesses at its start', () => {
  it('believes the table instead, and otherwise hands the guess on marked as a guess', async () => {
    // A parser may date a recording without a single timestamp by something else (the day the
    // file was written, say) and mark that start as approximate. No parser does so for the files
    // built in these tests, hence the stand-in: every file "parses" to the same undated track.
    const guess = Date.parse('2019-09-09T09:09:09Z');
    vi.resetModules();
    vi.doMock('../sniff', async () => {
      const real = await vi.importActual<typeof import('../sniff')>('../sniff');
      return {
        ...real,
        parseActivityBytes: (): ReturnType<typeof real.parseActivityBytes> => ({
          activities: [
            {
              segments: [{ lat: [48.1, 48.2], lng: [11.5, 11.6] }],
              startTime: guess,
              startApprox: true,
              detail: 'full',
            },
          ],
        }),
      };
    });
    try {
      const mocked = await import('../stravaExport');
      const rec = recorder();
      await mocked.importStravaExport(
        await archive({
          'activities.csv': englishCsv(
            {
              id: '1',
              date: 'Jan 5, 2025, 6:30:00 PM',
              name: 'Dated by the table',
              file: 'activities/1.gpx',
            },
            {
              id: '2',
              date: '05.01.2025, 18:30:00',
              name: 'Unreadable date',
              file: 'activities/1.gpx',
            },
            { id: '3', date: '', name: 'No date', file: 'activities/1.gpx' },
          ),
          'activities/1.gpx': gpx(undefined),
        }),
        rec.sink,
      );
      expect(rec.skips).toEqual([]);
      expect(rec.activities.map((a) => [a.sourceId, a.startTime, a.startApprox])).toEqual([
        ['1', Date.UTC(2025, 0, 5, 18, 30, 0), undefined],
        ['2', guess, true],
        ['3', guess, true],
      ]);
    } finally {
      vi.doUnmock('../sniff');
      vi.resetModules();
    }
  });

  it('never marks a start as a guess when the recording or the table gives one', async () => {
    const rec = await run({
      'activities.csv': englishCsv(
        { id: '1', date: 'Jan 5, 2025, 6:30:00 PM', name: 'Clock', file: 'activities/1.gpx' },
        { id: '2', date: 'Jan 5, 2025, 6:30:00 PM', name: 'No clock', file: 'activities/2.gpx' },
        { id: '3', date: 'whenever', name: 'Nothing at all', file: 'activities/2.gpx' },
        { id: '4', date: 'Jan 5, 2025, 6:30:00 PM', name: 'By hand', file: '' },
      ),
      'activities/1.gpx': gpx('2025-01-01T07:00:00Z'),
      'activities/2.gpx': gpx(undefined),
    });
    expect(rec.activities.map((a) => [a.sourceId, a.startTime, a.startApprox])).toEqual([
      ['1', Date.parse('2025-01-01T07:00:00Z'), undefined],
      ['2', Date.UTC(2025, 0, 5, 18, 30, 0), undefined],
      ['3', undefined, undefined],
      ['4', Date.UTC(2025, 0, 5, 18, 30, 0), undefined],
    ]);
    for (const activity of rec.activities) expect('startApprox' in activity).toBe(false);
  });
});

describe('parseActivityDate under fuzzing', () => {
  const MONTHS = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const two = (n: number): string => String(n).padStart(2, '0');

  /** The three accepted ways of writing a moment, with the small variations each allows. */
  function written(ms: number, rand: () => number): string {
    const d = new Date(ms);
    const [y, mo, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
    const [h, mi, s] = [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
    const meridiem = pick(['AM', 'am', 'a.m.', 'A.M.'], rand).replace(/a/i, (a) =>
      h < 12 ? a : a === 'a' ? 'p' : 'P',
    );
    const gap = pick([' ', '\u202f', '\u00a0', '  '], rand);
    const clock12 = `${h % 12 === 0 ? 12 : h % 12}:${two(mi)}:${two(s)}${gap}${meridiem}`;
    const clock24 = `${pick([String(h), two(h)], rand)}:${two(mi)}:${two(s)}`;
    const month = pick([MONTHS[mo] as string, (MONTHS[mo] as string).toUpperCase()], rand);
    switch (Math.floor(rand() * 4)) {
      case 0:
        return `${month} ${day}, ${y}, ${clock12}`;
      case 1:
        return `${month} ${day}, ${y}, ${clock24}`;
      case 2:
        return `${day} ${month} ${y}, ${pick([clock12, clock24], rand)}`;
      default:
        return `${y}-${two(mo + 1)}-${two(day)} ${two(h)}:${two(mi)}:${two(s)}`;
    }
  }

  it('reads back 3000 random moments written in every accepted form', () => {
    const rand = seeded(555);
    for (let variant = 0; variant < 3000; variant++) {
      // Whole seconds between 1970 and 2100.
      const ms = Math.floor(rand() * 4_102_444_800) * 1000;
      const text = written(ms, rand);
      expect(parseActivityDate(text), `variant ${variant}: ${JSON.stringify(text)}`).toBe(ms);
    }
  });

  it('never makes up a moment the text does not spell out (5000 damaged dates)', () => {
    const rand = seeded(556);
    const shrapnel = [
      '0',
      '1',
      '2',
      '9',
      ':',
      ',',
      ' ',
      '-',
      '.',
      'PM',
      'AM',
      'T',
      'Z',
      '/',
      'Feb',
      '30',
      '31',
      '24',
      '60',
      '\u202f',
      'à',
      '+01:00',
    ];
    let understood = 0;
    for (let variant = 0; variant < 5000; variant++) {
      const ms = Math.floor(rand() * 4_102_444_800) * 1000;
      let text = written(ms, rand);
      const edits = 1 + Math.floor(rand() * 2);
      for (let edit = 0; edit < edits; edit++) {
        const at = Math.floor(rand() * (text.length + 1));
        text =
          rand() < 0.5
            ? text.slice(0, at) + pick(shrapnel, rand) + text.slice(at + 1)
            : text.slice(0, at) + text.slice(at + 1);
      }
      const what = `variant ${variant}: ${JSON.stringify(text)}`;
      const got = parseActivityDate(text);
      if (got === undefined) continue;
      understood += 1;
      expect(Number.isInteger(got) && got >= 0, what).toBe(true);
      // Every part of the answer has to be in the text: an impossible date (February 30, hour
      // 24, minute 60) must be refused, not rolled over into some other day.
      const d = new Date(got);
      const numbers = (text.match(/\d+/g) ?? []).map(Number);
      expect(numbers, what).toContain(d.getUTCFullYear());
      expect(numbers, what).toContain(d.getUTCDate());
      expect(numbers, what).toContain(d.getUTCMinutes());
      expect(numbers, what).toContain(d.getUTCSeconds());
      const hour = d.getUTCHours();
      expect(
        numbers.includes(hour) || numbers.includes(hour % 12 === 0 ? 12 : hour % 12),
        what,
      ).toBe(true);
      const monthName = (MONTHS[d.getUTCMonth()] as string).toLowerCase();
      expect(
        text.toLowerCase().includes(monthName) || numbers.includes(d.getUTCMonth() + 1),
        what,
      ).toBe(true);
      // An afternoon hour needs either a 24-hour clock or a "p".
      if (hour >= 13) expect(numbers.includes(hour) || /p/i.test(text), what).toBe(true);
    }
    // Most damage makes the text unreadable, but not all: the checks above did run.
    expect(understood).toBeGreaterThan(200);
  });
});

// ---------------------------------------------------------------------------------------------
// Enormous and absurd tables
// ---------------------------------------------------------------------------------------------

/**
 * The garbage collector, if this runtime lets a test call it: only then can the memory that is
 * really in use be measured (without it, discarded objects that have not been cleared away yet
 * are counted too, and the numbers jump about).
 */
async function garbageCollector(): Promise<(() => void) | undefined> {
  try {
    const v8 = await import('node:v8');
    const vm = await import('node:vm');
    v8.setFlagsFromString('--expose-gc');
    const collect: unknown = vm.runInNewContext('gc');
    return typeof collect === 'function' ? (collect as () => void) : undefined;
  } catch {
    return undefined;
  }
}

describe('importStravaExport: enormous and absurd tables', () => {
  const ONE_FILE: Files = { 'activities/1.gpx': gpx('2025-01-01T07:00:00Z', 4, 11) };

  it('gets through 150 000 rows without a recording, reporting as it goes', async () => {
    /** An export of `rows` rows: a third each without a file, with a lost one, hit by the bug. */
    const exportOf = (rows: number): Promise<ZipArchive> => {
      const lines: string[] = [csvLine(HEADER)];
      for (let i = 0; i < rows; i++) {
        lines.push(
          i % 3 === 0
            ? `${i + 1},"Jan 5, 2025, 6:30:00 PM",Gym ${i},Workout,,,,,,,`
            : i % 3 === 1
              ? `${i + 1},"Jan 5, 2025, 6:30:00 PM",Lost ${i},Run,,,,activities/gone-${i}.fit.gz,,,`
              : `${i + 1},"Jan 5, 2025, 6:30:00 PM",Bug ${i},Run,,,,#error#,,,`,
        );
      }
      return archive({ 'activities.csv': `${lines.join('\n')}\n`, ...ONE_FILE });
    };
    const ROWS = 153_600;
    const zip = await exportOf(ROWS);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);

    expect(rec.activities).toHaveLength((ROWS * 2) / 3 + 1); // and the one recording, loose
    expect(rec.skips).toHaveLength(ROWS / 3);
    expect(rec.skips[0]).toEqual({
      name: 'Lost 1',
      reason: 'activities/gone-1.fit.gz: Not found in the export',
    });
    // One report per 50 rows, plus the one before the table is read, one for the loose file and
    // the final one.
    expect(rec.progress).toHaveLength(ROWS / 50 + 3);
    expect(rec.progress.at(-1)).toEqual({
      label: 'Reading Strava export',
      done: ROWS + 1,
      total: ROWS + 1,
    });

    // 64 times the rows cost about 64 times as much. Looking for each lost file among all the
    // others, or keeping the reports in a way that gets slower as they pile up, would cost
    // 64 x 64 times as much.
    const grown = await growth(
      [ROWS / 64, ROWS],
      (rows) => (rows === ROWS ? zip : exportOf(rows)),
      (table) => importStravaExport(table, recorder().sink),
      1,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  }, 120_000);

  it('does not keep millions of cells of a line that is nothing but commas', async () => {
    const cellsOnTheLine = 6_400_000;
    const exportOf = (cells: number): Promise<ZipArchive> =>
      archive({
        'activities.csv':
          `${csvLine(HEADER)}\n` +
          `1,,First,Run,,,,activities/1.gpx${','.repeat(cells)}\n` +
          '2,,Second,Run,,,,activities/1.gpx\n',
        ...ONE_FILE,
      });
    const zip = await exportOf(cellsOnTheLine);
    const collect = await garbageCollector();

    collect?.();
    const before = process.memoryUsage().heapUsed;
    let whileRowIsHeld = before;
    const rec = recorder({
      activity(parsed) {
        rec.activities.push(parsed);
        // The importer is waiting for this call with the row still in its hands.
        if (parsed.sourceId === '1') {
          collect?.();
          whileRowIsHeld = process.memoryUsage().heapUsed;
        }
      },
    });
    await importStravaExport(zip, rec.sink);

    // The line is read past correctly: its own start is used and the next row is found.
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, a.name, pointCount(a)])).toEqual([
      ['1', 'First', 4],
      ['2', 'Second', 4],
    ]);
    // Split into cells and kept, the line alone would be 48 MB (eight bytes a cell); the text of
    // the table accounts for 6 MB. Only measurable where the collector can be called.
    if (collect) expect((whileRowIsHeld - before) / (1024 * 1024)).toBeLessThan(24);

    // Nor does reading past it cost more than its length: 64 times the commas, about 64 times
    // the work.
    const grown = await growth(
      [cellsOnTheLine / 64, cellsOnTheLine],
      (cells) => (cells === cellsOnTheLine ? zip : exportOf(cells)),
      (table) => importStravaExport(table, recorder().sink),
      2,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  }, 120_000);

  it('is not slowed down by one cell of many megabytes, and does not show it', async () => {
    /** A table whose cells hold one sentence `times` over: 64 000 times make 1.4 MB a cell. */
    const exportOf = (times: number): Promise<ZipArchive> => {
      const huge = `Felt "great", really.\n`.repeat(times);
      return archive({
        'activities.csv': englishCsv(
          { id: '1', name: huge, type: huge, description: huge, file: 'activities/1.gpx' },
          { id: '2', date: huge, name: 'After', type: 'Run', file: huge },
          { id: huge, name: 'Huge id', file: 'activities/1.gpx', moving: huge, distance: huge },
        ),
        ...ONE_FILE,
      });
    };
    const TIMES = 64_000; // seven such cells in the table
    const zip = await exportOf(TIMES);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    // Cells 64 times as long cost about 64 times as much to get past, not 64 x 64 times.
    const grown = await growth(
      [TIMES / 64, TIMES],
      (times) => (times === TIMES ? zip : exportOf(times)),
      (table) => importStravaExport(table, recorder().sink),
      2,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
    expectSaneOutput(rec, 'huge cells');
    expect(rec.activities.map((a) => [a.sourceId, a.name?.length, pointCount(a)])).toEqual([
      ['1', 200, 4],
      [undefined, 7, 4],
    ]);
    expect(rec.activities[0]?.name?.startsWith('Felt "great", really. Felt')).toBe(true);
    expect(rec.skips).toHaveLength(1);
    expect(rec.skips[0]?.name).toBe('After');
    expect(rec.skips[0]?.reason).toMatch(
      /^Felt "great", really\. .{1,120}: Not found in the export$/,
    );
  });

  it('never ends a name on half a character, wherever the cut falls', async () => {
    // Emoji take two UTF-16 units. Names are cut twice (roughly, then exactly), and neither cut
    // may leave one unit behind.
    const names = [
      `${' '.repeat(1599)}😀tail`,
      `${'x'.repeat(199)}😀tail`,
      `${'😀'.repeat(150)}`,
      `${'x'.repeat(1599)}😀`,
      `${' '.repeat(1598)}😀😀`,
      `a${'\n'.repeat(1598)}😀`,
    ];
    const rec = await run({
      'activities.csv': englishCsv(
        ...names.map((name, i) => ({
          id: String(i + 1),
          name,
          type: 'Run',
          file: 'activities/404.gpx',
        })),
        ...names.map((name, i) => ({
          id: String(i + 100),
          name,
          type: 'Run',
          file: 'activities/1.gpx',
        })),
      ),
      ...ONE_FILE,
    });
    expect(rec.skips).toHaveLength(names.length);
    expect(rec.activities).toHaveLength(names.length);
    const loneHalf = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const shown of [
      ...rec.skips.map((s) => s.name),
      ...rec.activities.map((a) => a.name ?? ''),
    ]) {
      expect(loneHalf.test(shown), JSON.stringify(shown.slice(-12))).toBe(false);
      expect(shown.length).toBeLessThanOrEqual(200);
    }
    // Nothing but blanks is left of the first name: the row then goes by its id, not by "\ud83d".
    expect(rec.skips[0]?.name).toBe('Strava activity 1');
    expect(rec.activities[0]?.name).toBeUndefined();
    expect(rec.activities[1]?.name).toBe('x'.repeat(199));
    expect(rec.activities[2]?.name).toBe('😀'.repeat(100));
  });

  it('finds members quickly however many there are and however the names differ in case', async () => {
    const exportOf = (members: number): Promise<ZipArchive> => {
      const files: Files = {};
      const lines: string[] = [csvLine(HEADER)];
      const track = strToU8(gpx('2025-01-01T07:00:00Z', 2, 11));
      for (let i = 0; i < members; i++) {
        files[`activities/Upload${i}.GPX`] = track;
        // Wrong case and a ".gz" too many: the slowest way of finding a member.
        lines.push(`${i + 1},,Run ${i},Run,,,,activities/upload${i}.gpx.gz,,,`);
      }
      return archive({ 'activities.csv': `${lines.join('\n')}\n`, ...files }, 0);
    };
    const count = 19_200;
    const zip = await exportOf(count);
    const rec = recorder();
    await importStravaExport(zip, rec.sink);
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(count);
    expect(rec.activities.every((a) => pointCount(a) === 2)).toBe(true);

    // "Quickly" means without going through all the members for each row: 64 times the members
    // then cost 64 x 64 times as much, instead of about 64 times.
    const grown = await growth(
      [count / 64, count],
      (members) => (members === count ? zip : exportOf(members)),
      (archived) => importStravaExport(archived, recorder().sink),
      1,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// Through the front door
// ---------------------------------------------------------------------------------------------

describe('a Strava export dropped onto the app (importFiles, nothing mocked)', () => {
  it('is recognised as one, with or without a folder around it, and never as loose files', async () => {
    // Read as a plain ZIP of activity files, the same archive would yield the planned route as a
    // run and the real run without its Strava id.
    const members: Files = {
      'activities.csv': englishCsv(
        {
          id: '1001',
          date: 'Jan 5, 2025, 6:30:00 PM',
          name: 'Real run',
          type: 'Run',
          file: 'activities/77.gpx.gz',
        },
        { id: '1002', date: 'Jan 6, 2025, 6:30:00 PM', name: 'Gym', type: 'Workout', file: '' },
      ),
      'activities/77.gpx.gz': gzipSync(strToU8(gpx('2025-01-05T18:30:00Z', 4, 11))),
      'routes/planned.gpx': gpx(undefined, 4, 70),
      'media/photo.jpg': new Uint8Array(16),
      'profile.csv': 'Athlete ID\n42\n',
    };
    for (const prefix of ['', 'export_42/']) {
      const files: Files = { '__MACOSX/._activities.csv': 'Mac clutter' };
      for (const [name, content] of Object.entries(members)) files[prefix + name] = content;
      const rec = recorder();
      await importFiles(
        [{ name: 'export_42.zip', blob: new Blob([zipBytes(files).slice()]) }],
        rec.sink,
      );
      const what = `prefix "${prefix}"`;
      expect(rec.skips, what).toEqual([]);
      expect(rec.sources, what).toEqual(['strava', 'strava']);
      expect(
        rec.activities.map((a) => [a.sourceId, a.name, firstLat(a)]),
        what,
      ).toEqual([
        ['1001', 'Real run', 11],
        ['1002', 'Gym', undefined],
      ]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Stopping
// ---------------------------------------------------------------------------------------------

describe('importStravaExport: cancelling', () => {
  it('opens no further member once cancelled, at whichever row that happens', async () => {
    const rows: Row[] = [];
    const files: Files = {};
    for (let k = 0; k < 8; k++) {
      rows.push({ id: String(k + 1), name: `Row ${k}`, type: 'Run', file: `activities/${k}.gpx` });
      files[`activities/${k}.gpx`] = gpx('2025-01-01T07:00:00Z', 3, 11 + k);
    }
    const real = await archive({ 'activities.csv': englishCsv(...rows), ...files });
    for (let stopAfter = 0; stopAfter <= 8; stopAfter++) {
      const { zip, opened } = watched(real);
      let handedOn = 0;
      const rec = recorder({
        async activity() {
          // Cancelled while the sink is still busy with this activity.
          await Promise.resolve();
          handedOn += 1;
        },
        cancelled: () => handedOn >= stopAfter,
      });
      await importStravaExport(zip, rec.sink);
      expect(handedOn, `stop after ${stopAfter}`).toBe(stopAfter);
      if (stopAfter === 0) {
        // Not even the table is read.
        expect(opened).toEqual([]);
        expect(rec.progress).toEqual([]);
      } else {
        expect(opened, `stop after ${stopAfter}`).toEqual([
          'activities.csv',
          ...rows.slice(0, stopAfter).map((row) => row.file),
        ]);
        expect(rec.progress.every((p) => p.done < p.total || p.total === 0)).toBe(true);
      }
      expect(rec.skips).toEqual([]);
    }
  });

  it('stops within a row of being asked, in the middle of a long run of rows without files', async () => {
    const lines: string[] = [csvLine(HEADER)];
    for (let i = 0; i < 100_000; i++) lines.push(`${i + 1},,Gym ${i},Workout,,,,,,,`);
    let handedOn = 0;
    const rec = await run(
      { 'activities.csv': `${lines.join('\n')}\n`, 'activities/1.gpx': gpx(undefined) },
      {
        activity() {
          handedOn += 1;
        },
        cancelled: () => handedOn >= 12_345,
      },
    );
    expect(handedOn).toBe(12_345);
    expect(rec.progress.at(-1)?.done).toBeLessThanOrEqual(12_345);
  });
});
