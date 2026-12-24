import type { ParsedActivity, RawSegment } from '../types';
import { sportFromLabel } from './sport';
import { settleTimes } from './times';
import { detachString, parseXmlDateTime, parseXmlNumber, tidyText, walkXml } from './xml';

/**
 * Apple Health route files state the estimated horizontal error of every sample in `<hAcc>`
 * (metres). A watch that has not found satellites yet reports positions derived from Wi-Fi and
 * cell towers; Core Location labels those with an accuracy of 65 m (Wi-Fi) up to kilometres (cell
 * towers), and they can lie streets away from where the runner was. Left in, such samples draw
 * fake zig-zags at the start of a run, which is exactly where a loop gets closed. Good GPS fixes
 * are in the range of 2-20 m.
 */
const MAX_H_ACC_M = 65;

/** Longer "names" are descriptions that ended up in the wrong field; they are cut, not dropped. */
const MAX_NAME_LENGTH = 200;

/**
 * The first MAX_NAME_LENGTH UTF-16 units of `name`, without cutting a character in half. Emoji and
 * other characters beyond the 16-bit range occupy two units (a "surrogate pair"); a cut between
 * the two leaves a lone half behind, which is not valid text: it is displayed as a replacement
 * box, and `encodeURIComponent` throws on it.
 */
function cutName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name;
  const last = name.charCodeAt(MAX_NAME_LENGTH - 1);
  // 0xD800-0xDBFF is the range of leading halves: its trailing half would be cut off.
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_NAME_LENGTH - 1 : MAX_NAME_LENGTH;
  return name.substring(0, end);
}

/**
 * Collects the samples of one segment. `time` is all-or-nothing by contract (see RawSegment): the
 * arrays must stay parallel, so one sample without a valid time makes the whole segment untimed.
 * Also used by the TCX parser.
 */
export class SegmentBuilder {
  private lat: number[] = [];
  private lng: number[] = [];
  /** The times of the samples that have one. */
  private time: number[] = [];

  /** `timeS` is epoch seconds, or NaN when the sample has no (valid) time. */
  add(lat: number, lng: number, timeS: number): void {
    this.lat.push(lat);
    this.lng.push(lng);
    if (Number.isFinite(timeS)) this.time.push(timeS);
  }

  /** The finished segment, or undefined when no sample was added. */
  build(): RawSegment | undefined {
    if (this.lat.length === 0) return undefined;
    return this.time.length === this.lat.length
      ? { lat: this.lat, lng: this.lng, time: this.time }
      : { lat: this.lat, lng: this.lng };
  }

  /**
   * The times that the segment could not keep because another of its samples had none, in order;
   * undefined when it kept its times or never had any. They no longer belong to points, but they
   * still show whether the file's times are those of a recording (see `keepRecordedTimes`).
   */
  looseTimes(): number[] | undefined {
    return this.time.length > 0 && this.time.length < this.lat.length ? this.time : undefined;
  }
}

/**
 * Apple Health names every exported route after the moment the export tool wrote it, e.g.
 * "Route 2023-05-01 7:35am" inside the file and route_2023-05-01_7.35am.gpx on disk. That is a
 * placeholder, not something the runner chose, so neither form is used as the activity name.
 */
const APPLE_ROUTE_NAME = /^route[ _]\d{4}-\d\d-\d\d[ _]\d{1,2}[.:]\d\d ?(?:[ap]m)?(?: \d+)?$/i;

/**
 * A human-meaningful activity name taken from a file name, or undefined when the file name is just
 * an id. Only a last resort, for files that carry no name of their own (also used for TCX).
 * Rejected: names without any letter (Strava's "9876543210.gpx", "2023-05-01_07-02-11.gpx"),
 * Apple's route_2023-05-01_7.02am.gpx, Garmin Connect's activity_1234567890.gpx, and UUIDs.
 */
export function nameFromFileName(fileName: string | undefined): string | undefined {
  if (typeof fileName !== 'string' || fileName === '' || fileName.length > 1024) return undefined;
  // Archive members come with their folder ("activities/123.gpx").
  const lastSlash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
  const base = fileName
    .substring(lastSlash + 1)
    .replace(/(?:\.(?:gpx|tcx|fit|xml|gz|zip))+$/i, '')
    .trim();
  if (base === '' || !/\p{L}/u.test(base)) return undefined;
  if (APPLE_ROUTE_NAME.test(base)) return undefined;
  if (/^activity[_-]?\d+$/i.test(base)) return undefined;
  if (/^[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}$/i.test(base)) return undefined;
  return detachString(cutName(base).trimEnd());
}

/** Which element's text is currently being collected ('' = none). */
type Capture =
  | ''
  | 'pointTime'
  | 'pointHAcc'
  | 'metadataTime'
  | 'metadataName'
  | 'trackName'
  | 'trackType'
  | 'routeName'
  | 'routeType';

