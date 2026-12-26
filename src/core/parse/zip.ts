import { Inflate, inflateSync } from 'fflate';
import type { ZipArchive, ZipEntry } from './types';

/*
 * ZIP in one paragraph. Members are stored one after another, each behind a small "local header".
 * The index of the archive, the "central directory", comes AFTER all members, and the very last
 * thing in the file is a short "end of central directory" record (EOCD) saying where that index
 * starts. So a reader works backwards: find the EOCD at the end, read the directory it points to,
 * and from then on jump straight to any member. That is what makes it possible to pull a few small
 * files out of a multi-gigabyte export without reading the rest.
 */

/** Thrown for anything wrong with an archive. The message is written to be shown to the user. */
export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

// Record signatures ("PK\x03\x04" and friends) as little-endian uint32.
const SIG_LOCAL_HEADER = 0x04034b50;
const SIG_CENTRAL_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

// Sizes of the fixed parts of each record.
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
const ZIP64_EOCD_SIZE = 56;
const ZIP64_LOCATOR_SIZE = 20;
/** The EOCD ends with a free-text comment of at most this many bytes. */
const MAX_COMMENT_SIZE = 0xffff;

/** In a 32-bit (16-bit) field: "the real value did not fit, look in the ZIP64 record instead". */
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
const EXTRA_ZIP64 = 0x0001;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8_NAME = 0x0800;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
/** Named so the error can say what the member needs instead of just a number. */
const METHOD_NAMES: Readonly<Record<number, string>> = {
  9: 'Deflate64',
  12: 'BZIP2',
  14: 'LZMA',
  93: 'Zstandard',
  95: 'XZ',
  98: 'PPMd',
  99: 'AES encryption',
};

/** stream(): how much compressed data is fetched from the blob per read, first and at most. */
const STREAM_READ_MIN = 64 * 1024;
const STREAM_READ_MAX = 4 * 1024 * 1024;
/** stream(): the largest chunk ever passed to `onChunk`. */
const STREAM_CHUNK_MAX = 4 * 1024 * 1024;
/**
 * stream(): how much compressed data the inflater is given at a time. It hands back everything a
 * piece inflates to as one chunk, and repetitive XML shrinks 20-fold or more, so this is what
 * keeps the chunks a consumer sees at a megabyte or two instead of a hundred.
 */
const INFLATE_FEED_SIZE = 64 * 1024;
/**
 * read(): local headers are usually a little longer than the central directory suggests (extra
 * timestamps and the like). Fetching this much more than the estimate gets header and data in a
 * single read almost every time, which matters when an export has ten thousand small members.
 */
const LOCAL_HEADER_SLACK = 128;
/** read(): members with more compressed data than this are not fetched along with their header. */
const SINGLE_READ_MAX = 1024 * 1024;

/**
 * The index is read into memory whole and every member in it becomes an object. A real one is
 * around 100 bytes per member, so this allows for millions of members; anything larger is a
 * damaged size field (or an attack), and trying to read it would only exhaust the memory.
 */
const MAX_DIRECTORY_SIZE = 256 * 1024 * 1024;

/**
 * read(): how large a member may turn out to be when it is NOT the size the index says. The index
 * is only a claim: a damaged one, or an archive built to do harm (a "zip bomb"), can announce two
 * kilobytes for data that unpacks to many gigabytes. Wrong sizes are forgiven up to this much;
 * beyond it the member counts as damaged, so that read() never produces more than the larger of
 * this and the size the caller saw in the entry.
 */
const MAX_UNDECLARED_SIZE = 256 * 1024 * 1024;

const NOT_A_ZIP = 'Not a ZIP archive, or the file is incomplete (the index at its end is missing)';
const DAMAGED_INDEX = 'The index of this ZIP archive is damaged';
const INDEX_TOO_LARGE = 'The index of this ZIP archive is damaged or too large to be read';

/** Characters 0x80-0xFF of code page 437, the DOS character set old ZIP tools wrote names in. */
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

