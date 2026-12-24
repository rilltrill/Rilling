import { deflateSync, strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { cost } from '../../__tests__/cost';
import type { ZipArchive, ZipEntry } from '../types';
import { ZipError, openZip } from '../zip';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

// Members of up to 64 MB are built, packed and read here: on a busy machine a test may take
// many times longer than usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function blobOf(...parts: Uint8Array[]): Blob {
  return new Blob(parts.map((p) => p.slice()));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function entryNamed(zip: ZipArchive, name: string): ZipEntry {
  const entry = zip.entries.find((e) => e.name === name);
  if (!entry)
    throw new Error(
      `test bug: no entry "${name}" in [${zip.entries.map((e) => e.name).join(', ')}]`,
    );
  return entry;
}

async function streamAll(zip: ZipArchive, entry: ZipEntry): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  await zip.stream(entry, (chunk) => {
    chunks.push(chunk);
  });
  return chunks;
}

/** Deterministic bytes that deflate to roughly half their size (16 different values). */
function compressibleBytes(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = 0x41 + (state >>> 28);
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.compare(a, b) === 0;
}

/** A Blob that records how it is read, to prove that only the needed ranges are touched. */
class CountingBlob extends Blob {
  reads = 0;
  bytesRequested = 0;

  override slice(start?: number, end?: number, contentType?: string): Blob {
    this.reads += 1;
    this.bytesRequested += Math.max(0, Math.min(end ?? this.size, this.size) - (start ?? 0));
    return super.slice(start, end, contentType);
  }

  reset(): void {
    this.reads = 0;
    this.bytesRequested = 0;
  }
}

// A hand-rolled ZIP writer for the edge cases fflate's own writer never produces. -------------

class ByteWriter {
  private parts: number[] = [];
  get length(): number {
    return this.parts.length;
  }
  u16(v: number): this {
    this.parts.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }
  u32(v: number): this {
    this.parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  u64(v: number, high = 0): this {
    return this.u32(v % 2 ** 32).u32(high || Math.floor(v / 2 ** 32));
  }
  bytes(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.parts.push(b[i] as number);
    return this;
  }
  done(): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(this.parts);
  }
}

interface RawMember {
  /** A string is written as UTF-8; pass bytes for names in other encodings. */
  name: string | Uint8Array;
  data: Uint8Array;
  /** 0 = stored (default), 8 = deflate; anything else is written as-is with the raw data. */
  method?: number;
  flags?: number;
  /** Streamed-writer style: sizes zero in the local header, real ones in a descriptor after the data. */
  dataDescriptor?: boolean;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
  /** Put 0xFFFFFFFF in the 32-bit size/offset fields and the real values in a ZIP64 extra block. */
  zip64?: boolean;
  /** High 32 bits to write for the ZIP64 uncompressed size (to fake absurd values). */
  zip64SizeHigh?: number;
  externalAttributes?: number;
  /** Lie about the uncompressed size in the central directory. */
  declaredSize?: number;
  /** Corrupt the local header signature. */
  breakLocalHeader?: boolean;
  /** Replace the compressed bytes (to plant damaged data). */
  payload?: Uint8Array;
  /** The CRC-32 the index states (default 0: "not filled in", which the reader lets pass). */
  crc?: number;
}

interface RawZipOptions {
  comment?: Uint8Array;
  /** Write a ZIP64 end record + locator and all-ones in the classic end record. */
  zip64End?: boolean;
  /** How the classic end record's entry count should read (default: the real count). */
  entryCount?: number;
}

