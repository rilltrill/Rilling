import type { ParsedActivity } from '../types';
import {
  SNIFF_BYTES,
  decodeText,
  gunzip,
  parseActivityBytes,
  sniffFormat,
  tooLargeReason,
} from './sniff';
import type { FileFormat } from './sniff';
import { sportFromLabel } from './sport';
import { isRecordingTimeMs } from './times';
import type { ImportSink, ZipArchive, ZipEntry } from './types';
import { detachString, parseXmlNumber } from './xml';
import { ZipError } from './zip';

/*
 * A Strava account export ("Download your account", export_<athlete id>.zip) in one paragraph.
 *
 * At the top of the archive sits activities.csv, a table with one line per activity: its id, date,
 * name, type and about a hundred further columns. One of them, "Filename", says which file in the
 * activities/ folder holds the recording (usually activities/<number>.fit.gz: the file exactly as
 * the watch or phone uploaded it, gzipped). The file gives the route. The table gives what the
 * file does not know: the Strava id (which lets a later sync through the Strava API recognise the
 * activity), the title the runner typed and the type they picked. The archive also holds media/
 * (photos and videos, easily a gigabyte) and routes/ (routes PLANNED in Strava's route builder,
 * which nobody ran). Only activities.csv and members of activities/ are ever opened here.
 */

const CSV_NAME = 'activities.csv';
const ACTIVITIES_FOLDER = 'activities';
const ACTIVITY_URL = 'https://www.strava.com/activities/';

const PROGRESS_LABEL = 'Reading Strava export';
const PROGRESS_EVERY_ROWS = 50;

/** Recordings are read into memory whole, so there has to be a limit (as for any ZIP member). */
const MAX_MEMBER_BYTES = 256 * 1024 * 1024;
/**
 * The table is read into memory whole as well. A real one is about half a kilobyte per activity,
 * so this is room for a lifetime of them; anything larger is not a table of activities.
 */
const MAX_CSV_BYTES = 128 * 1024 * 1024;
/** How much of a gzipped file is unpacked just to see what kind of file is inside. */
const GZIP_PEEK_BYTES = 64 * 1024;

/**
 * Of each row of the table, no more than this many cells are kept. A real export has about a
 * hundred columns. The limit is for "tables" that are megabytes of commas on one line (128 MB of
 * them fit in a ZIP of 130 KB): every cell, even an empty one, takes eight bytes or more of
 * memory once the line is split up, so that one line would need gigabytes.
 */
const MAX_ROW_CELLS = 4096;

/** Longer names are cut: they are shown in lists, and a damaged table can produce megabytes. */
const MAX_NAME_LENGTH = 200;
const MAX_SHOWN_PATH_LENGTH = 120;
const MAX_FAILURE_DETAIL = 200;

/**
 * An activity id: digits only, and never turned into a number. Strava's ids are expected to
 * outgrow the 2^53 that JavaScript numbers hold exactly, and an id that is off by one is another
 * activity. The length limit only keeps nonsense out.
 */
const ACTIVITY_ID = /^\d{1,32}$/;

/** What a cell of the Filename column looks like: activities/<name>.gpx, .tcx or .fit, maybe .gz. */
const ACTIVITY_FILE = /^(?:\.?\/)?activities\/.+\.(?:gpx|tcx|fit)(?:\.gz)?$/i;
/** Cells longer than this are free text, whatever they end in. */
const MAX_FILE_CELL_LENGTH = 300;

function isCancelled(sink: ImportSink): boolean {
  return sink.cancelled?.() === true;
}

// ---------------------------------------------------------------------------------------------
// Finding the export inside the archive
// ---------------------------------------------------------------------------------------------

/** A path as its folders and file name, without the "./" and doubled slashes some tools write. */
function pathParts(path: string): string[] {
  return path.split('/').filter((part) => part !== '' && part !== '.');
}

/**
 * Clutter that operating systems add when a folder is zipped by hand: macOS keeps a shadow copy of
 * every file under __MACOSX/ (named ._<file>, so there is a "._activities.csv" that is not a CSV),
 * and dot-files such as .DS_Store. Paths that climb out of the archive ("..") are ignored too.
 */
function isSystemClutter(parts: readonly string[]): boolean {
  return parts.some((part) => part === '__MACOSX' || part.startsWith('.'));
}

interface ExportLocation {
  csv: ZipEntry;
  /**
   * The lower-cased folders activities.csv sits in: none when it is at the top of the archive (as
   * Strava makes it), otherwise the folders everything was wrapped in on the way here (people
   * unpack the export and zip the resulting folder again, sometimes from a folder further up).
   */
  folders: readonly string[];
}