/** Whether a point is being read, and which list it belongs to ('' = no point open). */
type PointKind = '' | 'track' | 'route';

/**
 * Parse a GPX document into activities (normally exactly one).
 * - Every `<trkseg>` becomes one RawSegment; all `<trk>` of a file belong to the same activity.
 * - Falls back to `<rte>/<rtept>` when a file has no track points.
 * - `time` is optional per point; a segment only gets a `time` array if every point has one.
 * - Element names are matched by local name (namespace prefixes ignored), attributes in any order.
 * - Returns [] when there are fewer than two valid points. Never throws.
 *
 * Further behaviour worth knowing:
 * - Nothing about the document is required beyond the point elements: no `<gpx version>`, no
 *   namespace declarations, no closing tags at the end of a recording that was cut off.
 * - Times without a zone designator are read as UTC.
 * - Points with unparsable coordinates are skipped, as are Apple Health samples whose `<hAcc>`
 *   says the fix was poor or (a negative value) no fix at all. Range checks and GPS-glitch removal are NOT done here: that is the job
 *   of `cleanTrack`, which sees the output of every parser.
 * - `<wpt>` (waypoints, i.e. places of interest) are ignored.
 * - name: first `<trk><name>`, else `<metadata><name>` (GPX 1.0: `<gpx><name>`), else a meaningful
 *   file name. sport: `<trk><type>`. startTime: first point time, else the metadata time, which
 *   is then marked `startApprox`.
 * - Times that cannot be those of a recording (1970, a damaged year, every point stamped with the
 *   same moment by a route planner) are not handed on: see `settleTimes`. Such a file comes out
 *   as a route without point times and without an exact start.
 * - `sourceId` is never set: GPX has no activity id, and the engine derives one from the content.
 */
