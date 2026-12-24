import type { Feature, Position } from 'geojson';
import { describe, expect, it, vi } from 'vitest';
import { computeLoops, ingestActivity } from '../../core/engine';
import { haversineM, makeLocalProjection } from '../../core/geo/measure';
import { encodePolyline } from '../../core/geo/polyline';
import { loopCacheKey } from '../../core/keys';
import { DEFAULT_LOOP_PARAMS, EMPTY_TERRITORY } from '../../core/types';
import type { Activity, ActivityLoops, LngLat, Polygon, Territory } from '../../core/types';
import {
  EMPTY,
  drawnLoops,
  loopsData,
  routesData,
  selectedData,
  territoryData,
  trackOf,
} from '../geojson';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/**
 * What the map is asked to draw. The recurring trap is the antimeridian: samples are stored with
 * longitudes between -180 and 180, so a route across the line jumps from 179.999 to -179.999, and
 * drawn as stored it would be a streak right around the planet.
 */

type XY = [x: number, y: number];

const T0 = Date.UTC(2026, 5, 1, 8);
const NYC: LngLat = [-73.9712, 40.7831];
/** On the island of Taveuni, where roads really do cross the 180th meridian. */
const TAVEUNI: LngLat = [180, -16.8];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Brings a longitude into [-180, 180), as recorded GPS samples are. */
const wrap = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;

function place(origin: LngLat, shape: readonly XY[]): LngLat[] {
  const proj = makeLocalProjection(origin);
  return shape.map(([x, y]) => proj.toLngLat(x, y));
}

function pt(x: number, y: number): XY {
  return [x, y];
}

function rectXY(x0: number, y0: number, x1: number, y1: number): XY[] {
  return [pt(x0, y0), pt(x1, y0), pt(x1, y1), pt(x0, y1), pt(x0, y0)];
}

/** A stored run with exactly these stretches (longitudes as given, no cleaning). */
function runOf(id: string, segments: LngLat[][], patch: Partial<Activity> = {}): Activity {
  return {
    id,
    source: 'file',
    sourceId: id,
    name: id,
    sport: 'run',
    sportGuessed: false,
    startTime: T0,
    distanceM: 1000,
    durationS: null,
    track: segments.map((s) => encodePolyline(s, 6)),
    trackDetail: 'full',
    pointCount: segments.reduce((n, s) => n + s.length, 0),
    bbox: [-180, -90, 180, 90],
    importedAt: T0,
    ...patch,
  };
}

/** A run stored the way an import stores it, samples every 5 m along `shape` (metres). */
function imported(
  id: string,
  origin: LngLat,
  shape: readonly XY[],
  patch: Partial<Activity> = {},
): Activity {
  const dense: XY[] = [];
  for (let i = 0; i < shape.length - 1; i++) {
    const [x0, y0] = shape[i]!;
    const [x1, y1] = shape[i + 1]!;
    const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / 5));
    for (let k = 0; k < n; k++) dense.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
  }
  dense.push(shape[shape.length - 1]!);
  const points = place(origin, dense);
  const activity = ingestActivity(
    {
      sourceId: id,
      sport: 'run',
      startTime: T0,
      segments: [
        {
          lat: points.map((p) => p[1]),
          lng: points.map((p) => wrap(p[0])),
          time: points.map((_, i) => T0 / 1000 + i * 2),
        },
      ],
    },
    'file',
    T0,
  );
  if (!activity) throw new Error('fixture run was rejected');
  return { ...activity, ...patch };
}

function loopsOf(
  id: string,
  polygons: Polygon[],
  patch: Partial<ActivityLoops> = {},
): ActivityLoops {
  return {
    activityId: id,
    key: 'test',
    polygons,
    areasM2: polygons.map(() => 1),
    areaM2: polygons.length,
    endGapM: 0,
    bridge: null,
    ...patch,
  };
}

