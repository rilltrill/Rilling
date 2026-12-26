import { makeLocalProjection, unwrapLongitudes } from '../core/geo/measure';
import { decodeTrack, loopCacheKey } from '../core/keys';
import type {
  Activity,
  ActivityContribution,
  ActivityLoops,
  LngLat,
  LoopParams,
} from '../core/types';
import type { Settings, Units } from '../data/settings';
import { SPORT_LABEL, SPORT_PLURAL, areaText, formatArea, shortLengthText } from './format';

/** What a run did for the territory, in words. The point of this app is never to leave that a mystery. */
export interface Verdict {
  /** claimed: added ground · held: loops, but nothing new · none: no loop · off: does not count · pending */
  state: 'claimed' | 'held' | 'none' | 'off' | 'pending';
  /** A few words for lists. */
  short: string;
  /** A sentence or two for the run's card. */
  detail: string;
  /** True when "close the loop by hand" is worth offering: pressing it would add ground. */
  canForceClose: boolean;
}

/**
 * What "Start and finish" in Settings does, as the hint under that slider. It stands here, next
 * to the sentences that report the same rule on a run's card ("... were not joined: that is more
 * than a quarter of ..."), so that the two are read, changed and tested together.
 *
 * Two things it has to keep saying as the loop finder does them. What is run there and back (a
 * warm-up up the street) is no part of the way the line stands in for, so it earns no longer a
 * line. And the last stretch is joined to a street whenever the line between the ends is not
 * drawn, also when the finish is further from the start than the distance set: a lap of a park
 * at the far end of a street.
 */
export const START_FINISH_HINT =
  'Finish within this distance of where you started and the loop is closed for you with a straight line. The line may be at most a quarter as long as the way it stands in for: the whole route, not counting what you ran there and back, or a shorter way back where the route has one (you came back past your front door, say). When that line is not drawn, wherever you finished, the last stretch straight on to ground you had already covered can be joined instead, up to half this distance.';

