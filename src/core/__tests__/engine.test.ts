import { describe, expect, it } from 'vitest';
import {
  computeLoops,
  decodeTrack,
  hashString,
  ingestActivity,
  isSameRun,
  loopCacheKey,
  mergeDecision,
  toLite,
} from '../engine';
import { NYC, densify, place, rect, type XY } from '../geo/__tests__/helpers';
import type { Activity, LngLat, ParsedActivity, RawSegment } from '../types';
import { DEFAULT_LOOP_PARAMS } from '../types';

function raw(pts: XY[], origin: LngLat = NYC, t0 = 1_700_000_000, dt = 1): RawSegment {
  const ll = place(pts, origin);
  return {
    lat: ll.map((p) => p[1]),
    lng: ll.map((p) => p[0]),
    time: ll.map((_, i) => t0 + i * dt),
  };
}

const NOW = 1_800_000_000_000;

function parsed(overrides: Partial<ParsedActivity> = {}, t0 = 1_700_000_000): ParsedActivity {
  return { segments: [raw(densify(rect(400, 300), 3), NYC, t0)], ...overrides };
}

describe('ingestActivity', () => {
  it('builds a complete activity from a bare track', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    expect(a).not.toBeNull();
    expect(a.id.startsWith('file:')).toBe(true);
    expect(a.sport).toBe('run');
    expect(a.sportGuessed).toBe(true);
    expect(a.startTime).toBe(1_700_000_000_000);
    expect(a.distanceM).toBeGreaterThan(1390);
    expect(a.distanceM).toBeLessThan(1410);
    expect(a.durationS).toBeGreaterThan(400);
    expect(a.trackDetail).toBe('full');
    expect(a.name.length).toBeGreaterThan(0);
    expect(a.importedAt).toBe(NOW);
    expect(a.bbox[0]).toBeLessThan(a.bbox[2]);
  });

  it('prefers what the source says', () => {
    const a = ingestActivity(
      parsed({
        sourceId: '123',
        name: '  Lunch loop ',
        sport: 'hike',
        startTime: 5_000,
        distanceM: 9999,
        durationS: 77,
        externalUrl: 'https://example.test/a/123',
        detail: 'summary',
      }),
      'strava',
      NOW,
    )!;
    expect(a).toMatchObject({
      id: 'strava:123',
      sourceId: '123',
      name: 'Lunch loop',
      sport: 'hike',
      sportGuessed: false,
      startTime: 5_000,
      distanceM: 9999,
      durationS: 77,
      externalUrl: 'https://example.test/a/123',
      trackDetail: 'summary',
    });
  });

  it('derives a stable id from content, so re-importing a file is a no-op', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const b = ingestActivity(parsed(), 'file', NOW + 5)!;
    const c = ingestActivity(parsed({}, 1_700_000_777), 'file', NOW)!;
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(c.id);
  });

  it('guesses walking and riding from speed', () => {
    const walk = ingestActivity({ segments: [raw(densify(rect(400, 300), 1.2))] }, 'file', NOW)!;
    const ride = ingestActivity({ segments: [raw(densify(rect(4000, 3000), 9))] }, 'file', NOW)!;
    expect(walk.sport).toBe('walk');
    expect(ride.sport).toBe('ride');
  });

  it('returns null without a usable route', () => {
    expect(ingestActivity({ segments: [] }, 'file', NOW)).toBeNull();
    expect(ingestActivity({ segments: [{ lat: [1], lng: [1] }] }, 'file', NOW)).toBeNull();
  });

  it('stores a track that decodes back to the route', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const track = decodeTrack(a);
    expect(track.length).toBe(1);
    expect(track[0]!.length).toBe(a.pointCount);
    expect(track[0]![0]![0]).toBeCloseTo(NYC[0], 4);
  });
});

describe('computeLoops', () => {
  it('finds the loop of a closed run and reports consistent areas', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const loops = computeLoops(a, DEFAULT_LOOP_PARAMS);
    expect(loops.activityId).toBe(a.id);
    expect(loops.polygons.length).toBe(1);
    expect(loops.areaM2).toBeCloseTo(120000, -4);
    expect(loops.areasM2.reduce((s, v) => s + v, 0)).toBeCloseTo(loops.areaM2, 6);
    expect(loops.key).toBe(loopCacheKey(a, DEFAULT_LOOP_PARAMS));
  });

  it('changes its cache key when the rules or the track change', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const b = ingestActivity(parsed({}, 1_700_000_500), 'file', NOW)!;
    const k = loopCacheKey(a, DEFAULT_LOOP_PARAMS);
    expect(loopCacheKey(a, { ...DEFAULT_LOOP_PARAMS, gapM: 40 })).not.toBe(k);
    expect(loopCacheKey(a, { ...DEFAULT_LOOP_PARAMS, finishSnapM: 10 })).not.toBe(k);
    expect(loopCacheKey(a, { ...DEFAULT_LOOP_PARAMS, minAreaM2: 1 })).not.toBe(k);
    // same route at a different time: same geometry, same key
    expect(loopCacheKey(b, DEFAULT_LOOP_PARAMS)).toBe(k);
  });

  it('never throws, even on a corrupt stored track', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const broken: Activity = { ...a, track: ['\u0000\u0001not a polyline', ''] };
    expect(() => computeLoops(broken, DEFAULT_LOOP_PARAMS)).not.toThrow();
    expect(computeLoops(broken, DEFAULT_LOOP_PARAMS).polygons).toEqual([]);
  });
});

