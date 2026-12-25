import { loopCacheKey } from '../core/keys';
import type { Activity, ActivityContribution, ActivityLoops } from '../core/types';
import type { Settings } from '../data/settings';
import { SPORT_LABEL, SPORT_PLURAL, areaText, shortLengthText } from './format';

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
      detail: 'You set this run aside, so it claims no territory.',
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

  const preview =
    activity.trackDetail === 'summary'
      ? ' This route is the simplified preview Strava provides, so edges are approximate.'
      : '';

  if (!loops.polygons.length) {
    const rules = settings.loopParams;
    const gap = loops.endGapM;
    // Ground the route did go round, but which is smaller than the smallest loop that counts.
    const small = loops.tooSmallM2
      ? `${areaText(loops.tooSmallM2, u)}, and loops smaller than ${areaText(rules.minAreaM2, u)} are left out (“Smallest loop” in Settings)`
      : '';
    // Whether to offer closing by hand, and whether the two ends are the reason there is no loop:
    // they are when a line between them would enclose ground (see `worthClosing`).
    const offer = worthClosing(activity, loops);
    const ends = !!loops.unjoined && (loops.byHandM2 ?? 0) > 0;
    let why: string;
    if (activity.forceClose) {
      why = small
        ? `Even with finish joined to start, the route only goes round ${small}.`
        : 'Even with finish joined to start, the route encloses no ground wider than a street.';
    } else if (ends && loops.unjoined === 'far') {
      // The loop finder says why it left the two ends apart; the reason is not worked out again
      // here, where only the distance the source reported would be at hand.
      why =
        rules.finishSnapM > 0
          ? `You finished ${overText(gap, rules.finishSnapM, u)} from where you started; a loop closes when that gap is ${shortLengthText(rules.finishSnapM, u)} or less.`
          : `You finished ${shortLengthText(gap, u)} from where you started, and joining finish to start is switched off (“Start and finish” in Settings is at zero).`;
    } else if (ends && loops.unjoined === 'long') {
      why = `Start and finish are ${shortLengthText(gap, u)} apart, which is too much of a run this short to call it a closed loop.`;
    } else if (ends) {
      why = `Start and finish are ${shortLengthText(gap, u)} apart, but ${wayRound(loops, u)}: a line between them would cut a corner, not close a loop.`;
    } else if (small) {
      why = `The route goes round ${small}.`;
    } else {
      why =
        'The route never goes all the way round anything wider than a street: out and back along the same streets encloses no ground.';
    }
    if (ends && !activity.forceClose && small) why += ` On the way it goes round ${small}.`;
    return {
      state: 'none',
      short: 'No loop',
      detail: `${why}${offer ? ' If you did go all the way round, you can close it by hand.' : ''}${preview}`,
      canForceClose: offer,
    };
  }

  const n = loops.polygons.length;
  // A ride mistaken for a run claims ground it should not; say so where it would matter.
  const guessed = activity.sportGuessed
    ? ` The file does not say what kind of activity this was: "${SPORT_LABEL[activity.sport]}" is a guess${
        activity.durationS ? ' from the pace' : ''
      }, which you can correct below.`
    : '';
  const ends = endsText(activity, loops, settings);
  const closed = ends.text;
  if (!contribution) {
    return {
      state: 'pending',
      short: '…',
      detail: 'Adding it to your territory…',
      canForceClose: false,
    };
  }
  if (contribution.gainedM2 <= 0) {
    return {
      state: 'held',
      short: 'Nothing new',
      detail: `${n === 1 ? 'One loop' : `${n} loops`} around ${areaText(loops.areaM2, u)}, all of it ground you already held.${closed}${preview}${guessed}`,
      canForceClose: ends.offer,
    };
  }
  const around = `${n === 1 ? 'One loop' : `${n} loops`} around ${areaText(loops.areaM2, u)}`;
  const gained = contribution.gainedM2;
  const extra = gained - loops.areaM2;
  let what: string;
  if (extra > Math.max(50, loops.areaM2 * 0.01)) {
    // Joining a loop to its neighbours also claims the sliver of street between them. How the
    // gain splits between the two is not known here (part of the loop may have been held
    // already), so only the total is stated.
    what = `${around}. It added ${areaText(gained, u)} in all: the new ground inside, plus the street between it and ground you already held (gaps narrower than ${shortLengthText(settings.loopParams.gapM, u)} are closed up).`;
  } else if (gained >= loops.areaM2 * 0.995) {
    what = `${around}, all of it new ground.`;
  } else {
    what = `${around}; ${areaText(gained, u)} of that was new ground.`;
  }
  return {
    state: 'claimed',
    short: `+${areaText(gained, u)}`,
    detail: `${what}${closed}${preview}${guessed}`,
    canForceClose: ends.offer,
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
 * missing, not like a way from A to B with a bend in it: the ground the line would add must be
 * at least half the square on the line, which is ground at least half as deep, on average, as
 * the line is long. Three sides of a block pass; a river bend, an L, half a circle do not.
 */
function worthClosing(activity: Activity, loops: ActivityLoops): boolean {
  if (activity.forceClose || !loops.unjoined || loops.bridge || loops.joins?.length) return false;
  const adds = loops.byHandM2 ?? 0;
  if (adds <= 0) return false;
  return loops.unjoined !== 'far' || adds >= OPEN_LOOP_SHARE * loops.endGapM ** 2;
}

/** See `worthClosing`: the least a line beyond the finish setting must add, as a share of its square. */
const OPEN_LOOP_SHARE = 0.5;

function wayRound(loops: ActivityLoops, u: Settings['units']): string {
  return loops.wayRoundM === undefined
    ? 'the route itself already leads from one to the other by a short way'
    : `the route itself leads from one to the other in about ${shortLengthText(loops.wayRoundM, u)}`;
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
): { text: string; offer: boolean } {
  const u = settings.units;
  const rules = settings.loopParams;
  const gap = loops.endGapM;
  const dashed = '(dashed on the map)';
  if (activity.forceClose) {
    // The line is there because the user asked for it. What it is worth is said of the asking,
    // not of the line: the same line may be one that would have been drawn anyway.
    if (loops.byHandM2 === 0) {
      return {
        text: ' You closed this one by hand, but that added no ground to speak of.',
        offer: false,
      };
    }
    // Closed by hand over next to nothing: there is no line to speak of.
    if (!loops.bridge || gap < 0.5) return { text: '', offer: false };
    return {
      text: ` You closed this one by hand: the ${shortLengthText(gap, u)} between finish and start are joined with a straight line ${dashed}.`,
      offer: false,
    };
  }
  if (loops.bridge) {
    return {
      text:
        gap < 0.5
          ? ''
          : ` The ${shortLengthText(gap, u)} between finish and start was joined with a straight line ${dashed}.`,
      offer: false,
    };
  }
  const finish = loops.joins?.find((j) => j.end === 'finish');
  const start = loops.joins?.find((j) => j.end === 'start');
  if (finish && start) {
    return {
      text: ` The recording starts ${shortLengthText(start.lengthM, u)} from ground you covered later and stops ${shortLengthText(finish.lengthM, u)} short of ground you had already covered; both gaps were joined with straight lines ${dashed}.`,
      offer: false,
    };
  }
  if (finish) {
    return {
      text: ` You stopped ${shortLengthText(finish.lengthM, u)} short of ground you had already covered; that gap was joined with a straight line ${dashed}.`,
      offer: false,
    };
  }
  if (start) {
    return {
      text: ` The recording starts ${shortLengthText(start.lengthM, u)} from ground you covered later; that gap was joined with a straight line ${dashed}.`,
      offer: false,
    };
  }
  // Left apart. Only worth a sentence with the offer: a run from one town to the next is not a
  // loop that failed to close, and neither is one whose ends a line would join to no effect.
  if (!worthClosing(activity, loops)) return { text: '', offer: false };
  const hint = 'If the run went round more than this, you can close it by hand.';
  if (loops.unjoined === 'far') {
    return {
      text:
        rules.finishSnapM > 0
          ? ` Finish and start were left apart: they are ${overText(gap, rules.finishSnapM, u)} from each other, and are joined at ${shortLengthText(rules.finishSnapM, u)} or less. ${hint}`
          : ` Finish and start, ${shortLengthText(gap, u)} from each other, were left apart: joining them is switched off (“Start and finish” in Settings is at zero). ${hint}`,
      offer: true,
    };
  }
  if (loops.unjoined === 'long') {
    return {
      text: ` Finish and start were left apart: they are ${shortLengthText(gap, u)} from each other, which is too much of a run this short. ${hint}`,
      offer: true,
    };
  }
  return {
    text: ` Finish and start, ${shortLengthText(gap, u)} from each other, were left apart: ${wayRound(loops, u)}, so a line between them would cut a corner. ${hint}`,
    offer: true,
  };
}

/** A length that exceeds `limit`, written so that it also reads as more than the limit. */
function overText(m: number, limit: number, units: Settings['units']): string {
  const text = shortLengthText(m, units);
  return text === shortLengthText(limit, units) ? `just over ${text}` : text;
}