export function explainRun(
  activity: Activity,
  loops: ActivityLoops | undefined,
  contribution: ActivityContribution | undefined,
  settings: Settings,
): Verdict {
  const u = settings.units;
  if (activity.excluded) {
    return {
      state: 'off',
      short: 'Not counted',
      detail: 'You set this one aside, so it claims no territory.',
      canForceClose: false,
    };
  }
  if (!settings.countedSports.includes(activity.sport)) {
    const what = SPORT_PLURAL[activity.sport];
    // With no times in the file there is no pace to guess from: "Run" is only the fallback.
    const guess = activity.durationS ? 'The type was guessed from the pace' : 'The type is a guess';
    return {
      state: 'off',
      short: 'Not counted',
      detail: `${what} do not claim territory at the moment. ${
        activity.sportGuessed
          ? `${guess}; correct it below if it is wrong, or`
          : 'Change the type below, or'
      } switch ${what.toLowerCase()} on in Settings.`,
      canForceClose: false,
    };
  }
  if (!loops || loops.key !== loopCacheKey(activity, settings.loopParams)) {
    return { state: 'pending', short: '…', detail: 'Looking for loops…', canForceClose: false };
  }

  const preview = sourceNote(activity);
  const rules = settings.loopParams;
  const offer = worthClosing(activity, loops, rules);

  if (!loops.polygons.length) {
    // Ground the route did go round, but which is smaller than the smallest loop that counts.
    const small = loops.tooSmallM2 ? smallText(loops.tooSmallM2, rules.minAreaM2, u) : '';
    const nothing = `the route never goes all the way round ${narrowText(rules.gapM, u)}`;
    let why: string;
    // True when the two ends are the reason: what the route goes round on the way is an aside.
    let ends = false;
    if (activity.forceClose) {
      const joined = activity.hiddenEnds ? 'its ends joined' : 'finish joined to start';
      why = small
        ? `Even with ${joined}, the route only goes round ${small}.`
        : `Even with ${joined}, ${nothing}.`;
    } else if (loops.unjoined && (loops.byHandM2 ?? 0) > 0) {
      // The ends were left apart, and a line between them would enclose ground: that is why
      // there is no loop. (Whether it is also worth offering is another matter: see worthClosing.)
      why = apartText(activity, loops, settings);
      ends = true;
    } else if (small) {
      why = `The route goes round ${small}.`;
    } else {
      // Also where the ends were left apart: a line between them would enclose nothing either.
      why = `${nothing[0]!.toUpperCase()}${nothing.slice(1)}.`;
    }
    if (ends && small) why += ` On the way the route goes round ${small}.`;
    return {
      state: 'none',
      short: 'No loop',
      detail: `${why}${offer ? ' If you did go all the way round, you can close it by hand.' : ''}${preview}`,
      canForceClose: offer,
    };
  }

  const n = loops.polygons.length;
  // A ride mistaken for a run claims ground it should not; say so where it would matter. (The
  // type is a guess both when the file names none and when it names one that no runner could
  // have recorded, so nothing is said about what the file says.)
  const guessed = activity.sportGuessed
    ? ` The type "${SPORT_LABEL[activity.sport]}" is a guess${
        activity.durationS ? ' from the pace' : ''
      }, which you can correct below.`
    : '';
  const closed = endsText(activity, loops, settings, offer);
  if (!contribution) {
    return {
      state: 'pending',
      short: '…',
      detail: 'Adding it to your territory…',
      canForceClose: false,
    };
  }
  const count = n === 1 ? 'One loop' : `${n} loops`;
  if (contribution.gainedM2 <= 0) {
    return {
      state: 'held',
      short: 'Nothing new',
      detail: `${count} around ${areaText(loops.areaM2, u)}, all of it ground you already held.${closed}${preview}${guessed}`,
      canForceClose: offer,
    };
  }
  const gained = contribution.gainedM2;
  const extra = gained - loops.areaM2;
  let what: string;
  if (extra > Math.max(50, loops.areaM2 * 0.01)) {
    // Territory closes up narrow gaps: between this run's loops and ground held before, between
    // its own loops, in a notch of one loop. Which of these it was is not known here, and neither
    // is how the gain splits between new ground inside the loops and the gaps (part of a loop
    // may have been held already). So the total is stated, and the rule.
    const [around, total] = areaPair(loops.areaM2, gained, u);
    what = `${count} around ${around}. It added ${
      total === around ? 'a little more than that' : total
    }: gaps under ${shortLengthText(rules.gapM, u)} wide, such as a street, are filled in.`;
  } else if (gained >= loops.areaM2 * 0.995) {
    what = `${count} around ${areaText(loops.areaM2, u)}, all of it new ground.`;
  } else {
    const [around, fresh] = areaPair(loops.areaM2, gained, u);
    what =
      fresh === around
        ? `${count} around ${around}, nearly all of it new ground.`
        : `${count} around ${around}; ${fresh} of that was new ground.`;
  }
  return {
    state: 'claimed',
    short: `+${areaText(gained, u)}`,
    detail: `${what}${closed}${preview}${guessed}`,
    canForceClose: offer,
  };
}

