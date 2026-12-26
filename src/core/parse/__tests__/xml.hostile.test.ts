import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ALL_SPORTS } from '../../types';
import type { ParsedActivity, Sport } from '../../types';
import { cpuMs, growth, proportional } from '../../__tests__/cost';
import { nameFromFileName, parseGpx } from '../gpx';
import { sportFromFit, sportFromLabel } from '../sport';
import { parseTcx } from '../tcx';
import { parseXmlDateTime, parseXmlNumber, scanXml, walkXml } from '../xml';

/*
 * Adversarial tests for the XML tokenizer and the GPX / TCX / sport-label code built on it.
 *
 * The neighbouring test files check the documented behaviour example by example. This file comes
 * at the same code from the other side:
 *
 *  - documents GENERATED from a random model, so that the expected result is known without anyone
 *    having to think of the combination (attribute order, quoting, prefixes, comments in odd
 *    places, time formats ...);
 *  - valid documents DAMAGED at random (characters, bytes, truncation), where the only promises
 *    are "never throws", "finishes quickly" and "what comes out is well-formed";
 *  - inputs built to make a careless parser slow;
 *  - files shaped like those of tools the other tests do not mention;
 *  - one regression test for every defect this kind of testing turned up.
 *
 * Everything is seeded: a failure names the seed, and the same seed fails again.
 */

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer in [0, n). */
  int(n: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
}

/** mulberry32: tiny, fast, and good enough to drive test-case generation. */
function rng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    next,
    int,
    pick: <T>(items: readonly T[]): T => items[int(items.length)] as T,
    chance: (probability) => next() < probability,
  };
}

function shuffle<T>(items: T[], r: Rng): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = r.int(i + 1);
    const tmp = items[i] as T;
    items[i] = items[j] as T;
    items[j] = tmp;
  }
  return items;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/**
 * What must hold for anything a parser returns, however mangled the input was. Returns a
 * description of the first violation, or undefined when all is well (cheaper than thousands of
 * `expect` calls inside the fuzz loops).
 */
function violation(activities: readonly ParsedActivity[]): string | undefined {
  if (!Array.isArray(activities)) return 'not an array';
  for (const a of activities) {
    if (!Array.isArray(a.segments) || a.segments.length === 0) return 'activity without segments';
    let points = 0;
    for (const seg of a.segments) {
      if (seg.lat.length === 0) return 'empty segment';
      if (seg.lng.length !== seg.lat.length) return 'lat/lng arrays differ in length';
      if (seg.time && seg.time.length !== seg.lat.length) return 'time array differs in length';
      for (const v of seg.lat) if (!Number.isFinite(v)) return `latitude ${v}`;
      for (const v of seg.lng) if (!Number.isFinite(v)) return `longitude ${v}`;
      for (const v of seg.time ?? []) if (!Number.isFinite(v)) return `time ${v}`;
      points += seg.lat.length;
    }
    if (points < 2) return 'fewer than two points';
    if (a.detail !== 'full') return `detail ${String(a.detail)}`;
    if (a.sourceId !== undefined) return 'invented a sourceId';
    if (a.name !== undefined) {
      if (typeof a.name !== 'string' || a.name === '') return 'empty name';
      if (a.name !== a.name.trim()) return `untrimmed name ${JSON.stringify(a.name)}`;
      if (a.name.length > 200) return 'name longer than 200';
    }
    if (a.sport !== undefined && !ALL_SPORTS.includes(a.sport)) return `sport ${String(a.sport)}`;
    if (a.startTime !== undefined && !Number.isSafeInteger(a.startTime)) {
      return `startTime ${a.startTime}`;
    }
    for (const total of [a.distanceM, a.durationS]) {
      if (total !== undefined && !(Number.isFinite(total) && total > 0)) return `total ${total}`;
    }
  }
  return undefined;
}

const pointCount = (activities: readonly ParsedActivity[]): number =>
  activities.reduce((n, a) => n + a.segments.reduce((m, seg) => m + seg.lat.length, 0), 0);

// ---------------------------------------------------------------------------------------------
// A generator of well-formed XML whose token stream is known in advance
// ---------------------------------------------------------------------------------------------

type XmlEvent =
  ['open', string, Record<string, string>, boolean] | ['close', string] | ['text', string];

/** Raw material for text and attribute values: everything that means something to a tokenizer. */
const NASTY_CHARS = [
  ...['a', 'b', 'Z', '0', '9', ' ', ' ', '.', '-', '+', '/', '=', '?', '!', '[', ']', ';', '#'],
  ...['>', '<', '&', '"', "'", '\n', '\t', '%', 'x', 'é', 'ß', '名', '\u{1F600}'],
  ...['&amp;', '&#65;', ']]>', '-->', '?>', '/>', '</a>', '<!--', '<![CDATA['],
];

/**
 * A random well-formed document together with the events `scanXml` has to report for it:
 * local names, decoded attribute values, and text with adjacent pieces joined (the scanner may
 * deliver one run of text in several calls). Whitespace-only runs between markup are left out,
 * as documented.
 */
function randomDocument(seed: number): { xml: string; events: XmlEvent[] } {
  const r = rng(seed);
  const space = (): string => r.pick([' ', '\n', '\t', '\r\n', '  ', ' \n\t ']);
  const optionalSpace = (): string => (r.chance(0.3) ? space() : '');
  const localNames = ['a', 'b', 'trkpt', 'time', 'Trackpoint', 'x-y', 'x.y', 'x_y', '_u', 'é'];
  const prefixes = ['', '', '', 'gpxtpx:', 'ns3:', 'x:', '_p:', 'é:'];
  const attrNames = ['lat', 'lon', 'xmlns', 'xmlns:xsi', 'xsi:type', 'creator', 'Sport', 'b-c'];

  const rawString = (maxLength: number): string => {
    let s = '';
    for (let i = r.int(maxLength + 1); i > 0; i--) s += r.pick(NASTY_CHARS);
    return s;
  };

  /** Escape for character data (`quote` null) or for an attribute value in the given quotes. */
  const escape = (raw: string, quote: string | null): string => {
    let out = '';
    for (const ch of raw) {
      const code = ch.codePointAt(0) as number;
      if (ch === '&') out += r.pick(['&amp;', '&#38;', '&#x26;']);
      else if (ch === '<') out += r.pick(['&lt;', '&#60;', '&#x3c;', '&#x3C;']);
      else if (ch === '>') out += r.pick(['>', '&gt;', '&#62;']);
      else if (ch === quote) out += ch === '"' ? r.pick(['&quot;', '&#34;']) : '&apos;';
      else if (ch === '"' || ch === "'") out += r.chance(0.2) ? `&#${code};` : ch;
      // Whitespace is never written as a reference here, so that "blank in the file" and
      // "blank once decoded" mean the same and the expected text stays easy to compute.
      else if (code > 32 && r.chance(0.05)) {
        out += r.chance(0.5) ? `&#${code};` : `&#x${code.toString(16)};`;
      } else out += ch;
    }
    return out;
  };

  const events: XmlEvent[] = [];
  const expectText = (text: string): void => {
    if (text === '') return;
    const last = events[events.length - 1];
    if (last && last[0] === 'text') last[1] += text;
    else events.push(['text', text]);
  };

  /** A comment or processing instruction: skipped by the scanner, whatever it contains. */
  const ignorable = (): string => {
    if (r.chance(0.5)) {
      // "--" may not occur inside a comment, and a comment may not end in "-".
      return `<!--${rawString(6).replace(/-+/g, '-').replace(/-$/, '')}-->`;
    }
    const data = r.chance(0.7) ? ' ' + rawString(6).replace(/\?>/g, '? >') : '';
    return `<?${r.pick(['pi', 'xml-stylesheet', 'x'])}${data}?>`;
  };

  const element = (depth: number): string => {
    const local = r.pick(localNames);
    const qualified = r.pick(prefixes) + local;
    const attrs: Record<string, string> = {};
    let tag = '<' + qualified;
    for (let i = r.chance(0.5) ? 0 : r.int(4) + 1; i > 0; i--) {
      const name = r.pick(attrNames);
      if (name in attrs) continue;
      const raw = rawString(8);
      attrs[name] = raw;
      const quote = r.pick(['"', "'"]);
      tag += space() + name + optionalSpace() + '=' + optionalSpace();
      tag += quote + escape(raw, quote) + quote;
    }
    if (depth > 4 || r.chance(0.3)) {
      events.push(['open', local, attrs, true]);
      return tag + optionalSpace() + '/>';
    }
    events.push(['open', local, attrs, false]);
    tag += optionalSpace() + '>';

    // Character data between two pieces of markup is one run, however it was put together.
    let body = '';
    let run = '';
    const endRun = (): void => {
      if (/[^\u0000- ]/.test(run)) expectText(run);
      run = '';
    };
    for (let i = r.int(5); i > 0; i--) {
      const kind = r.next();
      if (kind < 0.35) {
        endRun();
        body += element(depth + 1);
      } else if (kind < 0.6) {
        const raw = rawString(10);
        body += escape(raw, null);
        run += raw;
      } else if (kind < 0.75) {
        endRun();
        const raw = rawString(10).replace(/]]>/g, ']] >');
        body += `<![CDATA[${raw}]]>`;
        expectText(raw); // verbatim, even when it is blank or looks like markup
      } else if (kind < 0.9) {
        endRun();
        body += ignorable();
      } else {
        const blank = space();
        body += blank;
        run += blank;
      }
    }
    endRun();
    events.push(['close', local]);
    return tag + body + '</' + qualified + optionalSpace() + '>';
  };

  const betweenTopLevel = (): string => {
    let s = '';
    while (r.chance(0.3)) s += r.chance(0.5) ? space() : ignorable();
    return s;
  };

  let xml = '';
  if (r.chance(0.3)) xml += '﻿';
  if (r.chance(0.3)) xml += space();
  if (r.chance(0.7)) xml += `<?xml version="1.0" encoding=${r.pick(['"UTF-8"', "'utf-8'"])}?>`;
  xml += betweenTopLevel();
  if (r.chance(0.4)) {
    // A DOCTYPE is skipped as a whole. Its end is easy to get wrong: '>' and ']' also occur in
    // quoted strings, comments, processing instructions and nested declarations.
    xml += '<!DOCTYPE root';
    if (r.chance(0.4)) xml += ` SYSTEM ${r.pick(['"it\'s.dtd"', "'a\"b>.dtd'", '"x]>.dtd"'])}`;
    else if (r.chance(0.3)) xml += ' PUBLIC "-//X//DTD Y 1.0//EN" "http://x/y.dtd"';
    if (r.chance(0.7)) {
      xml += ' [';
      for (let i = r.int(6); i > 0; i--) {
        xml += r.pick([
          '<!ELEMENT root (a|b)*>',
          '<!ATTLIST a lat CDATA #REQUIRED lon CDATA "it\'s > ]">',
          '<!ENTITY q "]>">',
          '<!ENTITY r \'<a b="]]>">\'>',
          '<!-- it\'s a "comment" ]> -->',
          '<?pi ]> " \' ?>',
          '%pe;',
          '\n  ',
          '<!NOTATION n SYSTEM "x">',
          '<!ENTITY % pe "<!ELEMENT c (#PCDATA)>">',
        ]);
      }
      xml += ']';
    }
    xml += optionalSpace() + '>';
  }
  xml += betweenTopLevel() + element(0) + betweenTopLevel();
  return { xml, events };
}

/** What `scanXml` reports, with the pieces of one text run joined. */
function scanEvents(xml: string): XmlEvent[] {
  const out: XmlEvent[] = [];
  scanXml(xml, {
    open: (name, attrs, selfClosing) => void out.push(['open', name, { ...attrs }, selfClosing]),
    close: (name) => void out.push(['close', name]),
    text: (text) => {
      const last = out[out.length - 1];
      if (last && last[0] === 'text') last[1] += text;
      else out.push(['text', text]);
    },
  });
  return out;
}

/** Start and end tags only, as one string per event (cheap to compare in bulk). */
function structureCollector(out: string[]) {
  return {
    open: (name: string, attrs: Readonly<Record<string, string>>, selfClosing: boolean) =>
      void out.push(`<${name} ${JSON.stringify(attrs)}${selfClosing ? '/' : ''}`),
    close: (name: string) => void out.push(`</${name}`),
  };
}

/** Feed `xml` to `scanXml` cut at the given offsets, carrying the unread tail as a caller would. */
function scanInPieces(xml: string, cuts: readonly number[]): { seen: string[]; carry: string } {
  const seen: string[] = [];
  const handler = structureCollector(seen);
  let carry = '';
  let from = 0;
  for (const cut of [...cuts, xml.length]) {
    const piece = carry + xml.slice(from, cut);
    from = cut;
    carry = piece.slice(scanXml(piece, handler));
  }
  return { seen, carry };
}

const randomCuts = (r: Rng, length: number): number[] =>
  Array.from({ length: 1 + r.int(5) }, () => r.int(length + 1)).sort((a, b) => a - b);

// Megabytes of markup and thousands of generated files: on a busy machine a test here may take
// many times longer than usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

