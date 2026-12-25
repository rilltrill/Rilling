import { Zip, ZipDeflate, strToU8, zipSync } from 'fflate';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ParsedActivity, SourceKind } from '../../types';
import {
  APPLE_HEALTH_LIMITS,
  importAppleHealthExport,
  isAppleHealthExport,
  parseAppleDate,
  readWorkoutBlock,
} from '../appleHealth';
import type { AppleHealthLimits } from '../appleHealth';
import type { ImportProgress, ImportSink, ImportSkip, ZipArchive, ZipEntry } from '../types';
import { ZipError, openZip } from '../zip';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// ---------------------------------------------------------------------------------------------
// Fixtures: everything an export consists of, written the way the Health app writes it
// ---------------------------------------------------------------------------------------------

const SCAN_LABEL = 'Scanning Apple Health records';
const ROUTES_LABEL = 'Reading workout routes';
const DEVICE =
  '&lt;&lt;HKDevice: 0x283c7b520&gt;, name:Apple Watch, manufacturer:Apple Inc., model:Watch, hardware:Watch6,2, software:10.4&gt;';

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

function isoTime(epochS: number): string {
  return new Date(epochS * 1000).toISOString().replace('.000Z', 'Z');
}

interface RouteSpec {
  /** Time of the first point, epoch seconds. One point per second follows. */
  start: number;
  points?: number;
  lat?: number;
  lng?: number;
  /** Estimated horizontal error of point `index`, metres. */
  hAcc?: (index: number) => number;
}

/** A route file as the Health app writes it: lon before lat, UTC times, accuracy in extensions. */
function routeGpx({
  start,
  points = 30,
  lat = 52.5,
  lng = 13.4,
  hAcc = () => 4.7,
}: RouteSpec): string {
  const lines: string[] = [];
  for (let i = 0; i < points; i++) {
    lines.push(
      `      <trkpt lon="${(lng + i * 0.00004).toFixed(6)}" lat="${lat.toFixed(6)}">` +
        `<ele>35.120000</ele><time>${isoTime(start + i)}</time>` +
        '<extensions><speed>2.700000</speed><course>90.000000</course>' +
        `<hAcc>${hAcc(i).toFixed(6)}</hAcc><vAcc>3.100000</vAcc></extensions></trkpt>`,
    );
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="Apple Health Export" xmlns="http://www.topografix.com/GPX/1/1" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">\n' +
    '  <metadata>\n    <time>2026-12-01T08:00:00Z</time>\n  </metadata>\n' +
    '  <trk>\n    <name>Route 2024-05-01 8:06am</name>\n    <trkseg>\n' +
    lines.join('\n') +
    '\n    </trkseg>\n  </trk>\n</gpx>\n'
  );
}

interface WorkoutSpec {
  /** The part after "HKWorkoutActivityType". */
  type?: string;
  start: number;
  end: number;
  offsetMinutes?: number;
  durationMin?: number;
  /** The attributes exports up to iOS 15 carried. */
  totalDistance?: [value: number, unit: string];
  statistics?: [type: string, sum: number, unit: string][];
  indoor?: boolean;
  /** File names under workout-routes/. */
  routes?: string[];
  /** More children, as raw XML. */
  children?: string;
}

function workoutXml(spec: WorkoutSpec): string {
  const offset = spec.offsetMinutes ?? 120;
  const start = appleDate(spec.start, offset);
  const end = appleDate(spec.end, offset);
  let attrs = `workoutActivityType="HKWorkoutActivityType${spec.type ?? 'Running'}"`;
  if (spec.durationMin !== undefined) attrs += ` duration="${spec.durationMin}" durationUnit="min"`;
  if (spec.totalDistance) {
    attrs += ` totalDistance="${spec.totalDistance[0]}" totalDistanceUnit="${spec.totalDistance[1]}"`;
  }
  attrs += ` sourceName="Zoë’s Apple Watch" sourceVersion="10.4" device="${DEVICE}"`;
  attrs += ` creationDate="${end}" startDate="${start}" endDate="${end}"`;

  let body = '';
  if (spec.indoor !== undefined) {
    body += `  <MetadataEntry key="HKIndoorWorkout" value="${spec.indoor ? 1 : 0}"/>\n`;
  }
  body += '  <MetadataEntry key="HKTimeZone" value="Europe/Berlin"/>\n';
  body += `  <WorkoutEvent type="HKWorkoutEventTypeSegment" date="${start}" duration="5.2" durationUnit="min"/>\n`;
  body += `  <WorkoutStatistics type="HKQuantityTypeIdentifierActiveEnergyBurned" startDate="${start}" endDate="${end}" sum="321.5" unit="kcal"/>\n`;
  for (const [type, sum, unit] of spec.statistics ?? []) {
    body += `  <WorkoutStatistics type="HKQuantityTypeIdentifier${type}" startDate="${start}" endDate="${end}" sum="${sum}" unit="${unit}"/>\n`;
  }
  for (const file of spec.routes ?? []) {
    body +=
      `  <WorkoutRoute sourceName="Zoë’s Apple Watch" sourceVersion="10.4" creationDate="${end}" startDate="${start}" endDate="${end}">\n` +
      '   <MetadataEntry key="HKMetadataKeySyncVersion" value="2"/>\n' +
      `   <FileReference path="/workout-routes/${file}"/>\n` +
      '  </WorkoutRoute>\n';
  }
  body += spec.children ?? '';
  return ` <Workout ${attrs}>\n${body} </Workout>\n`;
}