/**
 * Whether closing by hand is worth offering. The loop finder works out what a straight line from
 * finish to start would add (`byHandM2`); with nothing to add there is nothing to offer, whatever
 * else the route encloses. One rule for runs with and without loops, taken from the route as the
 * loop finder measured it and never from the distance the source reported.
 *
 * Ends within the finish setting are near each other by the user's own rule, and the offer stands
 * whenever the line adds ground. Beyond it the route has to look like a loop with a piece
 * missing, not like a way from A to B with a bend in it. The piece that is missing is the part of
 * the line that does not run back along the route: all of it for three sides of a block, the
 * last 140 m for a lap of a park at the end of a street that stops 140 m short of the street,
 * however long the street. The ground the line would add must be at least two fifths of the
 * square on that piece, which is ground at least two fifths as deep, on average, as the piece is
 * long. (Half as deep is what is meant; the ground that counts is a few metres smaller all round
 * than the block run round, and a third side may stop a little short.) Three sides of a block
 * twice as long as it is deep pass; a river bend, an L, half a circle do not.
 *
 * One thing is taken off what the line adds first: the strip between the line and ground the run
 * already has (`stripBeside`). A line that passes a lap of a park ten metres off moves the edge
 * of that lap out to itself, which is more ground and no loop. Nothing is taken off for the
 * part of the line that merely runs along the route: with no ground of the run beside it there
 * is none to gain there, and a deduction by the metre refused the park lap for the length of the
 * street it lies on.
 *
 * A run with an end joined to a street (`joins`) has its loop, and the line between its two ends
 * was left out. Where those ends are near each other (`passed`) that line would cut the corner
 * the join avoids, and is not offered. Where they are not (`far`, `long`), `byHandM2` is what the
 * line adds on top of what the joins closed, and it is offered by the rule for ends beyond the
 * finish setting: a second loop that is missing a piece is worth a button like the first.
 */
function worthClosing(activity: Activity, loops: ActivityLoops, rules: LoopParams): boolean {
  if (activity.forceClose || !loops.unjoined || loops.bridge) return false;
  const joined = !!loops.joins?.length;
  if (joined && loops.unjoined === 'passed') return false;
  const adds = loops.byHandM2 ?? 0;
  if (adds <= 0) return false;
  if (loops.unjoined !== 'far' && !joined) return true;
  const gap = loops.endGapM;
  if (adds >= OPEN_LOOP_SHARE * gap ** 2) return true;
  // Only now is the route itself looked at. "Along the route" is within half the narrowest width
  // that counts: nothing between the line and the route can be ground there by itself.
  const near = Math.max(rules.gapM, 20) / 2;
  const along = gap * alongShare(activity, near);
  const piece = gap - along;
  if (!(along > 0 && piece > 0 && adds >= OPEN_LOOP_SHARE * piece ** 2)) return false;
  return adds - stripBeside(activity, loops, rules.gapM) >= OPEN_LOOP_SHARE * piece ** 2;
}

/**
 * See `worthClosing`: the least a line beyond the finish setting must add, as a share of the
 * square on the missing piece.
 */
const OPEN_LOOP_SHARE = 0.4;

/**
 * See `alongShare`: how long the line has to stay beside the route to count as running along it,
 * in times the distance that counts as beside. (A route that leaves the line at an angle of 30
 * degrees or more is not beside it for this long. A diagonal across a long block is, at both of
 * its ends, and a higher figure loses that to a few metres of GPS wobble.)
 */
const ALONG_RUN = 2;

/** Per track: the distance that counted as "along" when it was last asked for, and the answer. */
const alongShares = new WeakMap<readonly string[], [nearM: number, share: number]>();

/**
 * The straight line from finish to start as a ruler: its length, and for any point how far along
 * the line it lies (from the start) and how far to the side of it, in metres. Null for a track
 * without two ends.
 */
function lineFrame(
  segments: LngLat[][],
): { length: number; place: (p: LngLat) => [along: number, aside: number] } | null {
  const start = segments[0]?.[0];
  const last = segments[segments.length - 1];
  const finish = last?.[last.length - 1];
  if (!start || !finish) return null;
  const proj = makeLocalProjection(start);
  const [fx, fy] = proj.toXY(finish);
  const length = Math.hypot(fx, fy);
  if (!(length > 0)) return null;
  return {
    length,
    place: (p) => {
      const [x, y] = proj.toXY(p);
      return [(x * fx + y * fy) / length, (y * fx - x * fy) / length];
    },
  };
}

