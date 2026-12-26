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
  /**
   * True when `startTime` is not when the activity began but, say, the date of the file (a route
   * with no recorded times). It is then used for ordering only, never to recognise duplicates.
   */
  startApprox?: boolean;
  segments: RawSegment[];
  /** Source-reported distance in metres, if any (otherwise computed from the track). */
  distanceM?: number;
  /** Source-reported moving/elapsed time in seconds, if any. */
  durationS?: number;
  /** Link back to the original (e.g. https://www.strava.com/activities/123). */
  externalUrl?: string;
  /** 'summary' = simplified preview geometry (Strava summary polyline); 'full' = recorded samples. */
  detail?: TrackDetail;
  /** Set when the route does not reach the start or the finish of the run (see `HiddenEnds`). */
  hiddenEnds?: HiddenEnds;
  /** With `hiddenEnds`: what the source says of the missing part (see `HiddenPart`). */
  hiddenPart?: HiddenPart;
}

export type TrackDetail = 'summary' | 'full';

/**
 * Which ends of a route the source left out: the first stretch of the run, the last, or both.
 * (Strava hides them near an address the runner marked, or over a distance the runner set.) The
 * line then begins or stops somewhere along the run, not where the runner did.
 */
export type HiddenEnds = 'start' | 'finish' | 'both';

/**
 * What the source says of the part of a run that its route leaves out (see `HiddenEnds`), in
 * whole metres. The loop finder goes by it when it decides whether a straight line between the
 * two ends of the route can stand for that part: see `closeEnds` in `geo/loops.ts`.
 */
export interface HiddenPart {
  /** From where the run began to where it stopped, as the source reports the two places. */
  endsApartM: number;
  /**
   * How much longer the missing part is than it need be. The need: from the end of the route to
   * where the run stopped, on to where it began, and from there to the beginning of the route,
   * each as the crow flies. What there is: the distance the source reports, less the length of
   * its route. A tenth of the distance is taken off first, which a reported distance and the
   * length of a simplified line may differ by anyway. 0 when nothing is over, and when the
   * source reports no distance.
   */
  wandersM: number;
}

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
  /** True when the user corrected the sport by hand; their choice then survives re-syncs. */
  sportEdited?: boolean;
  /** Epoch milliseconds (UTC). */
  startTime: number;
  /**
   * True when nobody recorded when this began (a drawn route, a file without times): `startTime`
   * is then the date of the file or the moment of import. Such a run takes its place in the
   * history by that date but is never matched against other runs by time.
   */
  startApprox?: boolean;
  distanceM: number;
  durationS: number | null;
  track: string[];
  trackDetail: TrackDetail;
  /** Number of points across all segments of `track`. */
  pointCount: number;
  bbox: BBox;
  importedAt: number;
  /**
   * Which version of the track cleaner made `track` (see CLEANER_VERSION). Absent on runs stored
   * before this was recorded. When the same run arrives again, cleaned by a newer version, the
   * newer copy replaces this one.
   */
  cleaner?: number;
  /**
   * Metres of the recording that the cleaner cut out as driven (not part of `distanceM`). With
   * it, a copy of the same run that nothing could be cut from is still recognised: the two are
   * the same length as recorded. Absent when nothing was cut, and on runs stored before this was
   * kept.
   */
  drivenM?: number;
  externalUrl?: string;
  /**
   * Set (epoch ms) only for records fetched through the Strava API. Strava's API terms allow such
   * data to be cached for at most seven days, so these records are refreshed on every sync and
   * dropped when they have not been refreshed for a week. Imported files never carry this.
   */
  cachedAt?: number;
  /** The user's own decision that this run does not claim territory. Survives re-syncs. */
  excluded?: boolean;
  /** True: always join finish to start, however far apart ("I did close that loop"). */
  forceClose?: boolean;
  /**
   * Set when `track` does not reach the start or the finish of the run (see `HiddenEnds`). The
   * loop finder joins no end of such a run to a street it seems to stop short of, and its two
   * ends to each other only when a straight line can stand for what is missing: see `closeEnds`
   * in `geo/loops.ts`.
   */
  hiddenEnds?: HiddenEnds;
  /** With `hiddenEnds`: what the source says of the missing part (see `HiddenPart`). */
  hiddenPart?: HiddenPart;
}

