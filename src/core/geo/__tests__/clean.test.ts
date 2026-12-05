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

  describe('GPS glitches lasting several seconds', () => {
    /** Largest enclosed area of the cleaned track, by the shoelace formula on its one segment. */
    const span = (out: ReturnType<typeof cleanTrack>) => {
      const pts = out.segments.flat();
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [x, y] of pts) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
      return {
        widthM: haversineM([minX, minY], [maxX, minY]),
        heightM: haversineM([minX, minY], [minX, maxY]),
      };
    };

    it('drops a fix that sits far away for a while and then comes back', () => {
      for (const seconds of [2, 5, 8, 12, 30]) {
        const pts = densify(rect(400, 300), 3);
        for (let i = 0; i < seconds; i++) pts[60 + i] = [pts[60 + i]![0] + 5 * i, -300 + 3 * i];
        const out = cleanTrack([raw(pts)], 'full', 'run');
        expect(out.segments.length, `${seconds} s`).toBe(1);
        // The stray is gone: nothing reaches 300 m south of the loop any more.
        expect(span(out).heightM, `${seconds} s`).toBeLessThan(310);
        expect(out.distanceM, `${seconds} s`).toBeGreaterThan(1300);
        expect(out.distanceM, `${seconds} s`).toBeLessThan(1420);
      }
    });

    it('drops a bad start that lasts several seconds', () => {
      for (const seconds of [5, 9, 12, 20]) {
        const pts = densify(rect(400, 300), 3);
        for (let i = 0; i < seconds; i++) pts[i] = [pts[i]![0] - 400 + 2 * i, pts[i]![1] - 400 + i];
        const out = cleanTrack([raw(pts)], 'full', 'run');
        expect(out.segments.length, `${seconds} s`).toBe(1);
        expect(span(out).widthM, `${seconds} s`).toBeLessThan(410);
        // The route now starts where the runner really was.
        const first = out.segments[0]![0]!;
        const truth = place([pts[seconds]!], NYC)[0]!;
        expect(haversineM(first, truth), `${seconds} s`).toBeLessThan(5);
      }
    });

    it('drops a bad ending that lasts several seconds', () => {
      const pts = densify(rect(400, 300), 3);
      const n = pts.length;
      for (let i = 1; i <= 10; i++) pts[n - i] = [900 + i, 900];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      expect(span(out).widthM).toBeLessThan(410);
    });

    it('keeps the route in one piece when the position is corrected with a jump', () => {
      // Under a bridge the watch keeps drawing straight on for 45 s while the runner turns the
      // corner; then it snaps 190 m back to the truth in a single second.
      const pts = densify(rect(800, 600), 3);
      const corner = pts.findIndex(([x, y]) => x === 800 && y === 0);
      for (let i = 1; i <= 45; i++) pts[corner + i] = [800 + 3 * i, 0];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
    });

    it('still splits when the device moves kilometres in a second and stays there', () => {
      const a = densify(
        [
          [0, 0],
          [300, 0],
        ],
        3,
      );
      const b = densify(
        [
          [900, 0],
          [1500, 0],
        ],
        3,
      );
      // 600 m in one second, and both parts are long: neither is a stray, and it is too far to
      // call a correction.
      expect(cleanTrack([raw(a.concat(b))], 'full', 'run').segments.length).toBe(2);
    });
  });

  it('splits at a pause that was covered faster than anyone runs for minutes on end', () => {
    const leg = (x0: number, t0: number) =>
      raw(
        densify(
          [
            [x0, 0],
            [x0 + 300, 0],
          ],
          3,
        ),
        NYC,
        t0,
      );
    // 3 km further on after five minutes: 10 m/s as the crow flies. A sprinter manages that for
    // ten seconds, nobody for five minutes.
    const a = leg(0, 1_700_000_000);
    expect(cleanTrack([a, leg(3300, 1_700_000_400)], 'full', 'run').segments.length).toBe(2);
    // The same distance after twenty minutes could have been run (a tunnel, a dead battery).
    expect(cleanTrack([a, leg(3300, 1_700_001_300)], 'full', 'run').segments.length).toBe(1);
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

  it('keeps a simplified preview line whole, however long its straight stretches', () => {
    // A square with 2.6 km sides and no point along them: what a long straight road looks like
    // in the simplified line Strava provides.
    const ll = place(rect(2600, 2600), NYC);
    const seg: RawSegment = { lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) };
    const out = cleanTrack([seg], 'summary', 'run');
    expect(out.segments.length).toBe(1);
    expect(out.segments[0]!.length).toBe(5);
    expect(out.distanceM).toBeGreaterThan(10_300);

    // Only a hop that no road could explain still breaks the line.
    const far = place(
      [
        [0, 0],
        [900, 0],
        [900, 900],
        [60_000, 900],
        [60_100, 900],
      ],
      NYC,
    );
    const broken = cleanTrack(
      [{ lat: far.map((p) => p[1]), lng: far.map((p) => p[0]) }],
      'summary',
      'run',
    );
    expect(broken.segments.length).toBe(2);
    expect(broken.segments[0]!.length).toBe(3);
  });

  it('keeps an untimed file whole within a segment but not across a far-apart pair of segments', () => {
    const line = (pts: XY[]): RawSegment => {
      const ll = place(pts, NYC);
      return { lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) };
    };
    // A drawn route with a 3 km straight side.
    expect(cleanTrack([line(rect(3000, 800))], 'full').segments.length).toBe(1);
    // Two separate segments five kilometres apart are two routes.
    const two = cleanTrack(
      [
        line([
          [0, 0],
          [500, 0],
        ]),
        line([
          [5500, 0],
          [6000, 0],
        ]),
      ],
      'full',
    );
    expect(two.segments.length).toBe(2);
    // ...while a short break between segments is just a pause.
    const near = cleanTrack(
      [
        line([
          [0, 0],
          [500, 0],
        ]),
        line([
          [700, 0],
          [1200, 0],
        ]),
      ],
      'full',
    );
    expect(near.segments.length).toBe(1);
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

  it('takes a slow jog for a run and a stroll for a walk', () => {
    expect(guessSport(1000 / (9 * 60))).toBe('run'); // 9:00 per km
    expect(guessSport(1000 / (9.5 * 60))).toBe('run');
    expect(guessSport(1.5)).toBe('walk'); // 5.4 km/h
  });

  it('takes a pace nobody runs for long for a ride, but only when it lasted', () => {
    const kmh = (v: number) => v / 3.6;
    expect(guessSport(kmh(20), 45 * 60)).toBe('ride');
    expect(guessSport(kmh(22), 2 * 3600)).toBe('ride');
    // A fast 5 km, or a sprint session, is still running.
    expect(guessSport(kmh(20), 15 * 60)).toBe('run');
    expect(guessSport(kmh(20))).toBe('run');
    // A marathon in 2:40 is running, however long it lasts.
    expect(guessSport(kmh(15.8), 2.67 * 3600)).toBe('run');
    expect(guessSport(kmh(25), 60)).toBe('ride');
  });
});
