import { describe, expect, it, vi } from 'vitest';
import { ingestActivity } from '../../engine';
import type { ParsedActivity } from '../../types';
import { growth, proportional } from '../../__tests__/cost';
import { parseTcx } from '../tcx';

// The largest document here is 9 MB: on a busy machine a test may take many times longer than
// usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const utcS = (...args: Parameters<typeof Date.UTC>) => Date.UTC(...args) / 1000;
const iso = (epochS: number) => new Date(epochS * 1000).toISOString();

function only(activities: ParsedActivity[]): ParsedActivity {
  expect(activities).toHaveLength(1);
  return activities[0]!;
}

const TCX_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase
  xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 http://www.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd"
  xmlns:ns5="http://www.garmin.com/xmlschemas/ActivityGoals/v1"
  xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2"
  xmlns:ns2="http://www.garmin.com/xmlschemas/UserProfile/v2"
  xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ns4="http://www.garmin.com/xmlschemas/ProfileExtension/v1">`;

const TCX_AUTHOR = `  <Author xsi:type="Application_t">
    <Name>Connect Api</Name>
    <Build><Version><VersionMajor>23</VersionMajor><VersionMinor>12</VersionMinor></Version></Build>
    <LangID>en</LangID>
    <PartNumber>006-D2449-00</PartNumber>
  </Author>`;

interface Point {
  /** Seconds after the start. */
  t: number;
  /** Omitted: the watch had no fix (or was indoors). */
  pos?: [lat: number, lon: number];
  dist?: number;
}

/** A trackpoint the way Garmin Connect writes it. */
function trackpoint(startS: number, p: Point): string {
  return `          <Trackpoint>
            <Time>${iso(startS + p.t)}</Time>${
              p.pos
                ? `
            <Position>
              <LatitudeDegrees>${p.pos[0]}</LatitudeDegrees>
              <LongitudeDegrees>${p.pos[1]}</LongitudeDegrees>
            </Position>
            <AltitudeMeters>35.20000076293945</AltitudeMeters>`
                : ''
            }
            <DistanceMeters>${p.dist ?? p.t * 3}</DistanceMeters>
            <HeartRateBpm>
              <Value>${120 + (p.t % 30)}</Value>
            </HeartRateBpm>
            <Extensions>
              <ns3:TPX>
                <ns3:Speed>3.0460000038146973</ns3:Speed>
                <ns3:RunCadence>82</ns3:RunCadence>
              </ns3:TPX>
            </Extensions>
          </Trackpoint>`;
}

function lap(
  startS: number,
  offsetS: number,
  seconds: number,
  metres: number,
  tracks: Point[][],
): string {
  return `      <Lap StartTime="${iso(startS + offsetS)}">
        <TotalTimeSeconds>${seconds}</TotalTimeSeconds>
        <DistanceMeters>${metres}</DistanceMeters>
        <MaximumSpeed>3.9189999103546143</MaximumSpeed>
        <Calories>62</Calories>
        <AverageHeartRateBpm>
          <Value>141</Value>
        </AverageHeartRateBpm>
        <MaximumHeartRateBpm>
          <Value>155</Value>
        </MaximumHeartRateBpm>
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
${tracks
  .map(
    (points) =>
      `        <Track>\n${points.map((p) => trackpoint(startS, p)).join('\n')}\n        </Track>`,
  )
  .join('\n')}
        <Extensions>
          <ns3:LX>
            <ns3:AvgSpeed>3.2</ns3:AvgSpeed>
            <ns3:AvgRunCadence>83</ns3:AvgRunCadence>
          </ns3:LX>
        </Extensions>
      </Lap>`;
}

function activity(sport: string, startS: number, laps: string[], extra = ''): string {
  return `    <Activity Sport="${sport}">
      <Id>${iso(startS)}</Id>
${laps.join('\n')}
${extra}      <Creator xsi:type="Device_t">
        <Name>Forerunner 245</Name>
        <UnitId>3999999999</UnitId>
        <ProductID>3076</ProductID>
        <Version><VersionMajor>13</VersionMajor><VersionMinor>0</VersionMinor></Version>
      </Creator>
    </Activity>`;
}

const START = utcS(2023, 5, 10, 6, 31, 12);

/** Three laps; GPS lock arrives 3 s into lap 1, and lap 3 has two tracks (a pause). */
const GARMIN_MULTI_LAP = `${TCX_HEAD}
  <Activities>
${activity('Running', START, [
  lap(START, 0, 312.0, 1000.0, [
    [
      { t: 0 },
      { t: 1 },
      { t: 2 },
      { t: 3, pos: [52.51627, 13.3777] },
      { t: 4, pos: [52.5163, 13.37776] },
      { t: 5, pos: [52.51634, 13.37781] },
    ],
  ]),
  lap(START, 312, 305.5, 1000.0, [
    [{ t: 312, pos: [52.5201, 13.3801] }, { t: 313 }, { t: 314, pos: [52.5202, 13.3803] }],
  ]),
  lap(START, 617.5, 120.25, 345.67, [
    [
      { t: 618, pos: [52.5251, 13.3851] },
      { t: 619, pos: [52.5252, 13.3852] },
    ],
    [{ t: 700 }, { t: 701 }],
    [
      { t: 730, pos: [52.5253, 13.3853] },
      { t: 731, pos: [52.5254, 13.3854] },
      { t: 732, pos: [52.5255, 13.3855] },
    ],
  ]),
])}
  </Activities>