function buildZip(members: RawMember[], opts: RawZipOptions = {}): Uint8Array<ArrayBuffer> {
  const out = new ByteWriter();
  const central = new ByteWriter();
  for (const m of members) {
    const name = typeof m.name === 'string' ? strToU8(m.name) : m.name;
    const method = m.method ?? 0;
    const payload = m.payload ?? (method === 8 ? deflateSync(m.data) : m.data);
    const flags = (m.flags ?? 0) | (m.dataDescriptor ? 0x08 : 0);
    const localExtra = m.localExtra ?? new Uint8Array(0);
    const offset = out.length;
    const uncompressedSize = m.declaredSize ?? m.data.length;

    out
      .u32(m.breakLocalHeader ? 0x0badf00d : 0x04034b50)
      .u16(20)
      .u16(flags)
      .u16(method)
      .u16(0)
      .u16(0x21)
      .u32(0) // crc-32: the reader goes by the copy in the directory
      .u32(m.dataDescriptor ? 0 : payload.length)
      .u32(m.dataDescriptor ? 0 : m.data.length)
      .u16(name.length)
      .u16(localExtra.length)
      .bytes(name)
      .bytes(localExtra)
      .bytes(payload);
    if (m.dataDescriptor) out.u32(0x08074b50).u32(0).u32(payload.length).u32(m.data.length);

    const zip64Extra = m.zip64
      ? new ByteWriter()
          .u16(0x0001)
          .u16(24)
          .u64(uncompressedSize, m.zip64SizeHigh)
          .u64(payload.length)
          .u64(offset)
          .done()
      : new Uint8Array(0);
    const centralExtra = concat(m.centralExtra ?? new Uint8Array(0), zip64Extra);
    central
      .u32(0x02014b50)
      .u16(20)
      .u16(20)
      .u16(flags)
      .u16(method)
      .u16(0)
      .u16(0x21)
      .u32(m.crc ?? 0)
      .u32(m.zip64 ? 0xffffffff : payload.length)
      .u32(m.zip64 ? 0xffffffff : uncompressedSize)
      .u16(name.length)
      .u16(centralExtra.length)
      .u16(0) // comment length
      .u16(0) // disk number
      .u16(0) // internal attributes
      .u32(m.externalAttributes ?? 0)
      .u32(m.zip64 ? 0xffffffff : offset)
      .bytes(name)
      .bytes(centralExtra);
  }

  const directoryOffset = out.length;
  const directory = central.done();
  out.bytes(directory);
  if (opts.zip64End) {
    const recordOffset = out.length;
    out
      .u32(0x06064b50)
      .u64(44) // size of the rest of this record
      .u16(45)
      .u16(45)
      .u32(0)
      .u32(0)
      .u64(members.length)
      .u64(members.length)
      .u64(directory.length)
      .u64(directoryOffset);
    out.u32(0x07064b50).u32(0).u64(recordOffset).u32(1);
  }
  const comment = opts.comment ?? new Uint8Array(0);
  out
    .u32(0x06054b50)
    .u16(0)
    .u16(0)
    .u16(opts.zip64End ? 0xffff : (opts.entryCount ?? members.length))
    .u16(opts.zip64End ? 0xffff : (opts.entryCount ?? members.length))
    .u32(opts.zip64End ? 0xffffffff : directory.length)
    .u32(opts.zip64End ? 0xffffffff : directoryOffset)
    .u16(comment.length)
    .bytes(comment);
  return out.done();
}

const HELLO = strToU8('hello, territory');
const LOREM = strToU8('The quick brown fox jumps over the lazy dog. '.repeat(400));

// ---------------------------------------------------------------------------------------------

describe('openZip on archives written by fflate', () => {
  const stored = strToU8('stored as is');
  const cyrillic = strToU8('<gpx/>');
  const archive = zipSync(
    {
      'hello.txt': [stored, { level: 0 }],
      'dir/nested/deep.txt': [LOREM, { level: 6 }],
      'ünïcødé/файл.gpx': [cyrillic, { level: 9, comment: 'a per-member comment' }],
      'empty.bin': new Uint8Array(0),
    },
    { mtime: new Date('2026-01-02T03:04:05Z') },
  );

  it('lists members in archive order with their sizes', async () => {
    const zip = await openZip(blobOf(archive));
    expect(zip.entries.map((e) => e.name)).toEqual([
      'hello.txt',
      'dir/nested/deep.txt',
      'ünïcødé/файл.gpx',
      'empty.bin',
    ]);
    expect(zip.entries.every((e) => !e.isDirectory)).toBe(true);
    const hello = entryNamed(zip, 'hello.txt');
    expect(hello.uncompressedSize).toBe(stored.length);
    expect(hello.compressedSize).toBe(stored.length);
    const deep = entryNamed(zip, 'dir/nested/deep.txt');
    expect(deep.uncompressedSize).toBe(LOREM.length);
    expect(deep.compressedSize).toBeLessThan(LOREM.length / 10);
    expect(entryNamed(zip, 'empty.bin').uncompressedSize).toBe(0);
  });

  it('reads stored, deflated and empty members', async () => {
    const zip = await openZip(blobOf(archive));
    expect(text(await zip.read(entryNamed(zip, 'hello.txt')))).toBe('stored as is');
    expect(sameBytes(await zip.read(entryNamed(zip, 'dir/nested/deep.txt')), LOREM)).toBe(true);
    expect(text(await zip.read(entryNamed(zip, 'ünïcødé/файл.gpx')))).toBe('<gpx/>');
    expect(await zip.read(entryNamed(zip, 'empty.bin'))).toHaveLength(0);
    // Reading is repeatable and order-independent.
    expect(text(await zip.read(entryNamed(zip, 'hello.txt')))).toBe('stored as is');
  });

  it('streams the same bytes that read() returns', async () => {
    const zip = await openZip(blobOf(archive));
    for (const entry of zip.entries) {
      const chunks = await streamAll(zip, entry);
      expect(chunks.every((c) => c.length > 0)).toBe(true);
      expect(sameBytes(concat(...chunks), await zip.read(entry))).toBe(true);
    }
  });

  it('copes with an archive comment, including one that looks like an end record', async () => {
    const withComment = (comment: Uint8Array): Uint8Array => {
      const out = concat(archive, comment);
      // The comment length is the last field of the end record, which ends fflate's output.
      new DataView(out.buffer).setUint16(archive.length - 2, comment.length, true);
      return out;
    };
    const plain = await openZip(blobOf(withComment(strToU8('Exported by a test, 2026.'))));
    expect(plain.entries).toHaveLength(4);
    expect(text(await plain.read(entryNamed(plain, 'hello.txt')))).toBe('stored as is');

    // A fake, empty end record inside the comment must not win over the real one.
    const fake = new ByteWriter().u32(0x06054b50).bytes(new Uint8Array(18)).done();
    const tricky = await openZip(blobOf(withComment(concat(fake, strToU8(' trailing words')))));
    expect(tricky.entries).toHaveLength(4);

    const longest = await openZip(blobOf(withComment(new Uint8Array(0xffff).fill(0x20))));
    expect(longest.entries).toHaveLength(4);
  });

  it('copes with junk after the end of the archive', async () => {
    const zip = await openZip(blobOf(archive, compressibleBytes(5000)));
    expect(zip.entries).toHaveLength(4);
    expect(sameBytes(await zip.read(entryNamed(zip, 'dir/nested/deep.txt')), LOREM)).toBe(true);
  });

  it('lists more than 65 535 members even when the 16-bit count has wrapped', async () => {
    const files: Record<string, Uint8Array> = {};
    const count = 65_600;
    for (let i = 0; i < count; i++) files[`f/${i}`] = Uint8Array.of(i & 0xff);
    const many = zipSync(files, { level: 0 });
    // fflate writes the count modulo 65 536 (no ZIP64), which is the situation under test.
    expect(new DataView(many.buffer).getUint16(many.length - 12, true)).toBe(count - 65_536);
    const zip = await openZip(blobOf(many));
    expect(zip.entries).toHaveLength(count);
    const last = zip.entries[count - 1]!;
    expect(last.name).toBe(`f/${count - 1}`);
    expect(await zip.read(last)).toEqual(Uint8Array.of((count - 1) & 0xff));
  });

  it('reads each small member with a single ranged read', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 200; i++)
      files[`activities/${i}.gpx`] = strToU8(`<gpx><!-- ${i} --></gpx>`);
    const blob = new CountingBlob([zipSync(files)]);
    const zip = await openZip(blob);
    expect(blob.reads).toBeLessThanOrEqual(2); // the end of the file, and the directory if separate
    blob.reset();
    for (const [i, entry] of zip.entries.entries()) {
      expect(text(await zip.read(entry))).toBe(`<gpx><!-- ${i} --></gpx>`);
    }
    expect(blob.reads).toBe(200);
    expect(blob.bytesRequested).toBeLessThan(200 * 400);
  });
});