/** Every position of a feature's geometry, whatever its type. */
function positions(feature: Feature): Position[] {
  const out: Position[] = [];
  const walk = (value: unknown) => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === 'number') out.push(value as Position);
    else for (const v of value) walk(v);
  };
  if (feature.geometry.type !== 'GeometryCollection') walk(feature.geometry.coordinates);
  return out;
}

function byKind(features: Feature[], kind: string): Feature[] {
  return features.filter((f) => f.properties?.['kind'] === kind);
}

function pointOf(feature: Feature | undefined): LngLat {
  if (!feature || feature.geometry.type !== 'Point') throw new Error('expected a point feature');
  const [lng, lat] = feature.geometry.coordinates;
  return [lng!, lat!];
}

/** The largest jump in longitude between consecutive points of any stretch. */
function largestStep(track: LngLat[][]): number {
  let worst = 0;
  for (const seg of track) {
    for (let i = 1; i < seg.length; i++) {
      worst = Math.max(worst, Math.abs(seg[i]![0] - seg[i - 1]![0]));
    }
  }
  return worst;
}

describe('trackOf', () => {
  it('gives back the stored route to within a few centimetres', () => {
    const shape = place(NYC, [pt(0, 0), pt(120.4, 33.3), pt(250.9, -18.2), pt(251.1, 400)]);
    const track = trackOf(runOf('a', [shape]));
    expect(track).toHaveLength(1);
    expect(track[0]).toHaveLength(shape.length);
    shape.forEach((p, i) => expect(haversineM(p, track[0]![i]!)).toBeLessThan(0.12));
  });

  it('leaves out stretches that are too short to draw', () => {
    const a = place(NYC, [pt(0, 0), pt(50, 0)]);
    const lonely = place(NYC, [pt(900, 900)]);
    const b = place(NYC, [pt(100, 0), pt(150, 20), pt(200, 0)]);
    const run = runOf('gappy', [lonely, a, lonely, b, lonely], {
      track: [
        encodePolyline(lonely, 6),
        encodePolyline(a, 6),
        '',
        encodePolyline(lonely, 6),
        encodePolyline(b, 6),
        encodePolyline(lonely, 6),
      ],
    });
    const track = trackOf(run);
    expect(track.map((s) => s.length)).toEqual([2, 3]);
    expect(trackOf(runOf('nothing', []))).toEqual([]);
    expect(trackOf(runOf('dots', [lonely, lonely]))).toEqual([]);
  });

  it('decodes a stored run once, and an edited copy of it correctly', () => {
    const run = runOf('a', [place(NYC, [pt(0, 0), pt(50, 0)])]);
    expect(trackOf(run)).toBe(trackOf(run));
    // Renaming a run makes a new record with the same route.
    const renamed = { ...run, name: 'Sunday long run' };
    expect(trackOf(renamed)).toEqual(trackOf(run));
    // A record with a different route under the same id must not get the old route back.
    const rerouted = { ...run, track: [encodePolyline(place(NYC, [pt(0, 0), pt(0, 80)]), 6)] };
    expect(trackOf(rerouted)).not.toEqual(trackOf(run));
  });

  it('keeps an ordinary route exactly where it is', () => {
    for (const origin of [NYC, [179.5, 10], [-179.5, -40], [0, 0.5]] as LngLat[]) {
      const shape = place(origin, rectXY(0, 0, 300, 200));
      const track = trackOf(runOf(`at ${origin.join()}`, [shape]));
      for (const p of track.flat()) {
        expect(p[0]).toBeGreaterThanOrEqual(-180);
        expect(p[0]).toBeLessThanOrEqual(180);
      }
      expect(haversineM(track[0]![0]!, shape[0]!)).toBeLessThan(0.12);
    }
  });

  it.each([
    ['eastwards', 1],
    ['westwards', -1],
  ])('draws a run %s over the antimeridian as one continuous line', (_name, direction) => {
    // 600 m along a road at Taveuni, sampled every 10 m, stored with longitudes inside ±180.
    const shape: XY[] = [];
    for (let i = 0; i <= 60; i++) shape.push([direction * (i * 10 - 300), i * 2]);
    const truth = place(TAVEUNI, shape);
    const stored = truth.map((p): LngLat => [wrap(p[0]), p[1]]);
    // The stored samples really do jump right across the map.
    expect(largestStep([stored])).toBeGreaterThan(359);

    const track = trackOf(runOf('crossing', [stored]));
    expect(track).toHaveLength(1);
    expect(track[0]).toHaveLength(stored.length);
    // No streak around the world: each step is the 10 m it was on the ground.
    expect(largestStep(track)).toBeLessThan(0.001);
    track[0]!.forEach((p, i) => {
      // Same place on the globe as the stored sample, possibly one turn further round.
      expect(Math.abs(wrap(p[0] - stored[i]![0]))).toBeLessThan(1e-6);
      expect(p[1]).toBeCloseTo(stored[i]![1], 6);
    });
    // The line starts where the stored run starts, so the map can find it from the run's box.
    expect(track[0]![0]![0]).toBeCloseTo(stored[0]![0], 6);
  });

  it('stays continuous across a pause taken right on the line, and over repeated crossings', () => {
    const west = place(TAVEUNI, [pt(-200, 0), pt(-100, 0), pt(-5, 0)]);
    const east = place(TAVEUNI, [pt(5, 0), pt(100, 0), pt(100, 100), pt(5, 100)]);
    const westAgain = place(TAVEUNI, [pt(-5, 100), pt(-200, 100), pt(-200, 0)]);
    const stored = [west, east, westAgain].map((seg) => seg.map((p): LngLat => [wrap(p[0]), p[1]]));
    const track = trackOf(runOf('there and back', stored));
    expect(track.map((s) => s.length)).toEqual([3, 4, 3]);
    const all = track.flat();
    const lngs = all.map((p) => p[0]);
    // Everything within the few hundred metres it really covered: 0.004 degrees at this latitude.
    expect(Math.max(...lngs) - Math.min(...lngs)).toBeLessThan(0.005);
    // The last stretch comes back to where the first one started.
    expect(haversineM(all[all.length - 1]!, all[0]!)).toBeLessThan(0.5);
  });

  it('holds for 200 random walks back and forth over the line', () => {
    const r = rng(180);
    for (let n = 0; n < 200; n++) {
      const lat = (r() - 0.5) * 150;
      let lng = 180 + (r() - 0.5) * 0.02;
      const truth: LngLat[][] = [];
      const pieces = 1 + Math.floor(r() * 3);
      for (let s = 0; s < pieces; s++) {
        const seg: LngLat[] = [];
        const points = 2 + Math.floor(r() * 30);
        for (let i = 0; i < points; i++) {
          lng += (r() - 0.5) * 0.004;
          seg.push([lng, lat + (r() - 0.5) * 0.01]);
        }
        truth.push(seg);
      }
      const stored = truth.map((seg) => seg.map((p): LngLat => [wrap(p[0]), p[1]]));
      const track = trackOf(runOf(`walk ${n}`, stored));
      const flatTruth = truth.flat();
      const flat = track.flat();
      expect(flat).toHaveLength(flatTruth.length);
      // Either the true longitudes, or all of them shifted by the same whole number of turns.
      const shift = flat[0]![0] - flatTruth[0]![0];
      expect(Math.abs(shift) < 1e-5 || Math.abs(Math.abs(shift) - 360) < 1e-5).toBe(true);
      flat.forEach((p, i) => expect(p[0] - flatTruth[i]![0]).toBeCloseTo(shift, 5));
    }
  });
});

