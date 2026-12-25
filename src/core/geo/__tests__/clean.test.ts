import { describe, expect, it, vi } from 'vitest';
import type { LngLat, RawSegment } from '../../types';
import { cleanTrack, guessSport } from '../clean';
import { haversineM, makeLocalProjection } from '../measure';
import { NYC, densify, jitter, place, rect, stopAndGo, type XY } from './helpers';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/** Build a raw segment from a metric shape, sampled once per `dt` seconds. */
function raw(pts: XY[], origin: LngLat = NYC, t0 = 1_700_000_000, dt = 1): RawSegment {
  const ll = place(pts, origin);
  return {
    lat: ll.map((p) => p[1]),
    lng: ll.map((p) => p[0]),
    time: ll.map((_, i) => t0 + i * dt),
  };
}

/** A raw segment with a time of its own for every point. */
function timed(pts: XY[], times: number[]): RawSegment {
  const ll = place(pts, NYC);
  return { lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]), time: times };
}

/** A raw segment without timestamps: a planned route, or the line Strava hands out. */
function untimed(pts: XY[]): RawSegment {
  const ll = place(pts, NYC);
  return { lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) };
}

/** Where a cleaned point lies on the sheet the test drew its shape on, metres from NYC. */
const sheet = makeLocalProjection(NYC);
const xy = (p: LngLat): XY => sheet.toXY(p);
const far = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** The first and last point of a cleaned track and the box around all of it, in sheet metres. */
function shape(out: ReturnType<typeof cleanTrack>) {
  const pts = out.segments.flat().map(xy);
  return {
    first: pts[0]!,
    last: pts[pts.length - 1]!,
    west: Math.min(...pts.map((p) => p[0])),
    east: Math.max(...pts.map((p) => p[0])),
    south: Math.min(...pts.map((p) => p[1])),
    north: Math.max(...pts.map((p) => p[1])),
  };
}

