import { describe, expect, it, vi } from 'vitest';
import { ingestActivity } from '../../engine';
import type { ParsedActivity } from '../../types';
import { growth, proportional } from '../../__tests__/cost';
import { nameFromFileName, parseGpx } from '../gpx';

// The largest documents here are 20 MB: on a busy machine a test may take many times longer than
// usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const utcS = (...args: Parameters<typeof Date.UTC>) => Date.UTC(...args) / 1000;

/** The single activity of a file, failing the test when there is not exactly one. */
function only(activities: ParsedActivity[]): ParsedActivity {
  expect(activities).toHaveLength(1);
  return activities[0]!;
}

/** A square of roughly 220 m × 220 m around the given corner, as [lat, lon] pairs. */
function square(lat0: number, lon0: number, steps = 5): [number, number][] {
  const d = 0.002 / steps;
  const out: [number, number][] = [];
  for (let i = 0; i < steps; i++) out.push([lat0 + i * d, lon0]);
  for (let i = 0; i < steps; i++) out.push([lat0 + 0.002, lon0 + i * d]);
  for (let i = 0; i < steps; i++) out.push([lat0 + 0.002 - i * d, lon0 + 0.002]);
  for (let i = 0; i <= steps; i++) out.push([lat0, lon0 + 0.002 - i * d]);
  return out;
}

const iso = (epochS: number) => new Date(epochS * 1000).toISOString().replace('.000Z', 'Z');