/** Everything the reader knows about one member; `entry` is the part callers see. */
interface Member {
  entry: ZipEntry;
  method: number;
  encrypted: boolean;
  /** Where the member's local header starts in the blob. */
  headerOffset: number;
  /** Estimated size of the local header (fixed part + name + extra field), from the directory. */
  headerSizeGuess: number;
  /** CRC-32 of the unpacked data according to the index; 0 when the writer left it out. */
  crc: number;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Reads [start, end) of the blob. A range that reaches outside the blob yields fewer bytes than
 * asked for (never an error); callers compare lengths where that matters.
 */
async function readRange(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  // Guard explicitly: Blob.slice() would read a negative start as "counted from the end".
  if (!(start >= 0) || !(end > start)) return new Uint8Array(0);
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/**
 * A 64-bit little-endian value as a number. JavaScript numbers are exact up to 2^53, about
 * 9 000 000 GB, so a value beyond that cannot be a real size or offset: the record is garbage.
 */
function readUint64(view: DataView, offset: number): number {
  const value = view.getUint32(offset + 4, true) * 2 ** 32 + view.getUint32(offset, true);
  if (!Number.isSafeInteger(value)) throw new ZipError(DAMAGED_INDEX);
  return value;
}

/**
 * Finds the end-of-central-directory record in the last bytes of the file. Returns its index in
 * `tail`, or -1.
 *
 * The record has no fixed position (a variable-length comment follows it), so the only way is to
 * search backwards for its signature. The same four bytes may occur by chance inside the comment,
 * so a candidate whose comment length leads exactly to the end of the file is preferred; failing
 * that (junk appended after the archive) the last candidate whose comment fits is taken.
 */
function findEocd(tail: Uint8Array): number {
  const view = viewOf(tail);
  let fallback = -1;
  for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
    if (tail[i] !== 0x50 || view.getUint32(i, true) !== SIG_EOCD) continue;
    const recordEnd = i + EOCD_SIZE + view.getUint16(i + 20, true);
    if (recordEnd === tail.length) return i;
    if (recordEnd < tail.length && fallback < 0) fallback = i;
  }
  return fallback;
}

interface Zip64End {
  /** Where the ZIP64 end record actually is in the blob. */
  position: number;
  entryCount: number;
  directorySize: number;
  directoryOffset: number;
}

/** Looks for the ZIP64 end-of-central-directory record at each candidate position in turn. */
async function readZip64End(blob: Blob, candidates: number[]): Promise<Zip64End | undefined> {
  for (const position of candidates) {
    const bytes = await readRange(blob, position, position + ZIP64_EOCD_SIZE);
    if (bytes.length < ZIP64_EOCD_SIZE) continue;
    const view = viewOf(bytes);
    if (view.getUint32(0, true) !== SIG_ZIP64_EOCD) continue;
    return {
      position,
      entryCount: readUint64(view, 32),
      directorySize: readUint64(view, 40),
      directoryOffset: readUint64(view, 48),
    };
  }
  return undefined;
}

let strictUtf8: TextDecoder | null | undefined;

/** Decodes bytes as UTF-8, or returns undefined if they are not valid UTF-8. */
function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
  if (strictUtf8 === undefined) {
    try {
      strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    } catch {
      strictUtf8 = null; // a runtime without strict decoding: fall through to CP437
    }
  }
  if (!strictUtf8) return undefined;
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return undefined;
  }
}

function decodeCp437(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH.charAt(b - 0x80);
  return out;
}

/**
 * Member names have no reliable encoding. A flag says "UTF-8", but plenty of tools (macOS's
 * Archive Utility among them) write UTF-8 without setting it, so UTF-8 is tried first either way
 * and the DOS code page is the fallback for names that are not valid UTF-8.
 */
function decodeName(raw: Uint8Array, flaggedUtf8: boolean): string {
  const strict = decodeStrictUtf8(raw);
  if (strict !== undefined) return strict;
  return flaggedUtf8 ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw) : decodeCp437(raw);
}

