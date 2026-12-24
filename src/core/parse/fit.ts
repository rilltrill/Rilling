import type { ParsedActivity, RawSegment } from '../types';
import { sportFromFit } from './sport';
import { settleTimes } from './times';

/*
 * FIT in one paragraph, for whoever maintains this without the Garmin SDK at hand.
 *
 * A file is a 12- or 14-byte header, then a stream of messages, then a 2-byte CRC. Each message
 * starts with one header byte. A DEFINITION message says "local type N (0-15) now means global
 * message G, laid out as these fields (number, size in bytes), in this byte order". A DATA message
 * for local type N is then nothing but the raw field bytes in that layout, so it cannot be read, or
 * even skipped, without its definition. Global message numbers and field numbers come from
 * Garmin's public profile; we only care about three messages and a handful of fields. Several
 * complete files may simply be concatenated ("chained").
 */

/** Seconds from the Unix epoch (1970) to the FIT epoch, 1989-12-31T00:00:00Z. */
const FIT_EPOCH_S = 631065600;
/** Positions are stored as int32 "semicircles": 2^31 of them make 180 degrees. */
const SEMICIRCLE_DEG = 180 / 2 ** 31;
/**
 * FIT's convention for its date_time type: a value below this is not a date but "seconds since the
 * device was switched on" (the watch had not learnt the time from GPS yet). Useless as a date, so
 * such records count as having no timestamp.
 */
const MIN_REAL_TIMESTAMP = 0x10000000;

/** Each base type reserves one bit pattern meaning "no value". */
const INVALID_UINT32 = 0xffffffff;
const INVALID_SINT32 = 0x7fffffff;
const INVALID_ENUM = 0xff;

/** Global message numbers we read. */
const MSG_SPORT = 12;
const MSG_SESSION = 18;
const MSG_RECORD = 20;

/** Field 253 is the timestamp in every message that has one. */
const FIELD_TIMESTAMP = 253;
const RECORD_LAT = 0;
const RECORD_LNG = 1;
const SESSION_START_TIME = 2;
const SESSION_SPORT = 5;
const SESSION_SUB_SPORT = 6;
const SESSION_TOTAL_TIMER_TIME = 8;
const SESSION_TOTAL_DISTANCE = 9;
const SPORT_SPORT = 0;
const SPORT_SUB_SPORT = 1;

/**
 * Global message -> field number -> the width in bytes that field has when written normally.
 * A field is only read when its definition declares exactly this size: the profile allows a writer
 * to declare other sizes (arrays, truncated fields), and reading those as a plain number would
 * produce nonsense coordinates.
 */
const WANTED_FIELDS: Readonly<Record<number, Readonly<Record<number, number>>>> = {
  [MSG_RECORD]: { [RECORD_LAT]: 4, [RECORD_LNG]: 4 },
  [MSG_SESSION]: {
    [SESSION_START_TIME]: 4,
    [SESSION_SPORT]: 1,
    [SESSION_SUB_SPORT]: 1,
    [SESSION_TOTAL_TIMER_TIME]: 4,
    [SESSION_TOTAL_DISTANCE]: 4,
  },
  [MSG_SPORT]: { [SPORT_SPORT]: 1, [SPORT_SUB_SPORT]: 1 },
};

/** What a definition message tells us about the data messages that follow it. */
interface MessageDef {
  global: number;
  littleEndian: boolean;
  /** Bytes in one data message of this type (developer fields included), without the header byte. */
  size: number;
  /** Field number -> byte offset inside a data message, for the fields we read (see WANTED_FIELDS). */
  offsets: Map<number, number>;
}

/** The summary a device writes when an activity (or one leg of a multisport activity) ends. */
interface Session {
  sport?: number;
  subSport?: number;
  /** Raw FIT seconds. */
  startTime?: number;
  timerS?: number;
  distanceM?: number;
}

interface SportChoice {
  sport: number;
  subSport?: number;
}

/** True when a FIT file header starts at `pos`: a plausible header size and the ".FIT" signature. */
function isFitHeader(bytes: Uint8Array, pos: number): boolean {
  return (
    pos + 12 <= bytes.length &&
    // 12 = original header, 14 = with a header CRC. Larger is accepted in case the format grows
    // again: the size byte exists precisely so readers can skip what they do not know.
    (bytes[pos] as number) >= 12 &&
    bytes[pos + 8] === 0x2e && // .
    bytes[pos + 9] === 0x46 && // F
    bytes[pos + 10] === 0x49 && // I
    bytes[pos + 11] === 0x54 // T
  );
}