/**
 * The share of the straight line from finish to start that runs along the route: that has some
 * of the route within `nearM` beside it, for at least `ALONG_RUN` times that distance on end. (A
 * stretch of the route covers the piece of the line it lies beside, so a street that crosses the
 * line covers next to nothing of it. Every route is beside the line where it leaves it, at the
 * two ends, for a few metres: that is not running along it, and without the least length it
 * would make the missing piece of any route a little shorter than the line.) Tracks never change
 * once stored, so the answer is kept per track.
 */
function alongShare(activity: Pick<Activity, 'track'>, nearM: number): number {
  const known = alongShares.get(activity.track);
  if (known && known[0] === nearM) return known[1];
  const segments = unwrapLongitudes(decodeTrack(activity)).filter((s) => s.length > 0);
  const frame = lineFrame(segments);
  let share = 0;
  if (frame) {
    const { length, place } = frame;
    const beside: [number, number][] = [];
    for (const segment of segments) {
      let [t0, d0] = place(segment[0]!);
      for (let i = 1; i < segment.length; i++) {
        const [t1, d1] = place(segment[i]!);
        // The part of this stretch that is within `nearM` of the line, as fractions of it.
        let from = 0;
        let to = Math.abs(d0) <= nearM ? 1 : -1;
        if (d0 !== d1) {
          const a = (-nearM - d0) / (d1 - d0);
          const b = (nearM - d0) / (d1 - d0);
          from = Math.max(0, Math.min(a, b));
          to = Math.min(1, Math.max(a, b));
        }
        if (to > from) {
          const a = t0 + from * (t1 - t0);
          const b = t0 + to * (t1 - t0);
          const lo = Math.max(0, Math.min(a, b));
          const hi = Math.min(length, Math.max(a, b));
          if (hi > lo) beside.push([lo, hi]);
        }
        [t0, d0] = [t1, d1];
      }
    }
    // The pieces joined up where they meet or overlap; those long enough count.
    beside.sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let from = 0;
    let reach = -1;
    const count = () => {
      if (reach - from >= ALONG_RUN * nearM) covered += reach - from;
    };
    for (const [lo, hi] of beside) {
      if (lo > reach) {
        count();
        from = lo;
      }
      if (hi > reach) reach = hi;
    }
    count();
    share = Math.min(1, covered / length);
  }
  alongShares.set(activity.track, [nearM, share]);
  return share;
}

/** See `stripBeside`: the line from finish to start is looked at in steps of this length, metres. */
const STRIP_STEP_M = 2;

/**
 * How much ground a straight line from finish to start would add merely by passing ground the
 * run already encloses: the strip between the line and the edge of that ground, wherever the two
 * are within the near-miss distance of each other (the loop finder fills what lies between two
 * parts of a route that near). It is the edge of a loop moving out to the line, and no sign of a
 * loop with a piece missing. Nothing for a run without loops, and next to nothing where the
 * line lies on the edge itself (a street along a block that was lapped). In m², taken a little
 * on the generous side: the strip is measured to the nearest edge whichever side it is on.
 */
function stripBeside(
  activity: Pick<Activity, 'track'>,
  loops: ActivityLoops,
  gapM: number,
): number {
  if (!loops.polygons.length) return 0;
  const frame = lineFrame(unwrapLongitudes(decodeTrack(activity)).filter((s) => s.length > 0));
  if (!frame) return 0;
  const { length, place } = frame;
  // For each step of the line, the nearest edge of the run's ground beside it.
  const nearest = new Float64Array(Math.ceil(length / STRIP_STEP_M)).fill(Infinity);
  for (const polygon of loops.polygons) {
    for (const ring of polygon) {
      let [t0, d0] = place(ring[0]!);
      for (let i = 1; i < ring.length; i++) {
        const [t1, d1] = place(ring[i]!);
        const lo = Math.max(0, Math.ceil(Math.min(t0, t1) / STRIP_STEP_M - 0.5));
        const hi = Math.min(nearest.length - 1, Math.floor(Math.max(t0, t1) / STRIP_STEP_M - 0.5));
        for (let step = lo; step <= hi; step++) {
          const t = (step + 0.5) * STRIP_STEP_M;
          const aside = Math.abs(d0 + ((d1 - d0) * (t - t0)) / (t1 - t0));
          if (aside < nearest[step]!) nearest[step] = aside;
        }
        [t0, d0] = [t1, d1];
      }
    }
  }
  let strip = 0;
  for (const aside of nearest) if (aside <= gapM) strip += aside * STRIP_STEP_M;
  return strip;
}