describe('routesData', () => {
  const a = runOf('a', [place(NYC, [pt(0, 0), pt(50, 0)])]);
  const b = runOf('b', [place(NYC, [pt(0, 0), pt(0, 50)]), place(NYC, [pt(0, 90), pt(0, 150)])]);
  const walk = runOf('walk', [place(NYC, [pt(10, 0), pt(10, 50)])], { sport: 'walk' });
  const routeless = runOf('routeless', []);

  it('has one feature per run with a route, in the order given', () => {
    const data = routesData([a, routeless, walk, b], (x) => x.sport === 'run');
    expect(data.type).toBe('FeatureCollection');
    expect(data.features.map((f) => f.properties?.['id'])).toEqual(['a', 'walk', 'b']);
    for (const f of data.features) {
      expect(f.type).toBe('Feature');
      expect(f.geometry.type).toBe('MultiLineString');
    }
    const lines = data.features.map((f) =>
      f.geometry.type === 'MultiLineString' ? f.geometry.coordinates.map((l) => l.length) : [],
    );
    expect(lines).toEqual([[2], [2], [2, 2]]);
  });

  it('marks runs that count with the number 1 and the rest with the number 0', () => {
    // The map style compares this flag with a number; `true` or "1" would match nothing.
    const data = routesData([a, walk], (x) => x.sport === 'run');
    expect(data.features.map((f) => f.properties?.['c'])).toStrictEqual([1, 0]);
    expect(routesData([a, walk], () => true).features.map((f) => f.properties?.['c'])).toEqual([
      1, 1,
    ]);
  });

  it('is an empty collection when there is nothing to draw', () => {
    expect(routesData([], () => true).features).toEqual([]);
    expect(routesData([routeless], () => true).features).toEqual([]);
  });

  it('draws a run across the antimeridian without a streak around the world', () => {
    const crossing = imported('crossing', TAVEUNI, rectXY(-200, -150, 200, 150));
    const [feature] = routesData([crossing], () => true).features;
    const lngs = positions(feature!).map((p) => p[0]!);
    expect(lngs.length).toBeGreaterThan(8);
    expect(Math.max(...lngs) - Math.min(...lngs)).toBeLessThan(0.01);
  });
});

