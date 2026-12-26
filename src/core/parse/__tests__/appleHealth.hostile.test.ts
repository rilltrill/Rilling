import { Zip, ZipDeflate, ZipPassThrough, strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_SPORTS } from '../../types';
import type { ParsedActivity, SourceKind, Sport } from '../../types';
import { cpuMs, growth, proportional } from '../../__tests__/cost';
import {
  createWorkoutScanner,
  importAppleHealthExport,
  isAppleHealthExport,
  parseAppleDate,
  readWorkoutBlock,
} from '../appleHealth';
import type { AppleWorkout } from '../appleHealth';
import type { ImportProgress, ImportSink, ImportSkip, ZipArchive, ZipEntry } from '../types';
import { openZip } from '../zip';

// Exports of hundreds of thousands of workouts and hundreds of damaged archives: on a busy
// machine a test here may take many times longer than usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// An adversarial second look at the Apple Health importer: archives that are cut off, damaged or
// built to do harm, XML and route files mutated at random, every way of cutting the stream into
// chunks, enormous inputs, and shapes that are valid but that nobody wrote a fixture for.
//
// Randomised tests use a seeded generator, so a failure names its variant and can be replayed.

afterEach(() => {
  vi.restoreAllMocks();
});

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

function below(rand: () => number, n: number): number {
  return Math.floor(rand() * n);
}

function pick<T>(items: readonly T[], rand: () => number): T {
  return items[below(rand, items.length)] as T;
}

const encoder = new TextEncoder();

/** Epoch seconds of a moment given in UTC. */
function utc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
}