/**
 * A route as Strava gave it, in the words that are said last on the card: that it is a simplified
 * preview, or, where Strava left the start or the finish of the run out of it (`hiddenEnds`),
 * that it did and where they are to be had. A loop that closes in the part left out is found
 * there, or made by closing the run by hand where that is offered. (In no more words than are
 * said of a preview that has both its ends, so that the card of such a run is no longer.)
 */
function sourceNote(activity: Activity): string {
  const preview = activity.trackDetail === 'summary';
  const hidden = activity.hiddenEnds;
  if (!hidden) {
    return preview
      ? ' This route is the simplified preview Strava provides, so edges are approximate.'
      : '';
  }
  const [part, it] = hidden === 'both' ? ['the start and finish', 'both'] : [`the ${hidden}`, 'it'];
  return ` Strava’s ${preview ? 'preview' : 'route'} lacks ${part}; your Strava export has ${it}.`;
}

/**
 * What the two ends of the route are called. Of a route that came without its start or its
 * finish the card knows the ends of the line, not where the run began and stopped.
 */
function endsOf(activity: Activity): string {
  return activity.hiddenEnds ? 'the route’s ends' : 'finish and start';
}

/**
 * Why finish and start were left apart, as the loop finder gives the reason. Nothing is worked
 * out again here: `long` and `passed` are both the quarter rule, measured against the whole route
 * in one case and against the shorter way the route itself takes between the two in the other.
 *
 * A route that came without its start or its finish is not the whole route, so a quarter of it
 * explains nothing: of such a route only the distance is given as a reason, where that is the
 * reason. (What is missing, and what to do about it, is said by `sourceNote`.) Its own reason,
 * `hidden`, is three in the loop finder (the run itself ended far from where it began, an end
 * was cut on a street run twice, the missing part is much longer than a line between the ends):
 * the card says the one thing that is true of each, that what was left out may lead elsewhere.
 */
function apartText(activity: Activity, loops: ActivityLoops, settings: Settings): string {
  const u = settings.units;
  const gap = loops.endGapM;
  const snap = settings.loopParams.finishSnapM;
  const ends = activity.hiddenEnds ? 'The route’s ends' : 'Start and finish';
  if (loops.unjoined === 'far') {
    if (snap <= 0) {
      return `${ends}, ${shortLengthText(gap, u)} apart, were not joined: that is switched off (“Start and finish” in Settings).`;
    }
    const pair = lengthPair(gap, snap, u);
    // So far apart that the limit would have to be written in another unit: it explains nothing.
    if (!pair) return `${ends} are ${shortLengthText(gap, u)} apart, too far to be joined for you.`;
    const [apart, limit] = pair;
    return `${ends}, ${apart === limit ? `just over ${apart}` : apart} apart, were not joined: the limit is ${limit}.`;
  }
  if (activity.hiddenEnds) {
    const why = loops.unjoined === 'hidden' ? ': what Strava left out may lead elsewhere' : '';
    return `${ends}, ${shortLengthText(gap, u)} apart, were not joined${why}.`;
  }
  return `${ends}, ${shortLengthText(gap, u)} apart, were not joined: that is more than a quarter of ${
    loops.unjoined === 'long' ? 'the whole route' : 'the way between them along the route'
  }.`;
}