describe('loopsData', () => {
  const ring = place(NYC, rectXY(0, 0, 300, 300));
  const other = place(NYC, rectXY(400, 0, 700, 300));
  const a = runOf('a', [ring]);
  const b = runOf('b', [other]);
  const walk = runOf('walk', [ring], { sport: 'walk' });
  const loopless = runOf('loopless', [place(NYC, [pt(0, 0), pt(500, 0)])]);
  const rules = DEFAULT_LOOP_PARAMS;
  /** Loops as stored for `run` under the rules in force. */
  const current = (run: Activity, polygons: Polygon[]) =>
    loopsOf(run.id, polygons, { key: loopCacheKey(run, rules) });
  const loops = new Map<string, ActivityLoops>([
    ['a', current(a, [[ring]])],
    ['b', current(b, [[other], [ring]])],
    ['walk', current(walk, [[ring]])],
    ['loopless', current(loopless, [])],
    ['deleted', loopsOf('deleted', [[ring]])],
  ]);
  const counted = (x: Activity) => x.sport === 'run';

  it('shows the loops of runs that count, and only those', () => {
    const data = loopsData([walk, b, loopless, a], loops, counted, rules);
    expect(data.features.map((f) => f.properties?.['id'])).toEqual(['b', 'a']);
    const [fb, fa] = data.features;
    expect(fb!.geometry).toEqual({ type: 'MultiPolygon', coordinates: [[other], [ring]] });
    expect(fa!.geometry).toEqual({ type: 'MultiPolygon', coordinates: [[ring]] });
  });

  it('shows nothing for runs whose loops are not known yet', () => {
    expect(loopsData([a, b], new Map(), counted, rules).features).toEqual([]);
    expect(loopsData([], loops, counted, rules).features).toEqual([]);
    expect(loopsData([a, b, walk], loops, () => false, rules).features).toEqual([]);
  });

  it('leaves out loops that were found under other rules, until they are found again', () => {
    // The rules were just changed: every stored loop is out of date until worked out afresh.
    // Drawn anyway, old shapes and new would lie over each other in the "how often" view.
    const changed = { ...rules, gapM: rules.gapM + 5 };
    expect(loopsData([a, b], loops, counted, changed).features).toEqual([]);
    // One run has been redone under the new rules; only that one is drawn.
    const redone = new Map(loops).set(
      'b',
      loopsOf('b', [[other]], { key: loopCacheKey(b, changed) }),
    );
    const data = loopsData([a, b], redone, counted, changed);
    expect(data.features.map((f) => f.properties?.['id'])).toEqual(['b']);
  });

  it('leaves out loops stored before the run was closed by hand', () => {
    const byHand = { ...a, forceClose: true };
    expect(loopsData([byHand], loops, counted, rules).features).toEqual([]);
    const again = new Map(loops).set('a', current(byHand, [[ring]]));
    expect(loopsData([byHand], again, counted, rules).features).toHaveLength(1);
  });
});

