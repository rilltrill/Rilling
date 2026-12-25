import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedActivity } from '../../types';
import { growth, proportional } from '../../__tests__/cost';
import { parseFit } from '../fit';
import { sportFromFit } from '../sport';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// sport.ts belongs to another module with its own tests. Here a tiny stand-in keeps these tests
// about the decoder: FIT sport 1 = running (sub-sport 14 = trail), 2 = cycling, the rest "other".
vi.mock('../sport', () => ({
  sportFromFit: vi.fn((sport: number | undefined, subSport?: number) => {
    if (sport === undefined) return undefined;
    if (sport === 1) return subSport === 14 ? 'trail-run' : 'run';
    return sport === 2 ? 'ride' : 'other';
  }),
  sportFromLabel: vi.fn(() => undefined),
}));

// ---------------------------------------------------------------------------------------------
// A small FIT encoder, just enough to produce every structure the decoder has to cope with.
// ---------------------------------------------------------------------------------------------

const FIT_EPOCH_S = 631065600;
const INVALID_POSITION = 0x7fffffff;
const MSG_SPORT = 12;
const MSG_SESSION = 18;
const MSG_RECORD = 20;

type FieldType = 'u8' | 'u16' | 'u32' | 's32' | 'pad';
/** [field number, type, size in bytes (only for 'pad', or to declare an unusual size)] */
type FieldSpec = [num: number, type: FieldType, size?: number];

const WIDTH: Record<FieldType, number> = { u8: 1, u16: 2, u32: 4, s32: 4, pad: 0 };
/** FIT base type codes, written into definitions for completeness (the decoder ignores them). */
const BASE_TYPE: Record<FieldType, number> = {
  u8: 0x00,
  u16: 0x84,
  u32: 0x86,
  s32: 0x85,
  pad: 0x0d,
};

interface Definition {
  fields: FieldSpec[];
  bigEndian: boolean;
  developerSizes: number[];
}

/** FIT's CRC-16, as given in the SDK documentation. */
function crc16(bytes: readonly number[]): number {
  const table = [
    0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401,
    0x5000, 0x9c01, 0x8801, 0x4400,
  ];
  let crc = 0;
  for (const b of bytes) {
    let tmp = table[crc & 0xf]!;
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ table[b & 0xf]!;
    tmp = table[crc & 0xf]!;
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ table[(b >> 4) & 0xf]!;
  }
  return crc;
}

function intBytes(value: number, width: number, bigEndian: boolean): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(width * 8, BigInt(Math.round(value)));
  for (let i = 0; i < width; i++) {
    out.push(Number(v & 0xffn));
    v >>= 8n;
  }
  return bigEndian ? out.reverse() : out;
}

class FitWriter {
  private messages: number[] = [];
  private defs = new Map<number, Definition>();

  /** Write a definition message for local type `local`. */
  define(
    local: number,
    global: number,
    fields: FieldSpec[],
    opts: { bigEndian?: boolean; developerSizes?: number[] } = {},
  ): this {
    const bigEndian = opts.bigEndian ?? false;
    const developerSizes = opts.developerSizes ?? [];
    this.defs.set(local, { fields, bigEndian, developerSizes });
    this.messages.push(0x40 | (developerSizes.length ? 0x20 : 0) | local);
    this.messages.push(0, bigEndian ? 1 : 0, ...intBytes(global, 2, bigEndian), fields.length);
    for (const [num, type, size] of fields)
      this.messages.push(num, size ?? WIDTH[type], BASE_TYPE[type]);
    if (developerSizes.length) {
      this.messages.push(developerSizes.length);
      // developer field: field number, size, developer data index
      developerSizes.forEach((size, i) => this.messages.push(i, size, 0));
    }
    return this;
  }

  /** Write a data message with a normal header. `values` follow the definition's field order. */
  data(local: number, values: number[]): this {
    this.messages.push(local);
    return this.fieldBytes(local, values);
  }

  /** Write a data message with a compressed-timestamp header (local type 0-3, offset 0-31). */
  compressed(local: number, timeOffset: number, values: number[]): this {
    this.messages.push(0x80 | (local << 5) | (timeOffset & 0x1f));
    return this.fieldBytes(local, values);
  }

  raw(...bytes: number[]): this {
    this.messages.push(...bytes);
    return this;
  }

  /** Header + messages + CRC. `dataSize` overrides what the header claims. */
  file(opts: { headerSize?: 12 | 14; dataSize?: number; crc?: boolean } = {}): Uint8Array {
    const headerSize = opts.headerSize ?? 14;
    const header = [
      headerSize,
      0x20, // protocol version 2.0
      ...intBytes(2132, 2, false), // profile version
      ...intBytes(opts.dataSize ?? this.messages.length, 4, false),
      0x2e,
      0x46,
      0x49,
      0x54, // ".FIT"
    ];
    if (headerSize === 14) header.push(...intBytes(crc16(header), 2, false));
    const body = [...header, ...this.messages];
    const crc = opts.crc === false ? [] : intBytes(crc16(body), 2, false);
    return Uint8Array.from([...body, ...crc]);
  }