/**
 * Walks the message stream and collects positions, sessions and sport messages.
 *
 * Nothing here can read out of bounds: a data message is only decoded once its whole length is
 * known to lie inside the input, and the field offsets taken from its definition lie inside that
 * length by construction. The CRCs are deliberately not checked; a file with a bad checksum but
 * readable points is still worth importing.
 */
class FitDecoder {
  readonly lat: number[] = [];
  readonly lng: number[] = [];
  /** Unix seconds, parallel to lat/lng; NaN where the record had no real timestamp. */
  readonly time: number[] = [];
  /** How many kept points have no real timestamp. */
  untimedPoints = 0;
  /** Unix seconds of the first record message that carried a real timestamp. */
  firstRecordTime: number | undefined;
  readonly sessions: Session[] = [];
  readonly sports: SportChoice[] = [];

  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  /** The most recent timestamp seen in any message; compressed headers count on from it. */
  private lastTimestamp = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    // byteOffset matters: the input is often a view into a larger buffer (a member of an archive).
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  run(): void {
    const { bytes } = this;
    let pos = 0;
    // One iteration per chained file.
    while (isFitHeader(bytes, pos)) {
      const dataStart = pos + (bytes[pos] as number);
      const dataSize = this.view.getUint32(pos + 4, true);
      // A cut-off file ends before the size its header promises.
      let end = Math.min(dataStart + dataSize, bytes.length);
      if (dataSize === 0 && bytes.length - dataStart > 2 && !isFitHeader(bytes, dataStart + 2)) {
        // The header is written when recording starts and its size is filled in when the activity
        // is saved. If the device crashed or lost power in between, the size is still 0 although
        // the messages are there. (A genuinely empty file is followed by its CRC and nothing else,
        // or by the next chained file.)
        end = bytes.length;
      }
      if (!this.readMessages(dataStart, end)) return;
      pos = end + 2; // skip the file CRC
    }
  }

  /**
   * Decodes the messages in [start, end). Returns false when the stream stops making sense; the
   * caller then gives up on the rest of the input, because without a trustworthy definition there
   * is no way to tell where the next message starts.
   */
  private readMessages(start: number, end: number): boolean {
    const { bytes } = this;
    // Local message types and the running timestamp start afresh in every chained file.
    const defs: (MessageDef | undefined)[] = new Array<MessageDef | undefined>(16).fill(undefined);
    this.lastTimestamp = 0;
    let pos = start;
    while (pos < end) {
      const header = bytes[pos] as number;
      pos += 1;
      if (header & 0x80) {
        // Compressed-timestamp data message: 2 bits of local type and a 5-bit time offset squeezed
        // into the header byte, so that a 1 Hz recording need not spend 4 bytes per timestamp.
        const def = defs[(header >> 5) & 0x3];
        if (!def || pos + def.size > end) return false;
        // The offset replaces the low 5 bits of the previous timestamp. If that would make time go
        // backwards, the 5 bits have wrapped around: add 32 seconds.
        const offset = header & 0x1f;
        const low = this.lastTimestamp % 32;
        this.lastTimestamp += offset - low + (offset < low ? 32 : 0);
        this.readData(def, pos, this.lastTimestamp);
        pos += def.size;
      } else if (header & 0x40) {
        const hasDeveloperFields = (header & 0x20) !== 0;
        const parsed = this.readDefinition(pos, end, hasDeveloperFields);
        if (!parsed) return false;
        defs[header & 0x0f] = parsed.def;
        pos = parsed.next;
      } else {
        const def = defs[header & 0x0f];
        // No definition = "data message before its definition"; too long = the usual cut-off tail.
        if (!def || pos + def.size > end) return false;
        this.readData(def, pos, undefined);
        pos += def.size;
      }
    }
    return true;
  }