describe('stream() on a large member', () => {
  const SIZE = 20 * 1024 * 1024;
  const big = compressibleBytes(SIZE, 7);
  const archive = zipSync({
    'small.txt': HELLO,
    'export.xml': [big, { level: 1 }],
    'after.txt': HELLO,
  });

  it('delivers 20 MB in many modest chunks', async () => {
    const zip = await openZip(blobOf(archive));
    const entry = entryNamed(zip, 'export.xml');
    expect(entry.uncompressedSize).toBe(SIZE);
    expect(entry.compressedSize).toBeGreaterThan(4 * 1024 * 1024); // needs several reads

    const out = new Uint8Array(SIZE);
    let received = 0;
    let chunks = 0;
    let largest = 0;
    await zip.stream(entry, (chunk) => {
      out.set(chunk, received);
      received += chunk.length;
      chunks += 1;
      largest = Math.max(largest, chunk.length);
    });
    expect(received).toBe(SIZE);
    expect(sameBytes(out, big)).toBe(true);
    expect(chunks).toBeGreaterThan(50);
    expect(largest).toBeLessThan(1024 * 1024);
    // The member after the big one is still found.
    expect(text(await zip.read(entryNamed(zip, 'after.txt')))).toBe('hello, territory');
  });

  it('stops reading as soon as onChunk returns false', async () => {
    const blob = new CountingBlob([archive]);
    const zip = await openZip(blob);
    const entry = entryNamed(zip, 'export.xml');
    blob.reset();

    let calls = 0;
    let first: Uint8Array | undefined;
    await zip.stream(entry, (chunk) => {
      calls += 1;
      first ??= chunk;
      return false;
    });
    expect(calls).toBe(1);
    expect(first).toBeDefined();
    expect(sameBytes(first!, big.subarray(0, first!.length))).toBe(true);
    // The local header and one small slice, nowhere near the megabytes of the member.
    expect(blob.bytesRequested).toBeLessThan(100 * 1024);

    // Stopping later works too, and returning undefined or true means "go on".
    let seen = 0;
    await zip.stream(entry, (chunk) => {
      seen += chunk.length;
      return seen < 3 * 1024 * 1024 ? undefined : false;
    });
    expect(seen).toBeGreaterThanOrEqual(3 * 1024 * 1024);
    expect(seen).toBeLessThan(4 * 1024 * 1024);
  });

  it('streams a stored member in slices that start small and never exceed 4 MiB', async () => {
    const data = compressibleBytes(7 * 1024 * 1024, 3);
    const blob = new CountingBlob([zipSync({ 'raw.bin': [data, { level: 0 }] })]);
    const zip = await openZip(blob);
    const entry = entryNamed(zip, 'raw.bin');
    const chunks = await streamAll(zip, entry);
    expect(sameBytes(concat(...chunks), data)).toBe(true);
    expect(chunks[0]!.length).toBe(64 * 1024);
    expect(Math.max(...chunks.map((c) => c.length))).toBe(4 * 1024 * 1024);

    blob.reset();
    await zip.stream(entry, () => false);
    expect(blob.bytesRequested).toBeLessThan(100 * 1024);

    // read() fetches a member this large separately from its header, into a buffer of its own.
    blob.reset();
    const whole = await zip.read(entry);
    expect(sameBytes(whole, data)).toBe(true);
    expect(whole.buffer.byteLength).toBe(data.length);
    expect(blob.reads).toBe(2);
    expect(blob.bytesRequested).toBeLessThan(data.length + 1024);
  });

  it('never hands over more than 4 MiB at once, however well the data compresses', async () => {
    // 48 MB of one repeated line shrinks about a thousandfold: one 64 KiB piece of it inflates
    // to far more than a consumer should have to take in one go.
    const line = strToU8('<Record type="HKQuantityTypeIdentifierHeartRate" value="60"/>\n');
    const repetitive = new Uint8Array(48 * 1024 * 1024);
    for (let at = 0; at < repetitive.length; at += line.length) {
      repetitive.set(line.subarray(0, Math.min(line.length, repetitive.length - at)), at);
    }
    const packed = zipSync({ 'export.xml': [repetitive, { level: 1 }] });
    expect(packed.length).toBeLessThan(repetitive.length / 100);
    const zip = await openZip(blobOf(packed));
    const sizes: number[] = [];
    let ok = true;
    let received = 0;
    await zip.stream(zip.entries[0]!, (chunk) => {
      ok &&= sameBytes(chunk, repetitive.subarray(received, received + chunk.length));
      received += chunk.length;
      sizes.push(chunk.length);
    });
    expect(received).toBe(repetitive.length);
    expect(ok).toBe(true);
    expect(Math.max(...sizes)).toBe(4 * 1024 * 1024);

    // Early stop takes effect between the portions of one inflated piece as well.
    let calls = 0;
    await zip.stream(zip.entries[0]!, () => (calls += 1) < 2);
    expect(calls).toBe(2);
  });

  it('passes an exception from onChunk through unchanged', async () => {
    const zip = await openZip(blobOf(archive));
    const boom = new Error('consumer failed');
    let calls = 0;
    await expect(
      zip.stream(entryNamed(zip, 'export.xml'), () => {
        calls += 1;
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(calls).toBe(1);
    await expect(
      zip.stream(entryNamed(zip, 'small.txt'), () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });
});

describe('openZip on hand-built edge cases', () => {
  it('reads a minimal hand-built archive (sanity check of the test writer)', async () => {
    const zip = await openZip(
      blobOf(
        buildZip([
          { name: 'a.txt', data: HELLO },
          { name: 'b/c.txt', data: LOREM, method: 8 },
        ]),
      ),
    );
    expect(zip.entries.map((e) => e.name)).toEqual(['a.txt', 'b/c.txt']);
    expect(text(await zip.read(zip.entries[0]!))).toBe('hello, territory');
    expect(sameBytes(await zip.read(zip.entries[1]!), LOREM)).toBe(true);
  });

  it('opens an archive with nothing in it', async () => {
    const zip = await openZip(blobOf(buildZip([])));
    expect(zip.entries).toEqual([]);
  });

  it('finds members behind a prefix that the offsets do not account for', async () => {
    const archive = buildZip([
      { name: 'a.txt', data: HELLO },
      { name: 'b.txt', data: LOREM, method: 8 },
    ]);
    // Like a self-extractor: a program glued in front, offsets left as they were.
    const prefix = compressibleBytes(4321, 9);
    const zip = await openZip(blobOf(prefix, archive));
    expect(zip.entries.map((e) => e.name)).toEqual(['a.txt', 'b.txt']);
    expect(text(await zip.read(zip.entries[0]!))).toBe('hello, territory');
    expect(sameBytes(await zip.read(zip.entries[1]!), LOREM)).toBe(true);
    expect(sameBytes(concat(...(await streamAll(zip, zip.entries[1]!))), LOREM)).toBe(true);
  });

  it('reads ZIP64 sizes and offsets from the extra field', async () => {
    const archive = buildZip([
      { name: 'first.txt', data: HELLO },
      // Another extra block in front of the ZIP64 one must be stepped over.
      {
        name: 'big.xml',
        data: LOREM,
        method: 8,
        zip64: true,
        centralExtra: Uint8Array.of(0x55, 0x54, 1, 0, 3),
      },
      { name: 'last.txt', data: HELLO, zip64: true },
    ]);
    const zip = await openZip(blobOf(archive));
    const big = entryNamed(zip, 'big.xml');
    expect(big.uncompressedSize).toBe(LOREM.length);
    expect(big.compressedSize).toBe(deflateSync(LOREM).length);
    expect(sameBytes(await zip.read(big), LOREM)).toBe(true);
    expect(text(await zip.read(entryNamed(zip, 'last.txt')))).toBe('hello, territory');
    expect(sameBytes(concat(...(await streamAll(zip, big))), LOREM)).toBe(true);
  });

  it('follows the ZIP64 end record when the classic one is all ones', async () => {
    const archive = buildZip(
      [
        { name: 'a.txt', data: HELLO },
        { name: 'b.txt', data: LOREM, method: 8, zip64: true },
      ],
      { zip64End: true, comment: strToU8('zip64') },
    );
    const zip = await openZip(blobOf(archive));
    expect(zip.entries.map((e) => e.name)).toEqual(['a.txt', 'b.txt']);
    expect(sameBytes(await zip.read(zip.entries[1]!), LOREM)).toBe(true);

    // The same archive behind a prefix: the locator's offset is then wrong as well.
    const shifted = await openZip(blobOf(compressibleBytes(999), archive));
    expect(shifted.entries.map((e) => e.name)).toEqual(['a.txt', 'b.txt']);
    expect(text(await shifted.read(shifted.entries[0]!))).toBe('hello, territory');
    expect(sameBytes(await shifted.read(shifted.entries[1]!), LOREM)).toBe(true);
  });

  it('rejects 64-bit values no file could have', async () => {
    const archive = buildZip([
      { name: 'a.txt', data: HELLO, zip64: true, zip64SizeHigh: 0xffffffff },
    ]);
    await expect(openZip(blobOf(archive))).rejects.toThrow(ZipError);
    await expect(openZip(blobOf(archive))).rejects.toThrow(/damaged/);
  });

  it('takes sizes from the directory when the local header defers to a data descriptor', async () => {
    const archive = buildZip([
      { name: 'streamed.txt', data: LOREM, method: 8, dataDescriptor: true },
      { name: 'stored.txt', data: HELLO, dataDescriptor: true },
      { name: 'plain.txt', data: HELLO },
    ]);
    const zip = await openZip(blobOf(archive));
    expect(entryNamed(zip, 'streamed.txt').uncompressedSize).toBe(LOREM.length);
    expect(sameBytes(await zip.read(entryNamed(zip, 'streamed.txt')), LOREM)).toBe(true);
    expect(text(await zip.read(entryNamed(zip, 'stored.txt')))).toBe('hello, territory');
    expect(text(await zip.read(entryNamed(zip, 'plain.txt')))).toBe('hello, territory');
    expect(text(concat(...(await streamAll(zip, entryNamed(zip, 'stored.txt')))))).toBe(
      'hello, territory',
    );
  });

  it('uses the local header for the name and extra lengths, which may differ from the directory', async () => {
    const shortExtra = Uint8Array.of(0x55, 0x54, 5, 0, 1, 2, 3, 4, 5); // an "extended timestamp" block
    const longExtra = new Uint8Array(700).fill(0); // longer than any slack the reader allows for
    const archive = buildZip([
      { name: 'short.txt', data: HELLO, localExtra: shortExtra },
      { name: 'long.txt', data: LOREM, method: 8, localExtra: longExtra },
      { name: 'central-only.txt', data: HELLO, centralExtra: new Uint8Array(40) },
      { name: 'long-stored.txt', data: HELLO, localExtra: longExtra },
    ]);
    const blob = new CountingBlob([archive]);
    const zip = await openZip(blob);
    expect(text(await zip.read(entryNamed(zip, 'short.txt')))).toBe('hello, territory');
    expect(text(await zip.read(entryNamed(zip, 'central-only.txt')))).toBe('hello, territory');
    blob.reset();
    expect(sameBytes(await zip.read(entryNamed(zip, 'long.txt')), LOREM)).toBe(true);
    expect(blob.reads).toBe(2); // the optimistic read fell short, so the data was fetched again
    expect(text(await zip.read(entryNamed(zip, 'long-stored.txt')))).toBe('hello, territory');
    expect(sameBytes(concat(...(await streamAll(zip, entryNamed(zip, 'long.txt')))), LOREM)).toBe(
      true,
    );
  });

  it('returns exactly the member, in a buffer of its own, for stored data', async () => {
    const zip = await openZip(
      blobOf(
        buildZip([
          { name: 'a.txt', data: HELLO },
          { name: 'b.txt', data: LOREM },
        ]),
      ),
    );
    const bytes = await zip.read(zip.entries[0]!);
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(HELLO.length);
  });

  describe('names', () => {
    it('decodes UTF-8 names whether or not the flag is set', async () => {
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: 'für/Ünïcode ✓.gpx', data: HELLO }, // no flag, as macOS writes them
            { name: 'flagged/日本語.gpx', data: HELLO, flags: 0x0800 },
          ]),
        ),
      );
      expect(zip.entries.map((e) => e.name)).toEqual(['für/Ünïcode ✓.gpx', 'flagged/日本語.gpx']);
    });

    it('falls back to code page 437 for names that are not valid UTF-8', async () => {
      const high = Uint8Array.from({ length: 128 }, (_, i) => 0x80 + i);
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: Uint8Array.of(0x66, 0x81, 0x72, 0x2e, 0x74, 0x78, 0x74), data: HELLO }, // f?r.txt
            { name: high, data: HELLO },
          ]),
        ),
      );
      expect(zip.entries[0]!.name).toBe('für.txt');
      const table = zip.entries[1]!.name;
      expect([...table]).toHaveLength(128);
      expect(new Set(table).size).toBe(128);
      expect(table.startsWith('Çüéâäàåç')).toBe(true);
      expect(table[0x9c - 0x80]).toBe('£');
      expect(table[0xb0 - 0x80]).toBe('░');
      expect(table[0xc4 - 0x80]).toBe('─');
      expect(table[0xdb - 0x80]).toBe('█');
      expect(table[0xe1 - 0x80]).toBe('ß');
      expect(table[0xf8 - 0x80]).toBe('°');
      expect(table.endsWith('²■\u00a0')).toBe(true);
      expect(text(await zip.read(zip.entries[0]!))).toBe('hello, territory');
    });

    it('turns backslashes into forward slashes', async () => {
      const zip = await openZip(
        blobOf(buildZip([{ name: 'activities\\2026\\run.gpx', data: HELLO }])),
      );
      expect(zip.entries[0]!.name).toBe('activities/2026/run.gpx');
      expect(text(await zip.read(zip.entries[0]!))).toBe('hello, territory');
    });

    it('marks directory entries', async () => {
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: 'folder/', data: new Uint8Array(0) },
            { name: 'windows\\folder\\', data: new Uint8Array(0) },
            { name: 'dos-attribute-only', data: new Uint8Array(0), externalAttributes: 0x10 },
            { name: 'folder/file.txt', data: HELLO, externalAttributes: 0x20 },
            { name: 'empty-file', data: new Uint8Array(0), externalAttributes: 0x20 },
          ]),
        ),
      );
      expect(zip.entries.map((e) => [e.name, e.isDirectory])).toEqual([
        ['folder/', true],
        ['windows/folder/', true],
        ['dos-attribute-only', true],
        ['folder/file.txt', false],
        ['empty-file', false],
      ]);
      expect(await zip.read(zip.entries[0]!)).toHaveLength(0);
      expect(await streamAll(zip, zip.entries[0]!)).toEqual([]);
    });
  });

  describe('members that cannot be read', () => {
    it('opens the archive but rejects encrypted and exotically compressed members with a clear message', async () => {
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: 'fine.txt', data: HELLO },
            { name: 'secret.gpx', data: HELLO, flags: 0x0001 },
            { name: 'export.xml', data: HELLO, method: 9 },
            { name: 'modern.fit', data: HELLO, method: 93 },
            { name: 'odd.bin', data: HELLO, method: 77 },
          ]),
        ),
      );
      expect(zip.entries).toHaveLength(5);
      expect(text(await zip.read(entryNamed(zip, 'fine.txt')))).toBe('hello, territory');

      const cases: [string, RegExp][] = [
        ['secret.gpx', /"secret\.gpx" is password-protected/],
        ['export.xml', /"export\.xml" is compressed with Deflate64, which is not supported/],
        ['modern.fit', /Zstandard/],
        ['odd.bin', /method 77/],
      ];
      for (const [name, message] of cases) {
        const entry = entryNamed(zip, name);
        await expect(zip.read(entry)).rejects.toThrow(ZipError);
        await expect(zip.read(entry)).rejects.toThrow(message);
        let chunks = 0;
        await expect(zip.stream(entry, () => void (chunks += 1))).rejects.toThrow(message);
        expect(chunks).toBe(0);
      }
    });

    it('reports damaged compressed data', async () => {
      const good = deflateSync(LOREM);
      const bad = good.slice();
      bad.fill(0xff, 10, 60);
      const cut = good.slice(0, good.length - 20);
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: 'garbled.txt', data: LOREM, method: 8, payload: bad },
            { name: 'short.txt', data: LOREM, method: 8, payload: cut },
            { name: 'fine.txt', data: LOREM, method: 8 },
          ]),
        ),
      );
      for (const name of ['garbled.txt', 'short.txt']) {
        const entry = entryNamed(zip, name);
        await expect(zip.read(entry)).rejects.toThrow(
          new RegExp(`"${name.replace('.', '\\.')}" is damaged`),
        );
        await expect(zip.stream(entry, () => undefined)).rejects.toThrow(/is damaged/);
      }
      expect(sameBytes(await zip.read(entryNamed(zip, 'fine.txt')), LOREM)).toBe(true);
    });

    it('reports a member that is not where the directory says', async () => {
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: 'lost.txt', data: HELLO, breakLocalHeader: true },
            { name: 'fine.txt', data: HELLO },
          ]),
        ),
      );
      await expect(zip.read(entryNamed(zip, 'lost.txt'))).rejects.toThrow(
        /"lost\.txt" could not be found/,
      );
      await expect(zip.stream(entryNamed(zip, 'lost.txt'), () => undefined)).rejects.toThrow(
        ZipError,
      );
      expect(text(await zip.read(entryNamed(zip, 'fine.txt')))).toBe('hello, territory');
    });

    it('does not trust a wrong uncompressed size in the directory', async () => {
      const zip = await openZip(
        blobOf(
          buildZip([
            { name: 'claims-less.txt', data: LOREM, method: 8, declaredSize: 100 },
            { name: 'claims-more.txt', data: LOREM, method: 8, declaredSize: LOREM.length + 5000 },
            { name: 'claims-absurd.txt', data: LOREM, method: 8, declaredSize: 0xfffffff0 },
            { name: 'claims-zero.txt', data: LOREM, method: 8, declaredSize: 0 },
          ]),
        ),
      );
      for (const entry of zip.entries) {
        expect(sameBytes(await zip.read(entry), LOREM), entry.name).toBe(true);
        expect(sameBytes(concat(...(await streamAll(zip, entry))), LOREM), entry.name).toBe(true);
      }
    });

    it('accepts a structurally equal copy of an entry and rejects strangers', async () => {
      const zip = await openZip(blobOf(buildZip([{ name: 'a.txt', data: HELLO }])));
      const copy = structuredClone(zip.entries[0]!);
      expect(text(await zip.read(copy))).toBe('hello, territory');
      const stranger: ZipEntry = {
        name: 'nope.txt',
        compressedSize: 1,
        uncompressedSize: 1,
        isDirectory: false,
      };
      await expect(zip.read(stranger)).rejects.toThrow(/"nope\.txt" is not in this ZIP archive/);
      await expect(zip.stream(stranger, () => undefined)).rejects.toThrow(ZipError);
    });
  });
});