describe('scanXml: generated well-formed documents', () => {
  it('reports exactly the elements, attributes and text that were written', () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const { xml, events } = randomDocument(seed);
      expect(scanEvents(xml), `seed ${seed}: ${JSON.stringify(xml)}`).toEqual(events);
    }
  });

  it('reports the same tags when the document arrives in several pieces', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const { xml, events } = randomDocument(seed);
      const whole: string[] = [];
      scanXml(xml, structureCollector(whole));
      expect(whole.length).toBe(events.filter((e) => e[0] !== 'text').length);

      const cuts = randomCuts(rng(seed * 7919), xml.length);
      const { seen, carry } = scanInPieces(xml, cuts);
      expect(carry, `seed ${seed}, cuts ${cuts.join()}`).toBe('');
      expect(seen, `seed ${seed}, cuts ${cuts.join()}: ${JSON.stringify(xml)}`).toEqual(whole);
    }
  });

  it('walkXml enters and leaves every element once, with the right parent', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const { xml, events } = randomDocument(seed);
      const expected: string[] = [];
      const open: string[] = [];
      for (const event of events) {
        if (event[0] === 'open') {
          expected.push(`+${event[1]} in ${open[open.length - 1] ?? '(root)'}`);
          if (event[3]) expected.push(`-${event[1]}`);
          else open.push(event[1]);
        } else if (event[0] === 'close') {
          open.pop();
          expected.push(`-${event[1]}`);
        }
      }
      const walked: string[] = [];
      walkXml(xml, {
        enter: (name, _attrs, parent) => void walked.push(`+${name} in ${parent ?? '(root)'}`),
        leave: (name) => void walked.push(`-${name}`),
      });
      expect(walked, `seed ${seed}: ${JSON.stringify(xml)}`).toEqual(expected);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Damaged documents
// ---------------------------------------------------------------------------------------------

/** A compact GPX with a bit of everything the parser looks at. */
const GPX_BASE = `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="StravaGPX" version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
 <metadata><name>Meta &amp; name</name><time>2023-05-01T14:01:02Z</time></metadata>
 <wpt lat="38.1" lon="-121.1"><name>W</name></wpt>
 <trk>
  <name><![CDATA[Morning Run]]></name>
  <type>running</type>
  <trkseg>
${Array.from(
  { length: 12 },
  (_, i) =>
    `   <trkpt lat="${(38.65 + i * 0.0002).toFixed(6)}" lon="${(-121.21 - i * 0.0001).toFixed(6)}">` +
    `<ele>62.${i}</ele><time>2023-05-01T14:01:${pad(i * 5)}Z</time><extensions>` +
    `<gpxtpx:TrackPointExtension><gpxtpx:hr>${120 + i}</gpxtpx:hr></gpxtpx:TrackPointExtension>` +
    `<hAcc>${i === 3 ? 80 : 4}</hAcc></extensions></trkpt>`,
).join('\n')}
  </trkseg>
  <trkseg>
   <trkpt lon='-121.3' lat='38.7'/><trkpt lon='-121.31' lat='38.71'/>
  </trkseg>
 </trk>
 <rte><name>Plan</name><rtept lat="1" lon="2"><extensions><gpxx:RoutePointExtension><gpxx:rpt lat="1.05" lon="2.05"/></gpxx:RoutePointExtension></extensions></rtept><rtept lat="1.1" lon="2.1"/></rte>
</gpx>
`;

function tcxTrackpoint(i: number, positioned = true): string {
  const position = positioned
    ? `<Position><LatitudeDegrees>${52 + i * 0.001}</LatitudeDegrees>` +
      `<LongitudeDegrees>${13 + i * 0.001}</LongitudeDegrees></Position>`
    : '';
  return (
    `<Trackpoint><Time>2023-05-01T10:00:${pad(i)}.000Z</Time>${position}` +
    `<AltitudeMeters>30</AltitudeMeters><DistanceMeters>${i * 10}</DistanceMeters>` +
    `<HeartRateBpm><Value>140</Value></HeartRateBpm>` +
    `<Extensions><ns3:TPX><ns3:Speed>3</ns3:Speed></ns3:TPX></Extensions></Trackpoint>`
  );
}

/** A compact TCX: leading spaces as in Strava exports, two activities, laps, and a course. */
const TCX_BASE = `          <?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
 <Activities>
  <Activity Sport="Running">
   <Id>2023-05-01T10:00:00.000Z</Id>
   <Lap StartTime="2023-05-01T10:00:00.000Z"><TotalTimeSeconds>30.5</TotalTimeSeconds><DistanceMeters>100.0</DistanceMeters><Track>${tcxTrackpoint(0, false)}${tcxTrackpoint(1)}${tcxTrackpoint(2)}${tcxTrackpoint(3)}</Track></Lap>
   <Lap StartTime="2023-05-01T10:00:30.000Z"><TotalTimeSeconds>20</TotalTimeSeconds><DistanceMeters>80</DistanceMeters><Track>${tcxTrackpoint(4)}${tcxTrackpoint(5)}</Track><Track>${tcxTrackpoint(6)}${tcxTrackpoint(7)}</Track></Lap>
   <Notes>Easy &amp; slow</Notes>
   <Creator xsi:type="Device_t"><Name>Forerunner</Name></Creator>
  </Activity>
  <Activity Sport="Biking"><Id>2023-05-02T10:00:00Z</Id><Lap StartTime="2023-05-02T10:00:00Z"><Track>${tcxTrackpoint(8)}${tcxTrackpoint(9)}</Track></Lap></Activity>
 </Activities>
 <Courses><Course><Name>Loop</Name><Lap><TotalTimeSeconds>10</TotalTimeSeconds><DistanceMeters>50</DistanceMeters></Lap><Track>${tcxTrackpoint(10)}${tcxTrackpoint(11)}</Track><CoursePoint><Name>Left</Name><Time>2023-05-01T10:00:00Z</Time><Position><LatitudeDegrees>9</LatitudeDegrees><LongitudeDegrees>9</LongitudeDegrees></Position></CoursePoint></Course></Courses>
</TrainingCenterDatabase>
`;

/** Fragments that are spliced into documents: markup openers without their closers, and so on. */
const JUNK = [
  ...['<', '>', '"', "'", '&', '/', '=', '?', '!', '-', '[', ']', ':', ';', '#', ' ', '\n'],
  ...['\u0000', '﻿', '\uD83D', '\uDE00', '￿', 'é', '&#', '&#x', '&amp', '</', '/>'],
  ...['<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '<!DOCTYPE', '<!DOCTYPE x ['],
  ...['<trkpt', '</trkpt>', '<trkpt lat="1" lon="2">', '<trkseg>', '</trkseg>', '<trk>', '</trk>'],
  ...['<rte>', '<rtept lat="5" lon="5">', '<time>', '</time>', '<name>', '<type>', '<hAcc>'],
  ...['<gpxx:rpt lat="1" lon="1"/>', '<metadata>', '<wpt lat="1" lon="1">', 'lat=', 'lon='],
  ...['<Trackpoint>', '</Trackpoint>', '<Track>', '</Track>', '<Activity Sport="Running">'],
  ...['</Activity>', '<Course>', '<Lap>', '<Position>', '<LatitudeDegrees>', '<Time>', '<Id>'],
  ...['<Notes>', '<TotalTimeSeconds>', '<DistanceMeters>', '1e308', '1e999', '-', '.', ','],
  ...['9'.repeat(50), 'T', 'Z', '+02:00', '\u{1F600}'.repeat(120)],
];

/** One to six random edits: insert, overwrite, delete, duplicate, swap, corrupt, cut, rotate. */
function mutate(base: string, r: Rng): string {
  let s = base;
  for (let edits = 1 + r.int(6); edits > 0; edits--) {
    const at = r.int(s.length + 1);
    const kind = r.next();
    if (kind < 0.25) {
      s = s.slice(0, at) + r.pick(JUNK) + s.slice(at);
    } else if (kind < 0.45) {
      const junk = r.pick(JUNK);
      s = s.slice(0, at) + junk + s.slice(at + junk.length);
    } else if (kind < 0.6) {
      s = s.slice(0, at) + s.slice(at + 1 + r.int(40));
    } else if (kind < 0.7) {
      const from = r.int(s.length);
      s = s.slice(0, at) + s.slice(from, from + 1 + r.int(200)) + s.slice(at);
    } else if (kind < 0.78) {
      // Swap two stretches (elements end up inside each other, end tags before start tags).
      const a = r.int(s.length);
      const b = r.int(s.length);
      const [x, y] = a < b ? [a, b] : [b, a];
      const length = 1 + r.int(60);
      s =
        s.slice(0, x) +
        s.slice(y, y + length) +
        s.slice(x + length, y) +
        s.slice(x, x + length) +
        s.slice(y + length);
    } else if (kind < 0.9) {
      const code = r.int(r.chance(0.7) ? 128 : 65536);
      s = s.slice(0, at) + String.fromCharCode(code) + s.slice(at + 1);
    } else if (kind < 0.95) {
      s = s.slice(0, at);
    } else {
      s = s.slice(at) + s.slice(0, at);
    }
  }
  return s;
}

/** The same idea one level down: damage to the bytes of the file, before decoding. */
function mutateBytes(base: Uint8Array, r: Rng): Uint8Array {
  let bytes = base.slice();
  for (let edits = 1 + r.int(8); edits > 0; edits--) {
    const at = r.int(bytes.length);
    const kind = r.next();
    if (kind < 0.35) {
      bytes[at] = (bytes[at] as number) ^ (1 << r.int(8)); // one flipped bit
    } else if (kind < 0.6) {
      bytes[at] = r.int(256);
    } else if (kind < 0.75) {
      const insert = Uint8Array.from({ length: 1 + r.int(8) }, () => r.int(256));
      const joined = new Uint8Array(bytes.length + insert.length);
      joined.set(bytes.subarray(0, at));
      joined.set(insert, at);
      joined.set(bytes.subarray(at), at + insert.length);
      bytes = joined;
    } else if (kind < 0.9) {
      const length = 1 + r.int(64);
      const joined = new Uint8Array(Math.max(0, bytes.length - length));
      joined.set(bytes.subarray(0, at).subarray(0, joined.length));
      joined.set(bytes.subarray(at + length), Math.min(at, joined.length));
      bytes = joined;
    } else {
      bytes = bytes.slice(0, at); // a download that stopped
    }
    if (bytes.length === 0) break;
  }
  return bytes;
}

describe('hostile input: damaged documents', () => {
  const parsers = [
    ['parseGpx', parseGpx],
    ['parseTcx', parseTcx],
  ] as const;

  it('never throws on 1600 mutated files, and returns only well-formed activities', () => {
    let withResult = 0;
    let damagedMs = 0;
    let intactMs = 0;
    for (let seed = 1; seed <= 1600; seed++) {
      const intact = seed % 2 ? GPX_BASE : TCX_BASE;
      const text = mutate(intact, rng(seed));
      // Each damaged file goes through BOTH parsers: content sniffing can be fooled.
      for (const [name, parse] of parsers) {
        let result: ParsedActivity[] = [];
        const before = cpuMs();
        expect(() => {
          result = parse(text, 'activities/damaged.gpx');
        }, `${name}, seed ${seed}`).not.toThrow();
        const between = cpuMs();
        parse(intact, 'activities/intact.gpx');
        damagedMs += between - before;
        intactMs += cpuMs() - between;
        expect(violation(result), `${name}, seed ${seed}: ${JSON.stringify(text)}`).toBeUndefined();
        if (result.length > 0) withResult++;
      }
    }
    // The damage is light: most files must still yield their track, or this test tests nothing.
    expect(withResult).toBeGreaterThan(800);
    // Damage must not make a file expensive to read. Each damaged file is weighed against the
    // file it was made from, read right after it: a machine that is busy slows both alike.
    expect(damagedMs).toBeLessThan(intactMs * 10);
  });

  it('never throws on files damaged at the byte level, whatever they are decoded as', () => {
    const encoder = new TextEncoder();
    const bases = [encoder.encode(GPX_BASE), encoder.encode(TCX_BASE)];
    // What an importer might end up decoding damaged bytes as: UTF-8 with replacement
    // characters, a single-byte code page, or (after a misread byte-order mark) UTF-16.
    const decoders = ['utf-8', 'windows-1252', 'utf-16le'].map((label) => new TextDecoder(label));
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const bytes = mutateBytes(bases[seed % 2] as Uint8Array, r);
      for (const decoder of decoders) {
        const text = decoder.decode(bytes);
        for (const [name, parse] of parsers) {
          let result: ParsedActivity[] = [];
          expect(() => {
            result = parse(text);
          }, `${name}, seed ${seed}, ${decoder.encoding}`).not.toThrow();
          expect(violation(result), `${name}, seed ${seed}, ${decoder.encoding}`).toBeUndefined();
        }
      }
    }
  });

  it('scanXml stays consistent on damaged input: same tags in pieces, tail left at a "<"', () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const r = rng(seed);
      const mutated = mutate(seed % 2 ? GPX_BASE : TCX_BASE, r);
      // A short window, so that random cut positions land inside the interesting parts.
      const start = r.int(Math.max(1, mutated.length - 600));
      const text = mutated.slice(start, start + 600);

      const whole: string[] = [];
      const consumed = scanXml(text, structureCollector(whole));
      expect(consumed).toBeGreaterThanOrEqual(0);
      expect(consumed).toBeLessThanOrEqual(text.length);
      if (consumed < text.length) {
        // What is left over is an unfinished piece of markup: it starts with '<', and scanning
        // it again without more input gets nowhere (so a streaming caller cannot loop on it).
        expect(text[consumed], `seed ${seed}`).toBe('<');
        expect(scanXml(text.slice(consumed), {}), `seed ${seed}`).toBe(0);
      }
      // Attributes that are not wanted are stepped over; that must not move any tag boundary.
      const names: string[] = [];
      const skipping: string[] = [];
      scanXml(text, { open: (name) => void names.push(name) });
      scanXml(text, { open: (name) => void skipping.push(name), wantsAttrs: () => false });
      expect(skipping, `seed ${seed}`).toEqual(names);

      const cuts = randomCuts(r, text.length);
      const { seen, carry } = scanInPieces(text, cuts);
      const context = `seed ${seed}, cuts ${cuts.join()}: ${JSON.stringify(text)}`;
      expect(seen, context).toEqual(whole);
      expect(carry, context).toBe(text.slice(consumed));
    }
  });
});

