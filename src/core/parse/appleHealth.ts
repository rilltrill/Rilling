import type { ParsedActivity, RawSegment, Sport } from '../types';
import { SegmentBuilder, parseGpx } from './gpx';
import { decodeText, tooLargeReason } from './sniff';
import { sportFromLabel } from './sport';
import { isRecordingTimeMs, keepRecordedTimes } from './times';
import { tell } from './types';
import type { ImportSink, ZipArchive, ZipEntry } from './types';
import { detachString, parseXmlDateTime, parseXmlNumber, walkXml } from './xml';
import { ZipError } from './zip';

/*
 * Apple Health's "Export All Health Data" in one paragraph. The phone writes a ZIP with one folder
 * in it. That folder holds one huge XML file listing every health sample ever recorded (heart
 * rate, steps, sleep: millions of <Record .../> lines, commonly 1-4 GB once unpacked), a second
 * XML in a clinical format we have no use for, and a folder "workout-routes" with one small GPX
 * file per GPS route. A route file is nothing but points: what kind of workout it belongs to (a
 * run? a bike ride?) is only written in the huge XML, in a <Workout> element that names the route
 * file. Those <Workout> elements sit near the END of the XML, behind all the records.
 *
 * So the import goes: list the route files, read the huge XML once from start to end without ever
 * holding more than a few megabytes of it, keep a few numbers per workout, and then read the route
 * files one by one, each labelled with what its workout said.
 *
 * Nothing in the archive can be found by name: the folder, the XML files and the archive itself are
 * named in the language of the phone ("eksport.xml", "exportar.xml", "dati esportati.xml"). Only
 * the two sub-folders "workout-routes" and "electrocardiograms" are spelt the same everywhere.
 */

// ---------------------------------------------------------------------------------------------
// Limits and wording
// ---------------------------------------------------------------------------------------------

const MEGABYTE = 1024 * 1024;

/**
 * The most text one <Workout> element may hold. Ordinary ones are a few kilobytes; the largest
 * honest ones come from exports made before 2019, which list every GPS point of the route inside
 * the element (about 200 bytes a point, so 17 MB for a 24-hour race). Anything beyond this limit
 * is a damaged file in which an end tag went missing, and collecting it would exhaust the memory.
 */
export const MAX_WORKOUT_BLOCK_BYTES = 64 * MEGABYTE;

/** A route file is read into memory whole. A 24-hour recording is about 18 MB. */
const MAX_ROUTE_FILE_BYTES = 128 * MEGABYTE;

/** Twenty years of thirty workouts a day. More than this is not a health export but an attack. */
const MAX_WORKOUTS = 200_000;

/**
 * Route points listed inside the XML (old exports only, see `readWorkoutBlock`) have to be kept
 * until the scan is over, at 24 bytes each. This allows for over a thousand hours of recordings,
 * far more than the couple of years in which exports were written that way can hold.
 */
const MAX_INLINE_POINTS = 4_000_000;

/** A segment of its own costs memory even with a single point in it; counted as this many. */
const INLINE_SEGMENT_COST = 16;

/**
 * A workout has one route, or a handful after pauses. The limits keep a file that lists route
 * files by the million inside one workout from being remembered in full.
 */
const MAX_ROUTE_FILES_PER_WORKOUT = 64;
/** No file system allows longer file names. */
const MAX_FILE_NAME_LENGTH = 255;
/**
 * The two limits above and the one on workouts still multiply to three gigabytes of names
 * (200,000 workouts x 64 files x 255 characters), which a hostile XML of a few megabytes, once
 * packed, could ask to have remembered. So the names of all workouts together have a budget too,
 * like the inline points: this many characters, each name counted with a surcharge for what a
 * string costs beyond its text. A real name has 27 characters ("route_2024-05-01_8.06am.gpx"), so
 * this is room for 370,000 of them; the heaviest real exports have a few tens of thousands.
 * Workouts read after the budget is spent are treated as if they named no file, and their routes
 * are then found by time (see `findWorkoutAt`).
 */
const MAX_ROUTE_NAME_CHARACTERS = 16 * MEGABYTE;
const ROUTE_NAME_SURCHARGE = 16;

/**
 * The three limits above that an export can run into while everything about it is in order (it is
 * merely enormous). Reading does not stop there without a word: what was passed over is counted
 * and the report says so (see `limitNotes`). They can be passed to `importAppleHealthExport`,
 * which is how the tests reach them without building archives of that size.
 */
export interface AppleHealthLimits {
  /** How many workouts are kept (see MAX_WORKOUTS). */
  workouts: number;
  /** How many route points listed inside the XML are kept (see MAX_INLINE_POINTS). */
  inlinePoints: number;
  /** How many characters of route file names are kept (see MAX_ROUTE_NAME_CHARACTERS). */
  routeNameCharacters: number;
}

export const APPLE_HEALTH_LIMITS: Readonly<AppleHealthLimits> = Object.freeze({
  workouts: MAX_WORKOUTS,
  inlinePoints: MAX_INLINE_POINTS,
  routeNameCharacters: MAX_ROUTE_NAME_CHARACTERS,
});
/** The longest real activity type is "HKWorkoutActivityTypeHighIntensityIntervalTraining". */
const MAX_TYPE_LENGTH = 100;

/** How many of the largest XML files are looked into when searching for the main one. */
const MAX_XML_CANDIDATES = 16;
/** The main XML announces itself in its first few lines; this much of it is looked at. */
const XML_SNIFF_BYTES = 4096;
const HEALTH_DATA_ROOT = /<(?:!DOCTYPE\s+)?HealthData\b/;

/**
 * Same threshold as for Apple's route files (see MAX_H_ACC_M in gpx.ts): a position that is only
 * accurate to 65 m or worse was derived from Wi-Fi or cell towers, not from GPS.
 */
const MAX_H_ACC_M = 65;

/**
 * A route that no workout names is matched to a workout by time. Recording starts a moment before
 * or after the workout does (the watch is still looking for satellites, or was already tracking).
 */
const TIME_MATCH_SLACK_MS = 60_000;
/**
 * How many workouts are looked at, at most, to find the one a route belongs to (see
 * `findWorkoutAt`). Normally it is the first or second one looked at. The limit is for an XML with
 * workouts by the hundred thousand, where looking at each of them for each route file would take
 * minutes.
 */
const MAX_MATCH_STEPS = 256;

/**
 * The latest instant a JavaScript `Date` can hold (100 million days after 1970). An end computed
 * from a start and a duration beyond it is not a moment in time.
 */
const MAX_INSTANT_MS = 8.64e15;

const SCAN_LABEL = 'Scanning Apple Health records';
const ROUTES_LABEL = 'Reading workout routes';
/** Progress is reported at most this often: every report is a message to the user interface. */
const SCAN_PROGRESS_INTERVAL_MS = 250;
const ROUTE_PROGRESS_INTERVAL_MS = 100;