  private fieldBytes(local: number, values: number[]): this {
    const def = this.defs.get(local);
    if (!def) throw new Error(`test bug: local type ${local} is not defined`);
    def.fields.forEach(([, type, size], i) => {
      if (type === 'pad') this.messages.push(...new Array<number>(size ?? 0).fill(0));
      else this.messages.push(...intBytes(values[i] ?? 0, WIDTH[type], def.bigEndian));
    });
    for (const size of def.developerSizes)
      this.messages.push(...new Array<number>(size).fill(0xab));
    return this;
  }
}

const semicircles = (degrees: number) => Math.round((degrees * 2 ** 31) / 180);
/** FIT timestamp (seconds since the FIT epoch) for an ISO date. */
const fitTime = (iso: string) => Date.parse(iso) / 1000 - FIT_EPOCH_S;
const unix = (iso: string) => Date.parse(iso) / 1000;

/** timestamp, lat, lng: the usual record layout. */
const RECORD_FIELDS: FieldSpec[] = [
  [253, 'u32'],
  [0, 's32'],
  [1, 's32'],
];
/** timestamp, start_time, sport, sub_sport, total_timer_time, total_distance */
const SESSION_FIELDS: FieldSpec[] = [
  [253, 'u32'],
  [2, 'u32'],
  [5, 'u8'],
  [6, 'u8'],
  [8, 'u32'],
  [9, 'u32'],
];

const T0 = '2026-05-01T06:30:00Z';