${TCX_AUTHOR}
</TrainingCenterDatabase>
`;

describe('parseTcx: Garmin Connect export with several laps', () => {
  const a = only(parseTcx(GARMIN_MULTI_LAP));

  it('makes one segment per <Track> and skips trackpoints without a position', () => {
    expect(a.segments).toEqual([
      {
        lat: [52.51627, 52.5163, 52.51634],
        lng: [13.3777, 13.37776, 13.37781],
        time: [START + 3, START + 4, START + 5],
      },
      { lat: [52.5201, 52.5202], lng: [13.3801, 13.3803], time: [START + 312, START + 314] },
      { lat: [52.5251, 52.5252], lng: [13.3851, 13.3852], time: [START + 618, START + 619] },
      // The track of lap 3 without any position leaves no empty segment behind.
      {
        lat: [52.5253, 52.5254, 52.5255],
        lng: [13.3853, 13.3854, 13.3855],
        time: [START + 730, START + 731, START + 732],
      },
    ]);
  });

  it('reads sport and start time (from <Id>, not from the first positioned point)', () => {
    expect(a.sport).toBe('run');
    expect(a.startTime).toBe(START * 1000);
    expect(a.detail).toBe('full');
    expect(a.sourceId).toBeUndefined();
  });

  it('sums the laps for distance and duration, ignoring per-trackpoint distances', () => {
    expect(a.distanceM).toBeCloseTo(2345.67, 6);
    expect(a.durationS).toBeCloseTo(737.75, 6);
  });

  it('does not take the device or author name for the activity name', () => {
    expect(a.name).toBeUndefined();
  });

  it('produces something the engine turns into a stored activity', () => {
    const stored = ingestActivity(a, 'file', 1_700_000_000_000);
    expect(stored).not.toBeNull();
    expect(stored!.sport).toBe('run');
    expect(stored!.sportGuessed).toBe(false);
    expect(stored!.startTime).toBe(START * 1000);
    expect(stored!.distanceM).toBeCloseTo(2345.67, 6);
    expect(stored!.durationS).toBeCloseTo(737.75, 6);
  });
});

// ---------------------------------------------------------------------------------------------
// Strava bulk export: the original upload, with spaces before the XML declaration.
// ---------------------------------------------------------------------------------------------
const STRAVA_EXPORT = `          <?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 http://www.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd">
 <Activities>
  <Activity Sport="Biking">
   <Id>2019-07-21T08:15:23Z</Id>
   <Lap StartTime="2019-07-21T08:15:23Z">
    <TotalTimeSeconds>1830</TotalTimeSeconds>
    <DistanceMeters>12345.6</DistanceMeters>
    <Calories>0</Calories>
    <Intensity>Active</Intensity>
    <TriggerMethod>Manual</TriggerMethod>
    <Track>
     <Trackpoint>
      <Time>2019-07-21T08:15:23Z</Time>
      <Position>
       <LatitudeDegrees>45.5231</LatitudeDegrees>
       <LongitudeDegrees>-122.6765</LongitudeDegrees>
      </Position>
      <AltitudeMeters>15.0</AltitudeMeters>
      <DistanceMeters>0.0</DistanceMeters>
     </Trackpoint>
     <Trackpoint>
      <Time>2019-07-21T08:15:26Z</Time>
      <Position>
       <LatitudeDegrees>45.5233</LatitudeDegrees>
       <LongitudeDegrees>-122.6761</LongitudeDegrees>
      </Position>
      <AltitudeMeters>15.2</AltitudeMeters>
      <DistanceMeters>38.1</DistanceMeters>
     </Trackpoint>
    </Track>
   </Lap>
  </Activity>
 </Activities>