/** Shown as the "file name" for things that concern the export as a whole. */
const EXPORT_NAME = 'Apple Health export';
const NO_ROUTES =
  'This export contains no workout routes (only outdoor workouts recorded with GPS have one)';
const ROUTE_FILES_MISSING =
  'The workout-routes folder is missing from this archive, so there are no routes to read';
const TYPES_UNREADABLE = 'Workout types could not be read, so they were guessed from pace';
const TYPES_PARTLY_READ =
  'Only some workout types could be read; the others were guessed from pace';
const UNREADABLE = 'Could not be read';

/** A count as it is shown: "1,234,567". */
function shown(count: number): string {
  return count.toLocaleString('en');
}

function workoutsShown(count: number): string {
  return count === 1 ? '1 workout' : `${shown(count)} workouts`;
}

function isCancelled(sink: ImportSink): boolean {
  return sink.cancelled?.() === true;
}

/** Words for the user when a member of the archive could not be read. */
function readFailureReason(err: unknown): string {
  // ZipError messages are written to be shown; anything else would be a programming error whose
  // text helps nobody.
  return err instanceof ZipError ? err.message : UNREADABLE;
}

// ---------------------------------------------------------------------------------------------
// What is in the archive, judged by member names alone
// ---------------------------------------------------------------------------------------------

function baseName(path: string): string {
  return path.substring(path.lastIndexOf('/') + 1);
}

function dirName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.substring(0, slash);
}

/** True when `lowerPath` lies in a folder called `folder`, at any depth. */
function isInFolder(lowerPath: string, folder: string): boolean {
  return lowerPath.startsWith(`${folder}/`) || lowerPath.includes(`/${folder}/`);
}

/**
 * People unpack the export on a Mac and zip the folder again, and the Mac's archiver then adds a
 * "__MACOSX" folder with a "._name" twin of every file (a few hundred bytes of Finder metadata).
 * Those twins end in .gpx and .xml like the real files, so they have to be told apart by name.
 */
function isSystemClutter(lowerPath: string): boolean {
  return lowerPath
    .split('/')
    .some((part) => part === '__macosx' || (part.startsWith('.') && part !== '.' && part !== '..'));
}

interface ExportLayout {
  /** The GPX files under workout-routes/, in archive order. */
  routes: ZipEntry[];
  /** XML files that could be the main one (never the route folder's, never the clinical one). */
  xmlFiles: ZipEntry[];
  /** The archive is laid out like a Health export, even if it has no routes. */
  looksLikeExport: boolean;
}

function readLayout(zip: ZipArchive): ExportLayout {
  const routes: ZipEntry[] = [];
  const xmlFiles: ZipEntry[] = [];
  /** Folders (lower-case paths) that directly contain a candidate XML / the clinical XML / ECGs. */
  const xmlFolders = new Set<string>();
  const clinicalFolders = new Set<string>();
  const ecgParents = new Set<string>();

  for (const entry of zip.entries) {
    if (entry.isDirectory) continue;
    const path = entry.name.toLowerCase();
    if (isSystemClutter(path)) continue;

    if (isInFolder(path, 'workout-routes')) {
      if (path.endsWith('.gpx')) routes.push(entry);
      continue;
    }
    if (isInFolder(path, 'electrocardiograms')) {
      const folder = dirName(path);
      if (path.endsWith('.csv') && baseName(folder) === 'electrocardiograms') {
        ecgParents.add(dirName(folder));
      }
      continue;
    }
    if (!path.endsWith('.xml')) continue;
    // The second XML of an export is the same data as a "clinical document" for doctors' software.
    // Its name is the one thing next to the main XML that was found to stay untranslated.
    if (baseName(path) === 'export_cda.xml') {
      clinicalFolders.add(dirName(path));
    } else {
      xmlFiles.push(entry);
      xmlFolders.add(dirName(path));
    }
  }

  // Without routes, an export is recognised by what surrounds its XML: the clinical twin, the
  // folder of ECG recordings, or the folder name an English-language phone uses. A lone
  // "export.xml" is deliberately not enough: plenty of other programs write files of that name.
  let looksLikeExport = false;
  for (const folder of xmlFolders) {
    if (
      clinicalFolders.has(folder) ||
      ecgParents.has(folder) ||
      baseName(folder) === 'apple_health_export'
    ) {
      looksLikeExport = true;
      break;
    }
  }
  return { routes, xmlFiles, looksLikeExport };
}

/** True when the archive looks like an Apple Health export (export.xml and/or workout-routes/). */
export function isAppleHealthExport(zip: ZipArchive): boolean {
  const layout = readLayout(zip);
  return layout.routes.length > 0 || layout.looksLikeExport;
}

// ---------------------------------------------------------------------------------------------
// Finding the <Workout> elements in a stream of bytes
// ---------------------------------------------------------------------------------------------

const LT = 0x3c; // <
const GT = 0x3e; // >
const SLASH = 0x2f; // /
const DQUOTE = 0x22; // "
const SQUOTE = 0x27; // '
const UPPER_W = 0x57; // W

function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

const OPEN_TAG = asciiBytes('<Workout');
const CLOSE_TAG = asciiBytes('</Workout');

function isXmlSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x09 || byte === 0x0d;
}

/** Where the scanner is: between workouts, inside a workout's start tag, or among its children. */
const SEARCH = 0;
const START_TAG = 1;
const BODY = 2;

export interface WorkoutScanner {
  /** The next piece of the file. Pieces may be cut anywhere: inside a tag, inside a character. */
  push(chunk: Uint8Array): void;
  /** After the last piece: hands out a final workout whose end tag never came. */
  end(): void;
}

/**
 * Finds every `<Workout ...>...</Workout>` element in an XML file that arrives in pieces, and
 * hands each to `onWorkout` as text. Everything else in the file is only ever looked at as bytes.
 *
 * Why not decode the file and use the XML tokenizer: turning 4 GB of bytes into JavaScript strings
 * just to throw 99.9 % of them away takes longer than unpacking the archive does and makes the
 * garbage collector work for every megabyte. Looking for the byte '<' is something the browser
 * does natively at gigabytes per second, and of all the tags in the file only the workout-related
 * ones begin with "<W", so nearly every '<' is dismissed after one more byte.
 *
 * What counts as a workout is "<Workout" followed by white space: `<WorkoutRoute`, `<WorkoutEvent`,
 * `<WorkoutStatistics` and `<WorkoutActivity` are its children. The element ends at its own
 * `</Workout>`, or at the end of its start tag when that is self-closing (`<Workout ... />`).
 * Being inside a string of a start tag is tracked, because '>' may legally appear there.
 *
 * Damage is contained instead of reported: a workout that is cut off by the start of the next one
 * is handed out as far as it goes, a start tag that never ends is dropped, and so is an element
 * larger than `maxBlockBytes` (an end tag went missing). Scanning always resumes right there.
 *
 * Comments and CDATA sections are not recognised, so a workout inside one would be found too. The
 * Health app writes neither (apart from comments in the DOCTYPE, which contain no tags).
 */