/** "2024-05-01 07:35:10 +0200": how export.xml prints a moment, at the given UTC offset. */
function appleDate(epochS: number, offsetMinutes = 120): string {
  const local = new Date((epochS + offsetMinutes * 60) * 1000).toISOString();
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${local.slice(0, 10)} ${local.slice(11, 19)} ${offsetMinutes < 0 ? '-' : '+'}${hh}${mm}`;
}

interface RouteSpec {
  /** Time of the first point, epoch seconds; one point per second follows. No times if absent. */
  start?: number;
  points?: number;
  /** Every route of a test gets a latitude of its own, by which its points are recognised. */
  lat: number;
}

/** A route file as the Health app writes it: lon before lat, UTC times, accuracy in extensions. */
function routeGpx({ start, points = 12, lat }: RouteSpec): string {
  let body = '';
  for (let i = 0; i < points; i++) {
    const time =
      start === undefined
        ? ''
        : `<time>${new Date((start + i) * 1000).toISOString().replace('.000Z', 'Z')}</time>`;
    body +=
      `<trkpt lon="${(13.4 + i * 0.00004).toFixed(6)}" lat="${lat.toFixed(6)}"><ele>35.1</ele>${time}` +
      '<extensions><speed>2.7</speed><course>90.0</course><hAcc>4.7</hAcc><vAcc>3.1</vAcc></extensions></trkpt>\n';
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="Apple Health Export" xmlns="http://www.topografix.com/GPX/1/1">\n' +
    `<metadata><time>2026-12-01T08:00:00Z</time></metadata>\n<trk><name>Route 2024-05-01 8:06am</name><trkseg>\n${body}</trkseg></trk></gpx>\n`
  );
}

interface WorkoutSpec {
  /** The part after "HKWorkoutActivityType". */
  type?: string;
  start: number;
  end: number;
  offsetMinutes?: number;
  indoor?: boolean;
  /** File names under workout-routes/. */
  routes?: string[];
  /** More attributes for the start tag, as raw XML (with a leading space). */
  attrs?: string;
  /** More children, as raw XML. */
  children?: string;
}

function workoutXml(spec: WorkoutSpec): string {
  const offset = spec.offsetMinutes ?? 120;
  const start = appleDate(spec.start, offset);
  const end = appleDate(spec.end, offset);
  let body = '';
  if (spec.indoor !== undefined) {
    body += `  <MetadataEntry key="HKIndoorWorkout" value="${spec.indoor ? 1 : 0}"/>\n`;
  }
  for (const file of spec.routes ?? []) {
    body +=
      `  <WorkoutRoute sourceName="Watch" creationDate="${end}" startDate="${start}" endDate="${end}">\n` +
      `   <FileReference path="/workout-routes/${file}"/>\n  </WorkoutRoute>\n`;
  }
  body += spec.children ?? '';
  return (
    ` <Workout workoutActivityType="HKWorkoutActivityType${spec.type ?? 'Running'}" sourceName="Zoë’s Watch"` +
    `${spec.attrs ?? ''} creationDate="${end}" startDate="${start}" endDate="${end}">\n${body} </Workout>\n`
  );
}

const XML_HEAD =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n<!-- HealthKit Export Version: 14 -->\n' +
  '<!ELEMENT HealthData (ExportDate,Me,(Record|Workout|ActivitySummary)*)>\n' +
  '<!ELEMENT Workout ((MetadataEntry|WorkoutEvent|WorkoutRoute|WorkoutStatistics)*)>\n]>\n' +
  '<HealthData locale="en_DE">\n <ExportDate value="2026-12-01 09:00:00 +0100"/>\n';
const XML_TAIL =
  ' <ActivitySummary dateComponents="2024-05-01" activeEnergyBurned="512"/>\n</HealthData>\n';
const RECORD =
  ' <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Zoë’s Watch" unit="count/min" ' +
  'startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 07:35:10 +0200" value="142"/>\n';

function exportXml(workouts: readonly string[], records = 20): string {
  return XML_HEAD + RECORD.repeat(records) + workouts.join('') + XML_TAIL;
}

type Files = Record<string, string | Uint8Array>;

function zipBytes(files: Files, level: 0 | 1 | 6 = 6): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    input[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(input, { level });
}

async function openBytes(bytes: Uint8Array): Promise<ZipArchive> {
  return openZip(new Blob([bytes.slice()]));
}

async function archive(files: Files, level: 0 | 1 | 6 = 6): Promise<ZipArchive> {
  return openBytes(zipBytes(files, level));
}

interface FakeMember {
  name: string;
  /** The whole member, for `read` (and for `stream` when no chunks are given). */
  bytes?: () => Uint8Array;
  /** The member in pieces, for `stream`. Called again for every pass over the member. */
  chunks?: () => Iterable<Uint8Array>;
  /** The size the index claims. */
  size?: number;
}

/**
 * An archive that is not a ZIP at all: members are produced on demand, so that tests can stream
 * hundreds of megabytes through the importer without first having to compress them.
 */
function fakeArchive(members: readonly FakeMember[]): ZipArchive {
  const byEntry = new Map<ZipEntry, FakeMember>();
  const entries = members.map((member) => {
    const entry: ZipEntry = {
      name: member.name,
      compressedSize: 1,
      uncompressedSize: member.size ?? 1000,
      isDirectory: false,
    };
    byEntry.set(entry, member);
    return entry;
  });
  return {
    entries,
    async read(entry) {
      const bytes = byEntry.get(entry)?.bytes;
      if (!bytes) throw new Error(`test bug: "${entry.name}" was read whole`);
      return bytes();
    },
    async stream(entry, onChunk) {
      const member = byEntry.get(entry);
      const chunks = member?.chunks?.() ?? (member?.bytes ? [member.bytes()] : []);
      for (const chunk of chunks) {
        if (onChunk(chunk) === false) return;
      }
    },
  };
}

/** Text as chunks of about a megabyte, for `FakeMember.chunks`. */
function* inChunks(pieces: Iterable<string>): Iterable<Uint8Array> {
  let pending = '';
  for (const piece of pieces) {
    pending += piece;
    if (pending.length >= 1 << 20) {
      yield encoder.encode(pending);
      pending = '';
    }
  }
  if (pending !== '') yield encoder.encode(pending);
}

type SinkEvent =
  | { kind: 'activity'; activity: ParsedActivity; source: SourceKind }
  | { kind: 'skip'; skip: ImportSkip }
  | { kind: 'progress'; progress: ImportProgress };

interface Recording {
  sink: ImportSink;
  events: SinkEvent[];
  activities: ParsedActivity[];
  skips: ImportSkip[];
  progress: ImportProgress[];
}

function recording(overrides: Partial<ImportSink> = {}): Recording {
  const rec: Recording = {
    events: [],
    activities: [],
    skips: [],
    progress: [],
    sink: {
      activity(activity, source) {
        rec.events.push({ kind: 'activity', activity, source });
        rec.activities.push(activity);
      },
      skip(skip) {
        rec.events.push({ kind: 'skip', skip });
        rec.skips.push(skip);
      },
      progress(progress) {
        rec.events.push({ kind: 'progress', progress });
        rec.progress.push(progress);
      },
      ...overrides,
    },
  };
  return rec;
}

async function run(zip: ZipArchive, overrides: Partial<ImportSink> = {}): Promise<Recording> {
  const rec = recording(overrides);
  await importAppleHealthExport(zip, rec.sink);
  return rec;
}

function pointCount(activity: ParsedActivity | undefined): number {
  return (activity?.segments ?? []).reduce((n, segment) => n + segment.lat.length, 0);
}

/** The latitudes (rounded) that occur in the routes of the activities: which routes came out. */
function latitudes(activities: readonly ParsedActivity[]): Set<number> {
  const seen = new Set<number>();
  for (const activity of activities) {
    for (const segment of activity.segments) {
      for (const lat of segment.lat) seen.add(Math.round(lat * 100) / 100);
    }
  }
  return seen;
}

const SCAN_LABEL = 'Scanning Apple Health records';
const ROUTES_LABEL = 'Reading workout routes';

/**
 * Everything that is wrong with what a sink was given, whatever the input was: an importer may
 * make little of a damaged file, but what it does hand on has to be well-formed, because the
 * engine and the database take it at its word.
 */
function problems(rec: Recording): string[] {
  const found: string[] = [];
  for (const event of rec.events) {
    if (event.kind === 'activity' && event.source !== 'apple-health') {
      found.push(`source ${event.source}`);
    }
  }
  for (const [index, activity] of rec.activities.entries()) {
    const where = `activity ${index} (${String(activity.sourceId)})`;
    if (!Array.isArray(activity.segments)) {
      found.push(`${where}: segments is not a list`);
      continue;
    }
    for (const segment of activity.segments) {
      const n = segment.lat.length;
      if (segment.lng.length !== n) found.push(`${where}: lat and lng differ in length`);
      if (segment.time !== undefined && segment.time.length !== n) {
        found.push(`${where}: time and lat differ in length`);
      }
      if (!segment.lat.every(Number.isFinite) || !segment.lng.every(Number.isFinite)) {
        found.push(`${where}: a coordinate is not a number`);
      }
      if (segment.time !== undefined && !segment.time.every(Number.isFinite)) {
        found.push(`${where}: a time is not a number`);
      }
    }
    // An activity either has a route (two points at least) or is reported as having none.
    const points = pointCount(activity);
    if (points === 1) found.push(`${where}: a route of one point`);
    if (activity.sport !== undefined && !ALL_SPORTS.includes(activity.sport)) {
      found.push(`${where}: sport ${String(activity.sport)}`);
    }
    for (const key of ['startTime', 'durationS', 'distanceM'] as const) {
      const value = activity[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        found.push(`${where}: ${key} is ${String(value)}`);
      } else if (key !== 'startTime' && value <= 0) {
        found.push(`${where}: ${key} is ${value}`);
      }
    }
    if (activity.sourceId !== undefined) {
      if (typeof activity.sourceId !== 'string' || activity.sourceId === '') {
        found.push(`${where}: sourceId`);
      } else if (/NaN|Infinity|undefined/.test(activity.sourceId)) {
        found.push(`${where}: sourceId made of a number that is none`);
      }
    }
    if (activity.name !== undefined && typeof activity.name !== 'string') {
      found.push(`${where}: name`);
    }
    if (activity.detail !== 'full') found.push(`${where}: detail ${String(activity.detail)}`);
    if (activity.startApprox !== undefined) found.push(`${where}: startApprox`);
  }
  for (const skip of rec.skips) {
    if (typeof skip.name !== 'string' || skip.name === '') found.push('a skip without a name');
    if (typeof skip.reason !== 'string' || skip.reason.trim() === '') {
      found.push(`skip of ${skip.name}: no reason`);
    } else if (skip.reason.length > 300 || /[\r\n]/.test(skip.reason)) {
      found.push(`skip of ${skip.name}: the reason is not one short line`);
    }
  }
  const last = new Map<string, number>();
  for (const progress of rec.progress) {
    const { label, done, total } = progress;
    if (label !== SCAN_LABEL && label !== ROUTES_LABEL) found.push(`progress label "${label}"`);
    if (!Number.isInteger(done) || !Number.isInteger(total) || done < 0 || total < 1) {
      found.push(`progress ${label}: ${done} of ${total}`);
    } else if (done > total) {
      found.push(`progress ${label}: ${done} of ${total}`);
    }
    if (done < (last.get(label) ?? 0)) found.push(`progress ${label} went backwards`);
    last.set(label, done);
  }
  return found;
}

// A small export that most tests start from. Every route has a latitude of its own. -----------

const RUN = { start: utc(2024, 5, 1, 5, 35, 10), end: utc(2024, 5, 1, 6, 6, 40) };
const RIDE = { start: utc(2024, 5, 3, 14), end: utc(2024, 5, 3, 15, 10) };
const WALK = { start: utc(2024, 5, 4, 9), end: utc(2024, 5, 4, 9, 45) };
const HIKE = { start: utc(2024, 5, 6, 7), end: utc(2024, 5, 6, 11) };

const RUN_LAT = 52.1;
const RIDE_LAT_1 = 52.2;
const RIDE_LAT_2 = 52.3;
const UNCLAIMED_LAT = 52.4;
const ALL_LATITUDES = [RUN_LAT, RIDE_LAT_1, RIDE_LAT_2, UNCLAIMED_LAT];

function smallWorkouts(): string[] {
  return [
    workoutXml({
      type: 'Cycling',
      ...RIDE,
      routes: ['route_2024-05-03_5.10pm.gpx', 'route_2024-05-03_4.30pm.gpx'],
      children:
        '  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceCycling" sum="30.2" unit="km"/>\n',
    }),
    workoutXml({ ...RUN, indoor: false, routes: ['route_2024-05-01_8.06am.gpx'] }),
    // Names no route: can only lend its type to the route nobody claims.
    workoutXml({ type: 'Walking', ...WALK }),
    workoutXml({
      type: 'Running',
      start: utc(2024, 5, 5, 5),
      end: utc(2024, 5, 5, 6),
      indoor: true,
    }),
    // Its route was never packed.
    workoutXml({ type: 'Hiking', ...HIKE, routes: ['route_2024-05-06_1.00pm.gpx'] }),
  ];
}

function smallFiles(xml: string | Uint8Array = exportXml(smallWorkouts())): Files {
  return {
    'apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx': routeGpx({
      start: RUN.start + 2,
      lat: RUN_LAT,
    }),
    'apple_health_export/export_cda.xml': '<?xml version="1.0"?>\n<ClinicalDocument/>\n',
    'apple_health_export/export.xml': xml,
    'apple_health_export/workout-routes/route_2024-05-03_4.30pm.gpx': routeGpx({
      start: RIDE.start + 1,
      lat: RIDE_LAT_1,
    }),
    'apple_health_export/workout-routes/route_2024-05-03_5.10pm.gpx': routeGpx({
      start: RIDE.start + 2000,
      lat: RIDE_LAT_2,
    }),
    'apple_health_export/workout-routes/route_2024-05-04_11.45am.gpx': routeGpx({
      start: WALK.start + 30,
      lat: UNCLAIMED_LAT,
    }),
  };
}

function workoutId(times: { start: number; end: number }): string {
  return `workout-${times.start.toString(36)}-${times.end.toString(36)}`;
}

/** What the small export must come out as. */
function expectSmallExport(rec: Recording, context = ''): void {
  expect(problems(rec), context).toEqual([]);
  expect(rec.skips, context).toEqual([]);
  expect(
    rec.activities.map((a) => [a.sourceId, a.sport, pointCount(a), a.segments.length]),
    context,
  ).toEqual([
    [workoutId(RUN), 'run', 12, 1],
    [workoutId(RIDE), 'ride', 24, 2],
    ['route-route_2024-05-04_11.45am', 'walk', 12, 1],
    [workoutId(HIKE), 'hike', 0, 0],
  ]);
  // The two parts of the ride, in the order they were recorded (not the order they are named in).
  expect(
    rec.activities[1]?.segments.map((s) => s.lat[0]),
    context,
  ).toEqual([RIDE_LAT_1, RIDE_LAT_2]);
  expect(rec.activities[1]?.distanceM, context).toBe(30200);
}

// ---------------------------------------------------------------------------------------------
// The scanner
// ---------------------------------------------------------------------------------------------

/** Feeds `bytes` to a fresh scanner, cut at the given offsets, and returns what it handed out. */
function scan(bytes: Uint8Array, cuts: readonly number[] = [], maxBlockBytes?: number): string[] {
  const found: string[] = [];
  const scanner = createWorkoutScanner((xml) => found.push(xml), maxBlockBytes);
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    // A copy per chunk, overwritten after use with the byte the scanner cares most about: it must
    // not rely on a chunk staying as it was.
    const chunk = bytes.slice(from, cut);
    scanner.push(chunk);
    chunk.fill(0x3c);
    from = cut;
  }
  scanner.end();
  return found;
}

function randomCuts(length: number, rand: () => number): number[] {
  const cuts = new Set<number>();
  const count = below(rand, 8);
  for (let i = 0; i < count; i++) cuts.add(below(rand, length + 1));
  return [...cuts].sort((a, b) => a - b);
}

/** Everything that might confuse a scanner looking for "<Workout " and "</Workout>". */
const SCANNER_TOKENS = [
  '<Workout ',
  '<Workout\n',
  '<Workout\t',
  '<Workout',
  '<Workout>',
  '<Workout/>',
  '</Workout>',
  '</Workout >',
  '</Workout\n>',
  '</Workout',
  '<WorkoutRoute>',
  '</WorkoutRoute>',
  '<WorkoutEvent a="b"/>',
  '<Workoutx ',
  '<workout ',
  '<',
  '<<',
  '>',
  '/>',
  '/',
  '"',
  "'",
  ' a="b"',
  " c='d'",
  ' e="f>g"',
  ' h="/>"',
  ' i="</Workout>"',
  '<Record v="1"/>',
  'text',
  ' ',
  '\n',
  'é',
  '⌚',
  '😀',
  '<W',
  '<Wo',
  '<Worko',
  '</',
  '</W',
  '</Worko',
  '<!-- c -->',
  '<![CDATA[ x ]]>',
  '&lt;',
  '\u0000',
];

describe('createWorkoutScanner under attack', () => {
  it('hands out the same workouts however a file is cut, for hundreds of confusing files', () => {
    const rand = seeded(1);
    for (let variant = 0; variant < 500; variant++) {
      let text = '';
      const tokens = 3 + below(rand, 70);
      for (let i = 0; i < tokens; i++) text += pick(SCANNER_TOKENS, rand);
      const bytes = encoder.encode(text);
      // Sometimes with a limit small enough to bite, which must not depend on the cuts either.
      const limit = pick([undefined, undefined, 9, 24, 60, 150], rand);
      const whole = scan(bytes, [], limit);

      for (const block of whole) {
        expect(block.startsWith('<Workout'), `variant ${variant}`).toBe(true);
        expect(/^<Workout[ \t\r\n]/.test(block), `variant ${variant}`).toBe(true);
        if (limit !== undefined) {
          // The limit counts what follows "<Workout".
          expect(encoder.encode(block).length - 8, `variant ${variant}`).toBeLessThanOrEqual(limit);
        }
      }
      for (let k = 0; k < 6; k++) {
        const cuts = randomCuts(bytes.length, rand);
        expect(scan(bytes, cuts, limit), `variant ${variant}, cuts ${cuts.join(',')}`).toEqual(
          whole,
        );
      }
      const everyByte = Array.from({ length: bytes.length }, (_, i) => i);
      expect(scan(bytes, everyByte, limit), `variant ${variant}, byte by byte`).toEqual(whole);
    }
  });

  it('finds exactly the workouts of a well-formed file, whatever surrounds and fills them', () => {
    const rand = seeded(2);
    const junk = [
      RECORD,
      ' <WorkoutRoute a="1"/>\n',
      '</Workout>',
      '<Workout>',
      '<Workoutx y="1"/>',
      'Zoë ⌚ 😀',
      '<!-- note -->',
      ' <Correlation type="x"><Record v="1"/></Correlation>\n',
      '<W',
      '<Workou',
    ];
    const attributes = [
      ' workoutActivityType="HKWorkoutActivityTypeRunning"',
      ' sourceName="a > b /> c"',
      ' device=\'say "hi" > /dev/null />\'',
      ' sourceName="Zoë’s ⌚ 😀"',
      '\n  startDate="2024-05-01 07:35:10 +0200"',
      '\tendDate="2024-05-01 08:06:40 +0200"',
    ];
    const children = [
      '<MetadataEntry key="HKIndoorWorkout" value="0"/>',
      '<WorkoutRoute><FileReference path="/workout-routes/r.gpx"/></WorkoutRoute>',
      '<WorkoutEvent type="x"/>',
      '<WorkoutActivity uuid="1"><WorkoutStatistics type="t" sum="1"/></WorkoutActivity>',
      '</WorkoutRoute>',
      ' text 😀 ',
      '<Record v="1"><MetadataEntry key="k" value="</WorkoutX>"/></Record>',
      '\n',
    ];
    for (let variant = 0; variant < 300; variant++) {
      let text = '';
      const expected: string[] = [];
      const pieces = 1 + below(rand, 8);
      for (let p = 0; p < pieces; p++) {
        // Junk always ends in white space, so that a cut-off "<W" does not run into what follows.
        for (let j = below(rand, 4); j > 0; j--) text += `${pick(junk, rand)} `;
        let block = `<Workout${pick([' ', '\n', '\t', '\r\n'], rand)}`;
        for (let a = below(rand, 5); a > 0; a--) block += pick(attributes, rand);
        if (rand() < 0.25) {
          block += '/>';
        } else {
          block += '>';
          for (let c = below(rand, 6); c > 0; c--) block += pick(children, rand);
          block += pick(['</Workout>', '</Workout >', '</Workout\n>'], rand);
        }
        text += block;
        expected.push(block);
      }
      text += pick(junk, rand);
      const bytes = encoder.encode(text);
      const cuts = randomCuts(bytes.length, rand);
      expect(scan(bytes, cuts), `variant ${variant}, cuts ${cuts.join(',')}`).toEqual(expected);
    }
  });

  it('finds every workout for every pair of cuts', () => {
    const text =
      'x<Workout a="é>"/>y<W<Workout\tb=\'⌚/>\'>z<WorkoutRoute/>😀</Workout ><Workout c="1">q</Workout></Workout>';
    const bytes = encoder.encode(text);
    const whole = scan(bytes);
    expect(whole).toEqual([
      '<Workout a="é>"/>',
      "<Workout\tb='⌚/>'>z<WorkoutRoute/>😀</Workout >",
      '<Workout c="1">q</Workout>',
    ]);
    for (let first = 0; first <= bytes.length; first++) {
      for (let second = first; second <= bytes.length; second++) {
        const found = scan(bytes, [first, second]);
        if (found.length !== 3 || found.some((block, i) => block !== whole[i])) {
          expect(found, `cuts ${first},${second}`).toEqual(whole);
        }
      }
    }
  });

  it('reads chunks that are windows onto a larger buffer', () => {
    // What the unpacker hands out need not start at the beginning of its ArrayBuffer.
    const text = `${RECORD}<Workout a="1">x</Workout>${RECORD}<Workout b="2"/>`;
    const bytes = encoder.encode(text);
    const buffer = new Uint8Array(bytes.length + 2000).fill(0x3c);
    buffer.set(bytes, 1000);
    const found: string[] = [];
    const scanner = createWorkoutScanner((xml) => found.push(xml));
    for (let at = 0; at < bytes.length; at += 7) {
      scanner.push(buffer.subarray(1000 + at, Math.min(1000 + at + 7, 1000 + bytes.length)));
    }
    scanner.end();
    expect(found).toEqual(['<Workout a="1">x</Workout>', '<Workout b="2"/>']);
  });

  it.each([
    ['nothing but "<"', '<'],
    ['nothing but "<W"', '<W'],
    ['nothing but "<Workout "', '<Workout '],
    ['nothing but "<Workout"', '<Workout'],
    ['nothing but "</Workout>"', '</Workout>'],
    ['nothing but children of a workout', '<WorkoutEvent type="x"/>'],
    ['start tags that never end', '<Workout a="b" '],
    ['quotes that never close', '<Workout a="b '],
    ['workouts that never end', '<Workout a="b">'],
    ['empty workouts', '<Workout a="b"/>'],
  ])('gets through 8 MB of %s without delay', async (_name, unit) => {
    const SIZE = 8 * 1024 * 1024;
    const filled = (size: number): Uint8Array =>
      encoder.encode(unit.repeat(Math.ceil(size / unit.length)));
    let blocks = 0;
    let characters = 0;
    const scanned = (bytes: Uint8Array): void => {
      const scanner = createWorkoutScanner((xml) => {
        blocks++;
        characters += xml.length;
      });
      for (let at = 0; at < bytes.length; at += 1 << 20)
        scanner.push(bytes.subarray(at, at + (1 << 20)));
      scanner.end();
    };
    const bytes = filled(SIZE);
    scanned(bytes);
    // Nothing is handed out twice: the text that comes out is no more than what went in.
    expect(characters).toBeLessThanOrEqual(bytes.length + 8 * blocks);
    // "Without delay": 64 times as much of it costs about 64 times as much. Going back over
    // what was read already, once per piece or per element, costs 64 x 64 times as much, which
    // for a real export is the difference between a tenth of a second and minutes.
    const cost = await growth(
      [SIZE / 64, SIZE],
      (size) => (size === SIZE ? bytes : filled(size)),
      scanned,
      2,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });

  it('keeps no more than the limit of a workout that does not end, whatever it is made of', () => {
    // Counted by what the scanner copies: every chunk it keeps for later is a slice of ours.
    const limit = 64 * 1024;
    for (const filler of ['x', '<a>', '<WorkoutEvent/>', '</Workou', '"', ' a="b"']) {
      let kept = 0;
      let largest = 0;
      const scanner = createWorkoutScanner(() => {}, limit);
      const chunk = encoder.encode(filler.repeat(Math.ceil(16384 / filler.length)));
      const slice = chunk.slice.bind(chunk);
      chunk.slice = (...args) => {
        const copy = slice(...args);
        kept += copy.length;
        largest = Math.max(largest, kept);
        // The limit was reached: the scanner let go of everything, so counting starts over.
        if (kept > limit) kept = copy.length;
        return copy;
      };
      scanner.push(encoder.encode('<Workout a="b">'));
      for (let i = 0; i < 400; i++) scanner.push(chunk);
      scanner.end();
      expect(largest, filler).toBeLessThanOrEqual(limit + chunk.length);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// One <Workout> element
// ---------------------------------------------------------------------------------------------

/** What must hold for a workout record, whatever text it was read from. */
function workoutProblems(workout: AppleWorkout): string[] {
  const found: string[] = [];
  if (typeof workout.type !== 'string' || workout.type.length > 100) found.push('type');
  for (const key of ['startMs', 'endMs'] as const) {
    const value = workout[key];
    // "Not a date" is NaN; an infinite instant is neither a date nor honest about not being one.
    if (typeof value !== 'number' || (!Number.isNaN(value) && !Number.isFinite(value))) {
      found.push(`${key} is ${String(value)}`);
    }
  }
  for (const key of ['durationS', 'distanceM'] as const) {
    const value = workout[key];
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      found.push(`${key} is ${String(value)}`);
    }
  }
  if (typeof workout.indoor !== 'boolean') found.push('indoor');
  if (workout.routeFiles.length > 64) found.push(`${workout.routeFiles.length} route files`);
  for (const file of workout.routeFiles) {
    if (file === '' || file.length > 255 || file.includes('/') || file !== file.toLowerCase()) {
      found.push(`route file "${file.slice(0, 40)}"`);
    }
  }
  if (new Set(workout.routeFiles).size !== workout.routeFiles.length) found.push('a file twice');
  for (const segment of workout.inlineRoutes) {
    const n = segment.lat.length;
    if (n === 0 || segment.lng.length !== n) found.push('inline segment lengths');
    if (segment.time !== undefined && segment.time.length !== n) found.push('inline time length');
    if (!segment.lat.every(Number.isFinite) || !segment.lng.every(Number.isFinite)) {
      found.push('inline coordinate');
    }
    if (segment.time !== undefined && !segment.time.every(Number.isFinite)) {
      found.push('inline time');
    }
  }
  return found;
}

const MODERN_BLOCK =
  '<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="31.5" durationUnit="min" sourceName="Zoë’s Apple Watch" sourceVersion="10.4" device="&lt;&lt;HKDevice: 0x283c7b520&gt;, name:Apple Watch&gt;" creationDate="2024-05-01 08:06:45 +0200" startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 08:06:40 +0200">\n' +
  '  <MetadataEntry key="HKIndoorWorkout" value="0"/>\n' +
  '  <MetadataEntry key="HKTimeZone" value="Europe/Berlin"/>\n' +
  '  <WorkoutEvent type="HKWorkoutEventTypePause" date="2024-05-01 07:50:00 +0200"/>\n' +
  '  <WorkoutActivity uuid="A1" startDate="2024-05-01 07:35:10 +0200">\n' +
  '   <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" sum="99" unit="km"/>\n' +
  '   <MetadataEntry key="HKIndoorWorkout" value="1"/>\n  </WorkoutActivity>\n' +
  '  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" startDate="2024-05-01 07:35:10 +0200" startDate="2024-05-01 08:06:40 +0200" sum="5.01" unit="km"/>\n' +
  '  <WorkoutZoneGroup><WorkoutZone lowerBound="100" upperBound="120"/></WorkoutZoneGroup>\n' +
  '  <Record type="HKQuantityTypeIdentifierWorkoutEffortScore" value="6"><MetadataEntry key="HKIndoorWorkout" value="1"/></Record>\n' +
  '  <WorkoutRoute sourceName="Watch" startDate="2024-05-01 07:35:10 +0200">\n' +
  '   <MetadataEntry key="HKMetadataKeySyncVersion" value="2"/>\n' +
  '   <FileReference path="/workout-routes/route_2024-05-01_8.06am.gpx"/>\n  </WorkoutRoute>\n' +
  ' </Workout>';

const OLD_BLOCK =
  '<Workout workoutActivityType="HKWorkoutActivityTypeWalking" duration="20" durationUnit="min" totalDistance="1.2" totalDistanceUnit="mi" startDate="2018-05-01 07:35:10 +0200" endDate="2018-05-01 07:55:10 +0200">\n' +
  '  <WorkoutRoute sourceName="Watch">\n' +
  '   <Location date="2018-05-01 07:35:11 +0200" latitude="52.5001" longitude="13.4001" altitude="35" horizontalAccuracy="4.7" verticalAccuracy="3" course="90" speed="1.4"/>\n' +
  '   <Location date="2018-05-01 07:35:12 +0200" latitude="52.5002" longitude="13.4002" altitude="35" horizontalAccuracy="4.7" verticalAccuracy="3" course="90" speed="1.4"/>\n' +
  '   <Location date="2018-05-01 07:35:13 +0200" latitude="52.5003" longitude="13.4003" altitude="35" horizontalAccuracy="4.7" verticalAccuracy="3" course="90" speed="1.4"/>\n' +
  '  </WorkoutRoute>\n </Workout>';

/** Pieces of text that a parser might take for something they are not. */
const HOSTILE_TEXT = [
  '<Workout ',
  '</Workout>',
  '<',
  '>',
  '"',
  "'",
  '/>',
  '=',
  '<!--',
  '-->',
  '<![CDATA[',
  ']]>',
  '&',
  '&#0;',
  '&#xD800;',
  '&#1114112;',
  '&lt;Workout ',
  '\u0000',
  '�',
  '1e308',
  '1e-320',
  '-1',
  'NaN',
  'Infinity',
  '9'.repeat(300),
  '<FileReference path="/workout-routes/route_2024-05-01_8.06am.gpx"/>',
  '<FileReference path=""/>',
  '<Location latitude="1.5" longitude="2.5" date="2024-05-01 07:35:10 +0200"/>',
  '<Location latitude="91" longitude="1e999" horizontalAccuracy="-1"/>',
  '<WorkoutRoute>',
  '</WorkoutRoute>',
  '<MetadataEntry key="HKIndoorWorkout" value="1"/>',
  ' startDate="9999-12-31 23:59:59 -1200"',
  ' endDate="1970-01-01 00:00:00 +1400"',
  ' startDate="2024-02-30 07:00:00 +0200"',
  ' duration="1e308" durationUnit="min"',
  ' duration="1e306" durationUnit="hr"',
  ' totalDistance="1e308" totalDistanceUnit="mi"',
  ' __proto__="x"',
  ' constructor="y" toString="z" hasOwnProperty="w"',
  ' workoutActivityType=""',
];

/** `text` with one to four random injuries: cuts, repeats, swaps, insertions, overwritten bytes. */
function mutated(text: string, rand: () => number, protectedPrefix = 0): string {
  let out = text;
  const at = (): number => protectedPrefix + below(rand, Math.max(1, out.length - protectedPrefix));
  for (let n = 1 + below(rand, 4); n > 0; n--) {
    const from = at();
    const length = 1 + below(rand, rand() < 0.7 ? 12 : 300);
    switch (below(rand, 7)) {
      case 0:
        out = out.slice(0, from) + out.slice(from + length);
        break;
      case 1:
        out = out.slice(0, from) + out.slice(from, from + length) + out.slice(from);
        break;
      case 2:
        out = out.slice(0, from) + pick(HOSTILE_TEXT, rand) + out.slice(from);
        break;
      case 3:
        out = out.slice(0, from) + String.fromCharCode(below(rand, 0x250)) + out.slice(from + 1);
        break;
      case 4:
        out = out.slice(0, from);
        break;
      case 5: {
        const other = at();
        const piece = out.slice(other, other + length);
        out = out.slice(0, from) + piece + out.slice(from + length);
        break;
      }
      default:
        out = out.slice(0, from) + pick(HOSTILE_TEXT, rand) + out.slice(from + length);
        break;
    }
  }
  return out;
}

describe('readWorkoutBlock under attack', () => {
  it('reads the fixtures the mutations start from', () => {
    expect(readWorkoutBlock(MODERN_BLOCK)).toEqual({
      type: 'HKWorkoutActivityTypeRunning',
      startMs: utc(2024, 5, 1, 5, 35, 10) * 1000,
      endMs: utc(2024, 5, 1, 6, 6, 40) * 1000,
      durationS: 1890,
      distanceM: 5010,
      indoor: false,
      routeFiles: ['route_2024-05-01_8.06am.gpx'],
      inlineRoutes: [],
    });
    const old = readWorkoutBlock(OLD_BLOCK);
    expect(old?.distanceM).toBeCloseTo(1931.2128, 6);
    expect(old?.inlineRoutes).toEqual([
      {
        lat: [52.5001, 52.5002, 52.5003],
        lng: [13.4001, 13.4002, 13.4003],
        time: [0, 1, 2].map((i) => utc(2018, 5, 1, 5, 35, 11) + i),
      },
    ]);
  });

  it('never throws and never returns a number that is none, for hundreds of damaged workouts', () => {
    const rand = seeded(3);
    for (let variant = 0; variant < 800; variant++) {
      const block = mutated(pick([MODERN_BLOCK, OLD_BLOCK], rand), rand);
      let workout: AppleWorkout | undefined;
      expect(() => {
        workout = readWorkoutBlock(block);
      }, `variant ${variant}`).not.toThrow();
      if (workout) expect(workoutProblems(workout), `variant ${variant}:\n${block}`).toEqual([]);
    }
  });

  it.each([
    ['duration="1e308" durationUnit="min"', 'durationS'],
    ['duration="1e306" durationUnit="hr"', 'durationS'],
    ['totalDistance="1e308" totalDistanceUnit="km"', 'distanceM'],
    ['totalDistance="1e306" totalDistanceUnit="mi"', 'distanceM'],
  ] as const)('does not turn %s into an infinite amount', (attrs, key) => {
    // 1e308 is a number; 1e308 minutes in seconds is not one any more.
    const workout = readWorkoutBlock(
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" ${attrs} startDate="2024-05-01 07:35:10 +0200"/>`,
    );
    expect(workout?.[key]).toBeUndefined();
    expect(workout && workoutProblems(workout)).toEqual([]);
  });

  it('does not put the end of a workout beyond the calendar because of an absurd duration', () => {
    // 1e305 seconds after the start is still a finite number of milliseconds, but no date. A
    // workout that ends there would count as still going on for every route recorded after it
    // began, and so give them its sport. The end is left unknown instead.
    const workout = readWorkoutBlock(
      '<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="1e305" durationUnit="s" startDate="2024-05-01 07:35:10 +0200"/>',
    );
    expect(workout?.startMs).toBe(utc(2024, 5, 1, 5, 35, 10) * 1000);
    expect(workout?.endMs).toBeNaN();
  });

  it('adds up statistics without ever reaching infinity', () => {
    const statistic =
      '<WorkoutStatistics type="HKQuantityTypeIdentifierDistanceCycling" sum="1e305" unit="km"/>';
    const workout = readWorkoutBlock(
      `<Workout workoutActivityType="HKWorkoutActivityTypeCycling" startDate="2024-05-01 07:35:10 +0200">${statistic.repeat(5)}</Workout>`,
    );
    expect(workout && workoutProblems(workout)).toEqual([]);
  });

  it('is not fooled by attributes named like parts of every JavaScript object', () => {
    const workout = readWorkoutBlock(
      '<Workout __proto__="polluted" constructor="c" toString="t" valueOf="v" hasOwnProperty="h" ' +
        'workoutActivityType="HKWorkoutActivityTypeHiking" startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 09:35:10 +0200">' +
        '<MetadataEntry __proto__="x" key="HKIndoorWorkout" value="1"/>' +
        '<FileReference __proto__="y" path="/workout-routes/__proto__"/>' +
        '<FileReference path="/workout-routes/constructor"/></Workout>',
    );
    expect(workout).toMatchObject({
      type: 'HKWorkoutActivityTypeHiking',
      indoor: true,
      durationS: 7200,
      routeFiles: ['__proto__', 'constructor'],
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.toString.call({})).toBe('[object Object]');
  });

  it('reads the same instants whatever offset an export prints them with', () => {
    const rand = seeded(4);
    const offsets = [-720, -570, -420, -210, 0, 60, 120, 330, 345, 525, 765, 840];
    for (let variant = 0; variant < 200; variant++) {
      const start = utc(2015, 1, 1) + below(rand, 12 * 365 * 86400);
      const end = start + 60 + below(rand, 6 * 3600);
      const [first, second] = [pick(offsets, rand), pick(offsets, rand)].map((offsetMinutes) =>
        readWorkoutBlock(workoutXml({ start, end, offsetMinutes, routes: ['r.gpx'] }).trim()),
      );
      expect(first, `variant ${variant}`).toEqual(second);
      expect(first).toMatchObject({ startMs: start * 1000, endMs: end * 1000 });
    }
  });

  it('reads a workout that a tool rewrote: other quotes, other order, explicit end tags, CRLF', () => {
    const rewritten =
      "<Workout\r\n\tendDate='2024-05-01 08:06:40 +0200'\r\n\tstartDate='2024-05-01 07:35:10 +0200'\r\n" +
      "\tdurationUnit='min' duration='31.5'\r\n\tworkoutActivityType='HKWorkoutActivityTypeRunning'\r\n>\r\n" +
      "\t<MetadataEntry value='1' key='HKIndoorWorkout'></MetadataEntry>\r\n" +
      "\t<WorkoutStatistics unit='mi' sum='3.1' type='HKQuantityTypeIdentifierDistanceWalkingRunning'></WorkoutStatistics>\r\n" +
      "\t<WorkoutRoute>\r\n\t\t<FileReference path='/workout-routes/Route_2024-05-01_8.06AM.GPX'></FileReference>\r\n\t</WorkoutRoute>\r\n" +
      '</Workout>';
    expect(readWorkoutBlock(rewritten)).toEqual({
      type: 'HKWorkoutActivityTypeRunning',
      startMs: utc(2024, 5, 1, 5, 35, 10) * 1000,
      endMs: utc(2024, 5, 1, 6, 6, 40) * 1000,
      durationS: 1890,
      distanceM: 3.1 * 1609.344,
      indoor: true,
      routeFiles: ['route_2024-05-01_8.06am.gpx'],
      inlineRoutes: [],
    });
  });

  it('reads megabytes of unclosed and unopened elements in a workout in linear time', async () => {
    // 2 MB each of elements that never end and of end tags that match nothing, at full size.
    const blockOf = (scale: number): string =>
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning">${'<ab>'.repeat(5 * scale)}${'</cd>'.repeat(4 * scale)}<FileReference path="x.gpx"/>`;
    const SCALE = 102_400;
    const block = blockOf(SCALE);
    expect(readWorkoutBlock(block)?.routeFiles).toEqual(['x.gpx']);
    // Linear: 64 times the block, about 64 times the work, not 64 x 64 times.
    const cost = await growth(
      [SCALE / 64, SCALE],
      (scale) => (scale === SCALE ? block : blockOf(scale)),
      readWorkoutBlock,
      2,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });
});