export function parseGpx(text: string, fileName?: string): ParsedActivity[] {
  if (typeof text !== 'string' || text === '') return [];

  const trackSegments: RawSegment[] = [];
  const routeSegments: RawSegment[] = [];
  /** Times of segments that could not keep them: see `SegmentBuilder.looseTimes`. */
  const trackLoose: number[][] = [];
  const routeLoose: number[][] = [];
  let track: SegmentBuilder | undefined;
  let route: SegmentBuilder | undefined;
  /** Time of the first kept point that has one (epoch seconds). */
  let trackStartS = NaN;
  let routeStartS = NaN;

  let trackName: string | undefined;
  let trackType: string | undefined;
  let routeName: string | undefined;
  let routeType: string | undefined;
  let metadataName: string | undefined;
  let metadataTimeS = NaN;

  // The point being read. It is only added to its segment once it ends, because its time and
  // accuracy are child elements.
  let pointKind: PointKind = '';
  let pointLat = NaN;
  let pointLng = NaN;
  let pointTimeS = NaN;
  let pointHAcc = NaN;
  /** How many <rtept> are currently open (0 or 1 in a sane file). */
  let routePointDepth = 0;

  let capture: Capture = '';
  let captured = '';

  const finishTrackSegment = (): void => {
    const segment = track?.build();
    if (segment) trackSegments.push(segment);
    const loose = track?.looseTimes();
    if (loose) trackLoose.push(loose);
    track = undefined;
  };
  const finishRoute = (): void => {
    const segment = route?.build();
    if (segment) routeSegments.push(segment);
    const loose = route?.looseTimes();
    if (loose) routeLoose.push(loose);
    route = undefined;
  };

  const commitPoint = (): void => {
    const kind = pointKind;
    if (kind === '') return;
    pointKind = '';
    if (Number.isNaN(pointLat) || Number.isNaN(pointLng)) return;
    // A negative accuracy is Core Location's way of saying the position is not valid at all.
    if (pointHAcc > MAX_H_ACC_M || pointHAcc < 0) return;
    if (kind === 'track') {
      (track ??= new SegmentBuilder()).add(pointLat, pointLng, pointTimeS);
      if (Number.isNaN(trackStartS)) trackStartS = pointTimeS;
    } else {
      (route ??= new SegmentBuilder()).add(pointLat, pointLng, pointTimeS);
      if (Number.isNaN(routeStartS)) routeStartS = pointTimeS;
    }
  };

  const endCapture = (): void => {
    const what = capture;
    const value = captured;
    capture = '';
    captured = '';
    switch (what) {
      case 'pointTime':
        pointTimeS = parseXmlDateTime(value);
        break;
      case 'pointHAcc':
        pointHAcc = parseXmlNumber(value);
        break;
      case 'metadataTime':
        if (Number.isNaN(metadataTimeS)) metadataTimeS = parseXmlDateTime(value);
        break;
      case 'metadataName':
        metadataName ??= tidyText(value) || undefined;
        break;
      case 'trackName':
        trackName ??= tidyText(value) || undefined;
        break;
      case 'trackType':
        trackType ??= tidyText(value) || undefined;
        break;
      case 'routeName':
        routeName ??= tidyText(value) || undefined;
        break;
      case 'routeType':
        routeType ??= tidyText(value) || undefined;
        break;
      default:
        break;
    }
  };

  walkXml(text, {
    enter(name, attrs, parent) {
      // Text is only ever collected for leaf elements, so a child element ends any collection.
      capture = '';
      captured = '';

      switch (name) {
        case 'trkpt':
        case 'rtept':
          // A previous point that was never closed (sloppy writers use <trkpt ...> like
          // <trkpt .../>) is complete as far as we can tell.
          commitPoint();
          pointKind = name === 'trkpt' ? 'track' : 'route';
          pointLat = parseXmlNumber(attrs.lat);
          pointLng = parseXmlNumber(attrs.lon);
          pointTimeS = NaN;
          pointHAcc = NaN;
          if (name === 'rtept') routePointDepth++;
          break;
        case 'rpt':
          // Garmin route files list only the turn-by-turn via points as <rtept>; the line that
          // actually follows the roads between them is hidden in each via point's extensions as
          // <gpxx:rpt lat=".." lon=".."/> elements. Without them a route is a zig-zag of straight
          // lines across the blocks.
          if (routePointDepth > 0) {
            commitPoint(); // the via point itself comes first
            const lat = parseXmlNumber(attrs.lat);
            const lng = parseXmlNumber(attrs.lon);
            if (!Number.isNaN(lat) && !Number.isNaN(lng)) {
              (route ??= new SegmentBuilder()).add(lat, lng, NaN);
            }
          }
          break;
        case 'trkseg':
          commitPoint();
          finishTrackSegment();
          track = new SegmentBuilder();
          break;
        case 'rte':
          commitPoint();
          finishRoute();
          route = new SegmentBuilder();
          break;
        case 'time':
          // Only direct children: extensions may contain unrelated <time> elements.
          if (parent === 'trkpt' || parent === 'rtept') {
            if (pointKind !== '') capture = 'pointTime';
          } else if (parent === 'metadata' || parent === 'gpx') {
            capture = 'metadataTime';
          }
          break;
        case 'hAcc':
          if (pointKind !== '') capture = 'pointHAcc';
          break;
        case 'name':
          // The parent matters: <wpt>, <author> and the points themselves have names too.
          if (parent === 'trk') capture = 'trackName';
          else if (parent === 'rte') capture = 'routeName';
          else if (parent === 'metadata' || parent === 'gpx') capture = 'metadataName';
          break;
        case 'type':
          if (parent === 'trk') capture = 'trackType';
          else if (parent === 'rte') capture = 'routeType';
          break;
        default:
          break;
      }
    },

    leave(name) {
      if (capture !== '') endCapture();
      switch (name) {
        case 'trkpt':
          commitPoint();
          break;
        case 'rtept':
          commitPoint();
          if (routePointDepth > 0) routePointDepth--;
          break;
        case 'trkseg':
        case 'trk': // ends a segment too when the points sit directly in <trk>
          commitPoint();
          finishTrackSegment();
          break;
        case 'rte':
          commitPoint();
          finishRoute();
          break;
        default:
          break;
      }
    },

    text(chunk) {
      if (capture !== '') captured = captured === '' ? chunk : captured + chunk;
    },
  });

  // A file that ends in the middle of a point (a recording cut short by a crash or a full disk)
  // may be missing that point's <time>; adding it would cost the whole segment its timestamps.
  // So the half-read point is dropped and everything before it is kept.
  pointKind = '';
  finishTrackSegment();
  finishRoute();

  // A route (<rte>) is a planned line, a track (<trk>) is where someone actually went. Planning
  // tools export one or the other, sometimes both; the route is only used when there is no track.
  const useRoute = trackSegments.length === 0;
  const segments = useRoute ? routeSegments : trackSegments;
  let pointCount = 0;
  for (const segment of segments) pointCount += segment.lat.length;
  if (pointCount < 2) return [];

  const activity: ParsedActivity = { segments, detail: 'full' };

  let name = (useRoute ? routeName : trackName) ?? metadataName;
  if (name !== undefined && APPLE_ROUTE_NAME.test(name)) name = undefined;
  name = name === undefined ? nameFromFileName(fileName) : detachString(cutName(name).trim());
  if (name !== undefined) activity.name = name;

  const sport = sportFromLabel(useRoute ? routeType : trackType);
  if (sport !== undefined) activity.sport = sport;

  // The start is the time of the first point. When no sample carries a believable time, this is a
  // drawn route or a recording stripped of its times, and the one date in the file says when the
  // file was written: good enough to put the route in order among the others (`startApprox`), not
  // to say when it was run or to recognise it by.
  const pointStartS = useRoute ? routeStartS : trackStartS;
  settleTimes(activity, {
    stated: [pointStartS * 1000],
    written: metadataTimeS * 1000,
    loose: useRoute ? routeLoose : trackLoose,
  });

  return [activity];
}