</TrainingCenterDatabase>
`;

describe('parseTcx: Strava export', () => {
  it('reads a file that starts with spaces before the XML declaration', () => {
    const a = only(parseTcx(STRAVA_EXPORT, 'activities/2543210987.tcx'));
    expect(a).toEqual({
      detail: 'full',
      sport: 'ride',
      startTime: Date.UTC(2019, 6, 21, 8, 15, 23),
      distanceM: 12345.6,
      durationS: 1830,
      segments: [
        {
          lat: [45.5231, 45.5233],
          lng: [-122.6765, -122.6761],
          time: [utcS(2019, 6, 21, 8, 15, 23), utcS(2019, 6, 21, 8, 15, 26)],
        },
      ],
    });
  });

  it('tolerates a byte-order mark, line breaks and tabs in front as well', () => {
    const body = STRAVA_EXPORT.trimStart();
    for (const prefix of ['\uFEFF', '\uFEFF   ', '\r\n\r\n', '\t\t  \n']) {
      expect(only(parseTcx(prefix + body)).segments[0]!.lat).toEqual([45.5231, 45.5233]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Sport, name, start time.
// ---------------------------------------------------------------------------------------------
describe('parseTcx: sport, name and start time', () => {
  const POINTS = `<Track>
      <Trackpoint><Time>2022-03-04T05:06:07Z</Time><Position><LatitudeDegrees>10.001</LatitudeDegrees><LongitudeDegrees>20.001</LongitudeDegrees></Position></Trackpoint>
      <Trackpoint><Time>2022-03-04T05:06:17Z</Time><Position><LatitudeDegrees>10.002</LatitudeDegrees><LongitudeDegrees>20.002</LongitudeDegrees></Position></Trackpoint>
    </Track>`;
  const doc = (activityAttrs: string, inner: string) =>
    `<TrainingCenterDatabase><Activities><Activity ${activityAttrs}>${inner}</Activity></Activities></TrainingCenterDatabase>`;

  it('maps the Sport attribute; "Other" and a missing attribute mean "not stated"', () => {
    const sportOf = (attrs: string) => only(parseTcx(doc(attrs, `<Lap>${POINTS}</Lap>`))).sport;
    expect(sportOf('Sport="Running"')).toBe('run');
    expect(sportOf('Sport="Biking"')).toBe('ride');
    expect(sportOf("Sport='Running'")).toBe('run');
    expect(sportOf('Sport="Other"')).toBeUndefined();
    expect(sportOf('')).toBeUndefined();
    expect(sportOf('Sport=""')).toBeUndefined();
    // Not in the schema, but written by some apps.
    expect(sportOf('Sport="Walking"')).toBe('walk');
    expect(sportOf('Sport="Hiking"')).toBe('hike');
    expect(sportOf('Sport="Swimming"')).toBe('other');
  });

  it('uses <Notes> as the name only when it is title-sized', () => {
    const nameOf = (notes: string) =>
      only(
        parseTcx(
          doc('Sport="Running"', `<Id>2022-03-04T05:06:07Z</Id><Lap>${POINTS}</Lap>${notes}`),
        ),
      ).name;
    expect(nameOf('<Notes>Lunch loop</Notes>')).toBe('Lunch loop');
    expect(nameOf('<Notes>\n  Tempo &amp; hills\n  </Notes>')).toBe('Tempo & hills');
    expect(nameOf(`<Notes>${'x'.repeat(80)}</Notes>`)).toBe('x'.repeat(80));
    expect(nameOf(`<Notes>${'x'.repeat(81)}</Notes>`)).toBeUndefined();
    expect(
      nameOf(
        '<Notes>Felt strong for the first half, then the wind picked up along the river and I had to slow down a lot. Left knee fine.</Notes>',
      ),
    ).toBeUndefined();
    expect(nameOf('<Notes></Notes>')).toBeUndefined();
    expect(nameOf('<Notes>   </Notes>')).toBeUndefined();
    expect(nameOf('<Notes/>')).toBeUndefined();
    expect(nameOf('')).toBeUndefined();
  });

  it('ignores <Notes> of a lap and <Name> of devices', () => {
    const xml = doc(
      'Sport="Running"',
      `<Lap><Notes>Lap note</Notes>${POINTS}</Lap><Creator><Name>Edge 530</Name></Creator><Training><Plan><Name>Plan name</Name></Plan></Training>`,
    );
    expect(only(parseTcx(xml)).name).toBeUndefined();
  });

  it('falls back to a meaningful file name for a single-activity file', () => {
    const xml = doc('Sport="Running"', `<Lap>${POINTS}</Lap>`);
    expect(only(parseTcx(xml, 'Sunday long run.tcx')).name).toBe('Sunday long run');
    expect(only(parseTcx(xml, 'activities/2543210987.tcx.gz')).name).toBeUndefined();
    expect(only(parseTcx(xml, 'activity_11223344556.tcx')).name).toBeUndefined();
    const withNotes = doc('Sport="Running"', `<Lap>${POINTS}</Lap><Notes>From notes</Notes>`);
    expect(only(parseTcx(withNotes, 'Sunday long run.tcx')).name).toBe('From notes');
  });

  it('takes the start time from <Id>, then the first lap, then the first trackpoint', () => {
    const lapWithStart = `<Lap StartTime="2022-03-04T05:06:00Z">${POINTS}</Lap>`;
    const startOf = (inner: string) => only(parseTcx(doc('Sport="Running"', inner))).startTime;
    expect(startOf(`<Id>2022-03-04T05:05:55Z</Id>${lapWithStart}`)).toBe(
      Date.UTC(2022, 2, 4, 5, 5, 55),
    );
    expect(startOf(`<Id>2022-03-04T07:05:55.000+02:00</Id>${lapWithStart}`)).toBe(
      Date.UTC(2022, 2, 4, 5, 5, 55),
    );
    expect(startOf(`<Id>not a time</Id>${lapWithStart}`)).toBe(Date.UTC(2022, 2, 4, 5, 6, 0));
    expect(startOf(lapWithStart)).toBe(Date.UTC(2022, 2, 4, 5, 6, 0));
    expect(startOf(`<Lap>${POINTS}</Lap>`)).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    // The first trackpoint counts even when it has no position yet.
    expect(
      startOf(
        `<Lap><Track><Trackpoint><Time>2022-03-04T05:06:01Z</Time></Trackpoint></Track>${POINTS}</Lap>`,
      ),
    ).toBe(Date.UTC(2022, 2, 4, 5, 6, 1));
  });

  it('passes over a start that cannot be a recording: a damaged <Id> gives way to the lap', () => {
    const lapWithStart = `<Lap StartTime="2022-03-04T05:06:00Z">${POINTS}</Lap>`;
    const parsed = (inner: string) => only(parseTcx(doc('Sport="Running"', inner)));
    // One flipped bit: the year 1025. And the zero of computer clocks, and the far future.
    for (const id of ['1025-03-04T05:05:55Z', '1970-01-01T00:00:00Z', '9999-12-31T23:59:59Z']) {
      const a = parsed(`<Id>${id}</Id>${lapWithStart}`);
      expect(a.startTime, id).toBe(Date.UTC(2022, 2, 4, 5, 6, 0));
      expect(a, id).not.toHaveProperty('startApprox');
      // The recording itself is untouched.
      expect(a.segments[0]!.time, id).toEqual([
        utcS(2022, 2, 4, 5, 6, 7),
        utcS(2022, 2, 4, 5, 6, 17),
      ]);
    }
    // Lap and <Id> both damaged: the first trackpoint knows.
    const both = parsed(
      `<Id>1025-03-04T05:05:55Z</Id><Lap StartTime="1970-01-01T00:00:00Z">${POINTS}</Lap>`,
    );
    expect(both.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    // An <Id> that is a possible date but years away from the recording is one damaged digit
    // (2002 for 2022) or a watch that did not know the date yet: the recording wins.
    const years = parsed(`<Id>2002-03-04T05:05:55Z</Id><Lap>${POINTS}</Lap>`);
    expect(years.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    expect(years).not.toHaveProperty('startApprox');
  });

  it('imports an activity whose times are all 1970 as a route without a date', () => {
    const zero = POINTS.replace(/2022-03-04T05:06/g, '1970-01-01T00:00');
    const a = only(
      parseTcx(
        doc(
          'Sport="Running"',
          `<Id>1970-01-01T00:00:00Z</Id><Lap StartTime="1970-01-01T00:00:00Z">${zero}</Lap>`,
        ),
      ),
    );
    expect(a.segments).toEqual([{ lat: [10.001, 10.002], lng: [20.001, 20.002] }]);
    expect(a).not.toHaveProperty('startTime');
    expect(a).not.toHaveProperty('startApprox');
    expect(a.sport).toBe('run');
    const now = Date.UTC(2026, 11, 5, 9, 0, 0);
    const stored = ingestActivity(a, 'file', now);
    expect(stored?.startTime).toBe(now);
    expect(stored?.startApprox).toBe(true);
  });

  it('takes the stated start as an approximate date when every point carries the same time', () => {
    // What a converter makes of a drawn route: the moment of conversion, everywhere.
    const frozen = POINTS.replace(/2022-03-04T05:06:\d\dZ/g, '2022-03-04T05:06:07Z');
    const a = only(
      parseTcx(doc('Sport="Running"', `<Id>2022-03-04T05:06:07Z</Id><Lap>${frozen}</Lap>`)),
    );
    expect(a.segments).toEqual([{ lat: [10.001, 10.002], lng: [20.001, 20.002] }]);
    expect(a.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    expect(a.startApprox).toBe(true);
  });

  it('does not believe times in the future, until their day has come', () => {
    // A damaged year, or a device with its date set wrong: 2090 in every place.
    const future = POINTS.replace(/2022-03-04/g, '2090-03-04');
    const xml = doc(
      'Sport="Running"',
      `<Id>2090-03-04T05:05:55Z</Id><Lap StartTime="2090-03-04T05:06:00Z">${future}</Lap>`,
    );
    const a = only(parseTcx(xml));
    expect(a.segments).toEqual([{ lat: [10.001, 10.002], lng: [20.001, 20.002] }]);
    expect(a).not.toHaveProperty('startTime');
    expect(a).not.toHaveProperty('startApprox');
    expect(a.sport).toBe('run');

    // Points of today under a start of 2090: the start gives way, the recording is kept.
    const b = only(
      parseTcx(doc('Sport="Running"', `<Id>2090-03-04T05:05:55Z</Id><Lap>${POINTS}</Lap>`)),
    );
    expect(b.segments[0]?.time).toHaveLength(2);
    expect(b.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    expect(b).not.toHaveProperty('startApprox');

    // Going by the clock at import: the day after, the same file is a recording.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2090, 2, 5) });
    try {
      const later = only(parseTcx(xml));
      expect(later.segments[0]?.time).toHaveLength(2);
      expect(later.startTime).toBe(Date.UTC(2090, 2, 4, 5, 5, 55));
      expect(later).not.toHaveProperty('startApprox');
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not fooled by a point without a time among points that carry the same time', () => {
    const point = (i: number, time: string | null) =>
      `<Trackpoint>${time === null ? '' : `<Time>${time}</Time>`}<Position><LatitudeDegrees>${10 + i / 1000}</LatitudeDegrees><LongitudeDegrees>20</LongitudeDegrees></Position></Trackpoint>`;
    const parsed = (times: (string | null)[]) =>
      only(
        parseTcx(
          doc(
            'Sport="Running"',
            `<Id>2022-03-04T05:06:07Z</Id><Lap><Track>${times.map((t, i) => point(i, t)).join('')}</Track></Lap>`,
          ),
        ),
      );
    // The point without a time costs the segment its times; the others still show a converter's
    // stamp, not a recording, so <Id> is no more than an approximate date.
    const stamp = '2022-03-04T05:06:07Z';
    for (const times of [
      [stamp, null, stamp],
      [null, stamp, stamp],
      [stamp, null, null],
    ]) {
      const a = parsed(times);
      expect(a.segments[0], String(times)).not.toHaveProperty('time');
      expect(a.startTime, String(times)).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
      expect(a.startApprox, String(times)).toBe(true);
    }
    // A recording that lost the time of one point keeps its exact start.
    const recording = parsed([stamp, null, '2022-03-04T05:06:17Z', '2022-03-04T05:06:27Z']);
    expect(recording.segments[0]).not.toHaveProperty('time');
    expect(recording.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    expect(recording).not.toHaveProperty('startApprox');
  });

  it('keeps the times of a recording whose every trackpoint sits in a <Track> of its own', () => {
    // No track holds two points to compare, but from track to track the times move forward.
    const track = (i: number, time: string) =>
      `<Track><Trackpoint><Time>${time}</Time><Position><LatitudeDegrees>${10 + i / 1000}</LatitudeDegrees><LongitudeDegrees>20</LongitudeDegrees></Position></Trackpoint></Track>`;
    const parsed = (times: string[]) =>
      only(
        parseTcx(
          doc(
            'Sport="Running"',
            `<Id>2022-03-04T05:06:07Z</Id><Lap>${times.map((t, i) => track(i, t)).join('')}</Lap>`,
          ),
        ),
      );
    const t = Date.UTC(2022, 2, 4, 5, 6, 7) / 1000;
    const recording = parsed([
      '2022-03-04T05:06:07Z',
      '2022-03-04T05:06:12Z',
      '2022-03-04T05:06:17Z',
    ]);
    expect(recording.segments.map((segment) => segment.time)).toEqual([[t], [t + 5], [t + 10]]);
    expect(recording.startTime).toBe(t * 1000);
    expect(recording).not.toHaveProperty('startApprox');
    // The same layout with a converter's stamp on every point is still no recording.
    const stamped = parsed([
      '2022-03-04T05:06:07Z',
      '2022-03-04T05:06:07Z',
      '2022-03-04T05:06:07Z',
    ]);
    expect(stamped.segments.every((segment) => !('time' in segment))).toBe(true);
    expect(stamped.startTime).toBe(t * 1000);
    expect(stamped.startApprox).toBe(true);
  });

  it('still dates a recording exactly when one trackpoint carries a time that cannot be real', () => {
    const point = (i: number, time: string) =>
      `<Trackpoint><Time>${time}</Time><Position><LatitudeDegrees>${10 + i / 1000}</LatitudeDegrees><LongitudeDegrees>20</LongitudeDegrees></Position></Trackpoint>`;
    const parsed = (id: string, times: string[]) =>
      only(
        parseTcx(
          doc(
            'Sport="Running"',
            `<Id>${id}</Id><Lap><Track>${times.map((t, i) => point(i, t)).join('')}</Track></Lap>`,
          ),
        ),
      );
    // One damaged year in the middle of the only track: <Id> is still the start.
    const middle = parsed('2022-03-04T05:06:07Z', [
      '2022-03-04T05:06:07Z',
      '2022-03-04T05:06:17Z',
      '1022-03-04T05:06:27Z',
      '2022-03-04T05:06:37Z',
    ]);
    expect(middle.segments[0]).not.toHaveProperty('time');
    expect(middle.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 7));
    expect(middle).not.toHaveProperty('startApprox');
    // A watch whose clock was not set when the activity began: <Id> and the first trackpoint
    // say 1980. The recording starts at its first believable time.
    const first = parsed('1980-01-06T00:00:00Z', [
      '1980-01-06T00:00:00Z',
      '2022-03-04T05:06:17Z',
      '2022-03-04T05:06:27Z',
    ]);
    expect(first.segments[0]).not.toHaveProperty('time');
    expect(first.startTime).toBe(Date.UTC(2022, 2, 4, 5, 6, 17));
    expect(first).not.toHaveProperty('startApprox');
  });

  it('believes <Id> when the points carry no times at all', () => {
    const untimed = POINTS.replace(/<Time>[^<]*<\/Time>/g, '');
    const a = only(
      parseTcx(doc('Sport="Running"', `<Id>2022-03-04T05:05:55Z</Id><Lap>${untimed}</Lap>`)),
    );
    expect(a.segments[0]).not.toHaveProperty('time');
    expect(a.startTime).toBe(Date.UTC(2022, 2, 4, 5, 5, 55));
    expect(a).not.toHaveProperty('startApprox');
  });

  it('leaves distance and duration undefined when the laps do not state them', () => {
    const a = only(parseTcx(doc('Sport="Running"', `<Lap>${POINTS}</Lap>`)));
    expect(a).not.toHaveProperty('distanceM');
    expect(a).not.toHaveProperty('durationS');
    const zero = only(
      parseTcx(
        doc(
          'Sport="Running"',
          `<Lap><TotalTimeSeconds>0</TotalTimeSeconds><DistanceMeters>0.0</DistanceMeters>${POINTS}</Lap>` +
            `<Lap><TotalTimeSeconds>abc</TotalTimeSeconds><DistanceMeters>-5</DistanceMeters></Lap>`,
        ),
      ),
    );
    expect(zero).not.toHaveProperty('distanceM');
    expect(zero).not.toHaveProperty('durationS');
    // A lap with unusable figures does not spoil the sum of the others.
    const mixed = only(
      parseTcx(
        doc(
          'Sport="Running"',
          `<Lap><TotalTimeSeconds>100.5</TotalTimeSeconds><DistanceMeters>500</DistanceMeters>${POINTS}</Lap>` +
            `<Lap><TotalTimeSeconds>abc</TotalTimeSeconds><DistanceMeters>-5</DistanceMeters></Lap>` +
            `<Lap><TotalTimeSeconds/><DistanceMeters></DistanceMeters></Lap>` +
            `<Lap><TotalTimeSeconds>20</TotalTimeSeconds><DistanceMeters>80.25</DistanceMeters></Lap>`,
        ),
      ),
    );
    expect(mixed.durationS).toBe(120.5);
    expect(mixed.distanceM).toBe(580.25);
  });

  it('omits the time array of a track in which a positioned point has no valid time', () => {
    const xml = doc(
      'Sport="Running"',
      `<Lap><Track>
        <Trackpoint><Time>2022-03-04T05:06:07Z</Time><Position><LatitudeDegrees>10.001</LatitudeDegrees><LongitudeDegrees>20.001</LongitudeDegrees></Position></Trackpoint>
        <Trackpoint><Position><LatitudeDegrees>10.002</LatitudeDegrees><LongitudeDegrees>20.002</LongitudeDegrees></Position></Trackpoint>
      </Track>${POINTS}</Lap>`,
    );
    expect(only(parseTcx(xml)).segments).toEqual([
      { lat: [10.001, 10.002], lng: [20.001, 20.002] },
      {
        lat: [10.001, 10.002],
        lng: [20.001, 20.002],
        time: [utcS(2022, 2, 4, 5, 6, 7), utcS(2022, 2, 4, 5, 6, 17)],
      },
    ]);
  });

  it('only takes coordinates from the <Position> of a trackpoint', () => {
    const xml = doc(
      'Sport="Running"',
      `<Lap><Track>
        <Trackpoint><Time>2022-03-04T05:06:07Z</Time><Position><LatitudeDegrees>10.001</LatitudeDegrees><LongitudeDegrees>20.001</LongitudeDegrees></Position></Trackpoint>
        <Trackpoint><Time>2022-03-04T05:06:12Z</Time><Extensions><Target><LatitudeDegrees>55.5</LatitudeDegrees><LongitudeDegrees>66.6</LongitudeDegrees></Target></Extensions></Trackpoint>
        <Trackpoint><Time>2022-03-04T05:06:17Z</Time><Position><LatitudeDegrees>10.002</LatitudeDegrees><LongitudeDegrees>20.002</LongitudeDegrees></Position><Extensions><Time>1999-01-01T00:00:00Z</Time></Extensions></Trackpoint>
      </Track></Lap>`,
    );
    expect(only(parseTcx(xml)).segments).toEqual([
      {
        lat: [10.001, 10.002],
        lng: [20.001, 20.002],
        time: [utcS(2022, 2, 4, 5, 6, 7), utcS(2022, 2, 4, 5, 6, 17)],
      },
    ]);
  });

  it('skips trackpoints with unparsable or incomplete positions', () => {
    const pt = (lat: string | null, lon: string | null) =>
      `<Trackpoint><Time>2022-03-04T05:06:07Z</Time><Position>${lat === null ? '' : `<LatitudeDegrees>${lat}</LatitudeDegrees>`}${lon === null ? '' : `<LongitudeDegrees>${lon}</LongitudeDegrees>`}</Position></Trackpoint>`;
    const xml = doc(
      'Sport="Running"',
      `<Lap><Track>${pt('10.001', '20.001')}${pt('abc', '20')}${pt('10,5', '20,5')}${pt('10.5', null)}${pt(null, '20.5')}${pt('', '')}${pt(' 10.002 ', '\n20.002\n')}<Trackpoint/></Track></Lap>`,
    );
    const seg = only(parseTcx(xml)).segments[0]!;
    expect(seg.lat).toEqual([10.001, 10.002]);
    expect(seg.lng).toEqual([20.001, 20.002]);
  });
});

// ---------------------------------------------------------------------------------------------
// Several activities, multisport, indoor.
// ---------------------------------------------------------------------------------------------
describe('parseTcx: several activities in one file', () => {
  const START2 = utcS(2023, 5, 11, 17, 0, 0);
  const TWO = `${TCX_HEAD}
  <Activities>