export function createWorkoutScanner(
  onWorkout: (xml: string) => void,
  maxBlockBytes: number = MAX_WORKOUT_BLOCK_BYTES,
): WorkoutScanner {
  let mode = SEARCH;
  /**
   * How many bytes of OPEN_TAG (or, with `closing`, of CLOSE_TAG) the input matches at this very
   * point; 0 when no tag of interest is underway. This is what survives from one chunk to the
   * next, so that a tag cut in two by a chunk boundary is still recognised.
   */
  let matched = 0;
  /** Which of the two tags is underway. Both begin with '<', so this is only known from 2 on. */
  let closing = false;
  /** Inside a start tag: the quote character of the string we are in (0: not in a string). */
  let quote = 0;
  /** Inside a start tag: the byte before this one, to tell "/>" from ">". */
  let previous = 0;
  /**
   * The workout being collected, as far as it came in earlier chunks. It begins right AFTER the
   * "<Workout" that started it, which may itself have been cut in two.
   */
  let parts: Uint8Array[] = [];
  let partsLength = 0;
  // One decoder for the whole scan. Asked to decode "as a stream", it keeps the first bytes of a
  // character that is cut in two by a chunk boundary until the rest arrives.
  const decoder = new TextDecoder();

  const drop = (): void => {
    parts = [];
    partsLength = 0;
  };

  /** Hands out the collected workout, ending with chunk[from, to); `trim` characters too many. */
  const emit = (chunk: Uint8Array, from: number, to: number, trim: number): void => {
    const collected = parts;
    const fits = partsLength + (to - from) <= maxBlockBytes;
    drop();
    if (!fits) return;
    let xml = '<Workout';
    for (const part of collected) xml += decoder.decode(part, { stream: true });
    xml += decoder.decode(chunk.subarray(from, to));
    onWorkout(trim > 0 ? xml.slice(0, -trim) : xml);
  };

  const push = (chunk: Uint8Array): void => {
    const n = chunk.length;
    /** Where in this chunk the bytes of the workout being collected begin. */
    let from = 0;
    let i = 0;

    while (i < n) {
      if (mode === START_TAG) {
        const byte = chunk[i] as number;
        if (byte === LT) {
          // XML allows no '<' in a start tag, not even inside a string (there it is written
          // "&lt;"). So this tag lost its end or one of its quotes. Forget it, and look at the
          // '<' again, as it may well begin the next workout. Without this rule, one damaged
          // quote would turn every string of the rest of the file inside out.
          drop();
          mode = SEARCH;
          continue;
        }
        if (quote !== 0) {
          if (byte === quote) quote = 0;
        } else if (byte === DQUOTE || byte === SQUOTE) {
          quote = byte;
        } else if (byte === GT) {
          if (previous === SLASH) {
            emit(chunk, from, i + 1, 0);
            mode = SEARCH;
          } else {
            mode = BODY;
          }
        }
        previous = byte;
        i++;
        continue;
      }

      if (matched === 0) {
        // The fast path, and where nearly all of the time goes: jump to the next '<'.
        const lt = chunk.indexOf(LT, i);
        if (lt === -1) break;
        i = lt + 1;
        matched = 1;
        // Deliberately no `continue`: the byte after the '<' is judged right below, and when the
        // '<' is the last byte of the chunk, the loop ends and the next chunk carries on from 1.
        if (i === n) break;
      }

      // A tag of interest is underway: compare byte by byte. A byte that does not fit is not
      // consumed, so that the search above sees it again (it may itself be a '<').
      const byte = chunk[i] as number;
      if (matched === 1) {
        if (byte === UPPER_W) {
          matched = 2;
          closing = false;
          i++;
        } else if (byte === SLASH && mode === BODY) {
          matched = 2;
          closing = true;
          i++;
        } else {
          matched = 0;
        }
      } else if (closing) {
        if (matched < CLOSE_TAG.length) {
          if (byte === CLOSE_TAG[matched]) {
            matched++;
            i++;
          } else {
            matched = 0;
          }
        } else if (byte === GT) {
          // "</Workout>" in full. (The children's end tags go on with a letter: </WorkoutRoute>.)
          matched = 0;
          emit(chunk, from, i + 1, 0);
          mode = SEARCH;
          i++;
        } else if (isXmlSpace(byte)) {
          i++; // "</Workout >" is legal XML
        } else {
          matched = 0;
        }
      } else if (matched < OPEN_TAG.length) {
        if (byte === OPEN_TAG[matched]) {
          matched++;
          i++;
        } else {
          matched = 0;
        }
      } else {
        // "<Workout" in full; this byte tells <Workout ...> from <WorkoutRoute ...>.
        matched = 0;
        if (isXmlSpace(byte)) {
          // A workout starting inside a workout means the outer one was cut off. What there is of
          // it is still worth reading; the "<Workout" at its end belongs to the new one.
          if (mode === BODY) emit(chunk, from, i, OPEN_TAG.length);
          mode = START_TAG;
          quote = 0;
          previous = 0;
          from = i;
        }
      }
    }

    if (mode !== SEARCH) {
      // The workout goes on in the next chunk. This chunk belongs to whoever produced it and may
      // be reused, so the part that is needed is copied.
      if (partsLength + (n - from) > maxBlockBytes) {
        drop();
        mode = SEARCH;
        // A half-read "<Workout" stays valid between workouts; a half-read "</Workout" does not.
        if (matched > 1 && closing) matched = 0;
      } else if (from < n) {
        parts.push(chunk.slice(from));
        partsLength += n - from;
      }
    }
  };

  const end = (): void => {
    // The file stops inside a workout (a cut-off export). With its start tag complete, what
    // arrived of it can be used; a start tag without an end cannot.
    if (mode === BODY) emit(new Uint8Array(0), 0, 0, 0);
    drop();
    mode = SEARCH;
    matched = 0;
  };

  return { push, end };
}

// ---------------------------------------------------------------------------------------------
// Reading one <Workout> element
// ---------------------------------------------------------------------------------------------

const APPLE_DATE = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/;

/**
 * Parses a date as export.xml writes it, "2024-05-01 07:35:10 +0200", into epoch MILLISECONDS
 * (NaN when it is not a date). The offset at the end is the phone's UTC offset on the day of the
 * export, not on the day of the workout, so the wall-clock time can be an hour off, but the
 * instant the two together describe is right, and the instant is all that is used.
 *
 * `Date.parse` is not used: this format is not one it is required to understand, and what
 * browsers make of it differs (some read it as local time, some refuse it).
 */