describe('hostile input: files cut off at every possible position', () => {
  it('GPX (Apple Health route): points only ever get more, and keep their times', () => {
    // lon before lat, accuracy in the extensions, one sample too inaccurate to keep.
    const points = Array.from(
      { length: 8 },
      (_, i) =>
        `<trkpt lon="${(-122.03 + i * 1e-4).toFixed(6)}" lat="${(37.33 + i * 1e-4).toFixed(6)}">` +
        `<ele>12.${i}</ele><time>2023-05-01T14:01:0${i}Z</time><extensions><speed>2.9</speed>` +
        `<course>180.1</course><hAcc>${i === 2 ? 1414.2 : 3.2}</hAcc><vAcc>2.1</vAcc>` +
        `</extensions></trkpt>`,
    );
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Apple Health Export">\n` +
      ` <metadata><time>2023-06-01T10:00:00Z</time></metadata>\n <trk>\n` +
      `  <name>Route 2023-05-01 7:35am</name>\n  <trkseg>\n   ${points.join('\n   ')}\n` +
      `  </trkseg>\n </trk>\n</gpx>\n`;
    const full = parseGpx(xml, 'route_2023-05-01_7.35am.gpx');
    expect(pointCount(full)).toBe(7);
    expect(full[0]?.name).toBeUndefined();

    let previous = 0;
    for (let cut = 0; cut <= xml.length; cut++) {
      const result = parseGpx(xml.slice(0, cut), 'route_2023-05-01_7.35am.gpx');
      expect(violation(result), `cut at ${cut}`).toBeUndefined();
      const count = pointCount(result);
      expect(count, `cut at ${cut}`).toBeGreaterThanOrEqual(previous);
      for (const a of result) {
        for (const seg of a.segments) expect(seg.time, `cut at ${cut}`).toBeDefined();
        // The start is the first sample, never the (later) time of the export in <metadata>.
        expect(a.startTime, `cut at ${cut}`).toBe(Date.UTC(2023, 4, 1, 14, 1, 0));
      }
      previous = count;
    }
    expect(previous).toBe(7);
  });

  it('TCX: every prefix parses, and the whole file gives the whole result', () => {
    const complete = parseTcx(TCX_BASE);
    expect(complete.map((a) => a.sport)).toEqual(['run', 'ride']);
    let last: ParsedActivity[] = [];
    let previous = 0;
    for (let cut = 0; cut <= TCX_BASE.length; cut++) {
      last = parseTcx(TCX_BASE.slice(0, cut));
      expect(violation(last), `cut at ${cut}`).toBeUndefined();
      // The course at the end of the file never replaces the activities before it.
      const count = pointCount(last);
      expect(count, `cut at ${cut}`).toBeGreaterThanOrEqual(previous);
      previous = count;
    }
    expect(last).toEqual(complete);
  });

  it('TCX with the course first: the activity takes over once it has a route', () => {
    const course = `<Courses><Course><Name>Loop</Name><Track>${tcxTrackpoint(1)}${tcxTrackpoint(2)}${tcxTrackpoint(3)}</Track></Course></Courses>`;
    const activity = `<Activities><Activity Sport="Running"><Id>2023-05-01T10:00:00Z</Id><Lap StartTime="2023-05-01T10:00:00Z"><Track>${tcxTrackpoint(4)}${tcxTrackpoint(5)}</Track></Lap></Activity></Activities>`;
    const xml = `<TrainingCenterDatabase>${course}${activity}</TrainingCenterDatabase>`;
    const names = new Set<string>();
    for (let cut = 0; cut <= xml.length; cut++) {
      const result = parseTcx(xml.slice(0, cut));
      expect(violation(result), `cut at ${cut}`).toBeUndefined();
      expect(result.length).toBeLessThanOrEqual(1);
      names.add(result[0] ? `${result[0].name ?? '-'}/${result[0].sport ?? '-'}` : 'nothing');
    }
    expect([...names]).toEqual(['nothing', 'Loop/-', '-/run']);
  });
});

// ---------------------------------------------------------------------------------------------
// Inputs built to be slow
// ---------------------------------------------------------------------------------------------