/** Looks through the member names for activities.csv with an activities/ folder next to it. */
function locateExport(zip: ZipArchive): ExportLocation | undefined {
  // Both keyed by the folders joined with '/', which no folder name can contain.
  const csvIn = new Map<string, ExportLocation>();
  const hasActivityFiles = new Set<string>();

  for (const entry of zip.entries) {
    if (entry.isDirectory) continue;
    const parts = pathParts(entry.name);
    if (isSystemClutter(parts)) continue;
    const lower = parts.map((part) => part.toLowerCase());

    if (lower[lower.length - 1] === CSV_NAME) {
      const folders = lower.slice(0, -1);
      const key = folders.join('/');
      if (!csvIn.has(key)) csvIn.set(key, { csv: entry, folders });
    }
    // Every folder called "activities" with something in it counts, at whatever depth: the
    // folders around an export may themselves be called "activities".
    for (let i = 0; i < lower.length - 1; i++) {
      if (lower[i] === ACTIVITIES_FOLDER) hasActivityFiles.add(lower.slice(0, i).join('/'));
    }
  }

  // The export nearest the top of the archive wins over one that merely happens to lie deeper in
  // it (a backup copy, say); among equals, the one listed first.
  let found: ExportLocation | undefined;
  for (const [key, location] of csvIn) {
    if (!hasActivityFiles.has(key)) continue;
    if (!found || location.folders.length < found.folders.length) found = location;
  }
  return found;
}

/**
 * The files of the activities/ folder, findable by what the Filename column calls them.
 *
 * Nothing else of the archive is in here, which is what guarantees that neither media/ nor
 * routes/ is ever read, whatever a table claims.
 */
class ActivityFiles {
  /** Path relative to the folder of activities.csv, e.g. "activities/123.fit.gz". */
  private readonly exact = new Map<string, ZipEntry>();
  /** The same, lower-cased. */
  private readonly folded = new Map<string, ZipEntry>();
  /** The files directly in activities/ (where Strava puts every recording), in archive order. */
  private readonly direct: ZipEntry[] = [];
  /** What `find` has handed out. */
  private readonly asked = new Set<ZipEntry>();

  constructor(zip: ZipArchive, folders: readonly string[]) {
    const depth = folders.length;
    for (const entry of zip.entries) {
      if (entry.isDirectory) continue;
      const parts = pathParts(entry.name);
      if (isSystemClutter(parts)) continue;
      if (parts.length < depth + 2 || parts[depth]?.toLowerCase() !== ACTIVITIES_FOLDER) continue;
      if (folders.some((folder, i) => parts[i]?.toLowerCase() !== folder)) continue;

      const path = parts.slice(depth).join('/');
      const lower = path.toLowerCase();
      if (!this.exact.has(path)) this.exact.set(path, entry);
      if (!this.folded.has(lower)) this.folded.set(lower, entry);
      if (parts.length === depth + 2) this.direct.push(entry);
    }
  }

  /** The recordings no row of the table has asked for (so far). */
  unlisted(): ZipEntry[] {
    return this.direct.filter((entry) => !this.asked.has(entry));
  }