${activity('Running', START, [
  lap(START, 0, 60, 200, [
    [
      { t: 0, pos: [52.5, 13.4] },
      { t: 30, pos: [52.501, 13.4] },
    ],
  ]),
])}
${activity(
  'Biking',
  START2,
  [
    lap(START2, 0, 600, 4000, [
      [
        { t: 0, pos: [48.1, 11.5] },
        { t: 300, pos: [48.11, 11.51] },
        { t: 600, pos: [48.12, 11.52] },
      ],
    ]),
  ],
  '      <Notes>Commute home</Notes>\n',
)}
${activity('Other', START2 + 5000, [lap(START2 + 5000, 0, 1800, 0, [[{ t: 0 }, { t: 1 }, { t: 2 }]])])}
  </Activities>
${TCX_AUTHOR}
</TrainingCenterDatabase>`;

  it('returns one ParsedActivity per <Activity> that has a route', () => {
    const all = parseTcx(TWO, 'Two things.tcx');
    expect(all).toHaveLength(2);
    expect(all[0]).toEqual({
      detail: 'full',
      sport: 'run',
      startTime: START * 1000,
      distanceM: 200,
      durationS: 60,
      segments: [{ lat: [52.5, 52.501], lng: [13.4, 13.4], time: [START, START + 30] }],
    });
    expect(all[1]).toEqual({
      detail: 'full',
      sport: 'ride',
      name: 'Commute home',
      startTime: START2 * 1000,
      distanceM: 4000,
      durationS: 600,
      segments: [
        {
          lat: [48.1, 48.11, 48.12],
          lng: [11.5, 11.51, 11.52],
          time: [START2, START2 + 300, START2 + 600],
        },
      ],
    });
  });

  it('returns [] for an indoor activity without any position', () => {
    const indoor = `${TCX_HEAD}<Activities>${activity('Running', START, [
      lap(START, 0, 1800, 5000, [[{ t: 0 }, { t: 1 }, { t: 2 }, { t: 3 }]]),
    ])}</Activities></TrainingCenterDatabase>`;
    expect(parseTcx(indoor)).toEqual([]);
  });

  it('returns [] for an activity with a single positioned point', () => {
    const single = `${TCX_HEAD}<Activities>${activity('Running', START, [
      lap(START, 0, 10, 5, [[{ t: 0 }, { t: 1, pos: [52.5, 13.4] }, { t: 2 }]]),
    ])}</Activities></TrainingCenterDatabase>`;
    expect(parseTcx(single)).toEqual([]);
  });

  it('finds the activities of a multisport session and ignores the transitions', () => {
    const pts = (lat: number) =>
      `<Track><Trackpoint><Time>2023-07-01T08:00:00Z</Time><Position><LatitudeDegrees>${lat}</LatitudeDegrees><LongitudeDegrees>7</LongitudeDegrees></Position></Trackpoint>` +
      `<Trackpoint><Time>2023-07-01T08:00:10Z</Time><Position><LatitudeDegrees>${lat + 0.001}</LatitudeDegrees><LongitudeDegrees>7</LongitudeDegrees></Position></Trackpoint></Track>`;
    const xml = `<TrainingCenterDatabase><Activities><MultiSportSession>
      <Id>2023-07-01T08:00:00Z</Id>
      <FirstSport><Activity Sport="Biking"><Id>2023-07-01T08:00:00Z</Id><Lap StartTime="2023-07-01T08:00:00Z"><TotalTimeSeconds>3600</TotalTimeSeconds><DistanceMeters>30000</DistanceMeters>${pts(46)}</Lap></Activity></FirstSport>
      <NextSport>
        <Transition><Lap StartTime="2023-07-01T09:00:00Z"><TotalTimeSeconds>90</TotalTimeSeconds><DistanceMeters>150</DistanceMeters>${pts(46.5)}</Lap></Transition>
        <Activity Sport="Running"><Id>2023-07-01T09:01:30Z</Id><Lap StartTime="2023-07-01T09:01:30Z"><TotalTimeSeconds>1500</TotalTimeSeconds><DistanceMeters>5000</DistanceMeters>${pts(47)}</Lap></Activity>
      </NextSport>
    </MultiSportSession></Activities></TrainingCenterDatabase>`;
    const all = parseTcx(xml);
    expect(
      all.map((a) => [a.sport, a.startTime, a.distanceM, a.durationS, a.segments[0]!.lat]),
    ).toEqual([
      ['ride', Date.UTC(2023, 6, 1, 8, 0, 0), 30000, 3600, [46, 46.001]],
      ['run', Date.UTC(2023, 6, 1, 9, 1, 30), 5000, 1500, [47, 47.001]],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// Courses.
// ---------------------------------------------------------------------------------------------
describe('parseTcx: courses (planned routes)', () => {
  const COURSE = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Folders>
    <Courses>
      <CourseFolder Name="Courses">
        <CourseNameRef><Id>Lake loop</Id></CourseNameRef>
      </CourseFolder>
    </Courses>
  </Folders>
  <Courses>
    <Course>
      <Name>Lake loop</Name>
      <Lap>
        <TotalTimeSeconds>2400.0</TotalTimeSeconds>
        <DistanceMeters>8000.0</DistanceMeters>
        <BeginPosition>
          <LatitudeDegrees>99.0</LatitudeDegrees>
          <LongitudeDegrees>99.0</LongitudeDegrees>
        </BeginPosition>
        <EndPosition>
          <LatitudeDegrees>98.0</LatitudeDegrees>
          <LongitudeDegrees>98.0</LongitudeDegrees>
        </EndPosition>
        <Intensity>Active</Intensity>
      </Lap>
      <Track>
        <Trackpoint>
          <Time>2010-01-01T00:00:00Z</Time>
          <Position><LatitudeDegrees>47.0001</LatitudeDegrees><LongitudeDegrees>8.0001</LongitudeDegrees></Position>
          <AltitudeMeters>410.0</AltitudeMeters>
          <DistanceMeters>0.0</DistanceMeters>
        </Trackpoint>
        <Trackpoint>
          <Time>2010-01-01T00:00:30Z</Time>
          <Position><LatitudeDegrees>47.0011</LatitudeDegrees><LongitudeDegrees>8.0011</LongitudeDegrees></Position>
          <AltitudeMeters>412.0</AltitudeMeters>
          <DistanceMeters>134.0</DistanceMeters>
        </Trackpoint>
        <Trackpoint>
          <Time>2010-01-01T00:01:00Z</Time>
          <Position><LatitudeDegrees>47.0021</LatitudeDegrees><LongitudeDegrees>8.0021</LongitudeDegrees></Position>
        </Trackpoint>
      </Track>
      <CoursePoint>
        <Name>Fountain</Name>
        <Time>2010-01-01T00:00:30Z</Time>
        <Position><LatitudeDegrees>97.0</LatitudeDegrees><LongitudeDegrees>97.0</LongitudeDegrees></Position>
        <PointType>Water</PointType>
        <Notes>Refill here</Notes>
      </CoursePoint>
    </Course>
  </Courses>
</TrainingCenterDatabase>`;

  it('reads a course when the file has no activities: name from <Name>, no sport', () => {
    const a = only(parseTcx(COURSE, 'course_export.tcx'));
    expect(a).toEqual({
      detail: 'full',
      name: 'Lake loop',
      distanceM: 8000,
      durationS: 2400,
      segments: [
        {
          // Only the track: not the lap's begin/end position, not the course point.
          lat: [47.0001, 47.0011, 47.0021],
          lng: [8.0001, 8.0011, 8.0021],
        },
      ],
    });
    expect(a).not.toHaveProperty('sport');
  });

  it('hands on a course without a date and without point times: its schedule is made up', () => {
    // The format wants a time on every trackpoint, so planners invent a schedule (this one starts
    // on 1 January 2010, as the exports of two well-known route builders do). Nobody ran it then.
    const a = only(parseTcx(COURSE, 'course_export.tcx'));
    expect(a).not.toHaveProperty('startTime');
    expect(a).not.toHaveProperty('startApprox');
    expect(a.segments[0]).not.toHaveProperty('time');
    // In the engine it becomes a route filed under the moment of import, recognised by content.
    const now = Date.UTC(2026, 11, 5, 9, 0, 0);
    const stored = ingestActivity(a, 'file', now);
    expect(stored?.startTime).toBe(now);
    expect(stored?.startApprox).toBe(true);
    expect(stored?.sourceId.startsWith('route-')).toBe(true);
    // A schedule that starts today is no more real than one that starts in 2010.
    const today = only(parseTcx(COURSE.replace(/2010-01-01/g, '2024-06-01')));
    expect(today).not.toHaveProperty('startTime');
    expect(today.segments[0]).not.toHaveProperty('time');
  });

  it('does not borrow the name of a course point for a course without a name', () => {
    const xml = COURSE.replace('<Name>Lake loop</Name>', '');
    expect(only(parseTcx(xml)).name).toBeUndefined();
    expect(only(parseTcx(xml, 'Lake loop.tcx')).name).toBe('Lake loop');
  });

  it('ignores courses when the file also has an activity', () => {
    const xml = COURSE.replace(
      '<Courses>\n    <Course>',
      `<Activities><Activity Sport="Running"><Id>2023-01-01T10:00:00Z</Id><Lap><Track>
        <Trackpoint><Time>2023-01-01T10:00:00Z</Time><Position><LatitudeDegrees>1.5</LatitudeDegrees><LongitudeDegrees>2.5</LongitudeDegrees></Position></Trackpoint>
        <Trackpoint><Time>2023-01-01T10:00:05Z</Time><Position><LatitudeDegrees>1.6</LatitudeDegrees><LongitudeDegrees>2.6</LongitudeDegrees></Position></Trackpoint>
      </Track></Lap></Activity></Activities>\n  <Courses>\n    <Course>`,
    );
    const a = only(parseTcx(xml));
    expect(a.sport).toBe('run');
    expect(a.segments[0]!.lat).toEqual([1.5, 1.6]);
  });

  it('still returns the course when the only activity has no route', () => {
    const xml = COURSE.replace(
      '<Courses>\n    <Course>',
      `<Activities><Activity Sport="Running"><Id>2023-01-01T10:00:00Z</Id><Lap><Track>
        <Trackpoint><Time>2023-01-01T10:00:00Z</Time></Trackpoint>
      </Track></Lap></Activity></Activities>\n  <Courses>\n    <Course>`,
    );
    expect(only(parseTcx(xml)).name).toBe('Lake loop');
  });

  it('returns every course of a multi-course file', () => {
    const second = COURSE.slice(
      COURSE.indexOf('    <Course>'),
      COURSE.indexOf('  </Courses>\n</Training'),
    )
      .replace('Lake loop', 'Hill repeats')
      .replace(/47\.00/g, '46.00');
    const xml = COURSE.replace('  </Courses>\n</Training', `${second}  </Courses>\n</Training`);
    const all = parseTcx(xml, 'Two courses.tcx');
    expect(all.map((a) => a.name)).toEqual(['Lake loop', 'Hill repeats']);
    expect(all[1]!.segments[0]!.lat).toEqual([46.0001, 46.0011, 46.0021]);
  });
});