  /** Reads a definition message whose content starts at `pos`. Undefined if it runs past `end`. */
  private readDefinition(
    pos: number,
    end: number,
    hasDeveloperFields: boolean,
  ): { def: MessageDef; next: number } | undefined {
    const { bytes } = this;
    // Fixed part: reserved (1), byte order (1), global message number (2), field count (1).
    if (pos + 5 > end) return undefined;
    // Every definition chooses its own byte order (0 = little endian), and files that mix both
    // exist, so this cannot be decided once per file.
    const littleEndian = bytes[pos + 1] === 0;
    const global = this.view.getUint16(pos + 2, littleEndian);
    const fieldCount = bytes[pos + 4] as number;
    pos += 5;
    if (pos + fieldCount * 3 > end) return undefined;

    const wanted = WANTED_FIELDS[global];
    const offsets = new Map<number, number>();
    let size = 0;
    // Each field is 3 bytes: field number, size in bytes, base type (not needed: we know the types
    // of the few fields we read and check their size instead).
    for (let i = 0; i < fieldCount; i++, pos += 3) {
      const fieldNumber = bytes[pos] as number;
      const fieldSize = bytes[pos + 1] as number;
      const expected = fieldNumber === FIELD_TIMESTAMP ? 4 : wanted?.[fieldNumber];
      if (expected === fieldSize && !offsets.has(fieldNumber)) offsets.set(fieldNumber, size);
      size += fieldSize;
    }
    if (hasDeveloperFields) {
      // Developer fields (Stryd power, Connect IQ apps...) follow the normal ones in every data
      // message. Their content is of no interest here but their sizes are part of the length.
      if (pos + 1 > end) return undefined;
      const developerFieldCount = bytes[pos] as number;
      pos += 1;
      if (pos + developerFieldCount * 3 > end) return undefined;
      for (let i = 0; i < developerFieldCount; i++, pos += 3) size += bytes[pos + 1] as number;
    }
    return { def: { global, littleEndian, size, offsets }, next: pos };
  }

  /** Decodes one data message. The caller has checked that [pos, pos + def.size) is in bounds. */
  private readData(def: MessageDef, pos: number, headerTimestamp: number | undefined): void {
    let timestamp = headerTimestamp;
    const explicit = this.uint32(def, pos, FIELD_TIMESTAMP);
    if (explicit !== undefined) {
      timestamp = explicit;
      // Whatever the message, its timestamp is what later compressed headers count on from.
      this.lastTimestamp = explicit;
    }
    switch (def.global) {
      case MSG_RECORD:
        this.readRecord(def, pos, timestamp);
        break;
      case MSG_SESSION: {
        const session: Session = {};
        const sport = this.enumValue(def, pos, SESSION_SPORT);
        const subSport = this.enumValue(def, pos, SESSION_SUB_SPORT);
        const startTime = this.uint32(def, pos, SESSION_START_TIME);
        const timerMs = this.uint32(def, pos, SESSION_TOTAL_TIMER_TIME);
        const distanceCm = this.uint32(def, pos, SESSION_TOTAL_DISTANCE);
        if (sport !== undefined) session.sport = sport;
        if (subSport !== undefined) session.subSport = subSport;
        if (startTime !== undefined) session.startTime = startTime;
        // The profile stores these two as scaled integers: milliseconds and centimetres.
        if (timerMs !== undefined) session.timerS = timerMs / 1000;
        if (distanceCm !== undefined) session.distanceM = distanceCm / 100;
        this.sessions.push(session);
        break;
      }
      case MSG_SPORT: {
        const sport = this.enumValue(def, pos, SPORT_SPORT);
        const subSport = this.enumValue(def, pos, SPORT_SUB_SPORT);
        if (sport !== undefined)
          this.sports.push(subSport === undefined ? { sport } : { sport, subSport });
        break;
      }
      default:
        break;
    }
  }

  /** A record is one sample of the recording: position, time, heart rate and so on. */
  private readRecord(def: MessageDef, pos: number, timestamp: number | undefined): void {
    const time =
      timestamp !== undefined && timestamp >= MIN_REAL_TIMESTAMP
        ? timestamp + FIT_EPOCH_S
        : undefined;
    if (time !== undefined && this.firstRecordTime === undefined) this.firstRecordTime = time;

    const latOffset = def.offsets.get(RECORD_LAT);
    const lngOffset = def.offsets.get(RECORD_LNG);
    if (latOffset === undefined || lngOffset === undefined) return;
    const lat = this.view.getInt32(pos + latOffset, def.littleEndian);
    const lng = this.view.getInt32(pos + lngOffset, def.littleEndian);
    // Written while the watch has no GPS fix (indoors, or the first seconds of a run).
    if (lat === INVALID_SINT32 || lng === INVALID_SINT32) return;

    this.lat.push(lat * SEMICIRCLE_DEG);
    this.lng.push(lng * SEMICIRCLE_DEG);
    this.time.push(time ?? NaN);
    if (time === undefined) this.untimedPoints += 1;
  }