describe('drawnLoops', () => {
  const ring = place(NYC, rectXY(0, 0, 300, 300));
  const run = runOf('lap', [ring]);
  const rules = DEFAULT_LOOP_PARAMS;
  const stored = loopsOf('lap', [[ring]], {
    key: loopCacheKey(run, rules),
    bridge: [ring[3]!, ring[0]!],
  });

  it('hands back the loops of a run that counts, untouched', () => {
    expect(drawnLoops(run, stored, true, rules)).toBe(stored);
  });

  it('gives nothing for a run that does not count, so only its route is drawn', () => {
    // "Don't count this run": its loops claim nothing, and must not be drawn as if they did.
    expect(drawnLoops(run, stored, false, rules)).toBeUndefined();
    const picture = selectedData(run, drawnLoops(run, stored, false, rules));
    expect(picture.features.map((f) => f.properties?.['kind']).sort()).toEqual([
      'finish',
      'route',
      'start',
    ]);
    // Counted again, loops and closing line are back.
    const back = selectedData(run, drawnLoops(run, stored, true, rules));
    expect(back.features.map((f) => f.properties?.['kind']).sort()).toEqual([
      'bridge',
      'finish',
      'loops',
      'route',
      'start',
    ]);
  });

  it('gives nothing while the loops are unknown or out of date', () => {
    expect(drawnLoops(run, undefined, true, rules)).toBeUndefined();
    expect(drawnLoops(run, { ...stored, key: 'older' }, true, rules)).toBeUndefined();
    expect(drawnLoops(run, stored, true, { ...rules, minAreaM2: 12345 })).toBeUndefined();
  });
});

