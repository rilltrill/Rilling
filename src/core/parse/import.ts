import type { ParsedActivity } from '../types';
import { importAppleHealthExport, isAppleHealthExport } from './appleHealth';
import {
  MAX_UNPACKED_BYTES,
  SNIFF_BYTES,
  describeUnsupported,
  parseActivityBytes,
  sniffFormat,
  tooLargeReason,
} from './sniff';
import type { ParsedFile } from './sniff';
import { importStravaExport, isStravaExport } from './stravaExport';
import { tell } from './types';
import type { ImportFile, ImportSink, ZipArchive, ZipEntry } from './types';
import { ZipError, openZip } from './zip';

/** A file that is not an archive is read into memory whole, so there has to be a limit. */
const MAX_PLAIN_FILE_BYTES = MAX_UNPACKED_BYTES;
/** The same for one member of a plain ZIP, lower because the archive may hold many of them. */
const MAX_MEMBER_BYTES = 256 * 1024 * 1024;
/**
 * Members of a plain ZIP above this size are identified from their first bytes before being
 * unpacked whole, so that a holiday video next to the GPX files costs one small read, not 200 MB.
 * Below it, unpacking straight away is cheaper than looking twice.
 */
const PEEK_THRESHOLD_BYTES = 1024 * 1024;
/** How much of an unexpected error's own message is quoted in a skip reason (characters). */
const MAX_FAILURE_DETAIL = 200;

function isCancelled(sink: ImportSink): boolean {
  return sink.cancelled?.() === true;
}

/** Words for the user when something unexpected went wrong with one file. */
function failureReason(err: unknown): string {
  // ZipError messages are written for the user; anything else is a surprise worth quoting.
  if (err instanceof ZipError) return err.message;
  // Anything can be thrown, not only Errors: a string, `undefined`, an object that cannot even be
  // turned into text (String() itself throws for those, which would abort the whole batch from
  // inside its own error handling). Only a real message is worth quoting.
  let detail = '';
  if (typeof err === 'string') {
    detail = err;
  } else if (typeof err === 'object' && err !== null && 'message' in err) {
    if (typeof err.message === 'string') detail = err.message;
  }
  // One line, of a length that fits next to a file name.
  detail = detail.replace(/\s+/g, ' ').trim();
  if (detail.length > MAX_FAILURE_DETAIL) detail = `${detail.slice(0, MAX_FAILURE_DETAIL - 1)}…`;
  return detail ? `Could not be imported (${detail})` : 'Could not be imported';
}

/**
 * Clutter that operating systems add to archives and that nobody means to import: macOS resource
 * forks (__MACOSX/, ._name), .DS_Store and other dot-files, Windows thumbnail caches.
 */
function isSystemClutter(path: string): boolean {
  const parts = path.split('/');
  if (
    parts.some((part) => part === '__MACOSX' || (part.startsWith('.') && !/^\.\.?$/.test(part)))
  ) {
    return true;
  }
  return /^(thumbs\.db|desktop\.ini)$/i.test(parts[parts.length - 1] ?? '');
}

/**
 * The folder in which a Strava account export keeps the routes its owner PLANNED in the route
 * builder. Nobody ran those, and a planned loop imported as a run would claim ground that was
 * never covered. The Strava importer never opens that folder; an export that is not recognised as
 * one (its activities.csv was taken out, say) must not get them in through the back door.
 *
 * A planned route carries no recorded times, and that is what it is known by here: plenty of
 * people keep their real recordings in a folder of this name, and those are runs wherever they
 * are filed. (A planner that writes a made-up schedule into its file cannot be told from a watch;
 * Strava's does not.)
 */
const PLANNED_ROUTES_FOLDER = 'routes';

/** True when `path` lies in a folder called "routes", at any depth and in any letter case. */
function isInRoutesFolder(path: string): boolean {
  const parts = path.split('/');
  // The last part is the file itself: a file called "routes" is not a folder of them.
  for (let i = 0; i < parts.length - 1; i++) {
    if ((parts[i] as string).toLowerCase() === PLANNED_ROUTES_FOLDER) return true;
  }
  return false;
}

/** What the report says about the files in the routes folder of a plain ZIP that were left out. */
function plannedRoutesNote(count: number): string {
  const files = count === 1 ? '1 file' : `${count.toLocaleString('en')} files`;
  return (
    `${files} in the folder "routes" left out: without recorded times, and in a Strava export ` +
    'that folder holds routes that were planned, not runs. To import them anyway, choose those ' +
    'files on their own'
  );
}

/** True for something that was recorded as it happened: it says when, and not as a guess. */
function isRecording(activity: ParsedActivity): boolean {
  return activity.startTime !== undefined && activity.startApprox !== true;
}

/** Hands the outcome of parsing one file to the sink: its activities, or the reason it has none. */
async function deliver(result: ParsedFile, name: string, sink: ImportSink): Promise<void> {
  if (result.activities.length === 0) {
    sink.skip({ name, reason: result.reason ?? 'No GPS track found' });
    return;
  }
  for (const activity of result.activities) {
    // Awaited one by one: the sink may be writing to a database, and order must be preserved.
    await sink.activity(activity, 'file');
  }
}

/** The first `wanted` unpacked bytes of an archive member, without unpacking the rest. */
async function peek(zip: ZipArchive, entry: ZipEntry, wanted: number): Promise<Uint8Array> {
  const head = new Uint8Array(wanted);
  let length = 0;
  await zip.stream(entry, (chunk) => {
    const take = Math.min(chunk.length, wanted - length);
    head.set(chunk.subarray(0, take), length);
    length += take;
    return length < wanted;
  });
  return head.subarray(0, length);
}

