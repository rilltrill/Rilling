import type { ParsedActivity, RawSegment } from '../types';
import { SegmentBuilder, nameFromFileName } from './gpx';
import { sportFromLabel } from './sport';
import { settleTimes } from './times';
import { detachString, parseXmlDateTime, parseXmlNumber, tidyText, walkXml } from './xml';

/**
 * TCX has no title field. `<Notes>` is free text that some apps fill with the activity title and
 * others with a paragraph of description; only something title-sized is used as the name.
 */
const MAX_NAME_LENGTH = 80;

/** Which element's text is currently being collected ('' = none). */
type Capture =
  | ''
  | 'time'
  | 'latitude'
  | 'longitude'
  | 'lapSeconds'
  | 'lapDistance'
  | 'id'
  | 'notes'
  | 'courseName';

/** One `<Activity>` (something recorded) or `<Course>` (a planned route) while it is being read. */
interface Draft {
  isCourse: boolean;
  sportLabel: string | undefined;
  /** `<Notes>` of an activity or `<Name>` of a course, tidied. */
  title: string | undefined;
  /** Epoch seconds; NaN when absent. */
  idTimeS: number;
  firstLapStartS: number;
  firstPointTimeS: number;
  segments: RawSegment[];
  /** Times of segments that could not keep them: see `SegmentBuilder.looseTimes`. */
  looseTimes: number[][];
  pointCount: number;
  lapDistanceM: number;
  lapSeconds: number;
}

/**
 * Parse a Garmin Training Center (TCX) document: one ParsedActivity per `<Activity>` element.
 * - Every `<Track>` becomes one RawSegment; trackpoints without a `<Position>` are skipped.
 * - Sport comes from the `Sport` attribute; start time from `<Id>` or the first trackpoint.
 * - Times that cannot be those of a recording (1970, a damaged year, every point stamped with the
 *   same moment) are not handed on: the activity then has no point times and no exact start.
 * - Leading whitespace/BOM before the XML declaration (seen in Strava exports) is tolerated.
 * - Returns [] when nothing usable is found. Never throws.
 *
 * Further behaviour worth knowing:
 * - Trackpoints without a position are normal, not damage: a watch writes one per second from the
 *   moment the timer starts, with heart rate but no coordinates until it has a satellite fix (and
 *   for the whole session when it is used indoors).
 * - `distanceM` / `durationS` are the sums of the laps' `<DistanceMeters>` / `<TotalTimeSeconds>`
 *   (the device's own figures, which include stretches without GPS); left undefined when absent.
 * - name: `<Notes>` when it is short enough to be a title, else a meaningful file name (only for
 *   a file holding a single activity), else undefined.
 * - An activity with fewer than two positioned trackpoints is left out.
 * - `<Courses><Course>` (planned routes; name from `<Name>`, no sport) are returned only when the
 *   file yields no activity at all, and always without times: those of a course are made up.
 */