  /**
   * The member a Filename cell means. Tried in this order: the name as written; the name without
   * regard to case (archives re-made on Windows or macOS); and both again with ".gz" taken off or
   * put on, because the column is known to say "123.fit.gz" for a file stored as "123.fit", and
   * allowing for the reverse costs nothing.
   */
  find(fileName: string): ZipEntry | undefined {
    const otherSuffix = /\.gz$/i.test(fileName) ? fileName.slice(0, -3) : `${fileName}.gz`;
    for (const candidate of [fileName, otherSuffix]) {
      const entry = this.exact.get(candidate) ?? this.folded.get(candidate.toLowerCase());
      if (entry) {
        this.asked.add(entry);
        return entry;
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

const QUOTE = 0x22;
const COMMA = 0x2c;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const BYTE_ORDER_MARK = 0xfeff;

/**
 * Reads a CSV text one record at a time, following RFC 4180, the closest thing CSV has to a
 * standard: fields are separated by commas and records by line breaks; a field wrapped in double
 * quotes may itself contain commas and line breaks, and a double quote inside it is written twice.
 *
 * Splitting lines at "\n" and fields at "," is therefore not enough: activity descriptions are
 * free text with all of those in them, and one such cell would shift every column after it.
 *
 * Lenient where files from the wild are sloppy:
 * - line breaks may be Windows (CR LF), Unix (LF) or old Mac (CR), and the last line needs none;
 * - a byte-order mark at the start is skipped; lines with nothing on them are skipped;
 * - records may have any number of fields (callers must expect short ones);
 * - a quote in the middle of an unquoted field is an ordinary character (5" of snow);
 * - text between a closing quote and the next comma is kept as part of the field;
 * - a quoted field that is never closed runs to the end of the text.
 *
 * Every character is looked at once, so the time taken grows in proportion to the size of the
 * text. One record is produced at a time so that a table of many megabytes is never held as rows.
 */
class CsvReader {
  private readonly text: string;
  private readonly maxCells: number;
  private pos: number;

  /**
   * `maxCells`: how many cells of a record are kept. The rest of an overlong record is read past
   * (the next record still starts where it should) but not returned.
   */
  constructor(text: string, maxCells = Infinity) {
    this.text = text;
    this.maxCells = maxCells;
    this.pos = text.charCodeAt(0) === BYTE_ORDER_MARK ? 1 : 0;
  }

  /** The next record, or undefined at the end of the text. */
  next(): string[] | undefined {
    const { text } = this;
    const end = text.length;
    while (this.pos < end) {
      const cells: string[] = [];
      for (;;) {
        const value = this.field();
        if (cells.length < this.maxCells) cells.push(value);
        if (this.pos >= end) break;
        const endedBy = text.charCodeAt(this.pos);
        this.pos += 1;
        if (endedBy === COMMA) continue;
        // A line break: Windows writes it as two characters.
        if (endedBy === CARRIAGE_RETURN && text.charCodeAt(this.pos) === LINE_FEED) this.pos += 1;
        break;
      }
      if (cells.length > 1 || cells[0] !== '') return cells;
    }
    return undefined;
  }

  /** Reads the field starting at `pos` and leaves `pos` on the comma or line break after it. */
  private field(): string {
    const { text } = this;
    if (text.charCodeAt(this.pos) !== QUOTE) {
      const start = this.pos;
      this.pos = this.unquotedEnd(start);
      return text.substring(start, this.pos);
    }

    // Collected in pieces and joined once: appending to a string piece by piece can take time
    // proportional to the SQUARE of the length when a field contains many doubled quotes.
    const pieces: string[] = [];
    let from = this.pos + 1;
    for (;;) {
      const quote = text.indexOf('"', from);
      if (quote < 0) {
        pieces.push(text.substring(from));
        this.pos = text.length;
        break;
      }
      if (text.charCodeAt(quote + 1) === QUOTE) {
        // A doubled quote stands for one: keep the text up to and including the first of the two.
        pieces.push(text.substring(from, quote + 1));
        from = quote + 2;
        continue;
      }
      pieces.push(text.substring(from, quote));
      this.pos = quote + 1;
      const end = this.unquotedEnd(this.pos);
      if (end > this.pos) pieces.push(text.substring(this.pos, end));
      this.pos = end;
      break;
    }
    return pieces.length === 1 ? (pieces[0] as string) : pieces.join('');
  }

  /** Index of the first comma or line break at or after `from` (the length of the text if none). */
  private unquotedEnd(from: number): number {
    const { text } = this;
    const end = text.length;
    let i = from;
    while (i < end) {
      const ch = text.charCodeAt(i);
      if (ch === COMMA || ch === LINE_FEED || ch === CARRIAGE_RETURN) break;
      i += 1;
    }
    return i;
  }
}

/**
 * All records of a CSV text (see `CsvReader` for what is understood), every cell of every record.
 * Lines with nothing on them are left out. Never throws.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  if (typeof text !== 'string') return rows;
  const reader = new CsvReader(text);
  for (let row = reader.next(); row !== undefined; row = reader.next()) rows.push(row);
  return rows;
}

// ---------------------------------------------------------------------------------------------
// The columns of activities.csv
// ---------------------------------------------------------------------------------------------

/** Where each thing we read is found in a row; -1 where the table does not have it. */
interface Columns {
  id: number;
  date: number;
  name: number;
  type: number;
  filename: number;
  /** Metres. */
  distance: number;
  /** Seconds. */
  movingTime: number;
  /** Seconds. */
  elapsedTime: number;
}

interface TableLayout {
  /** Records after the title row (all records, if there is none). */
  rowCount: number;
  /** False when the table starts with an activity straight away. */
  hasTitles: boolean;
  /** Undefined when the table has no column that could be the activity id or the file name. */
  columns: Columns | undefined;
}

function cell(row: readonly string[], column: number): string {
  return column >= 0 ? (row[column] ?? '') : '';
}

function activityId(text: string | undefined): string | undefined {
  const id = text?.trim() ?? '';
  return ACTIVITY_ID.test(id) ? id : undefined;
}

/**
 * Works out which column is which, and counts the rows while it is at it.
 *
 * The header row cannot simply be trusted to name the columns:
 *
 * - It is written in the language of the Strava account ("Aktivitäts-ID", "Nom de l'activité").
 *   What does not change with the language is the ORDER of the first columns: id, date, name,
 *   type. So when the English titles are missing, those four are taken by position. The Filename
 *   column sits much further right, among columns that have come and gone over the years, so it
 *   is recognised by content instead: it is the column in which the most cells look like
 *   "activities/123.fit.gz".
 * - Some titles occur twice. The table repeats a few measurements, first the way the website
 *   shows them (distance in kilometres, for one) and further right in metres and seconds. The
 *   LAST "Distance" is the one in metres. A table with only one "Distance" column leaves its unit
 *   unknown, so that column is not used at all (the recording knows the distance too). Distance
 *   and times are only ever taken from a table with English titles: in other languages there is
 *   no telling which column holds them.
 */
function readTableLayout(text: string): TableLayout {
  const reader = new CsvReader(text, MAX_ROW_CELLS);
  const first = reader.next();
  // A table that starts with an activity has lost its title row: cut off by hand, or moved
  // further down when the table was sorted in a spreadsheet program. No title in any language is
  // a number, so an id in the very first cell gives it away. That line is then read as the
  // activity it is (taking it for titles would silently drop a run), and the columns are found
  // as for any table whose titles are not understood.
  const hasTitles = first === undefined || activityId(first[0]) === undefined;
  const titles = (hasTitles && first ? first : []).map((title) =>
    title.replace(/\s+/g, ' ').trim().toLowerCase(),
  );
  const titled = (title: string): number => titles.indexOf(title);
  // The id's title decides how the whole header is read: by title or by position, never a mix
  // of the two, which could take one column for two different things.
  const english = titled('activity id') >= 0;
  const filenameByTitle = titled('filename');

  let rowCount = 0;
  let rowsStartingWithId = 0;
  /** Per column, how many cells look like the name of an activity file (sparse). */
  const fileCells: number[] = [];
  for (let row = hasTitles ? reader.next() : first; row !== undefined; row = reader.next()) {
    rowCount += 1;
    if (!english && activityId(row[0]) !== undefined) rowsStartingWithId += 1;
    if (filenameByTitle >= 0) continue;
    for (let column = 0; column < row.length; column++) {
      const value = row[column] as string;
      if (value.length <= MAX_FILE_CELL_LENGTH && ACTIVITY_FILE.test(value.trim())) {
        fileCells[column] = (fileCells[column] ?? 0) + 1;
      }
    }
  }

  let filename = filenameByTitle;
  if (filename < 0) {
    let most = 0;
    fileCells.forEach((count, column) => {
      if (count > most) {
        most = count;
        filename = column;
      }
    });
  }
  if (filename < 0) return { rowCount, hasTitles, columns: undefined };

  if (!english) {
    // By position, the first column only counts as the id if it really holds ids in most rows:
    // otherwise this is some other table, and "importing" it would produce nonsense.
    if (rowsStartingWithId === 0 || rowsStartingWithId * 2 < rowCount) {
      return { rowCount, hasTitles, columns: undefined };
    }
    return {
      rowCount,
      hasTitles,
      columns: {
        id: 0,
        date: 1,
        name: 2,
        type: 3,
        filename,
        distance: -1,
        movingTime: -1,
        elapsedTime: -1,
      },
    };
  }

  const lastDistance = titles.lastIndexOf('distance');
  return {
    rowCount,
    hasTitles,
    columns: {
      id: titled('activity id'),
      date: titled('activity date'),
      name: titled('activity name'),
      type: titled('activity type'),
      filename,
      distance: lastDistance > titled('distance') ? lastDistance : -1,
      movingTime: titles.lastIndexOf('moving time'),
      // The last one again: the "Elapsed Time" that sits with the metres and seconds.
      elapsedTime: titles.lastIndexOf('elapsed time'),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Cell values
// ---------------------------------------------------------------------------------------------

const MONTH_NUMBERS = new Map<string, number>();
[
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
].forEach((month, index) => {
  MONTH_NUMBERS.set(month, index + 1);
  MONTH_NUMBERS.set(month.substring(0, 3), index + 1);
});
MONTH_NUMBERS.set('sept', 9);

const CLOCK = String.raw`(?<hour>\d{1,2}):(?<minute>\d\d):(?<second>\d\d)(?: ?(?<meridiem>[ap])\.?m\.?)?`;
const DATE_FORMS: readonly RegExp[] = [
  // "Jan 5, 2025, 6:30:00 PM": what an account set to English (US) gets.
  new RegExp(
    String.raw`^(?<month>[a-z]+)\.? (?<day>\d{1,2}),? (?<year>\d{4}),? (?:at )?${CLOCK}$`,
    'i',
  ),
  // "5 Jan 2025, 18:30:00": the same date as the rest of the English-speaking world writes it.
  new RegExp(
    String.raw`^(?<day>\d{1,2}) (?<month>[a-z]+)\.? (?<year>\d{4}),? (?:at )?${CLOCK}$`,
    'i',
  ),
  // "2018-03-11 09:15:27": all numbers, year first. Not what current exports contain, but it
  // cannot be misread either, and the earliest exports are said to have used it.
  /^(?<year>\d{4})-(?<month>\d\d)-(?<day>\d\d)[ t](?<hour>\d\d):(?<minute>\d\d):(?<second>\d\d)(?:\.\d+)?(?: ?(?:z|utc))?$/i,
];

/**
 * Reads the "Activity Date" column: epoch milliseconds, or undefined for anything that is not one
 * of the forms above.
 *
 * The column says when the activity started, in UTC, formatted for humans in the language of the
 * account. Only forms that cannot be misread are accepted: a month written as an English word, or
 * year-month-day. Everything else ("05.01.2025, 18:30:00", "5 janv. 2025 à 18:30:00") comes back
 * undefined, which costs little: the recording nearly always knows its own start time, and this
 * column is only the fallback.
 *
 * `Date.parse` is deliberately not involved. It reads a date without a time zone as LOCAL time,
 * so the same export would give different times on different computers, and what it makes of
 * strings like these differs from browser to browser.
 */
export function parseActivityDate(text: string | undefined): number | undefined {
  if (typeof text !== 'string' || text.length > 64) return undefined;
  // Collapsing whitespace also turns the no-break spaces that newer date formatters put in front
  // of "AM"/"PM" into plain ones.
  const date = text.replace(/\s+/g, ' ').trim();
  for (const form of DATE_FORMS) {
    const parts = form.exec(date)?.groups;
    if (parts) return utcMillis(parts);
  }
  return undefined;
}

/**
 * The start the table gives for an activity: its "Activity Date" when that can be read and can be
 * the time of a recording, otherwise undefined.
 *
 * Reading is one thing (`parseActivityDate`), believing another. A date that reads perfectly well
 * as 1 January 1970 is the zero of a computer clock, written where nothing was known, and one
 * decades ahead is a damaged digit. The same rule decides as for the times inside the recordings
 * (`isRecordingTimeMs`), so that no activity is filed under a day on which nobody was out.
 */
function tableStart(text: string | undefined): number | undefined {
  const millis = parseActivityDate(text);
  return isRecordingTimeMs(millis) ? millis : undefined;
}

/** The named parts of a DATE_FORMS match as epoch milliseconds; undefined if they are no date. */
function utcMillis(parts: Readonly<Record<string, string | undefined>>): number | undefined {
  const year = Number(parts.year);
  // A word (looked up) or a number. Anything else becomes NaN and fails the check further down.
  const monthText = (parts.month ?? '').toLowerCase();
  const month = MONTH_NUMBERS.get(monthText) ?? Number(monthText);
  const day = Number(parts.day);
  let hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);

  // "a" or "p" for a 12-hour clock time, absent for a 24-hour one.
  const meridiem = parts.meridiem;
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return undefined;
    // 12 AM is midnight and 12 PM is noon: the 12 counts as 0.
    hour = (hour % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || second > 59) return undefined;

  const millis = Date.UTC(year, month - 1, day, hour, minute, second);
  // Date.UTC does not reject impossible dates, it rolls them over (February 30 becomes March 2,
  // month 13 becomes January), and it reads years below 100 as 19xx. Reading the date back shows
  // whether that happened. Dates before 1970 are not GPS recordings.
  const check = new Date(millis);
  if (
    !(millis >= 0) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return undefined;
  }
  return millis;
}

/** A cell holding a positive number written with a decimal point ("5012.3"), or undefined. */
function positiveNumber(text: string): number | undefined {
  // The strict decimal parser shared with the XML formats: "", "5,0", "1,234.5" and "10 km" are
  // all rejected instead of guessed at.
  const value = parseXmlNumber(text);
  return value > 0 ? value : undefined;
}

/**
 * Text from a cell made fit to be shown and kept: line breaks and control characters become
 * spaces, the length is limited, and the result no longer refers to the text of the whole table
 * (see `detachString`), which would otherwise stay in memory for as long as the name is kept.
 */
function tidy(text: string, maxLength: number): string {
  // No real name or path is anywhere near this long; cutting first keeps the work below small.
  const head = cutText(text, maxLength * 8);
  const out = head.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return detachString(cutText(out, maxLength).trimEnd());
}

/**
 * The first `maxLength` UTF-16 units of a text, or one fewer where the cut would otherwise fall
 * between the two halves of a character that takes two units (an emoji): a lone half is not
 * valid text. Both cuts in `tidy` need this, the first one too: when the rest of a long name is
 * mostly blanks, the half left by the first cut would end up as the last character of the result.
 */
function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const last = text.charCodeAt(maxLength - 1);
  return text.substring(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength);
}

/**
 * The Filename cell as a path relative to activities.csv, or '' when the row has no file: the
 * cell is empty for activities entered by hand, and a bug on Strava's side sometimes writes the
 * literal text "#error#" instead of a name.
 */
function fileNameOf(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.toLowerCase() === '#error#') return '';
  return pathParts(trimmed.replace(/\\/g, '/')).join('/');
}

// ---------------------------------------------------------------------------------------------
// Importing
// ---------------------------------------------------------------------------------------------

/** Words for the user when something unexpected went wrong with one row. */
function failureReason(err: unknown): string {
  // ZipError messages are written for the user and name the member they are about.
  if (err instanceof ZipError) return err.message;
  let detail = '';
  if (typeof err === 'string') {
    detail = err;
  } else if (typeof err === 'object' && err !== null && 'message' in err) {
    if (typeof err.message === 'string') detail = err.message;
  }
  detail = tidy(detail, MAX_FAILURE_DETAIL);
  return detail ? `Could not be imported (${detail})` : 'Could not be imported';
}

function pointCount(activity: ParsedActivity): number {
  let count = 0;
  for (const segment of activity.segments) count += segment.lat.length;
  return count;
}

/**
 * True when the bytes are a GPX, TCX or FIT file (gzipped or not), whatever is inside. Follows
 * the same steps as `parseActivityBytes`; only called for files that yielded no activity, to tell
 * "a recording without positions" from "not a recording at all".
 */
function isActivityFile(bytes: Uint8Array): boolean {
  const isRecording = (format: FileFormat): boolean =>
    format === 'fit' || format === 'gpx' || format === 'tcx';
  const format = sniffFormat(bytes);
  if (format !== 'gzip') return isRecording(format);

  // Only the beginning is unpacked: the kind of file shows in its first bytes, and `gunzip`
  // hands back whatever it could unpack from data that stops early. An account can hold
  // thousands of indoor recordings, and unpacking each a second time in full would add up.
  const peeked = gunzip(bytes.subarray(0, GZIP_PEEK_BYTES));
  if (peeked.ok) {
    if (isRecording(sniffFormat(peeked.bytes))) return true;
    // `sniffFormat` never looks further than this, so more of the file cannot change its mind.
    if (peeked.bytes.length >= SNIFF_BYTES) return false;
  }
  if (bytes.length <= GZIP_PEEK_BYTES) return false; // the beginning was all there is

  // The beginning alone gave (almost) nothing. That happens with honest files: gzip keeps data
  // that would not shrink as it is, in blocks of just under 64 KiB, and such a block only comes
  // out once all of it has gone in, so that cut off at the peek size the first one yields
  // nothing at all. Before such a file is declared "not a recording", all of it is unpacked.
  const whole = gunzip(bytes);
  return whole.ok && isRecording(sniffFormat(whole.bytes));
}

/** What a row is called when it has to be reported: its title, else its id, else its file. */
function rowLabel(row: readonly string[], columns: Columns): string {
  const name = tidy(cell(row, columns.name), MAX_NAME_LENGTH);
  if (name !== '') return name;
  const id = activityId(cell(row, columns.id));
  if (id !== undefined) return `Strava activity ${detachString(id)}`;
  return tidy(fileNameOf(cell(row, columns.filename)), MAX_SHOWN_PATH_LENGTH) || CSV_NAME;
}

/**
 * Reads the recording a row points to. Returns the activity found in it; `null` when the row
 * counts as an activity without a route; and undefined when the row was reported as skipped.
 */
async function readRecording(
  fileName: string,
  label: string,
  zip: ZipArchive,
  files: ActivityFiles,
  sink: ImportSink,
): Promise<ParsedActivity | null | undefined> {
  const shownPath = tidy(fileName, MAX_SHOWN_PATH_LENGTH);
  const entry = files.find(fileName);
  if (!entry) {
    sink.skip({ name: label, reason: `${shownPath}: Not found in the export` });
    return undefined;
  }
  if (entry.uncompressedSize > MAX_MEMBER_BYTES) {
    const reason = tooLargeReason(entry.uncompressedSize, MAX_MEMBER_BYTES);
    sink.skip({ name: label, reason: `${shownPath}: ${reason}` });
    return undefined;
  }

  const bytes = await zip.read(entry);
  const parsed = parseActivityBytes(bytes, entry.name);
  if (parsed.activities.length === 0) {
    // Two very different things end up here, and they are told apart by the kind of file, not by
    // the wording of `parsed.reason` (which is free to change):
    // - A genuine recording without positions: a treadmill run, a gym session or a swim recorded
    //   on a watch. An account can hold hundreds of them and nothing is wrong with any, so they
    //   are counted like activities entered by hand ("had no GPS route") and not listed one by one.
    //   A recording damaged so badly that no position survives cannot be told apart from these and
    //   is counted the same way.
    // - Something that is no recording at all (a damaged .gz, a web page saved under the wrong
    //   name): that is worth a line in the report, with the parser's own explanation.
    // A file that was not read because it unpacks to more than the limit is reported too, even
    // though it begins like a recording: what is in it is not known, least of all that it was
    // recorded indoors.
    if (!parsed.tooLarge && isActivityFile(bytes)) return null;
    const reason = parsed.reason ?? 'Not a GPX, TCX or FIT file';
    sink.skip({ name: label, reason: `${shownPath}: ${reason}` });
    return undefined;
  }

  // One row is one Strava activity. A file holding several (a triathlon recorded as one file) is
  // reduced to its longest part rather than imported several times under the same id.
  let best = parsed.activities[0] as ParsedActivity;
  for (const candidate of parsed.activities) {
    if (pointCount(candidate) > pointCount(best)) best = candidate;
  }
  return best;
}

async function importRow(
  row: readonly string[],
  columns: Columns,
  zip: ZipArchive,
  files: ActivityFiles,
  sink: ImportSink,
): Promise<void> {
  const id = activityId(cell(row, columns.id));
  const fileName = fileNameOf(cell(row, columns.filename));
  // Neither an id nor a file: not an activity, just a stray or damaged line. A file is at least
  // "<name>.<ending>", usually in a folder. A mere word in the Filename cell of a line without an
  // id is the title of that column: the title row turns up among the activities when two tables
  // were pasted together, when a spreadsheet program sorted it in with the rest, or when a
  // "sep=," line stands in front of it. Reporting a file called "Filename" as missing from the
  // export would only puzzle.
  if (id === undefined && !/[./]/.test(fileName)) return;

  // A row without a file (entered by hand, or hit by the "#error#" bug) is still handed on, with
  // no route: that is how it gets counted for the user as "had no GPS route". These are not
  // reported one by one, since a gym-goer's account has hundreds of them.
  let recorded: ParsedActivity | null = null;
  if (fileName !== '') {
    const outcome = await readRecording(fileName, rowLabel(row, columns), zip, files, sink);
    if (outcome === undefined) return;
    recorded = outcome;
  }

  const activity: ParsedActivity = { segments: recorded?.segments ?? [], detail: 'full' };
  if (id !== undefined) {
    activity.sourceId = detachString(id);
    activity.externalUrl = ACTIVITY_URL + activity.sourceId;
  }

  const name = tidy(cell(row, columns.name), MAX_NAME_LENGTH) || recorded?.name;
  if (name !== undefined) activity.name = name;

  // What the athlete chose on Strava beats what the device assumed. The file's own idea is the
  // fallback for labels that are not understood (an account language without a word list).
  const sport = sportFromLabel(cell(row, columns.type)) ?? recorded?.sport;
  if (sport !== undefined) activity.sport = sport;

  // The other way round for the start: the recording's own clock is exact and unambiguous, the
  // table's date is formatted for reading. Unless the recording has no clock and its "start" is
  // only a stand-in, such as the date the file was written (`startApprox`): then the table knows
  // better. If the table cannot be read either (a date written in the language of the account,
  // "5 déc. 2026 à 08:12:33", or one that is no date of a recording), the stand-in is handed on
  // marked as one, so that nobody mistakes it for the moment the activity began. With nothing to
  // go by at all the activity goes on without a start: it is never left out for that, and never
  // given a made-up one.
  const recordedStart = recorded?.startApprox ? undefined : recorded?.startTime;
  const exactStart = recordedStart ?? tableStart(cell(row, columns.date));
  if (exactStart !== undefined) {
    activity.startTime = exactStart;
  } else if (recorded?.startTime !== undefined) {
    activity.startTime = recorded.startTime;
    activity.startApprox = true;
  }

  const distanceM = positiveNumber(cell(row, columns.distance)) ?? recorded?.distanceM;
  if (distanceM !== undefined) activity.distanceM = distanceM;

  const durationS =
    positiveNumber(cell(row, columns.movingTime)) ??
    positiveNumber(cell(row, columns.elapsedTime)) ??
    recorded?.durationS;
  if (durationS !== undefined) activity.durationS = durationS;

  await sink.activity(activity, 'strava');
}

/**
 * What the table is called when something about it as a whole is reported: its path in the
 * archive ("activities.csv", "export_123/activities.csv").
 *
 * The path is whatever the archive says, and the folder part of it is not ours to trust: a
 * damaged or hostile archive can name a folder with 65 535 characters, line breaks and control
 * characters included. Such a path is tidied like any other text that is shown, and one too long
 * to show keeps its end, the file name, since that is what says which file is meant.
 */
function tableLabel(csv: ZipEntry): string {
  if (csv.name.length <= MAX_SHOWN_PATH_LENGTH) {
    return tidy(csv.name, MAX_SHOWN_PATH_LENGTH) || CSV_NAME;
  }
  const parts = pathParts(csv.name);
  // The last part is "activities.csv" in some mix of upper and lower case: that is how the
  // table was found.
  return `\u2026/${tidy(parts[parts.length - 1] ?? '', MAX_SHOWN_PATH_LENGTH) || CSV_NAME}`;
}

/** The text of activities.csv, or undefined after reporting why it cannot be had. */
async function readTable(
  zip: ZipArchive,
  csv: ZipEntry,
  sink: ImportSink,
): Promise<string | undefined> {
  if (csv.uncompressedSize > MAX_CSV_BYTES) {
    sink.skip({
      name: tableLabel(csv),
      reason: tooLargeReason(csv.uncompressedSize, MAX_CSV_BYTES),
    });
    return undefined;
  }
  try {
    return decodeText(await zip.read(csv));
  } catch (err) {
    sink.skip({ name: tableLabel(csv), reason: failureReason(err) });
    return undefined;
  }
}

/** True when the archive looks like a Strava account export (activities.csv + activities/). */
export function isStravaExport(zip: ZipArchive): boolean {
  return locateExport(zip) !== undefined;
}

/**
 * Import every activity of a Strava account export. Names, types and dates come from
 * activities.csv (whose headers are localised and partly duplicated); the route comes from the
 * file named in its Filename column (.gpx, .tcx, .fit, each possibly .gz). Activities are emitted
 * with source 'strava' and `sourceId` = the Strava activity id, so a later API sync de-duplicates.
 *
 * Rows are handled strictly one after the other, and only the table plus one recording are in
 * memory at any time. A row that cannot be imported is reported through `sink.skip` and the rest
 * carries on; rows without a route are handed on with no segments so that they are counted.
 * Recordings the table does not mention (all of them, when the table cannot be read) are imported
 * afterwards as loose files, source 'file'.
 */
export async function importStravaExport(zip: ZipArchive, sink: ImportSink): Promise<void> {
  if (isCancelled(sink)) return;
  const location = locateExport(zip);
  if (!location) {
    sink.skip({ name: CSV_NAME, reason: 'No Strava activity list was found in this archive' });
    return;
  }
  const files = new ActivityFiles(zip, location.folders);
  // The table has to be read before the number of rows is known.
  sink.progress({ label: PROGRESS_LABEL, done: 0, total: 0 });

  const rowCount = await importTable(zip, location.csv, files, sink);
  if (isCancelled(sink)) return;
  const fileCount = await importUnlisted(zip, files, rowCount, sink);
  if (isCancelled(sink)) return;
  const total = rowCount + fileCount;
  sink.progress({ label: PROGRESS_LABEL, done: total, total });
}

/**
 * The part of the import that goes by activities.csv. Returns the number of rows gone through:
 * none when the table could not be used, which has then been reported.
 */
async function importTable(
  zip: ZipArchive,
  csv: ZipEntry,
  files: ActivityFiles,
  sink: ImportSink,
): Promise<number> {
  const csvName = tableLabel(csv);
  const text = await readTable(zip, csv, sink);
  if (text === undefined) return 0;
  // The table is gone through twice: once to count the rows and settle the columns, then row by
  // row for the import itself. That is cheaper than it sounds, and it means the rows never have
  // to be kept.
  const { rowCount, hasTitles, columns } = readTableLayout(text);
  if (rowCount === 0) {
    sink.skip({ name: csvName, reason: 'Lists no activities, so there was nothing to import' });
    return 0;
  }
  if (!columns) {
    sink.skip({
      name: csvName,
      reason: 'Unexpected layout: no activity ID or file name column was found',
    });
    return 0;
  }

  const reader = new CsvReader(text, MAX_ROW_CELLS);
  if (hasTitles) reader.next();
  let done = 0;
  for (let row = reader.next(); row !== undefined; row = reader.next(), done += 1) {
    if (isCancelled(sink)) return done;
    if (done % PROGRESS_EVERY_ROWS === 0) {
      sink.progress({ label: PROGRESS_LABEL, done, total: rowCount });
    }
    try {
      await importRow(row, columns, zip, files, sink);
    } catch (err) {
      // An unreadable member (damaged, encrypted) or a sink that failed on this one activity:
      // either way the other rows still get their turn.
      sink.skip({ name: rowLabel(row, columns), reason: failureReason(err) });
    }
  }
  return rowCount;
}

/**
 * Recordings in activities/ that no row of the table asked for. An intact export has none. They
 * are what is left of the runs when the table is damaged, was re-saved by a spreadsheet program
 * into something unreadable, or lost the file name of a row (Strava has shipped exports saying
 * "#error#" there): the routes are all still in the archive, and it is the routes that claim
 * territory. They are imported like loose files, without the name, type and id only the table
 * could have given them. Returns how many files that was.
 */
async function importUnlisted(
  zip: ZipArchive,
  files: ActivityFiles,
  rowCount: number,
  sink: ImportSink,
): Promise<number> {
  const unlisted = files.unlisted();
  const total = rowCount + unlisted.length;
  for (let i = 0; i < unlisted.length; i++) {
    if (isCancelled(sink)) return unlisted.length;
    if (i % PROGRESS_EVERY_ROWS === 0) {
      sink.progress({ label: PROGRESS_LABEL, done: rowCount + i, total });
    }
    const entry = unlisted[i] as ZipEntry;
    const label = tidy(entry.name, MAX_SHOWN_PATH_LENGTH);
    try {
      if (entry.uncompressedSize > MAX_MEMBER_BYTES) {
        sink.skip({
          name: label,
          reason: tooLargeReason(entry.uncompressedSize, MAX_MEMBER_BYTES),
        });
        continue;
      }
      const bytes = await zip.read(entry);
      const parsed = parseActivityBytes(bytes, entry.name);
      if (parsed.activities.length === 0) {
        // As for a row's file: a recording without positions is nothing to report, a file too
        // large to be unpacked is.
        if (parsed.tooLarge || !isActivityFile(bytes)) {
          sink.skip({ name: label, reason: parsed.reason ?? 'Not a GPX, TCX or FIT file' });
        }
        continue;
      }
      for (const activity of parsed.activities) {
        // The name is the file's own, or made from the member's name: tidied like a table cell.
        const name = activity.name === undefined ? '' : tidy(activity.name, MAX_NAME_LENGTH);
        if (name === '') delete activity.name;
        else activity.name = name;
        await sink.activity(activity, 'file');
      }
    } catch (err) {
      sink.skip({ name: label, reason: failureReason(err) });
    }
  }
  return unlisted.length;
}