// ---------------------------------------------------------------------------------------------
// Strava: "Export GPX" on an activity page.
// ---------------------------------------------------------------------------------------------
function stravaGpx(opts: { type?: string; name?: string } = {}): string {
  const t0 = utcS(2023, 4, 1, 14, 1, 2);
  const points = square(38.652071, -121.216699)
    .map(
      ([lat, lon], i) => `   <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}">
    <ele>${(62.6 + i / 10).toFixed(1)}</ele>
    <time>${iso(t0 + i * 20)}</time>
    <extensions>
     <gpxtpx:TrackPointExtension>
      <gpxtpx:hr>${120 + i}</gpxtpx:hr>
      <gpxtpx:cad>${80 + (i % 3)}</gpxtpx:cad>
     </gpxtpx:TrackPointExtension>
    </extensions>
   </trkpt>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="StravaGPX" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd http://www.garmin.com/xmlschemas/GpxExtensions/v3 http://www.garmin.com/xmlschemas/GpxExtensionsv3.xsd http://www.garmin.com/xmlschemas/TrackPointExtension/v1 http://www.garmin.com/xmlschemas/TrackPointExtensionv1.xsd" version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1" xmlns:gpxx="http://www.garmin.com/xmlschemas/GpxExtensions/v3">
 <metadata>
  <time>2023-05-01T14:01:02Z</time>
 </metadata>
 <trk>
  <name>${opts.name ?? 'Morning Run'}</name>
  <type>${opts.type ?? 'running'}</type>
  <trkseg>
${points}
  </trkseg>
 </trk>
</gpx>
`;
}

describe('parseGpx: Strava activity export', () => {
  it('reads name, sport, start time and every point with its time', () => {
    const a = only(parseGpx(stravaGpx()));
    expect(a.name).toBe('Morning Run');
    expect(a.sport).toBe('run');
    expect(a.detail).toBe('full');
    expect(a.sourceId).toBeUndefined();
    expect(a.startTime).toBe(Date.UTC(2023, 4, 1, 14, 1, 2));
    expect(a.segments).toHaveLength(1);

    const seg = a.segments[0]!;
    const expected = square(38.652071, -121.216699);
    expect(seg.lat).toHaveLength(expected.length);
    expect(seg.lng).toHaveLength(expected.length);
    expect(seg.time).toHaveLength(expected.length);
    expected.forEach(([lat, lon], i) => {
      expect(seg.lat[i]).toBeCloseTo(lat, 7);
      expect(seg.lng[i]).toBeCloseTo(lon, 7);
      expect(seg.time![i]).toBe(utcS(2023, 4, 1, 14, 1, 2) + i * 20);
    });
  });

  it("understands the numeric <type> codes of Strava's older exports", () => {
    expect(only(parseGpx(stravaGpx({ type: '9' }))).sport).toBe('run');
    expect(only(parseGpx(stravaGpx({ type: '1' }))).sport).toBe('ride');
    expect(only(parseGpx(stravaGpx({ type: '10' }))).sport).toBe('walk');
    expect(only(parseGpx(stravaGpx({ type: '4' }))).sport).toBe('hike');
    expect(only(parseGpx(stravaGpx({ type: '53' }))).sport).toBeUndefined();
  });

  it('decodes entities and CDATA in the name', () => {
    expect(only(parseGpx(stravaGpx({ name: 'Caf&#233; &amp; back &lt;easy&gt;' }))).name).toBe(
      'Café & back <easy>',
    );
    expect(only(parseGpx(stravaGpx({ name: "<![CDATA[Tom & Jerry's <loop>]]>" }))).name).toBe(
      "Tom & Jerry's <loop>",
    );
    expect(only(parseGpx(stravaGpx({ name: '\n   Lunch\n   Run   ' }))).name).toBe('Lunch Run');
  });

  it('produces something the engine turns into a stored activity', () => {
    const stored = ingestActivity(only(parseGpx(stravaGpx())), 'file', 1_700_000_000_000);
    expect(stored).not.toBeNull();
    expect(stored!.name).toBe('Morning Run');
    expect(stored!.sport).toBe('run');
    expect(stored!.sportGuessed).toBe(false);
    expect(stored!.startTime).toBe(Date.UTC(2023, 4, 1, 14, 1, 2));
    // Four sides of ~222 m (north-south) and ~174 m (east-west at 38.65° N).
    expect(stored!.distanceM).toBeGreaterThan(700);
    expect(stored!.distanceM).toBeLessThan(900);
    expect(stored!.durationS).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------
// Garmin Connect: attributes over several lines, ns3: extensions, millisecond times.
// ---------------------------------------------------------------------------------------------
const GARMIN_CONNECT = `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="Garmin Connect" version="1.1"
  xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/11.xsd"
  xmlns:ns3="http://www.garmin.com/xmlschemas/TrackPointExtension/v1"
  xmlns="http://www.topografix.com/GPX/1/1"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ns2="http://www.garmin.com/xmlschemas/GpxExtensions/v3">
  <metadata>
    <link href="connect.garmin.com">
      <text>Garmin Connect</text>
    </link>
    <time>2023-06-10T06:31:12.000Z</time>
  </metadata>
  <trk>
    <name>Berlin Trail Running</name>
    <type>trail_running</type>
    <trkseg>
      <trkpt lat="52.51627001166343688964843750" lon="13.37770001962780952453613281">
        <ele>35.20000076293945</ele>
        <time>2023-06-10T06:31:12.000Z</time>
        <extensions>
          <ns3:TrackPointExtension>
            <ns3:atemp>21.0</ns3:atemp>
            <ns3:hr>101</ns3:hr>
            <ns3:cad>82</ns3:cad>
          </ns3:TrackPointExtension>
        </extensions>
      </trkpt>
      <trkpt lat="52.51631997525691986083984375" lon="13.37779003195464611053466797">
        <ele>35.40000152587891</ele>
        <time>2023-06-10T06:31:13.000Z</time>
        <extensions>
          <ns3:TrackPointExtension>
            <ns3:atemp>21.0</ns3:atemp>
            <ns3:hr>103</ns3:hr>
            <ns3:cad>83</ns3:cad>
          </ns3:TrackPointExtension>
        </extensions>
      </trkpt>
      <trkpt lat="52.51636003144085407257080078" lon="13.37788004428148269653320312">
        <ele>35.59999847412109</ele>
        <time>2023-06-10T06:31:14.500Z</time>
        <extensions>
          <ns3:TrackPointExtension>
            <ns3:atemp>21.0</ns3:atemp>
            <ns3:hr>104</ns3:hr>
            <ns3:cad>83</ns3:cad>
          </ns3:TrackPointExtension>
        </extensions>
      </trkpt>
    </trkseg>
  </trk>
</gpx>`;

describe('parseGpx: Garmin Connect export', () => {
  it('reads long-precision coordinates, millisecond times and the Garmin type word', () => {
    const a = only(parseGpx(GARMIN_CONNECT, 'activity_11223344556.gpx'));
    expect(a.name).toBe('Berlin Trail Running');
    expect(a.sport).toBe('trail-run');
    expect(a.startTime).toBe(Date.UTC(2023, 5, 10, 6, 31, 12));
    expect(a.segments).toEqual([
      {
        lat: [52.516270011663437, 52.51631997525692, 52.516360031440854],
        lng: [13.37770001962781, 13.377790031954646, 13.377880044281483],
        time: [
          utcS(2023, 5, 10, 6, 31, 12),
          utcS(2023, 5, 10, 6, 31, 13),
          utcS(2023, 5, 10, 6, 31, 14) + 0.5,
        ],
      },
    ]);
  });

  it('does not mistake the link text or extension values for anything', () => {
    const a = only(parseGpx(GARMIN_CONNECT));
    expect(Object.keys(a).sort()).toEqual(['detail', 'name', 'segments', 'sport', 'startTime']);
  });
});

// ---------------------------------------------------------------------------------------------
// Apple Health: workout-routes/route_*.gpx, lon before lat, accuracy in <extensions>.
// ---------------------------------------------------------------------------------------------
function appleRoute(samples: { lat: number; lon: number; hAcc: string }[]): string {
  const t0 = utcS(2023, 4, 1, 14, 1, 2);
  const points = samples
    .map(
      (s, i) =>
        `      <trkpt lon="${s.lon.toFixed(6)}" lat="${s.lat.toFixed(6)}"><ele>52.619286</ele>` +
        `<time>${iso(t0 + i)}</time><extensions><speed>2.911120</speed><course>121.419983</course>` +
        `<hAcc>${s.hAcc}</hAcc><vAcc>3.215379</vAcc></extensions></trkpt>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Apple Health Export" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata>
    <time>2023-05-02T07:00:00Z</time>
  </metadata>
  <trk>
    <name>Route 2023-05-01 7:35am</name>
    <trkseg>
${points}
    </trkseg>
  </trk>
</gpx>
`;
}

describe('parseGpx: Apple Health workout route', () => {
  it('reads lon/lat in Apple order', () => {
    const a = only(
      parseGpx(
        appleRoute([
          { lat: 37.33, lon: -122.03, hAcc: '4.444012' },
          { lat: 37.3301, lon: -122.0301, hAcc: '3.9' },
          { lat: 37.3302, lon: -122.0302, hAcc: '2.1' },
        ]),
      ),
    );
    expect(a.segments).toEqual([
      {
        lat: [37.33, 37.3301, 37.3302],
        lng: [-122.03, -122.0301, -122.0302],
        time: [0, 1, 2].map((i) => utcS(2023, 4, 1, 14, 1, 2) + i),
      },
    ]);
  });

  it('skips samples whose horizontal accuracy is worse than 65 m', () => {
    const a = only(
      parseGpx(
        appleRoute([
          { lat: 37.4, lon: -122.1, hAcc: '1414.000000' }, // cell-tower fix before GPS lock
          { lat: 37.34, lon: -122.04, hAcc: '65.000001' },
          { lat: 37.33, lon: -122.03, hAcc: '65.000000' }, // exactly 65 is kept
          { lat: 37.3301, lon: -122.0301, hAcc: '12.5' },
          { lat: 37.5, lon: -122.2, hAcc: '1e3' },
          { lat: 37.3302, lon: -122.0302, hAcc: '4.4' },
          { lat: 37.3303, lon: -122.0303, hAcc: '' }, // not a number: nothing to judge by
          { lat: 37.3304, lon: -122.0304, hAcc: 'n/a' },
          { lat: 37.9, lon: -122.9, hAcc: '-1.0' }, // negative: no valid position at all
        ]),
      ),
    );
    const seg = a.segments[0]!;
    expect(seg.lat).toEqual([37.33, 37.3301, 37.3302, 37.3303, 37.3304]);
    expect(seg.lng).toEqual([-122.03, -122.0301, -122.0302, -122.0303, -122.0304]);
    // Times stay parallel to the kept points, and the start is the first KEPT point.
    expect(seg.time).toEqual([2, 3, 5, 6, 7].map((i) => utcS(2023, 4, 1, 14, 1, 2) + i));
    expect(a.startTime).toBe((utcS(2023, 4, 1, 14, 1, 2) + 2) * 1000);
  });

  it("does not use Apple's placeholder name, in the file or as the file name", () => {
    const xml = appleRoute([
      { lat: 37.33, lon: -122.03, hAcc: '4' },
      { lat: 37.3301, lon: -122.0301, hAcc: '4' },
    ]);
    expect(only(parseGpx(xml)).name).toBeUndefined();
    expect(
      only(parseGpx(xml, 'apple_health_export/workout-routes/route_2023-05-01_7.35am.gpx')).name,
    ).toBeUndefined();
    expect(only(parseGpx(xml)).sport).toBeUndefined();
  });

  it('returns nothing when fewer than two samples are accurate enough', () => {
    expect(
      parseGpx(
        appleRoute([
          { lat: 37.33, lon: -122.03, hAcc: '4' },
          { lat: 37.4, lon: -122.1, hAcc: '2000' },
          { lat: 37.5, lon: -122.2, hAcc: '165' },
        ]),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Planned routes: no times.
// ---------------------------------------------------------------------------------------------
describe('parseGpx: planned routes', () => {
  const PLANNED_TRACK = `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="StravaGPX" version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
 <metadata>
  <name>Riverside 10k</name>
  <author>
   <name>Some Athlete</name>
   <link href="https://www.strava.com/athletes/1"/>
  </author>
  <copyright author="OpenStreetMap contributors"><year>2020</year></copyright>
  <link href="https://www.strava.com/routes/3"/>
 </metadata>
 <trk>
  <name>Riverside 10k</name>
  <link href="https://www.strava.com/routes/3"/>
  <type>running</type>
  <trkseg>
   <trkpt lat="48.85837" lon="2.29448">
    <ele>34.2</ele>
   </trkpt>
   <trkpt lat="48.85901" lon="2.29519"><ele>34.0</ele></trkpt>
   <trkpt lat="48.85954" lon="2.29602"/>
   <trkpt lat="48.86011" lon="2.29688" />
  </trkseg>
 </trk>
</gpx>`;

  it('gives a segment without a time array and no start time', () => {
    const a = only(parseGpx(PLANNED_TRACK));
    expect(a.segments).toEqual([
      {
        lat: [48.85837, 48.85901, 48.85954, 48.86011],
        lng: [2.29448, 2.29519, 2.29602, 2.29688],
      },
    ]);
    expect(a.segments[0]).not.toHaveProperty('time');
    expect(a).not.toHaveProperty('startTime');
    expect(a.name).toBe('Riverside 10k');
    expect(a.sport).toBe('run');
  });

  const RECORDED_WITH_METADATA = `<?xml version="1.0"?>
<gpx version="1.1" creator="t">
  <metadata><time>2024-06-02T09:00:00Z</time></metadata>
  <trk><trkseg>
    <trkpt lat="52.1" lon="4.3"><time>2024-06-01T06:30:00Z</time></trkpt>
    <trkpt lat="52.1001" lon="4.3001"><time>2024-06-01T06:30:05Z</time></trkpt>
  </trkseg></trk>
</gpx>`;

  it('falls back to the metadata time for the start time, and says that it is only the file date', () => {
    const xml = PLANNED_TRACK.replace(
      '<metadata>',
      '<metadata>\n  <time>2024-02-29T08:00:00+01:00</time>',
    );
    const a = only(parseGpx(xml));
    expect(a.startTime).toBe(Date.UTC(2024, 1, 29, 7, 0, 0));
    expect(a.startApprox).toBe(true);
  });

  it('does not call a recorded start approximate, whatever the metadata says', () => {
    const a = only(parseGpx(RECORDED_WITH_METADATA));
    expect(a.startTime).toBe(Date.UTC(2024, 5, 1, 6, 30, 0));
    expect(a).not.toHaveProperty('startApprox');
  });

  const ROUTE_ONLY = `<?xml version="1.0"?>
<gpx version="1.1" creator="RoutePlanner" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>Planner export</name></metadata>
  <wpt lat="47.0" lon="8.0"><name>Hut</name><type>hiking</type></wpt>
  <wpt lat="47.5" lon="8.5"><name>Summit</name></wpt>
  <rte>
    <name>Ridge loop</name>
    <type>Hiking</type>
    <rtept lat="47.3769" lon="8.5417"><name>Start</name></rtept>
    <rtept lat="47.3779" lon="8.5437"/>
    <rtept lat="47.3789" lon="8.5457"><ele>512</ele></rtept>
  </rte>
  <rte>
    <name>Second route</name>
    <rtept lat="47.4" lon="8.6"/>
    <rtept lat="47.401" lon="8.601"/>
  </rte>
</gpx>`;

  it('uses <rte>/<rtept> when the file has no track, one segment per route', () => {
    const a = only(parseGpx(ROUTE_ONLY));
    expect(a.segments).toEqual([
      { lat: [47.3769, 47.3779, 47.3789], lng: [8.5417, 8.5437, 8.5457] },
      { lat: [47.4, 47.401], lng: [8.6, 8.601] },
    ]);
    expect(a.name).toBe('Ridge loop');
    expect(a.sport).toBe('hike');
    expect(a.startTime).toBeUndefined();
  });

  it('ignores routes and waypoints as soon as there is a track', () => {
    const xml = ROUTE_ONLY.replace(
      '</gpx>',
      `<trk><trkseg><trkpt lat="1.5" lon="2.5"/><trkpt lat="1.6" lon="2.6"/></trkseg></trk></gpx>`,
    );
    const a = only(parseGpx(xml));
    expect(a.segments).toEqual([{ lat: [1.5, 1.6], lng: [2.5, 2.6] }]);
    // Neither the route's name/type nor a waypoint's: the track has none, the metadata has one.
    expect(a.name).toBe('Planner export');
    expect(a.sport).toBeUndefined();
  });

  it("follows the road geometry hidden in Garmin's route point extensions", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<gpx xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxx="http://www.garmin.com/xmlschemas/GpxExtensions/v3" creator="BaseCamp" version="1.1">
  <rte>
    <name>Around the block</name>
    <rtept lat="45.0000" lon="7.0000">
      <name>Start</name>
      <extensions>
        <gpxx:RoutePointExtension>
          <gpxx:Subclass>000000000000FFFFFFFFFFFFFFFFFFFFFFFF</gpxx:Subclass>
          <gpxx:rpt lat="45.0001" lon="7.0000"/>
          <gpxx:rpt lat="45.0002" lon="7.0001"><gpxx:Subclass>0300</gpxx:Subclass></gpxx:rpt>
          <gpxx:rpt lat="oops" lon="7.0002"/>
        </gpxx:RoutePointExtension>
      </extensions>
    </rtept>
    <rtept lat="45.0010" lon="7.0010">
      <name>Turn</name>
      <extensions>
        <gpxx:RoutePointExtension>
          <gpxx:rpt lat="45.0011" lon="7.0011"/>
        </gpxx:RoutePointExtension>
      </extensions>
    </rtept>
    <rtept lat="45.0020" lon="7.0020"><name>End</name></rtept>
  </rte>
</gpx>`;
    expect(only(parseGpx(xml)).segments).toEqual([
      {
        lat: [45.0, 45.0001, 45.0002, 45.001, 45.0011, 45.002],
        lng: [7.0, 7.0, 7.0001, 7.001, 7.0011, 7.002],
      },
    ]);
    // The same element anywhere else means nothing.
    const outside = `<gpx><wpt lat="8" lon="8"><extensions><gpxx:rpt lat="9" lon="9"/></extensions></wpt>
      <rte><extensions><gpxx:rpt lat="9" lon="9"/></extensions><rtept lat="1" lon="2"/><rtept lat="1.1" lon="2.1"/></rte></gpx>`;
    expect(only(parseGpx(outside)).segments).toEqual([{ lat: [1, 1.1], lng: [2, 2.1] }]);
    const stray = `<gpx><gpxx:rpt lat="9" lon="9"/><trk><trkseg>
      <trkpt lat="1" lon="2"><extensions><gpxx:rpt lat="9" lon="9"/></extensions></trkpt>
      <trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>`;
    expect(only(parseGpx(stray)).segments).toEqual([{ lat: [1, 1.1], lng: [2, 2.1] }]);
  });

  it('returns nothing for a file with only waypoints', () => {
    const xml = `<gpx version="1.1"><wpt lat="47.0" lon="8.0"><name>Hut</name><time>2023-01-01T00:00:00Z</time></wpt>
      <wpt lat="47.5" lon="8.5"/><wpt lat="47.6" lon="8.6"/></gpx>`;
    expect(parseGpx(xml)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Non-compliant writers.
// ---------------------------------------------------------------------------------------------
describe('parseGpx: non-compliant documents', () => {
  it('reads a COROS-style file with no version, undeclared prefixes and single quotes', () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<gpx xmlns='http://www.topografix.com/GPX/1/1'
     xmlns:gpxdata='http://www.cluetrust.com/XML/GPXDATA/1/0'
     creator='COROS Wearables'>
  <metadata>
    <link href='https://www.coros.com'><text>COROS</text></link>
    <time>2024-03-02T08:00:00Z</time>
  </metadata>
  <trk>
    <name>Morgenlauf</name>
    <type>Run</type>
    <trkseg>
      <trkpt lat='31.2304' lon='121.4737'>
        <ele>4.2</ele>
        <time>2024-03-02T08:00:01Z</time>
        <extensions>
          <gpxdata:hr>131</gpxdata:hr>
          <gpxdata:cadence>88</gpxdata:cadence>
          <undeclared:power>250</undeclared:power>
          <gpxtpx:TrackPointExtension><gpxtpx:hr>131</gpxtpx:hr></gpxtpx:TrackPointExtension>
        </extensions>
      </trkpt>
      <trkpt lat='31.2305' lon='121.4739'>
        <ele>4.3</ele>
        <time>2024-03-02T08:00:02Z</time>
      </trkpt>
    </trkseg>
  </trk>
</gpx>`;
    const a = only(parseGpx(xml));
    expect(a.name).toBe('Morgenlauf');
    expect(a.sport).toBe('run');
    expect(a.startTime).toBe(Date.UTC(2024, 2, 2, 8, 0, 1));
    expect(a.segments).toEqual([
      {
        lat: [31.2304, 31.2305],
        lng: [121.4737, 121.4739],
        time: [utcS(2024, 2, 2, 8, 0, 1), utcS(2024, 2, 2, 8, 0, 2)],
      },
    ]);
  });

  it('matches core elements by local name when every one carries a prefix', () => {
    const xml = `<gpx:gpx xmlns:gpx="http://www.topografix.com/GPX/1/1">
  <gpx:trk><gpx:name>Prefixed</gpx:name><gpx:type>walking</gpx:type><gpx:trkseg>
    <gpx:trkpt lat="1.0001" lon="2.0001"><gpx:time>2022-01-01T00:00:00Z</gpx:time></gpx:trkpt>
    <gpx:trkpt lat="1.0002" lon="2.0002"><gpx:time>2022-01-01T00:00:05Z</gpx:time></gpx:trkpt>
  </gpx:trkseg></gpx:trk>
</gpx:gpx>`;
    const a = only(parseGpx(xml));
    expect(a.name).toBe('Prefixed');
    expect(a.sport).toBe('walk');
    expect(a.segments[0]!.lat).toEqual([1.0001, 1.0002]);
    expect(a.segments[0]!.time).toEqual([utcS(2022, 0, 1), utcS(2022, 0, 1) + 5]);
  });

  it('tolerates a byte-order mark, leading whitespace, a DOCTYPE and comments', () => {
    const body = `<?xml version="1.0"?>
<!DOCTYPE gpx [ <!ELEMENT gpx (trk)*> ]>
<!-- <trk><trkseg><trkpt lat="9" lon="9"/></trkseg></trk> -->
<gpx><trk><trkseg><!-- a comment --><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>`;
    for (const prefix of ['\uFEFF', '   \n\t', '\uFEFF\r\n ']) {
      expect(only(parseGpx(prefix + body)).segments).toEqual([{ lat: [1, 1.1], lng: [2, 2.1] }]);
    }
  });

  it('reads GPX 1.0, where name and time sit directly under <gpx>', () => {
    const xml = `<?xml version="1.0"?>
<gpx version="1.0" creator="OldLogger" xmlns="http://www.topografix.com/GPX/1/0">
<name>Sunday walk</name>
<time>2009-10-17T18:37:26Z</time>
<bounds minlat="47.6" minlon="-122.4" maxlat="47.7" maxlon="-122.3"/>
<trk><trkseg>
<trkpt lat="47.644548" lon="-122.326897"><ele>4.46</ele><speed>1.2</speed><course>180</course></trkpt>
<trkpt lat="47.644648" lon="-122.326997"><ele>4.94</ele></trkpt>
</trkseg></trk>
</gpx>`;
    const a = only(parseGpx(xml));
    expect(a.name).toBe('Sunday walk');
    expect(a.startTime).toBe(Date.UTC(2009, 9, 17, 18, 37, 26));
  });

  it('accepts track points that sit directly in <trk>, without a <trkseg>', () => {
    const xml = `<gpx><trk><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trk>
      <trk><trkpt lat="3" lon="4"/></trk></gpx>`;
    expect(only(parseGpx(xml)).segments).toEqual([
      { lat: [1, 1.1], lng: [2, 2.1] },
      { lat: [3], lng: [4] },
    ]);
  });

  it('copes with points that are never closed and with stray end tags', () => {
    const xml = `<gpx><trk><trkseg>
      <trkpt lat="1" lon="2"><time>2022-01-01T00:00:00Z</time>
      <trkpt lat="1.1" lon="2.1"><time>2022-01-01T00:00:10Z</time></ele>
      <trkpt lat="1.2" lon="2.2"><time>2022-01-01T00:00:20Z</time>
    </trkseg></trk></gpx>`;
    expect(only(parseGpx(xml)).segments).toEqual([
      {
        lat: [1, 1.1, 1.2],
        lng: [2, 2.1, 2.2],
        time: [0, 10, 20].map((s) => utcS(2022, 0, 1) + s),
      },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// Times.
// ---------------------------------------------------------------------------------------------
describe('parseGpx: time handling', () => {
  const withTimes = (...times: (string | null)[]) =>
    `<gpx><trk><trkseg>${times
      .map(
        (t, i) =>
          `<trkpt lat="${50 + i / 1000}" lon="8">${t === null ? '' : `<time>${t}</time>`}</trkpt>`,
      )
      .join('')}</trkseg></trk></gpx>`;

  it('normalises Z, numeric offsets, fractions and zone-less times to UTC epoch seconds', () => {
    const a = only(
      parseGpx(
        withTimes(
          '2023-05-01T14:01:02Z',
          '2023-05-01T16:01:03+02:00',
          '2023-05-01T07:01:04-0700',
          '2023-05-01T14:01:05.250Z',
          '2023-05-01T14:01:06',
          '2023-05-01T14:01:07.5',
          ' 2023-05-01 14:01:08 ',
        ),
      ),
    );
    const base = utcS(2023, 4, 1, 14, 1, 0);
    expect(a.segments[0]!.time).toEqual([2, 3, 4, 5.25, 6, 7.5, 8].map((s) => base + s));
    expect(a.startTime).toBe((base + 2) * 1000);
  });

  it('does not depend on the time zone of the machine', () => {
    const previous = process.env.TZ;
    try {
      const results = ['Pacific/Auckland', 'America/Los_Angeles', 'UTC'].map((tz) => {
        process.env.TZ = tz;
        return only(parseGpx(withTimes('2023-01-15T23:30:00', '2023-01-15T23:30:10'))).segments[0]!
          .time;
      });
      for (const time of results)
        expect(time).toEqual([utcS(2023, 0, 15, 23, 30, 0), utcS(2023, 0, 15, 23, 30, 10)]);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it('omits the time array of a segment in which any kept point lacks a valid time', () => {
    for (const bad of [null, '', 'soon', '2023-13-45T99:00:00Z']) {
      const a = only(parseGpx(withTimes('2023-05-01T14:01:02Z', bad, '2023-05-01T14:01:04Z')));
      expect(a.segments, String(bad)).toEqual([{ lat: [50, 50.001, 50.002], lng: [8, 8, 8] }]);
      // The start time is still known from the points that do have one.
      expect(a.startTime).toBe(Date.UTC(2023, 4, 1, 14, 1, 2));
    }
  });

  it('decides about times segment by segment', () => {
    const xml = `<gpx><trk>
      <trkseg>
        <trkpt lat="50" lon="8"><time>2023-05-01T14:00:00Z</time></trkpt>
        <trkpt lat="50.001" lon="8"><time>2023-05-01T14:00:10Z</time></trkpt>
      </trkseg>
      <trkseg>
        <trkpt lat="50.002" lon="8"><time>2023-05-01T14:00:20Z</time></trkpt>
        <trkpt lat="50.003" lon="8"/>
      </trkseg>
      <trkseg>
        <trkpt lat="50.004" lon="8"><time>2023-05-01T14:00:40Z</time></trkpt>
      </trkseg>
    </trk></gpx>`;
    const t = utcS(2023, 4, 1, 14, 0, 0);
    expect(only(parseGpx(xml)).segments).toEqual([
      { lat: [50, 50.001], lng: [8, 8], time: [t, t + 10] },
      { lat: [50.002, 50.003], lng: [8, 8] },
      { lat: [50.004], lng: [8], time: [t + 40] },
    ]);
  });

  it('ignores <time> elements that are not the direct child of the point', () => {
    const xml = `<gpx><trk><trkseg>
      <trkpt lat="50" lon="8"><time>2023-05-01T14:00:00Z</time>
        <extensions><lap><time>1999-01-01T00:00:00Z</time></lap></extensions></trkpt>
      <trkpt lat="50.001" lon="8"><extensions><time>1999-01-01T00:00:00Z</time></extensions>
        <time>2023-05-01T14:00:10Z</time></trkpt>
    </trkseg></trk></gpx>`;
    const t = utcS(2023, 4, 1, 14, 0, 0);
    expect(only(parseGpx(xml)).segments[0]!.time).toEqual([t, t + 10]);
  });
});

describe('parseGpx: times that are not those of a recording', () => {
  const points = (times: (string | null)[], metadata = '') =>
    `<gpx>${metadata}<trk><name>Lake loop</name><trkseg>${times
      .map(
        (t, i) =>
          `<trkpt lat="${50 + i / 1000}" lon="8">${t === null ? '' : `<time>${t}</time>`}</trkpt>`,
      )
      .join('')}</trkseg></trk></gpx>`;
  const UNTIMED = [{ lat: [50, 50.001, 50.002], lng: [8, 8, 8] }];

  it('imports a planner file stamped with 1970 as a route without a date', () => {
    for (const times of [
      ['1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'],
      // A made-up schedule that starts at zero.
      ['1970-01-01T00:00:00Z', '1970-01-01T00:04:10Z', '1970-01-01T00:08:20Z'],
    ]) {
      const a = only(parseGpx(points(times)));
      expect(a.segments).toEqual(UNTIMED);
      expect(a).not.toHaveProperty('startTime');
      expect(a).not.toHaveProperty('startApprox');
      expect(a.name).toBe('Lake loop');
    }
  });

  it('takes the moment a planner stamped on every point as an approximate date only', () => {
    const stamp = '2024-03-09T17:45:12Z';
    const a = only(parseGpx(points([stamp, stamp, stamp])));
    expect(a.segments).toEqual(UNTIMED);
    expect(a.startTime).toBe(Date.UTC(2024, 2, 9, 17, 45, 12));
    expect(a.startApprox).toBe(true);
  });

  it('is not fooled by a point without a time among points that carry the same moment', () => {
    // The point without a time costs the segment its times (all or nothing). What is left of
    // them still shows a planner's stamp, not a recording.
    const stamp = '2024-03-09T17:45:12Z';
    for (const times of [
      [stamp, null, stamp],
      [null, stamp, stamp],
      [stamp, stamp, null],
      // A single time among points without one shows no time passing either.
      [stamp, null, null],
    ]) {
      const a = only(parseGpx(points(times)));
      expect(a.segments, String(times)).toEqual(UNTIMED);
      expect(a.startTime, String(times)).toBe(Date.UTC(2024, 2, 9, 17, 45, 12));
      expect(a.startApprox, String(times)).toBe(true);
    }
    // The same for a line written back to front, and for a route (<rte>) instead of a track.
    const reversed = only(
      parseGpx(
        points(['2023-05-01T14:00:20Z', null, '2023-05-01T14:00:10Z', '2023-05-01T14:00:00Z']),
      ),
    );
    expect(reversed.segments[0]).not.toHaveProperty('time');
    expect(reversed.startTime).toBe(Date.UTC(2023, 4, 1, 14, 0, 20));
    expect(reversed.startApprox).toBe(true);
    const route = only(
      parseGpx(
        `<gpx><rte><rtept lat="50" lon="8"><time>${stamp}</time></rtept><rtept lat="50.001" lon="8"/><rtept lat="50.002" lon="8"><time>${stamp}</time></rtept></rte></gpx>`,
      ),
    );
    expect(route.segments).toEqual(UNTIMED);
    expect(route.startTime).toBe(Date.UTC(2024, 2, 9, 17, 45, 12));
    expect(route.startApprox).toBe(true);
    // 1970 on all points but one is still no date at all.
    const zero = '1970-01-01T00:00:00Z';
    const undated = only(parseGpx(points([zero, null, zero])));
    expect(undated).not.toHaveProperty('startTime');
    expect(undated).not.toHaveProperty('startApprox');
  });

  it('still dates a recording exactly when one of its points has no time', () => {
    const a = only(
      parseGpx(
        points(['2023-05-01T14:00:00Z', null, '2023-05-01T14:00:10Z', '2023-05-01T14:00:20Z']),
      ),
    );
    expect(a.segments[0]).not.toHaveProperty('time');
    expect(a.startTime).toBe(Date.UTC(2023, 4, 1, 14, 0, 0));
    expect(a).not.toHaveProperty('startApprox');
  });

  it('keeps the times of a recording whose every point sits in a segment of its own', () => {
    // No segment holds two points to compare, but from segment to segment the times move on.
    const cut = (times: string[]) =>
      `<gpx><trk><name>Lake loop</name>${times
        .map(
          (t, i) =>
            `<trkseg><trkpt lat="${50 + i / 1000}" lon="8"><time>${t}</time></trkpt></trkseg>`,
        )
        .join('')}</trk></gpx>`;
    const t = Date.UTC(2023, 4, 1, 14, 0, 0) / 1000;
    const recording = only(
      parseGpx(cut(['2023-05-01T14:00:00Z', '2023-05-01T14:00:10Z', '2023-05-01T14:00:20Z'])),
    );
    expect(recording.segments.map((segment) => segment.time)).toEqual([[t], [t + 10], [t + 20]]);
    expect(recording.startTime).toBe(t * 1000);
    expect(recording).not.toHaveProperty('startApprox');
    // The same layout with a planner's stamp on every point is still no recording.
    const stamp = '2024-03-09T17:45:12Z';
    const stamped = only(parseGpx(cut([stamp, stamp, stamp])));
    expect(stamped.segments.every((segment) => !('time' in segment))).toBe(true);
    expect(stamped.startTime).toBe(Date.UTC(2024, 2, 9, 17, 45, 12));
    expect(stamped.startApprox).toBe(true);
  });

  it('still dates a recording exactly when one of its points carries a time that cannot be real', () => {
    // A logger that stamps its first fix with 1980, the clock not yet set: the run starts at
    // its first believable time. The segment loses its times (the clock was wrong once).
    const first = only(
      parseGpx(
        points([
          '1980-01-06T00:00:00Z',
          '2023-05-01T14:00:03Z',
          '2023-05-01T14:00:06Z',
          '2023-05-01T14:00:09Z',
        ]),
      ),
    );
    expect(first.segments[0]).not.toHaveProperty('time');
    expect(first.startTime).toBe(Date.UTC(2023, 4, 1, 14, 0, 3));
    expect(first).not.toHaveProperty('startApprox');
    // One damaged year in the middle of the only segment.
    const middle = only(
      parseGpx(
        points([
          '2023-05-01T14:00:00Z',
          '2023-05-01T14:00:03Z',
          '1023-05-01T14:00:06Z',
          '2023-05-01T14:00:09Z',
        ]),
      ),
    );
    expect(middle.segments[0]).not.toHaveProperty('time');
    expect(middle.startTime).toBe(Date.UTC(2023, 4, 1, 14, 0, 0));
    expect(middle).not.toHaveProperty('startApprox');
  });

  it('prefers nothing over 1970, and the date of the file over nothing', () => {
    const zero = '1970-01-01T00:00:00Z';
    const dated = points(
      [zero, zero, zero],
      '<metadata><time>2024-03-09T17:45:12Z</time></metadata>',
    );
    const a = only(parseGpx(dated));
    expect(a.segments).toEqual(UNTIMED);
    expect(a.startTime).toBe(Date.UTC(2024, 2, 9, 17, 45, 12));
    expect(a.startApprox).toBe(true);

    // A file date of 1970 is no better than the points'.
    const b = only(
      parseGpx(points([zero, zero, zero], `<metadata><time>${zero}</time></metadata>`)),
    );
    expect(b).not.toHaveProperty('startTime');
    expect(b).not.toHaveProperty('startApprox');
  });

  it('does not believe a damaged year, in the past or in the future', () => {
    for (const year of ['1025', '0001', '1989', '2999', '9999']) {
      const times = [0, 5, 10].map((s) => `${year}-05-01T06:30:${String(s).padStart(2, '0')}Z`);
      const a = only(parseGpx(points(times)));
      expect(a.segments, year).toEqual(UNTIMED);
      expect(a, year).not.toHaveProperty('startTime');
    }
  });

  it('strips the times of a segment with one damaged year, and dates the run by the others', () => {
    const xml = `<gpx><trk>
      <trkseg>
        <trkpt lat="50" lon="8"><time>2023-05-01T14:00:00Z</time></trkpt>
        <trkpt lat="50.001" lon="8"><time>1023-05-01T14:00:10Z</time></trkpt>
      </trkseg>
      <trkseg>
        <trkpt lat="50.002" lon="8"><time>2023-05-01T14:00:20Z</time></trkpt>
        <trkpt lat="50.003" lon="8"><time>2023-05-01T14:00:30Z</time></trkpt>
      </trkseg>
    </trk></gpx>`;
    const t = utcS(2023, 4, 1, 14, 0, 0);
    const a = only(parseGpx(xml));
    expect(a.segments).toEqual([
      { lat: [50, 50.001], lng: [8, 8] },
      { lat: [50.002, 50.003], lng: [8, 8], time: [t + 20, t + 30] },
    ]);
    // The first point's time is believable and agrees with the rest of the recording.
    expect(a.startTime).toBe(t * 1000);
    expect(a).not.toHaveProperty('startApprox');
  });

  it('strips times that run backwards, as in a route reversed by a tool', () => {
    const a = only(
      parseGpx(points(['2023-05-01T14:00:20Z', '2023-05-01T14:00:10Z', '2023-05-01T14:00:00Z'])),
    );
    expect(a.segments).toEqual(UNTIMED);
    expect(a.startTime).toBe(Date.UTC(2023, 4, 1, 14, 0, 20));
    expect(a.startApprox).toBe(true);
  });

  it('keeps a recording with the odd repeated second exactly as it is', () => {
    const a = only(
      parseGpx(
        points([
          '2023-05-01T14:00:00Z',
          '2023-05-01T14:00:01Z',
          '2023-05-01T14:00:01Z',
          '2023-05-01T14:00:02Z',
        ]),
      ),
    );
    const t = utcS(2023, 4, 1, 14, 0, 0);
    expect(a.segments[0]!.time).toEqual([t, t + 1, t + 1, t + 2]);
    expect(a.startTime).toBe(t * 1000);
    expect(a).not.toHaveProperty('startApprox');
  });

  it('judges the future by the clock at the moment of import', () => {
    const xml = points(['2031-05-01T06:30:00Z', '2031-05-01T06:30:05Z', '2031-05-01T06:30:10Z']);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 5) });
    try {
      const early = only(parseGpx(xml));
      expect(early.segments).toEqual(UNTIMED);
      expect(early).not.toHaveProperty('startTime');
      // The same file, imported once that day has come (and up to two days before it).
      vi.setSystemTime(Date.UTC(2031, 3, 29, 12));
      const later = only(parseGpx(xml));
      expect(later.segments[0]!.time).toHaveLength(3);
      expect(later.startTime).toBe(Date.UTC(2031, 4, 1, 6, 30, 0));
    } finally {
      vi.useRealTimers();
    }
  });

  it('becomes a route without a date in the engine, filed under the moment of import', () => {
    const zero = '1970-01-01T00:00:00Z';
    const now = Date.UTC(2026, 11, 5, 9, 0, 0);
    const stored = ingestActivity(only(parseGpx(points([zero, zero, zero]))), 'file', now);
    expect(stored?.startTime).toBe(now);
    expect(stored?.startApprox).toBe(true);
    expect(stored?.durationS).toBeNull();
    // Recognised by its content when it is imported again, not by a time.
    expect(stored?.sourceId.startsWith('route-')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Structure, names, bad points.
// ---------------------------------------------------------------------------------------------
describe('parseGpx: tracks and segments', () => {
  it('merges every <trk> of a file into one activity, segments in document order', () => {
    const xml = `<gpx version="1.1">
      <trk><name>First half</name><type>hiking</type>
        <trkseg><trkpt lat="1" lon="10"/><trkpt lat="1.001" lon="10"/></trkseg>
        <trkseg></trkseg>
        <trkseg><trkpt lat="2" lon="20"/></trkseg>
      </trk>
      <trk><name>Second half</name><type>cycling</type>
        <trkseg><trkpt lat="3" lon="30"/><trkpt lat="3.001" lon="30"/><trkpt lat="3.002" lon="30"/></trkseg>
      </trk>
    </gpx>`;
    const a = only(parseGpx(xml));
    expect(a.segments).toEqual([
      { lat: [1, 1.001], lng: [10, 10] },
      { lat: [2], lng: [20] },
      { lat: [3, 3.001, 3.002], lng: [30, 30, 30] },
    ]);
    expect(a.name).toBe('First half');
    expect(a.sport).toBe('hike');
  });

  it('takes the name from the first track that has one, then from the metadata', () => {
    const doc = (meta: string, trk1: string, trk2: string) =>
      `<gpx><metadata>${meta}<author><name>Author Name</name></author></metadata>
        <wpt lat="0.5" lon="0.5"><name>Waypoint name</name></wpt>
        <trk>${trk1}<trkseg><trkpt lat="1" lon="2"><name>Point name</name></trkpt></trkseg></trk>
        <trk>${trk2}<trkseg><trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>`;
    expect(
      only(parseGpx(doc('<name>Meta</name>', '<name>One</name>', '<name>Two</name>'))).name,
    ).toBe('One');
    expect(
      only(parseGpx(doc('<name>Meta</name>', '<name> </name>', '<name>Two</name>'))).name,
    ).toBe('Two');
    expect(only(parseGpx(doc('<name>Meta</name>', '', ''))).name).toBe('Meta');
    expect(only(parseGpx(doc('', '', ''))).name).toBeUndefined();
    expect(only(parseGpx(doc('', '<name/>', ''))).name).toBeUndefined();
    expect(only(parseGpx(doc('', '<name/>', '<name>Two</name>'))).name).toBe('Two');
  });

  it('cuts an absurdly long name instead of keeping or dropping it', () => {
    const long = 'Long run '.repeat(100);
    const xml = `<gpx><trk><name>${long}</name><trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>`;
    const name = only(parseGpx(xml)).name!;
    expect(name.length).toBeLessThanOrEqual(200);
    expect(long.startsWith(name)).toBe(true);
  });

  it('skips points whose coordinates cannot be parsed, and nothing else', () => {
    const xml = `<gpx><trk><trkseg>
      <trkpt lat="52.5" lon="13.4"/>
      <trkpt lat="abc" lon="13.4"/>
      <trkpt lat="" lon="13.4"/>
      <trkpt lon="13.4"/>
      <trkpt lat="52.5"/>
      <trkpt lat="52,5001" lon="13,4001"/>
      <trkpt lat="52.5001N" lon="13.4001E"/>
      <trkpt lat="NaN" lon="Infinity"/>
      <trkpt lat=" 52.5002 " lon="
        13.4002"/>
      <trkpt lat="5.25003e1" lon="+13.4003"/>
      <trkpt lat="0" lon="0"/>
      <trkpt lat="91" lon="181"/>
    </trkseg></trk></gpx>`;
    // Range checks (0/0, 91/181) are the cleaner's job; the parser reports what the file says.
    expect(only(parseGpx(xml)).segments).toEqual([
      { lat: [52.5, 52.5002, 52.5003, 0, 91], lng: [13.4, 13.4002, 13.4003, 0, 181] },
    ]);
  });

  it('returns nothing for fewer than two valid points', () => {
    expect(parseGpx('<gpx><trk><trkseg></trkseg></trk></gpx>')).toEqual([]);
    expect(parseGpx('<gpx><trk><trkseg><trkpt lat="1" lon="2"/></trkseg></trk></gpx>')).toEqual([]);
    expect(
      parseGpx(
        '<gpx><trk><trkseg><trkpt lat="1" lon="2"/><trkpt lat="x" lon="2"/></trkseg></trk></gpx>',
      ),
    ).toEqual([]);
    expect(parseGpx('<gpx version="1.1"></gpx>')).toEqual([]);
  });
});

describe('parseGpx: name from the file name', () => {
  const xml =
    '<gpx><trk><trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/></trkseg></trk></gpx>';
  const named = xml.replace('<trk>', '<trk><name>In the file</name>');

  it('is only a last resort', () => {
    expect(only(parseGpx(named, 'Sunday long run.gpx')).name).toBe('In the file');
    expect(only(parseGpx(xml, 'Sunday long run.gpx')).name).toBe('Sunday long run');
    expect(only(parseGpx(xml)).name).toBeUndefined();
  });

  it('strips folders and extensions', () => {
    expect(nameFromFileName('Sunday long run.gpx')).toBe('Sunday long run');
    expect(nameFromFileName('export/2023/Tour du Mont-Blanc.GPX')).toBe('Tour du Mont-Blanc');
    expect(nameFromFileName('C:\\Users\\me\\Downloads\\Höhenweg.gpx')).toBe('Höhenweg');
    expect(nameFromFileName('activities/Evening_Ride.gpx.gz')).toBe('Evening_Ride');
    expect(nameFromFileName('Lunch loop.tcx')).toBe('Lunch loop');
    expect(nameFromFileName('no extension')).toBe('no extension');
  });

  it('rejects names that are only an id', () => {
    const meaningless = [
      undefined,
      '',
      '.gpx',
      '9876543210.gpx',
      'activities/9876543210.gpx.gz',
      '2023-05-01_07-02-11.gpx',
      '20230501-070211.gpx',
      'route_2023-05-01_7.02am.gpx',
      'workout-routes/route_2019-10-06_3.29pm.gpx',
      'route_2023-05-01_19.02.gpx',
      'route_2023-05-01_7.02am 2.gpx',
      'activity_11223344556.gpx',
      'activity_11223344556.tcx',
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301.gpx',
      '3F2504E04F8911D39A0C0305E82C3301.gpx',
    ];
    for (const name of meaningless) expect(nameFromFileName(name), String(name)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// Damage.
// ---------------------------------------------------------------------------------------------
describe('parseGpx: damaged input', () => {
  it('returns [] for things that are not GPX at all', () => {
    const notGpx = [
      '',
      ' ',
      'not xml at all',
      '<',
      '<gpx',
      '<html><body><h1>404 Not Found</h1></body></html>',
      '{"type":"FeatureCollection","features":[]}',
      '<?xml version="1.0"?><TrainingCenterDatabase><Activities/></TrainingCenterDatabase>',
      'PK\u0003\u0004\u0014\u0000\u0008\u0000',
      '\u001f\u008b\u0008\u0000\u0000\u0000',
      '.FIT\u0000\u0000\u000e\u0010',
    ];
    for (const s of notGpx) expect(parseGpx(s), JSON.stringify(s)).toEqual([]);
    expect(parseGpx(undefined as unknown as string)).toEqual([]);
    expect(parseGpx(null as unknown as string)).toEqual([]);
    expect(parseGpx(new Uint8Array(4) as unknown as string)).toEqual([]);
  });

  it('keeps every complete point of a file that is cut off anywhere', () => {
    const xml = stravaGpx();
    const full = only(parseGpx(xml)).segments[0]!.lat.length;
    let previous = 0;
    for (let cut = 0; cut <= xml.length; cut += 7) {
      let activities: ParsedActivity[] = [];
      expect(() => {
        activities = parseGpx(xml.slice(0, cut));
      }, `cut at ${cut}`).not.toThrow();
      const seg = activities[0]?.segments[0];
      const count = seg ? seg.lat.length : 0;
      // More input never yields fewer points, and a kept point always has its time.
      expect(count, `cut at ${cut}`).toBeGreaterThanOrEqual(previous);
      if (seg) expect(seg.time, `cut at ${cut}`).toHaveLength(count);
      previous = count;
    }
    expect(previous).toBe(full);
  });

  it('drops a point the file ends in the middle of, so the others keep their times', () => {
    const xml = `<gpx><trk><trkseg>
      <trkpt lat="1" lon="2"><time>2022-01-01T00:00:00Z</time></trkpt>
      <trkpt lat="1.1" lon="2.1"><time>2022-01-01T00:00:10Z</time></trkpt>
      <trkpt lat="1.2" lon="2.2"><ele>12`;
    expect(only(parseGpx(xml)).segments).toEqual([
      { lat: [1, 1.1], lng: [2, 2.1], time: [utcS(2022, 0, 1), utcS(2022, 0, 1) + 10] },
    ]);
  });

  it('never throws on mangled markup', () => {
    const base = stravaGpx();
    let seed = 42;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const junk = [
      '<',
      '>',
      '"',
      "'",
      '&',
      '/',
      '</trkpt>',
      '<trkpt',
      '<![CDATA[',
      '<!--',
      ']]>',
      '\u0000',
      '=',
    ];
    for (let round = 0; round < 300; round++) {
      let s = base;
      for (let edits = 0; edits < 3; edits++) {
        const at = Math.floor(random() * s.length);
        const what = junk[Math.floor(random() * junk.length)]!;
        // Insert, overwrite or delete a little.
        const r = random();
        s =
          r < 0.4
            ? s.slice(0, at) + what + s.slice(at)
            : r < 0.8
              ? s.slice(0, at) + what + s.slice(at + what.length)
              : s.slice(0, at) + s.slice(at + 20);
      }
      let result: ParsedActivity[] = [];
      expect(() => {
        result = parseGpx(s);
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
});

describe('parseGpx: speed', () => {
  const t0 = Date.UTC(2023, 4, 1, 4, 0, 0);

  /** A recording of at least `targetBytes`, one point a second, as a watch writes it. */
  function recording(targetBytes: number): { xml: string; points: number } {
    const parts = [
      '<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="Garmin Connect" version="1.1">\n' +
        ' <trk>\n  <name>All day</name>\n  <type>hiking</type>\n  <trkseg>\n',
    ];
    let bytes = 0;
    let points = 0;
    while (bytes < targetBytes) {
      const point =
        `   <trkpt lat="${(46.5 + points * 1e-6).toFixed(7)}" lon="${(8.1 + Math.cos(points / 300) * 0.02).toFixed(7)}">\n` +
        `    <ele>${(1800 + (points % 700) / 3).toFixed(1)}</ele>\n` +
        `    <time>${new Date(t0 + points * 1000).toISOString()}</time>\n` +
        `    <extensions>\n     <ns3:TrackPointExtension>\n      <ns3:atemp>12.0</ns3:atemp>\n` +
        `      <ns3:hr>${110 + (points % 50)}</ns3:hr>\n      <ns3:cad>${60 + (points % 20)}</ns3:cad>\n` +
        `     </ns3:TrackPointExtension>\n    </extensions>\n   </trkpt>\n`;
      parts.push(point);
      bytes += point.length;
      points++;
      // A new segment every so often, as after an auto-pause.
      if (points % 5000 === 0) parts.push('  </trkseg>\n  <trkseg>\n');
    }
    parts.push('  </trkseg>\n </trk>\n</gpx>\n');
    return { xml: parts.join(''), points };
  }

  it('parses a 20 MB recording, at a cost in proportion to its length', async () => {
    const SIZE = 20 * 1024 * 1024;
    const { xml, points } = recording(SIZE);

    const a = only(parseGpx(xml, 'big.gpx'));
    let count = 0;
    for (const seg of a.segments) {
      count += seg.lat.length;
      expect(seg.time).toHaveLength(seg.lat.length);
    }
    expect(count).toBe(points);
    expect(a.segments.length).toBe(Math.ceil(points / 5000));
    expect(a.sport).toBe('hike');
    expect(a.startTime).toBe(t0);

    // 64 times the recording takes about 64 times the work. Going back over the points already
    // read, once per point, would take 64 x 64 times.
    const cost = await growth(
      [SIZE / 64, SIZE],
      (size) => (size === SIZE ? xml : recording(size).xml),
      (document) => parseGpx(document, 'big.gpx'),
      2,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });
});