/** The start of export.xml: declaration, a DOCTYPE with an internal subset, and the root element. */
const XML_HEAD =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE HealthData [\n' +
  '<!-- HealthKit Export Version: 14 -->\n' +
  '<!ELEMENT HealthData (ExportDate,Me,(Record|Correlation|Workout|ActivitySummary|ClinicalRecord|Audiogram|VisionPrescription)*)>\n' +
  '<!ATTLIST HealthData\n  locale CDATA #REQUIRED\n>\n' +
  '<!ELEMENT ExportDate EMPTY>\n<!ATTLIST ExportDate\n  value CDATA #REQUIRED\n>\n' +
  '<!ELEMENT Record ((MetadataEntry|HeartRateVariabilityMetadataList)*)>\n' +
  '<!ATTLIST Record\n  type CDATA #REQUIRED\n  unit CDATA #IMPLIED\n  value CDATA #IMPLIED\n  sourceName CDATA #REQUIRED\n  startDate CDATA #REQUIRED\n  endDate CDATA #REQUIRED\n>\n' +
  '<!-- Note: Any Records that appear as children of a correlation also appear as top-level records in this document. -->\n' +
  '<!ELEMENT Workout ((MetadataEntry|WorkoutEvent|WorkoutRoute|WorkoutStatistics)*)>\n' +
  '<!ATTLIST Workout\n  workoutActivityType CDATA #REQUIRED\n  duration CDATA #IMPLIED\n  durationUnit CDATA #IMPLIED\n  startDate CDATA #REQUIRED\n  endDate CDATA #REQUIRED\n>\n' +
  '<!ELEMENT WorkoutRoute ((MetadataEntry|FileReference)*)>\n' +
  '<!ELEMENT FileReference EMPTY>\n<!ATTLIST FileReference\n  path CDATA #REQUIRED\n>\n' +
  ']>\n' +
  '<HealthData locale="en_DE">\n' +
  ' <ExportDate value="2026-12-01 09:00:00 +0100"/>\n' +
  ' <Me HKCharacteristicTypeIdentifierDateOfBirth="1990-01-01" HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexFemale" HKCharacteristicTypeIdentifierBloodType="HKBloodTypeNotSet"/>\n';

const XML_TAIL =
  ' <ActivitySummary dateComponents="2024-05-01" activeEnergyBurned="512.3" activeEnergyBurnedGoal="450" activeEnergyBurnedUnit="kcal" appleExerciseTime="41" appleStandHours="12"/>\n' +
  '</HealthData>\n';

/** Heart-rate samples, the bulk of every export, with an occasional record that has children. */
function recordLines(count: number): string {
  const lines: string[] = [];
  const start = utc(2024, 4, 1, 6);
  for (let i = 0; i < count; i++) {
    const at = appleDate(start + i * 5);
    if (i % 500 === 499) {
      lines.push(
        ` <Record type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" sourceName="Zoë’s Apple Watch" unit="ms" creationDate="${at}" startDate="${at}" endDate="${at}" value="48.2">\n` +
          '  <HeartRateVariabilityMetadataList>\n   <InstantaneousBeatsPerMinute bpm="65" time="7:35:12.34 AM"/>\n  </HeartRateVariabilityMetadataList>\n </Record>',
      );
    } else {
      lines.push(
        ` <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Zoë’s Apple Watch" sourceVersion="10.4" device="${DEVICE}" unit="count/min" creationDate="${at}" startDate="${at}" endDate="${at}" value="${60 + (i % 90)}"/>`,
      );
    }
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function exportXml(workouts: string[], records = 3000): string {
  return XML_HEAD + recordLines(records) + workouts.join('') + XML_TAIL;
}

const CDA =
  '<?xml version="1.0" encoding="UTF-8"?>\n<?xml-stylesheet type="text/xsl" href="CDA.xsl"?>\n' +
  '<ClinicalDocument xmlns="urn:hl7-org:v3"><title>Health Data Export</title></ClinicalDocument>\n';

type Files = Record<string, string | Uint8Array>;

function zipBytes(files: Files): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    input[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(input, { level: 6 });
}

async function archive(files: Files): Promise<ZipArchive> {
  return openZip(new Blob([zipBytes(files).slice()]));
}

/** A ZIP "archive" that only has names: proof that a function looks at nothing else. */
function namesOnly(names: string[]): ZipArchive {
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

/**
 * Marks one member, in the archive's index, as compressed with a method the reader does not know
 * (14, LZMA), which makes reading it fail with a proper error whatever its content.
 */
function madeUnreadable(zip: Uint8Array, memberName: string): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  const name = strToU8(memberName);
  for (let at = 0; at + 46 + name.length <= out.length; at++) {
    if (view.getUint32(at, true) !== 0x02014b50) continue; // not an index record
    if (view.getUint16(at + 28, true) !== name.length) continue;
    if (name.every((byte, k) => out[at + 46 + k] === byte)) {
      view.setUint16(at + 10, 14, true);
      return out;
    }
  }
  throw new Error(`test bug: no member "${memberName}"`);
}

/** The same archive, but handing out its streams in pieces of `size` bytes, and counting them. */
function rechunked(zip: ZipArchive, size: number): ZipArchive & { chunks: number } {
  const wrapper = {
    entries: zip.entries,
    chunks: 0,
    read: (entry: ZipEntry) => zip.read(entry),
    async stream(entry: ZipEntry, onChunk: (chunk: Uint8Array) => void | boolean) {
      await zip.stream(entry, (chunk) => {
        for (let at = 0; at < chunk.length; at += size) {
          wrapper.chunks++;
          if (onChunk(chunk.subarray(at, at + size)) === false) return false;
        }
        return true;
      });
    },
  };
  return wrapper;
}

/** The same archive, but streaming `memberName` fails once `goodChunks` pieces of 64 KiB went out. */
function failingAfter(zip: ZipArchive, memberName: string, goodChunks: number): ZipArchive {
  const pieces = rechunked(zip, 64 * 1024);
  return {
    entries: zip.entries,
    read: (entry) => zip.read(entry),
    async stream(entry, onChunk) {
      if (entry.name !== memberName) return zip.stream(entry, onChunk);
      let sent = 0;
      await pieces.stream(entry, (chunk) => {
        if (sent++ >= goodChunks) {
          throw new ZipError(`"${memberName}" is damaged and could not be unpacked`);
        }
        return onChunk(chunk);
      });
    },
  };
}

interface Recorder {
  sink: ImportSink;
  activities: ParsedActivity[];
  sources: SourceKind[];
  skips: ImportSkip[];
  progress: ImportProgress[];
  labels(): string[];
}

function recorder(overrides: Partial<ImportSink> = {}): Recorder {
  const rec: Recorder = {
    activities: [],
    sources: [],
    skips: [],
    progress: [],
    labels: () => [...new Set(rec.progress.map((p) => p.label))],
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

async function importArchive(
  zip: ZipArchive,
  overrides: Partial<ImportSink> = {},
): Promise<Recorder> {
  const rec = recorder(overrides);
  await importAppleHealthExport(zip, rec.sink);
  return rec;
}

function workoutId(start: number, end: number): string {
  return `workout-${start.toString(36)}-${end.toString(36)}`;
}

function points(activity: ParsedActivity | undefined): number {
  return (activity?.segments ?? []).reduce((n, segment) => n + segment.lat.length, 0);
}

// The export most tests start from: three workouts with routes among others without. ----------

const RUN = { start: utc(2024, 5, 1, 5, 35, 10), end: utc(2024, 5, 1, 6, 6, 40) };
const LONG_RUN = { start: utc(2024, 5, 2, 16, 0, 0), end: utc(2024, 5, 2, 16, 50, 0) };
const RIDE = { start: utc(2024, 5, 3, 14, 0, 0), end: utc(2024, 5, 3, 15, 10, 0) };
const RUN_ROUTE = 'route_2024-05-01_8.06am.gpx';
const LONG_RUN_ROUTE_1 = 'route_2024-05-02_6.20pm.gpx';
const LONG_RUN_ROUTE_2 = 'route_2024-05-02_6.50pm.gpx';
const RIDE_ROUTE = 'route_2024-05-03_5.10pm.gpx';

function baselineWorkouts(offsetMinutes = 120): string[] {
  // Not in chronological order: the importer has to sort.
  return [
    workoutXml({
      type: 'Cycling',
      ...RIDE,
      offsetMinutes,
      durationMin: 68.5,
      statistics: [['DistanceCycling', 30.2, 'km']],
      indoor: false,
      routes: [RIDE_ROUTE],
    }),
    workoutXml({
      type: 'Walking',
      start: utc(2024, 5, 2, 10),
      end: utc(2024, 5, 2, 10, 30),
      offsetMinutes,
    }),
    workoutXml({
      ...RUN,
      offsetMinutes,
      durationMin: 31.5,
      statistics: [['DistanceWalkingRunning', 5.01, 'km']],
      indoor: false,
      routes: [RUN_ROUTE],
    }),
    workoutXml({
      type: 'Running',
      start: utc(2024, 5, 4, 5),
      end: utc(2024, 5, 4, 5, 30),
      offsetMinutes,
      indoor: true,
      statistics: [['DistanceWalkingRunning', 5, 'km']],
    }),
    workoutXml({
      ...LONG_RUN,
      offsetMinutes,
      totalDistance: [6.2, 'mi'],
      // A paused and resumed run has two routes; the references are not in order of time.
      routes: [LONG_RUN_ROUTE_2, LONG_RUN_ROUTE_1],
    }),
    workoutXml({
      type: 'Yoga',
      start: utc(2024, 5, 4, 17),
      end: utc(2024, 5, 4, 17, 45),
      offsetMinutes,
    }),
  ];
}

function baselineRoutes(): Record<string, string> {
  return {
    [RUN_ROUTE]: routeGpx({
      start: RUN.start + 2,
      points: 60,
      // The watch had no GPS fix for the first three seconds and reported Wi-Fi positions.
      hAcc: (i) => (i === 0 ? 1414.2 : i === 1 ? 165 : i === 2 ? 65.5 : 4.7),
    }),
    [LONG_RUN_ROUTE_1]: routeGpx({ start: LONG_RUN.start + 5, points: 30, lat: 52.51 }),
    [LONG_RUN_ROUTE_2]: routeGpx({ start: LONG_RUN.start + 1800, points: 30, lat: 52.52 }),
    [RIDE_ROUTE]: routeGpx({ start: RIDE.start + 1, points: 40, lat: 52.53 }),
  };
}

/** The baseline export under the given folder and file names. */
function baselineFiles(
  folder = 'apple_health_export/',
  xmlName = 'export.xml',
  offsetMinutes = 120,
): Files {
  const files: Files = {};
  if (folder !== '') files[folder] = new Uint8Array(0);
  files[`${folder}workout-routes/`] = new Uint8Array(0);
  const routes = Object.entries(baselineRoutes());
  // Members are in no particular order in a real export: some routes before the XML, some after.
  for (const [name, gpx] of routes.slice(0, 2)) files[`${folder}workout-routes/${name}`] = gpx;
  files[`${folder}export_cda.xml`] = CDA;
  files[`${folder}${xmlName}`] = exportXml(baselineWorkouts(offsetMinutes));
  for (const [name, gpx] of routes.slice(2)) files[`${folder}workout-routes/${name}`] = gpx;
  files[`${folder}electrocardiograms/ecg_2024-04-30.csv`] = 'Name,Zoë\nRecorded Date,2024-04-30\n';
  return files;
}

let baseline: Recorder;

beforeAll(async () => {
  baseline = await importArchive(await archive(baselineFiles()));
});

// ---------------------------------------------------------------------------------------------

describe('isAppleHealthExport', () => {
  it.each([
    [
      'the standard layout',
      [
        'apple_health_export/export.xml',
        'apple_health_export/export_cda.xml',
        'apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx',
      ],
    ],
    [
      'translated folder and file names',
      [
        'Exportación/exportar.xml',
        'Exportación/export_cda.xml',
        'Exportación/workout-routes/route_2024-05-01_8.06am.gpx',
      ],
    ],
    ['routes only, in any folder', ['dati esportati/workout-routes/route_2019-01-01_9.00am.gpx']],
    ['a re-zipped workout-routes folder', ['workout-routes/route_2019-01-01_9.00am.gpx']],
    ['upper-case names', ['APPLE_HEALTH_EXPORT/WORKOUT-ROUTES/ROUTE_2019-01-01_9.00AM.GPX']],
    [
      'an export nested in another folder',
      ['backup/2024/apple_health_export/workout-routes/a.gpx'],
    ],
    [
      'no routes, but the clinical twin next to the XML',
      ['eksport/eksport.xml', 'eksport/export_cda.xml'],
    ],
    ['no routes, export unpacked and zipped without its folder', ['export.xml', 'export_cda.xml']],
    ['no routes, but the folder name of an English phone', ['apple_health_export/export.xml']],
    [
      'no routes, but ECG recordings next to the XML',
      ['dati esportati/dati esportati.xml', 'dati esportati/electrocardiograms/ecg_2024-01-01.csv'],
    ],
  ])('recognises %s', (_what, names) => {
    expect(isAppleHealthExport(namesOnly(names))).toBe(true);
  });

  it.each([
    ['an empty archive', []],
    [
      'a Strava account export',
      [
        'activities.csv',
        'activities/11223344.gpx',
        'activities/11223345.fit.gz',
        'activities/11223346.tcx.gz',
        'profile.csv',
        'routes/7788.gpx',
        'media/photo.jpg',
        'messaging.json',
      ],
    ],
    [
      'a plain ZIP of GPX files',
      ['monday.gpx', 'runs/tuesday.gpx', 'runs/route_2024-05-01_8.06am.gpx'],
    ],
    ['a lone export.xml, which many programs write', ['export.xml']],
    ['a lone XML in some folder', ['data/export.xml', 'data/readme.txt']],
    ['the clinical XML alone', ['apple_health_export/export_cda.xml']],
    ['the clinical XML and another XML in different folders', ['a/export.xml', 'b/export_cda.xml']],
    [
      'ECG recordings without an XML next to them',
      ['x/electrocardiograms/ecg_2024-01-01.csv', 'y/export.xml'],
    ],
    ['an empty workout-routes folder', ['stuff/workout-routes/', 'stuff/notes.txt']],
    [
      'other files in a workout-routes folder',
      ['workout-routes/readme.txt', 'workout-routes/photo.jpg'],
    ],
    ['a folder that merely ends in workout-routes', ['my-workout-routes/monday.gpx']],
    [
      'only the Finder twins of route files',
      [
        '__MACOSX/apple_health_export/workout-routes/._route_2024-05-01_8.06am.gpx',
        '__MACOSX/apple_health_export/._export.xml',
        '__MACOSX/apple_health_export/._export_cda.xml',
      ],
    ],
  ])('does not mistake %s for one', (_what, names) => {
    expect(isAppleHealthExport(namesOnly(names))).toBe(false);
  });

  it('answers at once, from the names, and copes with absurd ones', () => {
    const long = `${'a/'.repeat(30000)}workout-routes/${'/workout-routes/'.repeat(2000)}x.gpx`;
    const result = isAppleHealthExport(namesOnly(['', '/', '.gpx', '\u0000', long]));
    expect(result).toBe(true);
    expect(isAppleHealthExport(namesOnly(['', '/', '.xml', 'export_cda.xml', '\n.gpx']))).toBe(
      false,
    );
  });

  it('agrees with what the reader of real archives lists', async () => {
    expect(isAppleHealthExport(await archive(baselineFiles()))).toBe(true);
    expect(isAppleHealthExport(await archive({ 'a.gpx': routeGpx({ start: RUN.start }) }))).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------------------------

describe('parseAppleDate', () => {
  it.each([
    ['2024-05-01 07:35:10 +0200', utc(2024, 5, 1, 5, 35, 10)],
    ['2024-01-01 16:21:13 -0700', utc(2024, 1, 1, 23, 21, 13)],
    ['2023-11-05 06:00:00 +0530', utc(2023, 11, 5, 0, 30, 0)],
    ['2024-05-01 05:35:10 +0000', utc(2024, 5, 1, 5, 35, 10)],
    ['2024-05-01 05:35:10 -0000', utc(2024, 5, 1, 5, 35, 10)],
    // Across midnight, a month end, a year end and a leap day, in both directions.
    ['2024-03-01 00:30:00 +0100', utc(2024, 2, 29, 23, 30, 0)],
    ['2023-12-31 20:00:00 -0500', utc(2024, 1, 1, 1, 0, 0)],
    ['2024-02-29 12:00:00 +1300', utc(2024, 2, 28, 23, 0, 0)],
    ['2019-06-30 23:59:59 +0845', utc(2019, 6, 30, 15, 14, 59)],
    ['2024-05-01 07:35:10 -0930', utc(2024, 5, 1, 17, 5, 10)],
    ['  2024-05-01 07:35:10 +0200\n', utc(2024, 5, 1, 5, 35, 10)],
  ])('%s', (text, expected) => {
    expect(parseAppleDate(text)).toBe(expected * 1000);
  });

  it('reads the same instant whatever offset it is printed with', () => {
    const instant = utc(2024, 10, 27, 0, 30, 0);
    for (const offset of [-720, -420, -210, 0, 60, 120, 330, 345, 765, 840]) {
      expect(parseAppleDate(appleDate(instant, offset)), `offset ${offset}`).toBe(instant * 1000);
    }
  });

  it('also accepts ISO 8601, as tools that rewrite exports use it', () => {
    expect(parseAppleDate('2024-05-01T05:35:10Z')).toBe(utc(2024, 5, 1, 5, 35, 10) * 1000);
    expect(parseAppleDate('2024-05-01T07:35:10+02:00')).toBe(utc(2024, 5, 1, 5, 35, 10) * 1000);
  });

  it.each([
    [undefined],
    [''],
    ['yesterday'],
    ['2024-13-01 07:35:10 +0200'],
    ['2024-02-30 07:35:10 +0200'],
    ['2023-02-29 07:35:10 +0200'],
    ['2024-05-00 07:35:10 +0200'],
    ['2024-05-01 24:00:00 +0200'],
    ['2024-05-01 07:60:10 +0200'],
    ['2024-05-01 07:35:61 +0200'],
    ['2024-05-01 07:35:10 +2500'],
    ['2024-05-01 07:35:10 +0260'],
    ['0024-05-01 07:35:10 +0200'],
    [`2024-05-01 07:35:10 +0200${' '.repeat(100)}`],
  ])('refuses %j', (text) => {
    expect(parseAppleDate(text)).toBeNaN();
  });
});

// ---------------------------------------------------------------------------------------------

describe('readWorkoutBlock', () => {
  const start = utc(2024, 5, 1, 5, 35, 10);
  const end = utc(2024, 5, 1, 6, 6, 40);

  it('reads type, times, duration, distance, the indoor flag and the route files', () => {
    const workout = readWorkoutBlock(
      workoutXml({
        start,
        end,
        durationMin: 31.5,
        statistics: [['DistanceWalkingRunning', 5.01, 'km']],
        indoor: false,
        routes: ['route_2024-05-01_8.06am.gpx'],
      }).trim(),
    );
    expect(workout).toEqual({
      type: 'HKWorkoutActivityTypeRunning',
      startMs: start * 1000,
      endMs: end * 1000,
      durationS: 1890,
      distanceM: 5010,
      indoor: false,
      routeFiles: ['route_2024-05-01_8.06am.gpx'],
      inlineRoutes: [],
    });
  });

  it.each([
    ['km', 5.01, 5010],
    ['mi', 3.1, 3.1 * 1609.344],
    ['m', 400, 400],
    ['yd', 1000, 914.4],
  ])('converts a distance statistic in %s to metres', (unit, sum, metres) => {
    const xml = workoutXml({ start, end, statistics: [['DistanceWalkingRunning', sum, unit]] });
    expect(readWorkoutBlock(xml)?.distanceM).toBeCloseTo(metres, 6);
  });

  it.each([
    ['km', 10, 10000],
    ['mi', 6.2, 6.2 * 1609.344],
  ])('converts the older totalDistance attribute in %s to metres', (unit, value, metres) => {
    const xml = workoutXml({ start, end, totalDistance: [value, unit] });
    expect(readWorkoutBlock(xml)?.distanceM).toBeCloseTo(metres, 6);
  });

  it('prefers the totalDistance attribute and otherwise adds up the distance statistics', () => {
    const both = workoutXml({
      start,
      end,
      totalDistance: [10, 'km'],
      statistics: [['DistanceWalkingRunning', 9.7, 'km']],
    });
    expect(readWorkoutBlock(both)?.distanceM).toBe(10000);

    const triathlon = workoutXml({
      type: 'SwimBikeRun',
      start,
      end,
      statistics: [
        ['DistanceSwimming', 1500, 'm'],
        ['DistanceCycling', 40, 'km'],
        ['DistanceWalkingRunning', 10, 'km'],
        ['HeartRate', 150, 'count/min'],
      ],
    });
    expect(readWorkoutBlock(triathlon)?.distanceM).toBeCloseTo(51500, 6);
  });

  it('leaves the distance out rather than guess at an unknown or missing unit', () => {
    const start8 = appleDate(start);
    for (const attrs of [
      'totalDistance="5"',
      'totalDistance="5" totalDistanceUnit="furlong"',
      'totalDistance="5" totalDistanceUnit="constructor"',
      'totalDistance="-5" totalDistanceUnit="km"',
      'totalDistance="five" totalDistanceUnit="km"',
      'totalDistance="" totalDistanceUnit="km"',
    ]) {
      const xml = `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" ${attrs} startDate="${start8}" endDate="${start8}"/>`;
      expect(readWorkoutBlock(xml)?.distanceM, attrs).toBeUndefined();
    }
  });

  it('takes the duration in minutes, and from the dates when it is not given', () => {
    expect(readWorkoutBlock(workoutXml({ start, end, durationMin: 31.5 }))?.durationS).toBe(1890);
    expect(readWorkoutBlock(workoutXml({ start, end }))?.durationS).toBe(end - start);
    const hours = `<Workout workoutActivityType="HKWorkoutActivityTypeHiking" duration="1.5" durationUnit="hr" startDate="${appleDate(start)}"/>`;
    expect(readWorkoutBlock(hours)).toMatchObject({
      durationS: 5400,
      endMs: (start + 5400) * 1000,
    });
    const noDates = '<Workout workoutActivityType="HKWorkoutActivityTypeHiking"/>';
    expect(readWorkoutBlock(noDates)).toMatchObject({
      durationS: undefined,
      startMs: NaN,
      endMs: NaN,
    });
  });

  it('reads the indoor flag only from the workout itself', () => {
    expect(readWorkoutBlock(workoutXml({ start, end, indoor: true }))?.indoor).toBe(true);
    expect(readWorkoutBlock(workoutXml({ start, end, indoor: false }))?.indoor).toBe(false);
    expect(readWorkoutBlock(workoutXml({ start, end }))?.indoor).toBe(false);
    // A multi-sport workout has activities with metadata of their own.
    const nested = workoutXml({
      start,
      end,
      children:
        `  <WorkoutActivity uuid="A1" startDate="${appleDate(start)}" endDate="${appleDate(end)}">\n` +
        '   <MetadataEntry key="HKIndoorWorkout" value="1"/>\n' +
        '   <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" sum="99" unit="km"/>\n' +
        '  </WorkoutActivity>\n',
      statistics: [['DistanceWalkingRunning', 5, 'km']],
    });
    expect(readWorkoutBlock(nested)).toMatchObject({ indoor: false, distanceM: 5000 });
  });

  it('collects every route file once, by lower-cased file name', () => {
    const xml = workoutXml({
      start,
      end,
      routes: [
        'route_2024-05-01_8.06am.gpx',
        'Route_2024-05-01_8.40AM.GPX',
        'route_2024-05-01_8.06am.gpx',
      ],
      children:
        '  <WorkoutRoute><FileReference path="route_bare.gpx"/><FileReference path=""/><FileReference/>' +
        '<FileReference path="/workout-routes/"/></WorkoutRoute>\n',
    });
    expect(readWorkoutBlock(xml)?.routeFiles).toEqual([
      'route_2024-05-01_8.06am.gpx',
      'route_2024-05-01_8.40am.gpx',
      'route_bare.gpx',
    ]);
  });

  it('copes with what iOS 16 and iOS 27 write', () => {
    const date = appleDate(start);
    const xml =
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" durationUnit="min" startDate="${date}" endDate="${appleDate(end)}">\n` +
      // iOS 16: the same attribute twice, which strict XML parsers refuse.
      `  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" startDate="${date}" startDate="${date}" sum="5.5" unit="km"/>\n` +
      // iOS 27: records, zone groups and activities as children of the workout.
      `  <Record type="HKQuantityTypeIdentifierWorkoutEffortScore" unit="appleEffortScore" startDate="${date}" endDate="${date}" value="6">\n` +
      '   <MetadataEntry key="HKIndoorWorkout" value="1"/>\n  </Record>\n' +
      '  <WorkoutZoneGroup type="heartRate"><WorkoutZone index="1" duration="300" durationUnit="s"/></WorkoutZoneGroup>\n' +
      `  <WorkoutActivity uuid="B2" startDate="${date}"><WorkoutEvent type="HKWorkoutEventTypeLap" date="${date}"/></WorkoutActivity>\n` +
      '  <WorkoutStrengthTraining sets="3"/>\n' +
      '  <WorkoutRoute><FileReference path="/workout-routes/route_2024-05-01_8.06am.gpx"/></WorkoutRoute>\n' +
      '</Workout>';
    expect(readWorkoutBlock(xml)).toMatchObject({
      type: 'HKWorkoutActivityTypeRunning',
      durationS: 1800,
      distanceM: 5500,
      indoor: false,
      routeFiles: ['route_2024-05-01_8.06am.gpx'],
    });
  });

  it('reads routes listed point by point, as exports before 2019 have them', () => {
    const location = (second: number, lat: number, accuracy: number): string =>
      `   <Location date="${appleDate(start + second)}" latitude="${lat}" longitude="13.4" altitude="35.1" horizontalAccuracy="${accuracy}" verticalAccuracy="3" course="90" speed="2.7"/>\n`;
    const xml =
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="${appleDate(start)}" endDate="${appleDate(end)}">\n` +
      '  <WorkoutRoute sourceName="Watch">\n' +
      location(0, 52.5, 1414) + // no GPS fix yet
      location(1, 52.5001, 5) +
      location(2, 52.5002, 5) +
      location(3, 52.5003, -1) + // "invalid", says Core Location
      '   <Location date="2018" latitude="north" longitude="13.4"/>\n' +
      '  </WorkoutRoute>\n' +
      '  <WorkoutRoute sourceName="Watch">\n' +
      location(600, 52.6, 5) +
      location(601, 52.6001, 5) +
      '  </WorkoutRoute>\n' +
      '  <WorkoutRoute sourceName="Watch"></WorkoutRoute>\n' +
      '</Workout>';
    expect(readWorkoutBlock(xml)?.inlineRoutes).toEqual([
      { lat: [52.5001, 52.5002], lng: [13.4, 13.4], time: [start + 1, start + 2] },
      { lat: [52.6, 52.6001], lng: [13.4, 13.4], time: [start + 600, start + 601] },
    ]);
  });

  it('keeps a sense of proportion when a workout lists absurd things', () => {
    const references = Array.from(
      { length: 30000 },
      (_, i) => `<FileReference path="/workout-routes/route_${i}.gpx"/>`,
    ).join('');
    const crowded = readWorkoutBlock(
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning"><WorkoutRoute>${references}</WorkoutRoute></Workout>`,
    );
    // A real workout has one route, or a few after pauses.
    expect(crowded?.routeFiles).toHaveLength(64);
    expect(crowded?.routeFiles[0]).toBe('route_0.gpx');

    const long = readWorkoutBlock(
      `<Workout workoutActivityType="${'Running'.repeat(100)}">` +
        `<FileReference path="/workout-routes/${'x'.repeat(300)}.gpx"/><FileReference path="ok.gpx"/></Workout>`,
    );
    expect(long).toMatchObject({ type: '', routeFiles: ['ok.gpx'] });
  });

  it('makes nothing of text that is not a workout, and never throws', () => {
    for (const xml of [
      '',
      'Workout',
      '<Record type="x"/>',
      '<WorkoutRoute/>',
      '</Workout>',
      '<',
      '<Workout',
    ]) {
      expect(readWorkoutBlock(xml), JSON.stringify(xml)).toBeUndefined();
    }
    // Cut off anywhere, a workout is still a workout as soon as its start tag is complete.
    const whole = workoutXml({ start, end, durationMin: 30, routes: ['a.gpx'] }).trim();
    const startTagEnd = whole.indexOf('>') + 1;
    for (let cut = 0; cut <= whole.length; cut++) {
      const workout = readWorkoutBlock(whole.slice(0, cut));
      if (cut >= startTagEnd) expect(workout?.startMs, `cut at ${cut}`).toBe(start * 1000);
      else expect(workout, `cut at ${cut}`).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: a realistic export', () => {
  it('emits one activity per workout that has a route, oldest first', () => {
    expect(baseline.sources).toEqual(['apple-health', 'apple-health', 'apple-health']);
    expect(baseline.skips).toEqual([]);
    expect(baseline.activities.map((a) => a.sourceId)).toEqual([
      workoutId(RUN.start, RUN.end),
      workoutId(LONG_RUN.start, LONG_RUN.end),
      workoutId(RIDE.start, RIDE.end),
    ]);
  });

  it('describes a run by what the workout says and draws it from its route file', () => {
    const run = baseline.activities[0] as ParsedActivity;
    expect(run).toMatchObject({
      sport: 'run',
      startTime: RUN.start * 1000,
      durationS: 1890,
      detail: 'full',
    });
    expect(run.distanceM).toBeCloseTo(5010, 6);
    // The engine names it ("Morning run"); Apple's "Route 2024-05-01 8:06am" is no name.
    expect(run.name).toBeUndefined();
    expect(run.externalUrl).toBeUndefined();

    // 60 points in the file, the first three without a GPS fix.
    expect(run.segments).toHaveLength(1);
    const segment = run.segments[0];
    expect(segment?.lat).toHaveLength(57);
    expect(segment?.lng).toHaveLength(57);
    expect(segment?.time).toHaveLength(57);
    expect(segment?.time?.[0]).toBe(RUN.start + 2 + 3);
    expect(segment?.lat[0]).toBeCloseTo(52.5, 9);
    expect(segment?.lng[0]).toBeCloseTo(13.4 + 3 * 0.00004, 9);
  });

  it('merges the routes of a paused run in the order they were recorded', () => {
    const run = baseline.activities[1] as ParsedActivity;
    expect(run).toMatchObject({ sport: 'run', startTime: LONG_RUN.start * 1000, durationS: 3000 });
    expect(run.distanceM).toBeCloseTo(6.2 * 1609.344, 6);
    expect(run.segments.map((s) => s.time?.[0])).toEqual([
      LONG_RUN.start + 5,
      LONG_RUN.start + 1800,
    ]);
    expect(run.segments.map((s) => s.lat[0])).toEqual([52.51, 52.52]);
    expect(points(run)).toBe(60);
  });

  it('takes the sport from the workout type', () => {
    const ride = baseline.activities[2] as ParsedActivity;
    expect(ride).toMatchObject({ sport: 'ride', startTime: RIDE.start * 1000, durationS: 4110 });
    expect(ride.distanceM).toBeCloseTo(30200, 6);
    expect(points(ride)).toBe(40);
  });

  it('reports progress for the scan in megabytes, then for the routes', () => {
    expect(baseline.labels()).toEqual([SCAN_LABEL, ROUTES_LABEL]);
    const scan = baseline.progress.filter((p) => p.label === SCAN_LABEL);
    const megabytes = Math.ceil(strToU8(exportXml(baselineWorkouts())).length / (1024 * 1024));
    expect(megabytes).toBeGreaterThanOrEqual(1);
    expect(scan[0]).toEqual({ label: SCAN_LABEL, done: 0, total: megabytes });
    expect(scan[scan.length - 1]).toEqual({ label: SCAN_LABEL, done: megabytes, total: megabytes });

    const routes = baseline.progress.filter((p) => p.label === ROUTES_LABEL);
    expect(routes[0]).toEqual({ label: ROUTES_LABEL, done: 0, total: 3 });
    expect(routes[routes.length - 1]).toEqual({ label: ROUTES_LABEL, done: 3, total: 3 });
    for (const [i, p] of baseline.progress.entries()) {
      expect(p.done).toBeLessThanOrEqual(p.total);
      const before = baseline.progress[i - 1];
      if (before?.label === p.label) expect(p.done).toBeGreaterThanOrEqual(before.done);
    }
  });

  it('gives the same result whatever the phone called the folder and the files', async () => {
    for (const [folder, xmlName] of [
      ['Exportación de Salud/', 'exportar.xml'],
      ['dati esportati/', 'dati esportati.xml'],
      ['eksport/', 'eksport.xml'],
      ['Apple Health Export/', 'Export.xml'],
      ['健康データ/', '書き出したデータ.xml'],
      ['', 'export.xml'],
      ['backups/2026/apple_health_export/', 'export.xml'],
    ] as const) {
      const zip = await archive(baselineFiles(folder, xmlName));
      expect(isAppleHealthExport(zip), folder).toBe(true);
      const rec = await importArchive(zip);
      expect(rec.activities, folder).toEqual(baseline.activities);
      expect(rec.skips, folder).toEqual([]);
    }
  });

  it('finds the workout-routes folder whatever its case', async () => {
    const files: Files = {};
    for (const [name, content] of Object.entries(baselineFiles())) {
      files[name.replace('workout-routes/', 'Workout-Routes/').replace(/\.gpx$/, '.GPX')] = content;
    }
    const rec = await importArchive(await archive(files));
    expect(rec.activities).toEqual(baseline.activities);
  });

  it('gives a workout the same identity in a later export made in another time zone', async () => {
    // Every date in export.xml is printed with the phone's UTC offset on the day of the export.
    const later = await importArchive(
      await archive(baselineFiles('apple_health_export/', 'export.xml', -420)),
    );
    expect(later.activities).toEqual(baseline.activities);
  });

  it('reads an archive written as a stream, with sizes after the data, as the phone writes it', async () => {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const zip = new Zip((err, chunk) => {
      if (err) throw err;
      parts.push(chunk.slice());
    });
    for (const [name, content] of Object.entries(baselineFiles())) {
      if (name.endsWith('/')) continue;
      const member = new ZipDeflate(name, { level: 6 });
      zip.add(member);
      member.push(typeof content === 'string' ? strToU8(content) : content, true);
    }
    zip.end();
    const rec = await importArchive(await openZip(new Blob(parts)));
    expect(rec.activities).toEqual(baseline.activities);
    expect(rec.skips).toEqual([]);
  });

  it('gives the same result however the XML is cut into chunks', async () => {
    const zip = await archive(baselineFiles());
    for (const size of [1, 7, 4096, 65536]) {
      const rec = await importArchive(rechunked(zip, size));
      expect(rec.activities, `chunks of ${size}`).toEqual(baseline.activities);
      expect(rec.skips).toEqual([]);
    }
  });

  it('ignores the Finder metadata a Mac adds when the export is zipped again', async () => {
    const files = baselineFiles();
    files[`__MACOSX/apple_health_export/workout-routes/._${RUN_ROUTE}`] = 'Mac OS X        ATTR';
    files['__MACOSX/apple_health_export/workout-routes/._route_2024-06-01_9.00am.gpx'] = 'Mac OS X';
    files['__MACOSX/apple_health_export/._export.xml'] = '<HealthData not really';
    files['apple_health_export/.DS_Store'] = 'Bud1';
    files['apple_health_export/workout-routes/.DS_Store'] = 'Bud1';
    const rec = await importArchive(await archive(files));
    expect(rec.activities).toEqual(baseline.activities);
    expect(rec.skips).toEqual([]);
  });

  it('is not put off by another, larger XML file in the archive', async () => {
    const files = baselineFiles();
    files['apple_health_export/clinical-records/summary.xml'] =
      `<?xml version="1.0"?>\n<Bundle>${'<entry/>'.repeat(300000)}</Bundle>`;
    files['apple_health_export/workout-routes/notes.xml'] = '<HealthData/>';
    files['apple_health_export/electrocardiograms/index.xml'] = '<HealthData/>';
    const rec = await importArchive(await archive(files));
    expect(rec.activities).toEqual(baseline.activities);
  });
});

// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: routes that are missing, empty or unclaimed', () => {
  const GOOD_ROUTE = 'route_2024-06-01_8.30am.gpx';
  const good = { start: utc(2024, 6, 1, 6, 0, 0), end: utc(2024, 6, 1, 6, 30, 0) };

  /** An export with one good run, so that "no routes at all" is not what is being tested. */
  function withGoodRun(workouts: string[], routes: Record<string, string | Uint8Array>): Files {
    const files: Files = {
      'apple_health_export/export.xml': exportXml(
        [workoutXml({ ...good, routes: [GOOD_ROUTE] }), ...workouts],
        200,
      ),
      'apple_health_export/export_cda.xml': CDA,
      [`apple_health_export/workout-routes/${GOOD_ROUTE}`]: routeGpx({ start: good.start }),
    };
    for (const [name, content] of Object.entries(routes)) {
      files[`apple_health_export/workout-routes/${name}`] = content;
    }
    return files;
  }

  it('reports outdoor runs, walks and hikes whose route file is missing as activities without a route', async () => {
    const day = (d: number) => ({ start: utc(2024, 6, d, 7), end: utc(2024, 6, d, 8) });
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [
            workoutXml({ type: 'Hiking', ...day(5), routes: ['gone_5.gpx'], durationMin: 60 }),
            workoutXml({
              type: 'Running',
              ...day(2),
              routes: ['gone_2.gpx'],
              indoor: false,
              totalDistance: [10, 'km'],
            }),
            workoutXml({ type: 'Walking', ...day(3), routes: ['gone_3.gpx'] }),
            // Not on foot, or not outdoors: nothing a runner would miss.
            workoutXml({ type: 'Cycling', ...day(4), routes: ['gone_4.gpx'] }),
            workoutXml({ type: 'Swimming', ...day(6), routes: ['gone_6.gpx'] }),
            workoutXml({ type: 'Running', ...day(7), routes: ['gone_7.gpx'], indoor: true }),
            workoutXml({ type: 'Other', ...day(8), routes: ['gone_8.gpx'] }),
          ],
          {},
        ),
      ),
    );
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(4);
    expect(points(rec.activities[0])).toBe(30);
    expect(rec.activities.slice(1)).toEqual([
      {
        sourceId: workoutId(day(2).start, day(2).end),
        sport: 'run',
        startTime: day(2).start * 1000,
        durationS: 3600,
        distanceM: 10000,
        segments: [],
        detail: 'full',
      },
      {
        sourceId: workoutId(day(3).start, day(3).end),
        sport: 'walk',
        startTime: day(3).start * 1000,
        durationS: 3600,
        segments: [],
        detail: 'full',
      },
      {
        sourceId: workoutId(day(5).start, day(5).end),
        sport: 'hike',
        startTime: day(5).start * 1000,
        durationS: 3600,
        segments: [],
        detail: 'full',
      },
    ]);
  });

  it('treats a route file without usable points like a missing one', async () => {
    const day = (d: number) => ({ start: utc(2024, 6, d, 7), end: utc(2024, 6, d, 8) });
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [
            workoutXml({ type: 'Running', ...day(2), routes: ['empty.gpx'] }),
            workoutXml({ type: 'Running', ...day(3), routes: ['one_point.gpx'] }),
            workoutXml({ type: 'Running', ...day(4), routes: ['no_fix.gpx'] }),
            workoutXml({ type: 'Running', ...day(5), routes: ['garbage.gpx'] }),
            workoutXml({ type: 'Running', ...day(6), routes: ['zero_bytes.gpx'] }),
            workoutXml({ type: 'Cycling', ...day(7), routes: ['empty_ride.gpx'] }),
          ],
          {
            // What every route file looked like after one iOS update: valid, and empty.
            'empty.gpx': routeGpx({ start: day(2).start, points: 0 }),
            'one_point.gpx': routeGpx({ start: day(3).start, points: 1 }),
            'no_fix.gpx': routeGpx({ start: day(4).start, points: 20, hAcc: () => 2000 }),
            'garbage.gpx': Uint8Array.from({ length: 5000 }, (_, i) => (i * 7919) % 256),
            'zero_bytes.gpx': new Uint8Array(0),
            'empty_ride.gpx': routeGpx({ start: day(7).start, points: 0 }),
          },
        ),
      ),
    );
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => [a.sourceId, a.sport, points(a)])).toEqual([
      [workoutId(good.start, good.end), 'run', 30],
      [workoutId(day(2).start, day(2).end), 'run', 0],
      [workoutId(day(3).start, day(3).end), 'run', 0],
      [workoutId(day(4).start, day(4).end), 'run', 0],
      [workoutId(day(5).start, day(5).end), 'run', 0],
      [workoutId(day(6).start, day(6).end), 'run', 0],
    ]);
  });

  it('uses the routes a workout does have when others are missing or empty', async () => {
    const run = { start: utc(2024, 6, 2, 7), end: utc(2024, 6, 2, 8) };
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [workoutXml({ ...run, routes: ['gone.gpx', 'second_half.gpx', 'empty.gpx'] })],
          {
            'second_half.gpx': routeGpx({ start: run.start + 1800, points: 25 }),
            'empty.gpx': routeGpx({ start: run.start, points: 0 }),
          },
        ),
      ),
    );
    expect(rec.activities.map((a) => [a.sourceId, a.sport, points(a)])).toEqual([
      [workoutId(good.start, good.end), 'run', 30],
      [workoutId(run.start, run.end), 'run', 25],
    ]);
  });

  it('says so when a route file cannot be unpacked, instead of calling the run route-less', async () => {
    const run = { start: utc(2024, 6, 2, 7), end: utc(2024, 6, 2, 8) };
    const bytes = zipBytes(
      withGoodRun([workoutXml({ ...run, routes: ['damaged.gpx'] })], {
        'damaged.gpx': routeGpx({ start: run.start }),
        'unclaimed_damaged.gpx': routeGpx({ start: run.start + 86400 }),
      }),
    );
    const damaged = madeUnreadable(
      madeUnreadable(bytes, 'apple_health_export/workout-routes/damaged.gpx'),
      'apple_health_export/workout-routes/unclaimed_damaged.gpx',
    );
    const rec = await importArchive(await openZip(new Blob([damaged.slice()])));
    expect(rec.activities.map((a) => a.sourceId)).toEqual([workoutId(good.start, good.end)]);
    expect(rec.skips.map((s) => s.name)).toEqual([
      'apple_health_export/workout-routes/damaged.gpx',
      'apple_health_export/workout-routes/unclaimed_damaged.gpx',
    ]);
    for (const skip of rec.skips) expect(skip.reason).toMatch(/LZMA, which is not supported/);
  });

  it('imports a route file no workout names as an activity of its own', async () => {
    const hike = { start: utc(2024, 6, 9, 7), end: utc(2024, 6, 9, 9) };
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [
            // Workouts that name no route: all they can do is lend their type.
            workoutXml({ type: 'Hiking', ...hike, durationMin: 110, totalDistance: [9, 'km'] }),
            workoutXml({
              type: 'Running',
              start: utc(2024, 6, 10, 7),
              end: utc(2024, 6, 10, 8),
              indoor: true,
            }),
          ],
          {
            'route_2024-06-09_11.00am.gpx': routeGpx({
              start: hike.start + 20,
              points: 40,
              lat: 47.1,
            }),
            // Started while an indoor run was on: that cannot be its route.
            'route_2024-06-10_10.00am.gpx': routeGpx({ start: utc(2024, 6, 10, 7, 5), points: 22 }),
            // No workout at all at that time.
            'route_2024-06-11_7.00pm.gpx': routeGpx({ start: utc(2024, 6, 11, 17), points: 21 }),
          },
        ),
      ),
    );
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(4);
    expect(rec.activities[0]?.sourceId).toBe(workoutId(good.start, good.end));

    const [, attached, duringIndoor, alone] = rec.activities;
    // The type comes from the workout that was under way; everything else from the file.
    expect(attached).toMatchObject({
      sourceId: 'route-route_2024-06-09_11.00am',
      sport: 'hike',
      startTime: (hike.start + 20) * 1000,
      detail: 'full',
    });
    expect(attached?.durationS).toBeUndefined();
    expect(attached?.distanceM).toBeUndefined();
    expect(attached?.name).toBeUndefined();
    expect(points(attached)).toBe(40);

    expect(duringIndoor?.sourceId).toBe('route-route_2024-06-10_10.00am');
    expect(duringIndoor?.sport).toBeUndefined();
    expect(alone?.sourceId).toBe('route-route_2024-06-11_7.00pm');
    expect(alone?.sport).toBeUndefined(); // the engine guesses it from the pace
    expect(points(alone)).toBe(21);
  });

  it('matches an unclaimed route to a workout that began up to a minute later or ended a minute before', async () => {
    const walk = { start: utc(2024, 6, 9, 7), end: utc(2024, 6, 9, 8) };
    const rec = await importArchive(
      await archive(
        withGoodRun([workoutXml({ type: 'Walking', ...walk })], {
          'a_early_61.gpx': routeGpx({ start: walk.start - 61 }),
          'b_early_59.gpx': routeGpx({ start: walk.start - 59 }),
          'c_late_59.gpx': routeGpx({ start: walk.end + 59 }),
          'd_late_61.gpx': routeGpx({ start: walk.end + 61 }),
        }),
      ),
    );
    expect(rec.activities.slice(1).map((a) => [a.sourceId, a.sport])).toEqual([
      ['route-a_early_61', undefined],
      ['route-b_early_59', 'walk'],
      ['route-c_late_59', 'walk'],
      ['route-d_late_61', undefined],
    ]);
  });

  it('prefers, among workouts going on at once, the one that started closest to the route', async () => {
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [
            workoutXml({ type: 'Cycling', start: utc(2024, 6, 9, 7), end: utc(2024, 6, 9, 11) }),
            workoutXml({ type: 'Walking', start: utc(2024, 6, 9, 9), end: utc(2024, 6, 9, 9, 30) }),
          ],
          {
            'ride.gpx': routeGpx({ start: utc(2024, 6, 9, 7, 0, 30) }),
            'stroll.gpx': routeGpx({ start: utc(2024, 6, 9, 9, 0, 10) }),
          },
        ),
      ),
    );
    expect(rec.activities.slice(1).map((a) => [a.sourceId, a.sport])).toEqual([
      ['route-ride', 'ride'],
      ['route-stroll', 'walk'],
    ]);
  });

  it('gives an unclaimed route to the workout whose own route file is missing, and reports nothing missing', async () => {
    const run = { start: utc(2024, 6, 9, 7), end: utc(2024, 6, 9, 8) };
    const lonely = { start: utc(2024, 6, 12, 7), end: utc(2024, 6, 12, 8) };
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [
            workoutXml({ type: 'Hiking', ...run, routes: ['route_2024-06-09_9.00am.gpx'] }),
            workoutXml({ type: 'Hiking', ...lonely, routes: ['route_2024-06-12_10.00am.gpx'] }),
          ],
          // The file is there, but under the name of another time zone.
          { 'route_2024-06-09_10.00am.gpx': routeGpx({ start: run.start + 3, points: 33 }) },
        ),
      ),
    );
    expect(rec.activities.map((a) => [a.sourceId, a.sport, points(a)])).toEqual([
      [workoutId(good.start, good.end), 'run', 30],
      ['route-route_2024-06-09_10.00am', 'hike', 33],
      [workoutId(lonely.start, lonely.end), 'hike', 0],
    ]);
  });

  it('counts an unclaimed route file without points as an activity without a route', async () => {
    const rec = await importArchive(
      await archive(
        withGoodRun([], { 'route_2024-06-20_7.00am.gpx': routeGpx({ start: 0, points: 0 }) }),
      ),
    );
    expect(rec.skips).toEqual([]);
    expect(rec.activities[1]).toEqual({
      sourceId: 'route-route_2024-06-20_7.00am',
      segments: [],
      detail: 'full',
    });
  });

  it('keeps a real name a route file has, since it is not one of Apple’s', async () => {
    const gpx = routeGpx({ start: utc(2024, 6, 20, 7) }).replace(
      'Route 2024-05-01 8:06am',
      'Sunday long run',
    );
    const rec = await importArchive(await archive({ 'workout-routes/whatever.gpx': gpx }));
    expect(rec.activities).toHaveLength(1);
    expect(rec.activities[0]).toMatchObject({
      sourceId: 'route-whatever',
      name: 'Sunday long run',
    });
  });

  it('lets two workouts that name the same file both have it', async () => {
    // Two apps recorded the same run; their routes ended in the same minute, so one file
    // overwrote the other. The engine recognises the second activity as a duplicate.
    const watch = { start: utc(2024, 6, 9, 7), end: utc(2024, 6, 9, 8) };
    const phone = { start: watch.start + 4, end: watch.end + 2 };
    const rec = await importArchive(
      await archive(
        withGoodRun(
          [
            workoutXml({ ...phone, routes: ['shared.gpx'] }),
            workoutXml({ ...watch, routes: ['shared.gpx'] }),
          ],
          { 'shared.gpx': routeGpx({ start: watch.start + 5, points: 35 }) },
        ),
      ),
    );
    expect(rec.activities.map((a) => [a.sourceId, points(a)])).toEqual([
      [workoutId(good.start, good.end), 30],
      [workoutId(watch.start, watch.end), 35],
      [workoutId(phone.start, phone.end), 35],
    ]);
    const routes = rec.progress.filter((p) => p.label === ROUTES_LABEL);
    expect(routes[routes.length - 1]).toEqual({ label: ROUTES_LABEL, done: 3, total: 3 });
  });
});

// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: exports without the XML, or without routes', () => {
  it('imports every route on its own when the archive has no XML', async () => {
    const files: Files = {};
    for (const [name, gpx] of Object.entries(baselineRoutes()))
      files[`workout-routes/${name}`] = gpx;
    const rec = await importArchive(await archive(files));

    expect(rec.skips).toEqual([]);
    expect(rec.labels()).toEqual([ROUTES_LABEL]);
    expect(rec.sources).toEqual(['apple-health', 'apple-health', 'apple-health', 'apple-health']);
    // In order of file name, which begins with the date.
    expect(rec.activities.map((a) => [a.sourceId, a.sport, a.startTime, points(a)])).toEqual([
      ['route-route_2024-05-01_8.06am', undefined, (RUN.start + 5) * 1000, 57],
      ['route-route_2024-05-02_6.20pm', undefined, (LONG_RUN.start + 5) * 1000, 30],
      ['route-route_2024-05-02_6.50pm', undefined, (LONG_RUN.start + 1800) * 1000, 30],
      ['route-route_2024-05-03_5.10pm', undefined, (RIDE.start + 1) * 1000, 40],
    ]);
    for (const activity of rec.activities) {
      expect(activity.name).toBeUndefined();
      expect(activity.detail).toBe('full');
    }
  });

  it('does the same when the XML holds no workouts, without complaint', async () => {
    const files = baselineFiles();
    files['apple_health_export/export.xml'] = exportXml([], 500);
    const rec = await importArchive(await archive(files));
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => a.sourceId)).toEqual([
      'route-route_2024-05-01_8.06am',
      'route-route_2024-05-02_6.20pm',
      'route-route_2024-05-02_6.50pm',
      'route-route_2024-05-03_5.10pm',
    ]);
  });

  it('falls back to guessing and says so once when the XML cannot be unpacked', async () => {
    const damaged = madeUnreadable(zipBytes(baselineFiles()), 'apple_health_export/export.xml');
    const rec = await importArchive(await openZip(new Blob([damaged.slice()])));
    expect(rec.skips).toEqual([
      {
        name: 'apple_health_export/export.xml',
        reason: 'Workout types could not be read, so they were guessed from pace',
      },
    ]);
    expect(rec.activities.map((a) => [a.sourceId, a.sport])).toEqual([
      ['route-route_2024-05-01_8.06am', undefined],
      ['route-route_2024-05-02_6.20pm', undefined],
      ['route-route_2024-05-02_6.50pm', undefined],
      ['route-route_2024-05-03_5.10pm', undefined],
    ]);
  });

  it('uses the workouts it read before the XML turned out to be damaged', async () => {
    const files = baselineFiles();
    // Unusually, the first workout comes before the records and the others after them.
    const [ride, ...rest] = baselineWorkouts();
    files['apple_health_export/export.xml'] =
      XML_HEAD + ride + recordLines(3000) + rest.join('') + XML_TAIL;
    const zip = await archive(files);

    const rec = await importArchive(failingAfter(zip, 'apple_health_export/export.xml', 2));
    expect(rec.skips).toEqual([
      {
        name: 'apple_health_export/export.xml',
        reason: 'Only some workout types could be read; the others were guessed from pace',
      },
    ]);
    expect(rec.activities.map((a) => [a.sourceId, a.sport])).toEqual([
      [workoutId(RIDE.start, RIDE.end), 'ride'],
      ['route-route_2024-05-01_8.06am', undefined],
      ['route-route_2024-05-02_6.20pm', undefined],
      ['route-route_2024-05-02_6.50pm', undefined],
    ]);

    // Damaged from the first byte on: nothing was read, and the wording says so.
    const nothing = await importArchive(failingAfter(zip, 'apple_health_export/export.xml', 0));
    expect(nothing.skips.map((s) => s.reason)).toEqual([
      'Workout types could not be read, so they were guessed from pace',
    ]);
    expect(nothing.activities).toHaveLength(4);
  });

  it('explains, once, an export without any workout route', async () => {
    const rec = await importArchive(
      await archive({
        'apple_health_export/export.xml': exportXml(
          [
            workoutXml({ type: 'Yoga', start: utc(2024, 5, 4, 17), end: utc(2024, 5, 4, 17, 45) }),
            workoutXml({
              type: 'Running',
              start: utc(2024, 5, 5, 7),
              end: utc(2024, 5, 5, 8),
              indoor: true,
            }),
            workoutXml({ type: 'Walking', start: utc(2024, 5, 6, 7), end: utc(2024, 5, 6, 8) }),
          ],
          300,
        ),
        'apple_health_export/export_cda.xml': CDA,
      }),
    );
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toEqual([
      {
        name: 'Apple Health export',
        reason:
          'This export contains no workout routes (only outdoor workouts recorded with GPS have one)',
      },
    ]);
  });

  it('explains, once, an export whose workouts name routes that were not packed', async () => {
    const files = baselineFiles();
    for (const name of Object.keys(files)) if (name.includes('workout-routes')) delete files[name];
    const rec = await importArchive(await archive(files));
    // Not three activities "without a GPS route": the routes exist, they are just not here.
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toEqual([
      {
        name: 'Apple Health export',
        reason:
          'The workout-routes folder is missing from this archive, so there are no routes to read',
      },
    ]);
  });

  it('names the XML as the problem when it is unreadable and there are no routes either', async () => {
    const files: Files = {
      'apple_health_export/export.xml': exportXml([], 50),
      'apple_health_export/export_cda.xml': CDA,
    };
    const damaged = madeUnreadable(zipBytes(files), 'apple_health_export/export.xml');
    const rec = await importArchive(await openZip(new Blob([damaged.slice()])));
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toHaveLength(1);
    expect(rec.skips[0]?.name).toBe('apple_health_export/export.xml');
    expect(rec.skips[0]?.reason).toMatch(/LZMA, which is not supported/);
  });

  it('makes one skip of an archive that is no export at all', async () => {
    for (const files of [{}, { 'notes.txt': 'hello' }, { 'export.xml': '<root/>' }] as Files[]) {
      const rec = await importArchive(await archive(files));
      expect(rec.activities).toEqual([]);
      expect(rec.skips).toHaveLength(1);
      expect(rec.skips[0]?.reason).toMatch(/no workout routes/);
    }
  });

  it('imports routes listed inside the XML, as exports before 2019 have them', async () => {
    const run = { start: utc(2018, 6, 1, 5), end: utc(2018, 6, 1, 5, 40) };
    const ride = { start: utc(2018, 6, 2, 5), end: utc(2018, 6, 2, 6) };
    const locations = (start: number, count: number, lat: number): string => {
      let xml = '  <WorkoutRoute sourceName="Watch" sourceVersion="4.3">\n';
      for (let i = 0; i < count; i++) {
        xml += `   <Location date="${appleDate(start + i)}" latitude="${lat}" longitude="${(13.4 + i * 0.00004).toFixed(6)}" altitude="35.1" horizontalAccuracy="${i === 0 ? 80 : 5}" verticalAccuracy="3" course="90" speed="2.7"/>\n`;
      }
      return `${xml}  </WorkoutRoute>\n`;
    };
    const rec = await importArchive(
      await archive({
        'apple_health_export/export.xml': exportXml(
          [
            workoutXml({ type: 'Cycling', ...ride, children: locations(ride.start + 1, 50, 52.6) }),
            workoutXml({
              ...run,
              totalDistance: [7.5, 'km'],
              durationMin: 39,
              children: locations(run.start + 1, 40, 52.5),
            }),
            workoutXml({
              type: 'Walking',
              start: utc(2018, 6, 3, 5),
              end: utc(2018, 6, 3, 6),
              children: locations(0, 1, 52.7),
            }),
          ],
          300,
        ),
        'apple_health_export/export_cda.xml': CDA,
      }),
    );
    expect(rec.skips).toEqual([]);
    expect(rec.labels()).toEqual([SCAN_LABEL, ROUTES_LABEL]);
    expect(rec.activities).toHaveLength(2);
    expect(rec.activities[0]).toMatchObject({
      sourceId: workoutId(run.start, run.end),
      sport: 'run',
      startTime: run.start * 1000,
      durationS: 2340,
      distanceM: 7500,
      detail: 'full',
    });
    // 40 points, the first one without a GPS fix.
    expect(points(rec.activities[0])).toBe(39);
    expect(rec.activities[0]?.segments[0]?.time?.[0]).toBe(run.start + 2);
    expect(rec.activities[1]).toMatchObject({
      sourceId: workoutId(ride.start, ride.end),
      sport: 'ride',
    });
    expect(points(rec.activities[1])).toBe(49);
  });
});

// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: times that are not those of a recording', () => {
  const ROUTE = 'route_2024-05-01_8.06am.gpx';
  const withRoute = (workout: string, route: string): Promise<ZipArchive> =>
    archive({
      'apple_health_export/export.xml': exportXml([workout], 50),
      'apple_health_export/export_cda.xml': CDA,
      [`apple_health_export/workout-routes/${ROUTE}`]: route,
    });

  it('keeps the workout’s own start for a route file whose times stand still', async () => {
    // Every point stamped with the same second: nothing to judge speed by.
    const frozen = routeGpx({ start: RUN.start + 2 }).replace(
      /<time>[^<]*<\/time><extensions>/g,
      `<time>${isoTime(RUN.start + 2)}</time><extensions>`,
    );
    const rec = await importArchive(
      await withRoute(workoutXml({ ...RUN, routes: [ROUTE] }), frozen),
    );
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(1);
    const run = rec.activities[0];
    expect(points(run)).toBe(30);
    expect(run?.segments[0]).not.toHaveProperty('time');
    // The workout record is the Health app's own statement of when the run was.
    expect(run?.startTime).toBe(RUN.start * 1000);
    expect(run).not.toHaveProperty('startApprox');
    expect(run?.sport).toBe('run');
  });

  it('imports a route file stamped with 1970 without point times', async () => {
    const zero = routeGpx({ start: 0 });
    const rec = await importArchive(await withRoute(workoutXml({ ...RUN, routes: [ROUTE] }), zero));
    expect(points(rec.activities[0])).toBe(30);
    expect(rec.activities[0]?.segments[0]).not.toHaveProperty('time');
    expect(rec.activities[0]?.startTime).toBe(RUN.start * 1000);
  });

  it('does not date a workout by a start that cannot be real, but still knows it by it', async () => {
    // The year 9999: what damage to one of the dates of the export can look like.
    const start = utc(9999, 5, 1, 5, 35, 10);
    const end = utc(9999, 5, 1, 6, 6, 40);
    const rec = await importArchive(
      await withRoute(
        workoutXml({ start, end, routes: [ROUTE] }),
        routeGpx({ start: RUN.start + 2 }),
      ),
    );
    expect(rec.activities).toHaveLength(1);
    const run = rec.activities[0];
    expect(run).not.toHaveProperty('startTime');
    expect(run?.sourceId).toBe(workoutId(start, end));
    // The route's own times are real, and they are what the engine then goes by.
    expect(run?.segments[0]?.time?.[0]).toBe(RUN.start + 2);
    expect(points(run)).toBe(30);
  });

  it('strips unbelievable times from routes listed inside the XML', async () => {
    const run = { start: utc(2018, 6, 1, 5), end: utc(2018, 6, 1, 5, 40) };
    const locations = (date: (i: number) => string): string => {
      let xml = '  <WorkoutRoute sourceName="Watch" sourceVersion="4.3">\n';
      for (let i = 0; i < 20; i++) {
        xml += `   <Location date="${date(i)}" latitude="52.5" longitude="${(13.4 + i * 0.00004).toFixed(6)}" altitude="35.1" horizontalAccuracy="5" verticalAccuracy="3" course="90" speed="2.7"/>\n`;
      }
      return `${xml}  </WorkoutRoute>\n`;
    };
    for (const [what, date] of [
      ['one moment for every point', () => appleDate(run.start + 1)],
      ['the year 2999', (i: number) => appleDate(utc(2999, 6, 1, 5) + i)],
      ['the zero of computer clocks', (i: number) => appleDate(i)],
    ] as const) {
      const rec = await importArchive(
        await archive({
          'apple_health_export/export.xml': exportXml(
            [workoutXml({ ...run, children: locations(date) })],
            50,
          ),
          'apple_health_export/export_cda.xml': CDA,
        }),
      );
      expect(rec.activities, what).toHaveLength(1);
      expect(points(rec.activities[0]), what).toBe(20);
      expect(rec.activities[0]?.segments[0], what).not.toHaveProperty('time');
      expect(rec.activities[0]?.startTime, what).toBe(run.start * 1000);
    }
  });

  it('imports an unclaimed route file with made-up times as a route without a date', async () => {
    const rec = await importArchive(
      await archive({
        [`apple_health_export/workout-routes/${ROUTE}`]: routeGpx({ start: 0 }).replace(
          /<metadata>[\s\S]*<\/metadata>/,
          '',
        ),
      }),
    );
    expect(rec.activities).toHaveLength(1);
    expect(points(rec.activities[0])).toBe(30);
    expect(rec.activities[0]?.segments[0]).not.toHaveProperty('time');
    expect(rec.activities[0]).not.toHaveProperty('startTime');
    expect(rec.activities[0]?.sourceId).toBe('route-route_2024-05-01_8.06am');
  });
});

// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: limits that were reached', () => {
  // The real limits take hundreds of thousands of workouts to reach, so small ones are passed in.
  const EXPORT = 'Apple Health export';
  const DAY = 86_400;
  const first = { start: utc(2024, 5, 1, 5, 35, 10), end: utc(2024, 5, 1, 6, 6, 40) };
  const day = (i: number) => ({ start: first.start + i * DAY, end: first.end + i * DAY });
  const routeName = (i: number): string => `route_2024-05-0${i + 1}_8.06am.gpx`;
  const limited = (limits: Partial<AppleHealthLimits>): AppleHealthLimits => ({
    ...APPLE_HEALTH_LIMITS,
    ...limits,
  });

  async function importLimited(
    files: Files,
    limits: Partial<AppleHealthLimits>,
    overrides: Partial<ImportSink> = {},
  ): Promise<Recorder> {
    const rec = recorder(overrides);
    await importAppleHealthExport(await archive(files), rec.sink, limited(limits));
    return rec;
  }

  /** Five runs on five days, each with a route file of its own, at latitudes 50 to 54. */
  function fiveRuns(): Files {
    const files: Files = {
      'apple_health_export/export.xml': exportXml(
        [0, 1, 2, 3, 4].map((i) => workoutXml({ ...day(i), routes: [routeName(i)] })),
        50,
      ),
      'apple_health_export/export_cda.xml': CDA,
    };
    for (let i = 0; i < 5; i++) {
      files[`apple_health_export/workout-routes/${routeName(i)}`] = routeGpx({
        start: day(i).start + 2,
        lat: 50 + i,
      });
    }
    return files;
  }

  it('allows what the comments in the importer say it allows', () => {
    expect(APPLE_HEALTH_LIMITS).toEqual({
      workouts: 200_000,
      inlinePoints: 4_000_000,
      routeNameCharacters: 16 * 1024 * 1024,
    });
  });

  it('says nothing when no limit is reached', async () => {
    const rec = await importLimited(fiveRuns(), {});
    expect(rec.skips).toEqual([]);
    expect(rec.activities.map((a) => a.sport)).toEqual(['run', 'run', 'run', 'run', 'run']);
    // Exactly at the limit is not beyond it.
    const atTheLimit = await importLimited(fiveRuns(), { workouts: 5 });
    expect(atTheLimit.skips).toEqual([]);
  });

  it('says how many workouts were passed over, and still imports their route files', async () => {
    const rec = await importLimited(fiveRuns(), { workouts: 3 });
    expect(rec.skips).toEqual([
      {
        name: EXPORT,
        reason:
          'The limit of 3 workouts was reached: 2 more were passed over (a route file of one of ' +
          'those is still imported, with the kind of workout guessed from pace)',
      },
    ]);
    // No route is lost. The first three are the workouts, with everything known about them; the
    // other two come from their files alone, with no type to go by.
    expect(rec.activities.map((a) => [a.sourceId, a.sport, a.segments[0]?.lat[0]])).toEqual([
      [workoutId(day(0).start, day(0).end), 'run', 50],
      [workoutId(day(1).start, day(1).end), 'run', 51],
      [workoutId(day(2).start, day(2).end), 'run', 52],
      ['route-route_2024-05-04_8.06am', undefined, 53],
      ['route-route_2024-05-05_8.06am', undefined, 54],
    ]);
  });

  it('counts towards the limit only the workouts it keeps', async () => {
    // Indoor workouts that name no route are dropped as they are read: fifty of them in front
    // do not use up a limit of five.
    const yoga = workoutXml({ ...day(9), type: 'Yoga', indoor: true });
    const files = fiveRuns();
    files['apple_health_export/export.xml'] = exportXml(
      [
        ...Array.from({ length: 50 }, () => yoga),
        ...[0, 1, 2, 3, 4].map((i) => workoutXml({ ...day(i), routes: [routeName(i)] })),
      ],
      50,
    );
    const rec = await importLimited(files, { workouts: 5 });
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toHaveLength(5);
  });

  it('writes large numbers the way people read them', async () => {
    const files = fiveRuns();
    files['apple_health_export/export.xml'] = exportXml(
      [
        workoutXml({ ...day(0), routes: [routeName(0)] }),
        ...Array.from({ length: 1234 }, (_, i) => workoutXml({ ...day(10 + i) })),
      ],
      0,
    );
    const rec = await importLimited(files, { workouts: 1 });
    expect(rec.skips[0]?.reason).toMatch(
      /^The limit of 1 workout was reached: 1,234 more were passed over /,
    );
    const one = await importLimited(fiveRuns(), { workouts: 4 });
    expect(one.skips[0]?.reason).toMatch(
      /^The limit of 4 workouts was reached: 1 more was passed over /,
    );
  });

  it('hands a limit over as a note, not as a skipped file, to a report that keeps notes', async () => {
    // No file was skipped: the report must not count one.
    const notes: { name: string; text: string }[] = [];
    const rec = await importLimited(
      fiveRuns(),
      { workouts: 4 },
      { note: (note) => void notes.push(note) },
    );
    expect(rec.skips).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.name).toBe(EXPORT);
    expect(notes[0]?.text).toMatch(/^The limit of 4 workouts was reached: 1 more was passed over /);
    expect(rec.activities).toHaveLength(5);
  });

  /** A workout of exports made before 2019: every point of the route listed in the XML itself. */
  function inlineWorkout(i: number, points: number): string {
    const { start, end } = day(i);
    let xml = '  <WorkoutRoute sourceName="Watch" sourceVersion="4.3">\n';
    for (let p = 0; p < points; p++) {
      xml += `   <Location date="${appleDate(start + p)}" latitude="${50 + i}" longitude="${(13.4 + p * 0.00004).toFixed(6)}" altitude="35.1" horizontalAccuracy="5" verticalAccuracy="3" course="90" speed="2.7"/>\n`;
    }
    return workoutXml({ start, end, children: `${xml}  </WorkoutRoute>\n` });
  }

  it('says how many points of routes written into the XML were left out', async () => {
    // Room for 50: the first route costs 16 for being a route and keeps 34 of its 40 points, the
    // second route gets nothing, and neither does the third.
    const rec = await importLimited(
      {
        'apple_health_export/export.xml': exportXml(
          [inlineWorkout(0, 40), inlineWorkout(1, 40), inlineWorkout(2, 25)],
          50,
        ),
        'apple_health_export/export_cda.xml': CDA,
      },
      { inlinePoints: 50 },
    );
    expect(rec.skips).toEqual([
      {
        name: EXPORT,
        reason:
          'Routes written into the export itself (exports made before 2019) are read up to 50 ' +
          'points: about 71 more, in 3 workouts, were left out, so those routes are cut short ' +
          'or missing',
      },
    ]);
    expect(rec.activities.map((a) => [a.sourceId, points(a)])).toEqual([
      [workoutId(day(0).start, day(0).end), 34],
    ]);
  });

  it('says how many names of route files were passed over, and still imports those routes', async () => {
    // Each name costs its 27 characters and 16 more: room for the names of two workouts.
    const rec = await importLimited(fiveRuns(), { routeNameCharacters: 2 * (27 + 16) + 10 });
    expect(rec.skips).toEqual([
      {
        name: EXPORT,
        reason:
          'Only so many names of route files can be kept: 3 more, in 3 workouts, were passed ' +
          'over (those routes are still imported, each on its own, matched to a workout by time ' +
          'where possible)',
      },
    ]);
    // The routes of the last three are found by the time they began, which gives them the type
    // of their workout but an identity of their own.
    expect(rec.activities.map((a) => [a.sourceId, a.sport, a.segments[0]?.lat[0]])).toEqual([
      [workoutId(day(0).start, day(0).end), 'run', 50],
      [workoutId(day(1).start, day(1).end), 'run', 51],
      ['route-route_2024-05-03_8.06am', 'run', 52],
      ['route-route_2024-05-04_8.06am', 'run', 53],
      ['route-route_2024-05-05_8.06am', 'run', 54],
    ]);
  });

  it('counts a single name and a single workout as one', async () => {
    const rec = await importLimited(fiveRuns(), { routeNameCharacters: 4 * (27 + 16) + 10 });
    expect(rec.skips.map((s) => s.reason)).toEqual([
      'Only so many names of route files can be kept: 1 more, in 1 workout, was passed over ' +
        '(those routes are still imported, each on its own, matched to a workout by time where ' +
        'possible)',
    ]);
  });

  it('puts what it has to say about limits in front of everything else in the report', async () => {
    // The list shown to the user is cut after a hundred lines; a limit must not be what is cut.
    const files = fiveRuns();
    const bytes = zipBytes(files);
    const rec = recorder();
    await importAppleHealthExport(
      await openZip(
        new Blob([
          madeUnreadable(bytes, `apple_health_export/workout-routes/${routeName(0)}`).slice(),
        ]),
      ),
      rec.sink,
      limited({ workouts: 3, routeNameCharacters: 27 + 16 }),
    );
    expect(rec.skips.map((s) => s.name)).toEqual([
      EXPORT,
      EXPORT,
      `apple_health_export/workout-routes/${routeName(0)}`,
    ]);
    expect(rec.skips[0]?.reason).toMatch(/^The limit of 3 workouts was reached: 2 more /);
    expect(rec.skips[1]?.reason).toMatch(/^Only so many names of route files can be kept: 2 more/);
  });

  it('says nothing about limits when the import was stopped during the scan', async () => {
    // Asked once before the scan and then with every piece of the XML: the second answer stops it.
    let asked = 0;
    const rec = await importLimited(fiveRuns(), { workouts: 1 }, { cancelled: () => ++asked > 1 });
    expect(asked).toBe(2);
    expect(rec.skips).toEqual([]);
    expect(rec.activities).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('importAppleHealthExport: stopping, and input that is not what it should be', () => {
  it('stops reading the XML as soon as the import is cancelled, and stays quiet', async () => {
    const whole = rechunked(await archive(baselineFiles()), 4096);
    await importArchive(whole);
    const chunksOfAFullRun = whole.chunks;
    expect(chunksOfAFullRun).toBeGreaterThan(100);

    const zip = rechunked(await archive(baselineFiles()), 4096);
    let polls = 0;
    const rec = await importArchive(zip, { cancelled: () => ++polls > 20 });
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toEqual([]);
    expect(rec.labels()).toEqual([SCAN_LABEL]);
    // One chunk to recognise the XML, then twenty-odd of the scan: nowhere near the whole file.
    expect(zip.chunks).toBeLessThan(30);
  });

  it('stops between routes when cancelled', async () => {
    let cancelled = false;
    const rec = recorder({ cancelled: () => cancelled });
    const activity = rec.sink.activity;
    rec.sink.activity = (parsed, source) => {
      void activity(parsed, source);
      if (rec.activities.length === 2) cancelled = true;
    };
    await importAppleHealthExport(await archive(baselineFiles()), rec.sink);
    expect(rec.activities.map((a) => a.sourceId)).toEqual([
      workoutId(RUN.start, RUN.end),
      workoutId(LONG_RUN.start, LONG_RUN.end),
    ]);
    expect(rec.skips).toEqual([]);
    // No closing "3 of 3": the import did not finish.
    expect(rec.progress.some((p) => p.label === ROUTES_LABEL && p.done === p.total)).toBe(false);
  });

  it('does nothing at all when it is cancelled from the start', async () => {
    const rec = await importArchive(await archive(baselineFiles()), { cancelled: () => true });
    expect(rec.activities).toEqual([]);
    expect(rec.skips).toEqual([]);
    expect(rec.progress).toEqual([]);
  });

  it('waits for the sink to take each activity before reading the next route', async () => {
    const order: string[] = [];
    const rec = recorder({
      async activity(parsed) {
        order.push(`start ${parsed.sourceId}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`end ${parsed.sourceId}`);
      },
    });
    await importAppleHealthExport(await archive(baselineFiles()), rec.sink);
    const ids = baseline.activities.map((a) => a.sourceId);
    expect(order).toEqual(ids.flatMap((id) => [`start ${id}`, `end ${id}`]));
  });

  it('survives junk before, between and inside the workouts', async () => {
    const files = baselineFiles();
    const [ride, walk, run, indoor, longRun, yoga] = baselineWorkouts() as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    files['apple_health_export/export.xml'] =
      XML_HEAD +
      ' <Record type="broken" value="<<Workout"/>\n' +
      ' <Workout\n' + // a start tag that never ends...
      ' < Workout x="1"> <Workoutx y="2"/> <Workout>\n' +
      recordLines(200) +
      ride +
      ' <Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="cut off he' + // ...and another
      walk +
      // A workout whose end tag was lost: the next workout must not be swallowed by it.
      run.replace(' </Workout>\n', '') +
      indoor +
      '\u0000\u0001 &&& ]]> <![CDATA[ <Workout a="b"> ]]> <!-- <Workout c="d"> -->\n' +
      longRun.replace(
        '<MetadataEntry key="HKTimeZone"',
        '<MetadataEntry key="HKTimeZone" key="HKTimeZone"',
      ) +
      yoga +
      ' </Workout>\n </Workout>\n' +
      XML_TAIL;
    const rec = await importArchive(await archive(files));
    expect(rec.activities).toEqual(baseline.activities);
    expect(rec.skips).toEqual([]);
  });

  it('never throws, whatever is in the XML', async () => {
    const good = exportXml(baselineWorkouts(), 100);
    const bytes = strToU8(good);
    let seed = 20261205;
    const random = (below: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % below;
    };
    const variants: Uint8Array[] = [
      new Uint8Array(0),
      strToU8('<HealthData'),
      strToU8('<!DOCTYPE HealthData ['),
      strToU8(`${XML_HEAD}<Workout `),
      strToU8(`${XML_HEAD}<Workout a="`),
      strToU8(`${XML_HEAD}<Workout workoutActivityType="HKWorkoutActivityTypeRunning">`),
      strToU8(`${XML_HEAD}${'<Workout a="b"/>'.repeat(5000)}`),
      strToU8(`${XML_HEAD}${'<Workout a="b">'.repeat(5000)}`),
      strToU8(`${XML_HEAD}${'</Workout>'.repeat(5000)}`),
      strToU8(
        `${XML_HEAD}<Workout a="b">${'<WorkoutRoute><FileReference path="x.gpx"/>'.repeat(5000)}`,
      ),
      strToU8(
        `${XML_HEAD}<Workout a="b">${Array.from({ length: 20000 }, (_, i) => `<FileReference path="${i}.gpx"/>`).join('')}</Workout>`,
      ),
    ];
    // The good file cut off at random places, and with random bytes overwritten.
    for (let i = 0; i < 25; i++) variants.push(bytes.slice(0, random(bytes.length)));
    for (let i = 0; i < 25; i++) {
      const damaged = bytes.slice();
      for (let k = 0; k < 40; k++)
        damaged[XML_HEAD.length + random(bytes.length - XML_HEAD.length)] = random(256);
      variants.push(damaged);
    }
    for (const [i, xml] of variants.entries()) {
      const files = baselineFiles();
      files['apple_health_export/export.xml'] = xml;
      const rec = await importArchive(await archive(files));
      // Whatever became of the workouts, every route of the archive is accounted for.
      expect(
        rec.activities.reduce((n, a) => n + points(a), 0),
        `variant ${i}`,
      ).toBe(57 + 30 + 30 + 40);
    }
  });

  it('passes on a failure of the sink instead of hiding it', async () => {
    const zip = await archive(baselineFiles());
    const failing = recorder({
      activity() {
        throw new Error('database is full');
      },
    });
    await expect(importAppleHealthExport(zip, failing.sink)).rejects.toThrow('database is full');
  });
});
