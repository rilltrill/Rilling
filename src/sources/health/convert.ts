import { appleWorkoutId } from '../../core/parse/appleHealth';
import { sportFromLabel } from '../../core/parse/sport';
import { isRecordingTimeMs, keepRecordedTimes } from '../../core/parse/times';
import type { ParsedActivity, RawSegment, Sport } from '../../core/types';
import type { HealthRoute, HealthWorkout } from './plugin';

/** Degrees times ten million, as the native side sends coordinates. */
const UNITS_PER_DEGREE = 1e7;

/**
 * What Health calls the workout, as one of our sports. Health always names a kind, so nothing is
 * guessed from the pace here: a kind this app does not know by name is another sport, and a
 * treadmill session is never ground covered.
 */
export function workoutSport(workout: HealthWorkout): Sport {
  if (workout.indoor === true) return 'other';
  return sportFromLabel(workout.type) ?? 'other';
}

/** Whether a workout of this sport is worth mentioning when it has no route. */
export function isRouteSport(sport: Sport): boolean {
  return sport !== 'other';
}

/** A workout as the native side described it, or null when it does not hold together. */
export function checkWorkout(raw: unknown): HealthWorkout | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as Record<string, unknown>;
  if (typeof w.id !== 'string' || !w.id || w.id.length > 100) return null;
  if (typeof w.start !== 'number' || !Number.isFinite(w.start)) return null;
  const workout: HealthWorkout = {
    id: w.id,
    type: typeof w.type === 'string' ? w.type.slice(0, 200) : '',
    start: w.start,
    end: typeof w.end === 'number' && Number.isFinite(w.end) ? w.end : NaN,
  };
  if (typeof w.durationS === 'number' && Number.isFinite(w.durationS) && w.durationS > 0)
    workout.durationS = w.durationS;
  if (typeof w.distanceM === 'number' && Number.isFinite(w.distanceM) && w.distanceM > 0)
    workout.distanceM = w.distanceM;
  if (w.indoor === true) workout.indoor = true;
  return workout;
}

function segmentOf(raw: unknown): RawSegment | null {
  if (!raw || typeof raw !== 'object') return null;
  const { lat, lng, time } = raw as Record<string, unknown>;
  if (!Array.isArray(lat) || !Array.isArray(lng)) return null;
  const timed = Array.isArray(time) && time.length >= Math.min(lat.length, lng.length);
  const n = Math.min(lat.length, lng.length);
  const out: Required<RawSegment> = { lat: [], lng: [], time: [] };
  let allTimed = timed;
  for (let i = 0; i < n; i++) {
    const y: unknown = lat[i];
    const x: unknown = lng[i];
    if (typeof y !== 'number' || typeof x !== 'number') continue;
    const latitude = y / UNITS_PER_DEGREE;
    const longitude = x / UNITS_PER_DEGREE;
    // Written so that NaN fails.
    if (!(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180)) continue;
    out.lat.push(latitude);
    out.lng.push(longitude);
    if (allTimed) {
      const t: unknown = (time as unknown[])[i];
      if (typeof t === 'number' && Number.isFinite(t)) out.time.push(t / 1000);
      else allTimed = false;
    }
  }
  if (!out.lat.length) return null;
  // Times are all or nothing by contract (see RawSegment).
  return allTimed ? out : { lat: out.lat, lng: out.lng };
}

/**
 * One workout and its route as the engine takes them in. A workout without a usable route still
 * yields an activity (with no segments): the engine then counts it as "without a GPS route",
 * like a treadmill run from any other source.
 */
export function convertWorkout(workout: HealthWorkout, route: HealthRoute | null): ParsedActivity {
  const segments: RawSegment[] = [];
  if (route && Array.isArray(route.segments)) {
    for (const raw of route.segments) {
      const segment = segmentOf(raw);
      if (segment) segments.push(segment);
    }
  }
  // Only times that can be those of a recording are handed on, as for every file.
  keepRecordedTimes(segments);
  const activity: ParsedActivity = {
    // The same name the workout gets when it arrives in an export file: one run either way.
    sourceId: appleWorkoutId(workout.start, workout.end),
    sport: workoutSport(workout),
    segments,
    detail: 'full',
  };
  if (isRecordingTimeMs(workout.start)) activity.startTime = workout.start;
  if (workout.durationS !== undefined) activity.durationS = workout.durationS;
  if (workout.distanceM !== undefined) activity.distanceM = workout.distanceM;
  return activity;
}
