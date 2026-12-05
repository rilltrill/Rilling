import type { LngLat, ParsedActivity, Sport } from '../types';
import { haversineM } from '../geo/measure';

/**
 * Made-up runs for the "Try the demo" button: a runner living on Manhattan's Upper West Side.
 * Routes are drawn on the street grid, which is regular enough to describe with two numbers:
 * the street (59th..110th) and how far across town you are (0 = Central Park West, 1 = Fifth
 * Avenue, negative = west of the park). Three surveyed corners of Central Park pin the grid to
 * the map.
 */
const CPW_59: LngLat = [-73.98194, 40.76806]; // Columbus Circle
const CPW_110: LngLat = [-73.95806, 40.80056]; // Frederick Douglass Circle
const FIFTH_59: LngLat = [-73.97306, 40.76444]; // Grand Army Plaza

/** Cross-town positions of the avenues, in park widths from Central Park West. */
const AVE = {
  riverside: -1.0,
  westEnd: -0.86,
  amsterdam: -0.575,
  columbus: -0.287,
  cpw: 0,
  fifth: 1,
} as const;

type GridPoint = [street: number, avenue: number];

function grid([street, avenue]: GridPoint): LngLat {
  const u = (street - 59) / 51;
  return [
    CPW_59[0] + u * (CPW_110[0] - CPW_59[0]) + avenue * (FIFTH_59[0] - CPW_59[0]),
    CPW_59[1] + u * (CPW_110[1] - CPW_59[1]) + avenue * (FIFTH_59[1] - CPW_59[1]),
  ];
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface DemoRun {
  name: string;
  sport: Sport;
  /** Days before "now". */
  daysAgo: number;
  /** Local hour of day the run started. */
  hour: number;
  /** Metres per second. */
  pace: number;
  corners: GridPoint[];
}

function ellipse(
  cStreet: number,
  cAve: number,
  rStreet: number,
  rAve: number,
  laps: number,
): GridPoint[] {
  const pts: GridPoint[] = [];
  const steps = 40 * laps;
  for (let i = 0; i <= steps; i++) {
    const a = (i / 40) * 2 * Math.PI;
    pts.push([cStreet + rStreet * Math.sin(a), cAve + rAve * Math.cos(a)]);
  }
  return pts;
}

const HOME: GridPoint = [84, AVE.columbus];

const RUNS: DemoRun[] = [
  {
    name: 'First loop from home',
    sport: 'run',
    daysAgo: 66,
    hour: 7,
    pace: 2.9,
    corners: [
      HOME,
      [79, AVE.columbus],
      [79, AVE.amsterdam],
      [86, AVE.amsterdam],
      [86, AVE.columbus],
      HOME,
    ],
  },
  {
    name: 'Riverside out and back',
    sport: 'run',
    daysAgo: 62,
    hour: 18,
    pace: 3.1,
    corners: [
      HOME,
      [84, AVE.riverside],
      [108, AVE.riverside],
      [84, AVE.riverside - 0.012],
      [84.1, AVE.columbus],
    ],
  },
  {
    name: 'West End blocks',
    sport: 'run',
    daysAgo: 57,
    hour: 7,
    pace: 3.0,
    corners: [
      HOME,
      [86, AVE.columbus],
      [86, AVE.westEnd],
      [96, AVE.westEnd],
      [96, AVE.amsterdam],
      [86, AVE.amsterdam],
      [86, AVE.columbus],
      HOME,
    ],
  },
  {
    name: 'Reservoir laps',
    sport: 'run',
    daysAgo: 52,
    hour: 6,
    pace: 3.3,
    corners: [
      HOME,
      [86, AVE.cpw],
      [86, 0.2],
      ...ellipse(90.5, 0.52, 4.3, 0.33, 2).map(([s, a]): GridPoint => [s, a]),
      [86, 0.2],
      [86, AVE.cpw],
      HOME,
    ],
  },
  {
    name: 'Evening walk',
    sport: 'walk',
    daysAgo: 49,
    hour: 19,
    pace: 1.35,
    corners: [HOME, [84, AVE.amsterdam], [81, AVE.amsterdam], [81, AVE.columbus], HOME],
  },
  {
    name: 'Seventies square',
    sport: 'run',
    daysAgo: 45,
    hour: 7,
    pace: 3.0,
    corners: [
      HOME,
      [79, AVE.columbus],
      [79, AVE.cpw],
      [72, AVE.cpw],
      [72, AVE.amsterdam],
      [79, AVE.amsterdam],
      [79, AVE.columbus],
      HOME,
    ],
  },
  {
    name: 'Lower park loop',
    sport: 'run',
    daysAgo: 40,
    hour: 8,
    pace: 3.2,
    corners: [
      HOME,
      [72, AVE.columbus],
      [72, AVE.cpw],
      [72, 0.12],
      [61, 0.14],
      [60.5, 0.5],
      [61, 0.86],
      [72, 0.88],
      [72, 0.12],
      [72, AVE.cpw],
      [72, AVE.columbus],
      HOME,
    ],
  },
  {
    name: 'Almost made it round',
    sport: 'run',
    daysAgo: 36,
    hour: 18,
    pace: 2.8,
    // Stops the watch about 40 m before closing the loop: start/finish forgiveness covers it.
    corners: [
      [96, AVE.amsterdam],
      [104, AVE.amsterdam],
      [104, AVE.westEnd],
      [96, AVE.westEnd],
      [96, AVE.amsterdam - 0.05],
    ],
  },
  {
    name: 'Long one: the whole park',
    sport: 'run',
    daysAgo: 30,
    hour: 7,
    pace: 3.0,
    corners: [
      HOME,
      [84, AVE.cpw],
      [59, AVE.cpw],
      [59, AVE.fifth],
      [110, AVE.fifth],
      [110, AVE.cpw],
      [84, AVE.cpw],
      HOME,
    ],
  },
  {
    name: 'Recovery jog',
    sport: 'run',
    daysAgo: 27,
    hour: 7,
    pace: 2.6,
    corners: [
      HOME,
      [86, AVE.columbus],
      [86, AVE.amsterdam],
      [79, AVE.amsterdam],
      [79, AVE.columbus],
      HOME,
    ],
  },
  {
    name: 'Up to Morningside',
    sport: 'run',
    daysAgo: 21,
    hour: 17,
    pace: 3.0,
    corners: [
      HOME,
      [96, AVE.columbus],
      [96, AVE.amsterdam],
      [110, AVE.amsterdam],
      [110, AVE.columbus],
      [96, AVE.columbus],
      HOME,
    ],
  },
  {
    name: 'Riverside lollipop',
    sport: 'run',
    daysAgo: 15,
    hour: 7,
    pace: 3.1,
    corners: [
      HOME,
      [84, AVE.westEnd],
      [72, AVE.westEnd],
      [72, AVE.riverside],
      [84, AVE.riverside],
      [84, AVE.westEnd],
      [84.1, AVE.columbus],
    ],
  },
  {
    name: 'Tempo: 96th to 104th',
    sport: 'run',
    daysAgo: 8,
    hour: 6,
    pace: 3.6,
    corners: [
      [96, AVE.columbus],
      [104, AVE.columbus],
      [104, AVE.cpw],
      [96, AVE.cpw],
      [96, AVE.columbus],
    ],
  },
  {
    name: 'New ground west of Broadway',
    sport: 'run',
    daysAgo: 2,
    hour: 7,
    pace: 3.0,
    corners: [
      HOME,
      [84, AVE.amsterdam],
      [96, AVE.amsterdam],
      [96, AVE.riverside],
      [86, AVE.riverside],
      [86, AVE.westEnd],
      [84, AVE.westEnd],
      [84, AVE.amsterdam],
      HOME,
    ],
  },
];

/** Sample a polyline of grid corners once per second at `pace`, with a little GPS drift. */
function record(run: DemoRun, startS: number, seed: number) {
  const corners = run.corners.map(grid);
  const random = rng(seed);
  const lat: number[] = [];
  const lng: number[] = [];
  const time: number[] = [];
  let t = startS;
  let driftX = 0;
  let driftY = 0;
  let distance = 0;
  for (let i = 0; i < corners.length - 1; i++) {
    const a = corners[i]!;
    const b = corners[i + 1]!;
    const len = haversineM(a, b);
    distance += len;
    const steps = Math.max(1, Math.round(len / run.pace));
    for (let k = 0; k < steps; k++) {
      const f = k / steps;
      // ~3 m of slowly wandering error, like a real watch
      driftX = driftX * 0.92 + (random() - 0.5) * 1.6;
      driftY = driftY * 0.92 + (random() - 0.5) * 1.6;
      const y = a[1] + (b[1] - a[1]) * f + driftY / 111_195;
      const x = a[0] + (b[0] - a[0]) * f + driftX / (111_195 * Math.cos((a[1] * Math.PI) / 180));
      lat.push(y);
      lng.push(x);
      time.push(t);
      t += 1;
    }
  }
  const end = corners[corners.length - 1]!;
  lat.push(end[1]);
  lng.push(end[0]);
  time.push(t);
  return { segment: { lat, lng, time }, distance, duration: t - startS };
}

/** The demo runs, dated relative to `now` so the timeline always looks recent. */
export function demoActivities(now: number): ParsedActivity[] {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return RUNS.map((run, i) => {
    const start =
      midnight.getTime() - run.daysAgo * 86_400_000 + run.hour * 3_600_000 + (i % 4) * 420_000;
    const { segment, distance, duration } = record(run, start / 1000, 1000 + i);
    return {
      sourceId: `demo-${String(i + 1).padStart(2, '0')}`,
      name: run.name,
      sport: run.sport,
      startTime: start,
      segments: [segment],
      distanceM: Math.round(distance),
      durationS: duration,
      detail: 'full' as const,
    };
  });
}