/**
 * Parses central directory records until the bytes run out or stop looking like records. The entry
 * count in the end record is deliberately not used as the loop bound: it is only 16 bits wide and
 * some writers let it wrap around instead of switching to ZIP64.
 *
 * `shift` is added to every stated offset (see openZip: archives with something glued in front).
 */
function parseDirectory(directory: Uint8Array, shift: number): Member[] {
  const view = viewOf(directory);
  const members: Member[] = [];
  let pos = 0;
  while (
    pos + CENTRAL_HEADER_SIZE <= directory.length &&
    view.getUint32(pos, true) === SIG_CENTRAL_HEADER
  ) {
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    let compressedSize = view.getUint32(pos + 20, true);
    let uncompressedSize = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const externalAttributes = view.getUint32(pos + 38, true);
    let headerOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + CENTRAL_HEADER_SIZE;
    const extraStart = nameStart + nameLength;
    const extraEnd = extraStart + extraLength;
    const next = extraEnd + commentLength;
    if (next > directory.length) break; // cut off mid-record: keep the members read so far

    // The "extra field" is a list of (id, length, data) blocks. The ZIP64 block holds the 64-bit
    // version of exactly those values whose 32-bit field is all ones, in this fixed order.
    for (let p = extraStart; p + 4 <= extraEnd;) {
      const id = view.getUint16(p, true);
      const dataEnd = Math.min(p + 4 + view.getUint16(p + 2, true), extraEnd);
      if (id === EXTRA_ZIP64) {
        let q = p + 4;
        if (uncompressedSize === U32_MAX && q + 8 <= dataEnd) {
          uncompressedSize = readUint64(view, q);
          q += 8;
        }
        if (compressedSize === U32_MAX && q + 8 <= dataEnd) {
          compressedSize = readUint64(view, q);
          q += 8;
        }
        if (headerOffset === U32_MAX && q + 8 <= dataEnd) headerOffset = readUint64(view, q);
        break;
      }
      p = dataEnd;
    }

    // Windows tools sometimes write backslashes although the format asks for forward slashes.
    const name = decodeName(
      directory.subarray(nameStart, extraStart),
      (flags & FLAG_UTF8_NAME) !== 0,
    ).replace(/\\/g, '/');
    // A directory is normally an empty member whose name ends in a slash; some writers only set
    // the DOS "directory" attribute (bit 4 of the low byte, which Unix tools fill in as well).
    const isDirectory =
      name.endsWith('/') ||
      ((externalAttributes & 0x10) !== 0 && compressedSize === 0 && uncompressedSize === 0);

    members.push({
      entry: { name, compressedSize, uncompressedSize, isDirectory },
      method,
      encrypted: (flags & FLAG_ENCRYPTED) !== 0,
      headerOffset: headerOffset + shift,
      headerSizeGuess: LOCAL_HEADER_SIZE + nameLength + extraLength,
      crc,
    });
    pos = next;
  }
  return members;
}

/*
 * CRC-32, the checksum every member carries in the index. Deflate has none of its own: damaged
 * compressed data very often still unpacks, to different text, and without this check a flipped
 * bit in a table of activities would quietly become another file name, another id or another
 * coordinate. Four table look-ups per four bytes ("slicing by four") keep the cost of checking a
 * multi-gigabyte member to a few seconds.
 */
let crcTables: readonly Uint32Array[] | undefined;

function crcTable(): readonly Uint32Array[] {
  if (crcTables) return crcTables;
  const tables = [0, 1, 2, 3].map(() => new Uint32Array(256));
  const [t0, t1, t2, t3] = tables as [Uint32Array, Uint32Array, Uint32Array, Uint32Array];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t0[n] = c;
  }
  for (let n = 0; n < 256; n++) {
    const a = t0[n] as number;
    const b = (t0[a & 0xff] as number) ^ (a >>> 8);
    const c = (t0[b & 0xff] as number) ^ (b >>> 8);
    t1[n] = b;
    t2[n] = c;
    t3[n] = (t0[c & 0xff] as number) ^ (c >>> 8);
  }
  crcTables = tables;
  return tables;
}

