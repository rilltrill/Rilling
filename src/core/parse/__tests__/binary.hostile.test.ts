import { deflateSync, Gunzip, gzipSync, inflateSync, strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cpuMs, growth, proportional } from '../../__tests__/cost';
import type { ParsedActivity, SourceKind } from '../../types';
import { parseFit } from '../fit';
import { importFiles } from '../import';
import { decodeText, describeUnsupported, gunzip, parseActivityBytes, sniffFormat } from '../sniff';
import type { ImportFile, ImportProgress, ImportSink, ImportSkip, ZipArchive } from '../types';
import { ZipError, openZip } from '../zip';

/*
 * Adversarial tests for the binary side of the import pipeline: the FIT decoder, the ZIP reader,
 * the content sniffing and the orchestrator. They were written by someone other than the author of
 * that code, with the single aim of breaking it: damaged, hostile, enormous and merely odd input.
 * Whatever is thrown at these modules, they have to answer quickly and in their own words (a
 * skip reason, a ZipError, an empty result), never with a crash or a hang.
 *
 * The XML parsers, the sport table and the two export importers belong to other modules; they are
 * replaced by stand-ins so that a failure here always points at the code under test.
 */

vi.mock('../gpx', () => ({
  parseGpx: vi.fn((text: string): ParsedActivity[] =>
    [...text.matchAll(/<trk>\s*<name>([^<]*)<\/name>/g)].map((m) => ({
      name: m[1] as string,
      segments: [{ lat: [48.1, 48.2], lng: [11.5, 11.6] }],
    })),
  ),
}));

vi.mock('../tcx', () => ({
  parseTcx: vi.fn((text: string): ParsedActivity[] =>
    [...text.matchAll(/<Activity[^>]*>\s*<Id>([^<]*)<\/Id>/g)].map((m) => ({
      name: m[1] as string,
      segments: [{ lat: [52.1, 52.2], lng: [4.5, 4.6] }],
    })),
  ),
}));

vi.mock('../sport', () => ({
  sportFromFit: vi.fn((sport: number | undefined) =>
    sport === undefined ? undefined : sport === 1 ? 'run' : sport === 2 ? 'ride' : 'other',
  ),
  sportFromLabel: vi.fn(() => undefined),
}));

vi.mock('../appleHealth', () => ({
  isAppleHealthExport: vi.fn(() => false),
  importAppleHealthExport: vi.fn(async () => undefined),
}));

vi.mock('../stravaExport', () => ({
  isStravaExport: vi.fn(() => false),
  importStravaExport: vi.fn(async () => undefined),
}));

// Several tests here chew through hundreds of megabytes or thousands of variants. What matters
// about their cost is asserted inside them, as a comparison of two measurements taken back to
// back (they are there to catch quadratic work); the runner's own five-second default would only
// make them flaky on a busy machine. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

/** mulberry32: a small seeded generator, so that every failure can be replayed exactly. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const int = (random: () => number, below: number) => Math.floor(random() * below);

/** Values that sit on the edges of what 8/16/32-bit fields can hold. */
const EDGE_VALUES = [0, 1, 0x7f, 0x80, 0xff, 0x7fff, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff];

/**
 * One random act of vandalism: overwritten bytes, flipped bits, edge values planted in what may be
 * a length field, runs of 00/FF, insertions, deletions, repeated stretches and truncation.
 */
function mutate(original: Uint8Array, random: () => number): Uint8Array {
  let bytes = original.slice();
  const rounds = 1 + int(random, 3);
  for (let round = 0; round < rounds && bytes.length > 0; round++) {
    const at = int(random, bytes.length);
    const kind = int(random, 9);
    if (kind === 0) {
      bytes[at] = int(random, 256);
    } else if (kind === 1) {
      bytes[at] = (bytes[at] as number) ^ (1 << int(random, 8));
    } else if (kind === 2) {
      // A little-endian edge value, as wide as it happens to be.
      const value = EDGE_VALUES[int(random, EDGE_VALUES.length)] as number;
      for (let i = 0; i < 4 && at + i < bytes.length; i++)
        bytes[at + i] = (value >>> (8 * i)) & 255;
    } else if (kind === 3) {
      bytes.fill(random() < 0.5 ? 0x00 : 0xff, at, at + 1 + int(random, 12));
    } else if (kind === 4) {
      const extra = Uint8Array.from({ length: 1 + int(random, 9) }, () => int(random, 256));
      bytes = Uint8Array.of(...bytes.subarray(0, at), ...extra, ...bytes.subarray(at));
    } else if (kind === 5) {
      bytes = Uint8Array.of(...bytes.subarray(0, at), ...bytes.subarray(at + 1 + int(random, 9)));
    } else if (kind === 6) {
      const length = 1 + int(random, 40);
      bytes = Uint8Array.of(...bytes.subarray(0, at + length), ...bytes.subarray(at));
    } else if (kind === 7) {
      bytes = bytes.slice(0, at);
    } else {
      for (let i = 0; i < 6; i++) bytes[int(random, bytes.length)] = int(random, 256);
    }
  }
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const blobOf = (...parts: Uint8Array[]) => new Blob(parts.map((p) => p.slice()));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Bytes with no structure at all. */
function noise(length: number, seed = 5): Uint8Array<ArrayBuffer> {
  const random = prng(seed);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = int(random, 256);
  return out;
}

function intBytes(value: number, width: number, bigEndian = false): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(width * 8, BigInt(Math.round(value)));
  for (let i = 0; i < width; i++) {
    out.push(Number(v & 0xffn));
    v >>= 8n;
  }
  return bigEndian ? out.reverse() : out;
}

/**
 * Raw Deflate data that unpacks to `length` zero bytes, written bit by bit. This is how a test can
 * hold a decompression bomb of hundreds of megabytes without ever allocating them: one literal
 * zero, then the instruction "repeat the previous byte 258 times" (13 bits) over and over.
 */
function deflatedZeros(length: number): Uint8Array<ArrayBuffer> {
  const matches = length > 0 ? Math.floor((length - 1) / 258) : 0;
  const literals = length > 0 ? 1 + ((length - 1) % 258) : 0;
  const out = new Uint8Array(Math.ceil((3 + literals * 8 + matches * 13 + 7) / 8));
  let bit = 0;
  /** Huffman codes go in most significant bit first (everything else in Deflate is the reverse). */
  const code = (value: number, bits: number) => {
    for (let i = bits - 1; i >= 0; i--, bit++) {
      if ((value >> i) & 1) out[bit >> 3] = (out[bit >> 3] as number) | (1 << (bit & 7));
    }
  };
  code(0b110, 3); // last block (1), compressed with the fixed Huffman codes (type 01, low bit first)
  if (literals > 0) code(0x30, 8); // literal 0
  for (let i = 0; i < matches; i++) code(0xc5 << 5, 13); // length 258 (symbol 285), distance 1
  for (let i = 1; i < literals; i++) code(0x30, 8);
  code(0, 7); // end of block
  return out;
}

let bombBody: Uint8Array<ArrayBuffer> | undefined;
/** 300 MB of zeros as raw Deflate data (under 2 MB), built once and shared. */
function zeroBomb(): Uint8Array<ArrayBuffer> {
  bombBody ??= deflatedZeros(300 * 1024 * 1024);
  return bombBody;
}

// ---------------------------------------------------------------------------------------------
// FIT
// ---------------------------------------------------------------------------------------------

const FIT_EPOCH_S = 631065600;
const semicircles = (degrees: number) => Math.round((degrees * 2 ** 31) / 180);
const fitTime = (iso: string) => Date.parse(iso) / 1000 - FIT_EPOCH_S;

/** [field number, size in bytes] */
type FitField = [num: number, size: number];

/** Just enough of a FIT writer to produce any message stream, sane or not. */
class Fit {
  readonly body: number[] = [];
  private layouts = new Map<number, { fields: FitField[]; big: boolean; dev: number[] }>();

  def(local: number, global: number, fields: FitField[], big = false, dev: number[] = []): this {
    this.layouts.set(local, { fields, big, dev });
    this.body.push(0x40 | (dev.length ? 0x20 : 0) | local, 0, big ? 1 : 0);
    this.body.push(...intBytes(global, 2, big), fields.length);
    for (const [num, size] of fields) this.body.push(num, size, 0);
    if (dev.length) {
      this.body.push(dev.length);
      dev.forEach((size, i) => this.body.push(i, size, 0));
    }
    return this;
  }

  /** A data message; `header` overrides the header byte (for compressed-timestamp headers). */
  msg(local: number, values: number[], header = local): this {
    const layout = this.layouts.get(local);
    if (!layout) throw new Error(`test bug: local type ${local} is not defined`);
    this.body.push(header);
    layout.fields.forEach(([, size], i) => {
      if (size === 1 || size === 2 || size === 4) {
        this.body.push(...intBytes(values[i] ?? 0, size, layout.big));
      } else {
        this.body.push(...new Array<number>(size).fill(0));
      }
    });
    for (const size of layout.dev) this.body.push(...new Array<number>(size).fill(0xee));
    return this;
  }

  raw(...bytes: number[]): this {
    this.body.push(...bytes);
    return this;
  }

  /** Header + messages + two CRC bytes (never checked by the decoder, so left zero). */
  file(headerSize = 14, dataSize = this.body.length): Uint8Array<ArrayBuffer> {
    const header = [headerSize, 0x20, 0x54, 0x08, ...intBytes(dataSize, 4), 0x2e, 0x46, 0x49, 0x54];
    while (header.length < headerSize) header.push(0);
    return Uint8Array.from([...header, ...this.body, 0, 0]);
  }
}

const RECORD = 20;
const SESSION = 18;
const TLL: FitField[] = [
  [253, 4],
  [0, 4],
  [1, 4],
];

/** Point i of a plausible morning run in Vienna, as [timestamp, lat, lng] field values. */
function sample(i: number, t0 = fitTime('2026-12-05T07:00:00Z')): number[] {
  return [t0 + i, semicircles(48.2 + i * 0.00005), semicircles(16.37 + i * 0.00007)];
}

/** A file that uses every structure the decoder knows. */
function richFit(points = 24): Uint8Array<ArrayBuffer> {
  const t0 = fitTime('2026-12-05T07:00:00Z');
  const fit = new Fit()
    .def(5, 0, [
      [0, 1],
      [1, 2],
      [4, 4],
    ])
    .msg(5, [4, 1, t0])
    .def(4, 12, [
      [0, 1],
      [1, 1],
    ])
    .msg(4, [1, 0])
    .def(0, RECORD, TLL, false, [3])
    .def(
      1,
      RECORD,
      [
        [0, 4],
        [1, 4],
      ],
      true,
    )
    .def(2, 21, [
      [253, 4],
      [0, 1],
    ]);
  for (let i = 0; i < points; i++) {
    if (i % 3 === 0) fit.msg(0, sample(i, t0));
    else fit.msg(1, sample(i, t0).slice(1), 0x80 | (1 << 5) | ((t0 + i) & 0x1f));
    if (i % 10 === 9) fit.msg(2, [t0 + i, 0]);
  }
  fit
    .def(3, SESSION, [
      [253, 4],
      [2, 4],
      [5, 1],
      [6, 1],
      [8, 4],
      [9, 4],
    ])
    .msg(3, [t0 + points, t0, 1, 0, points * 1000, points * 700]);
  return fit.file();
}

