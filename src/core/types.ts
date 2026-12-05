/**
 * Domain types shared by the engine (pure TypeScript, runs in a Web Worker and in Node tests)
 * and the UI. Nothing in `src/core` may touch the DOM, `window`, or IndexedDB.
 */

/** What kind of movement an activity was. Only some sports count toward territory (a setting). */
export type Sport = 'run' | 'trail-run' | 'walk' | 'hike' | 'ride' | 'other';

export const ALL_SPORTS: readonly Sport[] = ['run', 'trail-run', 'walk', 'hike', 'ride', 'other'];

/** Where an activity came from. */
export type SourceKind = 'strava' | 'file' | 'apple-health' | 'demo';

/** GeoJSON position order: [longitude, latitude], degrees. */
export type LngLat = [lng: number, lat: number];
/** A closed ring: first position equals last position. */
export type Ring = LngLat[];
/** [outer ring, ...hole rings] */
export type Polygon = Ring[];
export type MultiPolygon = Polygon[];
export type BBox = [west: number, south: number, east: number, north: number];

/**
 * A stretch of consecutive GPS samples exactly as a parser read them (before cleaning).
 * `lat`, `lng` (degrees) and `time` (epoch SECONDS, may be fractional) are parallel arrays.
 * `time` is omitted when the source has no timestamps (e.g. a Strava summary polyline).
 */
export interface RawSegment {
  lat: number[];
  lng: number[];
  time?: number[];
}

/** What a parser / source adapter hands to the engine for one activity. */
export interface ParsedActivity {
  /** Stable identifier within the source, when the source has one (Strava id, file name...). */
  sourceId?: string;
  name?: string;
  /** Undefined when the source does not say; the engine then guesses from speed. */
  sport?: Sport;
  /** Epoch milliseconds (UTC). Undefined when unknown; the engine falls back to the first sample time. */
  startTime?: number;
  segments: RawSegment[];
  /** Source-reported distance in metres, if any (otherwise computed from the track). */
  distanceM?: number;
  /** Source-reported moving/elapsed time in seconds, if any. */
  durationS?: number;
  /** Link back to the original (e.g. https://www.strava.com/activities/123). */
  externalUrl?: string;
  /** 'summary' = simplified preview geometry (Strava summary polyline); 'full' = recorded samples. */
  detail?: TrackDetail;
}

export type TrackDetail = 'summary' | 'full';

/** A stored activity. `track` is the CLEANED route, one encoded polyline (precision 6) per segment. */
export interface Activity {
  /** `${source}:${sourceId}` */
  id: string;
  source: SourceKind;
  sourceId: string;
  name: string;
  sport: Sport;
  /** True when `sport` was inferred from speed rather than stated by the source. */
  sportGuessed: boolean;
  /** Epoch milliseconds (UTC). */
  startTime: number;
  distanceM: number;
  durationS: number | null;
  track: string[];
  trackDetail: TrackDetail;
  /** Number of points across all segments of `track`. */
  pointCount: number;
  bbox: BBox;
  importedAt: number;
  externalUrl?: string;
}

/** Tunable rules for what counts as a loop. See `src/core/geo/loops.ts` for the algorithm. */
export interface LoopParams {
  /**
   * Gap tolerance in metres: two parts of a route passing within this distance are treated as
   * touching, so a loop that misses closing by less than this still counts.
   */
  gapM: number;
  /**
   * Start/finish forgiveness in metres: if the first or last point of a run is within this distance
   * of another part of the route, the loop is closed with a straight line.
   */
  finishSnapM: number;
  /** Enclosed areas smaller than this (square metres) are ignored. */
  minAreaM2: number;
}

export const DEFAULT_LOOP_PARAMS: LoopParams = {
  gapM: 25,
  finishSnapM: 60,
  minAreaM2: 1000,
};

/** Loops found in one activity. */
export interface ActivityLoops {
  activityId: string;
  /** `loopCacheKey(activity, params)` at the time of computation; stale when it no longer matches. */
  key: string;
  /** Each polygon is one enclosed area (outer ring plus, rarely, holes). */
  polygons: MultiPolygon;
  /** Area of each polygon in m², parallel to `polygons`. */
  areasM2: number[];
  /** Sum of `areasM2`. */
  areaM2: number;
}

/** Per-activity contribution to the overall territory. */
export interface ActivityContribution {
  activityId: string;
  /** Total area this activity's loops enclose. */
  loopAreaM2: number;
  loopCount: number;
  /** Area that was NOT yet territory before this activity (chronological order). */
  gainedM2: number;
  /** Overall territory area right after this activity. */
  totalAfterM2: number;
}

/** Everything the UI needs to draw and describe the territory. */
export interface Territory {
  /** Union of all counted loops. */
  polygons: MultiPolygon;
  areaM2: number;
  /** Number of separate regions in `polygons`. */
  regionCount: number;
  /** Chronological (oldest first), only activities that count toward territory. */
  contributions: ActivityContribution[];
  /** Total number of loops across counted activities. */
  loopCount: number;
  bbox: BBox | null;
}

export const EMPTY_TERRITORY: Territory = {
  polygons: [],
  areaM2: 0,
  regionCount: 0,
  contributions: [],
  loopCount: 0,
  bbox: null,
};