describe('parseAppleDate under attack', () => {
  it('agrees with the calendar for hundreds of dates and every offset in use', () => {
    const rand = seeded(5);
    // UTC offsets in use around the world (and some that were), in minutes.
    const offsets = [
      -720, -660, -570, -480, -210, -180, 0, 60, 210, 270, 330, 345, 390, 525, 630, 765, 840,
    ];
    for (let variant = 0; variant < 500; variant++) {
      const instant = utc(1970, 1, 2) + below(rand, 130 * 365 * 86400);
      const offsetMinutes = pick(offsets, rand);
      const text = appleDate(instant, offsetMinutes);
      expect(parseAppleDate(text), text).toBe(instant * 1000);
    }
  });

  it.each([
    ['2024-02-29 12:00:00 +0000', utc(2024, 2, 29, 12)],
    ['2000-02-29 00:00:00 +0000', utc(2000, 2, 29)],
    ['2024-12-31 23:59:59 -1200', utc(2025, 1, 1, 11, 59, 59)],
    ['2025-01-01 00:00:00 +1400', utc(2024, 12, 31, 10)],
    ['2024-03-31 02:30:00 +0100', utc(2024, 3, 31, 1, 30)], // a time that never was on the wall clock
    ['1970-01-01 00:00:00 +0000', 0],
    ['1970-01-01 00:00:00 +0100', -3600],
    ['9999-12-31 23:59:59 -1200', utc(9999, 12, 31, 23, 59, 59) + 12 * 3600],
  ])('reads %s', (text, seconds) => {
    expect(parseAppleDate(text)).toBe(seconds * 1000);
  });

  it.each([
    '2023-02-29 12:00:00 +0000',
    '1900-02-29 12:00:00 +0000',
    '2024-04-31 12:00:00 +0000',
    '2024-00-10 12:00:00 +0000',
    '2024-13-10 12:00:00 +0000',
    '2024-05-00 12:00:00 +0000',
    '2024-05-01 24:00:00 +0000',
    '2024-05-01 12:60:00 +0000',
    '2024-05-01 12:00:60 +0000',
    '2024-05-01 12:00:00 +1500',
    '2024-05-01 12:00:00 +0160',
    '0024-05-01 12:00:00 +0000',
    '٢٠٢٤-٠٥-٠١ ١٢:٠٠:٠٠ +٠٠٠٠', // digits, but not the ones the format is written in
    '2024-05-01 12:00:00 +0000 2024-05-01 12:00:00 +0000',
    `2024-05-01 12:00:00 +0000${' '.repeat(100)}`,
    '2024-05-01\n12:00:00 +0000',
    '-2024-05-01 12:00:00 +0000',
    '2024-05-01 12:00:00 +00:00:00',
  ])('refuses %j', (text) => {
    expect(parseAppleDate(text)).toBeNaN();
  });

  it('answers with an instant or with NaN, never with an exception or infinity', () => {
    const rand = seeded(6);
    const alphabet = '0123456789-+: TZtz.,eE\u0000\n９';
    for (let variant = 0; variant < 3000; variant++) {
      let text = '2024-05-01 07:35:10 +0200';
      for (let n = 1 + below(rand, 3); n > 0; n--) {
        const at = below(rand, text.length + 1);
        const ch = alphabet.charAt(below(rand, alphabet.length));
        text =
          rand() < 0.5
            ? text.slice(0, at) + ch + text.slice(at + 1)
            : text.slice(0, at) + ch + text.slice(at);
      }
      const ms = parseAppleDate(text);
      if (!Number.isNaN(ms)) {
        expect(Number.isFinite(ms), JSON.stringify(text)).toBe(true);
        // Whatever it was read as lies within the years the calendar arithmetic is meant for.
        expect(ms, JSON.stringify(text)).toBeGreaterThan(utc(-1, 1, 1) * 1000);
        expect(ms, JSON.stringify(text)).toBeLessThan(utc(10001, 1, 1) * 1000);
      }
    }
    for (const junk of [undefined, '', ' ', '\u0000', 'x'.repeat(10_000), '2'.repeat(64)]) {
      expect(parseAppleDate(junk)).toBeNaN();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// isAppleHealthExport
// ---------------------------------------------------------------------------------------------

function namesOnly(names: readonly string[]): ZipArchive {
  const untouchable = (): never => {
    throw new Error('test bug: the content of the archive was read');
  };
  return {
    entries: names.map((name) => ({
      name,
      compressedSize: 100,
      uncompressedSize: 1000,
      isDirectory: name.endsWith('/'),
    })),
    read: untouchable,
    stream: untouchable,
  };
}

describe('isAppleHealthExport under attack', () => {
  it.each([
    [['workout-routes/.gpx'], false], // a hidden file, not a route
    [['workout-routes/'], false],
    [['workout-routes.gpx'], false],
    [['my-workout-routes/a.gpx'], false],
    [['workout-routes-old/a.gpx'], false],
    [['workout-routes'], false],
    [['a/workout-routes/b/c.gpx'], true],
    [['//workout-routes//a.gpx'], true],
    [['WORKOUT-ROUTES/A.GPX'], true],
    [['workout-routes/a.gpx.gz'], false],
    [['workout-routes/a.gpx/'], false], // a folder, whatever it is called
    [['export.xml'], false],
    [['export.xml', 'export_cda.xml'], true],
    [['a/export.xml', 'b/export_cda.xml'], false],
    [['x/eksport.xml', 'x/electrocardiograms/ecg_2024-01-01.csv'], true],
    [['x/eksport.xml', 'y/electrocardiograms/ecg_2024-01-01.csv'], false],
    [['electrocardiograms/export.xml'], false],
    [['__proto__/export.xml', '__proto__/export_cda.xml'], true],
    [['constructor', 'toString', '__proto__', 'hasOwnProperty'], false],
    [[''], false],
    [[], false],
  ] as [string[], boolean][])('%j: %s', (names, expected) => {
    expect(isAppleHealthExport(namesOnly(names))).toBe(expected);
  });

  it('decides about an index of 300,000 absurd names at once', async () => {
    const rand = seeded(7);
    const parts = [
      'workout-routes',
      'electrocardiograms',
      '..',
      '.',
      '',
      'a',
      '__MACOSX',
      '.x',
      'export.xml',
      'export_cda.xml',
      'r.gpx',
      'é'.repeat(50),
    ];
    const index = (count: number): string[] => {
      const names: string[] = [];
      for (let i = 0; i < count; i++) {
        let name = '';
        for (let n = 1 + below(rand, 6); n > 0; n--)
          name += `${pick(parts, rand)}${rand() < 0.9 ? '/' : ''}`;
        names.push(name);
      }
      return names;
    };
    const COUNT = 307_200;
    const names = index(COUNT);
    expect(
      typeof isAppleHealthExport(
        namesOnly([...names, `${'a/'.repeat(30_000)}x.xml`, 'x'.repeat(65_535)]),
      ),
    ).toBe('boolean');
    // "At once": every name is looked at a fixed number of times, however many there are. 64
    // times the names then cost about 64 times as much; comparing names with each other would
    // cost 64 x 64 times as much.
    const cost = await growth(
      [COUNT / 64, COUNT],
      (count) => namesOnly(count === COUNT ? names : index(count)),
      isAppleHealthExport,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });
});

// ---------------------------------------------------------------------------------------------
// Archives that are cut off, damaged, or lie about themselves
// ---------------------------------------------------------------------------------------------

/** Changes the entry of `memberName` in the archive's index (the "central directory"). */
function withIndexEntry(
  zip: Uint8Array,
  memberName: string,
  change: (view: DataView, at: number) => void,
): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  const name = strToU8(memberName);
  for (let at = 0; at + 46 + name.length <= out.length; at++) {
    if (view.getUint32(at, true) !== 0x02014b50) continue; // not an index record
    if (view.getUint16(at + 28, true) !== name.length) continue;
    if (name.every((byte, k) => out[at + 46 + k] === byte)) {
      change(view, at);
      return out;
    }
  }
  throw new Error(`test bug: no member "${memberName}"`);
}

/** Offsets of the fields of an index record. */
const INDEX_METHOD = 10;
const INDEX_COMPRESSED_SIZE = 20;
const INDEX_UNCOMPRESSED_SIZE = 24;

/** Opens what may no longer be an archive, and imports it if it still is one. */
async function importIfItOpens(bytes: Uint8Array): Promise<Recording | undefined> {
  let zip: ZipArchive;
  try {
    zip = await openBytes(bytes);
  } catch {
    return undefined; // refused by the ZIP reader, as it should be: not this module's business
  }
  expect(typeof isAppleHealthExport(zip)).toBe('boolean');
  return run(zip);
}

describe('importAppleHealthExport: damaged archives', () => {
  const XML_NAME = 'apple_health_export/export.xml';
  const RUN_ROUTE = 'apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx';
  /** An XML large enough that its compressed data spans several of the unpacker's reads. */
  const bigXml = (): string => exportXml(smallWorkouts(), 4000);

  it('reads the undamaged archive, deflated or stored, with or without sizes up front', async () => {
    expectSmallExport(await run(await archive(smallFiles())), 'deflated');
    expectSmallExport(await run(await archive(smallFiles(), 0)), 'stored');
    expectSmallExport(await run(await archive(smallFiles(bigXml()), 1)), 'large XML');

    // Written as a stream, the way the phone does: sizes follow each member's data. One member
    // deflated, the next stored.
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const zip = new Zip((err, chunk) => {
      if (err) throw err;
      parts.push(chunk.slice());
    });
    for (const [index, [name, content]] of Object.entries(smallFiles()).entries()) {
      const member =
        index % 2 === 0 ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
      zip.add(member);
      member.push(typeof content === 'string' ? strToU8(content) : content, true);
    }
    zip.end();
    expectSmallExport(await run(await openZip(new Blob(parts))), 'streamed');
  });

  it('survives an archive cut off anywhere', async () => {
    const bytes = zipBytes(smallFiles());
    let opened = 0;
    for (let length = 0; length < bytes.length; length += 41) {
      const rec = await importIfItOpens(bytes.slice(0, length));
      if (rec) {
        opened++;
        expect(problems(rec), `cut at ${length}`).toEqual([]);
      }
    }
    // Without its end an archive has no index: the reader refuses it before the importer sees it.
    expect(opened).toBe(0);
  });

  it('survives an archive whose beginning is missing', async () => {
    // The index is intact, but everything it points to has moved or is gone.
    const bytes = zipBytes(smallFiles());
    for (const missing of [1, 4, 30, 100, 1000, 3000, bytes.length - 600]) {
      const rec = await importIfItOpens(bytes.slice(missing));
      if (rec) {
        expect(problems(rec), `first ${missing} bytes missing`).toEqual([]);
        expect(rec.skips.length, `first ${missing} bytes missing`).toBeGreaterThan(0);
      }
    }
  });

  it('survives a hole anywhere in the archive', async () => {
    const bytes = zipBytes(smallFiles(bigXml()), 6);
    const rand = seeded(8);
    let opened = 0;
    for (let variant = 0; variant < 120; variant++) {
      const damaged = bytes.slice();
      const from = below(rand, bytes.length);
      const length = 1 + below(rand, rand() < 0.5 ? 16 : 2000);
      // Half of the holes are zeros (a sector that was never written), half are noise.
      const noise = rand() < 0.5;
      for (let i = from; i < Math.min(bytes.length, from + length); i++) {
        damaged[i] = noise ? below(rand, 256) : 0;
      }
      const rec = await importIfItOpens(damaged);
      if (!rec) continue;
      opened++;
      // (That every point which comes out is a point of the archive cannot be asked for here: the
      // archive reader does not compare unpacked data with its checksum, so a hole that happens
      // to leave the compressed stream valid comes out as different text.)
      expect(problems(rec), `variant ${variant}`).toEqual([]);
    }
    expect(opened).toBeGreaterThan(60);
  });

  it('survives random damage to the index of the archive', async () => {
    const bytes = zipBytes(smallFiles());
    // The index is the last part of the file: about 100 bytes per member plus the end record.
    const indexLength = 6 * 120 + 22;
    const rand = seeded(9);
    let opened = 0;
    for (let variant = 0; variant < 300; variant++) {
      const damaged = bytes.slice();
      for (let n = 1 + below(rand, 4); n > 0; n--) {
        damaged[bytes.length - 1 - below(rand, indexLength)] = below(rand, 256);
      }
      const rec = await importIfItOpens(damaged);
      if (!rec) continue;
      opened++;
      expect(problems(rec), `variant ${variant}`).toEqual([]);
    }
    expect(opened).toBeGreaterThan(100);
  });

  it('reads the XML whatever size the index claims for it', async () => {
    const bytes = zipBytes(smallFiles());
    for (const claimed of [0, 1, 0x7fffffff, 0xfffffffe]) {
      const lying = withIndexEntry(bytes, XML_NAME, (view, at) =>
        view.setUint32(at + INDEX_UNCOMPRESSED_SIZE, claimed, true),
      );
      const rec = await run(await openBytes(lying));
      expectSmallExport(rec, `claimed ${claimed}`);
    }
  });

  it('falls back to the routes alone when the index points beyond the end of the file for the XML', async () => {
    const lying = withIndexEntry(zipBytes(smallFiles()), XML_NAME, (view, at) =>
      view.setUint32(at + INDEX_COMPRESSED_SIZE, 0x7fffffff, true),
    );
    const rec = await run(await openBytes(lying));
    expect(problems(rec)).toEqual([]);
    expect(rec.skips).toHaveLength(1);
    expect(rec.skips[0]?.name).toBe(XML_NAME);
    expect(rec.skips[0]?.reason).toBe(
      'Workout types could not be read, so they were guessed from pace',
    );
    expect(rec.activities.map((a) => [a.sourceId, a.sport, pointCount(a)])).toEqual([
      ['route-route_2024-05-01_8.06am', undefined, 12],
      ['route-route_2024-05-03_4.30pm', undefined, 12],
      ['route-route_2024-05-03_5.10pm', undefined, 12],
      ['route-route_2024-05-04_11.45am', undefined, 12],
    ]);
  });

  it('reads a route whatever size the index claims for it, within reason', async () => {
    const bytes = zipBytes(smallFiles());
    for (const claimed of [0, 1, 500, 5_000_000]) {
      const lying = withIndexEntry(bytes, RUN_ROUTE, (view, at) =>
        view.setUint32(at + INDEX_UNCOMPRESSED_SIZE, claimed, true),
      );
      expectSmallExport(await run(await openBytes(lying)), `claimed ${claimed}`);
    }
  });

  it('says so, once, when a route is claimed to be enormous, cut off or packed in an unknown way', async () => {
    const bytes = zipBytes(smallFiles());
    const cases: [string, (view: DataView, at: number) => void, RegExp][] = [
      [
        'enormous',
        (view, at) => view.setUint32(at + INDEX_UNCOMPRESSED_SIZE, 0x7fffffff, true),
        /^Too large to import/,
      ],
      [
        'cut off',
        (view, at) => view.setUint32(at + INDEX_COMPRESSED_SIZE, 0x7fffffff, true),
        /is cut off/,
      ],
      ['unknown packing', (view, at) => view.setUint16(at + INDEX_METHOD, 93, true), /Zstandard/],
    ];
    for (const [name, change, reason] of cases) {
      const rec = await run(await openBytes(withIndexEntry(bytes, RUN_ROUTE, change)));
      expect(problems(rec), name).toEqual([]);
      expect(rec.skips, name).toHaveLength(1);
      expect(rec.skips[0]?.name, name).toBe(RUN_ROUTE);
      expect(rec.skips[0]?.reason, name).toMatch(reason);
      // The run is neither drawn nor called "without a GPS route": its route is there, unreadable.
      expect(
        rec.activities.map((a) => a.sourceId),
        name,
      ).toEqual([workoutId(RIDE), 'route-route_2024-05-04_11.45am', workoutId(HIKE)]);
    }
  });

  it('does not unpack a route that turns out to be far larger than the index said', async () => {
    // The index says 1000 bytes; what unpacks is more than the importer accepts for a route
    // file. (The archive reader itself gives up only at twice that.)
    const huge = new Uint8Array(130 * 1024 * 1024);
    const zip = fakeArchive([
      { name: 'workout-routes/route_bomb.gpx', bytes: () => huge, size: 1000 },
      {
        name: 'workout-routes/route_fine.gpx',
        bytes: () => encoder.encode(routeGpx({ start: RUN.start, lat: RUN_LAT })),
      },
    ]);
    // Every byte that becomes text goes through a TextDecoder.
    let largestDecode = 0;
    const decode = TextDecoder.prototype.decode;
    vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (
      this: TextDecoder,
      input,
      options,
    ) {
      largestDecode = Math.max(largestDecode, input?.byteLength ?? 0);
      return decode.call(this, input, options);
    });
    const rec = await run(zip);
    expect(largestDecode).toBeLessThan(1024 * 1024);
    expect(rec.skips).toEqual([
      {
        name: 'workout-routes/route_bomb.gpx',
        reason: 'Too large to import (130 MB; the limit is 128 MB)',
      },
    ]);
    expect(rec.activities.map((a) => a.sourceId)).toEqual(['route-route_fine']);
  });

  it('copes with two members of the same name', async () => {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const zip = new Zip((err, chunk) => {
      if (err) throw err;
      parts.push(chunk.slice());
    });
    const add = (name: string, content: string): void => {
      const member = new ZipDeflate(name, { level: 6 });
      zip.add(member);
      member.push(strToU8(content), true);
    };
    const route = 'apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx';
    add(route, routeGpx({ start: RUN.start + 2, lat: RUN_LAT }));
    add(XML_NAME, exportXml([workoutXml({ ...RUN, routes: ['route_2024-05-01_8.06am.gpx'] })]));
    add(XML_NAME, exportXml([]));
    add(route, routeGpx({ start: RUN.start + 2, lat: RIDE_LAT_1 }));
    zip.end();
    const rec = await run(await openZip(new Blob(parts)));
    expect(problems(rec)).toEqual([]);
    // The workout gets one of the two; the other is not lost, and nothing is counted twice.
    expect(rec.activities.map((a) => a.sourceId)).toEqual([
      workoutId(RUN),
      'route-route_2024-05-01_8.06am',
    ]);
    expect(latitudes(rec.activities)).toEqual(new Set([RUN_LAT, RIDE_LAT_1]));
  });
});

// ---------------------------------------------------------------------------------------------
// Content that is damaged, mutated at random
// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: damaged content', () => {
  it('imports every route whatever hundreds of mutations make of the XML', async () => {
    const good = exportXml(smallWorkouts(), 5);
    const rand = seeded(10);
    // The yardstick for what a variant may cost: the same export undamaged, read right after it.
    const intact = await archive(smallFiles(strToU8(good)), 1);
    let damagedMs = 0;
    let intactMs = 0;
    for (let variant = 0; variant < 400; variant++) {
      // Mostly the head is spared, so that the file is still recognised and its workouts matter.
      const text = mutated(good, rand, rand() < 0.85 ? XML_HEAD.length : 0);
      let xml: Uint8Array = strToU8(text);
      if (rand() < 0.3) {
        // Bytes that are not text at all.
        xml = xml.slice();
        for (let n = 1 + below(rand, 20); n > 0; n--) {
          xml[XML_HEAD.length + below(rand, Math.max(1, xml.length - XML_HEAD.length))] = below(
            rand,
            256,
          );
        }
      }
      const damaged = await archive(smallFiles(xml), 1);
      const before = cpuMs();
      const rec = await run(damaged);
      const between = cpuMs();
      await run(intact);
      intactMs += cpuMs() - between;
      damagedMs += between - before;
      expect(problems(rec), `variant ${variant}`).toEqual([]);
      // Whatever became of the workouts, no route of the archive is lost.
      const seen = latitudes(rec.activities);
      for (const lat of ALL_LATITUDES) {
        expect(seen.has(lat), `variant ${variant}: ${lat}`).toBe(true);
      }
      // The XML was unpacked without trouble, so there is nothing to tell the user.
      expect(rec.skips, `variant ${variant}`).toEqual([]);
    }
    // No damage makes the XML expensive to read: the damaged exports together cost no more
    // than ten times the undamaged one, read as often.
    expect(damagedMs).toBeLessThan(intactMs * 10);
  }, 120_000);

  it('imports the other routes whatever hundreds of mutations make of one route file', async () => {
    const good = routeGpx({ start: RUN.start + 2, lat: RUN_LAT });
    const baseline = await run(await archive(smallFiles()));
    const others = baseline.activities.filter((a) => a.sourceId !== workoutId(RUN));
    const rand = seeded(11);
    for (let variant = 0; variant < 300; variant++) {
      const files = smallFiles();
      let route: Uint8Array = strToU8(mutated(good, rand));
      if (rand() < 0.3) {
        route = route.slice();
        for (let n = 1 + below(rand, 20); n > 0; n--)
          route[below(rand, route.length)] = below(rand, 256);
      }
      files['apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx'] = route;
      const rec = await run(await archive(files, 1));
      expect(problems(rec), `variant ${variant}`).toEqual([]);
      expect(rec.skips, `variant ${variant}`).toEqual([]);
      // The run comes out with what is left of its route, or as a run without one; never twice.
      const runs = rec.activities.filter((a) => a.sourceId === workoutId(RUN));
      expect(runs, `variant ${variant}`).toHaveLength(1);
      expect(runs[0]?.sport, `variant ${variant}`).toBe('run');
      expect(
        rec.activities.filter((a) => a.sourceId !== workoutId(RUN)),
        `variant ${variant}`,
      ).toEqual(others);
    }
  }, 120_000);

  it('reads route files in other encodings and with other line ends', async () => {
    const gpx = routeGpx({ start: RUN.start + 2, lat: RUN_LAT });
    const utf16 = new Uint8Array(2 + gpx.length * 2);
    utf16.set([0xff, 0xfe]);
    for (let i = 0; i < gpx.length; i++) {
      utf16[2 + i * 2] = gpx.charCodeAt(i) & 0xff;
      utf16[3 + i * 2] = gpx.charCodeAt(i) >> 8;
    }
    const variants: [string, string | Uint8Array][] = [
      ['a byte-order mark', `﻿${gpx}`],
      ['CRLF', gpx.replace(/\n/g, '\r\n')],
      ['blank lines first', `\n\n  ${gpx}`],
      ['UTF-16', utf16],
      ['no line ends at all', gpx.replace(/\n/g, '')],
    ];
    for (const [name, content] of variants) {
      const files = smallFiles();
      files['apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx'] = content;
      expectSmallExport(await run(await archive(files)), name);
    }
  });

  it('reads an XML that a tool rewrote: CRLF, tabs, other quotes, a byte-order mark', async () => {
    const xml = `﻿${exportXml(smallWorkouts())}`
      .replace(/\n/g, '\r\n')
      .replace(/^ +/gm, '\t')
      .replace(/<Workout /g, '<Workout\r\n\t\t')
      .replace(/"/g, "'");
    expectSmallExport(await run(await archive(smallFiles(xml))));
  });
});

// ---------------------------------------------------------------------------------------------
// Joins: which route goes with which workout
// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: routes and workouts that could be mixed up', () => {
  it('joins by the file name as it is written, entities and case included', async () => {
    const run1 = { start: utc(2024, 7, 1, 6), end: utc(2024, 7, 1, 7) };
    const run2 = { start: utc(2024, 7, 2, 6), end: utc(2024, 7, 2, 7) };
    const run3 = { start: utc(2024, 7, 3, 6), end: utc(2024, 7, 3, 7) };
    const rec = await run(
      await archive({
        'export/eksport.xml': exportXml([
          workoutXml({ ...run1, routes: ['Tom &amp; Zoë&apos;s run.gpx'] }),
          workoutXml({ ...run2, routes: ['ROUTE_2024-07-02_9.00AM.GPX'] }),
          // A name that only differs in what follows its last dot is another file.
          workoutXml({ ...run3, routes: ['route_2024-07-03_9.00am.gpx.bak'] }),
        ]),
        "export/workout-routes/Tom & Zoë's run.gpx": routeGpx({ start: run1.start, lat: 50.1 }),
        'export/workout-routes/route_2024-07-02_9.00am.gpx': routeGpx({
          start: run2.start,
          lat: 50.2,
        }),
        'export/workout-routes/route_2024-07-03_9.00am.gpx': routeGpx({
          start: run3.start,
          lat: 50.3,
        }),
      }),
    );
    expect(problems(rec)).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, a.sport, [...latitudes([a])]])).toEqual([
      [workoutId(run1), 'run', [50.1]],
      [workoutId(run2), 'run', [50.2]],
      // Not named by its workout, but recorded while it was on: its type is known all the same.
      ['route-route_2024-07-03_9.00am', 'run', [50.3]],
    ]);
  });

  it('gives a workout the route file that lies next to its XML, not a namesake from another export', async () => {
    // Two exports zipped into one archive, as someone tidying up a folder of old exports would.
    // Route files are named after the minute a route ended, so different routes of two phones
    // (or of two time zones) can carry the same name.
    const morning = { start: utc(2024, 7, 1, 6), end: utc(2024, 7, 1, 7) };
    const name = 'route_2024-07-01_9.00am.gpx';
    for (const order of ['other export first', 'other export last']) {
      const mine: Files = {
        'mine/apple_health_export/export.xml': exportXml(
          [workoutXml({ ...morning, routes: [name] })],
          400,
        ),
        [`mine/apple_health_export/workout-routes/${name}`]: routeGpx({
          start: morning.start + 5,
          lat: 48.1,
        }),
      };
      const other: Files = {
        'other/apple_health_export/export.xml': exportXml([], 3),
        [`other/apple_health_export/workout-routes/${name}`]: routeGpx({
          start: morning.start + 9,
          lat: 35.7,
        }),
      };
      const files = order === 'other export first' ? { ...other, ...mine } : { ...mine, ...other };
      const rec = await run(await archive(files));
      expect(problems(rec), order).toEqual([]);
      const workout = rec.activities.find((a) => a.sourceId === workoutId(morning));
      expect([...latitudes(workout ? [workout] : [])], order).toEqual([48.1]);
      // The other export's route is imported too, on its own.
      expect(latitudes(rec.activities), order).toEqual(new Set([48.1, 35.7]));
    }
  });

  it('joins on the file name alone: folders and white space around it do not count, another name does', async () => {
    const day = (d: number) => ({ start: utc(2024, 8, d, 6), end: utc(2024, 8, d, 7) });
    const rec = await run(
      await archive({
        'apple_health_export/export.xml': exportXml([
          workoutXml({ type: 'Cycling', ...day(1), routes: ['route_2024-08-01_9.00am.gpx'] }),
          workoutXml({ type: 'Hiking', ...day(2), routes: ['route_2024-08-01_9.00am.gpx '] }),
          workoutXml({ type: 'Walking', ...day(3), routes: ['oute_2024-08-01_9.00am.gpx'] }),
          workoutXml({ type: 'Running', ...day(4), routes: ['route_2024-08-01_9.00am.gpx/'] }),
          workoutXml({ type: 'Running', ...day(5), routes: ['../route_2024-08-01_9.00am.gpx'] }),
        ]),
        'apple_health_export/workout-routes/route_2024-08-01_9.00am.gpx': routeGpx({
          start: day(1).start,
          lat: 47.5,
        }),
      }),
    );
    expect(problems(rec)).toEqual([]);
    // The second and the fifth workout name the same file as the first, in other words. The third
    // names a file that is not there, and the fourth names none at all.
    expect(rec.activities.map((a) => [a.sourceId, a.sport, pointCount(a)])).toEqual([
      [workoutId(day(1)), 'ride', 12],
      [workoutId(day(2)), 'hike', 12],
      [workoutId(day(5)), 'run', 12],
      [workoutId(day(3)), 'walk', 0],
    ]);
  });

  it('picks, for an unclaimed route, the workout a slow and simple search would pick', async () => {
    // The importer's search is checked against the obvious one: of all outdoor workouts without a
    // route of their own that were going on when the route began (a minute of slack either side),
    // the one that began closest to that moment.
    const rand = seeded(12);
    const types: [string, Sport][] = [
      ['Running', 'run'],
      ['Cycling', 'ride'],
      ['Walking', 'walk'],
      ['Hiking', 'hike'],
      ['Yoga', 'other'],
    ];
    const base = utc(2024, 9, 1);
    for (let variant = 0; variant < 40; variant++) {
      const workouts: { start: number; end: number; sport: Sport; indoor: boolean }[] = [];
      const xml: string[] = [];
      const starts = new Set<number>();
      for (let n = 3 + below(rand, 40); n > 0; n--) {
        // Workouts begin at seconds of the form 4k + 1 and routes at even seconds, so that no two
        // workouts are ever equally close to a route (their starts would have to add up to twice
        // the route's start, a multiple of four).
        const start = base + below(rand, 10_000) * 4 + 1;
        if (starts.has(start)) continue;
        starts.add(start);
        const end = start + pick([30, 600, 3600, 20_000, 80_000], rand) + below(rand, 300);
        const [type, sport] = pick(types, rand);
        const indoor = rand() < 0.15;
        workouts.push({ start, end, sport, indoor });
        xml.push(workoutXml({ type, start, end, indoor }));
      }
      const files: Files = { 'apple_health_export/export.xml': exportXml(xml, 2) };
      const expected: [string, Sport | undefined][] = [];
      for (let r = 0; r < 25; r++) {
        const first = base - 400 + below(rand, 21_000) * 2;
        let best: (typeof workouts)[number] | undefined;
        for (const workout of workouts) {
          if (workout.indoor || first < workout.start - 60 || first > workout.end + 60) continue;
          if (!best || Math.abs(first - workout.start) < Math.abs(first - best.start)) {
            best = workout;
          }
        }
        const name = `route_${String(r).padStart(2, '0')}`;
        files[`apple_health_export/workout-routes/${name}.gpx`] = routeGpx({
          start: first,
          points: 3,
          lat: 40 + r,
        });
        expected.push([`route-${name}`, best?.sport]);
      }
      const rec = await run(await archive(files, 1));
      expect(problems(rec), `variant ${variant}`).toEqual([]);
      expect(
        rec.activities.map((a) => [a.sourceId, a.sport]),
        `variant ${variant}`,
      ).toEqual(expected);
    }
  });

  it('matches a route file whose name was respelt by a file system by the time it was recorded', async () => {
    // A Mac that unpacks and re-packs an export may store accented names letter by letter ("e" +
    // accent). The XML still has them in one piece, so the names no longer match as text.
    const run1 = { start: utc(2024, 7, 1, 6), end: utc(2024, 7, 1, 7) };
    const composed = 'route_2024-07-01_9.00_após.gpx';
    const rec = await run(
      await archive({
        'apple_health_export/export.xml': exportXml([
          workoutXml({ type: 'Hiking', ...run1, routes: [composed] }),
        ]),
        'apple_health_export/export_cda.xml': '<ClinicalDocument/>',
        [`apple_health_export/workout-routes/${composed.normalize('NFD')}`]: routeGpx({
          start: run1.start + 4,
          lat: 38.7,
        }),
      }),
    );
    expect(problems(rec)).toEqual([]);
    expect(rec.activities).toHaveLength(1);
    expect(rec.activities[0]?.sport).toBe('hike');
    expect(pointCount(rec.activities[0])).toBe(12);
  });
});