/** What every result of parseFit has to look like, whatever went in. */
function expectSaneActivities(activities: ParsedActivity[]): void {
  expect(activities.length).toBeLessThanOrEqual(1);
  for (const activity of activities) {
    expect(activity.segments).toHaveLength(1);
    const seg = activity.segments[0]!;
    expect(seg.lat.length).toBeGreaterThanOrEqual(2);
    expect(seg.lng).toHaveLength(seg.lat.length);
    // Semicircles can only express [-180, 180): anything else means bytes were misread.
    for (const v of seg.lat) expect(v >= -180 && v < 180).toBe(true);
    for (const v of seg.lng) expect(v >= -180 && v < 180).toBe(true);
    if (seg.time) {
      expect(seg.time).toHaveLength(seg.lat.length);
      // Only real dates are handed on: at or after 1998 (FIT 0x10000000), below the uint32 limit.
      for (const t of seg.time) {
        expect(t >= 0x10000000 + FIT_EPOCH_S && t < 2 ** 32 + FIT_EPOCH_S + 32).toBe(true);
      }
    }
    if (activity.startTime !== undefined) expect(Number.isFinite(activity.startTime)).toBe(true);
    if (activity.distanceM !== undefined) expect(activity.distanceM).toBeGreaterThan(0);
    if (activity.durationS !== undefined) expect(activity.durationS).toBeGreaterThan(0);
    expect(activity.detail).toBe('full');
  }
}

describe('parseFit under attack', () => {
  it('survives 1500 seeded mutations of a valid file, quickly and with sane output', () => {
    const original = richFit();
    expect(parseFit(original)[0]?.segments[0]?.lat).toHaveLength(24);
    const random = prng(0xf17);
    let mutatedMs = 0;
    let originalMs = 0;
    for (let round = 0; round < 1500; round++) {
      const bytes = mutate(original, random);
      let activities: ParsedActivity[] = [];
      const before = cpuMs();
      expect(() => {
        activities = parseFit(bytes);
      }, `round ${round}`).not.toThrow();
      const between = cpuMs();
      parseFit(original);
      originalMs += cpuMs() - between;
      mutatedMs += between - before;
      expectSaneActivities(activities);
    }
    // "Quickly": the damaged files together cost no more than ten times the file they were made
    // from, decoded right after each of them (they cost about as much).
    expect(mutatedMs).toBeLessThan(originalMs * 10);
  });

  it('survives mutations of chained files and of files that are pure noise behind a header', () => {
    const chained = concat(richFit(8), richFit(5), richFit(3));
    expect(parseFit(chained)[0]?.segments[0]?.lat).toHaveLength(16);
    const random = prng(77);
    for (let round = 0; round < 400; round++) {
      expectSaneActivities(parseFit(mutate(chained, random)));
      const junk = concat(
        new Fit().file(12 + int(random, 4), int(random, 5000)),
        noise(700, round),
      );
      expect(() => parseFit(junk)).not.toThrow();
      expectSaneActivities(parseFit(junk));
    }
  });

  it('never throws on any prefix or suffix of a file', () => {
    const bytes = richFit(9);
    for (let cut = 0; cut <= bytes.length; cut++) {
      expectSaneActivities(parseFit(bytes.subarray(0, cut)));
      // Losing the front leaves a headless tail, or (rarely) something that looks like a header.
      expectSaneActivities(parseFit(bytes.subarray(cut)));
    }
  });

  it('keeps latitude and longitude apart whatever order the definition lists them in', () => {
    const fit = new Fit().def(0, RECORD, [
      [1, 4], // longitude first
      [253, 4],
      [0, 4],
    ]);
    const t0 = fitTime('2026-12-05T07:00:00Z');
    fit.msg(0, [semicircles(-70.6693), t0, semicircles(-33.4489)]);
    fit.msg(0, [semicircles(-70.6695), t0 + 1, semicircles(-33.4491)]);
    for (const bigEndian of [false, true]) {
      const twin = new Fit().def(
        0,
        RECORD,
        [
          [1, 4],
          [253, 4],
          [0, 4],
        ] as FitField[],
        bigEndian,
      );
      twin.msg(0, [semicircles(-70.6693), t0, semicircles(-33.4489)]);
      twin.msg(0, [semicircles(-70.6695), t0 + 1, semicircles(-33.4491)]);
      const seg = parseFit(twin.file())[0]!.segments[0]!;
      expect(seg.lat[0]).toBeCloseTo(-33.4489, 6);
      expect(seg.lng[0]).toBeCloseTo(-70.6693, 6);
      expect(seg.lat[1]).toBeCloseTo(-33.4491, 6);
      expect(seg.lng[1]).toBeCloseTo(-70.6695, 6);
    }
    expect(parseFit(fit.file())[0]!.segments[0]!.lat[0]).toBeCloseTo(-33.4489, 6);
  });

  it('converts the extreme semicircle values exactly, without sign or rounding accidents', () => {
    const t0 = fitTime('2026-12-05T07:00:00Z');
    const cases: [semis: number, degrees: number][] = [
      [-(2 ** 31), -180],
      [-(2 ** 30), -90],
      [-1, -180 / 2 ** 31],
      [0, 0],
      [1, 180 / 2 ** 31],
      [2 ** 30, 90],
      [2 ** 31 - 2, 180 - 360 / 2 ** 31], // the largest value that is not "invalid"
    ];
    const fit = new Fit().def(0, RECORD, TLL);
    cases.forEach(([semis], i) => fit.msg(0, [t0 + i, semis, semis]));
    const seg = parseFit(fit.file())[0]!.segments[0]!;
    expect(seg.lat).toEqual(cases.map(([, degrees]) => degrees));
    expect(seg.lng).toEqual(cases.map(([, degrees]) => degrees));
    // A device's resolution is about a centimetre; the conversion must not cost more than that.
    const oneSemicircle = 180 / 2 ** 31;
    const lat = 47.123456789;
    const back = new Fit().def(0, RECORD, TLL);
    back.msg(0, [t0, semicircles(lat), 0]).msg(0, [t0 + 1, semicircles(lat), 0]);
    expect(Math.abs(parseFit(back.file())[0]!.segments[0]!.lat[0]! - lat)).toBeLessThan(
      oneSemicircle,
    );
  });

  it('reads timestamps as unsigned UTC seconds, also beyond 2038 and at the very end of the range', () => {
    const cases = [
      '1998-07-05T23:11:12Z', // 0x10000000: the first value that is a date at all
      '2026-12-05T07:00:00Z',
      '2038-01-19T03:14:08Z', // one past the signed 32-bit Unix limit
      '2058-01-18T03:14:08Z', // FIT 0x80000000: negative if read as a signed integer
      '2126-02-05T06:28:14Z', // FIT 0xFFFFFFFE, the last valid value
    ];
    const fit = new Fit().def(0, RECORD, TLL, true);
    cases.forEach((iso, i) => fit.msg(0, [fitTime(iso), semicircles(1 + i), semicircles(2 + i)]));
    // Read on a day after the last of them: times that lie ahead of the clock are not believed
    // (see times.ts), and this test is about the numbers, not about that.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2126-03-01T00:00:00Z') });
    try {
      const activity = parseFit(fit.file())[0]!;
      expect(activity.segments[0]!.time).toEqual(cases.map((iso) => Date.parse(iso) / 1000));
      expect(activity.startTime).toBe(Date.parse(cases[0]!));
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries compressed timestamps across 32-second wraps for hours without drifting', () => {
    const t0 = fitTime('2026-12-05T07:00:00Z');
    const fit = new Fit()
      .def(0, RECORD, TLL)
      .def(1, RECORD, [
        [0, 4],
        [1, 4],
      ])
      .msg(0, sample(0, t0));
    const expected = [t0 + FIT_EPOCH_S];
    let t = t0;
    const random = prng(3);
    for (let i = 1; i <= 3000; i++) {
      t += 1 + int(random, 31); // any step from 1 to 31 s is unambiguous in five bits
      fit.msg(1, sample(i, t0).slice(1), 0x80 | (1 << 5) | (t & 0x1f));
      expected.push(t + FIT_EPOCH_S);
    }
    expect(parseFit(fit.file())[0]!.segments[0]!.time).toEqual(expected);
  });

  it('accepts messages in the largest shapes the format allows', () => {
    // 255 fields of 255 bytes each, plus 255 developer fields of 255 bytes: a 130 kB message.
    const fields: FitField[] = [
      [253, 4],
      [0, 4],
      [1, 4],
    ];
    for (let i = 0; i < 252; i++) fields.push([100 + (i % 100), 255]);
    const dev = new Array<number>(255).fill(255);
    const fit = new Fit().def(15, RECORD, fields, false, dev);
    for (let i = 0; i < 4; i++) fit.msg(15, sample(i));
    const seg = parseFit(fit.file())[0]!.segments[0]!;
    expect(seg.lat).toHaveLength(4);
    expect(seg.lat[3]).toBeCloseTo(48.20015, 6);
    // The same definition cut one byte short of its announced field list decodes to nothing.
    const cutAt = 14 + 6 + fields.length * 3 + 1 + dev.length * 3 - 1;
    expect(parseFit(fit.file().subarray(0, cutAt))).toEqual([]);
  });

  it('is not slowed down by a million empty messages or by a thousand chained files', async () => {
    // A record definition without fields: every following byte is a complete (empty) message.
    const flood = (messages: number): Uint8Array =>
      concat(new Fit().def(0, RECORD, []).file(14, 6 + messages), new Uint8Array(messages));
    expect(parseFit(flood(1_024_000))).toEqual([]);
    // "Not slowed down" means that the cost grows as the file does: 64 times the messages,
    // about 64 times the work, where work that grows with the square would be 64 x 64 times.
    const flooded = await growth([16_000, 1_024_000], flood, parseFit);
    expect(flooded.ratio).toBeLessThan(proportional(64));

    const chain = (count: number): Uint8Array => {
      const files: Uint8Array[] = [];
      for (let i = 0; i < count; i++) {
        files.push(
          new Fit()
            .def(0, RECORD, TLL)
            .msg(0, sample(i))
            .file(i % 2 ? 12 : 14),
        );
      }
      return concat(...files);
    };
    const seg = parseFit(chain(1000))[0]!.segments[0]!;
    expect(seg.lat).toHaveLength(1000);
    expect(seg.time?.[999]).toBe(fitTime('2026-12-05T07:00:00Z') + 999 + FIT_EPOCH_S);
    const chained = await growth([16, 1024], chain, parseFit);
    expect(chained.ratio).toBeLessThan(proportional(64));
  });

  it('decodes a 300 000-point recording (a multi-day ride at 1 Hz) at a cost in proportion to its length', async () => {
    const t0 = fitTime('2026-12-05T07:00:00Z');
    const recording = (points: number): Uint8Array => {
      const fit = new Fit().def(0, RECORD, TLL);
      const row = new Uint8Array(13);
      const view = new DataView(row.buffer);
      const body = new Uint8Array(fit.body.length + points * 13);
      body.set(fit.body);
      for (let i = 0; i < points; i++) {
        view.setUint32(1, t0 + i, true);
        view.setInt32(5, semicircles(48 + i * 1e-6), true);
        view.setInt32(9, semicircles(16 + i * 1e-6), true);
        body.set(row, fit.body.length + i * 13);
      }
      const header = new Fit().file(14, body.length).subarray(0, 14);
      return concat(header, body, Uint8Array.of(0, 0));
    };
    const n = 320_000;
    const bytes = recording(n);
    const activity = parseFit(bytes)[0]!;
    expect(activity.segments[0]!.lat).toHaveLength(n);
    expect(activity.segments[0]!.time?.[n - 1]).toBe(t0 + n - 1 + FIT_EPOCH_S);
    // 64 times the points, about 64 times the work: not 64 x 64 times.
    const grown = await growth(
      [n / 64, n],
      (points) => (points === n ? bytes : recording(points)),
      parseFit,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  });

  it('copes with header sizes from 12 to 255 and with headers larger than the file', () => {
    for (const headerSize of [12, 13, 14, 15, 16, 64, 255]) {
      const fit = new Fit().def(0, RECORD, TLL);
      for (let i = 0; i < 3; i++) fit.msg(0, sample(i));
      expect(
        parseFit(fit.file(headerSize))[0]?.segments[0]?.lat,
        `header ${headerSize}`,
      ).toHaveLength(3);
      for (let cut = 0; cut < headerSize; cut += 5) {
        expect(parseFit(fit.file(headerSize).subarray(0, cut))).toEqual([]);
      }
    }
    // Sizes below 12 cannot hold the signature the file was recognised by: nothing to decode.
    for (const headerSize of [0, 1, 11]) {
      const bytes = new Fit().def(0, RECORD, TLL).msg(0, sample(0)).msg(0, sample(1)).file(12);
      bytes[0] = headerSize;
      expect(parseFit(bytes)).toEqual([]);
    }
  });

  it('does not mistake a ".FIT" inside the data for the start of another file', () => {
    const fit = new Fit()
      .def(0, RECORD, TLL)
      .def(7, 0xff00, [[0, 16]]) // a manufacturer-specific message holding arbitrary bytes
      .msg(0, sample(0));
    // The payload spells out a complete, plausible file header.
    fit.raw(7, 14, 0x20, 0x54, 0x08, 4, 0, 0, 0, 0x2e, 0x46, 0x49, 0x54, 0, 0, 0, 0);
    fit.msg(0, sample(1)).msg(0, sample(2));
    expect(parseFit(fit.file())[0]!.segments[0]!.lat).toHaveLength(3);
  });

  it('reads through a Node Buffer and through views at odd offsets of a shared buffer', () => {
    const file = richFit(7);
    const pooled = Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(file), Buffer.from([4, 5])]);
    const view = pooled.subarray(3, 3 + file.length);
    expect(view.byteOffset % 4).not.toBe(0);
    expect(parseFit(view)).toEqual(parseFit(file));
    expect(parseFit(view)[0]!.segments[0]!.lat).toHaveLength(7);
  });

  it('does not modify its input', () => {
    const file = richFit(6);
    const copy = file.slice();
    parseFit(file);
    expect(file).toEqual(copy);
  });
});