/** The few fields needed to recognise duplicates without shipping whole tracks around. */
export type ActivityLite = Pick<
  Activity,
  | 'id'
  | 'startTime'
  | 'startApprox'
  | 'distanceM'
  | 'bbox'
  | 'trackDetail'
  | 'importedAt'
  | 'cleaner'
  | 'drivenM'
> & {
  /**
   * The route itself (`track`), carried only by the runs that are recognised by their line (see
   * `isSameRun`). A run nobody recorded a start for has no time to be recognised by. A copy with
   * a drive cut out of it, and the preview of a route that nothing can be cut from, are two
   * lengths of the same run, and are told from two runs by where they go.
   */
  line?: readonly string[];
};

/** Tunable rules for what counts as a loop. See `src/core/geo/loops.ts` for the algorithm. */
export interface LoopParams {
  /**
   * Gap tolerance in metres: two parts of a route passing within this distance are treated as
   * touching, so a loop that misses closing by less than this still counts.
   */
  gapM: number;
  /**
   * Start/finish forgiveness in metres: if a run finishes within this distance of where it started
   * (and the gap is small compared with the run), the loop is closed with a straight line.
   */
  finishSnapM: number;
  /** Enclosed areas smaller than this (square metres) are ignored. */
  minAreaM2: number;
}

export const DEFAULT_LOOP_PARAMS: LoopParams = {
  gapM: 25,
  finishSnapM: 200,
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
  /** Straight-line distance between the first and last point of the run, metres. */
  endGapM: number;
  /** The straight line that was added from finish to start to close the loop, if one was. */
  bridge: [LngLat, LngLat] | null;
  /**
   * Why finish and start were left apart, when they were. Not set for ends that meet, or that are
   * within the near-miss distance of each other and touch as they are; set for ends that near
   * when a line between them would add ground all the same (they did not quite touch, and
   * `byHandM2` is then above 0). `far`: beyond the finish setting. `long`: the joining line would
   * be more than a quarter of the route.
   * `passed`: the line would be at most a quarter of the route, but more than a quarter of the
   * way the route itself leads from finish to start (`wayRoundM`), which is the shorter of the
   * two. Either the route meets itself on the way (it came back past its start and went on, say,
   * and the line would have cut that corner); or part of the route is run there and back or lies
   * off the way round (a warm-up, a lap on the side), and the line would have stood in for too
   * much of the loop that is left.
   * `hidden`: the route came without its start or its finish (`hiddenEnds` on the run), and a
   * straight line between its two ends cannot stand for what is missing. See `closeEnds` in
   * `geo/loops.ts`.
   */
  unjoined?: 'far' | 'long' | 'passed' | 'hidden';
  /** With `passed`: how far it is from finish to start along the route itself, metres. */
  wayRoundM?: number;
  /**
   * Shorter lines drawn instead of the finish-to-start line: from the finish (or the start)
   * straight on, the way that end was travelling, to the first ground the route covers at another
   * time. Never from an end that already lies on such ground. See `Join` in `geo/loops.ts`.
   */
  joins?: { end: 'finish' | 'start'; line: [LngLat, LngLat]; lengthM: number }[];
  /** The largest area the route does go round that the smallest-loop setting threw out, m². */
  tooSmallM2?: number;
  /**
   * What closing the run by hand (a straight line from finish to start) is worth, in m². While
   * the ends are left apart (`unjoined` is set): how much more ground the run would enclose with
   * that line than it does now. On a run that is closed by hand: how much of its ground is there
   * because of the line, compared with what the run would enclose left to itself; below 0 where
   * it would enclose more left to itself (the line took the place of joins that closed more),
   * by that much. 0 in both cases when the line makes no difference worth the name: none at all,
   * less than the smallest patch that could count as ground on its own (about 530 m² with a 25 m
   * gap), or a line that only runs back along the route. Absent in every other case (the ends
   * meet or touch, or the line between them was drawn without being asked for).
   *
   * On a run that came without its start or its finish, closing by hand also draws the lines to
   * a street that such a run does not get by itself, and this is what all of them are worth.
   */
  byHandM2?: number;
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