// ---------------------------------------------------------------------------------------------
// The sink
// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: a sink that stops, fails or meddles', () => {
  it('emits nothing more once it is told to stop, whenever that is', async () => {
    const zip = await archive(smallFiles(exportXml(smallWorkouts(), 4000)), 1);
    let polls = 0;
    const full = await run(rechunked(zip, 8192), {
      cancelled() {
        polls++;
        return false;
      },
    });
    expectSmallExport(full);
    expect(polls).toBeGreaterThan(20);

    for (let stopAt = 0; stopAt < polls; stopAt++) {
      let asked = 0;
      let stopped = false;
      const after: string[] = [];
      const rec = recording();
      const sink: ImportSink = {
        activity(activity, source) {
          if (stopped) after.push('activity');
          return rec.sink.activity(activity, source);
        },
        skip(skip) {
          if (stopped) after.push('skip');
          rec.sink.skip(skip);
        },
        progress(progress) {
          if (stopped) after.push('progress');
          rec.sink.progress(progress);
        },
        cancelled() {
          if (asked++ >= stopAt) stopped = true;
          return stopped;
        },
      };
      await importAppleHealthExport(rechunked(zip, 8192), sink);
      expect(after, `stopped at poll ${stopAt}`).toEqual([]);
      expect(problems(rec), `stopped at poll ${stopAt}`).toEqual([]);
      // What came out before is the beginning of what would have come out.
      expect(rec.activities, `stopped at poll ${stopAt}`).toEqual(
        full.activities.slice(0, rec.activities.length),
      );
      expect(rec.skips).toEqual([]);
    }
  });

  it.each(['cancelled', 'progress'] as const)(
    'passes on a failure of the sink in %s() while the XML is read, instead of blaming the archive',
    async (method) => {
      // An XML that arrives in many small pieces.
      const xml = encoder.encode(exportXml(smallWorkouts(), 4000));
      const members: FakeMember[] = Object.entries(smallFiles()).map(([name, content]) => ({
        name,
        bytes: () => (typeof content === 'string' ? encoder.encode(content) : content),
      }));
      for (const member of members) {
        if (member.name !== 'apple_health_export/export.xml') continue;
        member.bytes = () => xml;
        member.chunks = function* () {
          for (let at = 0; at < xml.length; at += 4096) yield xml.subarray(at, at + 4096);
        };
      }
      // Time is under the test's control: every look at the clock is 100 ms after the last, so
      // that progress is due at every third piece.
      let clock = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => (clock += 100));
      // Fails once, in the middle of the scan, and never again.
      let calls = 0;
      const failOnce = (): void => {
        if (++calls === 5) throw new Error('the page was closed');
      };
      const rec = recording(
        method === 'cancelled'
          ? {
              cancelled() {
                failOnce();
                return false;
              },
            }
          : { progress: failOnce },
      );
      await expect(importAppleHealthExport(fakeArchive(members), rec.sink)).rejects.toThrow(
        'the page was closed',
      );
      expect(calls).toBe(5);
      expect(rec.skips).toEqual([]);
      expect(rec.activities).toEqual([]);
    },
  );

  it('hands out objects of its own: a sink may change them without changing the next import', async () => {
    const zip = await archive({
      ...smallFiles(
        exportXml([
          ...smallWorkouts(),
          // A workout from before 2019, with its route written into the XML.
          ` ${OLD_BLOCK}\n`,
        ]),
      ),
    });
    const meddle = (activity: ParsedActivity): void => {
      // Appending to a list that was frozen, or shared with the importer's own records, would
      // throw or show up in the second import.
      activity.segments.push({ lat: [0, 0], lng: [0, 0] });
      for (const segment of activity.segments) {
        segment.lat.reverse();
        segment.lat.push(99);
        segment.lng.length = 0;
        delete segment.time;
      }
      activity.sport = 'other';
      activity.sourceId = 'changed';
      activity.startTime = 0;
    };
    const pristine = await run(zip);
    const expected = structuredClone(pristine.activities);
    expect(expected).toHaveLength(5);
    const first = await run(zip, { activity: meddle });
    expect(first.skips).toEqual([]);
    const [second, third] = await Promise.all([run(zip, { activity: meddle }), run(zip)]);
    expect(second.skips).toEqual([]);
    expect(third.activities).toEqual(expected);
  });

  it('waits for a slow sink, also for the activities without a route at the end', async () => {
    const zip = await archive(smallFiles());
    const order: string[] = [];
    let open = 0;
    await importAppleHealthExport(zip, {
      async activity(activity) {
        expect(open).toBe(0);
        open++;
        order.push(`start ${activity.sourceId}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
        order.push(`end ${activity.sourceId}`);
        open--;
      },
      skip: () => {},
      progress: () => {},
    });
    expect(order).toHaveLength(8);
    expect(order.filter((_, i) => i % 2 === 0).every((line) => line.startsWith('start '))).toBe(
      true,
    );
  });
});

/** The same archive, but handing out its streams in pieces of `size` bytes. */
function rechunked(zip: ZipArchive, size: number): ZipArchive {
  return {
    entries: zip.entries,
    read: (entry) => zip.read(entry),
    async stream(entry, onChunk) {
      await zip.stream(entry, (chunk) => {
        for (let at = 0; at < chunk.length; at += size) {
          if (onChunk(chunk.subarray(at, at + size)) === false) return false;
        }
        return true;
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Enormous inputs
// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: enormous inputs', () => {
  const head = (): string => XML_HEAD;

  it('does not remember route file names by the million', async () => {
    // 2,500 workouts that each name 64 files with names as long as names get: 40 million
    // characters to remember, from an XML that packs down to a few megabytes. (200,000 such
    // workouts, which is how many the importer keeps at most, would come to three gigabytes.)
    // The names of real exports are 27 characters each, and a workout has one or two.
    const WORKOUTS = 2500;
    const first = { start: utc(2020, 1, 1, 6), end: utc(2020, 1, 1, 7) };
    const at = (i: number) => ({ start: first.start + i * 86400, end: first.end + i * 86400 });
    function* pieces(): Iterable<string> {
      yield head();
      for (let w = 0; w < WORKOUTS; w++) {
        const { start, end } = at(w);
        let block = ` <Workout workoutActivityType="HKWorkoutActivityTypeHiking" startDate="${appleDate(start)}" endDate="${appleDate(end)}">\n`;
        block += `  <FileReference path="/workout-routes/real_${w}.gpx"/>\n`;
        for (let r = 0; r < 63; r++) {
          block += `  <FileReference path="/workout-routes/${String(r).padStart(2, '0')}_${'n'.repeat(248)}.gpx"/>\n`;
        }
        yield `${block} </Workout>\n`;
      }
      yield XML_TAIL;
    }
    const last = WORKOUTS - 1;
    const zip = fakeArchive([
      { name: 'apple_health_export/export.xml', chunks: () => inChunks(pieces()) },
      {
        name: 'apple_health_export/workout-routes/real_0.gpx',
        bytes: () => encoder.encode(routeGpx({ start: at(0).start + 5, lat: 10 })),
      },
      {
        name: `apple_health_export/workout-routes/real_${last}.gpx`,
        bytes: () => encoder.encode(routeGpx({ start: at(last).start + 5, lat: 20 })),
      },
    ]);
    const rec = await run(zip);
    expect(problems(rec)).toEqual([]);
    // The report says that names were passed over, how many, and what became of those routes.
    expect(rec.skips).toEqual([
      {
        name: 'Apple Health export',
        reason:
          'Only so many names of route files can be kept: 97,207 more, in 1,519 workouts, were ' +
          'passed over (those routes are still imported, each on its own, matched to a workout ' +
          'by time where possible)',
      },
    ]);
    // Every route is imported, the early one with everything its workout says about it. The late
    // one's workout no longer had its file names remembered; it is recognised by its time instead.
    const withRoutes = rec.activities.filter((a) => pointCount(a) > 0);
    expect(withRoutes.map((a) => [a.sourceId, a.sport, [...latitudes([a])]])).toEqual([
      [workoutId(at(0)), 'hike', [10]],
      [`route-real_${last}`, 'hike', [20]],
    ]);
  }, 120_000);

  it('matches thousands of unclaimed routes against two hundred thousand workouts without delay', async () => {
    // Twenty years of workouts that name no route, and five thousand route files nobody names:
    // an archive in which every file reference is broken, say.
    const WORKOUTS = 200_000;
    const base = utc(2005, 1, 1);
    /** An export of `workouts` workouts and, if wanted, a route file for every fortieth. */
    const exportOf = (workouts: number, routes: boolean): ZipArchive => {
      function* pieces(): Iterable<string> {
        yield head();
        for (let w = 0; w < workouts; w++) {
          const start = base + w * 3000;
          yield ` <Workout workoutActivityType="HKWorkoutActivityType${w % 2 ? 'Running' : 'Walking'}" startDate="${appleDate(start)}" endDate="${appleDate(start + 1800)}"/>\n`;
        }
        yield XML_TAIL;
      }
      const members: FakeMember[] = [
        { name: 'apple_health_export/export.xml', chunks: () => inChunks(pieces()) },
      ];
      for (let r = 0; routes && r < workouts / 40; r++) {
        // Route r begins five minutes into workout 40 r + 1 (a run); every tenth begins in a gap.
        const workout = 40 * r + 1;
        const first = base + workout * 3000 + (r % 10 === 9 ? 2400 : 300);
        const bytes = encoder.encode(routeGpx({ start: first, points: 2, lat: 30 }));
        members.push({
          name: `apple_health_export/workout-routes/route_${String(r).padStart(5, '0')}.gpx`,
          bytes: () => bytes,
        });
      }
      return fakeArchive(members);
    };
    const ROUTES = WORKOUTS / 40;
    const withRoutes = exportOf(WORKOUTS, true);
    const withoutRoutes = exportOf(WORKOUTS, false);
    let rec = await run(withoutRoutes);
    expect(rec.activities).toEqual([]);
    const before = cpuMs();
    rec = await run(withRoutes);
    const between = cpuMs();
    await run(withoutRoutes);
    const readingAlone = cpuMs() - between;
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(ROUTES);
    expect(rec.activities.every((a, r) => a.sport === (r % 10 === 9 ? undefined : 'run'))).toBe(
      true,
    );
    // "Without delay": nearly all the work is reading the 200,000 workouts, which the same
    // export without its route files shows, read right afterwards. Reading and matching the
    // routes adds about a tenth to that. Looking at every workout for every route, as an
    // earlier version did, made it six times as much.
    expect(between - before).toBeLessThan(readingAlone * 3);
  }, 120_000);

  it('drops hundreds of thousands of workouts that cannot have a route as it reads them', async () => {
    const WORKOUTS = 307_200;
    const exportOf = (workouts: number): ZipArchive => {
      function* pieces(): Iterable<string> {
        yield head();
        for (let w = 0; w < workouts; w++) {
          yield ` <Workout workoutActivityType="HKWorkoutActivityTypeYoga" startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 08:35:10 +0200"><MetadataEntry key="HKIndoorWorkout" value="1"/></Workout>\n`;
        }
        yield workoutXml({ ...RUN, routes: ['route.gpx'] });
        yield XML_TAIL;
      }
      return fakeArchive([
        { name: 'apple_health_export/export.xml', chunks: () => inChunks(pieces()) },
        {
          name: 'apple_health_export/workout-routes/route.gpx',
          bytes: () => encoder.encode(routeGpx({ start: RUN.start, lat: RUN_LAT })),
        },
      ]);
    };
    const rec = await run(exportOf(WORKOUTS));
    // More than the importer keeps at most, and no word about a limit: none of these counted.
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, a.sport, pointCount(a)])).toEqual([
      [workoutId(RUN), 'run', 12],
    ]);
    // Dropped as they are read, they cost what reading them costs: 64 times as many, about 64
    // times the work. Keeping them and sorting them out afterwards would cost more than that.
    const cost = await growth([WORKOUTS / 64, WORKOUTS], exportOf, (zip) => run(zip), 1);
    expect(cost.ratio).toBeLessThan(proportional(64));
  }, 120_000);

  it('imports a day-long route written into the XML point by point', async () => {
    // 100,000 points at about 190 bytes each: one workout element of 19 MB, as exports from
    // before 2019 have them for a 24-hour race.
    const POINTS = 100_000;
    const start = utc(2018, 6, 1, 4);
    const exportOf = (points: number): ZipArchive => {
      function* pieces(): Iterable<string> {
        yield head();
        yield ` <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="1666.6" durationUnit="min" startDate="${appleDate(start)}" endDate="${appleDate(start + points)}">\n  <WorkoutRoute sourceName="Watch">\n`;
        for (let i = 0; i < points; i++) {
          yield `   <Location date="${appleDate(start + i)}" latitude="${(46 + i * 1e-6).toFixed(6)}" longitude="7.500000" altitude="512.3" horizontalAccuracy="${i % 1000 === 0 ? 165 : 4.7}" verticalAccuracy="3.2" course="12.5" speed="2.9"/>\n`;
        }
        yield '  </WorkoutRoute>\n </Workout>\n';
        yield XML_TAIL;
      }
      return fakeArchive([
        { name: 'apple_health_export/export.xml', chunks: () => inChunks(pieces()) },
        {
          name: 'apple_health_export/export_cda.xml',
          bytes: () => encoder.encode('<ClinicalDocument/>'),
        },
      ]);
    };
    const rec = await run(exportOf(POINTS));
    // One element of 19 MB costs what its length costs: 50 times the points, about 50 times
    // the work, not 50 x 50 times (as collecting it piece by piece into ever longer text would).
    const cost = await growth([POINTS / 50, POINTS], exportOf, (zip) => run(zip), 1);
    expect(cost.ratio).toBeLessThan(proportional(50));
    expect(problems(rec)).toEqual([]);
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(1);
    const [activity] = rec.activities;
    expect(activity).toMatchObject({ sport: 'run', startTime: start * 1000, detail: 'full' });
    // Every thousandth point was a guess from Wi-Fi and is left out.
    expect(pointCount(activity)).toBe(POINTS - POINTS / 1000);
    expect(activity?.segments[0]?.time?.[0]).toBe(start + 1);
  }, 120_000);

  it('reads thousands of routes without the XML, in the order of their names', async () => {
    const ROUTES = 3000;
    const files: Files = {};
    for (let r = ROUTES - 1; r >= 0; r--) {
      files[`workout-routes/route_${String(r).padStart(4, '0')}.gpx`] = routeGpx({
        start: utc(2024, 1, 1) + r * 3600,
        points: 2,
        lat: 45,
      });
    }
    const rec = await run(await archive(files, 1));
    expect(problems(rec)).toEqual([]);
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => a.sourceId)).toEqual(
      Array.from({ length: ROUTES }, (_, r) => `route-route_${String(r).padStart(4, '0')}`),
    );
    expect(rec.progress[rec.progress.length - 1]).toEqual({
      label: ROUTES_LABEL,
      done: ROUTES,
      total: ROUTES,
    });
    // Progress is for people: a few reports a second, not one per file.
    expect(rec.progress.length).toBeLessThan(ROUTES / 2);
  }, 120_000);
});