// ---------------------------------------------------------------------------------------------
// Damage.
// ---------------------------------------------------------------------------------------------
describe('parseTcx: damaged input', () => {
  it('returns [] for things that are not TCX at all', () => {
    const notTcx = [
      '',
      '   ',
      'not xml',
      '<',
      '<TrainingCenterDatabase',
      '<TrainingCenterDatabase><Activities></Activities></TrainingCenterDatabase>',
      '<?xml version="1.0"?><gpx><trk><trkseg><trkpt lat="1" lon="2"/><trkpt lat="1" lon="2"/></trkseg></trk></gpx>',
      '<html><body>Rate Limit Exceeded</body></html>',
      '{"error":"not found"}',
      'PK\u0003\u0004',
    ];
    for (const s of notTcx) expect(parseTcx(s), JSON.stringify(s)).toEqual([]);
    expect(parseTcx(undefined as unknown as string)).toEqual([]);
    expect(parseTcx(null as unknown as string)).toEqual([]);
  });

  it('keeps every complete trackpoint of a file that is cut off anywhere', () => {
    const countPoints = (activities: ParsedActivity[]) =>
      activities.reduce((n, a) => n + a.segments.reduce((m, s) => m + s.lat.length, 0), 0);
    const full = countPoints(parseTcx(GARMIN_MULTI_LAP));
    expect(full).toBe(10);
    let previous = 0;
    for (let cut = 0; cut <= GARMIN_MULTI_LAP.length; cut += 11) {
      let activities: ParsedActivity[] = [];
      expect(() => {
        activities = parseTcx(GARMIN_MULTI_LAP.slice(0, cut));
      }, `cut at ${cut}`).not.toThrow();
      const count = countPoints(activities);
      expect(count, `cut at ${cut}`).toBeGreaterThanOrEqual(previous);
      for (const a of activities) {
        for (const seg of a.segments)
          expect(seg.time, `cut at ${cut}`).toHaveLength(seg.lat.length);
      }
      previous = count;
    }
    expect(previous).toBe(full);
  });

  it('drops a trackpoint the file ends in the middle of', () => {
    const xml = `<TrainingCenterDatabase><Activities><Activity Sport="Running"><Id>2022-03-04T05:06:07Z</Id><Lap StartTime="2022-03-04T05:06:07Z"><TotalTimeSeconds>20</TotalTimeSeconds><Track>
      <Trackpoint><Time>2022-03-04T05:06:07Z</Time><Position><LatitudeDegrees>10.001</LatitudeDegrees><LongitudeDegrees>20.001</LongitudeDegrees></Position></Trackpoint>
      <Trackpoint><Time>2022-03-04T05:06:17Z</Time><Position><LatitudeDegrees>10.002</LatitudeDegrees><LongitudeDegrees>20.002</LongitudeDegrees></Position></Trackpoint>
      <Trackpoint><Position><LatitudeDegrees>10.003</LatitudeDegrees><LongitudeDegrees>20.003</LongitudeDegrees></Position><Ti`;
    const a = only(parseTcx(xml));
    expect(a.segments).toEqual([
      {
        lat: [10.001, 10.002],
        lng: [20.001, 20.002],
        time: [utcS(2022, 2, 4, 5, 6, 7), utcS(2022, 2, 4, 5, 6, 17)],
      },
    ]);
    expect(a.sport).toBe('run');
    expect(a.durationS).toBe(20);
  });

  it('never throws on mangled markup', () => {
    let seed = 7;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const junk = [
      '<',
      '>',
      '"',
      '&',
      '/',
      '</Trackpoint>',
      '<Trackpoint>',
      '</Activity>',
      '<Activity',
      '<![CDATA[',
      '<!--',
      '\u0000',
    ];
    for (let round = 0; round < 300; round++) {
      let s = GARMIN_MULTI_LAP;
      for (let edits = 0; edits < 3; edits++) {
        const at = Math.floor(random() * s.length);
        const what = junk[Math.floor(random() * junk.length)]!;
        const r = random();
        s =
          r < 0.4
            ? s.slice(0, at) + what + s.slice(at)
            : r < 0.8
              ? s.slice(0, at) + what + s.slice(at + what.length)
              : s.slice(0, at) + s.slice(at + 30);
      }
      let result: ParsedActivity[] = [];
      expect(() => {
        result = parseTcx(s);
      }).not.toThrow();
      for (const a of result) {
        for (const seg of a.segments) {
          expect(seg.lng).toHaveLength(seg.lat.length);
          if (seg.time) expect(seg.time).toHaveLength(seg.lat.length);
          for (const v of [...seg.lat, ...seg.lng, ...(seg.time ?? [])])
            expect(Number.isFinite(v)).toBe(true);
        }
      }
    }
  });

  it('parses a long recording, at a cost in proportion to its length', async () => {
    /** A recording of `seconds` at one sample per second. */
    const recording = (seconds: number): string => {
      const points: Point[] = [];
      for (let t = 0; t < seconds; t++) {
        points.push({ t, pos: [46.5 + t * 1e-6, 8.1 + Math.sin(t / 300) * 0.02] });
      }
      return `${TCX_HEAD}<Activities>${activity('Running', START, [
        lap(START, 0, seconds, 60000, [points]),
      ])}</Activities></TrainingCenterDatabase>`;
    };
    // Six hours: a realistic upper end for a TCX file (~9 MB).
    const SECONDS = 6 * 3600;
    const xml = recording(SECONDS);
    expect(xml.length).toBeGreaterThan(8 * 1024 * 1024);

    const a = only(parseTcx(xml));
    expect(a.segments).toHaveLength(1);
    expect(a.segments[0]!.lat).toHaveLength(SECONDS);
    expect(a.segments[0]!.time).toHaveLength(SECONDS);

    // Six hours take about 60 times the work of six minutes, not 60 x 60 times.
    const cost = await growth(
      [SECONDS / 60, SECONDS],
      (seconds) => (seconds === SECONDS ? xml : recording(seconds)),
      parseTcx,
      2,
    );
    expect(cost.ratio).toBeLessThan(proportional(60));
  });
});