describe('selectedData', () => {
  const kinds = (features: Feature[]) => features.map((f) => f.properties?.['kind'] as string);

  it('is empty when no run is selected or the run has no route', () => {
    const ring = place(NYC, rectXY(0, 0, 300, 300));
    expect(selectedData(null, undefined).features).toEqual([]);
    expect(selectedData(null, loopsOf('x', [[ring]])).features).toEqual([]);
    expect(selectedData(runOf('routeless', []), loopsOf('routeless', [[ring]])).features).toEqual(
      [],
    );
  });

  it('shows route, start and finish for a run without loops', () => {
    const shape = place(NYC, [pt(0, 0), pt(300, 0), pt(300, 400)]);
    const { features } = selectedData(runOf('there', [shape]), undefined);
    expect(kinds(features).sort()).toEqual(['finish', 'route', 'start']);
    expect(haversineM(pointOf(byKind(features, 'start')[0]), shape[0]!)).toBeLessThan(0.12);
    expect(haversineM(pointOf(byKind(features, 'finish')[0]), shape[2]!)).toBeLessThan(0.12);
    // Loops that turned out empty add nothing either.
    const again = selectedData(runOf('there', [shape]), loopsOf('there', []));
    expect(kinds(again.features).sort()).toEqual(['finish', 'route', 'start']);
  });

  it('puts start and finish on the two ends of the whole run, not of one stretch of it', () => {
    const first = place(NYC, [pt(0, 0), pt(100, 0)]);
    const middle = place(NYC, [pt(150, 0), pt(250, 0), pt(250, 100)]);
    const last = place(NYC, [pt(250, 150), pt(250, 300)]);
    const lonely = place(NYC, [pt(-500, -500)]);
    // Single stray samples before and after must not move the markers off the drawn line.
    const { features } = selectedData(
      runOf('paused', [lonely, first, middle, last, lonely]),
      undefined,
    );
    const route = byKind(features, 'route')[0]!;
    const drawn = positions(route);
    expect(route.geometry.type).toBe('MultiLineString');
    expect(pointOf(byKind(features, 'start')[0])).toEqual(drawn[0]);
    expect(pointOf(byKind(features, 'finish')[0])).toEqual(drawn[drawn.length - 1]);
    expect(haversineM(pointOf(byKind(features, 'start')[0]), first[0]!)).toBeLessThan(0.12);
    expect(haversineM(pointOf(byKind(features, 'finish')[0]), last[1]!)).toBeLessThan(0.12);
  });

  it('shows start and finish as two markers even when the run ends where it began', () => {
    const ring = place(NYC, rectXY(0, 0, 300, 300));
    const { features } = selectedData(runOf('lap', [ring]), loopsOf('lap', [[ring]]));
    expect(byKind(features, 'start')).toHaveLength(1);
    expect(byKind(features, 'finish')).toHaveLength(1);
    expect(
      haversineM(pointOf(byKind(features, 'start')[0]), pointOf(byKind(features, 'finish')[0])),
    ).toBeLessThan(0.01);
  });

  it('adds the loops, and the closing line only when one was drawn', () => {
    const ring = place(NYC, rectXY(0, 0, 300, 300));
    const run = runOf('lap', [ring.slice(0, 4)]);
    const closed = selectedData(run, loopsOf('lap', [[ring]]));
    expect(kinds(closed.features).sort()).toEqual(['finish', 'loops', 'route', 'start']);
    expect(byKind(closed.features, 'loops')[0]!.geometry).toEqual({
      type: 'MultiPolygon',
      coordinates: [[ring]],
    });

    const bridge: [LngLat, LngLat] = [ring[3]!, ring[0]!];
    const bridged = selectedData(run, loopsOf('lap', [[ring]], { bridge, endGapM: 300 }));
    expect(kinds(bridged.features).sort()).toEqual(['bridge', 'finish', 'loops', 'route', 'start']);
    expect(byKind(bridged.features, 'bridge')[0]!.geometry).toEqual({
      type: 'LineString',
      coordinates: bridge,
    });
  });

  it('draws the lines that join an end to ground covered at another time as closing lines', () => {
    const ring = place(NYC, rectXY(0, 0, 300, 300));
    const run = runOf('lap', [ring]);
    const finish = {
      end: 'finish' as const,
      line: [ring[2]!, ring[1]!] as [LngLat, LngLat],
      lengthM: 40,
    };
    const start = {
      end: 'start' as const,
      line: [ring[0]!, ring[3]!] as [LngLat, LngLat],
      lengthM: 30,
    };
    const one = selectedData(
      run,
      loopsOf('lap', [[ring]], { joins: [finish], unjoined: 'passed' }),
    );
    expect(kinds(one.features).sort()).toEqual(['bridge', 'finish', 'loops', 'route', 'start']);
    expect(byKind(one.features, 'bridge')).toHaveLength(1);
    expect(byKind(one.features, 'bridge')[0]!.geometry).toEqual({
      type: 'MultiLineString',
      coordinates: [finish.line],
    });
    // Both ends joined: still one feature, with both lines.
    const two = selectedData(
      run,
      loopsOf('lap', [[ring]], { joins: [finish, start], unjoined: 'passed' }),
    );
    expect(byKind(two.features, 'bridge')).toHaveLength(1);
    expect(byKind(two.features, 'bridge')[0]!.geometry).toEqual({
      type: 'MultiLineString',
      coordinates: [finish.line, start.line],
    });
    // A run the map may not draw loops for shows no such line either.
    const off = selectedData(run, undefined);
    expect(kinds(off.features)).not.toContain('bridge');
  });

  it('draws the join of a real run that stopped short of its home street', () => {
    // Out and back along the home street, round the home block, stopping 45 m short.
    const run = imported('home', NYC, [
      pt(0, 0),
      pt(1000, 0),
      pt(1000, 5),
      pt(-100, 5),
      pt(-100, 95),
      pt(150, 95),
      pt(150, 45),
    ]);
    const loops = computeLoops(run, DEFAULT_LOOP_PARAMS);
    expect(loops.joins).toHaveLength(1);
    const { features } = selectedData(run, loops);
    const lines = byKind(features, 'bridge');
    expect(lines).toHaveLength(1);
    const [from, to] = positions(lines[0]!);
    const finish = pointOf(byKind(features, 'finish')[0]);
    // From the finish marker, some 40 m down to the street.
    expect(haversineM([from![0]!, from![1]!], finish)).toBeLessThan(1);
    const length = haversineM([from![0]!, from![1]!], [to![0]!, to![1]!]);
    expect(length).toBeGreaterThan(35);
    expect(length).toBeLessThan(48);
  });

  it('never repeats a kind, and every feature is well-formed GeoJSON', () => {
    const ring = place(NYC, rectXY(0, 0, 300, 300));
    const run = runOf('lap', [ring.slice(0, 3), ring.slice(2, 4)]);
    const { type, features } = selectedData(
      run,
      loopsOf('lap', [[ring], [ring]], { bridge: [ring[3]!, ring[0]!] }),
    );
    expect(type).toBe('FeatureCollection');
    expect(new Set(kinds(features)).size).toBe(features.length);
    for (const f of features) {
      expect(f.type).toBe('Feature');
      const all = positions(f);
      expect(all.length).toBeGreaterThan(0);
      for (const p of all) {
        expect(p).toHaveLength(2);
        expect(Number.isFinite(p[0]) && Number.isFinite(p[1])).toBe(true);
      }
      if (f.geometry.type === 'MultiLineString') {
        for (const l of f.geometry.coordinates) expect(l.length).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('does not let one selection leak into the next', () => {
    const ring = place(NYC, rectXY(0, 0, 300, 300));
    const lap = runOf('lap', [ring]);
    const first = selectedData(lap, loopsOf('lap', [[ring]], { bridge: [ring[3]!, ring[0]!] }));
    expect(first.features.length).toBe(5);
    // Selecting nothing afterwards is still nothing, and the shared empty collection stays empty.
    expect(selectedData(null, undefined).features).toEqual([]);
    expect(EMPTY.features).toEqual([]);
    // The same run without its loops shows no leftover loops or closing line.
    const second = selectedData(lap, undefined);
    expect(kinds(second.features).sort()).toEqual(['finish', 'route', 'start']);
    expect(first.features.length).toBe(5);
  });

  it.each([
    ['starting west of the line', 1],
    ['starting east of the line', -1],
  ])(
    'draws a horseshoe over the antimeridian %s, closed by hand, all in the same place',
    (_name, direction) => {
      // Up one side of the line, across it, and down the other: finish 300 m from the start on
      // the far side. Run through the real import and loop detection.
      const d = direction;
      const run = imported(
        'horseshoe',
        TAVEUNI,
        [pt(-150 * d, 0), pt(-150 * d, 300), pt(150 * d, 300), pt(150 * d, 0)],
        { forceClose: true },
      );
      const loops = computeLoops(run, DEFAULT_LOOP_PARAMS);
      expect(loops.polygons.length).toBe(1);
      expect(loops.bridge).not.toBeNull();

      const { features } = selectedData(run, loops);
      expect(kinds(features).sort()).toEqual(['bridge', 'finish', 'loops', 'route', 'start']);

      // Everything drawn is at the same 300 m of the globe. (The numbers may differ by a whole
      // turn between features, which the map draws in the same place; what must not happen is a
      // feature stretching from one side of the world to the other.)
      const reference = positions(byKind(features, 'route')[0]!)[0]![0]!;
      const offsets = (f: Feature) => positions(f).map((p) => wrap(p[0]! - reference));
      for (const f of features) {
        const raw = positions(f).map((p) => p[0]!);
        expect(Math.max(...raw) - Math.min(...raw), String(f.properties?.['kind'])).toBeLessThan(
          0.004,
        );
        for (const offset of offsets(f)) expect(Math.abs(offset)).toBeLessThan(0.004);
      }

      const start = pointOf(byKind(features, 'start')[0]);
      const finish = pointOf(byKind(features, 'finish')[0]);
      expect(haversineM(start, finish)).toBeGreaterThan(295);
      expect(haversineM(start, finish)).toBeLessThan(305);
      // The start is where the stored run starts (west or east of the line, as recorded).
      const expectedStart = place(TAVEUNI, [pt(-150 * d, 0)])[0]!;
      expect(wrap(start[0])).toBeCloseTo(wrap(expectedStart[0]), 5);

      // The dashed closing line joins the finish marker to the start marker.
      const bridge = positions(byKind(features, 'bridge')[0]!);
      expect(bridge).toHaveLength(2);
      expect(haversineM([bridge[0]![0]!, bridge[0]![1]!], finish)).toBeLessThan(1);
      expect(haversineM([bridge[1]![0]!, bridge[1]![1]!], start)).toBeLessThan(1);

      // The loop lies under the route.
      const loopOffsets = offsets(byKind(features, 'loops')[0]!);
      const routeOffsets = offsets(byKind(features, 'route')[0]!);
      expect(Math.min(...loopOffsets)).toBeGreaterThan(Math.min(...routeOffsets) - 0.0002);
      expect(Math.max(...loopOffsets)).toBeLessThan(Math.max(...routeOffsets) + 0.0002);
    },
  );
});

describe('territoryData', () => {
  const ring = place(NYC, rectXY(0, 0, 300, 300));
  const hole = place(NYC, rectXY(100, 100, 200, 200)).reverse();
  const island = place(NYC, rectXY(1000, 0, 1300, 300));
  const territory: Territory = {
    ...EMPTY_TERRITORY,
    polygons: [[ring, hole], [island]],
    areaM2: 170_000,
    regionCount: 2,
  };

  it('is an empty collection while there is no territory', () => {
    expect(territoryData(EMPTY_TERRITORY)).toEqual({ type: 'FeatureCollection', features: [] });
    expect(territoryData({ ...EMPTY_TERRITORY, contributions: [] }).features).toEqual([]);
  });

  it('is one shape holding every region, holes included', () => {
    const data = territoryData(territory);
    expect(data.type).toBe('FeatureCollection');
    expect(data.features).toHaveLength(1);
    expect(data.features[0]!.type).toBe('Feature');
    expect(data.features[0]!.geometry).toEqual({
      type: 'MultiPolygon',
      coordinates: [[ring, hole], [island]],
    });
  });

  it('follows the territory as it grows', () => {
    const before = territoryData(territory);
    const grown: Territory = { ...territory, polygons: [...territory.polygons, [ring]] };
    const after = territoryData(grown);
    expect(positions(after.features[0]!).length).toBeGreaterThan(
      positions(before.features[0]!).length,
    );
    // Asking for the earlier territory again still gives the earlier shape.
    expect(territoryData(territory)).toEqual(before);
    // And going back to nothing really is nothing.
    expect(territoryData({ ...territory, polygons: [] }).features).toEqual([]);
  });
});