/**
 * What became of the two ends of a run that did claim ground: the lines that were added to close
 * it, or, where the ends were left apart and a line between them would add ground worth offering,
 * that they were, with the offer to close the run by hand. (A loop elsewhere on the route says
 * nothing about the route as a whole: a lap of a park on the way does not close the way itself.)
 */
function endsText(
  activity: Activity,
  loops: ActivityLoops,
  settings: Settings,
  offer: boolean,
): string {
  const u = settings.units;
  const gap = loops.endGapM;
  const between = `between ${endsOf(activity)}`;
  // The map draws these lines broken into dashes, where they are long enough on screen for that:
  // a short one in a long run shows as a single stub until the map is moved in. So no more is
  // said than that the line is there.
  const drawn = '(drawn on the map)';
  if (activity.forceClose) {
    // Closed by hand over next to nothing: there is no line to speak of.
    const line = loops.bridge !== null && gap >= 0.5;
    const lost = -(loops.byHandM2 ?? 0);
    if (lost > 0) {
      // The line took the place of a join that closed more: undoing gives that back. The loop
      // finder's figure is the difference of two areas and good to a few parts in a hundred.
      const about = Number(lost.toPrecision(2));
      return ` You closed this one by hand, but it would enclose about ${areaText(about, u)} more without that.`;
    }
    if (loops.byHandM2 === 0) {
      // Asking for the line made no difference to the ground. Within the finish setting the line
      // may be one that would be drawn anyway (the run was closed by hand under a lower setting,
      // say), and the loop may exist only through it: so the ends are said to be joined, and of
      // the asking only that it is not needed, in as many words as the sentence below. Beyond
      // the setting the line is there because it was asked for and for no other reason, and it
      // is the line that added nothing.
      if (line && gap <= settings.loopParams.finishSnapM)
        return ` ${activity.hiddenEnds ? 'The route’s ends' : 'Finish and start'} are joined on the map; closing by hand is not needed.`;
      return ' You closed this one by hand, but that added no ground to speak of.';
    }
    if (!line) return '';
    // A run that came without its start or finish gets, when it is closed by hand, the lines to
    // a street that a whole run would have got as well: they are on the map, so they are told.
    const joins = loops.joins ?? [];
    if (joins.length) {
      const lengths = joins.map((j) => shortLengthText(j.lengthM, u));
      const gaps =
        joins.length === 1
          ? `so was a ${lengths[0]} gap`
          : `so were gaps of ${lengths.join(' and ')}`;
      return ` You closed this one by hand: the ${shortLengthText(gap, u)} ${between} was joined with a straight line, and ${gaps} to ground the route covers at another time (${joins.length === 1 ? 'both' : 'all'} drawn on the map).`;
    }
    return ` You closed this one by hand: the ${shortLengthText(gap, u)} ${between} was joined with a straight line ${drawn}.`;
  }
  if (loops.bridge) {
    return ` The ${shortLengthText(gap, u)} ${between} was joined with a straight line ${drawn}.`;
  }
  // A join goes straight on from its end to ground the route covers at another time, and is
  // never drawn from an end that already lies on such ground: the end did stop short of it.
  // (With a join the run has a loop, and what the line between the two ends would add is more:
  // where that is offered, the offer is all that is said of it.)
  const more = offer ? ' If you went round more, you can close it by hand.' : '';
  const finish = loops.joins?.find((j) => j.end === 'finish');
  const start = loops.joins?.find((j) => j.end === 'start');
  if (finish && start) {
    // With the offer to follow, the two joins are told in fewer words: no card gets longer.
    if (offer) {
      return ` Both ends were joined to ground you covered at another time with straight lines ${drawn}.${more}`;
    }
    const [first, last] = lengthPair(start.lengthM, finish.lengthM, u) ?? [
      shortLengthText(start.lengthM, u),
      shortLengthText(finish.lengthM, u),
    ];
    return ` The recording starts ${first} from ground you covered later and stops ${last} short of ground you had already covered; both gaps were joined with straight lines ${drawn}.`;
  }
  if (finish) {
    return ` You stopped ${shortLengthText(finish.lengthM, u)} short of ground you had already covered; that gap was joined with a straight line ${drawn}.${more}`;
  }
  if (start) {
    return ` The recording starts ${shortLengthText(start.lengthM, u)} from ground you covered later; that gap was joined with a straight line ${drawn}.${more}`;
  }
  // Left apart. Only worth a sentence with the offer: a run from one town to the next is not a
  // loop that failed to close, and neither is one whose ends a line would join to no effect.
  if (!offer) return '';
  return ` ${apartText(activity, loops, settings)}${more}`;
}