describe('hostile input: shapes meant to make a parser slow', () => {
  // Each shape is ~2 MB. Anything quadratic in there would need minutes, not milliseconds
  // (the whole list takes well under a second on a laptop).
  const SIZE = 2 * 1024 * 1024;
  const twoPoints = '<trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg>';
  const tcxPoint =
    '<Trackpoint><Time>2023-05-01T10:00:00Z</Time><Position><LatitudeDegrees>52</LatitudeDegrees>' +
    '<LongitudeDegrees>13</LongitudeDegrees></Position>';
  /** Every shape is built twice: at SIZE, and at a 64th of it to see how its cost grows. */
  const SMALLER = SIZE / 64;
  const filler =
    (size: number) =>
    (unit: string): string =>
      unit.repeat(Math.floor(size / unit.length));

  it(
    'parseGpx copes with megabytes of unclosed, mismatched and oversized markup',
    {
      timeout: 120_000,
    },
    async () => {
      const shapesOf = (size: number): [label: string, xml: string, points?: number][] => {
        const fill = filler(size);
        return [
          ['points never closed', `<gpx><trk><trkseg>${fill('<trkpt lat="1" lon="2">')}`],
          [
            '... closed by the segment',
            `<gpx><trk><trkseg>${fill('<trkpt lat="1" lon="2">')}</trkseg>`,
          ],
          ['segments never closed', `<gpx><trk>${fill('<trkseg>')}`, 0],
          ['tracks never closed', `<gpx>${fill('<trk><name>x</name>')}`, 0],
          [
            'a name in a million pieces',
            `<gpx><trk><name>${fill('<![CDATA[x]]>')}</name>${twoPoints}`,
            2,
          ],
          ['a name of megabytes', `<gpx><trk><name>${fill('x ')}</name>${twoPoints}`, 2],
          ['a type of megabytes', `<gpx><trk><type>${fill('run ')}</type>${twoPoints}`, 2],
          [
            'megabytes of blanks in a time',
            `<gpx><trk><trkseg><trkpt lat="1" lon="2"><time>${fill(' ')}2023-05-01T00:00:00Z</time></trkpt><trkpt lat="1" lon="2"/>`,
            2,
          ],
          [
            'a time made of entities',
            `<gpx><trk><trkseg><trkpt lat="1" lon="2"><time>${fill('&amp;')}</time></trkpt><trkpt lat="1" lon="2"/>`,
            2,
          ],
          [
            'a flood of route shape points',
            `<gpx><rte><rtept lat="1" lon="2"><extensions>${fill('<gpxx:rpt lat="1" lon="2"/>')}</extensions></rtept></rte>`,
          ],
          [
            'route points never closed',
            `<gpx><rte>${fill('<rtept lat="1" lon="2"><gpxx:rpt lat="1" lon="2">')}`,
          ],
          [
            'deep nesting, then stray end tags',
            `<gpx>${fill('<a>').slice(0, size / 2)}${fill('</b>').slice(0, size / 2)}`,
            0,
          ],
          [
            'deep nesting, then good points',
            `<gpx>${fill('<a>').slice(0, size / 2)}${fill('<trkpt lat="1" lon="2"><time>2023-05-01T00:00:00Z</time></trkpt>').slice(0, size / 2)}`,
          ],
          [
            'every point closed by the wrong tag',
            `<gpx><trk><trkseg>${fill('<trkpt lat="1" lon="2"><x></trkpt>')}`,
          ],
          ['a coordinate of megabytes', `<gpx><trk><trkseg><trkpt lat="${fill('1')}" lon="2"/>`, 0],
          [
            'one attribute a million times',
            `<gpx><trk><trkseg><trkpt ${fill('lat="1" lon="2" ')}/><trkpt lat="1" lon="2"/>`,
            2,
          ],
          ['only "<"', `<gpx><trk><name>${fill('<')}`, 0],
          ['only tag openers', `<gpx><trk><name>${fill('<a')}`, 0],
          ['only end tags', `<gpx><trk><name>${fill('</a>')}`, 0],
          ['a DOCTYPE that never ends', `<!DOCTYPE x [${fill('<')}`, 0],
          ['a DOCTYPE of quotes', `<!DOCTYPE x [${fill('"\'')}`, 0],
          ['only "<!"', fill('<!'), 0],
          ['only "<?"', fill('<?'), 0],
          ['only empty comments', fill('<!---->'), 0],
          ['only NUL bytes', fill('\u0000'), 0],
          ['megabytes of blanks, then a track', `${fill(' ')}<gpx><trk>${twoPoints}`, 2],
        ];
      };
      const smaller = shapesOf(SMALLER);
      for (const [index, [label, xml, points]] of shapesOf(SIZE).entries()) {
        let result: ParsedActivity[] = [];
        expect(() => {
          result = parseGpx(xml);
        }, label).not.toThrow();
        expect(violation(result), label).toBeUndefined();
        if (points !== undefined) expect(pointCount(result), label).toBe(points);
        else expect(pointCount(result), label).toBeGreaterThan(10_000);
        // 64 times the shape may cost about 64 times as much. Anything that goes over what it
        // has already seen once per item costs 64 x 64 times as much.
        const small = smaller[index]?.[1] ?? '';
        const cost = await growth(
          [SMALLER, SIZE],
          (size) => (size === SIZE ? xml : small),
          parseGpx,
          2,
        );
        expect(cost.ratio, label).toBeLessThan(proportional(64));
      }
    },
  );

  it('parseTcx copes with the same kind of thing', { timeout: 120_000 }, async () => {
    const head = '<TrainingCenterDatabase><Activities>';
    const shapesOf = (size: number): [label: string, xml: string, activities: number][] => {
      const fill = filler(size);
      return [
        [
          'trackpoints never closed',
          `${head}<Activity Sport="Running"><Lap><Track>${fill(tcxPoint)}`,
          1,
        ],
        ['activities never closed', `${head}${fill('<Activity Sport="Running">')}`, 0],
        ['tracks never closed', `${head}<Activity>${fill('<Track>')}`, 0],
        [
          'a flood of laps',
          `${head}<Activity>${fill('<Lap StartTime="x"><TotalTimeSeconds>1</TotalTimeSeconds><DistanceMeters>1</DistanceMeters></Lap>')}${tcxPoint}</Trackpoint>${tcxPoint}</Trackpoint>`,
          1,
        ],
        [
          'notes in a million pieces',
          `${head}<Activity><Notes>${fill('<![CDATA[x]]>')}</Notes>${tcxPoint}</Trackpoint>${tcxPoint}</Trackpoint>`,
          1,
        ],
        ['only end tags', `${head}<Activity>${fill('</Trackpoint>')}`, 0],
      ];
    };
    const smaller = shapesOf(SMALLER);
    for (const [index, [label, xml, activities]] of shapesOf(SIZE).entries()) {
      let result: ParsedActivity[] = [];
      expect(() => {
        result = parseTcx(xml);
      }, label).not.toThrow();
      expect(violation(result), label).toBeUndefined();
      expect(result.length, label).toBe(activities);
      const small = smaller[index]?.[1] ?? '';
      const cost = await growth(
        [SMALLER, SIZE],
        (size) => (size === SIZE ? xml : small),
        parseTcx,
        2,
      );
      expect(cost.ratio, label).toBeLessThan(proportional(64));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// GPX generated from a model
// ---------------------------------------------------------------------------------------------

interface ExpectedActivity {
  /**
   * `loose` is not part of what a parser hands on: the times of a segment that cannot keep them
   * because one of its points has none. They count when the times of the file are judged.
   */
  segments: { lat: number[]; lng: number[]; time?: number[]; loose?: number[] }[];
  name?: string;
  sport?: Sport;
  startTime?: number;
  /** The start is only the date of the file: no kept point carries a time. */
  startApprox?: boolean;
  distanceM?: number;
  durationS?: number;
}

/** A point of the model: what was written, and whether the parser has to keep it. */
interface ModelPoint {
  lat: number;
  lng: number;
  /** Epoch seconds; NaN when the point was written without a (valid) time. */
  time: number;
  kept: boolean;
}

/** The segments a parser has to produce for these lists of points (one list per segment). */
function expectedSegments(lists: readonly ModelPoint[][]): ExpectedActivity['segments'] {
  const segments: ExpectedActivity['segments'] = [];
  for (const list of lists) {
    const kept = list.filter((p) => p.kept);
    if (kept.length === 0) continue;
    const segment: ExpectedActivity['segments'][number] = {
      lat: kept.map((p) => p.lat),
      lng: kept.map((p) => p.lng),
    };
    // All or nothing: one kept point without a time costs the segment its time array.
    const times = kept.map((p) => p.time).filter((t) => !Number.isNaN(t));
    if (times.length === kept.length) segment.time = times;
    else if (times.length > 0) segment.loose = times;
    segments.push(segment);
  }
  return segments;
}

function expectActivity(actual: ParsedActivity, expected: ExpectedActivity, context: string): void {
  expect(actual.detail, context).toBe('full');
  expect(actual.sourceId, context).toBeUndefined();
  expect(actual.name, context).toBe(expected.name);
  expect(actual.sport, context).toBe(expected.sport);
  expect(actual.startTime, context).toBe(expected.startTime);
  expect(actual.startApprox, context).toBe(expected.startApprox);
  for (const key of ['distanceM', 'durationS'] as const) {
    if (expected[key] === undefined) expect(actual[key], context).toBeUndefined();
    else expect(actual[key], context).toBeCloseTo(expected[key], 6);
  }
  expect(actual.segments.length, context).toBe(expected.segments.length);
  actual.segments.forEach((segment, i) => {
    const want = expected.segments[i] as ExpectedActivity['segments'][number];
    // Coordinates must come out bit for bit as the number that was written.
    expect(segment.lat, context).toEqual(want.lat);
    expect(segment.lng, context).toEqual(want.lng);
    if (!want.time) {
      expect(segment.time, context).toBeUndefined();
      return;
    }
    expect(segment.time?.length, context).toBe(want.time.length);
    want.time.forEach((t, k) => {
      // Fractions of a second go through decimal text, hence "close" instead of "equal".
      expect(Math.abs((segment.time?.[k] as number) - t), context).toBeLessThan(1e-6);
    });
  });
}

/**
 * An instant written in one of the ways devices and services write it, with the epoch seconds it
 * denotes. Covers 'Z', fractions, no zone at all (= UTC), and offsets including the half- and
 * quarter-hour ones (India, Nepal, Newfoundland), which shift the calendar date as well.
 */
function randomTime(r: Rng, at?: number): [text: string, epochS: number] {
  const ms =
    at ?? Date.UTC(2000 + r.int(30), r.int(12), 1 + r.int(28), r.int(24), r.int(60), r.int(60));
  const written = (date: Date): string =>
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  const utc = written(new Date(ms));
  const kind = r.next();
  if (kind < 0.3) return [`${utc}Z`, ms / 1000];
  if (kind < 0.45) {
    const millis = r.int(1000);
    return [`${utc}.${pad(millis, 3)}Z`, ms / 1000 + millis / 1000];
  }
  if (kind < 0.55) return [utc, ms / 1000];
  if (kind < 0.92) {
    const offsetMin = r.pick([120, -480, 330, 345, -210, 0, 60, 780, -720]);
    const local = written(new Date(ms + offsetMin * 60_000));
    const sign = offsetMin < 0 ? '-' : '+';
    const hh = pad(Math.floor(Math.abs(offsetMin) / 60));
    const mm = pad(Math.abs(offsetMin) % 60);
    const zone = r.pick([`${sign}${hh}:${mm}`, `${sign}${hh}${mm}`]);
    return [
      `${r.chance(0.2) ? local.replace('T', ' ') : local}${r.chance(0.2) ? '.000' : ''}${zone}`,
      ms / 1000,
    ];
  }
  return [` \n ${utc}Z \n`, ms / 1000];
}

/**
 * The clock of the generated-document tests. It is fixed so that a seed always yields the same
 * file and the same verdict about its times, whenever the test is run; some of the years that
 * `randomTime` writes lie behind it and some ahead.
 */
const MODEL_NOW = Date.UTC(2027, 0, 1);

/** Where the times of one generated file come from. */
interface FileClock {
  /** The time of the next point. */
  next(): [text: string, epochS: number];
  /** A time the file states as its start. */
  stated(): [text: string, epochS: number];
}

/**
 * Most generated files are recordings: their clock runs forward from point to point, standing
 * still for a point now and then and, rarely, jumping back a little, and the start they state is
 * usually close to their first point. The others take every time from anywhere in thirty years,
 * which is what damaged files and the output of careless converters look like.
 */
function fileClock(r: Rng): FileClock {
  if (r.chance(0.3)) return { next: () => randomTime(r), stated: () => randomTime(r) };
  const start = Date.UTC(
    2000 + r.int(26),
    r.int(12),
    1 + r.int(28),
    r.int(24),
    r.int(60),
    r.int(60),
  );
  let ms = start;
  return {
    next() {
      const kind = r.next();
      ms += kind < 0.08 ? 0 : kind < 0.1 ? -5000 : (1 + r.int(30)) * 1000;
      return randomTime(r, ms);
    },
    stated: () => (r.chance(0.7) ? randomTime(r, start - r.int(300) * 1000) : randomTime(r)),
  };
}

/**
 * What the parsers have to make of the times of an expected activity, worked out here on its own
 * (see `settleTimes` in times.ts for the rules): which segments keep their times, and what the
 * start is. `statedS` are the starts the file states, most trusted first; `writtenS` is the date
 * of the file. All in epoch seconds, NaN or undefined where there is none.
 */
function settleExpected(
  expected: ExpectedActivity,
  statedS: readonly (number | undefined)[],
  writtenS = NaN,
): void {
  const earliest = Date.UTC(1990, 0, 1) / 1000;
  const latest = MODEL_NOW / 1000 + 2 * 86_400;
  const real = (t: number | undefined): t is number =>
    t !== undefined && t >= earliest && t <= latest;

  let hadTimes = false;
  let firstRealPointS: number | undefined;
  let forward = 0;
  let backward = 0;
  // The segments that keep their times first, then the times of those that cannot. Within each
  // of the two groups the lists follow one another along the track, so the step from the end
  // of one list to the start of the next counts as well. A time that cannot be real is passed
  // over like a point without one: the step is from the real time before it to the one after.
  const groups = [
    expected.segments.filter((segment) => segment.time),
    expected.segments.filter((segment) => segment.loose),
  ];
  for (const group of groups) {
    const realTimes: number[] = [];
    for (const segment of group) {
      const time = (segment.time ?? segment.loose) as number[];
      hadTimes = true;
      firstRealPointS ??= time.find(real);
      realTimes.push(...time.filter(real));
      // One time that cannot be real costs the segment all of its times.
      if (!time.every(real)) delete segment.time;
    }
    for (let i = 1; i < realTimes.length; i++) {
      if ((realTimes[i] as number) > (realTimes[i - 1] as number)) forward++;
      else if ((realTimes[i] as number) < (realTimes[i - 1] as number)) backward++;
    }
  }
  // A recording moves forward in time, from one point to the next, more often than not.
  const advancing = forward > 0 && forward > backward;
  if (!advancing) for (const segment of expected.segments) delete segment.time;
  const trackStartS = expected.segments.find((segment) => segment.time)?.time?.[0];

  const stated = statedS.filter(real);
  let startS: number | undefined;
  if (advancing || !hadTimes) {
    startS =
      stated.find((t) => trackStartS === undefined || Math.abs(t - trackStartS) <= 86_400) ??
      trackStartS ??
      (advancing ? firstRealPointS : undefined);
  }
  if (startS === undefined) {
    startS = [...stated, writtenS, firstRealPointS].find(real);
    if (startS !== undefined) expected.startApprox = true;
  }
  if (startS !== undefined) expected.startTime = Math.round(startS * 1000);
}

/** How an expected activity ended up dated, for checking that the generator covers every way. */
function startKind(expected: ExpectedActivity): 'exact' | 'approximate' | 'none' {
  if (expected.startTime === undefined) return 'none';
  return expected.startApprox ? 'approximate' : 'exact';
}

/** A coordinate in one of the spellings a number can have, with the value that text denotes. */
function randomCoordinate(r: Rng, range: number): [text: string, value: number] {
  const v = (r.next() * 2 - 1) * range;
  const kind = r.next();
  let text: string;
  if (kind < 0.55) text = v.toFixed(r.int(8) + 1);
  else if (kind < 0.7) text = String(v);
  else if (kind < 0.8) text = v.toExponential(r.int(10) + 1);
  else if (kind < 0.88) text = (v >= 0 ? '+' : '') + v.toFixed(6);
  else if (kind < 0.94)
    text = v.toFixed(50); // every binary digit, as Java's BigDecimal prints
  else text = ` ${v.toFixed(5)}\n`;
  return [text, Number(text)];
}

const GPX_NAMES: readonly [written: string, expected: string][] = [
  ['Morning Run', 'Morning Run'],
  ['Tom &amp; Jerry &lt;3', 'Tom & Jerry <3'],
  ['<![CDATA[Lunch <b>Run</b>]]>', 'Lunch <b>Run</b>'],
  ['  Wrapped\n   title  ', 'Wrapped title'],
  ['Z&#252;rich &#x1F3C3;', 'Zürich \u{1F3C3}'],
];
const GPX_TYPES: readonly [written: string, expected: Sport | undefined][] = [
  ['running', 'run'],
  ['9', 'run'],
  ['Ride', 'ride'],
  ['trail_running', 'trail-run'],
  ['hiking', 'hike'],
  ['walking', 'walk'],
  ['VirtualRun', 'other'],
  ['something', undefined],
  ['Other', undefined],
];

/**
 * A random, valid GPX file and the single activity `parseGpx` has to make of it (null: nothing).
 * The expectation is computed from the model, following the rules in the doc comment of
 * `parseGpx`, not by parsing: tracks before routes, hAcc above 65 m dropped, all-or-nothing times
 * per segment, name and type of the first track that has one, start = first timed point.
 */
function randomGpx(seed: number): { xml: string; expected: ExpectedActivity | null } {
  const r = rng(seed);
  const prefix = r.pick(['', '', '', 'gpx:', 'ns0:']);
  const newline = r.pick(['', '\n', '\r\n', '\n  ', '\t']);
  const el = (name: string, body: string, attrs = ''): string =>
    `<${prefix}${name}${attrs}>${body}</${prefix}${name}${r.chance(0.1) ? ' ' : ''}>`;
  /** Things between elements that must change nothing, some of them looking like points. */
  const filler = (): string =>
    (r.chance(0.15) ? r.pick(['<!-- <trkpt lat="9" lon="9"/> -->', '<?pi x?>', '<!---->']) : '') +
    newline;

  const clock = fileClock(r);
  const point = (tag: 'trkpt' | 'rtept' | 'wpt'): { xml: string; point: ModelPoint } => {
    const [latText, lat] = randomCoordinate(r, 90);
    const [lonText, lng] = randomCoordinate(r, 180);
    // Some points have a coordinate nothing can be made of: skipped, never guessed at.
    const broken = r.chance(0.06) ? r.pick(['lat', 'lon']) : '';
    const garbage = (): string =>
      r.pick(['', 'abc', '52,5', 'NaN', '1.2.3', '0x10', 'Infinity', '52°', '--1', '1e']);
    const quoted = (value: string): string => {
      const quote = r.pick(['"', "'"]);
      return quote + value + quote;
    };
    const latAttr = `lat${r.chance(0.1) ? ' = ' : '='}${quoted(broken === 'lat' ? garbage() : latText)}`;
    const lonAttr = `lon=${quoted(broken === 'lon' ? garbage() : lonText)}`;
    // Apple Health writes lon first. An unrelated attribute may mention lat/lon in its value.
    let attrs = r.chance(0.5)
      ? ` ${latAttr}${r.pick([' ', '\n', '\t'])}${lonAttr}`
      : ` ${lonAttr} ${latAttr}`;
    if (r.chance(0.1)) attrs += ` foo="lat='9' lon='9' >"`;

    const children: string[] = [];
    let time = NaN;
    if (r.chance(0.3)) children.push(el('ele', (r.next() * 3000).toFixed(1)));
    const timeKind = r.next();
    if (timeKind < 0.75) {
      const [text, epochS] = clock.next();
      time = epochS;
      if (r.chance(0.05)) children.push(el('time', `<![CDATA[${text}]]>`));
      else if (r.chance(0.05)) children.push(el('time', text.replace('-', '-<!-- c -->')));
      else children.push(el('time', text));
    } else if (timeKind < 0.82) {
      children.push(
        el('time', r.pick(['', 'yesterday', '1682949662', '2023-13-45T00:00:00Z', '01.05.2023'])),
      );
    } else if (timeKind < 0.85) {
      children.push(`<${prefix}time/>`);
    }
    let tooInaccurate = false;
    if (r.chance(0.4)) {
      const kind = r.next();
      if (kind < 0.4) {
        children.push(
          el(
            'extensions',
            `<gpxtpx:TrackPointExtension><gpxtpx:hr>${100 + r.int(80)}</gpxtpx:hr>` +
              `<gpxtpx:cad>80</gpxtpx:cad></gpxtpx:TrackPointExtension>`,
          ),
        );
      } else if (kind < 0.8) {
        // Apple Health: horizontal accuracy in metres; above 65 the sample is not GPS.
        const [text, drop] = r.pick<[string, boolean]>([
          ['3.2', false],
          ['64.99', false],
          ['65', false],
          ['65.0', false],
          ['65.01', true],
          ['66', true],
          ['1414.2', true],
          ['6.6e1', true],
          ['0', false],
          ['', false],
          ['abc', false],
          ['-1', true], // Core Location: no valid position at all
          ['-0.5', true],
        ]);
        tooInaccurate = drop;
        children.push(
          el(
            'extensions',
            `<speed>2.9</speed><course>180.1</course><hAcc>${text}</hAcc><vAcc>99.5</vAcc>`,
          ),
        );
      } else {
        // Traps: a <time>, <name> and <type> that belong to something else.
        children.push(
          el(
            'extensions',
            `<x:lap><x:time>2001-01-01T00:00:00Z</x:time><x:name>trap</x:name>` +
              `<x:type>swimming</x:type></x:lap>`,
          ),
        );
      }
    }
    if (r.chance(0.1)) children.push(el('name', 'point name trap'));
    if (r.chance(0.05)) {
      children.push(
        el('link', el('text', 'trap') + el('type', 'cycling'), ' href="http://x/?a=1&amp;b=2"'),
      );
    }
    // The schema fixes the order of the children; real writers do not all care.
    shuffle(children, r);
    const xml =
      children.length === 0 && r.chance(0.6)
        ? `<${prefix}${tag}${attrs}${r.chance(0.5) ? ' ' : ''}/>`
        : el(tag, newline + children.join(newline) + newline, attrs);
    return { xml, point: { lat, lng, time, kept: broken === '' && !tooInaccurate } };
  };

  // <metadata>
  let metadataName: string | undefined;
  let metadataTime = NaN;
  let metadata = '';
  if (r.chance(0.6)) {
    let body = '';
    if (r.chance(0.4)) {
      const [written, name] = r.pick(GPX_NAMES);
      body += el('name', written);
      metadataName = name;
    }
    if (r.chance(0.3)) body += el('author', el('name', 'Author trap'));
    if (r.chance(0.6)) {
      const [text, epochS] = randomTime(r);
      body += el('time', text);
      metadataTime = epochS;
    }
    if (r.chance(0.2)) body += `<${prefix}bounds minlat="1" minlon="2" maxlat="3" maxlon="4"/>`;
    metadata = el('metadata', newline + body + newline) + filler();
  }

  // <wpt>: places of interest, never part of the route.
  const waypoints: string[] = [];
  for (let i = r.chance(0.3) ? r.int(3) + 1 : 0; i > 0; i--) {
    waypoints.push(
      el('wpt', el('name', 'Waypoint trap') + el('type', 'swimming'), ' lat="5" lon="5"'),
    );
    if (r.chance(0.3)) waypoints.push(point('wpt').xml);
  }

  // <trk>
  const trackLists: ModelPoint[][] = [];
  let trackName: string | undefined;
  let trackSport: Sport | undefined;
  let trackTypeSeen = false;
  const tracks: string[] = [];
  for (let k = r.pick([0, 1, 1, 1, 1, 2, 3]); k > 0; k--) {
    const head: string[] = [];
    if (r.chance(0.6)) {
      const [written, name] = r.pick(GPX_NAMES);
      head.push(el('name', written));
      trackName ??= name;
    }
    if (r.chance(0.2)) head.push(el('desc', 'Description trap'));
    if (r.chance(0.5)) {
      const [written, sport] = r.pick(GPX_TYPES);
      head.push(el('type', written));
      if (!trackTypeSeen) {
        trackTypeSeen = true;
        trackSport = sport;
      }
    }
    if (r.chance(0.2)) {
      head.push(el('extensions', '<x:name>trap</x:name><x:type>swimming</x:type>'));
    }
    const segments: string[] = [];
    for (let s = r.pick([0, 1, 1, 1, 2, 3]); s > 0; s--) {
      const list: ModelPoint[] = [];
      let body = '';
      for (let i = r.pick([0, 1, 2, 3, 5, 8]); i > 0; i--) {
        const made = point('trkpt');
        body += made.xml + filler();
        list.push(made.point);
      }
      segments.push(el('trkseg', newline + body));
      trackLists.push(list);
    }
    // Name and type normally come first; sloppy files have them after the segments.
    const body = r.chance(0.85)
      ? head.join(newline) + newline + segments.join(filler())
      : segments.join(filler()) + newline + head.join(newline);
    tracks.push(el('trk', newline + body + newline));
  }

  // <rte>: only used when no track point survives.
  const routeLists: ModelPoint[][] = [];
  let routeName: string | undefined;
  let routeSport: Sport | undefined;
  let routeTypeSeen = false;
  const routes: string[] = [];
  for (let k = r.chance(0.35) ? r.int(2) + 1 : 0; k > 0; k--) {
    let body = '';
    if (r.chance(0.6)) {
      const [written, name] = r.pick(GPX_NAMES);
      body += el('name', written);
      routeName ??= name;
    }
    if (r.chance(0.4)) {
      const [written, sport] = r.pick(GPX_TYPES);
      body += el('type', written);
      if (!routeTypeSeen) {
        routeTypeSeen = true;
        routeSport = sport;
      }
    }
    const list: ModelPoint[] = [];
    for (let i = r.pick([0, 1, 2, 4]); i > 0; i--) {
      const made = point('rtept');
      body += made.xml + filler();
      list.push(made.point);
    }
    routeLists.push(list);
    routes.push(el('rte', newline + body));
  }

  const parts = r.chance(0.8)
    ? [...waypoints, ...routes, ...tracks] // schema order
    : [...tracks, ...waypoints, ...routes];
  const doctype = "<!DOCTYPE gpx [ <!ENTITY x \"<trkpt lat='9' lon='9'/>\"> ]>";
  const namespace = prefix
    ? ` xmlns:${prefix.slice(0, -1)}="http://www.topografix.com/GPX/1/1"`
    : ' xmlns="http://www.topografix.com/GPX/1/1"';
  const xml =
    (r.chance(0.2) ? '﻿' : '') +
    (r.chance(0.2) ? '   \n' : '') +
    (r.chance(0.8) ? '<?xml version="1.0" encoding="UTF-8"?>' : '') +
    newline +
    (r.chance(0.1) ? doctype : '') +
    `<${prefix}gpx${r.chance(0.8) ? ' version="1.1"' : ''} creator="fuzz &quot;gen&quot; > 1"` +
    `${namespace}>${newline}${metadata}${parts.join(filler())}${newline}</${prefix}gpx>${newline}`;

  // What has to come out.
  let segments = expectedSegments(trackLists);
  const useRoute = segments.length === 0;
  if (useRoute) segments = expectedSegments(routeLists);
  if (segments.reduce((n, seg) => n + seg.lat.length, 0) < 2) return { xml, expected: null };
  const expected: ExpectedActivity = { segments };
  const name = (useRoute ? routeName : trackName) ?? metadataName;
  if (name !== undefined) expected.name = name;
  const sport = useRoute ? routeSport : trackSport;
  if (sport !== undefined) expected.sport = sport;
  // The first kept point that has a time states the start; the metadata time is the file's date.
  const firstTimed = (useRoute ? routeLists : trackLists)
    .flat()
    .find((p) => p.kept && !Number.isNaN(p.time));
  settleExpected(expected, [firstTimed?.time], metadataTime);
  return { xml, expected };
}

describe('parseGpx: generated documents', () => {
  beforeAll(() => void vi.useFakeTimers({ toFake: ['Date'], now: MODEL_NOW }));
  afterAll(() => void vi.useRealTimers());

  it('reads 2000 random valid files exactly as their model says', () => {
    let withTrack = 0;
    let timedSegments = 0;
    let untimedSegments = 0;
    const starts = { exact: 0, approximate: 0, none: 0 };
    for (let seed = 1; seed <= 2000; seed++) {
      const { xml, expected } = randomGpx(seed);
      // A file name that is only an id, so that no name can come from there.
      const actual = parseGpx(xml, 'activities/1234567890.gpx');
      const context = `seed ${seed}:\n${xml}`;
      if (expected === null) {
        expect(actual, context).toEqual([]);
        continue;
      }
      expect(actual.length, context).toBe(1);
      expectActivity(actual[0] as ParsedActivity, expected, context);
      withTrack++;
      for (const seg of expected.segments) {
        if (seg.time) timedSegments++;
        else untimedSegments++;
      }
      starts[startKind(expected)]++;
    }
    // The generator must not have drifted into producing only trivial files.
    expect(withTrack).toBeGreaterThan(1000);
    expect(timedSegments).toBeGreaterThan(500);
    expect(untimedSegments).toBeGreaterThan(500);
    // Nor into files that all end the same way: recordings with their start, routes that only
    // have the date of their file, and routes without any date were each seen often.
    expect(starts.exact).toBeGreaterThan(500);
    expect(starts.approximate).toBeGreaterThan(100);
    expect(starts.none).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------------------------
// TCX generated from a model
// ---------------------------------------------------------------------------------------------

/**
 * A random, valid TCX file and the activities `parseTcx` has to make of it: one per <Activity>
 * that has at least two positioned trackpoints, or, when there is none, one per such <Course>.
 */
function randomTcx(seed: number): { xml: string; expected: ExpectedActivity[] } {
  const r = rng(seed);
  const prefix = r.pick(['', '', '', 'tcx:', 'ns1:']);
  const newline = r.pick(['', '\n', '\r\n', '\n   ']);
  const el = (name: string, body: string, attrs = ''): string =>
    `<${prefix}${name}${attrs}>${body}</${prefix}${name}>`;
  const filler = (): string =>
    (r.chance(0.1) ? r.pick(['<!-- <Trackpoint/> -->', '<?pi?>', ' ']) : '') + newline;

  const clock = fileClock(r);
  const trackpoint = (): { xml: string; point: ModelPoint } => {
    const children: string[] = [];
    let time = NaN;
    const timeKind = r.next();
    if (timeKind < 0.85) {
      const [text, epochS] = clock.next();
      time = epochS;
      children.push(el('Time', text));
    } else if (timeKind < 0.9) {
      children.push(el('Time', r.pick(['', 'soon', '12:00'])));
    }
    let lat = NaN;
    let lng = NaN;
    let kept = false;
    const positionKind = r.next();
    if (positionKind < 0.7) {
      const [latText, latValue] = randomCoordinate(r, 90);
      const [lngText, lngValue] = randomCoordinate(r, 180);
      lat = latValue;
      lng = lngValue;
      kept = true;
      const latitude = el('LatitudeDegrees', latText);
      const longitude = el('LongitudeDegrees', lngText);
      children.push(
        el('Position', r.chance(0.9) ? latitude + newline + longitude : longitude + latitude),
      );
    } else if (positionKind < 0.78) {
      // Half a position, or one that cannot be read: the trackpoint has no place on the map.
      children.push(
        el(
          'Position',
          r.pick([
            el('LatitudeDegrees', '52.5'),
            el('LongitudeDegrees', '13.4'),
            el('LatitudeDegrees', 'x') + el('LongitudeDegrees', '13.4'),
            el('LatitudeDegrees', '52,5') + el('LongitudeDegrees', '13,4'),
            '',
          ]),
        ),
      );
    } else if (positionKind < 0.82) {
      children.push(`<${prefix}Position/>`);
    } // else: no <Position> at all, the normal case before the first satellite fix
    if (r.chance(0.5)) children.push(el('AltitudeMeters', '31.5'));
    if (r.chance(0.7)) children.push(el('DistanceMeters', (r.next() * 1e4).toFixed(2)));
    if (r.chance(0.4)) children.push(el('HeartRateBpm', el('Value', '150')));
    if (r.chance(0.3)) {
      // Traps: extension elements whose names repeat those of the trackpoint itself.
      children.push(
        el(
          'Extensions',
          `<ns3:TPX><ns3:Speed>2.5</ns3:Speed><ns3:Time>2001-01-01T00:00:00Z</ns3:Time>` +
            `<ns3:LatitudeDegrees>1</ns3:LatitudeDegrees></ns3:TPX>`,
        ),
      );
    }
    shuffle(children, r);
    return {
      xml: el('Trackpoint', newline + children.join(newline) + newline),
      point: { lat, lng, time, kept },
    };
  };

  /** Zero to three <Track> elements; their points are appended to `lists`, one list per track. */
  const tracks = (lists: ModelPoint[][]): string => {
    let xml = '';
    for (let k = r.pick([0, 1, 1, 1, 2, 3]); k > 0; k--) {
      const list: ModelPoint[] = [];
      let body = '';
      for (let i = r.pick([0, 1, 2, 3, 6]); i > 0; i--) {
        const made = trackpoint();
        body += made.xml + filler();
        list.push(made.point);
      }
      lists.push(list);
      xml += el('Track', newline + body) + filler();
    }
    return xml;
  };

  /** A lap total as written, and what it adds to the sum (nothing unless a positive number). */
  const total = (candidates: readonly [string, number][]): [string, number] => r.pick(candidates);
  const sports: readonly [string, Sport | undefined][] = [
    ['Running', 'run'],
    ['Biking', 'ride'],
    ['Other', undefined],
    ['running', 'run'],
    ['Walking', 'walk'],
    ['Hiking', 'hike'],
  ];
  const notes: readonly [string, string | undefined][] = [
    ['Easy run', 'Easy run'],
    ['A &amp; B', 'A & B'],
    ['<![CDATA[Tempo <fast>]]>', 'Tempo <fast>'],
    ['  two\n  lines ', 'two lines'],
    ['x'.repeat(80), 'x'.repeat(80)],
    ['y'.repeat(81), undefined], // too long for a title: a description
    ['word '.repeat(40), undefined],
    ['   ', undefined],
  ];

  const activities: ExpectedActivity[] = [];
  let activitiesXml = '';
  const activityCount = r.pick([0, 1, 1, 1, 2, 3]);
  for (let a = 0; a < activityCount; a++) {
    const [sportLabel, sport] = r.pick(sports);
    const statesSport = r.chance(0.9);
    let body = '';
    let idS = NaN;
    let firstLapS = NaN;
    if (r.chance(0.85)) {
      const [text, epochS] = clock.stated();
      body += el('Id', text);
      idS = epochS;
    } else if (r.chance(0.3)) {
      body += el('Id', 'not-a-time');
    }
    const lists: ModelPoint[][] = [];
    let distanceM = 0;
    let durationS = 0;
    for (let l = r.pick([0, 1, 1, 2, 3]); l > 0; l--) {
      const [startText, startS] = clock.stated();
      if (Number.isNaN(firstLapS)) firstLapS = startS;
      let lap = '';
      if (r.chance(0.8)) {
        const [text, seconds] = total([
          ['600.0', 600],
          ['12.5', 12.5],
          ['3.25e2', 325],
          ['0', 0],
          ['', 0],
          ['abc', 0],
          ['-4', 0],
        ]);
        lap += el('TotalTimeSeconds', text);
        durationS += seconds;
      }
      if (r.chance(0.8)) {
        const [text, metres] = total([
          ['1000.0', 1000],
          ['2500.75', 2500.75],
          ['1e3', 1000],
          ['0', 0],
          ['', 0],
          ['n/a', 0],
          ['-10', 0],
        ]);
        lap += el('DistanceMeters', text);
        distanceM += metres;
      }
      if (r.chance(0.5)) lap += el('MaximumSpeed', '4.2') + el('Calories', '100');
      if (r.chance(0.1)) lap += el('Notes', 'Lap note trap');
      lap += tracks(lists);
      body += el('Lap', newline + lap, ` StartTime="${startText}"`) + filler();
    }
    let title: string | undefined;
    if (r.chance(0.5)) {
      const [written, name] = r.pick(notes);
      body += el('Notes', written);
      title = name;
    }
    if (r.chance(0.5)) {
      body += `<${prefix}Creator xsi:type="Device_t">${el('Name', 'Device trap')}</${prefix}Creator>`;
    }
    if (r.chance(0.2)) body = el('Training', el('Plan', el('Name', 'Plan trap'))) + body;
    activitiesXml += el('Activity', newline + body, statesSport ? ` Sport="${sportLabel}"` : '');
    activitiesXml += filler();

    const segments = expectedSegments(lists);
    if (segments.reduce((n, seg) => n + seg.lat.length, 0) < 2) continue;
    const expected: ExpectedActivity = { segments };
    if (title !== undefined) expected.name = title;
    if (statesSport && sport !== undefined) expected.sport = sport;
    // <Id>, else the first lap, else the first trackpoint that has a time (positioned or not).
    const firstTimed = lists.flat().find((p) => !Number.isNaN(p.time));
    settleExpected(expected, [idS, firstLapS, firstTimed?.time]);
    if (distanceM > 0) expected.distanceM = distanceM;
    if (durationS > 0) expected.durationS = durationS;
    activities.push(expected);
  }

  const courses: ExpectedActivity[] = [];
  let coursesXml = '';
  const courseCount = r.chance(0.35) ? r.int(2) + 1 : 0;
  for (let c = 0; c < courseCount; c++) {
    let body = '';
    const named = r.chance(0.8);
    if (named) body += el('Name', 'Sunday loop');
    const withLap = r.chance(0.6);
    if (withLap) {
      // A course lap has positions of its own; they are not part of the track.
      const corner = el('LatitudeDegrees', '1') + el('LongitudeDegrees', '2');
      body += el(
        'Lap',
        el('TotalTimeSeconds', '1800') +
          el('DistanceMeters', '5000.5') +
          el('BeginPosition', corner) +
          el('EndPosition', corner),
      );
    }
    const lists: ModelPoint[][] = [];
    body += tracks(lists);
    if (r.chance(0.5)) {
      body += el(
        'CoursePoint',
        el('Name', 'Left trap') +
          el('Time', '2001-01-01T00:00:00Z') +
          el('Position', el('LatitudeDegrees', '9') + el('LongitudeDegrees', '9')),
      );
    }
    coursesXml += el('Course', newline + body) + filler();

    const segments = expectedSegments(lists);
    if (segments.reduce((n, seg) => n + seg.lat.length, 0) < 2) continue;
    // A course is a plan: whatever times its points carry are made up, and none is handed on.
    for (const segment of segments) delete segment.time;
    const expected: ExpectedActivity = { segments };
    if (named) expected.name = 'Sunday loop';
    if (withLap) {
      expected.distanceM = 5000.5;
      expected.durationS = 1800;
    }
    courses.push(expected);
  }

  // The history folder refers to activities by their <Id>: not an activity itself.
  const folders = r.chance(0.2)
    ? el('Folders', el('History', el('ActivityRef', el('Id', '2001-01-01T00:00:00Z'))))
    : '';
  const activitiesPart = activityCount > 0 ? el('Activities', newline + activitiesXml) : '';
  const coursesPart = courseCount > 0 ? el('Courses', newline + coursesXml) : '';
  const author = r.chance(0.5)
    ? `<${prefix}Author xsi:type="Application_t">${el('Name', 'Author trap')}</${prefix}Author>`
    : '';
  const xml =
    (r.chance(0.3) ? '          ' : '') +
    (r.chance(0.1) ? '﻿' : '') +
    `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>${newline}` +
    `<${prefix}TrainingCenterDatabase xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    newline +
    folders +
    (r.chance(0.8) ? activitiesPart + coursesPart : coursesPart + activitiesPart) +
    author +
    `${newline}</${prefix}TrainingCenterDatabase>`;
  return { xml, expected: activities.length > 0 ? activities : courses };
}

describe('parseTcx: generated documents', () => {
  beforeAll(() => void vi.useFakeTimers({ toFake: ['Date'], now: MODEL_NOW }));
  afterAll(() => void vi.useRealTimers());

  it('reads 2000 random valid files exactly as their model says', () => {
    let withResult = 0;
    let severalActivities = 0;
    let timedSegments = 0;
    const starts = { exact: 0, approximate: 0, none: 0 };
    for (let seed = 1; seed <= 2000; seed++) {
      const { xml, expected } = randomTcx(seed);
      const actual = parseTcx(xml, 'activities/1234567890.tcx');
      const context = `seed ${seed}:\n${xml}`;
      expect(actual.length, context).toBe(expected.length);
      actual.forEach((activity, i) => {
        expectActivity(activity, expected[i] as ExpectedActivity, context);
      });
      if (expected.length > 0) withResult++;
      if (expected.length > 1) severalActivities++;
      for (const activity of expected) {
        starts[startKind(activity)]++;
        for (const seg of activity.segments) if (seg.time) timedSegments++;
      }
    }
    expect(withResult).toBeGreaterThan(1000);
    expect(severalActivities).toBeGreaterThan(200);
    // Every way of ending up dated was seen often: recordings with their start, tracks whose
    // times were not believed, and courses and tracks without any date.
    expect(timedSegments).toBeGreaterThan(500);
    expect(starts.exact).toBeGreaterThan(500);
    expect(starts.approximate).toBeGreaterThan(100);
    expect(starts.none).toBeGreaterThan(100);
  });
});

// ---------------------------------------------------------------------------------------------
// Files shaped like those of particular tools
// ---------------------------------------------------------------------------------------------

describe('real-world shapes', () => {
  it('Runkeeper GPX: CDATA name and a <time> directly under <trk>', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Runkeeper - http://www.runkeeper.com" xmlns="http://www.topografix.com/GPX/1/1">
<trk>
  <name><![CDATA[Running 5/1/23 2:01 pm]]></name>
  <time>2023-05-01T12:01:02Z</time>
<trkseg>
<trkpt lat="52.516270000" lon="13.377700000"><ele>35.2</ele><time>2023-05-01T12:01:02Z</time></trkpt>
<trkpt lat="52.516370000" lon="13.377900000"><ele>35.4</ele><time>2023-05-01T12:01:09Z</time></trkpt>
</trkseg>
</trk>
</gpx>`;
    expect(parseGpx(xml, 'RK_gpx _2023-05-01_1401.gpx')).toEqual([
      {
        detail: 'full',
        name: 'Running 5/1/23 2:01 pm',
        startTime: Date.UTC(2023, 4, 1, 12, 1, 2),
        segments: [
          {
            lat: [52.51627, 52.51637],
            lng: [13.3777, 13.3779],
            time: [Date.UTC(2023, 4, 1, 12, 1, 2) / 1000, Date.UTC(2023, 4, 1, 12, 1, 9) / 1000],
          },
        ],
      },
    ]);
  });

  it('Polar Flow GPX: the author is not the name, milliseconds everywhere', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="Polar Flow">
  <metadata><author><name>Polar</name></author><time>2023-05-01T05:02:11.130Z</time></metadata>
  <trk><trkseg>
    <trkpt lat="60.21965833" lon="24.81365"><ele>12.0</ele><time>2023-05-01T05:02:12.130Z</time></trkpt>
    <trkpt lat="60.21967" lon="24.8137"><ele>12.0</ele><time>2023-05-01T05:02:13.130Z</time></trkpt>
  </trkseg></trk>
</gpx>`;
    const [a] = parseGpx(xml, 'Antti_2023-05-01_08-02-11.gpx');
    expect(a?.name).toBe('Antti_2023-05-01_08-02-11'); // nothing in the file, so the file name
    expect(a?.sport).toBeUndefined();
    expect(a?.startTime).toBe(Date.UTC(2023, 4, 1, 5, 2, 12, 130));
    expect(a?.segments[0]?.time?.[1]).toBeCloseTo(Date.UTC(2023, 4, 1, 5, 2, 13, 130) / 1000, 6);
  });

  it('OsmAnd GPX: self-describing metadata name, hdop and osmand extensions, three segments', () => {
    const pt = (i: number): string =>
      `<trkpt lat="${(48.1 + i * 1e-4).toFixed(7)}" lon="${(11.5 + i * 1e-4).toFixed(7)}">` +
      `<ele>519.${i}</ele><time>2023-05-01T12:01:${pad(i)}Z</time><hdop>3.${i}</hdop>` +
      `<extensions><osmand:speed>1.${i}</osmand:speed></extensions></trkpt>`;
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<gpx version="1.1" creator="OsmAnd 4.4.7" xmlns="http://www.topografix.com/GPX/1/1" xmlns:osmand="https://osmand.net">
  <metadata><name>2023-05-01_14-01_Mon</name><time>2023-05-01T12:30:00Z</time></metadata>
  <trk><trkseg>${pt(0)}${pt(1)}</trkseg><trkseg>${pt(2)}</trkseg><trkseg>${pt(3)}${pt(4)}</trkseg></trk>
  <extensions><osmand:show_arrows>false</osmand:show_arrows><osmand:time>ignored</osmand:time></extensions>
</gpx>`;
    const [a] = parseGpx(xml);
    expect(a?.name).toBe('2023-05-01_14-01_Mon');
    expect(a?.segments.map((seg) => seg.lat.length)).toEqual([2, 1, 2]);
    // hdop is a unitless quality figure, not Apple's accuracy in metres: nothing is dropped.
    expect(a?.startTime).toBe(Date.UTC(2023, 4, 1, 12, 1, 0));
  });

  it('GPSBabel GPX 1.0: course, speed, fix and sat children do not disturb the point', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.0" creator="GPSBabel - http://www.gpsbabel.org" xmlns="http://www.topografix.com/GPX/1/0">
<time>2009-10-17T22:58:43Z</time>
<bounds minlat="47.644548" minlon="-122.326897" maxlat="47.644548" maxlon="-122.326897"/>
<trk><name>ACTIVE LOG</name><number>1</number>
<trkseg>
<trkpt lat="47.644548" lon="-122.326897"><ele>4.46</ele><time>2009-10-17T18:37:26Z</time><course>201.1</course><speed>1.5</speed><fix>3d</fix><sat>8</sat><hdop>1.1</hdop></trkpt>
<trkpt lat="-47.644548" lon="122.326897"><ele>4.94</ele><time>2009-10-17T18:37:31Z</time></trkpt>
</trkseg></trk></gpx>`;
    const [a] = parseGpx(xml);
    expect(a?.name).toBe('ACTIVE LOG');
    // Signs are kept as written: north/east positive, south/west negative, never swapped.
    expect(a?.segments[0]?.lat).toEqual([47.644548, -47.644548]);
    expect(a?.segments[0]?.lng).toEqual([-122.326897, 122.326897]);
    expect(a?.startTime).toBe(Date.UTC(2009, 9, 17, 18, 37, 26));
  });

  it('GPX with attribute values written as character references (legal XML)', () => {
    const xml = `<gpx><trk><trkseg>
      <trkpt lat="&#53;&#50;&#46;&#53;" lon="&#x31;&#x33;&#x2e;&#x34;"><time>2023-05-01T1&#48;:00:00Z</time></trkpt>
      <trkpt lat="52.6" lon="13.5"><time>2023-05-01T10:00:05Z</time></trkpt>
    </trkseg></trk></gpx>`;
    const [a] = parseGpx(xml);
    expect(a?.segments).toEqual([
      {
        lat: [52.5, 52.6],
        lng: [13.4, 13.5],
        time: [Date.UTC(2023, 4, 1, 10) / 1000, Date.UTC(2023, 4, 1, 10, 0, 5) / 1000],
      },
    ]);
  });

  it('Fitbit TCX: local times with a UTC offset in Id, lap and trackpoints', () => {
    const tp = (hms: string, lat: number): string =>
      `<Trackpoint><Time>2019-11-21T${hms}.000-06:00</Time><Position>` +
      `<LatitudeDegrees>${lat}</LatitudeDegrees><LongitudeDegrees>-93.26</LongitudeDegrees>` +
      `</Position><AltitudeMeters>250.1</AltitudeMeters><DistanceMeters>0.0</DistanceMeters>` +
      `<HeartRateBpm><Value>88</Value></HeartRateBpm></Trackpoint>`;
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
<Activities><Activity Sport="Running"><Id>2019-11-21T23:54:25.000-06:00</Id>
<Lap StartTime="2019-11-21T23:54:25.000-06:00"><TotalTimeSeconds>1933.0</TotalTimeSeconds><DistanceMeters>4828.03</DistanceMeters><Calories>383</Calories><Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod>
<Track>${tp('23:54:25', 44.97)}${tp('23:54:30', 44.9701)}</Track></Lap>
<Creator xsi:type="Device_t"><Name>Fitbit Charge 3</Name><UnitId>0</UnitId><ProductID>0</ProductID></Creator>
</Activity></Activities></TrainingCenterDatabase>`;
    // 23:54 at UTC-6 is 05:54 UTC on the NEXT day.
    const start = Date.UTC(2019, 10, 22, 5, 54, 25);
    expect(parseTcx(xml, '27341865012.tcx')).toEqual([
      {
        detail: 'full',
        sport: 'run',
        startTime: start,
        distanceM: 4828.03,
        durationS: 1933,
        segments: [
          { lat: [44.97, 44.9701], lng: [-93.26, -93.26], time: [start / 1000, start / 1000 + 5] },
        ],
      },
    ]);
  });

  it('Runtastic-style TCX: lower-case sport, everything on one line, namespace prefixes', () => {
    const tp = (s: number): string =>
      `<tcx:Trackpoint><tcx:Time>2015-03-21T09:32:${pad(s)}.000Z</tcx:Time><tcx:Position>` +
      `<tcx:LatitudeDegrees>48.2${s}</tcx:LatitudeDegrees><tcx:LongitudeDegrees>16.3${s}` +
      `</tcx:LongitudeDegrees></tcx:Position></tcx:Trackpoint>`;
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?><tcx:TrainingCenterDatabase xmlns:tcx="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">` +
      `<tcx:Activities><tcx:Activity Sport="running"><tcx:Id>2015-03-21T09:32:45.000Z</tcx:Id>` +
      `<tcx:Lap StartTime="2015-03-21T09:32:45.000Z"><tcx:Track>${tp(45)}${tp(50)}</tcx:Track></tcx:Lap>` +
      `</tcx:Activity></tcx:Activities></tcx:TrainingCenterDatabase>`;
    const [a] = parseTcx(xml);
    expect(a?.sport).toBe('run');
    expect(a?.segments[0]?.lat).toEqual([48.245, 48.25]);
    expect(a?.segments[0]?.lng).toEqual([16.345, 16.35]);
  });
});

// ---------------------------------------------------------------------------------------------
// Regression tests: defects found by the tests above (or while writing them)
// ---------------------------------------------------------------------------------------------

describe('regressions', () => {
  // The GPX schema types lat/lon as xsd:decimal, which Java binds to BigDecimal; a BigDecimal
  // made straight from a double prints the complete binary expansion. `parseXmlNumber` used to
  // reject anything longer than 40 characters, so every point of such a file was skipped and the
  // file was reported as having no GPS track.
  it('accepts the long decimals Java tools write', () => {
    const lat = '52.5162700000000015177192835835739970207214355468750';
    const lon = '-0.0001234999999999999989567621100089738320093601942062377929687500';
    expect(lat.length).toBeGreaterThan(40);
    expect(parseXmlNumber(lat)).toBe(52.51627);
    expect(parseXmlNumber(lon)).toBe(-0.0001235);
    expect(parseXmlNumber((1e-7).toFixed(100))).toBe(1e-7);

    const gpx = `<gpx><trk><trkseg><trkpt lat="${lat}" lon="${lon}"/><trkpt lat="${lat}" lon="0.5"/></trkseg></trk></gpx>`;
    expect(parseGpx(gpx)[0]?.segments).toEqual([
      { lat: [52.51627, 52.51627], lng: [-0.0001235, 0.5] },
    ]);

    const position = `<Position><LatitudeDegrees>${lat}</LatitudeDegrees><LongitudeDegrees>${lon}</LongitudeDegrees></Position>`;
    const tcx = `<TrainingCenterDatabase><Activities><Activity Sport="Running"><Lap><Track><Trackpoint>${position}</Trackpoint><Trackpoint>${position}</Trackpoint></Track></Lap></Activity></Activities></TrainingCenterDatabase>`;
    expect(parseTcx(tcx)[0]?.segments[0]?.lat).toEqual([52.51627, 52.51627]);
  });

  // An emoji takes two UTF-16 units. Cutting a long name at exactly 200 units could keep the first
  // unit and drop the second, leaving a string that is not valid text: `encodeURIComponent`
  // throws on it and it cannot be written as UTF-8 without loss.
  it('never cuts a name in the middle of a character', () => {
    const wellFormed = (s: string): boolean => {
      try {
        encodeURIComponent(s);
        return true;
      } catch {
        return false;
      }
    };
    const track = '<trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg>';
    for (let lead = 195; lead <= 201; lead++) {
      const long = 'a'.repeat(lead) + '\u{1F3C3}\u{1F600} and on and on';
      const name = parseGpx(`<gpx><trk><name>${long}</name>${track}</trk></gpx>`)[0]?.name ?? '';
      expect(name.length, `lead ${lead}`).toBeGreaterThanOrEqual(199);
      expect(name.length, `lead ${lead}`).toBeLessThanOrEqual(200);
      expect(long.startsWith(name), `lead ${lead}`).toBe(true);
      expect(wellFormed(name), `lead ${lead}`).toBe(true);

      const fromFile = nameFromFileName(`${long}.gpx`) ?? '';
      expect(fromFile.length, `lead ${lead}`).toBeLessThanOrEqual(200);
      expect(long.startsWith(fromFile) && fromFile.length >= 199, `lead ${lead}`).toBe(true);
      expect(wellFormed(fromFile), `lead ${lead}`).toBe(true);
    }
    // A name made of nothing but emoji is cut between two of them.
    const emoji = '\u{1F600}'.repeat(150);
    expect(parseGpx(`<gpx><trk><name>${emoji}</name>${track}</trk></gpx>`)[0]?.name).toBe(
      '\u{1F600}'.repeat(100),
    );
    // And a name cut after a space does not keep the space.
    const spaced = nameFromFileName(`${'b'.repeat(199)} tail.gpx`);
    expect(spaced).toBe('b'.repeat(199));
  });

  // Two laps of 1e308 m are each a number; their sum is Infinity, which used to be handed on as
  // the activity's distance (and, further on, would have become the user's total).
  it('does not report an infinite distance or duration when lap totals overflow', () => {
    const lap =
      '<Lap><TotalTimeSeconds>1e308</TotalTimeSeconds><DistanceMeters>1e308</DistanceMeters></Lap>';
    const xml = `<TrainingCenterDatabase><Activities><Activity Sport="Running">${lap}${lap}<Lap><Track>${tcxTrackpoint(1)}${tcxTrackpoint(2)}</Track></Lap></Activity></Activities></TrainingCenterDatabase>`;
    const [a] = parseTcx(xml);
    expect(a?.segments[0]?.lat.length).toBe(2);
    expect(a?.distanceM).toBeUndefined();
    expect(a?.durationS).toBeUndefined();
    expect(violation(parseTcx(xml))).toBeUndefined();
  });

  // Garmin Connect's type key for snowshoeing is "snow_shoe_ws" (the "_ws" marks winter sports).
  // The tag kept "snow shoe" from being recognised, so the label said nothing.
  it('understands Garmin type keys with a "_ws" or "_v2" tag', () => {
    expect(sportFromLabel('snow_shoe_ws')).toBe('hike');
    expect(sportFromLabel('snow_shoe')).toBe('hike');
    expect(sportFromLabel('skate_skiing_ws')).toBe('other');
    expect(sportFromLabel('resort_skiing_snowboarding_ws')).toBe('other');
    expect(sportFromLabel('tennis_v2')).toBe('other');
    expect(sportFromLabel('multi_sport_v2')).toBe('other');
    // The tags alone, or on something unknown, still say nothing.
    expect(sportFromLabel('ws')).toBeUndefined();
    expect(sportFromLabel('v2')).toBeUndefined();
    expect(sportFromLabel('winter_sports_ws')).toBeUndefined();
    const gpx = `<gpx><trk><type>snow_shoe_ws</type><trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>`;
    expect(parseGpx(gpx)[0]?.sport).toBe('hike');
  });

  // The "too long to be a label" test used to run before the padding was removed, so a label in
  // a wide fixed-width column or an indented multi-line attribute was thrown away.
  it('ignores padding around a label, however much there is', () => {
    expect(sportFromLabel(`${' '.repeat(300)}Run${'\n'.repeat(300)}`)).toBe('run');
    expect(sportFromLabel(`\t${' '.repeat(500)}9`)).toBe('run');
    expect(sportFromLabel(' '.repeat(1000))).toBeUndefined();
    expect(sportFromLabel(`${' '.repeat(300)}${'run '.repeat(60)}`)).toBeUndefined(); // free text
  });

  // The end of a DOCTYPE was found by counting '<' and '[' against '>' and ']' in ONE counter. A
  // declaration in the internal subset that lost its '>' left that count one too high for good,
  // the DOCTYPE never ended, and the whole document was skipped as if it belonged to it: no
  // element reported, nothing consumed, a perfectly good track read as an empty file.
  it('a DOCTYPE with a declaration left open does not swallow the document', () => {
    const body =
      '<gpx><trk><trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>';
    const expected = scanEvents(body);
    expect(expected.length).toBe(8); // 5 start tags (two of them self-closing) and 3 end tags

    const subsets = [
      '<!ELEMENT a EMPTY\n<!ELEMENT b EMPTY>\n', // the first declaration left open
      '<!ELEMENT a EMPTY>\n<!ATTLIST a\n  b CDATA #IMPLIED\n<!ELEMENT b EMPTY>\n', // one in between
      '<!ELEMENT a EMPTY>\n<!ELEMENT b EMPTY\n', // the last one
      '<!ELEMENT a EMPTY\n<!ELEMENT b EMPTY\n<!ELEMENT c EMPTY\n', // all of them
      '<!ELEMENT a EMPTY', // directly before the closing bracket
      '<!ELEMENT a EMPTY>>\n<!ELEMENT b EMPTY>\n', // one '>' too many instead of one too few
      '<!ELEMENT a EMPTY>>>>\n<!ELEMENT b EMPTY\n', // both
      // Nothing wrong here, but full of closers that do not count: in a comment, in quoted
      // strings, in a processing instruction.
      '<!-- ]> --><!ELEMENT a EMPTY>\n<!ENTITY e "]><gpx>">\n<!ENTITY f \']>\'>\n<?pi ]> ?>\n',
      '',
    ];
    for (const subset of subsets) {
      const doc = `<?xml version="1.0"?>\n<!DOCTYPE gpx [\n${subset}]>\n${body}`;
      const label = JSON.stringify(subset);
      expect(
        scanEvents(doc).filter((e) => e[0] !== 'text'),
        label,
      ).toEqual(expected);
      expect(scanXml(doc, {}), label).toBe(doc.length);
      expect(parseGpx(doc)[0]?.segments, label).toEqual([{ lat: [1, 1.1], lng: [2, 2.1] }]);

      // Fed in two pieces cut anywhere, the same tags come out and nothing is left over.
      const whole: string[] = [];
      scanXml(doc, structureCollector(whole));
      for (let cut = 0; cut <= doc.length; cut++) {
        const { seen, carry } = scanInPieces(doc, [cut]);
        if (carry !== '' || seen.length !== whole.length || seen.join() !== whole.join()) {
          expect.fail(`${label} cut at ${cut}: ${JSON.stringify(seen)} carry ${carry}`);
        }
      }
    }

    // Still true: a DOCTYPE whose bracket is never closed has not ended, so nothing after it is
    // reported and the caller is told to wait for more input.
    const open = `<!DOCTYPE gpx [\n<!ELEMENT a EMPTY>\n${body}`;
    expect(scanEvents(open)).toEqual([]);
    expect(scanXml(open, {})).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// The small helpers under hostile input
// ---------------------------------------------------------------------------------------------

describe('helpers: hostile input', () => {
  /** Characters that file names, dates and numbers are made of, plus some that have no business there. */
  const SOUP = [
    ...'0123456789',
    ...'0123456789',
    ...'-:.TZ+ ,/\\_()',
    ...'eEaApPmMxX',
    ...'gpxtcxfitRoute',
    'é',
    '́',
    '\u{1F600}',
    '\ud83d', // a lone half of an emoji
    '\u0000',
    '\n',
    '\t',
    ' ',
    '‮',
    '%',
    '&',
    '<',
  ];
  const soup = (r: Rng, maxLength: number): string => {
    let s = '';
    for (let i = r.int(maxLength + 1); i > 0; i--) s += r.pick(SOUP);
    return s;
  };

  it('parseXmlDateTime: any text gives NaN or a plausible instant, and never throws', () => {
    const r = rng(77);
    const stamps = [
      '2024-05-01T10:00:00Z',
      '2024-05-01T10:00:00.123+02:00',
      '2024-02-29 23:59:59',
      '1999-12-31T23:59:60Z',
      '0000-01-01T00:00:00Z',
      '9999-12-31T23:59:59.999999999Z',
    ];
    // Year 0 to year 9999, with a day to spare on either side for the zone offset.
    // (Written out because Date.UTC takes the year 0 to mean 1900.)
    const earliest = -62_167_219_200 - 5 * 86_400;
    const latest = Date.UTC(9999, 11, 31) / 1000 + 5 * 86_400;
    for (let round = 0; round < 20_000; round++) {
      let text: string;
      if (r.chance(0.5)) {
        text = soup(r, 40);
      } else {
        // A real time stamp with a few characters replaced, removed or added.
        const chars = [...r.pick(stamps)];
        for (let edits = 1 + r.int(3); edits > 0; edits--) {
          const at = r.int(chars.length + 1);
          const what = r.int(3);
          if (what === 0) chars.splice(at, 1);
          else if (what === 1) chars.splice(at, 0, r.pick(SOUP));
          else chars[Math.min(at, chars.length - 1)] = r.pick(SOUP);
        }
        text = chars.join('');
      }
      const seconds = parseXmlDateTime(text);
      if (Number.isNaN(seconds)) continue;
      if (!Number.isFinite(seconds) || seconds < earliest || seconds > latest) {
        expect.fail(`round ${round}: ${JSON.stringify(text)} gave ${seconds}`);
      }
      // What is accepted starts with a date, whatever follows.
      if (!/^\d{4}-\d\d-\d\d/.test(text.trim())) {
        expect.fail(`round ${round}: ${JSON.stringify(text)} was read as a time (${seconds})`);
      }
    }
    expect(parseXmlDateTime('2024-05-01T10:00:00Z'.repeat(1_000_000))).toBeNaN();
  });

  it('parseXmlNumber: agrees with Number() on what it accepts, and rejects the rest', () => {
    const r = rng(78);
    let accepted = 0;
    for (let round = 0; round < 20_000; round++) {
      let text = '';
      for (let i = r.int(14); i > 0; i--)
        text += r.pick([...'0123456789', ...'0123456789.-+eE x,']);
      const value = parseXmlNumber(text);
      if (Number.isNaN(value)) continue;
      accepted++;
      // Number() also takes "", " ", "0x10", "Infinity" and "1e5" ; only the last is a number in
      // XML, and none of the others may get through as a coordinate.
      if (value !== Number(text.trim()) || !/^[-+.\deE]+$/.test(text.trim())) {
        expect.fail(`round ${round}: ${JSON.stringify(text)} gave ${value}`);
      }
    }
    expect(accepted).toBeGreaterThan(1000);
    for (const junk of [
      '',
      ' ',
      '0x10',
      'Infinity',
      '-Infinity',
      'NaN',
      '1,5',
      '1 5',
      '--1',
      '1e',
      'e5',
    ]) {
      expect(parseXmlNumber(junk), JSON.stringify(junk)).toBeNaN();
    }
    // Java prints small doubles in scientific notation ("-9.87E-4"); close to the Greenwich
    // meridian or the equator that is what a coordinate looks like.
    const gpx =
      '<gpx><trk><trkseg><trkpt lat="5.15E1" lon="-9.87E-4"/><trkpt lat="51.5001" lon="1.2e-3"/></trkseg></trk></gpx>';
    expect(parseGpx(gpx)[0]?.segments).toEqual([
      { lat: [51.5, 51.5001], lng: [-0.000987, 0.0012] },
    ]);
  });

  it('nameFromFileName: any file name gives undefined or a tidy title, and never throws', () => {
    const r = rng(79);
    const wellFormed = (s: string): boolean => {
      try {
        encodeURIComponent(s);
        return true;
      } catch {
        return false;
      }
    };
    let named = 0;
    let cut = 0;
    for (let round = 0; round < 20_000; round++) {
      let base = soup(r, 30);
      // Long names without path separators and dots, or only what follows the last one would be
      // looked at and the length limit never reached.
      if (r.chance(0.2)) base = soup(r, 420).replace(/[\\/.]/g, '-');
      // In most rounds the name is proper text: lone halves of characters are taken out (with the
      // "u" flag a surrogate range only matches halves that have no partner).
      const proper = r.chance(0.8);
      if (proper) base = base.replace(/[\ud800-\udfff]/gu, '');
      const fileName = base + r.pick(['', '.gpx', '.GPX', '.tcx', '.fit.gz', '.']);

      const name = nameFromFileName(fileName);
      if (name === undefined) continue;
      named++;
      if (name.length >= 199 && fileName.length > 210) cut++;
      let problem: string | undefined;
      if (name === '') problem = 'empty';
      else if (name.length > 200) problem = 'too long';
      else if (name !== name.trim()) problem = 'untrimmed';
      // Whatever is cut off for length, proper text must stay proper text.
      else if (proper && !wellFormed(name)) problem = 'half a character';
      if (problem !== undefined) {
        expect.fail(
          `round ${round}: ${JSON.stringify(fileName)} gave ${JSON.stringify(name)}: ${problem}`,
        );
      }
    }
    expect(named).toBeGreaterThan(1000);
    expect(cut).toBeGreaterThan(500); // the length limit was really exercised
    for (const nothing of [undefined, '', '.gpx', '   .gpx', '/', 'a/b/']) {
      expect(nameFromFileName(nothing), String(nothing)).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Sport labels under hostile input
// ---------------------------------------------------------------------------------------------

describe('sport labels: hostile input', () => {
  const validOrUndefined = (sport: Sport | undefined): boolean =>
    sport === undefined || ALL_SPORTS.includes(sport);

  it('returns undefined, without throwing, for values that are not labels at all', () => {
    const notLabels: unknown[] = [
      null,
      undefined,
      true,
      false,
      NaN,
      Infinity,
      -1,
      9.5,
      2 ** 53,
      {},
      [],
      ['run'],
      { toString: () => 'run' },
      Symbol('run'),
      10n,
      () => 'run',
      new Date(0),
      new String('run'),
    ];
    for (const value of notLabels) {
      let sport: Sport | undefined = 'run';
      expect(() => {
        sport = sportFromLabel(value as string);
      }).not.toThrow();
      expect(sport, String(typeof value)).toBeUndefined();
    }
    // Names that exist on every JavaScript object are not sports either.
    for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect(sportFromLabel(word), word).toBeUndefined();
    }
  });

  it('survives random strings: any characters, lone surrogates, absurd lengths', () => {
    const alphabet = [
      ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./()&',
      ...['é', 'ß', 'ø', 'İ', 'ı', 'ǅ', '́', ' ', '​', '﻿', '\uD83D', '\uDE00'],
      ...['走', 'бег', 'run', 'Run', 'ride', 'Virtual', 'trail', 'HKWorkoutActivityType', '\u0000'],
    ];
    for (let seed = 1; seed <= 5000; seed++) {
      const r = rng(seed);
      let label = '';
      for (let i = r.int(seed % 50 === 0 ? 400 : 24); i > 0; i--) label += r.pick(alphabet);
      let sport: Sport | undefined;
      expect(() => {
        sport = sportFromLabel(label);
      }, JSON.stringify(label)).not.toThrow();
      expect(validOrUndefined(sport), JSON.stringify(label)).toBe(true);
    }
    expect(sportFromLabel('run'.repeat(10_000_000))).toBeUndefined();
  });

  it('gives the same answer however a label is cased, separated or padded', () => {
    const labels: [words: string[], sport: Sport | undefined][] = [
      [['trail', 'run'], 'trail-run'],
      [['virtual', 'run'], 'other'],
      [['mountain', 'bike', 'ride'], 'ride'],
      [['e', 'bike', 'ride'], 'ride'],
      [['open', 'water', 'swimming'], 'other'],
      [['treadmill', 'running'], 'other'],
      [['indoor', 'cycling'], 'other'],
      [['nordic', 'walking'], 'walk'],
      [['snow', 'shoe'], 'hike'],
      [['course', 'a', 'pied'], 'run'],
      [['sortie', 'a', 'velo'], 'ride'],
      [['something', 'else'], undefined],
    ];
    const capital = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
    for (const [parts, sport] of labels) {
      const spellings = [
        parts.join(' '),
        parts.join('_'),
        parts.join('-'),
        parts.join('  '),
        parts.map(capital).join(''), // CamelCase, as in the Strava API
        parts.map(capital).join(' '),
        parts.join('_').toUpperCase(),
        `  ${parts.join(' ')}\n`,
        `HKWorkoutActivityType${parts.map(capital).join('')}`,
      ];
      for (const spelling of spellings) {
        expect(sportFromLabel(spelling), JSON.stringify(spelling)).toBe(sport);
      }
    }
    // Accents are decoration: composed, decomposed or missing, the label is the same.
    for (const label of ['Randonnée', 'Randonnée', 'Randonnee', 'RANDONNÉE']) {
      expect(sportFromLabel(label), label).toBe('hike');
    }
  });

  it('sportFromFit maps every enum value to a sport or undefined, and never throws', () => {
    const odd: unknown[] = [undefined, null, NaN, -1, 1.5, 256, 65535, '1', {}, Infinity];
    const sports: unknown[] = [...Array.from({ length: 256 }, (_, i) => i), ...odd];
    const subSports: unknown[] = [...Array.from({ length: 256 }, (_, i) => i), ...odd];
    for (const sport of sports) {
      for (const subSport of subSports) {
        const result = sportFromFit(sport as number, subSport as number);
        if (!validOrUndefined(result)) throw new Error(`${String(sport)}/${String(subSport)}`);
        // A sub-sport can turn a ground sport into 'other' or a trail run, never into a sport
        // of a different kind, and never make something out of nothing.
        const plain = sportFromFit(sport as number);
        if (plain === undefined || plain === 'other') expect(result).toBe(plain);
        else expect([plain, 'other', 'trail-run']).toContain(result);
      }
    }
    // Indoor and virtual sessions may carry coordinates, but not ones to claim ground with.
    expect(sportFromFit(1, 1)).toBe('other'); // treadmill
    expect(sportFromFit(1, 45)).toBe('other'); // indoor running
    expect(sportFromFit(1, 58)).toBe('other'); // virtual activity
    expect(sportFromFit(2, 6)).toBe('other'); // indoor cycling
    expect(sportFromFit(2, 58)).toBe('other');
    expect(sportFromFit(1, 3)).toBe('trail-run');
    expect(sportFromFit(2, 3)).toBe('ride'); // "trail" is only a kind of run
    expect(sportFromFit(0)).toBeUndefined();
  });
});
