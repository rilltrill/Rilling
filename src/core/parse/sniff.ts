import { Gunzip } from 'fflate';
import type { ParsedActivity } from '../types';
import { parseFit } from './fit';
import { parseGpx } from './gpx';
import { parseTcx } from './tcx';

/**
 * Recognising activity files by what is in them. File names are no guide: exports name files
 * "12345.fit.gz", downloads lose their extension, people rename things.
 */

export type FileFormat = 'zip' | 'gzip' | 'fit' | 'gpx' | 'tcx' | 'unknown';

/** How many leading bytes of a file `sniffFormat` wants to see (fewer is fine for short files). */
export const SNIFF_BYTES = 16 * 1024;

/** Nothing is unpacked beyond this size: far more than any recording, and a memory guard. */
export const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;

const NO_TRACK = 'No GPS track found (an indoor or manually entered activity?)';

// The root element decides. A namespace prefix is allowed (<ns0:gpx ...>) and case is ignored, so
// that a sloppy file reaches the parser, which can then make up its own mind.
const GPX_ROOT = /<(?:[\w.-]+:)?gpx[\s/>]/i;
const TCX_ROOT = /<(?:[\w.-]+:)?TrainingCenterDatabase[\s/>]/i;
const KML_ROOT = /<(?:[\w.-]+:)?kml[\s/>]/i;
const HTML_ROOT = /<!doctype\s+html|<html[\s>]/i;

/** Which UTF-16 byte order the bytes are in, judging by a byte-order mark or a leading "<". */
function utf16Order(bytes: Uint8Array): 'le' | 'be' | undefined {
  const a = bytes[0];
  const b = bytes[1];
  if ((a === 0xff && b === 0xfe) || (a === 0x3c && b === 0x00)) return 'le';
  if ((a === 0xfe && b === 0xff) || (a === 0x00 && b === 0x3c)) return 'be';
  return undefined;
}

function decodeUtf16(bytes: Uint8Array, order: 'le' | 'be'): string {
  const even = bytes.subarray(0, bytes.length - (bytes.length % 2));
  if (order === 'le') return new TextDecoder('utf-16le').decode(even);
  // Big-endian is decoded by swapping byte pairs: not every runtime ships a utf-16be decoder.
  const swapped = new Uint8Array(even.length);
  for (let i = 0; i < even.length; i += 2) {
    swapped[i] = even[i + 1] as number;
    swapped[i + 1] = even[i] as number;
  }
  return new TextDecoder('utf-16le').decode(swapped);
}

/**
 * Bytes of an XML file to text, byte-order mark removed.
 *
 * Nearly everything is UTF-8. Files in UTF-16 are recognised by their first bytes. For the rest
 * (old tools writing Windows-1252 or Latin-1) the encoding named in the XML declaration is used,
 * but only once the bytes have proved not to be valid UTF-8: declarations are wrong more often
 * than UTF-8 is. Only names can suffer from a wrong guess; coordinates are plain ASCII.
 */
export function decodeText(bytes: Uint8Array): string {
  const order = utf16Order(bytes);
  if (order) return decodeUtf16(bytes, order);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Not valid UTF-8 (or no strict decoder in this runtime): try the declared encoding.
  }
  const declaration = new TextDecoder('utf-8').decode(bytes.subarray(0, 256));
  const label = /<\?xml[^>]*?encoding\s*=\s*["']([\w.:-]+)["']/i.exec(declaration)?.[1];
  if (label) {
    try {
      const decoder = new TextDecoder(label);
      // Judged by what the label resolves to, not by how it is spelt: "unicode", "ucs-2" and
      // "csunicode" all mean UTF-16 to a TextDecoder. Real UTF-16 was recognised above by its
      // first bytes; applied to anything else it would fuse every two characters into one CJK
      // character and destroy the coordinates along with the names. And UTF-8 has just failed.
      if (!/^utf-(8|16)/.test(decoder.encoding)) return decoder.decode(bytes);
    } catch {
      // An encoding this runtime does not know.
    }
  }
  // Last resort: UTF-8 with replacement characters where the bytes make no sense.
  return new TextDecoder('utf-8').decode(bytes);
}

/** Lenient decoding of the first bytes of a file, good enough to look for a root element. */
function decodeHead(bytes: Uint8Array): string {
  const head = bytes.subarray(0, SNIFF_BYTES);
  const order = utf16Order(head);
  return order ? decodeUtf16(head, order) : new TextDecoder('utf-8').decode(head);
}

/**
 * What kind of file starts with these bytes. Pass the first `SNIFF_BYTES` or the whole file; either
 * way only that many bytes are looked at, so an XML root element has to begin within them.
 */
export function sniffFormat(head: Uint8Array): FileFormat {
  if (head[0] === 0x50 && head[1] === 0x4b) {
    // "PK" + 3,4: a member follows (the normal case). 5,6: an archive without members.
    // 7,8: the marker some tools put in front of the first member.
    const kind = ((head[2] ?? 0) << 8) | (head[3] ?? 0);
    if (kind === 0x0304 || kind === 0x0506 || kind === 0x0708) return 'zip';
  }
  if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  // FIT: ".FIT" at offset 8 of the header.
  if (head[8] === 0x2e && head[9] === 0x46 && head[10] === 0x49 && head[11] === 0x54) return 'fit';

  const text = decodeHead(head);
  const gpx = text.search(GPX_ROOT);
  const tcx = text.search(TCX_ROOT);
  // If both occur (one format quoted inside the other), the outer element comes first.
  if (gpx >= 0 && (tcx < 0 || gpx < tcx)) return 'gpx';
  if (tcx >= 0) return 'tcx';
  return 'unknown';
}