/** The ground a route went round that is too small to count, against the size that would. */
function smallText(tooSmallM2: number, minAreaM2: number, u: Units): string {
  const [found, least] = areaPair(tooSmallM2, minAreaM2, u);
  // Written out, the two can read the same: 2.4996 ha against 2.50 ha.
  return `${found === least ? `just under ${least}` : found}, and loops smaller than ${least} are left out (“Smallest loop” in Settings)`;
}

/**
 * The narrowest ground that can count: a little more than the "near misses" distance, and never
 * less than about 21 m (`MIN_WIDTH_M` in the loop finder, plus the metre it adds). A route that
 * encloses nothing may still have gone round something narrower: an out-and-back on two
 * pavements, a lap of a block no wider than this.
 */
function narrowText(gapM: number, u: Units): string {
  const width = `anything wider than about ${shortLengthText(Math.max(gapM, 20) + 1, u)}, the least that counts`;
  // Below 20 m the setting no longer decides the width, so there is nothing to point to.
  return gapM >= 20 ? `${width} (“Near misses” in Settings)` : width;
}

// ------------------------------------------------- two quantities that are read against each other

const whole = (n: number): string => Math.round(n).toLocaleString();
const fixed = (n: number, digits: number): string =>
  n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

/**
 * Two lengths in one unit: both in metres (or feet), which they are while the longer one is
 * under a kilometre (a mile). `null` beyond that, where one unit no longer serves both.
 */
function lengthPair(a: number, b: number, u: Units): [string, string] | null {
  const per = u === 'imperial' ? 3.28084 : 1;
  const limit = u === 'imperial' ? 5280 : 1000;
  const unit = u === 'imperial' ? 'ft' : 'm';
  if (!(Math.round(Math.max(a, b) * per) < limit)) return null;
  return [`${whole(a * per)} ${unit}`, `${whole(b * per)} ${unit}`];
}

/** Square metres in each unit `formatArea` writes areas in. */
const M2_PER: Record<string, number> = {
  'm²': 1,
  ha: 10_000,
  'km²': 1_000_000,
  'ft²': 0.09290304,
  acres: 4046.8564224,
  'mi²': 2_589_988.110336,
};

/**
 * Two areas in one unit where that reads well: when each would be written in a unit of its own,
 * both are written in the smaller one's, unless that makes the larger a number too long to take
 * in (a million square metres, a thousand hectares). Then each keeps its own unit.
 */
function areaPair(a: number, b: number, u: Units): [string, string] {
  const own: [string, string] = [areaText(a, u), areaText(b, u)];
  const [small, large] = a <= b ? [a, b] : [b, a];
  const unit = formatArea(small, u).unit;
  const size = M2_PER[unit];
  if (formatArea(large, u).unit === unit || size === undefined) return own;
  const counted = unit === 'm²' || unit === 'ft²';
  const value = large / size;
  if (!(value < (counted ? 1_000_000 : 1_000))) return own;
  const text = `${counted ? whole(value) : fixed(value, value >= 99.95 ? 0 : value >= 9.995 ? 1 : 2)} ${unit}`;
  return a <= b ? [own[0], text] : [text, own[1]];
}