export function parseAppleDate(value: string | undefined): number {
  if (typeof value !== 'string' || value.length > 64) return NaN;
  const text = value.trim();
  const m = APPLE_DATE.exec(text);
  if (!m) {
    // Not Apple's own format. Tools that rewrite exports use ISO 8601 ("2024-05-01T07:35:10Z").
    const seconds = parseXmlDateTime(text);
    return Number.isNaN(seconds) ? NaN : Math.round(seconds * 1000);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const offsetHours = Number(m[8]);
  const offsetMinutes = Number(m[9]);
  if (
    year < 1970 || // also keeps Date.UTC from reading years 0-99 as 1900-1999
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 14 ||
    offsetMinutes > 59
  ) {
    return NaN;
  }
  const wallClock = Date.UTC(year, month - 1, day, hour, minute, second);
  // Date.UTC turns 30 February into 1 or 2 March instead of refusing it.
  if (new Date(wallClock).getUTCDate() !== day) return NaN;
  const offsetMs = (offsetHours * 60 + offsetMinutes) * 60_000;
  // "07:35 +0200" is 05:35 UTC.
  return m[7] === '-' ? wallClock + offsetMs : wallClock - offsetMs;
}

/** HealthKit's unit abbreviations for lengths, in metres. */
const METRES_PER_UNIT: ReadonlyMap<string, number> = new Map([
  ['km', 1000],
  ['mi', 1609.344],
  ['m', 1],
  ['yd', 0.9144],
  ['ft', 0.3048],
  ['cm', 0.01],
]);

/** ...and for durations, in seconds. Apple's own exports always say "min". */
const SECONDS_PER_UNIT: ReadonlyMap<string, number> = new Map([
  ['min', 60],
  ['s', 1],
  ['sec', 1],
  ['hr', 3600],
  ['h', 3600],
]);

/** `value` in `unit` converted with `factors`, or undefined unless it is a positive amount. */
function amount(
  value: string | undefined,
  unit: string | undefined,
  factors: ReadonlyMap<string, number>,
): number | undefined {
  const factor = unit === undefined ? undefined : factors.get(unit.trim());
  if (factor === undefined) return undefined; // no unit, or an unknown one: do not guess
  const converted = parseXmlNumber(value) * factor;
  // The finiteness is checked after converting: "1e308" is a number, but 1e308 minutes in
  // seconds is more than a number can hold, and "Infinity" must never reach a stored activity.
  return converted > 0 && Number.isFinite(converted) ? converted : undefined;
}

const NO_ROUTE_NAMES: readonly string[] = Object.freeze([]);
const NO_SEGMENTS: readonly RawSegment[] = Object.freeze([]);

/** What is kept of one <Workout> element: a handful of numbers and short strings. */
export interface AppleWorkout {
  /** `workoutActivityType` as written, e.g. "HKWorkoutActivityTypeRunning". */
  type: string;
  /** Epoch milliseconds; NaN when the date could not be read. */
  startMs: number;
  endMs: number;
  durationS: number | undefined;
  distanceM: number | undefined;
  /** Marked as indoor by the recording app (a treadmill run is still of type "Running"). */
  indoor: boolean;
  /** The route files this workout names: lower-cased file names without their folder. */
  routeFiles: readonly string[];
  /** Routes listed point by point inside the element itself (exports made before 2019). */
  inlineRoutes: readonly RawSegment[];
}

/** Shared between all workouts of one scan. */
interface WorkoutReadState {
  /** Every activity type seen so far, so that thousands of workouts share a few strings. */
  types: Map<string, string>;
  /** How many more inline route points may be kept (see MAX_INLINE_POINTS). */
  inlinePointsLeft: number;
  /** How many more characters of route file names may be kept (see MAX_ROUTE_NAME_CHARACTERS). */
  routeNameCharactersLeft: number;
  /** What was passed over once one of the two was spent. */
  leftOut: BudgetsSpent;
}

/** What the two budgets shared by all workouts made the reader pass over. */
interface BudgetsSpent {
  /** Route points listed inside the XML, counted as they stand (usable or not)... */
  inlinePoints: number;
  /** ...and how many workouts they belong to. */
  inlineWorkouts: number;
  /** References to route files... */
  routeNames: number;
  /** ...and how many workouts they belong to. */
  namedWorkouts: number;
}

function newReadState(limits: AppleHealthLimits = APPLE_HEALTH_LIMITS): WorkoutReadState {
  return {
    types: new Map(),
    inlinePointsLeft: limits.inlinePoints,
    routeNameCharactersLeft: limits.routeNameCharacters,
    leftOut: { inlinePoints: 0, inlineWorkouts: 0, routeNames: 0, namedWorkouts: 0 },
  };
}

/**
 * The activity type as a string that is safe to keep. Strings cut out of a document are, inside
 * the JavaScript engine, views onto that document: keeping "HKWorkoutActivityTypeRunning" as it
 * comes would keep the whole workout element around it in memory (megabytes, for old exports).
 * `detachString` makes a real copy, here and for the route file names below.
 */
function keptType(type: string, state: WorkoutReadState): string {
  if (type.length > MAX_TYPE_LENGTH) return ''; // not a type; treated like a missing one
  let kept = state.types.get(type);
  if (kept === undefined) {
    kept = detachString(type);
    // There are about eighty real types. The table is not allowed to grow with a file that
    // invents a new one for every workout.
    if (state.types.size < 256) state.types.set(kept, kept);
  }
  return kept;
}

/**
 * Reads one `<Workout>` element, as cut out by the scanner, into the few values the import needs.
 * Returns undefined when the text is not a workout element at all.
 *
 * The element is read leniently, child by child, because its content is neither stable nor always
 * well-formed: iOS 16 wrote an attribute twice in <WorkoutStatistics> (an error to strict XML
 * parsers), and newer systems keep adding children (<WorkoutActivity> with statistics of its own,
 * heart-rate zone groups, nested <Record>s). Only direct children of the workout are taken as
 * statements about the workout, with one exception: file references and points count wherever they
 * are, since they cannot mean anything but "this is part of the route".
 */
export function readWorkoutBlock(xml: string): AppleWorkout | undefined {
  return readWorkout(xml, newReadState());
}

function readWorkout(xml: string, state: WorkoutReadState): AppleWorkout | undefined {
  let found = false;
  let type = '';
  let startMs = NaN;
  let endMs = NaN;
  let durationS: number | undefined;
  let totalDistanceM: number | undefined;
  let statisticsDistanceM: number | undefined;
  let indoor = false;
  let routeFiles: string[] | undefined;
  let inlineRoutes: RawSegment[] | undefined;
  let inlineRoute: SegmentBuilder | undefined;
  /** What of this workout was passed over because a budget shared by all workouts was spent. */
  let namesLeftOut = 0;
  let pointsLeftOut = 0;

  const finishInlineRoute = (): void => {
    const segment = inlineRoute?.build();
    if (segment) (inlineRoutes ??= []).push(segment);
    inlineRoute = undefined;
  };

  walkXml(xml, {
    enter(name, attrs, parent) {
      if (parent === undefined) {
        if (name !== 'Workout' || found) return;
        found = true;
        type = keptType(attrs.workoutActivityType ?? '', state);
        startMs = parseAppleDate(attrs.startDate);
        endMs = parseAppleDate(attrs.endDate);
        durationS = amount(attrs.duration, attrs.durationUnit, SECONDS_PER_UNIT);
        // Written by exports up to iOS 15; later ones give the distance as a statistic instead.
        totalDistanceM = amount(attrs.totalDistance, attrs.totalDistanceUnit, METRES_PER_UNIT);
        return;
      }
      switch (name) {
        case 'MetadataEntry':
          if (parent === 'Workout' && attrs.key === 'HKIndoorWorkout') {
            indoor = /^(?:1|true|yes)$/i.test((attrs.value ?? '').trim());
          }
          break;
        case 'WorkoutStatistics':
          // One statistic per quantity: distance on foot, by bike, swum, by wheelchair... A
          // triathlon has several, and together they are the distance of the workout.
          if (parent === 'Workout' && attrs.type?.startsWith('HKQuantityTypeIdentifierDistance')) {
            const metres = amount(attrs.sum, attrs.unit, METRES_PER_UNIT);
            if (metres !== undefined) {
              const sum = (statisticsDistanceM ?? 0) + metres;
              // Absurd amounts can each be a number and still add up to infinity.
              if (Number.isFinite(sum)) statisticsDistanceM = sum;
            }
          }
          break;
        case 'FileReference': {
          // path="/workout-routes/route_2024-05-01_7.35am.gpx": relative to the export folder,
          // whose own name is not known. The file name is what identifies the route.
          if (routeFiles !== undefined && routeFiles.length >= MAX_ROUTE_FILES_PER_WORKOUT) break;
          const file = baseName(attrs.path ?? '')
            .trim()
            .toLowerCase();
          if (file !== '' && file.length <= MAX_FILE_NAME_LENGTH && !routeFiles?.includes(file)) {
            const cost = file.length + ROUTE_NAME_SURCHARGE;
            if (cost > state.routeNameCharactersLeft) {
              namesLeftOut++;
              break;
            }
            state.routeNameCharactersLeft -= cost;
            (routeFiles ??= []).push(detachString(file));
          }
          break;
        }
        case 'WorkoutRoute':
          finishInlineRoute();
          break;
        case 'Location': {
          // Before there were route files, every point of a route was listed here:
          // <Location date=".." latitude=".." longitude=".." horizontalAccuracy=".." .../>
          if (state.inlinePointsLeft <= 0) {
            pointsLeftOut++;
            break;
          }
          const lat = parseXmlNumber(attrs.latitude);
          const lng = parseXmlNumber(attrs.longitude);
          if (Number.isNaN(lat) || Number.isNaN(lng)) break;
          // A negative accuracy is Core Location's way of saying "this position is invalid".
          const accuracy = parseXmlNumber(attrs.horizontalAccuracy);
          if (accuracy > MAX_H_ACC_M || accuracy < 0) break;
          if (!inlineRoute) {
            inlineRoute = new SegmentBuilder();
            state.inlinePointsLeft -= INLINE_SEGMENT_COST;
          }
          inlineRoute.add(lat, lng, parseAppleDate(attrs.date) / 1000);
          state.inlinePointsLeft--;
          break;
        }
        default:
          break;
      }
    },
    leave(name) {
      if (name === 'WorkoutRoute') finishInlineRoute();
    },
  });
  if (!found) return undefined;
  finishInlineRoute(); // the element was cut off inside a route
  if (namesLeftOut > 0) {
    state.leftOut.routeNames += namesLeftOut;
    state.leftOut.namedWorkouts++;
  }
  if (pointsLeftOut > 0) {
    state.leftOut.inlinePoints += pointsLeftOut;
    state.leftOut.inlineWorkouts++;
  }

  // Without an end date, the duration says where the end is at least (pauses not counted). A
  // duration of 1e300 minutes would put it where no calendar reaches: such a workout would then
  // count as still going on for every route recorded after it began.
  if (Number.isNaN(endMs) && durationS !== undefined) {
    const end = startMs + durationS * 1000;
    if (end <= MAX_INSTANT_MS) endMs = end;
  }
  if (durationS === undefined && endMs > startMs) durationS = (endMs - startMs) / 1000;

  return {
    type,
    startMs,
    endMs,
    durationS,
    distanceM: totalDistanceM ?? statisticsDistanceM,
    indoor,
    routeFiles: routeFiles ?? NO_ROUTE_NAMES,
    inlineRoutes: inlineRoutes ?? NO_SEGMENTS,
  };
}

// ---------------------------------------------------------------------------------------------
// The main XML: finding it, and scanning it for workouts
// ---------------------------------------------------------------------------------------------

interface MainXml {
  /** The main XML, when one was found. */
  entry?: ZipEntry;
  /** Set instead when the only XML that could have been it failed to unpack. */
  unreadable?: { entry: ZipEntry; error: unknown };
}

/**
 * Finds the main XML by looking into the candidates, largest first (it dwarfs everything else in
 * the archive). Its name cannot be relied on, but its first lines can: it starts with a DOCTYPE
 * declaration or a root element called HealthData. Only the very beginning of each candidate is
 * unpacked.
 */
async function findMainXml(zip: ZipArchive, candidates: readonly ZipEntry[]): Promise<MainXml> {
  const bySize = [...candidates].sort((a, b) => b.uncompressedSize - a.uncompressedSize);
  let unreadable: MainXml['unreadable'];
  for (const entry of bySize.slice(0, MAX_XML_CANDIDATES)) {
    const head = new Uint8Array(XML_SNIFF_BYTES);
    let length = 0;
    try {
      await zip.stream(entry, (chunk) => {
        const take = Math.min(chunk.length, XML_SNIFF_BYTES - length);
        head.set(chunk.subarray(0, take), length);
        length += take;
        return length < XML_SNIFF_BYTES;
      });
    } catch (error) {
      unreadable ??= { entry, error };
      continue;
    }
    if (HEALTH_DATA_ROOT.test(new TextDecoder().decode(head.subarray(0, length)))) return { entry };
  }
  return unreadable ? { unreadable } : {};
}

interface WorkoutScan {
  workouts: AppleWorkout[];
  cancelled: boolean;
  /** Set when reading stopped with an error; `workouts` then holds what was found before it. */
  failed: boolean;
  error?: unknown;
  /** What was passed over because a limit was reached, for the report (see `limitNotes`). */
  leftOut: LeftOut;
}

interface LeftOut extends BudgetsSpent {
  /** Workouts that were not read at all because as many as the limit allows were kept already. */
  workouts: number;
}

/**
 * What the report says about limits that were reached: one line each, saying what was passed over,
 * how much of it, and what that means for the runs. Empty for every export a person can make.
 */
function limitNotes(leftOut: LeftOut, limits: AppleHealthLimits): string[] {
  const were = (count: number): string => (count === 1 ? 'was' : 'were');
  const notes: string[] = [];
  if (leftOut.workouts > 0) {
    notes.push(
      `The limit of ${workoutsShown(limits.workouts)} was reached: ${shown(leftOut.workouts)} ` +
        `more ${were(leftOut.workouts)} passed over (a route file of one of those is still ` +
        'imported, with the kind of workout guessed from pace)',
    );
  }
  if (leftOut.inlinePoints > 0) {
    notes.push(
      'Routes written into the export itself (exports made before 2019) are read up to ' +
        `${shown(limits.inlinePoints)} points: about ${shown(leftOut.inlinePoints)} more, in ` +
        `${workoutsShown(leftOut.inlineWorkouts)}, ${were(leftOut.inlinePoints)} left out, so ` +
        'those routes are cut short or missing',
    );
  }
  if (leftOut.routeNames > 0) {
    notes.push(
      `Only so many names of route files can be kept: ${shown(leftOut.routeNames)} more, in ` +
        `${workoutsShown(leftOut.namedWorkouts)}, ${were(leftOut.routeNames)} passed over ` +
        '(those routes are still imported, each on its own, matched to a workout by time where ' +
        'possible)',
    );
  }
  return notes;
}

/**
 * Reads the main XML from start to end and returns its workouts. Those that cannot have anything
 * to do with a route (indoor ones that name none) are dropped at once. The others cost about two
 * hundred bytes each, so even the ten thousand of a heavy user are no burden.
 */
async function scanWorkouts(
  zip: ZipArchive,
  entry: ZipEntry,
  sink: ImportSink,
  limits: AppleHealthLimits,
): Promise<WorkoutScan> {
  const workouts: AppleWorkout[] = [];
  const state = newReadState(limits);
  /** Counted without being read: looking into each would cost what the limit is there to save. */
  let workoutsPassedOver = 0;
  const leftOut = (): LeftOut => ({ ...state.leftOut, workouts: workoutsPassedOver });
  const scanner = createWorkoutScanner((xml) => {
    if (workouts.length >= limits.workouts) {
      workoutsPassedOver++;
      return;
    }
    const workout = readWorkout(xml, state);
    if (!workout) return;
    // A workout without a route is only kept for one purpose: to lend its type to a route file
    // that no workout names (see `findWorkoutAt`). An indoor workout cannot be what such a file
    // belongs to.
    if (hasRouteOfItsOwn(workout) || (!workout.indoor && isTimed(workout))) workouts.push(workout);
  });

  const totalBytes = entry.uncompressedSize;
  let readBytes = 0;
  let cancelled = false;
  // A failure of the sink (the page it reports to has gone, say) is not a failure of the archive.
  // It is kept apart from what the unpacker throws and passed on as it is; left to the handler
  // below, it would be reported to the user as a damaged export, and the import would carry on.
  let sinkFailed = false;
  let sinkError: unknown;
  let lastReport = Date.now();
  /** Progress in whole megabytes of the unpacked XML. */
  const report = (finished: boolean): void => {
    const read = Math.floor(readBytes / MEGABYTE);
    // The size in the archive's index is only a claim, so never show "700 of 512"; and a file of
    // less than a megabyte is "0 of 1", then "1 of 1".
    const total = Math.max(Math.ceil(totalBytes / MEGABYTE), read, 1);
    sink.progress({ label: SCAN_LABEL, done: finished ? total : read, total });
  };

  report(false);
  try {
    await zip.stream(entry, (chunk) => {
      scanner.push(chunk);
      readBytes += chunk.length;
      try {
        if (isCancelled(sink)) {
          cancelled = true;
          return false;
        }
        const now = Date.now();
        if (now - lastReport >= SCAN_PROGRESS_INTERVAL_MS) {
          lastReport = now;
          report(false);
        }
      } catch (error) {
        sinkFailed = true;
        sinkError = error;
        return false;
      }
      return true;
    });
  } catch (error) {
    // A damaged archive, usually. The workouts read so far are still good.
    return { workouts, cancelled, failed: true, error, leftOut: leftOut() };
  }
  if (sinkFailed) throw sinkError;
  if (cancelled) return { workouts, cancelled, failed: false, leftOut: leftOut() };
  scanner.end();
  report(true);
  return { workouts, cancelled, failed: false, leftOut: leftOut() };
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

type RouteRead =
  | { ok: true; segments: RawSegment[]; activity: ParsedActivity | undefined }
  | { ok: false; reason: string };

/**
 * Reads and parses one route file. Never throws. A file without a usable track (empty, a single
 * point, not GPX at all) is `ok` with no segments; `ok: false` means it could not be unpacked.
 */
async function readRoute(zip: ZipArchive, entry: ZipEntry): Promise<RouteRead> {
  if (entry.uncompressedSize > MAX_ROUTE_FILE_BYTES) {
    return { ok: false, reason: tooLargeReason(entry.uncompressedSize, MAX_ROUTE_FILE_BYTES) };
  }
  let activities: ParsedActivity[];
  try {
    const bytes = await zip.read(entry);
    // The size checked above is what the archive's index claims. The archive reader forgives a
    // wrong claim up to a point (twice our limit), so the limit is applied again to what really
    // came out, before a hundred megabytes more are spent on turning it into text.
    if (bytes.length > MAX_ROUTE_FILE_BYTES) {
      return { ok: false, reason: tooLargeReason(bytes.length, MAX_ROUTE_FILE_BYTES) };
    }
    activities = parseGpx(decodeText(bytes).trimStart(), entry.name);
  } catch (err) {
    return { ok: false, reason: readFailureReason(err) };
  }
  // A GPX file yields one activity; should that ever change, no part of the route is lost here.
  const segments: RawSegment[] = [];
  for (const activity of activities) {
    for (const segment of activity.segments) segments.push(segment);
  }
  return { ok: true, segments, activity: activities[0] };
}

/** Time of the first point of a segment, epoch seconds; Infinity for a segment without times. */
function firstTimeS(segment: RawSegment): number {
  const first = segment.time?.[0];
  return first !== undefined && Number.isFinite(first) ? first : Infinity;
}

/**
 * Puts the parts of one workout's route in the order they were recorded. A workout that was paused
 * and resumed, or that lost and regained its connection to the phone, has several routes, and the
 * order of their file references is not a promise.
 */
function inRecordedOrder(segments: RawSegment[]): RawSegment[] {
  return segments.sort((a, b) => {
    const ta = firstTimeS(a);
    const tb = firstTimeS(b);
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
}

function pointCount(segments: readonly RawSegment[]): number {
  let count = 0;
  for (const segment of segments) count += Math.min(segment.lat.length, segment.lng.length);
  return count;
}

/** Does the workout name a route file, or list route points itself? (Neither need be usable.) */
function hasRouteOfItsOwn(workout: AppleWorkout): boolean {
  return workout.routeFiles.length > 0 || workout.inlineRoutes.length > 0;
}

function isTimed(workout: AppleWorkout): boolean {
  return Number.isFinite(workout.startMs) && Number.isFinite(workout.endMs);
}

function byStart(a: AppleWorkout, b: AppleWorkout): number {
  // Workouts without a readable date go last, in the order they were found.
  const sa = Number.isFinite(a.startMs) ? a.startMs : Infinity;
  const sb = Number.isFinite(b.startMs) ? b.startMs : Infinity;
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Sports whose activities are worth mentioning when their route is missing: those on foot. */
function isOnFoot(sport: Sport | undefined): boolean {
  return sport === 'run' || sport === 'trail-run' || sport === 'walk' || sport === 'hike';
}

/**
 * The identifier of a workout from Apple Health, made of the instants (epoch milliseconds) it
 * started and ended at. The iPhone app, which reads Health directly (src/sources/health), names
 * its workouts the same way, so a workout that arrives both in an export file and straight from
 * Health is one run, with one set of choices made about it.
 */
export function appleWorkoutId(startMs: number, endMs: number): string {
  // Whole seconds, cut off rather than rounded: Health knows the instants to a fraction of a
  // second, and the export file prints them with the fraction dropped.
  const start = Math.floor(startMs / 1000).toString(36);
  return Number.isFinite(endMs)
    ? `workout-${start}-${Math.floor(endMs / 1000).toString(36)}`
    : `workout-${start}`;
}

/**
 * The activity for one workout. The identifier is made of the instants the workout started and
 * ended at. Those are the same in every export of the same phone (unlike the UTC offsets they are
 * printed with, and unlike the names of the route files, which follow the phone's time zone on the
 * day of the export), so importing a newer export does not add the old workouts a second time.
 */
function workoutActivity(workout: AppleWorkout, segments: RawSegment[]): ParsedActivity {
  const activity: ParsedActivity = { segments, detail: 'full' };
  const sport = sportFromLabel(workout.type);
  if (sport !== undefined) activity.sport = sport;
  // Only times that can be those of a recording are handed on. Route files have been through the
  // GPX parser, which sees to that; points listed in the XML itself (old exports) have not.
  keepRecordedTimes(segments);
  if (Number.isFinite(workout.startMs)) {
    // A start in the year 1025 or 9999 (a damaged export) still identifies the workout, but it
    // is not when anything happened: the route's own times then say when, if it has any.
    if (isRecordingTimeMs(workout.startMs)) activity.startTime = workout.startMs;
    activity.sourceId = appleWorkoutId(workout.startMs, workout.endMs);
  }
  if (workout.durationS !== undefined) activity.durationS = workout.durationS;
  if (workout.distanceM !== undefined) activity.distanceM = workout.distanceM;
  return activity;
}

/**
 * The workout that was going on at `timeMs`: the one a route starting then most likely belongs to.
 * When several were (a walk recorded by the phone during a ride recorded by the watch), the one
 * that started closest to that moment wins.
 *
 * `inStartOrder` must be sorted by start time, which is what keeps this fast: the workouts that
 * had begun by `timeMs` are found by bisection, and from the latest of them the list is walked
 * backwards. The first one found that began before `timeMs` and was not yet over ends the search,
 * since all before it began earlier still. Workouts that were over by then are stepped across, at
 * most MAX_MATCH_STEPS of them; so a workout that lasted for days, with hundreds of others begun
 * and ended inside it, can be missed (the route is then typed by its pace, like any route no
 * workout is found for).
 */
function findWorkoutAt(
  inStartOrder: readonly AppleWorkout[],
  timeMs: number,
): AppleWorkout | undefined {
  // How many workouts began no later than a minute after `timeMs`: the first `begun` of the list.
  const latestStart = timeMs + TIME_MATCH_SLACK_MS;
  let begun = 0;
  let end = inStartOrder.length;
  while (begun < end) {
    const middle = (begun + end) >>> 1;
    if ((inStartOrder[middle] as AppleWorkout).startMs <= latestStart) begun = middle + 1;
    else end = middle;
  }

  let best: AppleWorkout | undefined;
  let bestDistance = Infinity;
  const stop = Math.max(0, begun - MAX_MATCH_STEPS);
  for (let i = begun - 1; i >= stop; i--) {
    const workout = inStartOrder[i] as AppleWorkout;
    if (timeMs > workout.endMs + TIME_MATCH_SLACK_MS) continue;
    const distance = Math.abs(timeMs - workout.startMs);
    if (distance < bestDistance) {
      best = workout;
      bestDistance = distance;
    }
    if (workout.startMs <= timeMs) break;
  }
  return best;
}

/**
 * Route files by lower-cased file name, the form in which workouts refer to them.
 *
 * A workout names its route as "/workout-routes/<file>", meaning the folder next to its XML. That
 * matters when an archive holds two files of one name: someone packed two exports into one
 * archive, and route files are named after the minute a route ended, so routes of two phones (or
 * of one phone in two time zones) can share a name. The file next to the XML is then the one
 * meant; a namesake from elsewhere is only taken when there is none there.
 */
function indexRoutes(
  routes: readonly ZipEntry[],
  xml: ZipEntry | undefined,
): Map<string, ZipEntry> {
  const index = new Map<string, ZipEntry>();
  let home: string | undefined;
  if (xml) {
    const folder = dirName(xml.name).toLowerCase();
    home = folder === '' ? 'workout-routes' : `${folder}/workout-routes`;
  }
  for (const nextToXml of [true, false]) {
    for (const entry of routes) {
      if ((dirName(entry.name).toLowerCase() === home) !== nextToXml) continue;
      const key = baseName(entry.name).toLowerCase();
      if (!index.has(key)) index.set(key, entry);
    }
  }
  return index;
}

/**
 * Import every workout route of an Apple Health "Export All Health Data" archive. Routes are the
 * GPX files under workout-routes/; the workout type for each route is looked up in export.xml,
 * which can be gigabytes and is therefore scanned as a stream. Activities are emitted with source
 * 'apple-health'.
 *
 * What the sink receives:
 * - one activity per workout that has a route, in order of start time, all of its route files
 *   merged, with the workout's type, start, duration and distance;
 * - one activity per route file that no workout names (all of them when the XML is absent or
 *   unreadable), with the type of the workout that was under way when the route began, if any;
 * - an activity WITHOUT segments for each outdoor run, walk or hike whose route file is missing or
 *   empty, which is how these get counted for the user as "had no GPS route";
 * - at most one `skip` about the export as a whole (no routes at all, or the XML unreadable), plus
 *   one per route file that could not be unpacked;
 * - one `skip` for each of `limits` that was reached, saying what was passed over and how much.
 */
export async function importAppleHealthExport(
  zip: ZipArchive,
  sink: ImportSink,
  limits: AppleHealthLimits = APPLE_HEALTH_LIMITS,
): Promise<void> {
  const layout = readLayout(zip);

  // --- The workouts ---------------------------------------------------------------------------
  const xml = await findMainXml(zip, layout.xmlFiles);
  if (isCancelled(sink)) return;
  const routeIndex = indexRoutes(layout.routes, xml.entry);
  let workouts: AppleWorkout[] = [];
  let xmlFailure: { name: string; error: unknown } | undefined;
  if (xml.entry) {
    const scan = await scanWorkouts(zip, xml.entry, sink, limits);
    if (scan.cancelled) return;
    workouts = scan.workouts.sort(byStart);
    if (scan.failed) xmlFailure = { name: xml.entry.name, error: scan.error };
    // Said as notes, not as files that were skipped: no file was. (A sink that keeps no notes
    // gets them first among the skipped lines, where a long list cannot push them out.)
    for (const text of limitNotes(scan.leftOut, limits)) tell(sink, { name: EXPORT_NAME, text });
  } else if (xml.unreadable) {
    xmlFailure = { name: xml.unreadable.entry.name, error: xml.unreadable.error };
  }

  const withRoute = workouts.filter(hasRouteOfItsOwn);
  if (layout.routes.length === 0 && !withRoute.some((w) => w.inlineRoutes.length > 0)) {
    // Nothing to import. Say why, once, instead of listing every workout as "without a route".
    if (xmlFailure) {
      sink.skip({ name: xmlFailure.name, reason: readFailureReason(xmlFailure.error) });
    } else {
      sink.skip({
        name: EXPORT_NAME,
        reason: withRoute.length > 0 ? ROUTE_FILES_MISSING : NO_ROUTES,
      });
    }
    return;
  }
  if (xmlFailure) {
    sink.skip({
      name: xmlFailure.name,
      reason: workouts.length > 0 ? TYPES_PARTLY_READ : TYPES_UNREADABLE,
    });
  }

  // --- The routes -----------------------------------------------------------------------------
  const referenced = new Set<ZipEntry>();
  for (const workout of withRoute) {
    for (const file of workout.routeFiles) {
      const entry = routeIndex.get(file);
      if (entry) referenced.add(entry);
    }
  }
  const unreferenced = layout.routes
    .filter((entry) => !referenced.has(entry))
    // File names begin with the date, so this is roughly the order the routes were recorded in.
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const total = withRoute.length + unreferenced.length;
  let done = 0;
  let lastReport = -Infinity;
  const report = (force: boolean): void => {
    const now = Date.now();
    if (!force && now - lastReport < ROUTE_PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    sink.progress({ label: ROUTES_LABEL, done, total });
  };

  /** Workouts that turned out to have no usable route of their own. */
  const routeless = new Set<AppleWorkout>(workouts.filter((w) => !hasRouteOfItsOwn(w)));
  /** Those of them for which that is already explained to the user (or made good). */
  const settled = new Set<AppleWorkout>();

  // Workouts first, each with all of its routes.
  for (const workout of withRoute) {
    if (isCancelled(sink)) return;
    report(done === 0);
    let segments: RawSegment[] = [];
    for (const file of workout.routeFiles) {
      const entry = routeIndex.get(file);
      if (!entry) continue; // named in the XML but not in the archive: Apple's export does that
      const route = await readRoute(zip, entry);
      if (route.ok) {
        // One by one: a file made of a million one-point segments must not overflow the stack.
        for (const segment of route.segments) segments.push(segment);
      } else {
        sink.skip({ name: entry.name, reason: route.reason });
        settled.add(workout);
      }
    }
    // Fewer than two points is no route, as for any other GPX file.
    if (pointCount(segments) < 2) segments = [...workout.inlineRoutes];
    if (pointCount(segments) >= 2) {
      await sink.activity(workoutActivity(workout, inRecordedOrder(segments)), 'apple-health');
    } else {
      routeless.add(workout);
    }
    done++;
  }

  // Then the route files nobody claimed. (In order of start: `findWorkoutAt` relies on it.)
  const candidates = [...routeless].filter((w) => !w.indoor && isTimed(w)).sort(byStart);
  for (const entry of unreferenced) {
    if (isCancelled(sink)) return;
    report(done === 0);
    const route = await readRoute(zip, entry);
    done++;
    if (!route.ok) {
      sink.skip({ name: entry.name, reason: route.reason });
      continue;
    }
    // Kept as the GPX parser made it: start time from the first point, and a name when the file
    // has a real one (Apple's are placeholders, which the parser leaves out). A file without
    // points becomes an activity without a route: something was recorded, but there is nothing
    // to draw.
    const activity: ParsedActivity = {
      detail: 'full',
      ...route.activity,
      segments: route.segments,
      sourceId: `route-${baseName(entry.name).replace(/\.gpx$/i, '')}`,
    };

    let firstS = Infinity;
    for (const segment of route.segments) firstS = Math.min(firstS, firstTimeS(segment));
    const workout = Number.isFinite(firstS) ? findWorkoutAt(candidates, firstS * 1000) : undefined;
    if (workout) {
      // Only the type is taken over. Several route files can belong to the same workout, and each
      // is its own activity here, so the workout's distance and duration fit none of them.
      const sport = sportFromLabel(workout.type);
      if (sport !== undefined) activity.sport = sport;
      settled.add(workout);
    }
    await sink.activity(activity, 'apple-health');
  }

  // Last, the workouts whose route was promised but is not there.
  for (const workout of withRoute) {
    if (!routeless.has(workout) || settled.has(workout)) continue;
    if (workout.indoor || !isOnFoot(sportFromLabel(workout.type))) continue;
    if (isCancelled(sink)) return;
    await sink.activity(workoutActivity(workout, []), 'apple-health');
  }
  report(true);
}