/** Carries a CRC-32 on over `bytes`. Start with 0xffffffff; the checksum is the result, inverted. */
function crcUpdate(state: number, bytes: Uint8Array): number {
  const [t0, t1, t2, t3] = crcTable() as [Uint32Array, Uint32Array, Uint32Array, Uint32Array];
  let c = state;
  let i = 0;
  for (const end = bytes.length - 3; i < end; i += 4) {
    c ^=
      (bytes[i] as number) |
      ((bytes[i + 1] as number) << 8) |
      ((bytes[i + 2] as number) << 16) |
      ((bytes[i + 3] as number) << 24);
    c =
      (t3[c & 0xff] as number) ^
      (t2[(c >>> 8) & 0xff] as number) ^
      (t1[(c >>> 16) & 0xff] as number) ^
      (t0[c >>> 24] as number);
  }
  for (; i < bytes.length; i++) c = (t0[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return c;
}

const CRC_START = 0xffffffff;

/**
 * Does the unpacked data have the checksum the index states? A stated checksum of zero is taken
 * as "not filled in" (some tools that write archives on the fly leave it so) and passes.
 */
function crcMatches(state: number, stated: number): boolean {
  return stated === 0 || (state ^ 0xffffffff) >>> 0 === stated;
}

/**
 * Inflates a whole member. The size from the directory lets fflate write straight into a buffer of
 * the right size instead of guessing, growing and copying. Returns undefined for a member that
 * turns out to be far larger than declared (see MAX_UNDECLARED_SIZE); throws for damaged data.
 */
function inflateWhole(data: Uint8Array, declaredSize: number): Uint8Array | undefined {
  // Deflate cannot expand data more than about 1032-fold; a bigger claim is a damaged directory
  // and not something to allocate memory for.
  if (declaredSize <= data.length * 1040 + 64) {
    try {
      // fflate silently stops writing when `out` is full. One spare byte tells "exactly as
      // declared" from "longer than declared", in which case the size was wrong: start over.
      const out = inflateSync(data, { out: new Uint8Array(declaredSize + 1) });
      if (out.length <= declaredSize) return out;
    } catch {
      // Fall through: either the data is damaged (the retry fails too, and reports it) or the
      // declared size was too small for fflate's bookkeeping.
    }
  }
  // The size in the index was wrong, so there is no telling how much is coming: unpack in pieces
  // and stop when it gets out of hand, instead of letting the output grow until memory runs out.
  return inflateUpTo(data, Math.max(declaredSize, MAX_UNDECLARED_SIZE));
}

/** Inflates `data` whole, or returns undefined as soon as the output grows beyond `limit` bytes. */
function inflateUpTo(data: Uint8Array, limit: number): Uint8Array | undefined {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inflater = new Inflate((chunk) => {
    total += chunk.length;
    chunks.push(chunk);
  });
  for (let at = 0; at < data.length; at += INFLATE_FEED_SIZE) {
    const isLast = at + INFLATE_FEED_SIZE >= data.length;
    inflater.push(data.subarray(at, at + INFLATE_FEED_SIZE), isLast);
    if (total > limit) return undefined;
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

class BlobZipArchive implements ZipArchive {
  readonly entries: readonly ZipEntry[];
  private readonly blob: Blob;
  private readonly members: Map<ZipEntry, Member>;

  constructor(blob: Blob, members: Member[]) {
    this.blob = blob;
    this.members = new Map(members.map((m) => [m.entry, m]));
    this.entries = members.map((m) => m.entry);
  }

  async read(entry: ZipEntry): Promise<Uint8Array> {
    const member = this.readableMember(entry);
    const { name, compressedSize, uncompressedSize } = member.entry;
    if (member.entry.isDirectory) return new Uint8Array(0);

    // Small members (nearly all of them) are fetched together with their header in one read, and
    // then it is checked where the data really starts. Large ones get a read of their own, so
    // that the data arrives in a buffer of exactly its size.
    const start = member.headerOffset;
    const together = compressedSize <= SINGLE_READ_MAX ? compressedSize : 0;
    const fetched = await readRange(
      this.blob,
      start,
      start + member.headerSizeGuess + LOCAL_HEADER_SLACK + together,
    );
    const dataStart = localDataStart(fetched, name);
    // The size comes from the index, and a damaged index can claim anything. Asking the blob for
    // more than it has would not fail: it would quietly return everything up to the end of the
    // file, which for a member near the start of a multi-gigabyte archive is all of it, in memory.
    if (start + dataStart + compressedSize > this.blob.size) throw new ZipError(cutOff(name));
    let data: Uint8Array;
    if (together > 0 && dataStart + compressedSize <= fetched.length) {
      data = fetched.subarray(dataStart, dataStart + compressedSize);
      // Stored data is returned as it is: copy it out, so that the result neither keeps the
      // header and slack alive nor is a view starting in the middle of its buffer.
      if (member.method === METHOD_STORED) data = data.slice();
    } else {
      data = await readRange(this.blob, start + dataStart, start + dataStart + compressedSize);
    }
    if (data.length !== compressedSize) throw new ZipError(cutOff(name));

    if (member.method === METHOD_STORED) {
      if (!crcMatches(crcUpdate(CRC_START, data), member.crc)) throw new ZipError(altered(name));
      return data;
    }
    let unpacked: Uint8Array | undefined;
    try {
      unpacked = inflateWhole(data, uncompressedSize);
    } catch {
      throw new ZipError(damaged(name));
    }
    if (!unpacked) {
      throw new ZipError(
        `${quoted(name)} unpacks to far more than the ZIP index says (damaged or unsafe archive)`,
      );
    }
    if (!crcMatches(crcUpdate(CRC_START, unpacked), member.crc)) throw new ZipError(altered(name));
    return unpacked;
  }

  async stream(entry: ZipEntry, onChunk: (chunk: Uint8Array) => void | boolean): Promise<void> {
    const member = this.readableMember(entry);
    const { name, compressedSize } = member.entry;
    if (member.entry.isDirectory || compressedSize === 0) return;

    const header = await readRange(
      this.blob,
      member.headerOffset,
      member.headerOffset + LOCAL_HEADER_SIZE,
    );
    const dataStart = member.headerOffset + localDataStart(header, name);
    const dataEnd = dataStart + compressedSize;
    // Checked before the first chunk goes out (see read() for how the size can be wrong):
    // otherwise the consumer would be fed megabytes of the members that follow, as if they were
    // this one, and only learn at the end of the file that none of it was to be trusted.
    if (dataEnd > this.blob.size) throw new ZipError(cutOff(name));

    let stopped = false;
    // The checksum is carried along and compared once the whole member has gone past. By then the
    // consumer has seen the data, which cannot be helped without holding the member whole; what
    // it gets is the certainty, at the end, that what it saw was or was not what was written.
    let crc = CRC_START;
    // An exception from the consumer must reach the caller as it is, not dressed up as "damaged
    // archive" by the error handling around the inflater it travels through.
    let consumerFailed = false;
    let consumerError: unknown;
    const emit = (chunk: Uint8Array): void => {
      if (!stopped) crc = crcUpdate(crc, chunk);
      // Portioned, so that no consumer is ever handed more than STREAM_CHUNK_MAX at once: a piece
      // of extremely repetitive data can inflate to tens of megabytes.
      for (let at = 0; at < chunk.length && !stopped; at += STREAM_CHUNK_MAX) {
        try {
          if (onChunk(chunk.subarray(at, at + STREAM_CHUNK_MAX)) === false) stopped = true;
        } catch (err) {
          stopped = true;
          consumerFailed = true;
          consumerError = err;
        }
      }
    };

    const inflater = member.method === METHOD_DEFLATE ? new Inflate() : undefined;
    if (inflater) inflater.ondata = (chunk) => emit(chunk);

    // Start with small reads and grow: a caller that only wants the first bytes (to recognise the
    // format, say) should not pay for 4 MiB, while a full scan soon runs at full stride.
    let readSize = STREAM_READ_MIN;
    for (let pos = dataStart; pos < dataEnd && !stopped;) {
      const sliceEnd = Math.min(dataEnd, pos + readSize);
      const slice = await readRange(this.blob, pos, sliceEnd);
      if (slice.length !== sliceEnd - pos) throw new ZipError(cutOff(name));
      pos = sliceEnd;
      readSize = Math.min(readSize * 4, STREAM_READ_MAX);

      if (!inflater) {
        emit(slice);
        continue;
      }
      for (let at = 0; at < slice.length && !stopped; at += INFLATE_FEED_SIZE) {
        const isLast = pos === dataEnd && at + INFLATE_FEED_SIZE >= slice.length;
        try {
          inflater.push(slice.subarray(at, at + INFLATE_FEED_SIZE), isLast);
        } catch {
          throw new ZipError(damaged(name));
        }
      }
    }
    if (consumerFailed) throw consumerError;
    // A consumer that stopped early has not seen the whole member, so there is nothing to compare.
    if (!stopped && !crcMatches(crc, member.crc)) throw new ZipError(altered(name));
  }

  /** Finds our record for an entry and refuses members we have no way of decoding. */
  private readableMember(entry: ZipEntry): Member {
    const member =
      this.members.get(entry) ??
      // Not one of our objects (a copy that went through postMessage, perhaps): match by content.
      [...this.members.values()].find(
        (m) =>
          m.entry.name === entry.name &&
          m.entry.compressedSize === entry.compressedSize &&
          m.entry.uncompressedSize === entry.uncompressedSize,
      );
    if (!member) throw new ZipError(`${quoted(String(entry.name))} is not in this ZIP archive`);
    const name = member.entry.name;
    if (member.encrypted) {
      throw new ZipError(`${quoted(name)} is password-protected and cannot be read`);
    }
    if (member.method !== METHOD_STORED && member.method !== METHOD_DEFLATE) {
      const method = METHOD_NAMES[member.method] ?? `method ${member.method}`;
      throw new ZipError(
        `${quoted(name)} is compressed with ${method}, which is not supported. ` +
          'Re-create the ZIP with standard (Deflate) compression.',
      );
    }
    return member;
  }
}

/** The longest member name quoted in full in a message. */
const MAX_QUOTED_NAME = 80;

/**
 * A member name as it is quoted in messages for the user. Names are taken from the archive as they
 * are, and a damaged or hostile archive can hold names of 65 535 characters or names full of
 * control characters (a NUL, line breaks); neither belongs in a one-line explanation. Long names
 * keep their end, because that is where the file name is.
 */
function quoted(name: string): string {
  let shown = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '\ufffd');
  if (shown.length > MAX_QUOTED_NAME) {
    shown = shown.slice(-(MAX_QUOTED_NAME - 1));
    // Do not begin with the second half of a character that needs two UTF-16 units (an emoji).
    const first = shown.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) shown = shown.slice(1);
    shown = `…${shown}`;
  }
  return `"${shown}"`;
}

function cutOff(name: string): string {
  return `${quoted(name)} is cut off: the ZIP archive is incomplete`;
}

function damaged(name: string): string {
  return `${quoted(name)} is damaged and could not be unpacked`;
}

function altered(name: string): string {
  return `${quoted(name)} is damaged: its contents do not match the checksum in the ZIP archive`;
}

/**
 * Given the bytes at a member's local header, returns how far behind the header's start the
 * member's data begins. The name and extra-field lengths must come from the local header itself:
 * they regularly differ from the copies in the central directory. (Sizes, on the other hand, are
 * taken from the directory, because writers that stream their output leave them zero here and put
 * them in a "data descriptor" after the data.)
 */
function localDataStart(header: Uint8Array, name: string): number {
  if (header.length < LOCAL_HEADER_SIZE) throw new ZipError(cutOff(name));
  const view = viewOf(header);
  if (view.getUint32(0, true) !== SIG_LOCAL_HEADER) {
    throw new ZipError(
      `${quoted(name)} could not be found where the ZIP index says it is (damaged archive)`,
    );
  }
  return LOCAL_HEADER_SIZE + view.getUint16(26, true) + view.getUint16(28, true);
}

/**
 * Open a ZIP archive for random access (see `ZipArchive`). Supports stored and deflated members,
 * ZIP64 (archives or members over 4 GB, more than 65 535 members), data descriptors, UTF-8 and
 * CP437 names, and archives with a leading/trailing junk prefix or comment.
 * Rejects (throws an Error with a readable message) only when the blob is not a ZIP at all or its
 * directory is unreadable; encrypted or exotic-compression members throw when read, not on open.
 */
export async function openZip(blob: Blob): Promise<ZipArchive> {
  const size = blob.size;
  if (size < EOCD_SIZE) throw new ZipError(NOT_A_ZIP);

  // The end record lies within the last 22 + 65 535 bytes; the 20 more are for the ZIP64 locator
  // that sits directly in front of it when there is one.
  const tailStart = Math.max(0, size - (EOCD_SIZE + MAX_COMMENT_SIZE + ZIP64_LOCATOR_SIZE));
  const tail = await readRange(blob, tailStart, size);
  const eocdIndex = findEocd(tail);
  if (eocdIndex < 0) throw new ZipError(NOT_A_ZIP);
  const tailView = viewOf(tail);

  let entryCount = tailView.getUint16(eocdIndex + 10, true);
  let directorySize = tailView.getUint32(eocdIndex + 12, true);
  let directoryOffset = tailView.getUint32(eocdIndex + 16, true);
  /** Where the directory really ends: right in front of whichever end record follows it. */
  let directoryEnd = tailStart + eocdIndex;

  // ZIP64: when a value does not fit the classic end record, a larger record precedes it, found
  // through a fixed-size "locator" between the two.
  const locatorIndex = eocdIndex - ZIP64_LOCATOR_SIZE;
  if (locatorIndex >= 0 && tailView.getUint32(locatorIndex, true) === SIG_ZIP64_LOCATOR) {
    const locatorPosition = tailStart + locatorIndex;
    const zip64 = await readZip64End(blob, [
      readUint64(tailView, locatorIndex + 8),
      // If the stated position is off (see `shift` below), the record is normally still the
      // last thing before the locator.
      locatorPosition - ZIP64_EOCD_SIZE,
    ]);
    if (zip64) {
      if (entryCount === U16_MAX) entryCount = zip64.entryCount;
      if (directorySize === U32_MAX) directorySize = zip64.directorySize;
      if (directoryOffset === U32_MAX) directoryOffset = zip64.directoryOffset;
      directoryEnd = zip64.position;
    }
  }

  if (directorySize > directoryEnd) throw new ZipError(DAMAGED_INDEX);
  if (directorySize > MAX_DIRECTORY_SIZE) throw new ZipError(INDEX_TOO_LARGE);
  if (directorySize < CENTRAL_HEADER_SIZE) {
    // No room for even one record: an empty archive (or one that claims members it does not list).
    if (entryCount > 0) throw new ZipError(DAMAGED_INDEX);
    return new BlobZipArchive(blob, []);
  }

  // All offsets in a ZIP count from the start of the archive. When something has been glued in
  // front without rewriting them (a self-extractor program, a download wrapper) every offset is
  // too small by the size of that prefix. The directory must end where the end record begins, so
  // if it is not at its stated offset, look where it has to be and shift all offsets accordingly.
  const startsWithRecord = (bytes: Uint8Array): boolean =>
    bytes.length >= CENTRAL_HEADER_SIZE && viewOf(bytes).getUint32(0, true) === SIG_CENTRAL_HEADER;
  const expectedStart = directoryEnd - directorySize;
  let shift = 0;
  let directory = await readRange(blob, directoryOffset, directoryOffset + directorySize);
  if (!startsWithRecord(directory)) {
    if (expectedStart === directoryOffset) throw new ZipError(DAMAGED_INDEX);
    directory = await readRange(blob, expectedStart, directoryEnd);
    if (!startsWithRecord(directory)) throw new ZipError(DAMAGED_INDEX);
    shift = expectedStart - directoryOffset;
  }

  return new BlobZipArchive(blob, parseDirectory(directory, shift));
}