describe('duplicates', () => {
  const stravaSummary = ingestActivity(
    parsed({ sourceId: '1', detail: 'summary', name: 'Morning Run', sport: 'run' }),
    'strava',
    NOW,
  )!;
  const appleFull = ingestActivity(parsed({ sport: 'run' }, 1_700_000_030), 'apple-health', NOW)!;
  const other = ingestActivity(parsed({}, 1_700_090_000), 'file', NOW)!;

  it('recognises the same run arriving from two sources', () => {
    expect(isSameRun(stravaSummary, appleFull)).toBe(true);
    expect(isSameRun(stravaSummary, other)).toBe(false);
  });

  it('does not match runs of clearly different length or place', () => {
    const longer = ingestActivity(
      { segments: [raw(densify(rect(900, 700), 3))], sport: 'run' },
      'file',
      NOW,
    )!;
    expect(isSameRun(stravaSummary, longer)).toBe(false);
    const elsewhere = ingestActivity(
      { segments: [raw(densify(rect(400, 300), 3), [2.35, 48.85])], sport: 'run' },
      'file',
      NOW,
    )!;
    expect(isSameRun(stravaSummary, elsewhere)).toBe(false);
  });

  it('adds new runs', () => {
    expect(mergeDecision(other, [stravaSummary])).toEqual({ action: 'add' });
  });

  it('skips an exact re-import', () => {
    expect(mergeDecision(stravaSummary, [stravaSummary])).toEqual({
      action: 'skip',
      existingId: 'strava:1',
    });
  });

  it('replaces a summary copy with a recorded track from another source', () => {
    expect(mergeDecision(appleFull, [stravaSummary])).toEqual({
      action: 'replace',
      existingId: 'strava:1',
    });
  });

  it('keeps the recorded track when a summary of the same run arrives later', () => {
    expect(mergeDecision(stravaSummary, [appleFull])).toEqual({
      action: 'skip',
      existingId: appleFull.id,
    });
  });

  it('replaces a same-id summary with its full version', () => {
    const full = ingestActivity(
      parsed({ sourceId: '1', name: 'Morning Run', sport: 'run' }),
      'strava',
      NOW + 1,
    )!;
    expect(mergeDecision(full, [stravaSummary])).toEqual({
      action: 'replace',
      existingId: 'strava:1',
    });
    expect(mergeDecision(stravaSummary, [full])).toEqual({
      action: 'skip',
      existingId: 'strava:1',
    });
  });

  it('works on the lightweight form too', () => {
    expect(mergeDecision(toLite(other), [toLite(stravaSummary)])).toEqual({ action: 'add' });
  });
});

describe('routes without a recorded start time', () => {
  /** A route file with no times at all: a planner export, a race course, a drawn route. */
  function timeless(w: number, h: number, x0 = 0): ParsedActivity {
    const { lat, lng } = raw(densify(rect(w, h, x0), 3));
    return { segments: [{ lat, lng }] };
  }

  it('keeps different routes imported in the same moment apart', () => {
    const a = ingestActivity(timeless(400, 300), 'file', NOW)!;
    const b = ingestActivity(timeless(420, 310, 30), 'file', NOW + 5)!;
    expect(a.startApprox).toBe(true);
    expect(a.startTime).toBe(NOW);
    expect(a.id).not.toBe(b.id);
    expect(isSameRun(toLite(a), toLite(b))).toBe(false);
    expect(mergeDecision(toLite(b), [toLite(a)])).toEqual({ action: 'add' });
  });

  it('recognises the same route when it is imported again on another day', () => {
    const first = ingestActivity(timeless(400, 300), 'file', NOW)!;
    const again = ingestActivity(timeless(400, 300), 'file', NOW + 3 * 86_400_000)!;
    expect(again.id).toBe(first.id);
    expect(mergeDecision(toLite(again), [toLite(first)])).toEqual({
      action: 'skip',
      existingId: first.id,
    });
  });

  it('treats a start time that is only the date of the file the same way', () => {
    const fileDate = { startTime: 1_700_000_000_000, startApprox: true };
    const a = ingestActivity({ ...timeless(400, 300), ...fileDate }, 'file', NOW)!;
    const b = ingestActivity({ ...timeless(420, 310, 30), ...fileDate }, 'file', NOW)!;
    expect(a.startTime).toBe(1_700_000_000_000);
    expect(a.startApprox).toBe(true);
    expect(mergeDecision(toLite(b), [toLite(a)])).toEqual({ action: 'add' });
    // The id does not depend on the date, which changes each time such a file is exported.
    const later = ingestActivity(
      { ...timeless(400, 300), startTime: 1_700_000_600_000, startApprox: true },
      'file',
      NOW,
    )!;
    expect(later.id).toBe(a.id);
  });

  it('does not flag recorded runs, nor runs whose source states the start', () => {
    expect(ingestActivity(parsed(), 'file', NOW)!.startApprox).toBeUndefined();
    const stated = ingestActivity({ ...timeless(400, 300), startTime: 5_000 }, 'strava', NOW)!;
    expect(stated.startApprox).toBeUndefined();
    expect('startApprox' in toLite(stated)).toBe(false);
  });
});

describe('hashString', () => {
  it('is stable and spreads', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
    expect(hashString('')).toMatch(/^[0-9a-z]+$/);
  });
});