const T0 = 1_700_000_000;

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

  describe('a glitch close to the start or the finish', () => {
    // 4 km around a block at 3 m/s, one sample a second. The last leg runs south down the west
    // side to the start at (0, 0); the first leg runs east along the south side.
    const loop = () => densify(rect(1200, 800), 3);

    it('keeps the real last minute and a half when the position flies out and snaps back', () => {
      const pts = loop();
      const at = pts.length - 1 - 90;
      [80, 160, 240].forEach((off, k) => {
        pts[at + k] = [pts[at + k]![0] - off, pts[at + k]![1]];
      });
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      // The route still ends where the runner stopped, not out on the wrong fix...
      expect(far(s.last, [0, 0])).toBeLessThan(5);
      expect(far(s.first, [0, 0])).toBeLessThan(5);
      // ...and the wrong fix itself is gone.
      expect(s.west).toBeGreaterThan(-20);
      expect(out.distanceM).toBeGreaterThan(3950);
      expect(out.distanceM).toBeLessThan(4050);
    });

    it('keeps the real first minute and a half when the same happens just after the start', () => {
      const pts = loop();
      [80, 160, 240].forEach((off, k) => {
        pts[100 + k] = [pts[100 + k]![0], pts[100 + k]![1] - off];
      });
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(far(s.first, [0, 0])).toBeLessThan(5);
      expect(far(s.last, [0, 0])).toBeLessThan(5);
      expect(s.south).toBeGreaterThan(-20);
    });

    it('keeps them when the position jumps out and glides back instead', () => {
      const pts = loop();
      const at = pts.length - 1 - 80;
      [240, 160, 80].forEach((off, k) => {
        pts[at + k] = [pts[at + k]![0] - off, pts[at + k]![1]];
      });
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(far(s.last, [0, 0])).toBeLessThan(5);
      expect(s.west).toBeGreaterThan(-20);
    });

    it('drops a wrong fix on resuming after a break near home, not the run home after it', () => {
      const pts = loop();
      const cut = pts.length - 100;
      const before = timed(
        pts.slice(0, cut),
        pts.slice(0, cut).map((_, i) => T0 + i),
      );
      // Five minutes at the bakery; the watch wakes up 300 m off for five seconds, then finds
      // the runner again.
      const rest = pts.slice(cut).map((p, i): XY => (i < 5 ? [p[0] - 300, p[1]] : p));
      const after = timed(
        rest,
        rest.map((_, i) => T0 + cut + 300 + i),
      );
      const out = cleanTrack([before, after], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(far(s.last, [0, 0])).toBeLessThan(5);
      expect(s.west).toBeGreaterThan(-20);
      expect(out.distanceM).toBeLessThan(4050);
    });

    it('joins up a position corrected with a jump in the last minute', () => {
      // The watch draws straight on past the last corner for 45 s while the runner turns for
      // home, then snaps 191 m back to the truth 55 s before the finish.
      const pts = densify(rect(1200, 300), 3);
      const corner = pts.findIndex(([x, y]) => x === 0 && y === 300);
      for (let i = 1; i <= 45; i++) pts[corner + i] = [-3 * i, 300];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      expect(far(shape(out).last, [0, 0])).toBeLessThan(5);
      expect(far(shape(out).first, [0, 0])).toBeLessThan(5);
    });

    it('joins up a position that hung at the start and then jumped to the runner', () => {
      // No fix for the first 70 s: the watch shimmers around the front door, then jumps 210 m.
      const pts = loop();
      for (let i = 0; i < 70; i++) pts[i] = [Math.sin(i) * 1.5, Math.cos(i * 1.7) * 1.5];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(far(s.first, [0, 0])).toBeLessThan(5);
      expect(far(s.last, [0, 0])).toBeLessThan(5);
    });

    it('drops a wrong start that arrives in two steps', () => {
      // A stale position kilometres away, then a nearer guess, then the truth.
      const pts = loop();
      for (let i = 0; i < 5; i++) pts[i] = [3000 + i, 3000];
      for (let i = 5; i < 10; i++) pts[i] = [500 + i, 400];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(far(s.first, pts[10]!)).toBeLessThan(5);
      expect(s.east).toBeLessThan(1210);
      expect(s.north).toBeLessThan(810);
    });

    it('does not take two samples of a wrong finish for the truth either', () => {
      // The last two samples land 300 m back up the route, where the runner was 100 s earlier.
      // Those 100 s are real.
      const pts = loop();
      const n = pts.length;
      pts[n - 2] = [0, 303];
      pts[n - 1] = [0, 300];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.distanceM).toBeGreaterThan(3950);
      // The route still reaches the corner by the start.
      expect(shape(out).south).toBeLessThan(10);
    });

    it('keeps a true last few seconds that start where the runner was a moment before', () => {
      // 27 s before the finish the position shoots 450 m off over 15 s, then snaps back for the
      // last 12 s. Those are too few to outweigh the wandering and too far to be a correction,
      // but they begin 50 m from where the track last made sense, so they are no stray.
      const pts = loop();
      const n = pts.length;
      for (let k = 1; k <= 15; k++) {
        const i = n - 1 - 27 + k;
        pts[i] = [pts[i]![0] - 30 * k, pts[i]![1]];
      }
      const out = cleanTrack([raw(pts)], 'full', 'run');
      const s = shape(out);
      expect(far(s.last, [0, 0])).toBeLessThan(5);
      expect(far(s.first, [0, 0])).toBeLessThan(5);
    });

    it('does not take two samples of a wrong start for the truth and the route for a stray', () => {
      // Two samples 300 m off at the start, at a spot the route passes two minutes later. The
      // two samples are the stray, not the two minutes.
      const pts = loop();
      pts[0] = [300, 0];
      pts[1] = [303, 0];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      expect(out.distanceM).toBeGreaterThan(3950);
      expect(far(shape(out).last, [0, 0])).toBeLessThan(5);
    });
  });

  describe('a wrong position at the very start or end', () => {
    // The same block, 4 km at 3 m/s, but the runner stops 80 m short of where they set off: near
    // enough for the loop to count, as long as neither end of the route is moved.
    const SHORT = 80;
    const lap = () =>
      densify(
        [
          [0, 0],
          [1200, 0],
          [1200, 800],
          [0, 800],
          [0, SHORT],
        ],
        3,
      );
    /** A position that sits at one place for `seconds`, shimmering a little. */
    const sitting = (at: XY, seconds: number): XY[] =>
      Array.from({ length: seconds }, (_, i): XY => [at[0] + (i % 3), at[1] + ((i * 7) % 4)]);
    const clean = (pts: XY[]) => cleanTrack([raw(pts)], 'full', 'run');
    /** The route is the lap and nothing else: both ends where the runner was, no excursion. */
    const expectTheLap = (out: ReturnType<typeof cleanTrack>, label: string) => {
      expect(out.segments.length, label).toBe(1);
      const s = shape(out);
      expect(far(s.first, [0, 0]), label).toBeLessThan(6);
      expect(far(s.last, [0, SHORT]), label).toBeLessThan(6);
      expect(s.west, label).toBeGreaterThan(-20);
      expect(s.south, label).toBeGreaterThan(-20);
      expect(s.east, label).toBeLessThan(1220);
      expect(out.distanceM, label).toBeGreaterThan(3850);
      expect(out.distanceM, label).toBeLessThan(3950);
    };

    it('drops a position that sat somewhere else while the runner stood at the start', () => {
      // 300 m away for a few seconds, then it jumps to the runner. Near enough and soon enough
      // to pass for the receiver correcting itself, but nobody covers 300 m in eight seconds.
      for (const seconds of [3, 8, 20]) {
        const out = clean([...sitting([-212, -212], seconds), ...lap()]);
        expectTheLap(out, `${seconds} s`);
      }
    });

    it('drops a position that jumped away after the runner had stopped', () => {
      // Going indoors with the watch still running: five seconds at the door, then the position
      // is 300 m off for the last eight, or 250 m into the block for the last fifteen.
      const door = sitting([0, SHORT], 5);
      expectTheLap(clean([...lap(), ...door, ...sitting([-212, SHORT - 212], 8)]), 'outside');
      expectTheLap(clean([...lap(), ...door, ...sitting([250, SHORT], 15)]), 'inside');
    });

    it('does not believe such a position because the route passes the place', () => {
      // At the start it sits 300 m along the first street for half a minute; the runner gets
      // there a minute and a half later. At the end it jumps 250 m back up the last street, where
      // the runner was a minute and a half before. Running past a place is not standing on it.
      expectTheLap(clean([...sitting([300, 0], 30), ...lap()]), 'ahead of the start');
      expectTheLap(clean([...lap(), ...sitting([0, SHORT + 250], 30)]), 'back up the route');
      // The same for one that sits nearer and longer than the stretch of route it would replace.
      expectTheLap(clean([...lap(), ...sitting([0, SHORT + 140], 45)]), 'just up the route');
      expectTheLap(clean([...sitting([150, 0], 60), ...lap()]), 'just ahead of the start');
    });

    it('does not believe one the runner could have come from, when the run does not end there', () => {
      // 150 m from the start for 40 s: a runner covers that, so it could be the front door with
      // the position hanging there. But this run comes home to the other place.
      expectTheLap(clean([...sitting([0, -150], 40), ...lap()]), 'start');
      // And a last position 140 m further from the start than the place the runner stopped.
      const out = clean([...lap(), ...sitting([0, SHORT], 5), ...sitting([-140, SHORT], 45)]);
      expectTheLap(out, 'end');
    });

    it('still joins up a start that hung where the run comes home to', () => {
      // As above ("hung at the start"), with the runner stopping 80 m short of the door.
      const pts = lap();
      for (let i = 0; i < 70; i++) pts[i] = [Math.sin(i) * 1.5, Math.cos(i * 1.7) * 1.5];
      const out = clean(pts);
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(far(s.first, [0, 0])).toBeLessThan(5);
      expect(far(s.last, [0, SHORT])).toBeLessThan(5);
    });

    it('still joins up a last minute that the position snapped back to', () => {
      // As above ("corrected with a jump in the last minute"), stopping 80 m short: the watch
      // draws on past the last corner for 30 s, then finds the runner 40 s before they stop.
      const pts = densify(
        [
          [0, 0],
          [1200, 0],
          [1200, 300],
          [0, 300],
          [0, SHORT],
        ],
        3,
      );
      const corner = pts.findIndex(([x, y]) => x === 0 && y === 300);
      for (let i = 1; i <= 30; i++) pts[corner + i] = [-3 * i, 300];
      const out = clean(pts);
      expect(out.segments.length).toBe(1);
      expect(far(shape(out).last, [0, SHORT])).toBeLessThan(5);
      expect(far(shape(out).first, [0, 0])).toBeLessThan(5);
    });

    it('keeps a true last few seconds after the watch drew on past the corner for longer', () => {
      // The watch draws on past the last corner for 55 s and finds the runner 18 s before they
      // stop, 80 m short of the start. Then the same for 70 s, half a minute before a runner
      // who comes all the way home stops. The seconds after the jump are fewer than the ones the
      // watch was lost for, but they are somebody running for home, and a wrong fix does not.
      for (const [drift, stop] of [
        [55, SHORT],
        [70, 0],
      ] as const) {
        const pts = densify(
          [
            [0, 0],
            [1200, 0],
            [1200, 300],
            [0, 300],
            [0, stop],
          ],
          3,
        );
        const corner = pts.findIndex(([x, y]) => x === 0 && y === 300);
        for (let i = 1; i <= drift; i++) pts[corner + i] = [-3 * i, 300];
        const out = clean(pts);
        expect(out.segments.length, `${drift} s`).toBe(1);
        expect(far(shape(out).last, [0, stop]), `${drift} s`).toBeLessThan(5);
        expect(far(shape(out).first, [0, 0]), `${drift} s`).toBeLessThan(5);
      }
    });

    it('does not take a wrong last position for a runner because it moved', () => {
      // After the runner has stopped the position jumps 130 m off and slides 60 m towards the
      // start in half a minute, at two thirds of the pace of the run. Running home is faster.
      const door = sitting([0, SHORT], 5);
      const slide = Array.from({ length: 30 }, (_, i): XY => [-125 + 1.9 * i, 40 - 0.61 * i]);
      expectTheLap(clean([...lap(), ...door, ...slide]), 'slides');
      // Or it sits there for ten seconds and then 76 m nearer the start for another ten: as far
      // as a runner gets in that time, but not by running.
      const twoPlaces = [...sitting([-130, 60], 10), ...sitting([-60, 30], 10)];
      expectTheLap(clean([...lap(), ...door, ...twoPlaces]), 'two places');
      // Or there are two samples of it five seconds and 22 m apart: a runner's speed, but two
      // places show nothing of the way between them.
      const before = [...lap(), ...door];
      const sparse = timed(
        [...before, [-80, -49], [-60, -40]],
        [...before.map((_, i) => T0 + i), T0 + before.length, T0 + before.length + 5],
      );
      expectTheLap(cleanTrack([sparse], 'full', 'run'), 'two samples');
    });

    it('keeps a true last stretch when the runner stands there before stopping the watch', () => {
      // As above, but the runner does what runners do: arrives, stands for 6, 12 or 20 s and
      // only then stops the watch, or walks the last 15 m. The standing and the walking are part
      // of the piece after the jump and are not what it is judged by.
      const ending = (drift: number, stop: number, last: XY[]) => {
        const pts = densify(
          [
            [0, 0],
            [1200, 0],
            [1200, 300],
            [0, 300],
            [0, stop],
          ],
          3,
        );
        const corner = pts.findIndex(([x, y]) => x === 0 && y === 300);
        for (let i = 1; i <= drift; i++) pts[corner + i] = [-3 * i, 300];
        return [...pts, ...last];
      };
      const walk = densify(
        [
          [0, SHORT + 15],
          [0, SHORT],
        ],
        1.2,
      ).slice(1);
      const cases: [label: string, pts: XY[]][] = [
        ['stands 6 s', ending(55, SHORT, sitting([0, SHORT], 6))],
        ['stands 12 s', ending(55, SHORT, sitting([0, SHORT], 12))],
        ['stands 20 s', ending(55, SHORT, sitting([0, SHORT], 20))],
        ['walks 15 m', ending(55, SHORT + 15, walk)],
      ];
      for (const [label, pts] of cases) {
        const out = clean(pts);
        expect(out.segments.length, label).toBe(1);
        expect(far(shape(out).last, [0, SHORT]), label).toBeLessThan(6);
        expect(far(shape(out).first, [0, 0]), label).toBeLessThan(5);
      }
    });

    it('does not take a position that is out by the same distance all along for the runner', () => {
      // Three sides of a block, 454 by 392 m, and the run ends where the fourth would begin.
      // For the last 20 s the position is 276 m out, towards the start. It moves as the runner
      // does, so it looks like somebody running on, and it would end the route 180 m from where
      // it began: near enough to claim the block. But it carries on the way the track was heading
      // before the jump, and a watch that had drawn on past a corner would not find the runner
      // going that way.
      const sides = densify(
        [
          [0, 0],
          [0, 392],
          [454, 392],
          [454, 0],
        ],
        3,
      );
      const out = (pts: XY[], from: number, by: XY): XY[] =>
        pts.map(([x, y], i): XY => (i >= from ? [x + by[0], y + by[1]] : [x, y]));
      const wrong = sides.length - 20;
      const threeSides = clean(out(sides, wrong, [-274, -34]));
      expect(threeSides.segments.length).toBe(1);
      expect(far(shape(threeSides).last, sides[wrong - 1]!)).toBeLessThan(6);
      expect(shape(threeSides).west).toBeGreaterThan(-20);
      // The same after a lap that runs on past its start for 270 m and ends out there: the last
      // 8 s are 200 m out, back towards the lap.
      const on = densify(
        [
          [0, 0],
          [400, 0],
          [400, 290],
          [0, 290],
          [-270, 290],
        ],
        3,
      );
      const late = on.length - 8;
      const ranOn = clean(out(on, late, [128, -153]));
      expect(ranOn.segments.length).toBe(1);
      expect(far(shape(ranOn).last, on[late - 1]!)).toBeLessThan(6);
      expect(shape(ranOn).west).toBeLessThan(-240);
      // And when the runner turns a corner 10 s after the position went out, and runs on for
      // half a minute: from first to last the wrong piece then heads another way than the track
      // did, but it set off the same way.
      const turns = densify(
        [
          [0, 0],
          [0, 900],
          [600, 900],
          [600, 810],
        ],
        3,
      );
      const early = turns.length - 40;
      const turned = clean(out(turns, early, [-330, -150]));
      expect(turned.segments.length).toBe(1);
      expect(far(shape(turned).last, turns[early - 1]!)).toBeLessThan(6);
    });

    it('does not join a second wrong position to the first', () => {
      // A lap of 1.7 km at 4 m/s that comes all the way home. Then the position sits 300 m off
      // for 39 s, jumps 200 m and moves towards the start at the runner's pace for 27 s. Neither
      // is where the runner was. Joined to each other they would last too long to be thrown
      // away as a wrong position at the end, and stay as a second piece of route.
      const block = densify(rect(450, 400), 4);
      const door = sitting([0, 0], 5);
      const home = (from: XY, seconds: number): XY[] => {
        const d = Math.hypot(from[0], from[1]);
        return Array.from({ length: seconds }, (_, i): XY => [
          from[0] * (1 - (4 * i) / d),
          from[1] * (1 - (4 * i) / d),
        ]);
      };
      const theBlock = (out: ReturnType<typeof cleanTrack>, label: string) => {
        expect(out.segments.length, label).toBe(1);
        expect(far(shape(out).last, [0, 0]), label).toBeLessThan(6);
        expect(shape(out).west, label).toBeGreaterThan(-20);
        expect(out.distanceM, label).toBeGreaterThan(1680);
        expect(out.distanceM, label).toBeLessThan(1720);
      };
      const sat = [...sitting([-300, 0], 39), ...home([-330, -200], 27)];
      theBlock(clean([...block, ...door, ...sat]), 'sat, then ran');
      // The same when the first of them moved at the runner's pace as well, away from the start
      // for 35 s, and the second lasts 12 s: a piece that is in doubt itself is no place for the
      // watch to have drawn on from.
      const away = Array.from({ length: 35 }, (_, i): XY => [-350 - 4 * i, -250]);
      theBlock(clean([...block, ...door, ...away, ...home([-270, -250], 12)]), 'ran, then ran');
    });

    it('takes a runner for found again only after a track that was drawing on', () => {
      // The run ends 80 m short of the start and the runner strolls on for 20 s, 24 m up the
      // street. Then the position jumps 130 m and makes for the start at the pace of the run for
      // 15 s. A watch that draws on past a corner does so at the runner's pace, not at a stroll:
      // there is nothing here that it was lost for, and the route ends where the stroll did.
      const stroll = Array.from({ length: 20 }, (_, i): XY => [0, SHORT + 1.2 * (i + 1)]);
      const run = Array.from({ length: 15 }, (_, i): XY => [-100 + 2.94 * i, 20 - 0.59 * i]);
      const out = clean([...lap(), ...stroll, ...run]);
      expect(out.segments.length).toBe(1);
      expect(far(shape(out).last, [0, SHORT + 24])).toBeLessThan(6);
    });
  });

  describe('a receiver that stops moving', () => {
    const loop = () => densify(rect(1200, 800), 3);

    it('drops a wrong fix that sat on one spot, however long it sat there', () => {
      // For 200 s the fix sits 350 m south of the route (shimmering a little) while the runner
      // goes round the first corner. Nobody stands still by teleport.
      const pts = loop();
      for (let i = 300; i < 500; i++) pts[i] = [600 + Math.sin(i) * 2, -350 + Math.cos(i) * 2];
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      const s = shape(out);
      expect(s.south).toBeGreaterThan(-20);
      // The 600 m run meanwhile are drawn as the straight line across the corner.
      expect(out.distanceM).toBeGreaterThan(3750);
      expect(out.distanceM).toBeLessThan(3900);
    });

    it('judges the jump after a frozen position from the moment it froze', () => {
      // The position repeats for 150 s (no signal) and turns up 450 m further on: three metres
      // a second all along, not 450 m in one second.
      const pts = loop();
      for (let i = 101; i <= 250; i++) pts[i] = pts[100]!;
      const out = cleanTrack([raw(pts)], 'full', 'run');
      expect(out.segments.length).toBe(1);
      expect(out.distanceM).toBeGreaterThan(3950);
      expect(out.distanceM).toBeLessThan(4050);
      // A position that froze and then turns up further than anyone ran in that time is still a
      // jump.
      const jumped = loop();
      for (let i = 101; i <= 110; i++) jumped[i] = jumped[100]!;
      const tail = jumped.slice(0, 111).concat(jumped.slice(400));
      expect(cleanTrack([raw(tail)], 'full', 'run').segments.length).toBe(2);
    });
  });

  describe('lifts and drives', () => {
    const leg = (from: XY, to: XY, t0: number, speed = 3) => {
      const pts = densify([from, to], speed);
      return timed(
        pts,
        pts.map((_, i) => t0 + i),
      );
    };

    it('splits at a pause covered well above the pace of the rest of the run', () => {
      // Run 2 km east, pause, tram 3 km north taking 545 s with the wait (5.5 m/s as the crow
      // flies: slower than a sprint, far faster than this runner), run home.
      const out2 = leg([0, 0], [2000, 0], T0);
      const end = T0 + 667;
      const tram = cleanTrack([out2, leg([2000, 3000], [0, 0], end + 545)], 'full', 'run');
      expect(tram.segments.length).toBe(2);
      // The same 3 km in a quarter of an hour is what the runner does anyway (a dead battery).
      const ran = cleanTrack([out2, leg([2000, 3000], [0, 0], end + 900)], 'full', 'run');
      expect(ran.segments.length).toBe(1);
      // A rider covers it without anyone's help.
      expect(
        cleanTrack([out2, leg([2000, 3000], [0, 0], end + 545)], 'full', 'ride').segments.length,
      ).toBe(1);
    });

    it('does not let a slow start or a wait at the lights lower the pace it compares with', () => {
      // A runner at 3.2 m/s who stood at a crossing for five minutes with the watch running
      // (0.2 m/s of shimmer), then paused and ran 1.5 km a little faster before resuming.
      // Against 3.2 m/s that is nothing; against an average dragged down by the wait it would
      // look like a lift.
      const first = leg([0, 0], [960, 0], T0, 3.2);
      const wait = Array.from({ length: 300 }, (_, i): XY => [960 + Math.sin(i) * 0.2, 0]);
      const waiting = timed(
        wait,
        wait.map((_, i) => T0 + 301 + i),
      );
      const resumed = leg([960, 1500], [0, 1500], T0 + 601 + 440, 3.2);
      const out = cleanTrack([first, waiting, resumed], 'full', 'run');
      expect(out.segments.length).toBe(1);
      expect(out.avgSpeedMps).toBeGreaterThan(3);
    });

    it('splits a kilometre covered in under two minutes of pause', () => {
      const a = leg([0, 0], [600, 0], T0);
      // 1,200 m in 110 s is 11 m/s: a sprint explains ten seconds of that, not two minutes.
      const b = leg([1800, 0], [2400, 0], T0 + 200 + 110);
      expect(cleanTrack([a, b], 'full', 'run').segments.length).toBe(2);
      expect(cleanTrack([a, b], 'full', 'ride').segments.length).toBe(1);
    });

    /** A 2 km loop on foot, then a 4 x 5 km circuit by car with the watch still running. */
    const runThenDrive = (carSpeed: number) => {
      const foot = densify(rect(600, 400), 3);
      const car = densify(rect(4000, 5000), carSpeed).map(([x, y]): XY => [-x, -y]);
      return raw(foot.concat(car.slice(1)));
    };

    it('cuts out a stretch that was driven with the watch running, when the sport is on foot', () => {
      for (const carSpeed of [8, 15, 30]) {
        const out = cleanTrack([runThenDrive(carSpeed)], 'full', 'run');
        const s = shape(out);
        expect(out.segments.length, `${carSpeed} m/s`).toBe(1);
        // What is left is the loop that was run: nothing of the 18 km circuit.
        expect(out.distanceM, `${carSpeed} m/s`).toBeGreaterThan(1850);
        expect(out.distanceM, `${carSpeed} m/s`).toBeLessThan(2010);
        expect(s.west, `${carSpeed} m/s`).toBeGreaterThan(-20);
        expect(s.south, `${carSpeed} m/s`).toBeGreaterThan(-20);
        expect(out.peakSpeedMps, `${carSpeed} m/s`).toBeGreaterThan(carSpeed * 0.9);
      }
    });

    it('leaves the same recording whole when it is a ride', () => {
      const out = cleanTrack([runThenDrive(15)], 'full', 'ride');
      expect(out.segments.length).toBe(1);
      expect(out.distanceM).toBeGreaterThan(19_900);
    });

    it('keeps the running on both sides of a drive as two pieces', () => {
      const there = densify(
        [
          [0, 0],
          [900, 0],
        ],
        3,
      );
      const drive = densify(
        [
          [900, 0],
          [900, 3000],
        ],
        14,
      );
      const back = densify(
        [
          [900, 3000],
          [0, 3000],
        ],
        3,
      );
      const out = cleanTrack(
        [raw(there.concat(drive.slice(1), back.slice(1)))],
        'full',
        'trail-run',
      );
      expect(out.segments.length).toBe(2);
      // No line is left between the two: nothing of the drive is in the distance.
      expect(out.distanceM).toBeLessThan(1810);
      expect(out.distanceM).toBeGreaterThan(1600);
    });

    it('never takes a sprint, a downhill or one jump of the receiver for a drive', () => {
      // Ten seconds at 9.5 m/s in an otherwise steady run.
      const pts: XY[] = [];
      let x = 0;
      for (let i = 0; i < 600; i++) {
        x += i >= 300 && i < 310 ? 9.5 : 3.5;
        pts.push([x, 0]);
      }
      const sprint = cleanTrack([raw(pts)], 'full', 'run');
      expect(sprint.segments.length).toBe(1);
      expect(sprint.distanceM).toBeGreaterThan(2150);
      // A minute at 6 m/s (a 2:47 kilometre, downhill) is still running.
      const fast = cleanTrack([raw(densify(rect(900, 600), 6))], 'full', 'run');
      expect(fast.segments.length).toBe(1);
      expect(fast.distanceM).toBeGreaterThan(2950);
    });
  });

  describe('speed', () => {
    it('measures speed on the go: not across pauses, not while standing at the lights', () => {
      // 2.4 m/s for five minutes, three minutes standing with the watch running, a paused gap
      // of ten minutes, then five more minutes of the same jog.
      const jog = (x0: number): XY[] =>
        densify(
          [
            [x0, 0],
            [x0 + 720, 0],
          ],
          2.4,
        );
      const a = jog(0);
      const standing = Array.from({ length: 180 }, (_, i): XY => [720 + Math.sin(i) * 0.15, 0]);
      const b = jog(720);
      const pts = a.concat(standing, b);
      const times: number[] = [];
      pts.forEach((_, i) => times.push(T0 + i + (i >= a.length + standing.length ? 600 : 0)));
      const out = cleanTrack([timed(pts, times)], 'full');
      expect(out.avgSpeedMps).toBeGreaterThan(2.3);
      expect(out.avgSpeedMps).toBeLessThan(2.5);
      // Averaged over the whole clock this would be a walk.
      expect(guessSport(out.avgSpeedMps, out.durationS, out.peakSpeedMps)).toBe('run');
    });

    it('reports the fastest minute, as the crow flies', () => {
      const steady = cleanTrack([raw(densify(rect(1200, 800), 3))], 'full', 'run');
      expect(steady.peakSpeedMps).toBeGreaterThan(2.8);
      expect(steady.peakSpeedMps).toBeLessThan(3.1);
      // One wrong fix does not make a fast minute.
      const pts = densify(rect(1200, 800), 3);
      pts[200] = [pts[200]![0], pts[200]![1] - 110];
      const glitch = cleanTrack([raw(pts)], 'full', 'run');
      expect(glitch.peakSpeedMps).toBeLessThan(3.6);
      // Nothing to report without timestamps.
      expect(cleanTrack([untimed(densify(rect(1200, 800), 3))], 'full').peakSpeedMps).toBeNull();
    });
  });

  describe('lines without timestamps', () => {
    // Run 2 km east, pause, get a lift north, run home: the line a synced run arrives as.
    const withLift = (liftM: number): XY[] =>
      densify(
        [
          [0, 0],
          [2000, 0],
        ],
        100,
      ).concat(
        densify(
          [
            [2000, liftM],
            [0, 0],
          ],
          100,
        ),
      );
    const lengthOf = (pts: XY[]) =>
      pts.reduce((sum, p, i) => sum + (i ? far(p, pts[i - 1]!) : 0), 0);

    it('splits at a hop the reported distance does not account for', () => {
      for (const liftM of [3000, 6000, 12_000, 19_000]) {
        const pts = withLift(liftM);
        const reportedDistanceM = lengthOf(pts) - liftM;
        const out = cleanTrack([untimed(pts)], 'summary', 'run', { reportedDistanceM });
        expect(out.segments.length, `${liftM} m`).toBe(2);
        expect(out.distanceM, `${liftM} m`).toBeGreaterThan(reportedDistanceM - 50);
        expect(out.distanceM, `${liftM} m`).toBeLessThan(reportedDistanceM + 50);
      }
    });

    it('keeps a long straight the reported distance does account for', () => {
      // The same line, but the source says all of it was covered: a causeway with no point on it.
      const pts = withLift(6000);
      const out = cleanTrack([untimed(pts)], 'summary', 'run', {
        reportedDistanceM: lengthOf(pts) + 40,
      });
      expect(out.segments.length).toBe(1);
      // A watch that measures a little short does not turn a straight into a lift either.
      const short = cleanTrack([untimed(pts)], 'summary', 'run', {
        reportedDistanceM: lengthOf(pts) * 0.97,
      });
      expect(short.segments.length).toBe(1);
    });

    it('finds two lifts in one line', () => {
      const pts: XY[] = densify(
        [
          [0, 0],
          [1500, 0],
        ],
        100,
      ).concat(
        densify(
          [
            [1500, 4000],
            [0, 4000],
          ],
          100,
        ),
        densify(
          [
            [0, 1000],
            [0, 0],
          ],
          100,
        ),
      );
      const reportedDistanceM = lengthOf(pts) - 4000 - 3000;
      const out = cleanTrack([untimed(pts)], 'summary', 'run', { reportedDistanceM });
      expect(out.segments.length).toBe(3);
    });

    it('judges a line by its own grain when no distance is reported', () => {
      // Points every 100 m and then one hop of 6 km: a gap nobody recorded.
      expect(cleanTrack([untimed(withLift(6000))], 'summary', 'run').segments.length).toBe(2);
      expect(cleanTrack([untimed(withLift(3000))], 'full').segments.length).toBe(2);
      // A drawn route of a few corner points has hops of kilometres throughout, and stays whole.
      expect(cleanTrack([untimed(rect(6000, 4000))], 'full').segments.length).toBe(1);
    });

    it('drops a single point kilometres off the line', () => {
      const pts = densify(rect(1200, 800), 50);
      pts[30] = [pts[30]![0] + 3000, pts[30]![1] - 4000];
      const out = cleanTrack([untimed(pts)], 'full');
      expect(out.segments.length).toBe(1);
      expect(out.distanceM).toBeGreaterThan(3900);
      expect(out.distanceM).toBeLessThan(4100);
      expect(shape(out).south).toBeGreaterThan(-20);
    });

    it('reads timestamps that never advance as no timestamps at all', () => {
      // Some planners stamp every point with the moment of export.
      const corners = timed(
        rect(600, 400),
        rect(600, 400).map(() => T0),
      );
      const out = cleanTrack([corners], 'full', 'run');
      expect(out.segments.length).toBe(1);
      expect(out.pointCount).toBe(5);
      expect(out.distanceM).toBeGreaterThan(1990);
      expect(out.durationS).toBeNull();
      expect(out.avgSpeedMps).toBeNull();
      // The stamp is still the best date there is for the file.
      expect(out.startTime).toBe(T0 * 1000);
      // Many points with one stamp are one line too, not thousands of teleports.
      const dense = densify(rect(600, 400), 3);
      const stamped = timed(
        dense,
        dense.map(() => T0),
      );
      const whole = cleanTrack([stamped], 'full', 'run');
      expect(whole.segments.length).toBe(1);
      expect(whole.distanceM).toBeGreaterThan(1990);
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

describe('how fast a recording went', () => {
  /** 10 km round a block. */
  const block = rect(3000, 2000);
  /** A 400 m track: two straights and two bends, one point a metre. */
  const lap = (): XY[] => {
    const R = 36.5;
    const L = 84.39;
    const pts: XY[] = [];
    for (let i = 0; i < 84; i++) pts.push([(L * i) / 84, 0]);
    for (let i = 0; i < 115; i++) {
      const a = -Math.PI / 2 + (Math.PI * i) / 115;
      pts.push([L + R * Math.cos(a), R + R * Math.sin(a)]);
    }
    for (let i = 0; i < 84; i++) pts.push([L - (L * i) / 84, 2 * R]);
    for (let i = 0; i < 115; i++) {
      const a = Math.PI / 2 + (Math.PI * i) / 115;
      pts.push([R * Math.cos(a), R + R * Math.sin(a)]);
    }
    return pts;
  };
  /** `laps` of the track at `mps`, one position a second. */
  const onTrack = (laps: number, mps: number): XY[] => {
    const round = lap();
    const out: XY[] = [];
    for (let m = 0; m < laps * round.length; m += mps)
      out.push(round[Math.floor(m) % round.length]!);
    return out;
  };
  const guess = (out: ReturnType<typeof cleanTrack>) =>
    guessSport(out.avgSpeedMps, out.durationS, out.peakSpeedMps, out.cruiseSpeedMps);

  it('reports the speed between the stops of a ride through town, which the average hides', () => {
    // 22 km/h whenever it goes, standing for half a minute every 600 m.
    const out = cleanTrack([raw(stopAndGo(block, 6.1, 600, 30))], 'full');
    expect(out.cruiseSpeedMps).toBeGreaterThan(5.95);
    expect(out.cruiseSpeedMps).toBeLessThan(6.15);
    // The average takes in the getting going again and the shimmer of the position at the stops.
    expect(out.avgSpeedMps).toBeLessThan(5.3);
    expect(guessSport(out.avgSpeedMps, out.durationS, out.peakSpeedMps)).toBe('run');
    expect(guess(out)).toBe('ride');
    // At 16 km/h between the stops nothing tells it from a runner who waits at crossings.
    expect(guess(cleanTrack([raw(stopAndGo(block, 4.4, 600, 30))], 'full'))).toBe('run');
  });

  it('reports a steady runner as going at their average', () => {
    // 10 km in 30:52 on the road, and on a track, where every bend counts in full.
    const road = cleanTrack([raw(densify(block, 5.4))], 'full');
    expect(road.cruiseSpeedMps).toBeCloseTo(5.4, 1);
    expect(road.cruiseSpeedMps).toBeLessThan(5.5);
    expect(guess(road)).toBe('run');
    const track = cleanTrack([raw(onTrack(25, 5.4))], 'full');
    expect(track.cruiseSpeedMps).toBeGreaterThan(5.2);
    expect(track.cruiseSpeedMps).toBeLessThan(5.5);
    expect(guess(track)).toBe('run');
    // A half marathon in 70 minutes, with the receiver wandering by a few metres.
    const half = cleanTrack([raw(jitter(densify(rect(6000, 4550), 5.02), 4))], 'full');
    expect(half.cruiseSpeedMps).toBeLessThan(5.2);
    expect(guess(half)).toBe('run');
  });

  it('has no such speed for a recording that stood for longer than it moved', () => {
    // Eight times 200 m in 25 s, with a minute and a half on the spot after each.
    const reps = stopAndGo(
      Array.from({ length: 9 }, (_, i): XY => [i % 2 ? 200 : 0, 0]),
      8,
      200,
      90,
      4,
    );
    const out = cleanTrack([raw(reps)], 'full');
    expect(out.cruiseSpeedMps).toBeNull();
    expect(guess(out)).toBe('run');
  });

  it('knows a speed that was kept up for longer than anyone runs it', () => {
    // 35 minutes at 6.7 m/s, 2:29 per kilometre.
    expect(cleanTrack([raw(densify(rect(4000, 3000), 6.7))], 'full', 'run').beyondRunning).toBe(
      true,
    );
    // The same speed between stops, for an hour.
    const town = cleanTrack([raw(stopAndGo(rect(6000, 5000), 6.7, 900, 20))], 'full', 'run');
    expect(town.beyondRunning).toBe(true);
    // What the fastest runners do: 10 km at 6.35 m/s, a half marathon at 6.1, a marathon at 5.8,
    // and twelve times 400 m in 57 s with a rest of a minute and a half.
    for (const [w, h, mps] of [
      [3000, 2000, 6.35],
      [6000, 4550, 6.1],
      [12000, 9100, 5.8],
    ] as const) {
      const run = cleanTrack([raw(jitter(densify(rect(w, h), mps), 4))], 'full', 'run');
      expect(run.beyondRunning, `${mps} m/s`).toBe(false);
    }
    const reps = stopAndGo(densify(rect(1500, 900), 400).slice(0, 13), 7, 400, 90, 4);
    expect(cleanTrack([raw(reps)], 'full', 'run').beyondRunning).toBe(false);
  });

  it('finds the run in a recording that goes on into a drive', () => {
    // Twenty minutes at 3 m/s, then home by car through town with the watch still on: 47 km/h
    // between lights 500 m apart, never for long enough to be cut out as driven.
    const run = densify(
      [
        [0, 0],
        [3600, 0],
      ],
      3,
    );
    const drive = stopAndGo(
      [
        [3600, 0],
        [3600, 9000],
      ],
      13,
      500,
      20,
      3,
    );
    const out = cleanTrack([raw([...run, ...drive])], 'full', 'run');
    expect(out.onFootS).toBeGreaterThan(19 * 60);
    expect(out.beyondRunning).toBe(true);
    // A ride is only that slow for as long as it takes to stop and to set off again.
    const ride = cleanTrack([raw(stopAndGo(block, 7, 800, 20))], 'full', 'run');
    expect(ride.onFootS).toBeLessThan(60);
    // With a position every half minute no speed can be read off ten seconds. A stretch that
    // could have been run counts as one; the drive after it, at 15 m/s, does not.
    const every30 = [...run, ...drive].filter((_, i) => i % 30 === 0);
    const sparse = cleanTrack([raw(every30, NYC, T0, 30)], 'full', 'ride');
    expect(sparse.onFootS).toBeGreaterThan(19 * 60);
    expect(sparse.onFootS).toBeLessThan(22 * 60);
    expect(sparse.cruiseSpeedMps).toBeNull();
    // A line without times has no speeds at all.
    const line = cleanTrack([untimed(densify(block, 20))], 'full', 'run');
    expect(line.onFootS).toBeNull();
    expect(line.cruiseSpeedMps).toBeNull();
    expect(line.beyondRunning).toBe(false);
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
  it('lets the fastest minute tell a ride from a fast runner', () => {
    const kmh = (v: number) => v / 3.6;
    // 10 km in 33 minutes: quick on average, never 30 km/h for a minute.
    expect(guessSport(10_000 / (33 * 60), 33 * 60, 5.6)).toBe('run');
    expect(guessSport(21_097 / (70 * 60), 70 * 60, 5.4)).toBe('run');
    // A town ride at 17 km/h that touched 34 km/h on a descent.
    expect(guessSport(kmh(17), 40 * 60, kmh(34))).toBe('ride');
    expect(guessSport(kmh(22), 15 * 60, kmh(36))).toBe('ride');
    // A jog with one fast minute is a jog with a lift in it, not a ride.
    expect(guessSport(kmh(11), 50 * 60, kmh(45))).toBe('run');
    expect(guessSport(1.4, 3600, 12)).toBe('walk');
  });

  it('holds a recording against the speed between its stops, where that is known', () => {
    const kmh = (v: number) => v / 3.6;
    // 22 km/h whenever it goes, 17 km/h on average with the stops: a ride through town.
    expect(guessSport(kmh(17), 50 * 60, kmh(22), kmh(22))).toBe('ride');
    expect(guessSport(kmh(17), 50 * 60, kmh(22))).toBe('run');
    // Under twenty minutes that could be a runner; at 25 km/h between the stops it could not.
    expect(guessSport(kmh(17), 15 * 60, kmh(22), kmh(22))).toBe('run');
    expect(guessSport(kmh(19), 12 * 60, kmh(25), kmh(25))).toBe('ride');
    // A steady runner goes at their average: 10 km in 30:52, a half marathon in 65 minutes.
    expect(guessSport(5.4, 30.9 * 60, 5.4, 5.4)).toBe('run');
    expect(guessSport(5.41, 65 * 60, 5.4, 5.41)).toBe('run');
    // A stroll is a stroll, whatever was done for a moment in between.
    expect(guessSport(1.4, 3600, 3, 1.5)).toBe('walk');
  });
});