/** A record data-message value list for point `i` of a small walk heading north-east. */
function recordValues(i: number, t0 = fitTime(T0)): number[] {
  return [t0 + i, semicircles(48.1 + i * 0.0001), semicircles(11.5 + i * 0.0002)];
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

function only(activities: ParsedActivity[]): ParsedActivity {
  expect(activities).toHaveLength(1);
  return activities[0]!;
}

function pointCount(activities: ParsedActivity[]): number {
  return activities[0]?.segments[0]?.lat.length ?? 0;
}

beforeEach(() => {
  vi.mocked(sportFromFit).mockClear();
});

// ---------------------------------------------------------------------------------------------

describe('parseFit', () => {
  it('decodes records into one segment with degrees and epoch seconds', () => {
    const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
    for (let i = 0; i < 4; i++) w.data(0, recordValues(i));
    const activity = only(parseFit(w.file()));

    expect(activity.detail).toBe('full');
    expect(activity.segments).toHaveLength(1);
    const seg = activity.segments[0]!;
    expect(seg.lat).toHaveLength(4);
    expect(seg.lat[0]).toBeCloseTo(48.1, 6);
    expect(seg.lng[0]).toBeCloseTo(11.5, 6);
    expect(seg.lat[3]).toBeCloseTo(48.1003, 6);
    expect(seg.lng[3]).toBeCloseTo(11.5006, 6);
    expect(seg.time).toEqual([0, 1, 2, 3].map((i) => unix(T0) + i));
    expect(activity.startTime).toBe(Date.parse(T0));
    // Nothing in the file names a sport, a distance or a duration.
    expect(activity.sport).toBeUndefined();
    expect(activity.distanceM).toBeUndefined();
    expect(activity.durationS).toBeUndefined();
    expect(activity.sourceId).toBeUndefined();
    expect(sportFromFit).not.toHaveBeenCalled();
  });

  it('handles southern and western coordinates (negative semicircles)', () => {
    const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
    w.data(0, [fitTime(T0), semicircles(-33.8688), semicircles(-70.6693)]);
    w.data(0, [fitTime(T0) + 1, semicircles(-33.8689), semicircles(-70.6694)]);
    const seg = only(parseFit(w.file())).segments[0]!;
    expect(seg.lat[0]).toBeCloseTo(-33.8688, 6);
    expect(seg.lng[0]).toBeCloseTo(-70.6693, 6);
  });

  it('reads the legacy 12-byte header as well as the 14-byte one', () => {
    for (const headerSize of [12, 14] as const) {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      const bytes = w.file({ headerSize });
      expect(bytes[0]).toBe(headerSize);
      expect(pointCount(parseFit(bytes))).toBe(3);
    }
  });

  it('honours the byte order of each definition, also when a file mixes both', () => {
    const w = new FitWriter()
      .define(0, MSG_RECORD, RECORD_FIELDS, { bigEndian: true })
      .data(0, recordValues(0))
      .data(0, recordValues(1))
      .define(1, MSG_RECORD, RECORD_FIELDS)
      .data(1, recordValues(2))
      .define(2, MSG_SESSION, SESSION_FIELDS, { bigEndian: true })
      .data(2, [fitTime(T0) + 3, fitTime(T0), 1, 0, 1_800_000, 512_345]);
    const activity = only(parseFit(w.file()));
    const seg = activity.segments[0]!;
    expect(seg.lat).toHaveLength(3);
    expect(seg.lat[1]).toBeCloseTo(48.1001, 6);
    expect(seg.lng[2]).toBeCloseTo(11.5004, 6);
    expect(seg.time).toEqual([0, 1, 2].map((i) => unix(T0) + i));
    expect(activity.durationS).toBe(1800);
    expect(activity.distanceM).toBeCloseTo(5123.45, 6);
  });

  it('skips over developer fields without losing its place', () => {
    const w = new FitWriter()
      // An unrelated message with developer data, then records carrying 3 + 2 developer bytes.
      .define(3, 206, [[0, 'u8']], { developerSizes: [4] })
      .data(3, [7])
      .define(0, MSG_RECORD, RECORD_FIELDS, { developerSizes: [3, 2] });
    for (let i = 0; i < 5; i++) w.data(0, recordValues(i));
    const seg = only(parseFit(w.file())).segments[0]!;
    expect(seg.lat).toHaveLength(5);
    expect(seg.lat[4]).toBeCloseTo(48.1004, 6);
    expect(seg.time?.[4]).toBe(unix(T0) + 4);
  });

  it('ignores unknown fields and unknown messages around the ones it reads', () => {
    const w = new FitWriter()
      .define(5, 0, [
        [0, 'u8'],
        [1, 'u16'],
        [4, 'u32'],
      ]) // file_id
      .data(5, [4, 1, 123])
      .define(0, MSG_RECORD, [
        [3, 'u8'],
        [1, 's32'],
        [5, 'u32'],
        [253, 'u32'],
        [0, 's32'],
        [6, 'u16'],
      ]);
    for (let i = 0; i < 3; i++) {
      const [t, lat, lng] = recordValues(i) as [number, number, number];
      w.data(0, [140 + i, lng, i * 300, t, lat, 2500]);
    }
    const seg = only(parseFit(w.file())).segments[0]!;
    expect(seg.lat[2]).toBeCloseTo(48.1002, 6);
    expect(seg.lng[2]).toBeCloseTo(11.5004, 6);
    expect(seg.time).toEqual([0, 1, 2].map((i) => unix(T0) + i));
  });

  describe('compressed timestamp headers', () => {
    const POSITION_ONLY: FieldSpec[] = [
      [0, 's32'],
      [1, 's32'],
    ];

    it('adds the 5-bit offset to the last full timestamp', () => {
      const base = fitTime('2026-05-01T06:30:00Z'); // ...:00 -> low five bits are known below
      const low = base % 32;
      const w = new FitWriter()
        .define(0, MSG_RECORD, RECORD_FIELDS)
        .define(1, MSG_RECORD, POSITION_ONLY)
        .data(0, recordValues(0, base));
      for (let i = 1; i <= 3; i++) {
        w.compressed(1, (low + i) & 0x1f, recordValues(i).slice(1));
      }
      const seg = only(parseFit(w.file())).segments[0]!;
      // Only valid as a test of "no rollover" while the offsets stay above `low`.
      expect(low + 3).toBeLessThan(32);
      expect(seg.time).toEqual([0, 1, 2, 3].map((i) => unix(T0) + i));
    });

    it('rolls over every 32 seconds, repeatedly', () => {
      const base = fitTime(T0);
      const w = new FitWriter()
        .define(0, MSG_RECORD, RECORD_FIELDS)
        .define(1, MSG_RECORD, POSITION_ONLY)
        .data(0, recordValues(0, base));
      // One sample every 5 s for 100 s: the 5-bit offset wraps three times.
      const expected = [unix(T0)];
      for (let i = 1; i <= 20; i++) {
        w.compressed(1, (base + i * 5) & 0x1f, recordValues(i).slice(1));
        expected.push(unix(T0) + i * 5);
      }
      const seg = only(parseFit(w.file())).segments[0]!;
      expect(seg.time).toEqual(expected);
    });

    it('counts on from the timestamp of any message, not only records', () => {
      const base = fitTime(T0);
      const w = new FitWriter()
        .define(0, 21, [
          [253, 'u32'],
          [0, 'u8'],
        ]) // event: timer start
        .define(1, MSG_RECORD, POSITION_ONLY)
        .data(0, [base, 0])
        .compressed(1, (base + 1) & 0x1f, recordValues(0).slice(1))
        .compressed(1, (base + 2) & 0x1f, recordValues(1).slice(1));
      const activity = only(parseFit(w.file()));
      expect(activity.segments[0]!.time).toEqual([unix(T0) + 1, unix(T0) + 2]);
      expect(activity.startTime).toBe(Date.parse(T0) + 1000);
    });

    it('treats offsets with no full timestamp before them as "no time"', () => {
      const w = new FitWriter().define(1, MSG_RECORD, POSITION_ONLY);
      for (let i = 0; i < 3; i++) w.compressed(1, i, recordValues(i).slice(1));
      const activity = only(parseFit(w.file()));
      expect(activity.segments[0]!.lat).toHaveLength(3);
      expect(activity.segments[0]!.time).toBeUndefined();
      expect(activity.startTime).toBeUndefined();
    });
  });

  describe('invalid values', () => {
    it('drops records without a GPS fix and records without position fields', () => {
      const w = new FitWriter()
        .define(0, MSG_RECORD, RECORD_FIELDS)
        .define(1, MSG_RECORD, [
          [253, 'u32'],
          [3, 'u8'],
        ]) // heart rate only
        .data(1, [fitTime(T0) - 5, 90])
        .data(0, [fitTime(T0) - 2, INVALID_POSITION, INVALID_POSITION])
        .data(0, recordValues(0))
        .data(0, [fitTime(T0) + 1, INVALID_POSITION, semicircles(11.5)])
        .data(0, [fitTime(T0) + 2, semicircles(48.1), INVALID_POSITION])
        .data(1, [fitTime(T0) + 3, 95])
        .data(0, recordValues(4));
      const activity = only(parseFit(w.file()));
      const seg = activity.segments[0]!;
      expect(seg.lat).toHaveLength(2);
      expect(seg.time).toEqual([unix(T0), unix(T0) + 4]);
      // The activity began when recording began, five seconds before the first fix.
      expect(activity.startTime).toBe(Date.parse(T0) - 5000);
    });

    it('returns nothing for fewer than two positions', () => {
      const none = new FitWriter()
        .define(0, MSG_RECORD, [
          [253, 'u32'],
          [3, 'u8'],
        ])
        .data(0, [fitTime(T0), 90]);
      expect(parseFit(none.file())).toEqual([]);
      const one = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS).data(0, recordValues(0));
      expect(parseFit(one.file())).toEqual([]);
      const indoor = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 5; i++)
        indoor.data(0, [fitTime(T0) + i, INVALID_POSITION, INVALID_POSITION]);
      expect(parseFit(indoor.file())).toEqual([]);
    });

    it('omits times when the clock was never set (seconds since power-on)', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i, 1000)); // far below 0x10000000
      const activity = only(parseFit(w.file()));
      expect(activity.segments[0]!.lat).toHaveLength(3);
      expect(activity.segments[0]!.time).toBeUndefined();
      expect(activity.startTime).toBeUndefined();
    });

    it('omits times for the whole track when only some points have a real one', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      w.data(0, recordValues(0, 0x0fffffff)); // the last value that is not yet a date
      w.data(0, recordValues(1));
      w.data(0, [0xffffffff, semicircles(48.1002), semicircles(11.5004)]); // invalid timestamp
      w.data(0, recordValues(3));
      const activity = only(parseFit(w.file()));
      expect(activity.segments[0]!.lat).toHaveLength(4);
      expect(activity.segments[0]!.time).toBeUndefined();
      // ...but the start is still known from the first record that had a real timestamp.
      expect(activity.startTime).toBe(Date.parse(T0) + 1000);
    });

    it('accepts 0x10000000 as the first real timestamp', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      w.data(0, recordValues(0, 0x10000000)).data(0, recordValues(1, 0x10000000));
      const seg = only(parseFit(w.file())).segments[0]!;
      expect(seg.time).toEqual([0x10000000 + FIT_EPOCH_S, 0x10000001 + FIT_EPOCH_S]);
    });

    it('does not read a field whose declared size is not the expected width', () => {
      // Latitude declared as 8 bytes, longitude as 2: neither may be read as an int32.
      const odd = new FitWriter().define(0, MSG_RECORD, [
        [253, 'u32'],
        [0, 'pad', 8],
        [1, 'u16'],
      ]);
      for (let i = 0; i < 3; i++) odd.data(0, [fitTime(T0) + i, 0, 1234]);
      expect(parseFit(odd.file())).toEqual([]);

      // A 1-byte timestamp field is ignored too; the positions are still fine.
      const noTime = new FitWriter().define(0, MSG_RECORD, [
        [253, 'u8'],
        [0, 's32'],
        [1, 's32'],
      ]);
      for (let i = 0; i < 3; i++) noTime.data(0, [i, ...recordValues(i).slice(1)]);
      const activity = only(parseFit(noTime.file()));
      expect(activity.segments[0]!.lat).toHaveLength(3);
      expect(activity.segments[0]!.time).toBeUndefined();
    });
  });

  describe('sessions and sport', () => {
    function withRecords(): FitWriter {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      return w;
    }

    it('takes sport, distance and timer time from the session', () => {
      const w = withRecords()
        .define(1, MSG_SESSION, SESSION_FIELDS)
        .data(1, [fitTime(T0) + 3, fitTime(T0), 1, 14, 2_712_345, 1_000_050]);
      const activity = only(parseFit(w.file()));
      expect(sportFromFit).toHaveBeenCalledExactlyOnceWith(1, 14);
      expect(activity.sport).toBe('trail-run');
      expect(activity.durationS).toBeCloseTo(2712.345, 9);
      expect(activity.distanceM).toBeCloseTo(10000.5, 9);
    });

    it('passes no sub-sport when the session leaves it invalid', () => {
      const w = withRecords()
        .define(1, MSG_SESSION, SESSION_FIELDS)
        .data(1, [fitTime(T0) + 3, fitTime(T0), 2, 0xff, 0xffffffff, 0xffffffff]);
      const activity = only(parseFit(w.file()));
      expect(sportFromFit).toHaveBeenCalledExactlyOnceWith(2, undefined);
      expect(activity.sport).toBe('ride');
      // Invalid totals are "not reported", not 4 million seconds.
      expect(activity.durationS).toBeUndefined();
      expect(activity.distanceM).toBeUndefined();
    });

    it('for multisport, uses the sport of the longest leg and sums the totals', () => {
      const w = withRecords()
        .define(1, MSG_SESSION, SESSION_FIELDS)
        .data(1, [fitTime(T0) + 100, fitTime(T0), 5, 0, 600_000, 40_000]) // swim 400 m
        .data(1, [fitTime(T0) + 200, fitTime(T0) + 100, 2, 0, 1_800_000, 1_500_000]) // ride 15 km
        .data(1, [fitTime(T0) + 300, fitTime(T0) + 200, 1, 0, 1_200_000, 400_000]); // run 4 km
      const activity = only(parseFit(w.file()));
      expect(sportFromFit).toHaveBeenCalledExactlyOnceWith(2, 0);
      expect(activity.sport).toBe('ride');
      expect(activity.distanceM).toBeCloseTo(400 + 15000 + 4000, 6);
      expect(activity.durationS).toBeCloseTo(600 + 1800 + 1200, 6);
    });

    it('falls back to the sport message when there is no session (recording cut short)', () => {
      const w = new FitWriter()
        .define(2, MSG_SPORT, [
          [0, 'u8'],
          [1, 'u8'],
        ])
        .data(2, [1, 14])
        .define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      const activity = only(parseFit(w.file()));
      expect(sportFromFit).toHaveBeenCalledExactlyOnceWith(1, 14);
      expect(activity.sport).toBe('trail-run');
    });

    it('prefers the session over the sport message', () => {
      const w = withRecords()
        .define(2, MSG_SPORT, [
          [0, 'u8'],
          [1, 'u8'],
        ])
        .data(2, [2, 0])
        .define(1, MSG_SESSION, SESSION_FIELDS)
        .data(1, [fitTime(T0) + 3, fitTime(T0), 1, 0, 1000, 1000]);
      expect(only(parseFit(w.file())).sport).toBe('run');
    });

    it('leaves the sport undefined when the mapping does not know it', () => {
      vi.mocked(sportFromFit).mockReturnValueOnce(undefined);
      const w = withRecords()
        .define(1, MSG_SESSION, SESSION_FIELDS)
        .data(1, [fitTime(T0) + 3, fitTime(T0), 0, 0, 1000, 1000]);
      const activity = only(parseFit(w.file()));
      expect('sport' in activity).toBe(false);
    });

    it('uses the session start when no record has a real timestamp', () => {
      const w = new FitWriter().define(0, MSG_RECORD, [
        [0, 's32'],
        [1, 's32'],
      ]);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i).slice(1));
      w.define(1, MSG_SESSION, SESSION_FIELDS).data(1, [
        fitTime(T0) + 60,
        fitTime(T0),
        1,
        0,
        60_000,
        20_000,
      ]);
      const activity = only(parseFit(w.file()));
      expect(activity.segments[0]!.time).toBeUndefined();
      expect(activity.startTime).toBe(Date.parse(T0));
    });
  });

  describe('times that are not those of a recording', () => {
    /** Three positioned records at the given FIT timestamps. */
    function recordsAt(times: readonly number[]): FitWriter {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      times.forEach((t, i) => w.data(0, [t, ...recordValues(i).slice(1)]));
      return w;
    }

    it('does not believe a time in the future: the points lose their times, the route stays', () => {
      // 2090: a damaged high bit, or a device with its year set wrong.
      const t = fitTime('2090-05-01T06:30:00Z');
      const activity = only(parseFit(recordsAt([t, t + 1, t + 2]).file()));
      expect(activity.segments[0]!.lat).toHaveLength(3);
      expect(activity.segments[0]).not.toHaveProperty('time');
      expect(activity).not.toHaveProperty('startTime');
      expect(activity).not.toHaveProperty('startApprox');
    });

    it('accepts the same file once its date has come, going by the clock at import', () => {
      const t = fitTime('2090-05-01T06:30:00Z');
      const file = recordsAt([t, t + 1, t + 2]).file();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2090-05-02T00:00:00Z') });
      try {
        const activity = only(parseFit(file));
        expect(activity.segments[0]!.time).toEqual([0, 1, 2].map((s) => t + s + FIT_EPOCH_S));
        expect(activity.startTime).toBe(Date.parse('2090-05-01T06:30:00Z'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('strips times that never advance, and keeps the one moment as an approximate date', () => {
      const t = fitTime(T0);
      const activity = only(parseFit(recordsAt([t, t, t]).file()));
      expect(activity.segments[0]).not.toHaveProperty('time');
      expect(activity.startTime).toBe(Date.parse(T0));
      expect(activity.startApprox).toBe(true);
    });

    it('is not fooled by a record without a time among records that carry the same time', () => {
      /** Records at the given FIT timestamps; null is a record that has no timestamp field. */
      const mixed = (times: readonly (number | null)[]): Uint8Array => {
        const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS).define(1, MSG_RECORD, [
          [0, 's32'],
          [1, 's32'],
        ]);
        times.forEach((t, i) => {
          if (t === null) w.data(1, recordValues(i).slice(1));
          else w.data(0, [t, ...recordValues(i).slice(1)]);
        });
        return w.file();
      };
      const t = fitTime(T0);
      // The record without a time costs the track its times; the others still stand still.
      for (const times of [
        [t, null, t],
        [t, t, null],
        [t, null, null],
      ]) {
        const activity = only(parseFit(mixed(times)));
        expect(activity.segments[0]!.lat, String(times)).toHaveLength(3);
        expect(activity.segments[0], String(times)).not.toHaveProperty('time');
        expect(activity.startTime, String(times)).toBe(Date.parse(T0));
        expect(activity.startApprox, String(times)).toBe(true);
      }
      // A recording with one such record keeps its exact start.
      const recording = only(parseFit(mixed([t, null, t + 2, t + 3])));
      expect(recording.segments[0]).not.toHaveProperty('time');
      expect(recording.startTime).toBe(Date.parse(T0));
      expect(recording).not.toHaveProperty('startApprox');
    });

    it('strips the times of a recording with one damaged timestamp, and still dates it', () => {
      const t = fitTime(T0);
      // The third record claims the year 2110.
      const w = recordsAt([t, t + 1, fitTime('2110-01-01T00:00:00Z'), t + 3]);
      const activity = only(parseFit(w.file()));
      expect(activity.segments[0]!.lat).toHaveLength(4);
      expect(activity.segments[0]).not.toHaveProperty('time');
      // The other records still show time passing: the run keeps its date, and loses only the
      // times that speed can no longer be judged by.
      expect(activity.startTime).toBe(Date.parse(T0));
      expect(activity).not.toHaveProperty('startApprox');
    });

    it('passes over a first record whose time is far from the recording itself', () => {
      const t = fitTime(T0);
      // A heart-rate record written before the watch knew the date (it says 2006), then the
      // recording proper, then the session with the real start five seconds before the track.
      const w = new FitWriter()
        .define(1, MSG_RECORD, [
          [253, 'u32'],
          [3, 'u8'],
        ])
        .data(1, [fitTime('2006-05-01T06:30:00Z'), 90])
        .define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      w.define(2, MSG_SESSION, SESSION_FIELDS).data(2, [t + 3, t - 5, 1, 0, 3000, 1000]);
      const activity = only(parseFit(w.file()));
      expect(activity.startTime).toBe(Date.parse(T0) - 5000);
      expect(activity).not.toHaveProperty('startApprox');
      expect(activity.segments[0]!.time).toHaveLength(3);
    });

    it('does not take a session start in the future for a file without record times', () => {
      const w = new FitWriter().define(0, MSG_RECORD, [
        [0, 's32'],
        [1, 's32'],
      ]);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i).slice(1));
      w.define(1, MSG_SESSION, SESSION_FIELDS).data(1, [
        fitTime('2090-05-01T06:31:00Z'),
        fitTime('2090-05-01T06:30:00Z'),
        1,
        0,
        60_000,
        20_000,
      ]);
      const activity = only(parseFit(w.file()));
      expect(activity).not.toHaveProperty('startTime');
      expect(activity.sport).toBe('run');
    });
  });

  describe('chained files', () => {
    it('concatenates the points of all files into one activity, in file order', () => {
      const first = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) first.data(0, recordValues(i));
      // The second file reuses local type 0 for something else: definitions must not leak across.
      const second = new FitWriter()
        .define(0, 0, [[0, 'u8']])
        .data(0, [4])
        .define(1, MSG_RECORD, RECORD_FIELDS, { bigEndian: true });
      for (let i = 3; i < 5; i++) second.data(1, recordValues(i));
      second
        .define(2, MSG_SESSION, SESSION_FIELDS)
        .data(2, [fitTime(T0) + 5, fitTime(T0), 1, 0, 5000, 4200]);

      const bytes = concat(first.file({ headerSize: 12 }), second.file({ headerSize: 14 }));
      const activity = only(parseFit(bytes));
      const seg = activity.segments[0]!;
      expect(seg.time).toEqual([0, 1, 2, 3, 4].map((i) => unix(T0) + i));
      expect(seg.lat[4]).toBeCloseTo(48.1004, 6);
      expect(activity.sport).toBe('run');
      expect(activity.distanceM).toBeCloseTo(42, 9);
    });

    it('stops at the first data message that has no definition in its own file', () => {
      const first = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) first.data(0, recordValues(i));
      // Local type 0 was defined in the first file only; using it here is corrupt.
      const second = new FitWriter().raw(0x00, ...new Array<number>(12).fill(1));
      const activities = parseFit(concat(first.file(), second.file()));
      expect(pointCount(activities)).toBe(3);
    });

    it('does not carry the running timestamp over into the next file', () => {
      const first = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 2; i++) first.data(0, recordValues(i));
      // Compressed headers with no full timestamp in their own file have nothing to count from.
      const second = new FitWriter().define(1, MSG_RECORD, [
        [0, 's32'],
        [1, 's32'],
      ]);
      for (let i = 2; i < 4; i++) second.compressed(1, i, recordValues(i).slice(1));
      const activity = only(parseFit(concat(first.file(), second.file())));
      expect(activity.segments[0]!.lat).toHaveLength(4);
      expect(activity.segments[0]!.time).toBeUndefined();
      expect(activity.startTime).toBe(Date.parse(T0));
    });

    it('ignores trailing bytes that are not another FIT file', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      const bytes = concat(
        w.file(),
        Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
      );
      expect(pointCount(parseFit(bytes))).toBe(3);
    });
  });

  describe('damaged input', () => {
    /** A file exercising every structure: both header kinds, developer fields, a session. */
    function richFile(): Uint8Array {
      const base = fitTime(T0);
      const w = new FitWriter()
        .define(4, 0, [
          [0, 'u8'],
          [1, 'u16'],
        ])
        .data(4, [4, 1])
        .define(2, MSG_SPORT, [
          [0, 'u8'],
          [1, 'u8'],
        ])
        .data(2, [1, 0])
        .define(0, MSG_RECORD, RECORD_FIELDS, { developerSizes: [2] })
        .define(
          1,
          MSG_RECORD,
          [
            [0, 's32'],
            [1, 's32'],
          ],
          { bigEndian: true },
        );
      for (let i = 0; i < 6; i++) {
        if (i % 2 === 0) w.data(0, recordValues(i, base));
        else w.compressed(1, (base + i) & 0x1f, recordValues(i).slice(1));
      }
      w.define(3, MSG_SESSION, SESSION_FIELDS).data(3, [base + 6, base, 1, 0, 6000, 5000]);
      return w.file();
    }

    it('never throws on a file cut at any byte, and only ever loses the tail', () => {
      const bytes = richFile();
      expect(pointCount(parseFit(bytes))).toBe(6);
      let previous = 0;
      for (let cut = 0; cut <= bytes.length; cut++) {
        let activities: ParsedActivity[] = [];
        expect(() => {
          activities = parseFit(bytes.subarray(0, cut));
        }).not.toThrow();
        const n = pointCount(activities);
        expect(n).toBeGreaterThanOrEqual(previous);
        expect(n).toBeLessThanOrEqual(6);
        if (n > 0) {
          // What survives is a prefix of the full track, never garbage.
          expect(activities[0]!.segments[0]!.lat[n - 1]).toBeCloseTo(48.1 + (n - 1) * 0.0001, 6);
        }
        previous = n;
      }
      expect(previous).toBe(6);
    });

    it('never throws on chained files cut at any byte', () => {
      const bytes = concat(richFile(), richFile());
      expect(pointCount(parseFit(bytes))).toBe(12);
      for (let cut = 0; cut <= bytes.length; cut++) {
        expect(() => parseFit(bytes.subarray(0, cut))).not.toThrow();
      }
    });

    it('never throws on randomly corrupted files', () => {
      const original = richFile();
      // Small deterministic generator so a failure can be reproduced.
      let seed = 20261205;
      const random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      for (let round = 0; round < 3000; round++) {
        const bytes = original.slice();
        const flips = 1 + Math.floor(random() * 6);
        for (let k = 0; k < flips; k++) {
          bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
        }
        let activities: ParsedActivity[] = [];
        expect(() => {
          activities = parseFit(bytes);
        }).not.toThrow();
        for (const activity of activities) {
          const seg = activity.segments[0]!;
          expect(seg.lng).toHaveLength(seg.lat.length);
          if (seg.time) expect(seg.time).toHaveLength(seg.lat.length);
        }
      }
    });

    it('keeps the points before a data message that has no definition', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      w.raw(0x07, 1, 2, 3, 4); // local type 7 was never defined
      for (let i = 3; i < 6; i++) w.data(0, recordValues(i));
      expect(pointCount(parseFit(w.file()))).toBe(3);
    });

    it('keeps the points before a definition that runs past the end', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 2; i++) w.data(0, recordValues(i));
      // A definition announcing 200 fields, with only two of them present.
      w.raw(0x41, 0, 0, MSG_RECORD, 0, 200, 253, 4, 0x86, 0, 4, 0x85);
      expect(pointCount(parseFit(w.file({ crc: false })))).toBe(2);
    });

    it('decodes a file whose header still says "0 bytes" (recording never finalised)', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 4; i++) w.data(0, recordValues(i));
      expect(pointCount(parseFit(w.file({ dataSize: 0, crc: false })))).toBe(4);
      expect(pointCount(parseFit(w.file({ dataSize: 0 })))).toBe(4);
    });

    it('still treats an empty file followed by a chained one as empty', () => {
      const empty = new FitWriter().file();
      const second = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 2; i++) second.data(0, recordValues(i));
      expect(pointCount(parseFit(concat(empty, second.file())))).toBe(2);
      expect(parseFit(empty)).toEqual([]);
    });

    it('survives a header that promises more data than there is', () => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
      expect(pointCount(parseFit(w.file({ dataSize: 0xfffffff0, crc: false })))).toBe(3);
    });

    it('returns nothing for input that is not FIT at all', () => {
      expect(parseFit(new Uint8Array(0))).toEqual([]);
      expect(parseFit(Uint8Array.from([14]))).toEqual([]);
      expect(parseFit(new TextEncoder().encode('<?xml version="1.0"?><gpx></gpx>'))).toEqual([]);
      expect(parseFit(new Uint8Array(4096).fill(0xff))).toEqual([]);
      // The signature alone, with a nonsensical header size.
      expect(
        parseFit(Uint8Array.from([3, 0, 0, 0, 9, 0, 0, 0, 0x2e, 0x46, 0x49, 0x54, 0, 0, 0])),
      ).toEqual([]);
      // A valid header followed by noise.
      const noise = new Uint8Array(600);
      for (let i = 0; i < noise.length; i++) noise[i] = (i * 197 + 13) & 0xff;
      const header = new FitWriter().file({ dataSize: 600, crc: false });
      expect(() => parseFit(concat(header, noise))).not.toThrow();
    });
  });

  it('reads through a view that does not start at the beginning of its buffer', () => {
    const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS, { bigEndian: true });
    for (let i = 0; i < 3; i++) w.data(0, recordValues(i));
    const file = w.file();
    const padded = new Uint8Array(file.length + 13).fill(0x55);
    padded.set(file, 9);
    const seg = only(parseFit(padded.subarray(9, 9 + file.length))).segments[0]!;
    expect(seg.lat[2]).toBeCloseTo(48.1002, 6);
    expect(seg.time?.[2]).toBe(unix(T0) + 2);
  });

  it('decodes a long recording, at a cost in proportion to its length', async () => {
    const recording = (records: number): Uint8Array => {
      const w = new FitWriter().define(0, MSG_RECORD, RECORD_FIELDS);
      for (let i = 0; i < records; i++) w.data(0, recordValues(i));
      return w.file();
    };
    const n = 25_600;
    const bytes = recording(n);
    const seg = only(parseFit(bytes)).segments[0]!;
    expect(seg.lat).toHaveLength(n);
    expect(seg.time?.[n - 1]).toBe(unix(T0) + n - 1);
    // This takes a few milliseconds; the comparison only catches accidental quadratic work,
    // which would cost 64 x 64 times more for 64 times the records.
    const cost = await growth(
      [n / 64, n],
      (records) => (records === n ? bytes : recording(records)),
      parseFit,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });
});