// ---------------------------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------------------------

class Bytes {
  readonly out: number[] = [];
  get length(): number {
    return this.out.length;
  }
  u16(v: number): this {
    this.out.push(...intBytes(v, 2));
    return this;
  }
  u32(v: number): this {
    this.out.push(...intBytes(v, 4));
    return this;
  }
  u64(v: number): this {
    this.out.push(...intBytes(v, 8));
    return this;
  }
  put(bytes: ArrayLike<number>): this {
    for (let i = 0; i < bytes.length; i++) this.out.push(bytes[i] as number);
    return this;
  }
  done(): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(this.out);
  }
}

interface Member {
  name: string | Uint8Array;
  data: Uint8Array;
  /** 0 = stored (default), 8 = deflate. */
  method?: number;
  flags?: number;
  /** Replaces the compressed bytes. */
  payload?: Uint8Array;
  /** What the central directory claims, when it should differ from the truth. */
  claimCompressed?: number;
  claimUncompressed?: number;
  claimOffset?: number;
  centralExtra?: Uint8Array;
  localExtra?: Uint8Array;
  comment?: Uint8Array;
}

function localRecord(m: Member): Uint8Array<ArrayBuffer> {
  const name = typeof m.name === 'string' ? strToU8(m.name) : m.name;
  const method = m.method ?? 0;
  const payload = m.payload ?? (method === 8 ? deflateSync(m.data) : m.data);
  const extra = m.localExtra ?? new Uint8Array(0);
  return new Bytes()
    .u32(0x04034b50)
    .u16(20)
    .u16(m.flags ?? 0)
    .u16(method)
    .u32(0)
    .u32(0)
    .u32(payload.length)
    .u32(m.data.length)
    .u16(name.length)
    .u16(extra.length)
    .put(name)
    .put(extra)
    .put(payload)
    .done();
}

function centralRecord(m: Member, offset: number): Uint8Array<ArrayBuffer> {
  const name = typeof m.name === 'string' ? strToU8(m.name) : m.name;
  const method = m.method ?? 0;
  const payload = m.payload ?? (method === 8 ? deflateSync(m.data) : m.data);
  const extra = m.centralExtra ?? new Uint8Array(0);
  const comment = m.comment ?? new Uint8Array(0);
  return new Bytes()
    .u32(0x02014b50)
    .u16(20)
    .u16(20)
    .u16(m.flags ?? 0)
    .u16(method)
    .u32(0)
    .u32(0)
    .u32(m.claimCompressed ?? payload.length)
    .u32(m.claimUncompressed ?? m.data.length)
    .u16(name.length)
    .u16(extra.length)
    .u16(comment.length)
    .u16(0)
    .u16(0)
    .u32(0)
    .u32(m.claimOffset ?? offset)
    .put(name)
    .put(extra)
    .put(comment)
    .done();
}

function endRecord(
  count: number,
  directorySize: number,
  directoryOffset: number,
  comment: Uint8Array = new Uint8Array(0),
): Uint8Array<ArrayBuffer> {
  return new Bytes()
    .u32(0x06054b50)
    .u16(0)
    .u16(0)
    .u16(count)
    .u16(count)
    .u32(directorySize)
    .u32(directoryOffset)
    .u16(comment.length)
    .put(comment)
    .done();
}

/** A plain archive, written by hand so that any field can be made to lie. */
function rawZip(members: Member[], comment?: Uint8Array): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const m of members) {
    const local = localRecord(m);
    centrals.push(centralRecord(m, offset));
    locals.push(local);
    offset += local.length;
  }
  const directory = concat(...centrals);
  return concat(...locals, directory, endRecord(members.length, directory.length, offset, comment));
}

/** The ZIP64 "extra" block holding the given 64-bit values, in the order the format prescribes. */
function zip64Extra(...values: number[]): Uint8Array<ArrayBuffer> {
  const block = new Bytes().u16(0x0001).u16(values.length * 8);
  for (const v of values) block.u64(v);
  return block.done();
}

function zip64End(
  count: number,
  directorySize: number,
  directoryOffset: number,
  ownOffset: number,
): Uint8Array<ArrayBuffer> {
  return new Bytes()
    .u32(0x06064b50)
    .u64(44)
    .u16(45)
    .u16(45)
    .u32(0)
    .u32(0)
    .u64(count)
    .u64(count)
    .u64(directorySize)
    .u64(directoryOffset)
    .u32(0x07064b50) // the locator follows directly
    .u32(0)
    .u64(ownOffset)
    .u32(1)
    .done();
}

/** Counts what is asked of a Blob, to prove that hostile sizes do not cause huge reads. */
class CountingBlob extends Blob {
  bytesRequested = 0;
  largestRead = 0;
  override slice(start?: number, end?: number, contentType?: string): Blob {
    const length = Math.max(0, Math.min(end ?? this.size, this.size) - (start ?? 0));
    this.bytesRequested += length;
    this.largestRead = Math.max(this.largestRead, length);
    return super.slice(start, end, contentType);
  }
}

/**
 * Stands in for a file of many gigabytes: only the listed stretches hold data, the rest reads as
 * zeros. It implements exactly what the reader may use (size, slice().arrayBuffer()), and refuses
 * any single read above 16 MiB, which is how "tried to load the whole thing" shows up in a test.
 */
class SparseBlob {
  readonly type = '';
  bytesRequested = 0;
  constructor(
    readonly size: number,
    private readonly islands: { at: number; bytes: Uint8Array }[],
  ) {}

  slice(start = 0, end = this.size): Blob {
    const from = Math.min(Math.max(start, 0), this.size);
    const to = Math.min(Math.max(end, from), this.size);
    this.bytesRequested += to - from;
    const islands = this.islands;
    return {
      size: to - from,
      arrayBuffer: async (): Promise<ArrayBuffer> => {
        if (to - from > 16 * 1024 * 1024) {
          throw new Error(`test guard: a single read of ${to - from} bytes was requested`);
        }
        const out = new Uint8Array(to - from);
        for (const { at, bytes } of islands) {
          const lo = Math.max(at, from);
          const hi = Math.min(at + bytes.length, to);
          if (lo < hi) out.set(bytes.subarray(lo - at, hi - at), lo - from);
        }
        return out.buffer;
      },
    } as unknown as Blob;
  }

  asBlob(): Blob {
    return this as unknown as Blob;
  }
}

async function outcome<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

/**
 * Opens whatever it is given and reads every member both ways. The only acceptable failures are
 * ZipErrors; where both ways succeed they must agree. Returns how many members could be read.
 */