describe('openZip on things that are not (whole) ZIP archives', () => {
  const archive = zipSync({ 'a.txt': HELLO, 'b.txt': [LOREM, { level: 6 }] });

  it('rejects an empty blob and blobs too short to be an archive', async () => {
    await expect(openZip(new Blob([]))).rejects.toThrow(ZipError);
    await expect(openZip(blobOf(strToU8('PK')))).rejects.toThrow(/Not a ZIP archive/);
    await expect(openZip(blobOf(new Uint8Array(21)))).rejects.toThrow(/Not a ZIP archive/);
  });

  it('rejects other content with a readable message', async () => {
    await expect(
      openZip(blobOf(strToU8('<?xml version="1.0"?><gpx></gpx>'.repeat(10)))),
    ).rejects.toThrow(/Not a ZIP archive, or the file is incomplete/);
    await expect(openZip(blobOf(compressibleBytes(200_000)))).rejects.toThrow(ZipError);
    const error: unknown = await openZip(blobOf(new Uint8Array(5000))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('ZipError');
  });

  it('rejects an archive cut off at any point before its end record is complete', async () => {
    for (const keep of [
      archive.length - 1,
      archive.length - 10,
      Math.floor(archive.length / 2),
      40,
    ]) {
      await expect(openZip(blobOf(archive.subarray(0, keep))), `cut at ${keep}`).rejects.toThrow(
        ZipError,
      );
    }
  });

  it('rejects an end record that points at something that is not a directory', async () => {
    const broken = archive.slice();
    const view = new DataView(broken.buffer);
    const directoryOffset = view.getUint32(broken.length - 6, true);
    view.setUint32(directoryOffset, 0x12345678, true); // overwrite the first record's signature
    await expect(openZip(blobOf(broken))).rejects.toThrow(/index of this ZIP archive is damaged/);

    const impossible = archive.slice();
    new DataView(impossible.buffer).setUint32(impossible.length - 10, 0x7fffffff, true); // directory size
    await expect(openZip(blobOf(impossible))).rejects.toThrow(/damaged/);

    // An end record that claims members but has no directory to list them.
    await expect(openZip(blobOf(buildZip([], { entryCount: 3 })))).rejects.toThrow(/damaged/);
  });

  it('keeps the members listed before a directory that is cut short', async () => {
    // Same archive, but the end record claims a directory 20 bytes shorter than it is... which
    // makes it start 20 bytes "late" from the reader's point of view unless the offset is trusted.
    const lying = archive.slice();
    const view = new DataView(lying.buffer);
    const size = view.getUint32(lying.length - 10, true);
    view.setUint32(lying.length - 10, size - 20, true);
    const zip = await openZip(blobOf(lying));
    expect(zip.entries.map((e) => e.name)).toEqual(['a.txt']);
    expect(text(await zip.read(zip.entries[0]!))).toBe('hello, territory');
  });
});

// ---------------------------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------------------------

/** CRC-32 the slow, obviously right way: one bit at a time. */
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

describe('checksums', () => {
  const data = compressibleBytes(300_000, 7);

  it('agrees with the bit-by-bit definition for every length up to a few words and for odd ends', async () => {
    expect(crc32(strToU8('123456789'))).toBe(0xcbf43926); // the standard check value
    for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 1023, 65_537]) {
      const bytes = compressibleBytes(length, length + 3);
      for (const method of [0, 8] as const) {
        const zip = await openZip(
          blobOf(buildZip([{ name: 'a', data: bytes, method, crc: crc32(bytes) }])),
        );
        expect(sameBytes(await zip.read(entryNamed(zip, 'a')), bytes), `${method}/${length}`).toBe(
          true,
        );
        // A checksum that is off by one bit is refused (an empty member has nothing to check).
        if (length === 0) continue;
        const wrong = await openZip(
          blobOf(buildZip([{ name: 'a', data: bytes, method, crc: (crc32(bytes) ^ 1) >>> 0 }])),
        );
        await expect(wrong.read(entryNamed(wrong, 'a'))).rejects.toThrow(/checksum/);
      }
    }
  });

  it('refuses a stored member with one byte changed, from read() and at the end of stream()', async () => {
    const changed = data.slice();
    changed[123_456] = (changed[123_456] as number) ^ 0x20;
    const zip = await openZip(
      blobOf(buildZip([{ name: 'runs.csv', data, payload: changed, crc: crc32(data) }])),
    );
    const entry = entryNamed(zip, 'runs.csv');
    await expect(zip.read(entry)).rejects.toThrow(ZipError);
    await expect(zip.read(entry)).rejects.toThrow(/"runs.csv" is damaged: .*checksum/);
    let seen = 0;
    await expect(
      zip.stream(entry, (chunk) => {
        seen += chunk.length;
      }),
    ).rejects.toThrow(/checksum/);
    expect(seen).toBe(data.length); // everything was handed over before the verdict
  });

  it('refuses deflated data that still unpacks, but to something else', async () => {
    // Damage that deflate itself cannot notice: the data of another member, the right length.
    const other = compressibleBytes(data.length, 8);
    const zip = await openZip(
      blobOf(
        buildZip([
          { name: 'a.gpx', data, method: 8, payload: deflateSync(other), crc: crc32(data) },
        ]),
      ),
    );
    const entry = entryNamed(zip, 'a.gpx');
    await expect(zip.read(entry)).rejects.toThrow(/checksum/);
    await expect(streamAll(zip, entry)).rejects.toThrow(/checksum/);
  });

  it('finds the flipped bit that fflate-written archives would otherwise hide', async () => {
    const archive = zipSync({ 'activities.csv': [data, { level: 0 }] });
    const at = archive.indexOf(data[1000] as number, 2000);
    const damagedArchive = archive.slice();
    damagedArchive[at] = (damagedArchive[at] as number) ^ 0x01;
    const good = await openZip(blobOf(archive));
    expect(sameBytes(await good.read(entryNamed(good, 'activities.csv')), data)).toBe(true);
    const bad = await openZip(blobOf(damagedArchive));
    await expect(bad.read(entryNamed(bad, 'activities.csv'))).rejects.toThrow(/checksum/);
  });

  it('does not judge a stream the consumer stopped early', async () => {
    const zip = await openZip(
      blobOf(buildZip([{ name: 'a', data, method: 8, crc: (crc32(data) ^ 0xff) >>> 0 }])),
    );
    let chunks = 0;
    await zip.stream(entryNamed(zip, 'a'), () => {
      chunks++;
      return false;
    });
    expect(chunks).toBe(1);
  });

  it('lets a checksum of zero pass, as written by tools that do not fill it in', async () => {
    const zip = await openZip(blobOf(buildZip([{ name: 'a', data, method: 8, crc: 0 }])));
    expect(sameBytes(await zip.read(entryNamed(zip, 'a')), data)).toBe(true);
    expect(sameBytes(concat(...(await streamAll(zip, entryNamed(zip, 'a')))), data)).toBe(true);
  });

  it('checks a 64 MB member many times faster than summing it bit by bit', async () => {
    const big = compressibleBytes(64 * 1024 * 1024, 5);
    const zip = await openZip(blobOf(buildZip([{ name: 'big', data: big, crc: 0x12345678 }])));
    const reading = await cost(() =>
      expect(zip.read(entryNamed(zip, 'big'))).rejects.toThrow(/checksum/),
    );
    // The yardstick is the checksum as its definition writes it down (one bit at a time, the
    // `crc32` of these tests), run right afterwards over a quarter of the same data. Reading and
    // checking ALL of it has to be cheaper than that: it is about four times cheaper still, and
    // a reader that summed bit by bit would be four times dearer.
    const bitByBit = await cost(() => crc32(big.subarray(0, big.length / 4)));
    expect(reading).toBeLessThan(bitByBit);
  }, 120_000);
});