  private uint32(def: MessageDef, pos: number, field: number): number | undefined {
    const offset = def.offsets.get(field);
    if (offset === undefined) return undefined;
    const value = this.view.getUint32(pos + offset, def.littleEndian);
    return value === INVALID_UINT32 ? undefined : value;
  }

  private enumValue(def: MessageDef, pos: number, field: number): number | undefined {
    const offset = def.offsets.get(field);
    if (offset === undefined) return undefined;
    const value = this.bytes[pos + offset] as number;
    return value === INVALID_ENUM ? undefined : value;
  }
}

/**
 * Which sport to file the activity under. A triathlon has one session per leg: the leg that covered
 * the most ground wins. Sessions are written when an activity is saved, so a recording that was cut
 * short has none; the `sport` message written at the start is the fallback.
 */
function chooseSport(
  sessions: readonly Session[],
  sports: readonly SportChoice[],
): SportChoice | undefined {
  let best: Session | undefined;
  for (const session of sessions) {
    if (session.sport === undefined) continue;
    if (!best || (session.distanceM ?? 0) > (best.distanceM ?? 0)) best = session;
  }
  if (best?.sport !== undefined) {
    return best.subSport === undefined
      ? { sport: best.sport }
      : { sport: best.sport, subSport: best.subSport };
  }
  return sports[0];
}

/**
 * Decode a Garmin FIT activity file (also written by Wahoo, COROS, Suunto, Apple Watch exporters,
 * Zwift...) into activities: normally one, built from all `record` messages with a position.
 * Handles 12- and 14-byte headers, per-definition endianness, developer fields, compressed
 * timestamp headers, invalid-value sentinels and chained FIT files. Truncated or corrupt files
 * yield whatever points were decoded before the damage. Never throws.
 */
export function parseFit(bytes: Uint8Array, fileName?: string): ParsedActivity[] {
  // Accepted for symmetry with the other parsers but unused: FIT has no activity title, and file
  // names are device serial numbers or dates ("C4EA1234.FIT"), worse than the default name the
  // engine makes up from sport and time of day.
  void fileName;

  const fit = new FitDecoder(bytes);
  fit.run();
  if (fit.lat.length < 2) return [];

  const segment: RawSegment = { lat: fit.lat, lng: fit.lng };
  // All or nothing: the track cleaner judges speed between neighbours, so times are only handed
  // over when every point has one. Otherwise the times there are still say whether this is a
  // recording (see `keepRecordedTimes`).
  const loose: number[][] = [];
  if (fit.untimedPoints === 0) segment.time = fit.time;
  else if (fit.untimedPoints < fit.time.length) loose.push(fit.time.filter(Number.isFinite));

  const activity: ParsedActivity = { segments: [segment], detail: 'full' };

  const choice = chooseSport(fit.sessions, fit.sports);
  if (choice) {
    const sport = sportFromFit(choice.sport, choice.subSport);
    if (sport !== undefined) activity.sport = sport;
  }

  let distanceM = 0;
  let durationS = 0;
  let sessionStart: number | undefined;
  for (const session of fit.sessions) {
    distanceM += session.distanceM ?? 0;
    durationS += session.timerS ?? 0;
    const start = session.startTime;
    if (start !== undefined && start >= MIN_REAL_TIMESTAMP) {
      if (sessionStart === undefined || start < sessionStart) sessionStart = start;
    }
  }
  // The first record's time, else the session's. Both, and the times of the points, are only
  // believed if they can be those of a recording: FIT rules out a clock that was never set (see
  // MIN_REAL_TIMESTAMP), `settleTimes` rules out the future and times that stand still.
  settleTimes(activity, {
    stated: [
      fit.firstRecordTime === undefined ? undefined : fit.firstRecordTime * 1000,
      sessionStart === undefined ? undefined : (sessionStart + FIT_EPOCH_S) * 1000,
    ],
    loose,
  });
  // Zero means "the device did not fill this in" as often as it means zero, and the engine can
  // work both out from the track.
  if (distanceM > 0) activity.distanceM = distanceM;
  if (durationS > 0) activity.durationS = durationS;

  return [activity];
}