async function exerciseZip(blob: Blob, label: string): Promise<number> {
  const opened = await outcome(openZip(blob));
  if ('error' in opened) {
    expect(opened.error, label).toBeInstanceOf(ZipError);
    expect((opened.error as Error).message.length, label).toBeGreaterThan(10);
    return 0;
  }
  let readable = 0;
  for (const entry of opened.value.entries) {
    expect(typeof entry.name, label).toBe('string');
    expect(entry.name.includes('\\'), label).toBe(false);
    expect(Number.isSafeInteger(entry.compressedSize) && entry.compressedSize >= 0, label).toBe(
      true,
    );
    expect(Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize >= 0, label).toBe(
      true,
    );
    const whole = await outcome(opened.value.read(entry));
    let streamed = 0;
    const stream = await outcome(
      opened.value.stream(entry, (chunk) => {
        streamed += chunk.length;
      }),
    );
    if ('error' in whole) expect(whole.error, label).toBeInstanceOf(ZipError);
    if ('error' in stream) expect(stream.error, label).toBeInstanceOf(ZipError);
    if ('value' in whole && 'value' in stream) {
      expect(streamed, `${label}: ${entry.name}`).toBe(whole.value.length);
      readable += 1;
    }
  }
  return readable;
}

const GPX_SMALL = strToU8('<gpx><trk><name>small</name></trk></gpx>');
const LOREM = strToU8('Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(300));

describe('openZip under attack', () => {
  const sound = rawZip(
    [
      { name: 'a.gpx', data: GPX_SMALL },
      { name: 'dir/', data: new Uint8Array(0) },
      { name: 'dir/b.txt', data: LOREM, method: 8 },
      { name: 'ünï/c.bin', data: noise(900, 2), method: 8, flags: 0x0800 },
      { name: 'empty', data: new Uint8Array(0) },
    ],
    strToU8('a comment'),
  );

  it('survives 1200 seeded mutations: only ZipErrors, and read() agrees with stream()', async () => {
    expect(await exerciseZip(blobOf(sound), 'sound')).toBe(5);
    const directoryStart =
      sound.length - 22 - 9 - new DataView(sound.buffer).getUint32(sound.length - 19, true);
    expect(new DataView(sound.buffer).getUint32(directoryStart, true)).toBe(0x02014b50);
    const random = prng(0x21b);
    let mutatedMs = 0;
    let soundMs = 0;
    let stillReadable = 0;
    for (let round = 0; round < 1200; round++) {
      let bytes: Uint8Array;
      if (round % 3 === 0) {
        bytes = mutate(sound, random);
      } else {
        // Most of the structure is in the index at the end: aim there twice out of three times.
        bytes = sound.slice();
        const hits = 1 + int(random, 3);
        for (let k = 0; k < hits; k++) {
          const at = directoryStart + int(random, sound.length - directoryStart);
          const value = random() < 0.5 ? int(random, 256) : (EDGE_VALUES[int(random, 5)] as number);
          bytes[at] = value;
        }
      }
      const before = cpuMs();
      stillReadable += await exerciseZip(blobOf(bytes), `round ${round}`);
      const between = cpuMs();
      await exerciseZip(blobOf(sound), 'sound');
      soundMs += cpuMs() - between;
      mutatedMs += between - before;
    }
    expect(stillReadable).toBeGreaterThan(1000); // the fuzzing is not just producing rejects
    // No damage makes an archive expensive to go through: the damaged ones together cost no
    // more than ten times the sound one, gone through right after each of them.
    expect(mutatedMs).toBeLessThan(soundMs * 10);
  });

  it('survives ZIP64 records filled with edge values', async () => {
    // One member whose sizes and offset live in the ZIP64 extra block, behind a ZIP64 end record.
    const member: Member = {
      name: 'big.xml',
      data: LOREM,
      method: 8,
      claimCompressed: 0xffffffff,
      claimUncompressed: 0xffffffff,
      claimOffset: 0xffffffff,
      centralExtra: zip64Extra(LOREM.length, deflateSync(LOREM).length, 0),
    };
    const local = localRecord(member);
    const directory = centralRecord(member, 0);
    const archive = concat(
      local,
      directory,
      zip64End(1, directory.length, local.length, local.length + directory.length),
      endRecord(0xffff, 0xffffffff, 0xffffffff),
    );
    expect(await exerciseZip(blobOf(archive), 'zip64')).toBe(1);

    const random = prng(64);
    const structureStart = local.length; // everything behind the member's data
    for (let round = 0; round < 600; round++) {
      const bytes = archive.slice();
      const hits = 1 + int(random, 2);
      for (let k = 0; k < hits; k++) {
        const at = structureStart + int(random, bytes.length - structureStart);
        if (random() < 0.5) {
          bytes[at] = int(random, 256);
        } else {
          // A whole 32-bit half of some 64-bit field, set to an edge value.
          const value = EDGE_VALUES[int(random, EDGE_VALUES.length)] as number;
          for (let i = 0; i < 4 && at + i < bytes.length; i++)
            bytes[at + i] = (value >>> (8 * i)) & 255;
        }
      }
      await exerciseZip(blobOf(bytes), `zip64 round ${round}`);
    }
  });

  it('never throws anything but a ZipError for an archive cut at either end, byte by byte', async () => {
    const small = rawZip([
      { name: 'a.gpx', data: GPX_SMALL },
      { name: 'b.txt', data: LOREM.subarray(0, 300), method: 8 },
    ]);
    for (let cut = 0; cut < small.length; cut++) {
      // Without its end the archive cannot be opened at all...
      const opened = await outcome(openZip(blobOf(small.subarray(0, cut))));
      expect('error' in opened && opened.error instanceof ZipError, `end cut at ${cut}`).toBe(true);
      // ...without its beginning the index survives, and reading says what is wrong.
      await exerciseZip(blobOf(small.subarray(cut)), `front cut at ${cut}`);
    }
  });

  it('rejects, and only then, 64-bit values beyond what a number can hold exactly', async () => {
    const build = (sizeLow: number, sizeHigh: number): Uint8Array => {
      const extra = new Bytes().u16(0x0001).u16(8).u32(sizeLow).u32(sizeHigh).done();
      return rawZip([
        { name: 'a.bin', data: GPX_SMALL, claimUncompressed: 0xffffffff, centralExtra: extra },
      ]);
    };
    // 2^53 - 1 is the last safe integer: an absurd size, but one that can still be told apart.
    const large = await openZip(blobOf(build(0xffffffff, 0x001fffff)));
    expect(large.entries[0]!.uncompressedSize).toBe(Number.MAX_SAFE_INTEGER);
    expect(text(await large.read(large.entries[0]!))).toBe(text(GPX_SMALL)); // stored: size from data
    for (const [low, high] of [
      [0, 0x00200000], // 2^53
      [0xffffffff, 0xffffffff],
      [0, 0x80000000],
    ] as const) {
      const opened = await outcome(openZip(blobOf(build(low, high))));
      expect('error' in opened && opened.error instanceof ZipError, `${high}:${low}`).toBe(true);
    }
  });

  it('does not fetch a member whose claimed size reaches beyond the end of the file', async () => {
    const filler = noise(3 * 1024 * 1024, 11);
    const members: Member[] = [
      // The index claims 2 GB of compressed data for a member that is 40 bytes long.
      { name: 'stored-liar.gpx', data: GPX_SMALL, claimCompressed: 0x7fffffff },
      { name: 'deflated-liar.txt', data: LOREM, method: 8, claimCompressed: 0x7ffffff0 },
      { name: 'filler.bin', data: filler },
      { name: 'honest.gpx', data: GPX_SMALL },
    ];
    const blob = new CountingBlob([rawZip(members)]);
    const zip = await openZip(blob);
    blob.bytesRequested = 0;
    for (const name of ['stored-liar.gpx', 'deflated-liar.txt']) {
      const entry = zip.entries.find((e) => e.name === name)!;
      await expect(zip.read(entry)).rejects.toThrow(ZipError);
      await expect(zip.read(entry)).rejects.toThrow(/cut off/);
      let chunks = 0;
      await expect(zip.stream(entry, () => void (chunks += 1))).rejects.toThrow(/cut off/);
      // Not a byte of what follows (other members, the index) may be passed off as this member.
      expect(chunks, name).toBe(0);
    }
    // Finding that out must not cost megabytes: the megabytes that follow are not this member.
    expect(blob.bytesRequested).toBeLessThan(64 * 1024);
    expect(text(await zip.read(zip.entries[3]!))).toBe(text(GPX_SMALL));
  });

  it('finds members beyond the 4 GiB mark of a huge archive without reading the gigabytes', async () => {
    const GIB = 1024 ** 3;
    // "export.xml": 5 GiB, stored, right after a small first member. Only its first bytes exist.
    const first: Member = { name: 'first.gpx', data: GPX_SMALL };
    const firstLocal = localRecord(first);
    const hugeSize = 5 * GIB + 123;
    const hugeHead = strToU8('<HealthData locale="en_AT">');
    const hugeOffset = firstLocal.length;
    const hugeLocal = new Bytes()
      .u32(0x04034b50)
      .u16(45)
      .u16(0)
      .u16(0)
      .u32(0)
      .u32(0)
      .u32(0xffffffff)
      .u32(0xffffffff)
      .u16(10)
      .u16(20)
      .put(strToU8('export.xml'))
      .put(zip64Extra(hugeSize, hugeSize))
      .put(hugeHead)
      .done();
    const hugeDataStart = hugeOffset + 30 + 10 + 20;
    // A deflated member that starts beyond 4 GiB (offset needs 33 bits).
    const late: Member = { name: 'routes/late.gpx', data: LOREM, method: 8 };
    const lateOffset = hugeDataStart + hugeSize;
    const lateLocal = localRecord(late);
    expect(lateOffset).toBeGreaterThan(2 ** 32);

    const directory = concat(
      centralRecord(first, 0),
      centralRecord(
        {
          name: 'export.xml',
          data: new Uint8Array(0),
          claimCompressed: 0xffffffff,
          claimUncompressed: 0xffffffff,
          centralExtra: zip64Extra(hugeSize, hugeSize),
        },
        hugeOffset,
      ),
      centralRecord({ ...late, claimOffset: 0xffffffff, centralExtra: zip64Extra(lateOffset) }, 0),
    );
    const directoryOffset = lateOffset + lateLocal.length;
    const tail = concat(
      directory,
      zip64End(3, directory.length, directoryOffset, directoryOffset + directory.length),
      endRecord(3, directory.length, 0xffffffff),
    );
    const blob = new SparseBlob(directoryOffset + tail.length, [
      { at: 0, bytes: firstLocal },
      { at: hugeOffset, bytes: hugeLocal },
      { at: lateOffset, bytes: lateLocal },
      { at: directoryOffset, bytes: tail },
    ]);

    const zip = await openZip(blob.asBlob());
    expect(zip.entries.map((e) => [e.name, e.compressedSize, e.uncompressedSize])).toEqual([
      ['first.gpx', GPX_SMALL.length, GPX_SMALL.length],
      ['export.xml', hugeSize, hugeSize],
      ['routes/late.gpx', deflateSync(LOREM).length, LOREM.length],
    ]);
    expect(text(await zip.read(zip.entries[0]!))).toBe(text(GPX_SMALL));
    expect(text(await zip.read(zip.entries[2]!))).toBe(text(LOREM));

    // The giant is streamed from its true position, in pieces, and can be abandoned at once.
    let head = '';
    let received = 0;
    await zip.stream(zip.entries[1]!, (chunk) => {
      if (received === 0) head = text(chunk.subarray(0, hugeHead.length));
      received += chunk.length;
      return received < 9 * 1024 * 1024;
    });
    expect(head).toBe('<HealthData locale="en_AT">');
    expect(received).toBeGreaterThanOrEqual(9 * 1024 * 1024);
    expect(received).toBeLessThan(14 * 1024 * 1024);
    expect(blob.bytesRequested).toBeLessThan(16 * 1024 * 1024);
  });

  it('copes with names, extra fields and comments of the maximum length', async () => {
    const longName = 'n'.repeat(0xffff - 4) + '.gpx';
    const archive = rawZip(
      [
        {
          name: longName,
          data: GPX_SMALL,
          method: 8,
          centralExtra: new Uint8Array(0xffff),
          localExtra: new Uint8Array(0xffff),
          comment: new Uint8Array(0xffff).fill(0x41),
        },
        { name: 'after.txt', data: LOREM, method: 8 },
      ],
      new Uint8Array(0xffff).fill(0x20),
    );
    const zip = await openZip(blobOf(archive));
    expect(zip.entries.map((e) => e.name.length)).toEqual([0xffff, 9]);
    expect(text(await zip.read(zip.entries[0]!))).toBe(text(GPX_SMALL));
    expect(text(await zip.read(zip.entries[1]!))).toBe(text(LOREM));
    // An "extra field" that is one long run of nonsense blocks must not derail anything either.
    const zip2 = await openZip(
      blobOf(rawZip([{ name: 'x', data: GPX_SMALL, centralExtra: noise(0xffff, 9) }])),
    );
    expect(zip2.entries).toHaveLength(1);
  });

  it('reads members correctly when many reads and streams run at the same time', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 60; i++) files[`m/${i}.bin`] = noise(200 + i * 977, 100 + i);
    const zip = await openZip(blobOf(zipSync(files, { level: 6 })));
    const results = await Promise.all(
      zip.entries.flatMap((entry, i) => [
        zip.read(entry).then((bytes) => Buffer.compare(bytes, files[`m/${i}.bin`]!) === 0),
        (async () => {
          const chunks: Uint8Array[] = [];
          await zip.stream(entry, (chunk) => void chunks.push(chunk.slice()));
          return Buffer.compare(concat(...chunks), files[`m/${i}.bin`]!) === 0;
        })(),
      ]),
    );
    expect(results).toHaveLength(120);
    expect(results.every(Boolean)).toBe(true);
  });

  it('treats members with the same name as separate members', async () => {
    const zip = await openZip(
      blobOf(
        rawZip([
          { name: 'run.gpx', data: strToU8('first') },
          { name: 'run.gpx', data: strToU8('second'), method: 8 },
          { name: 'run.gpx', data: strToU8('first') },
        ]),
      ),
    );
    const contents: string[] = [];
    for (const entry of zip.entries) contents.push(text(await zip.read(entry)));
    expect(contents).toEqual(['first', 'second', 'first']);
  });

  it('survives members whose "compressed" data is noise, with or without a believable size', async () => {
    const random = prng(808);
    for (let round = 0; round < 300; round++) {
      const payload = noise(1 + int(random, 400), 1000 + round);
      // Half of them start like a real deflate stream and go wrong later.
      if (round % 2) payload.set(deflateSync(LOREM).subarray(0, Math.min(payload.length, 30)));
      const archive = rawZip([
        {
          name: 'x.bin',
          data: new Uint8Array(0),
          method: 8,
          payload,
          claimUncompressed: [0, 1, payload.length, 100_000, 0xfffffffe][round % 5]!,
        },
        { name: 'fine.gpx', data: GPX_SMALL },
      ]);
      const zip = await openZip(blobOf(archive));
      const whole = await outcome(zip.read(zip.entries[0]!));
      const stream = await outcome(zip.stream(zip.entries[0]!, () => undefined));
      if ('error' in whole) expect(whole.error).toBeInstanceOf(ZipError);
      if ('error' in stream) expect(stream.error).toBeInstanceOf(ZipError);
      expect(text(await zip.read(zip.entries[1]!))).toBe(text(GPX_SMALL));
    }
  });

  it('refuses an index of absurd size instead of trying to load it', async () => {
    // Just under 4 GiB, with an end record that declares the last 3 GiB to be the index.
    const size = 4 * 1024 ** 3 - 4096;
    const directorySize = 3 * 1024 ** 3;
    const directoryOffset = size - 22 - directorySize;
    const blob = new SparseBlob(size, [
      { at: directoryOffset, bytes: centralRecord({ name: 'a.gpx', data: GPX_SMALL }, 0) },
      { at: size - 22, bytes: endRecord(1, directorySize, directoryOffset) },
    ]);
    const opened = await outcome(openZip(blob.asBlob()));
    expect('error' in opened && opened.error).toBeInstanceOf(ZipError);
    expect(String('error' in opened && opened.error)).toMatch(/index .* damaged or too large/);
    expect(blob.bytesRequested).toBeLessThan(1024 * 1024);

    // An index of a sane size in the same giant file is read without complaint.
    const small = centralRecord({ name: 'a.gpx', data: GPX_SMALL }, 0);
    const sane = new SparseBlob(size, [
      { at: 0, bytes: localRecord({ name: 'a.gpx', data: GPX_SMALL }) },
      { at: size - 22 - small.length, bytes: small },
      { at: size - 22, bytes: endRecord(1, small.length, size - 22 - small.length) },
    ]);
    const zip = await openZip(sane.asBlob());
    expect(text(await zip.read(zip.entries[0]!))).toBe(text(GPX_SMALL));
  });

  it('quotes hostile member names briefly and without control characters', async () => {
    const names = [
      'evil\0name\r\n\u001b[31m.gpx',
      `${'x'.repeat(60_000)}/run.gpx`,
      `${'🏃'.repeat(200)}.gpx`,
      'ordinary/run.gpx',
    ];
    const zip = await openZip(
      blobOf(rawZip(names.map((name) => ({ name, data: GPX_SMALL, flags: 0x0801 })))),
    );
    // The entries keep their names exactly; only what is said about them is made presentable.
    expect(zip.entries.map((e) => e.name)).toEqual(names);
    const messages: string[] = [];
    for (const entry of zip.entries) {
      const result = await outcome(zip.read(entry));
      const message = 'error' in result ? (result.error as Error).message : 'no error';
      expect(message).toMatch(/\.gpx" is password-protected and cannot be read$/);
      expect(message.length).toBeLessThan(140);
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      // No half characters either: the text survives a round trip through UTF-8 unchanged.
      expect(new TextDecoder().decode(new TextEncoder().encode(message))).toBe(message);
      messages.push(message);
    }
    expect(messages[3]).toBe('"ordinary/run.gpx" is password-protected and cannot be read');
    expect(messages[1]).toMatch(/^"…x+\/run\.gpx" /);
  });

  it('still reads a member that is larger than the index says, within reason', async () => {
    // 20 MB where the index says 100 bytes (or nothing): sloppy, not dangerous. What is NOT
    // forgiven is tested with a real bomb further down, through importFiles.
    const twentyMegabytes = 20 * 1024 * 1024;
    const zip = await openZip(
      blobOf(
        rawZip(
          [100, 0, twentyMegabytes - 1, twentyMegabytes + 1].map((claim, i) => ({
            name: `sloppy-${i}.bin`,
            data: new Uint8Array(0),
            method: 8,
            payload: deflatedZeros(twentyMegabytes),
            claimUncompressed: claim,
          })),
        ),
      ),
    );
    for (const entry of zip.entries) {
      const bytes = await zip.read(entry);
      expect(bytes, entry.name).toHaveLength(twentyMegabytes);
      expect(bytes[0]! | bytes[twentyMegabytes >> 1]! | bytes[twentyMegabytes - 1]!).toBe(0);
    }
  });

  it('passes on whatever a stream consumer throws, even when it is not an Error', async () => {
    const zip = await openZip(blobOf(rawZip([{ name: 'a', data: LOREM, method: 8 }])));
    for (const thrown of ['a string', 0, null, undefined, { odd: true }]) {
      const result = await outcome(
        zip.stream(zip.entries[0]!, () => {
          throw thrown;
        }),
      );
      expect('error' in result).toBe(true);
      expect((result as { error: unknown }).error).toBe(thrown);
    }
  });

  it('opens an archive of 100 000 members at a cost in proportion to their number', async () => {
    const archiveOf = (members: number): Blob => {
      const locals = new Bytes();
      const centrals = new Bytes();
      for (let i = 0; i < members; i++) {
        const name = strToU8(`activities/${i}.gpx`);
        const offset = locals.length;
        locals.u32(0x04034b50).u16(20).u16(0).u16(0).u32(0).u32(0).u32(1).u32(1);
        locals
          .u16(name.length)
          .u16(0)
          .put(name)
          .put([i & 0xff]);
        centrals.u32(0x02014b50).u16(20).u16(20).u16(0).u16(0).u32(0).u32(0).u32(1).u32(1);
        centrals.u16(name.length).u16(0).u16(0).u16(0).u16(0).u32(0).u32(offset).put(name);
      }
      return blobOf(
        locals.done(),
        centrals.done(),
        // The 16-bit count cannot hold 100 000; writers either wrap it or pin it at 0xFFFF.
        endRecord(0xffff, centrals.length, locals.length),
      );
    };
    const count = 102_400;
    const archive = archiveOf(count);
    // 64 times the members, about 64 times the work of reading the index: checking each name
    // against all the others would make it 64 x 64 times.
    const grown = await growth(
      [count / 64, count],
      (members) => (members === count ? archive : archiveOf(members)),
      openZip,
      2,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
    const zip = await openZip(archive);
    expect(zip.entries).toHaveLength(count);
    expect(zip.entries[count - 1]!.name).toBe(`activities/${count - 1}.gpx`);
    expect(await zip.read(zip.entries[77_777]!)).toEqual(Uint8Array.of(77_777 & 0xff));
  });
});

// ---------------------------------------------------------------------------------------------
// Sniffing, text decoding, gunzip
// ---------------------------------------------------------------------------------------------

const gpxDoc = (...names: string[]) =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="hostile">' +
  names.map((n) => `<trk><name>${n}</name><trkseg/></trk>`).join('') +
  '</gpx>\n';

const tcxDoc = (id: string) =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<TrainingCenterDatabase><Activities>' +
  `<Activity Sport="Running"><Id>${id}</Id></Activity></Activities></TrainingCenterDatabase>\n`;

describe('sniffing and unpacking under attack', () => {
  it('never throws on noise or on mutated files of every kind, and always gives a reason', () => {
    const seeds: Uint8Array[] = [
      strToU8(gpxDoc('a')),
      strToU8(tcxDoc('b')),
      richFit(6),
      gzipSync(strToU8(gpxDoc('c'))),
      gzipSync(richFit(6)),
      zipSync({ 'a.gpx': strToU8(gpxDoc('d')) }),
      Uint8Array.of(0xff, 0xfe, ...strToU8('<\0g\0p\0x\0>\0')),
      Uint8Array.of(0xef, 0xbb, 0xbf, ...strToU8(gpxDoc('e'))),
    ];
    const random = prng(0x5a1ff);
    const probe = (bytes: Uint8Array): void => {
      const format = sniffFormat(bytes);
      expect(['zip', 'gzip', 'fit', 'gpx', 'tcx', 'unknown']).toContain(format);
      expect(describeUnsupported(bytes).length).toBeGreaterThan(5);
      expect(typeof decodeText(bytes)).toBe('string');
      const parsed = parseActivityBytes(bytes, 'fuzz.bin.gz');
      // Exactly one of the two: activities, or the reason there are none.
      expect(parsed.activities.length > 0).toBe(parsed.reason === undefined);
      if (parsed.reason !== undefined) expect(parsed.reason.length).toBeGreaterThan(5);
    };
    let mutatedMs = 0;
    let seedMs = 0;
    for (let round = 0; round < 1600; round++) {
      const seed = seeds[round % seeds.length]!;
      const bytes = round % 8 === 7 ? noise(int(random, 300), round) : mutate(seed, random);
      const before = cpuMs();
      expect(() => probe(bytes), `round ${round}`).not.toThrow();
      const between = cpuMs();
      probe(seed);
      seedMs += cpuMs() - between;
      mutatedMs += between - before;
    }
    // Looking at a damaged file costs about what looking at the file it was made from costs.
    expect(mutatedMs).toBeLessThan(seedMs * 10);
  });

  it('unpacks or refuses a gzip file cut at any byte, without throwing', () => {
    const packed = gzipSync(strToU8(gpxDoc('one', 'two', 'three')));
    const full = text(strToU8(gpxDoc('one', 'two', 'three')));
    let longest = 0;
    for (let cut = 0; cut <= packed.length; cut++) {
      const result = gunzip(packed.subarray(0, cut));
      if (result.ok) {
        // Whatever comes out is a prefix of the truth, and it only ever grows.
        expect(full.startsWith(text(result.bytes)), `cut ${cut}`).toBe(true);
        expect(result.bytes.length).toBeGreaterThanOrEqual(longest);
        longest = result.bytes.length;
      } else {
        expect(result.reason).toMatch(/damaged or empty/);
      }
      expect(() => parseActivityBytes(packed.subarray(0, cut), 'cut.gpx.gz')).not.toThrow();
    }
    expect(longest).toBe(full.length);
  });

  it('reads gzip files with every optional header part, alone and combined', () => {
    const payload = strToU8(gpxDoc('with header extras'));
    const plain = gzipSync(payload);
    const deflated = plain.subarray(10); // deflate data + CRC + length
    for (let flags = 0; flags < 32; flags++) {
      const header = [0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3];
      if (flags & 4) header.push(5, 0, 1, 2, 3, 4, 5); // FEXTRA: length + data
      if (flags & 8) header.push(...strToU8('morning run.gpx'), 0); // FNAME
      if (flags & 16) header.push(...strToU8('a comment'), 0); // FCOMMENT
      if (flags & 2) header.push(0x12, 0x34); // FHCRC (not verified by anyone)
      const result = gunzip(concat(Uint8Array.from(header), deflated));
      expect(result.ok, `flags ${flags}`).toBe(true);
      if (result.ok) expect(text(result.bytes)).toBe(text(payload));
    }
  });

  it('unpacks a file made of thousands of gzip members (appended logs) completely', async () => {
    const line = (i: number) => `<trkpt lat="48.${i}" lon="16.${i}"/>\n`;
    const appended = (count: number): { packed: Uint8Array; expected: string } => {
      const members: Uint8Array[] = [];
      let expected = '';
      for (let i = 0; i < count; i++) {
        members.push(gzipSync(strToU8(line(i))));
        expected += line(i);
      }
      return { packed: concat(...members), expected };
    };
    const whole = appended(6400);
    const result = gunzip(whole.packed);
    expect(result.ok).toBe(true);
    if (result.ok) expect(text(result.bytes)).toBe(whole.expected);
    // Each member costs its own size, however many came before it: 64 times the members take
    // about 64 times the work, not 64 x 64 times.
    const grown = await growth(
      [100, 6400],
      (count) => (count === 6400 ? whole.packed : appended(count).packed),
      (packed) => gunzip(packed),
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  });

  it('builds its decompression bombs correctly (a check of the test helper)', () => {
    for (const length of [0, 1, 2, 3, 257, 258, 259, 260, 517, 100_000]) {
      const unpacked = inflateSync(deflatedZeros(length));
      expect(unpacked, `${length} zeros`).toHaveLength(length);
      expect(unpacked.every((b) => b === 0)).toBe(true);
    }
  });

  it('stops a decompression bomb at the limit instead of unpacking it', () => {
    // 300 MB of zeros in a gzip file of 2 MB. Nothing near that may be unpacked for a 1 MB limit.
    const bomb = concat(
      Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3),
      zeroBomb(),
      new Uint8Array(8),
    );
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    // What was unpacked shows in how much of the file the unpacker was handed. It gets the file
    // in pieces of 64 KiB, of which this one has more than twenty, each good for ten megabytes
    // of zeros: the first is over the limit already, and no second one may follow.
    expect(bomb.length / (64 * 1024)).toBeGreaterThan(20);
    const handedOver = vi.spyOn(Gunzip.prototype, 'push');
    try {
      const result = gunzip(bomb, 1024 * 1024);
      expect(handedOver).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        ok: false,
        reason: 'Too large to import (over 1 MB once unpacked)',
        tooLarge: true,
      });
    } finally {
      handedOver.mockRestore();
    }
  });

  it('gives up quickly on a gzip header whose file name or comment never ends', async () => {
    // A gzip header may carry a file name (flag 8) and a comment (flag 16), each ended by a zero
    // byte. Without that zero the unpacker used to keep everything it was given and search all of
    // it again for every 64 KB piece: 16 MB took nine seconds, and four times as long for twice
    // the size. One flipped bit in the flags byte of a large download is enough to get there.
    const DAMAGED = 'Could not be unpacked (the .gz file is damaged or empty)';
    const SIZE = 16 * 1024 * 1024;
    const endless = (flags: number, size = SIZE) => {
      const bytes = new Uint8Array(size).fill(0x41);
      bytes.set([0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3]);
      return bytes;
    };
    const healthy = strToU8(gpxDoc('before the damage'));
    for (const flags of [8, 16, 24]) {
      expect(gunzip(endless(flags)), `flags ${flags}`).toEqual({ ok: false, reason: DAMAGED });
      // Behind a healthy stream the same damage costs only itself: what came before is kept.
      const salvaged = gunzip(concat(gzipSync(healthy), endless(flags)));
      expect(salvaged.ok && text(salvaged.bytes), `flags ${flags}`).toBe(text(healthy));
      // "Quickly" is the opposite of what is described above: 64 times the size must cost about
      // 64 times as much, not 64 x 64 times.
      const grown = await growth(
        [SIZE / 64, SIZE],
        (size) => endless(flags, size),
        (bytes) => gunzip(bytes),
        2,
      );
      expect(grown.ratio, `flags ${flags}`).toBeLessThan(proportional(64));
    }
    expect(parseActivityBytes(endless(8), 'endless.gpx.gz')).toEqual({
      activities: [],
      reason: DAMAGED,
    });

    // The guard is against names without an end, not against long ones: half a megabyte of file
    // name is absurd but valid, and what follows it is still unpacked.
    const packed = gzipSync(healthy);
    const longName = concat(
      Uint8Array.of(0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 3),
      new Uint8Array(500_000).fill(0x61),
      Uint8Array.of(0),
      packed.subarray(10),
    );
    const named = gunzip(longName);
    expect(named.ok && text(named.bytes)).toBe(text(healthy));
  });

  it('unpacks a healthy gzip file of several megabytes to the last byte', () => {
    // The counterpart of the test above: whatever protects against streams that produce nothing
    // must not cut short one that simply is long. Noise does not compress, so the packed file is
    // as large as the data; level 0 stores it as it is, level 6 goes through the Huffman decoder.
    const data = noise(3_000_000, 77);
    for (const level of [0, 6] as const) {
      const packed = gzipSync(data, { level });
      expect(packed.length).toBeGreaterThan(2_900_000);
      const result = gunzip(packed);
      expect(result.ok, `level ${level}`).toBe(true);
      if (!result.ok) continue;
      expect(result.bytes, `level ${level}`).toHaveLength(data.length);
      // Compared in one go: a per-element comparison of three million bytes would take seconds.
      expect(Buffer.compare(result.bytes, data), `level ${level}`).toBe(0);
    }
  });

  it('is not fooled or slowed down by text built to trip the root-element search', async () => {
    // Each text at `n` 64ths of its full length.
    const tricky: ((n: number) => string)[] = [
      (n) => '<' + 'a'.repeat(250 * n),
      (n) => '<a:'.repeat(80 * n),
      (n) => '<' + 'gpx'.repeat(80 * n),
      (n) => '<!doctype' + ' '.repeat(250 * n),
      (n) => ('<' + 'x-'.repeat(40) + ':').repeat(3 * n),
      (n) => '<?xml' + ' encoding'.repeat(24 * n),
      (n) => '<?xml version="1.0" encoding="' + 'x'.repeat(5 * n) + '"?>',
      (n) => '<gpx'.repeat(63 * n),
      (n) => '\ufeff'.repeat(80 * n) + '<gpx>',
    ];
    for (const build of tricky) {
      const t = build(64);
      const bytes = strToU8(t);
      expect(() => sniffFormat(bytes)).not.toThrow();
      expect(() => describeUnsupported(bytes)).not.toThrow();
      expect(decodeText(Uint8Array.of(...bytes, 0xff))).toContain(t.slice(1, 50));
      // A search that backs up over what it has read costs 64 x 64 times more for 64 times
      // the text; looking at it once costs 64 times more at most.
      const grown = await growth(
        [1, 64],
        (n) => strToU8(build(n)),
        (text) => {
          sniffFormat(text);
          describeUnsupported(text);
          decodeText(text);
        },
      );
      expect(grown.ratio, t.slice(0, 20)).toBeLessThan(proportional(64));
    }
    expect(sniffFormat(strToU8('<gpxx><gpx-data><ns:gpxfile>'))).toBe('unknown');
    expect(sniffFormat(strToU8('<' + 'a'.repeat(100) + ':gpx>'))).toBe('gpx');
  });

  it('decodes text in a declared encoding only when that encoding can be trusted', () => {
    const latin = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
    // Not UTF-8, declared as Latin-1: the declaration is used.
    expect(decodeText(latin('<?xml version="1.0" encoding="iso-8859-1"?><n>Z\xfcrich</n>'))).toBe(
      '<?xml version="1.0" encoding="iso-8859-1"?><n>Zürich</n>',
    );
    // Labels that select UTF-16 for bytes that are plainly not UTF-16 would turn the whole file
    // into CJK noise; coordinates must stay readable whatever the declaration says.
    for (const label of [
      'unicode',
      'utf-16',
      'UTF-16LE',
      'utf-16be',
      'ucs-2',
      'csUnicode',
      'unicodeFEFF',
    ]) {
      const doc = `<?xml version="1.0" encoding="${label}"?><gpx><trkpt lat="48.2" lon="16.4"/><name>caf\xe9</name></gpx>`;
      const decoded = decodeText(latin(doc));
      expect(decoded, label).toContain('<trkpt lat="48.2" lon="16.4"/>');
    }
    // Encodings that exist only to be refused ("replacement") or that nobody knows fall back.
    for (const label of ['iso-2022-kr', 'hz-gb-2312', 'x-nonsense', 'utf-7']) {
      const doc = `<?xml version="1.0" encoding="${label}"?><gpx><trkpt lat="1" lon="2"/>\xe9</gpx>`;
      expect(decodeText(latin(doc)), label).toContain('<trkpt lat="1" lon="2"/>');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// importFiles
// ---------------------------------------------------------------------------------------------

interface Recorder {
  sink: ImportSink;
  activities: { parsed: ParsedActivity; source: SourceKind }[];
  skips: ImportSkip[];
  progress: ImportProgress[];
}

function recorder(overrides: Partial<ImportSink> = {}): Recorder {
  const rec: Recorder = {
    activities: [],
    skips: [],
    progress: [],
    sink: {
      activity(parsed, source) {
        rec.activities.push({ parsed, source });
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

function file(name: string, content: string | Uint8Array): ImportFile {
  const bytes = typeof content === 'string' ? strToU8(content) : content;
  return { name, blob: new Blob([bytes.slice()]) };
}

/** Every reason shown to the user has to be a short, single-line sentence. */
function expectFriendlySkips(skips: ImportSkip[]): void {
  for (const skip of skips) {
    expect(typeof skip.name).toBe('string');
    expect(skip.reason.length, skip.reason).toBeGreaterThan(5);
    expect(skip.reason.length, skip.reason).toBeLessThan(400);
    expect(skip.reason, skip.reason).not.toMatch(/[\n\r\0]|undefined|\[object|NaN/);
  }
}

describe('importFiles under attack', () => {
  it('accounts for every file of 600 mutated batches: an activity or a reason, never silence', async () => {
    const archive = zipSync({
      'runs/a.gpx': strToU8(gpxDoc('zipped a')),
      'runs/b.fit': richFit(5),
      'runs/c.tcx.gz': gzipSync(strToU8(tcxDoc('zipped c'))),
      'notes.txt': strToU8('not an activity'),
    });
    const seeds: [string, Uint8Array][] = [
      ['plain.gpx', strToU8(gpxDoc('plain'))],
      ['watch.fit', richFit(6)],
      ['course.tcx', strToU8(tcxDoc('course'))],
      ['packed.gpx.gz', gzipSync(strToU8(gpxDoc('packed')))],
      ['packed.fit.gz', gzipSync(richFit(4))],
      ['bundle.zip', archive],
    ];
    const random = prng(0x1a907);
    const sound = seeds.map(([name, bytes]) => file(name, bytes));
    let mutatedMs = 0;
    let soundMs = 0;
    for (let round = 0; round < 600; round++) {
      const files = seeds.map(([name, bytes]) => file(name, mutate(bytes, random)));
      const rec = recorder();
      const before = cpuMs();
      await expect(importFiles(files, rec.sink), `round ${round}`).resolves.toBeUndefined();
      const between = cpuMs();
      await importFiles(sound, recorder().sink);
      soundMs += cpuMs() - between;
      mutatedMs += between - before;
      expectFriendlySkips(rec.skips);
      for (const [name] of seeds) {
        const mentioned =
          rec.skips.some((s) => s.name === name || s.name.startsWith(`${name}/`)) ||
          // Activities carry no file name; count them by where the progress events put them.
          rec.activities.length > 0;
        expect(mentioned, `round ${round}: ${name}`).toBe(true);
      }
      // Stricter: per top-level file, something must have happened between its progress event
      // and the next one. Replay the batch one file at a time to check exactly that.
      if (round % 20 === 0) {
        for (const f of files) {
          const single = recorder();
          await importFiles([f], single.sink);
          expect(
            single.activities.length + single.skips.length,
            `${round}: ${f.name}`,
          ).toBeGreaterThan(0);
          expect(single.progress[0]).toEqual({ label: `Reading ${f.name}`, done: 0, total: 1 });
          expect(single.progress.at(-1)).toEqual({ label: 'Import finished', done: 1, total: 1 });
        }
      }
      expect(rec.progress.filter((p) => p.total === files.length).map((p) => p.done)).toEqual([
        0, 1, 2, 3, 4, 5, 6,
      ]);
    }
    // Importing the damaged files costs about what importing the files they were made from
    // costs, done right after each batch.
    expect(mutatedMs).toBeLessThan(soundMs * 10);
  });

  it('gets through thousands of small files without slowing down', async () => {
    const batch = (count: number): ImportFile[] => {
      const files: ImportFile[] = [];
      for (let i = 0; i < count; i++) {
        files.push(
          i % 3 === 0
            ? file(`${i}.gpx`, gpxDoc(`run ${i}`))
            : i % 3 === 1
              ? file(`${i}.fit`, richFit(3))
              : file(`${i}.txt`, `note ${i}`),
        );
      }
      return files;
    };
    const COUNT = 3072;
    const files = batch(COUNT);
    const rec = recorder();
    await importFiles(files, rec.sink);
    expect(rec.activities).toHaveLength((COUNT * 2) / 3);
    expect(rec.skips).toHaveLength(COUNT / 3);
    expect(rec.progress.map((p) => p.done)).toEqual(Array.from({ length: COUNT + 1 }, (_, i) => i));
    // "Without slowing down": the last file costs what the first did. 64 times the files then
    // cost about 64 times as much; if each cost more than the one before, 64 x 64 times.
    const grown = await growth(
      [COUNT / 64, COUNT],
      (count) => (count === COUNT ? files : batch(count)),
      (list) => importFiles(list, recorder().sink),
      2,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  });

  it('imports a ZIP of thousands of members and reports each unusable one by its path', async () => {
    const archiveOf = (count: number): ImportFile[] => {
      const members: Record<string, Uint8Array> = {};
      for (let i = 0; i < count; i++) {
        members[`export/activities/${i}.${i % 5 === 0 ? 'json' : 'gpx'}`] =
          i % 5 === 0 ? strToU8(`{"id":${i}}`) : strToU8(gpxDoc(`m${i}`));
      }
      return [file('garmin.zip', zipSync(members, { level: 1 }))];
    };
    const COUNT = 2560;
    const archive = archiveOf(COUNT);
    const rec = recorder();
    await importFiles(archive, rec.sink);
    // The work grows with the number of members, not with its square.
    const grown = await growth(
      [COUNT / 64, COUNT],
      (count) => (count === COUNT ? archive : archiveOf(count)),
      (list) => importFiles(list, recorder().sink),
      2,
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
    expect(rec.activities).toHaveLength((COUNT * 4) / 5);
    expect(rec.skips).toHaveLength(COUNT / 5);
    expect(rec.skips[1]).toEqual({
      name: 'garmin.zip/export/activities/5.json',
      reason: 'Not a GPX, TCX or FIT file',
    });
    expect(rec.activities.map((a) => a.parsed.name).slice(0, 4)).toEqual(['m1', 'm2', 'm3', 'm4']);
  });

  it('handles archives inside archives, packed archives and members of every size class', async () => {
    const bigGpx = strToU8(gpxDoc('big gpx') + '<!-- ' + 'x'.repeat(1_200_000) + ' -->');
    const bigFit = (() => {
      const fit = new Fit().def(0, RECORD, TLL);
      for (let i = 0; i < 90_000; i++) fit.msg(0, sample(i));
      return fit.file();
    })();
    expect(bigFit.length).toBeGreaterThan(1024 * 1024);
    const bigNoise = noise(1_300_000, 4);
    const archive = zipSync(
      {
        'big.gpx': bigGpx,
        'big.fit': bigFit,
        'big.fit.gz': gzipSync(bigFit),
        'big.gpx.gz': [gzipSync(strToU8(gpxDoc('big gz') + ' '.repeat(3_000_000))), { level: 0 }],
        'video.mov': [bigNoise, { level: 0 }],
        'inner.zip': zipSync({ 'x.gpx': strToU8(gpxDoc('nested')) }),
        'big-inner.zip': [zipSync({ 'n.bin': [bigNoise, { level: 0 }] }), { level: 0 }],
        'twice.gpx.gz.gz': gzipSync(gzipSync(strToU8(gpxDoc('twice')))),
      },
      { level: 6 },
    );
    const rec = recorder();
    await importFiles(
      [
        file('all.zip', archive),
        file('archive.zip.gz', gzipSync(zipSync({ 'x.gpx': strToU8(gpxDoc('zip in gz')) }))),
      ],
      rec.sink,
    );
    expect(rec.activities.map((a) => a.parsed.name ?? a.parsed.segments[0]!.lat.length)).toEqual([
      'big gpx',
      90_000,
      90_000,
      'big gz',
    ]);
    expect(rec.skips.map((s) => s.name)).toEqual([
      'all.zip/video.mov',
      'all.zip/inner.zip',
      'all.zip/big-inner.zip',
      'all.zip/twice.gpx.gz.gz',
      'archive.zip.gz',
    ]);
    expectFriendlySkips(rec.skips);
    expect(rec.skips[1]!.reason).toMatch(/ZIP inside another archive/);
    expect(rec.skips[2]!.reason).toMatch(/ZIP inside another archive/);
    expect(rec.skips[3]!.reason).toMatch(/Compressed twice/);
  });

  it('refuses a zip bomb whose index understates its size, and imports its neighbours', async () => {
    // The index announces 2 kB; the data unpacks to 300 MB of zeros. Small enough on paper to be
    // unpacked without a second look, which is exactly what such an archive counts on.
    const bomb: Member = {
      name: 'innocent.gpx',
      data: new Uint8Array(0),
      method: 8,
      payload: zeroBomb(),
      claimUncompressed: 2000,
    };
    const archive = rawZip([
      { name: 'before.gpx', data: strToU8(gpxDoc('before')) },
      bomb,
      { name: 'after.gpx', data: strToU8(gpxDoc('after')), method: 8 },
    ]);
    const rec = recorder();
    await importFiles([file('gift.zip', archive)], rec.sink);
    expect(rec.skips).toEqual([
      {
        name: 'gift.zip/innocent.gpx',
        reason:
          '"innocent.gpx" unpacks to far more than the ZIP index says (damaged or unsafe archive)',
      },
    ]);
    expect(rec.activities.map((a) => a.parsed.name)).toEqual(['before', 'after']);
  });

  it('treats path tricks in member names as names, not as instructions', async () => {
    const archive = rawZip([
      { name: '../../etc/passwd.gpx', data: strToU8(gpxDoc('dot dot')) },
      { name: '/absolute/run.gpx', data: strToU8(gpxDoc('absolute')) },
      { name: 'C:\\Users\\me\\run.gpx', data: strToU8(gpxDoc('windows')) },
      { name: 'a//b///c.gpx', data: strToU8(gpxDoc('slashes')) },
      { name: '', data: strToU8(gpxDoc('nameless')) },
      { name: 'nul\0byte.gpx', data: strToU8(gpxDoc('nul')) },
      { name: ' ', data: strToU8('blank name, not an activity') },
      { name: '__MACOSX', data: strToU8(gpxDoc('a file, but named like the clutter folder')) },
      { name: 'x/..', data: new Uint8Array(0) },
    ]);
    const rec = recorder();
    await importFiles([file('tricky.zip', archive)], rec.sink);
    expect(rec.activities.map((a) => a.parsed.name)).toEqual([
      'dot dot',
      'absolute',
      'windows',
      'slashes',
      'nameless',
      'nul',
    ]);
    expectFriendlySkips(rec.skips);
    expect(rec.skips.map((s) => s.name)).toEqual(['tricky.zip/ ', 'tricky.zip/x/..']);
  });

  it('survives blobs that misbehave', async () => {
    const good = strToU8(gpxDoc('good'));
    const lyingSize = { size: 5000, type: '', slice: () => new Blob([]) } as unknown as Blob;
    const shortRead = {
      size: 100_000,
      type: '',
      slice: (start = 0, end = 100_000) => new Blob([good.slice(start, Math.min(end, 10))]),
      arrayBuffer: async () => good.buffer.slice(0),
    } as unknown as Blob;
    const failsLate = {
      size: 100_000,
      type: '',
      slice: () => new Blob([gzipSync(good)]),
      arrayBuffer: async () => {
        throw new DOMException('The requested file could not be read', 'NotReadableError');
      },
    } as unknown as Blob;
    const throwsOddly = {
      size: 10,
      type: '',
      slice: () => {
        throw 'a bare string'; // not an Error at all
      },
    } as unknown as Blob;
    const zipThatVanishes = (() => {
      const bytes = zipSync({ 'a.gpx': good, 'b.gpx': good });
      let reads = 0;
      return {
        size: bytes.length,
        type: '',
        slice: (start = 0, end = bytes.length) => {
          reads += 1;
          // The first reads (sniffing, the end record, the index) work; then the file is gone
          // (USB stick pulled).
          if (reads > 3) throw new DOMException('gone', 'NotFoundError');
          return new Blob([bytes.slice(start, end)]);
        },
      } as unknown as Blob;
    })();
    const rec = recorder();
    await importFiles(
      [
        { name: 'lying.gpx', blob: lyingSize },
        { name: 'short.gpx', blob: shortRead },
        { name: 'late.gpx.gz', blob: failsLate },
        { name: 'odd.gpx', blob: throwsOddly },
        { name: 'vanishing.zip', blob: zipThatVanishes },
        { name: 'null-blob.gpx', blob: null as unknown as Blob },
        file('after.gpx', good),
      ],
      rec.sink,
    );
    expectFriendlySkips(rec.skips);
    expect(rec.skips.map((s) => s.name)).toEqual([
      'lying.gpx',
      'short.gpx',
      'late.gpx.gz',
      'odd.gpx',
      'vanishing.zip/a.gpx',
      'vanishing.zip/b.gpx',
      'null-blob.gpx',
    ]);
    expect(rec.activities.map((a) => a.parsed.name)).toEqual(['good']);
    expect(rec.progress.at(-1)).toEqual({ label: 'Import finished', done: 7, total: 7 });
  });

  it('survives a sink that fails in every way a sink can', async () => {
    const failures: unknown[] = [
      new Error('quota exceeded'),
      'a string',
      undefined,
      null,
      42,
      { message: 'object with a message' },
      Object.create(null),
      new DOMException('The transaction was aborted', 'AbortError'),
      // A message that is really a stack trace, and one that goes on for pages.
      new Error('first line\n    at take (worker.js:1:1)\n\tat async importFiles'),
      new Error(`endless ${'word '.repeat(4000)}`),
    ];
    const reasons: string[] = [];
    for (const [i, failure] of failures.entries()) {
      for (const mode of ['throw', 'reject'] as const) {
        const rec = recorder();
        rec.sink.activity = (parsed, source) => {
          if (parsed.name === 'bad') {
            if (mode === 'throw') throw failure;
            return Promise.reject(failure);
          }
          rec.activities.push({ parsed, source });
        };
        const files = [
          file('one.gpx', gpxDoc('bad', 'never delivered')),
          file(
            'two.zip',
            zipSync({ 'a.gpx': strToU8(gpxDoc('bad')), 'b.gpx': strToU8(gpxDoc('ok in zip')) }),
          ),
          file('three.gpx', gpxDoc('ok')),
        ];
        await expect(
          importFiles(files, rec.sink),
          `failure ${i} (${mode})`,
        ).resolves.toBeUndefined();
        expect(rec.activities.map((a) => a.parsed.name)).toEqual(['ok in zip', 'ok']);
        expect(rec.skips.map((s) => s.name)).toEqual(['one.gpx', 'two.zip/a.gpx']);
        expectFriendlySkips(rec.skips);
        expect(rec.skips[0]!.reason).toMatch(/^Could not be imported/);
        expect(rec.skips[1]!.reason).toBe(rec.skips[0]!.reason);
        if (mode === 'throw') reasons.push(rec.skips[0]!.reason);
      }
    }
    // Real messages are quoted, on one line and at a readable length; anything else thrown has
    // no message worth showing.
    expect(reasons.slice(0, 9)).toEqual([
      'Could not be imported (quota exceeded)',
      'Could not be imported (a string)',
      'Could not be imported',
      'Could not be imported',
      'Could not be imported',
      'Could not be imported (object with a message)',
      'Could not be imported',
      'Could not be imported (The transaction was aborted)',
      'Could not be imported (first line at take (worker.js:1:1) at async importFiles)',
    ]);
    expect(reasons[9]).toMatch(/^Could not be imported \(endless (word )+w?o?r?d?…\)$/);
    expect(reasons[9]).toHaveLength('Could not be imported ()'.length + 200);
  });

  it('stops at once when cancelled while the sink is busy storing an activity', async () => {
    let cancelled = false;
    const stored: string[] = [];
    const rec = recorder({
      cancelled: () => cancelled,
      async activity(parsed) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        stored.push(parsed.name ?? '?');
        if (parsed.name === 'b1') cancelled = true; // "Cancel" arrives during this write
      },
    });
    await importFiles(
      [
        file('a.gpx', gpxDoc('a1')),
        file('b.zip', zipSync({ '1.gpx': strToU8(gpxDoc('b1')), '2.gpx': strToU8(gpxDoc('b2')) })),
        file('c.gpx', gpxDoc('c1')),
      ],
      rec.sink,
    );
    expect(stored).toEqual(['a1', 'b1']);
    expect(rec.skips).toEqual([]);
    expect(rec.progress.some((p) => p.label === 'Import finished')).toBe(false);
  });

  it('copes with odd file names', async () => {
    const names = ['', ' ', '.gpx', 'a/b\\c.gpx', 'x'.repeat(5000), '🏃.gpx', 'CON', '%00.gpx'];
    const rec = recorder();
    await importFiles(
      names.flatMap((name) => [file(name, gpxDoc('named')), file(name, 'junk')]),
      rec.sink,
    );
    expect(rec.activities).toHaveLength(names.length);
    expect(rec.skips.map((s) => s.name)).toEqual(names);
    expect(rec.progress.slice(0, -1).map((p) => p.label)).toEqual(
      names.flatMap((name) => [`Reading ${name}`, `Reading ${name}`]),
    );
  });

  it('never calls the sink again after the import has returned', async () => {
    const rec = recorder();
    let returned = false;
    const guard =
      <T extends unknown[]>(fn: (...args: T) => void) =>
      (...args: T) => {
        expect(returned).toBe(false);
        fn(...args);
      };
    rec.sink.skip = guard(rec.sink.skip);
    rec.sink.progress = guard(rec.sink.progress);
    await importFiles(
      [
        file('a.zip', zipSync({ 'a.gpx': strToU8(gpxDoc('a')), 'b.bin': noise(2_000_000, 1) })),
        file('b.gpx.gz', gzipSync(strToU8(gpxDoc('b')))),
      ],
      rec.sink,
    );
    returned = true;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rec.activities).toHaveLength(2);
  });
});

// Kept last: it checks that the stand-ins above were really the ones in use.
describe('test isolation', () => {
  it('ran against the stand-in XML parsers', async () => {
    const zip: ZipArchive = await openZip(blobOf(zipSync({ 'a.gpx': strToU8(gpxDoc('iso')) })));
    expect(zip.entries).toHaveLength(1);
    const parsed = parseActivityBytes(strToU8(gpxDoc('iso')));
    expect(parsed.activities).toEqual([
      { name: 'iso', segments: [{ lat: [48.1, 48.2], lng: [11.5, 11.6] }] },
    ]);
  });
});
