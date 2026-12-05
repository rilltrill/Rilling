import { describe, expect, it } from 'vitest';
import type { LngLat, RawSegment } from '../../types';
import { cleanTrack, guessSport } from '../clean';
import { haversineM } from '../measure';
import { NYC, densify, jitter, place, rect, type XY } from './helpers';

/** Build a raw segment from a metric shape, sampled once per `dt` seconds. */
function raw(pts: XY[], origin: LngLat = NYC, t0 = 1_700_000_000, dt = 1): RawSegment {
  const ll = place(pts, origin);
  return {
    lat: ll.map((p) => p[1]),
    lng: ll.map((p) => p[0]),
    time: ll.map((_, i) => t0 + i * dt),
  };
}

describe('cleanTrack', () => {
  it('keeps an ordinary run as one segment with the right distance and time', () => {
    // 3 m per second for 1.2 km
    const seg = raw(densify(rect(400, 200), 3));
    const out = cleanTrack([seg], 'full', 'run');
    expect(out.segments.length).toBe(1);
    expect(out.distanceM).toBeGreaterThan(1190);
    expect(out.distanceM).toBeLessThan(1210);
    expect(out.durationS).toBeCloseTo(400, 0);
    expect(out.avgSpeedMps).toBeCloseTo(3, 1);
    expect(out.startTime).toBe(1_700_000_000_000);
    expect(out.bbox).not.toBeNull();
  });

  it('simplifies straight lines for storage but keeps corners', () => {
    const out = cleanTrack([raw(densify(rect(400, 200), 3))], 'full', 'run');
    expect(out.pointCount).toBeLessThan(12);
    expect(out.pointCount).toBeGreaterThanOrEqual(5);
  });

  it('never moves the route by more than a couple of metres', () => {
    const shape = jitter(densify(rect(500, 300), 3), 3, 5);
    const seg = raw(shape);
    const out = cleanTrack([seg], 'full', 'run');
    const kept = out.segments[0]!;
    for (let i = 0; i < seg.lat.length; i += 7) {
      const p: LngLat = [seg.lng[i]!, seg.lat[i]!];
      let best = Infinity;
      for (let k = 1; k < kept.length; k++) {
        // distance to the kept polyline, approximated by its vertices and midpoints
        const a = kept[k - 1]!;
        const b = kept[k]!;
        for (let t = 0; t <= 1; t += 0.05) {
          best = Math.min(
            best,
            haversineM(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]),
          );
        }
      }
      expect(best).toBeLessThan(4);
    }
  });

  it('drops invalid coordinates, null island and non-numbers', () => {
    const seg = raw(densify(rect(200, 100), 3));
    seg.lat[5] = NaN;
    seg.lng[9] = 500;
    seg.lat[12] = 0;
    seg.lng[12] = 0;
    (seg.lat as unknown[])[20] = undefined;
    (seg.lng as unknown[])[21] = 'x';
    const out = cleanTrack([seg], 'full', 'run');
    expect(out.segments.length).toBe(1);
    for (const p of out.segments[0]!) {
      expect(Number.isFinite(p[0] + p[1])).toBe(true);
      expect(Math.abs(p[1])).toBeGreaterThan(1);
    }
  });

  it('removes a single-sample GPS spike without breaking the segment', () => {
    const seg = raw(densify(rect(400, 200), 3));
    seg.lat[50] = seg.lat[50]! + 0.02; // ~2.2 km away for one second
    const out = cleanTrack([seg], 'full', 'run');
    expect(out.segments.length).toBe(1);
    expect(out.distanceM).toBeLessThan(1250);
  });

  it('splits where the device teleports and stays there', () => {
    const a = densify(
      [
        [0, 0],
        [300, 0],
      ],
      3,
    );
    const b = densify(
      [
        [5000, 0],
        [5300, 0],
      ],
      3,
    );
    const out = cleanTrack([raw(a.concat(b))], 'full', 'run');
    expect(out.segments.length).toBe(2);
    expect(out.distanceM).toBeGreaterThan(590);
    expect(out.distanceM).toBeLessThan(610);
  });

  it('keeps a paused-and-walked gap connected when the implied speed is human', () => {
    const a = raw(
      densify(
        [
          [0, 0],
          [300, 0],
        ],
        3,
      ),
      NYC,
      1_700_000_000,
    );
    // resumes 200 m further on, five minutes later
    const b = raw(
      densify(
        [
          [500, 0],
          [800, 0],
        ],
        3,
      ),
      NYC,
      1_700_000_400,
    );
    const out = cleanTrack([a, b], 'full', 'run');
    expect(out.segments.length).toBe(1);
    // the pause is not counted as moving time
    expect(out.durationS).toBeLessThan(250);
  });

  it('splits a paused gap covered faster than any runner (a lift in a car)', () => {
    const a = raw(
      densify(
        [
          [0, 0],
          [300, 0],
        ],
        3,
      ),
      NYC,
      1_700_000_000,
    );
    const b = raw(
      densify(
        [
          [4300, 0],
          [4600, 0],
        ],
        3,
      ),
      NYC,
      // 4 km in about 200 s = 20 m/s: impossible on foot, ordinary on a bike
      1_700_000_300,
    );
    expect(cleanTrack([a, b], 'full', 'run').segments.length).toBe(2);
    // ...but a cyclist could have ridden it
    expect(cleanTrack([a, b], 'full', 'ride').segments.length).toBe(1);
  });

  it('drops a bad first fix', () => {
    const seg = raw(densify(rect(300, 200), 3));
    seg.lat[0] = seg.lat[0]! + 0.05;
    const out = cleanTrack([seg], 'full', 'run');
    expect(out.segments.length).toBe(1);
    expect(haversineM(out.segments[0]![0]!, [seg.lng[1]!, seg.lat[1]!])).toBeLessThan(5);
  });

  it('copes with timestamps that go backwards or repeat', () => {
    const seg = raw(densify(rect(300, 200), 3));
    seg.time![40] = seg.time![10]!;
    seg.time![41] = seg.time![41]!;
    expect(() => cleanTrack([seg], 'full', 'run')).not.toThrow();
    expect(cleanTrack([seg], 'full', 'run').segments.length).toBeGreaterThanOrEqual(1);
  });

  it('handles tracks without timestamps', () => {
    const seg = raw(densify(rect(300, 200), 3));
    delete seg.time;
    const out = cleanTrack([seg], 'full');
    expect(out.segments.length).toBe(1);
    expect(out.durationS).toBeNull();
    expect(out.startTime).toBeNull();
    expect(out.avgSpeedMps).toBeNull();
  });

  it('only splits untimed tracks on hops no route would contain', () => {
    const ll = place(
      [
        [0, 0],
        [900, 0],
        [900, 900],
        [9000, 900],
        [9100, 900],
      ],
      NYC,
    );
    const seg: RawSegment = { lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) };
    const out = cleanTrack([seg], 'summary');
    expect(out.segments.length).toBe(2);
    expect(out.segments[0]!.length).toBe(3);
  });

  it('leaves summary tracks unsimplified apart from exact repeats', () => {
    const ll = place(densify(rect(300, 200), 20), NYC);
    const seg: RawSegment = { lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) };
    seg.lat.splice(3, 0, seg.lat[3]!);
    seg.lng.splice(3, 0, seg.lng[3]!);
    const out = cleanTrack([seg], 'summary');
    expect(out.pointCount).toBe(ll.length);
  });

  it('returns nothing usable for empty or single-point input', () => {
    expect(cleanTrack([], 'full').segments).toEqual([]);
    expect(cleanTrack([{ lat: [40], lng: [-73] }], 'full').segments).toEqual([]);
    expect(cleanTrack([{ lat: [], lng: [] }], 'full').bbox).toBeNull();
    expect(cleanTrack([{ lat: [40, 41], lng: [-73] }], 'full').segments).toEqual([]);
  });

  it('collapses standing still into (almost) nothing', () => {
    const still: XY[] = Array.from({ length: 300 }, (_, i) => [
      Math.sin(i) * 0.7,
      Math.cos(i * 1.3) * 0.7,
    ]);
    const out = cleanTrack([raw(still)], 'full', 'run');
    expect(out.pointCount).toBeLessThanOrEqual(3);
  });

  it('handles very long tracks in chunks', () => {
    const corners: XY[] = [];
    for (let i = 0; i < 400; i++) corners.push([i * 150, i % 2 ? 150 : 0]);
    const seg = raw(densify(corners, 4));
    const out = cleanTrack([seg], 'full', 'ride');
    expect(out.segments.length).toBe(1);
    expect(out.pointCount).toBeGreaterThanOrEqual(400);
    expect(out.pointCount).toBeLessThan(900);
  });
});

describe('guessSport', () => {
  it('guesses from average speed', () => {
    expect(guessSport(1.3)).toBe('walk');
    expect(guessSport(3)).toBe('run');
    expect(guessSport(8)).toBe('ride');
    expect(guessSport(null)).toBe('run');
  });
});