/** A friendly, specific explanation of why a file with these first bytes cannot be imported. */
export function describeUnsupported(head: Uint8Array): string {
  if (head.length === 0) return 'The file is empty';
  const format = sniffFormat(head);
  if (format === 'zip')
    return 'A ZIP inside another archive: unpack it and import the files inside';
  if (format === 'gzip') return 'Compressed twice: unpack it and import the file inside';
  const text = decodeHead(head);
  if (KML_ROOT.test(text)) return 'KML is not supported: export the route as GPX instead';
  if (HTML_ROOT.test(text))
    return 'This is a web page, not an activity file (the download may have failed)';
  return 'Not a GPX, TCX or FIT file';
}

function megabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

/** The wording used wherever something is over a size limit. */
export function tooLargeReason(sizeBytes: number, limitBytes: number): string {
  return `Too large to import (${megabytes(sizeBytes)}; the limit is ${megabytes(limitBytes)})`;
}

export type GunzipResult =
  | { ok: true; bytes: Uint8Array }
  /** `tooLarge`: nothing is wrong with the data, there is only more of it than `maxBytes`. */
  | { ok: false; reason: string; tooLarge?: true };

/**
 * Unpacks gzip data, salvaging what it can: a download that was cut short, or a file with junk
 * after the compressed data, still yields everything up to the damage (the parsers are built to
 * cope with a missing tail). Several gzip streams one after another are unpacked as one, as the
 * `gunzip` tool does. Stops with a reason once the output would exceed `maxBytes`.
 */
export function gunzip(bytes: Uint8Array, maxBytes: number = MAX_UNPACKED_BYTES): GunzipResult {
  // Fed in small pieces so the size limit can take effect before memory runs out.
  const FEED_SIZE = 64 * 1024;
  // How many pieces in a row may go in without a single byte coming out (1 MiB of input). Real
  // data never does that. A gzip header that announces a file name and never ends it does: fflate
  // then holds on to everything it is given and searches all of it again at every piece, so the
  // work grows with the square of the file size (16 MB took nine seconds, 500 MB would take
  // hours). Such a stream is damaged anyway; stopping keeps whatever was unpacked before it.
  const MAX_IDLE_PIECES = 16;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let idlePieces = 0;
  const inflater = new Gunzip((chunk) => {
    if (chunk.length > 0) idlePieces = 0;
    total += chunk.length;
    if (total <= maxBytes) chunks.push(chunk);
  });
  try {
    for (let at = 0; at < bytes.length && total <= maxBytes; at += FEED_SIZE) {
      // Never flagged as the final piece: the flag yields no additional output, it only makes
      // fflate raise an error when the stream is incomplete, the very case to be lenient about.
      inflater.push(bytes.subarray(at, at + FEED_SIZE), false);
      idlePieces += 1;
      if (idlePieces > MAX_IDLE_PIECES) break;
    }
  } catch {
    // Damaged data, or something after the gzip stream that is not gzip: keep what came before.
  }
  if (total > maxBytes) {
    // How large it would have become is unknown: unpacking stopped at the limit.
    return {
      ok: false,
      reason: `Too large to import (over ${megabytes(maxBytes)} once unpacked)`,
      tooLarge: true,
    };
  }
  if (total === 0)
    return { ok: false, reason: 'Could not be unpacked (the .gz file is damaged or empty)' };

  if (chunks.length === 1) return { ok: true, bytes: chunks[0] as Uint8Array };
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.length;
  }
  return { ok: true, bytes: joined };
}

export interface ParsedFile {
  activities: ParsedActivity[];
  /** Why there are no activities, worded for the user. Set exactly when `activities` is empty. */
  reason?: string;
  /**
   * Set when the file was not read at all because it unpacks to more than the limit. Whatever
   * the file is, the reason must then reach the user: by its first bytes such a file can look
   * like a recording, and a recording without activities is otherwise taken for an indoor one,
   * which nobody is told about.
   */
  tooLarge?: true;
}

/**
 * Turns the bytes of one file into activities, whatever supported format they are in: GPX, TCX or
 * FIT, each optionally gzipped (one level). `fileName` is only passed on to the parsers. Never
 * throws for bad content; an unusable file comes back with a `reason`. A gzipped file is unpacked
 * up to `maxUnpackedBytes` (the tests pass a small limit; everything else uses the default).
 */
export function parseActivityBytes(
  bytes: Uint8Array,
  fileName?: string,
  maxUnpackedBytes: number = MAX_UNPACKED_BYTES,
): ParsedFile {
  let data = bytes;
  let name = fileName;
  let format = sniffFormat(data.subarray(0, SNIFF_BYTES));
  if (format === 'gzip') {
    const unpacked = gunzip(data, maxUnpackedBytes);
    if (!unpacked.ok) {
      return unpacked.tooLarge
        ? { activities: [], reason: unpacked.reason, tooLarge: true }
        : { activities: [], reason: unpacked.reason };
    }
    data = unpacked.bytes;
    name = fileName?.replace(/\.gz$/i, '');
    format = sniffFormat(data.subarray(0, SNIFF_BYTES));
  }

  let activities: ParsedActivity[];
  switch (format) {
    case 'fit':
      activities = parseFit(data, name);
      break;
    case 'gpx':
      // Leading whitespace is dropped (Strava's exported TCX files start with a run of spaces),
      // so the parsers see the XML declaration where the XML standard wants it: at the start.
      activities = parseGpx(decodeText(data).trimStart(), name);
      break;
    case 'tcx':
      activities = parseTcx(decodeText(data).trimStart(), name);
      break;
    default:
      return { activities: [], reason: describeUnsupported(data.subarray(0, SNIFF_BYTES)) };
  }
  return activities.length > 0 ? { activities } : { activities, reason: NO_TRACK };
}