export function parseTcx(text: string, fileName?: string): ParsedActivity[] {
  if (typeof text !== 'string' || text === '') return [];

  const activities: Draft[] = [];
  const courses: Draft[] = [];

  let draft: Draft | undefined;
  let segment: SegmentBuilder | undefined;

  // The trackpoint being read; it is added once its end tag is seen.
  let inPoint = false;
  let pointLat = NaN;
  let pointLng = NaN;
  let pointTimeS = NaN;

  let capture: Capture = '';
  let captured = '';

  const finishSegment = (): void => {
    const built = segment?.build();
    if (built && draft) draft.segments.push(built);
    const loose = segment?.looseTimes();
    if (loose && draft) draft.looseTimes.push(loose);
    segment = undefined;
  };

  const commitPoint = (): void => {
    if (!inPoint) return;
    inPoint = false;
    if (!draft) return;
    // Counts even without a position: the timer was already running.
    if (Number.isNaN(draft.firstPointTimeS)) draft.firstPointTimeS = pointTimeS;
    if (Number.isNaN(pointLat) || Number.isNaN(pointLng)) return;
    (segment ??= new SegmentBuilder()).add(pointLat, pointLng, pointTimeS);
    draft.pointCount++;
  };

  const finishDraft = (): void => {
    commitPoint();
    finishSegment();
    if (draft && draft.pointCount >= 2) (draft.isCourse ? courses : activities).push(draft);
    draft = undefined;
  };

  const endCapture = (): void => {
    const what = capture;
    const value = captured;
    capture = '';
    captured = '';
    if (!draft) return;
    switch (what) {
      case 'time':
        pointTimeS = parseXmlDateTime(value);
        break;
      case 'latitude':
        pointLat = parseXmlNumber(value);
        break;
      case 'longitude':
        pointLng = parseXmlNumber(value);
        break;
      case 'lapSeconds': {
        const seconds = parseXmlNumber(value);
        if (seconds > 0) draft.lapSeconds += seconds;
        break;
      }
      case 'lapDistance': {
        const metres = parseXmlNumber(value);
        if (metres > 0) draft.lapDistanceM += metres;
        break;
      }
      case 'id':
        if (Number.isNaN(draft.idTimeS)) draft.idTimeS = parseXmlDateTime(value);
        break;
      case 'notes':
      case 'courseName':
        draft.title ??= tidyText(value) || undefined;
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

      // Several element names mean different things in different places (a lap has a
      // <DistanceMeters> total, a trackpoint a running <DistanceMeters>; devices, authors and
      // course points have a <Name>; a course lap has Begin/EndPosition), hence the parent checks.
      switch (name) {
        case 'Activity':
        case 'Course':
          finishDraft();
          draft = {
            isCourse: name === 'Course',
            sportLabel: attrs.Sport ?? attrs.sport,
            title: undefined,
            idTimeS: NaN,
            firstLapStartS: NaN,
            firstPointTimeS: NaN,
            segments: [],
            looseTimes: [],
            pointCount: 0,
            lapDistanceM: 0,
            lapSeconds: 0,
          };
          break;
        case 'Lap':
          if (draft && Number.isNaN(draft.firstLapStartS)) {
            draft.firstLapStartS = parseXmlDateTime(attrs.StartTime);
          }
          break;
        case 'Track':
          if (draft) {
            commitPoint();
            finishSegment();
            segment = new SegmentBuilder();
          }
          break;
        case 'Trackpoint':
          if (draft) {
            commitPoint();
            inPoint = true;
            pointLat = NaN;
            pointLng = NaN;
            pointTimeS = NaN;
          }
          break;
        case 'Time':
          if (inPoint && parent === 'Trackpoint') capture = 'time';
          break;
        case 'LatitudeDegrees':
          if (inPoint && parent === 'Position') capture = 'latitude';
          break;
        case 'LongitudeDegrees':
          if (inPoint && parent === 'Position') capture = 'longitude';
          break;
        case 'TotalTimeSeconds':
          if (draft && parent === 'Lap') capture = 'lapSeconds';
          break;
        case 'DistanceMeters':
          if (draft && parent === 'Lap') capture = 'lapDistance';
          break;
        case 'Id':
          if (draft && parent === 'Activity') capture = 'id';
          break;
        case 'Notes':
          if (draft && !draft.isCourse && parent === 'Activity') capture = 'notes';
          break;
        case 'Name':
          if (draft && draft.isCourse && parent === 'Course') capture = 'courseName';
          break;
        default:
          break;
      }
    },

    leave(name) {
      if (capture !== '') endCapture();
      switch (name) {
        case 'Trackpoint':
          commitPoint();
          break;
        case 'Track':
          commitPoint();
          finishSegment();
          break;
        case 'Activity':
        case 'Course':
          finishDraft();
          break;
        default:
          break;
      }
    },

    text(chunk) {
      if (capture !== '') captured = captured === '' ? chunk : captured + chunk;
    },
  });

  // A file that stops in the middle of a trackpoint (interrupted upload, crashed recorder) may be
  // missing that point's position or time: drop the half-read point, keep everything before it.
  inPoint = false;
  finishDraft();

  // A course is a route someone planned to follow, not something that happened, so courses only
  // matter for files that contain nothing else (a course exported from a route planner).
  const drafts = activities.length > 0 ? activities : courses;
  const result = drafts.map(toActivity);
  const only = result.length === 1 ? result[0] : undefined;
  if (only && only.name === undefined) {
    const fromFile = nameFromFileName(fileName);
    if (fromFile !== undefined) only.name = fromFile;
  }
  return result;
}

function toActivity(draft: Draft): ParsedActivity {
  const activity: ParsedActivity = { segments: draft.segments, detail: 'full' };

  if (draft.title !== undefined && draft.title.length <= MAX_NAME_LENGTH) {
    activity.name = detachString(draft.title);
  }

  // "Other" (which many apps write for everything) and unknown values come back undefined and
  // leave the decision to the engine; so does a course, which has no Sport attribute at all.
  const sport = sportFromLabel(draft.sportLabel);
  if (sport !== undefined) activity.sport = sport;

  if (draft.isCourse) {
    // A course is a plan, but the format demands a time on every point, so planners make them
    // up: a schedule at the pace asked for, starting at the moment of export or at a fixed date
    // (1 January 2010 is a favourite). None of it says when anybody was here, so a course is
    // handed on as a route without times and without a date.
    for (const segment of activity.segments) delete segment.time;
  } else {
    // <Id> is, by convention, the start time of the activity and doubles as its identifier. Each
    // of the three is only believed if it can be the time of a recording (see `settleTimes`): a
    // damaged <Id> gives way to the lap, and that to the first trackpoint.
    settleTimes(activity, {
      stated: [draft.idTimeS * 1000, draft.firstLapStartS * 1000, draft.firstPointTimeS * 1000],
      loose: draft.looseTimes,
    });
  }

  // The finiteness test is for sums that overflow: two laps of 1e308 m are each a (silly) number,
  // their total is Infinity, and that must not be handed on as a distance.
  if (draft.lapDistanceM > 0 && Number.isFinite(draft.lapDistanceM)) {
    activity.distanceM = draft.lapDistanceM;
  }
  if (draft.lapSeconds > 0 && Number.isFinite(draft.lapSeconds)) {
    activity.durationS = draft.lapSeconds;
  }
  return activity;
}