/** What one member of a plain ZIP holds: its activities, or the reason it has none. */
async function parseZipMember(zip: ZipArchive, entry: ZipEntry): Promise<ParsedFile> {
  if (entry.uncompressedSize > PEEK_THRESHOLD_BYTES) {
    const head = await peek(zip, entry, SNIFF_BYTES);
    const format = sniffFormat(head);
    if (format === 'unknown' || format === 'zip') {
      return { activities: [], reason: describeUnsupported(head) };
    }
    if (entry.uncompressedSize > MAX_MEMBER_BYTES) {
      return {
        activities: [],
        reason: tooLargeReason(entry.uncompressedSize, MAX_MEMBER_BYTES),
      };
    }
  }
  return parseActivityBytes(await zip.read(entry), entry.name);
}

/**
 * A ZIP that is neither of the known exports: import whatever activity files are in it.
 *
 * Of the files in a folder called "routes" only recordings are imported; the rest is left out,
 * and the report says how many (see PLANNED_ROUTES_FOLDER). Unless the archive holds nothing
 * else: someone who zips a folder of that name on its own means the files in it.
 *
 * That folder is read first, and what was left out is said before anything about the other
 * files: a report that keeps no notes apart keeps only so many lines, and an export full of
 * photos and tables (none of which can be used) would fill them all first.
 */
async function importPlainZip(zipName: string, zip: ZipArchive, sink: ImportSink): Promise<void> {
  const files = zip.entries.filter((entry) => !entry.isDirectory && !isSystemClutter(entry.name));
  if (files.length === 0) {
    sink.skip({ name: zipName, reason: 'This ZIP archive contains no files' });
    return;
  }
  const inRoutes = files.filter((entry) => isInRoutesFolder(entry.name));
  const others = files.filter((entry) => !isInRoutesFolder(entry.name));
  /** With nothing else in the archive, that folder's files are members like any other. */
  const sifted = others.length > 0 ? inRoutes : [];
  const members = others.length > 0 ? others : files;
  const total = sifted.length + members.length;
  let done = 0;

  let leftOut = 0;
  for (const entry of sifted) {
    if (isCancelled(sink)) return;
    sink.progress({ label: `Reading ${entry.name}`, done: done++, total });
    let found: ParsedFile | undefined;
    try {
      found = await parseZipMember(zip, entry);
    } catch {
      // Unreadable: left out with the rest. What is left out of this folder is not listed.
    }
    if (found?.activities.some(isRecording)) await deliver(found, `${zipName}/${entry.name}`, sink);
    else leftOut++;
  }
  if (leftOut > 0 && !isCancelled(sink)) {
    tell(sink, { name: zipName, text: plannedRoutesNote(leftOut) });
  }

  for (const entry of members) {
    if (isCancelled(sink)) return;
    const name = `${zipName}/${entry.name}`;
    sink.progress({ label: `Reading ${entry.name}`, done: done++, total });
    try {
      await deliver(await parseZipMember(zip, entry), name, sink);
    } catch (err) {
      // One unreadable member (encrypted, exotic compression, damaged) must not cost the others.
      sink.skip({ name, reason: failureReason(err) });
    }
  }
}

async function importOne(file: ImportFile, sink: ImportSink): Promise<void> {
  const { name, blob } = file;
  if (blob.size === 0) {
    sink.skip({ name, reason: describeUnsupported(new Uint8Array(0)) });
    return;
  }
  const head = new Uint8Array(await blob.slice(0, SNIFF_BYTES).arrayBuffer());
  const format = sniffFormat(head);

  if (format === 'zip') {
    // Archives are never read whole: an Apple Health export can be several gigabytes.
    const zip = await openZip(blob);
    if (isAppleHealthExport(zip)) await importAppleHealthExport(zip, sink);
    else if (isStravaExport(zip)) await importStravaExport(zip, sink);
    else await importPlainZip(name, zip, sink);
    return;
  }
  if (format === 'unknown') {
    sink.skip({ name, reason: describeUnsupported(head) });
    return;
  }
  if (blob.size > MAX_PLAIN_FILE_BYTES) {
    sink.skip({ name, reason: tooLargeReason(blob.size, MAX_PLAIN_FILE_BYTES) });
    return;
  }
  const bytes = blob.size <= head.length ? head : new Uint8Array(await blob.arrayBuffer());
  await deliver(parseActivityBytes(bytes, name), name, sink);
}

/**
 * The single entry point for file import. Accepts any mix of: GPX, TCX, FIT (each optionally
 * gzipped), a Strava account export ZIP, an Apple Health export ZIP, or a plain ZIP of activity
 * files. Formats are recognised by content, not by file extension. Results are streamed to `sink`.
 * Never throws for bad input; unreadable files are reported via `sink.skip`.
 */
export async function importFiles(files: readonly ImportFile[], sink: ImportSink): Promise<void> {
  const total = files.length;
  for (const [index, file] of files.entries()) {
    if (isCancelled(sink)) return;
    sink.progress({ label: `Reading ${file.name}`, done: index, total });
    try {
      await importOne(file, sink);
    } catch (err) {
      // Whatever went wrong (an unreadable file, a broken archive, a failing sink), the other
      // files of the batch still get their turn.
      sink.skip({ name: file.name, reason: failureReason(err) });
    }
  }
  if (total > 0 && !isCancelled(sink)) {
    sink.progress({ label: 'Import finished', done: total, total });
  }
}
