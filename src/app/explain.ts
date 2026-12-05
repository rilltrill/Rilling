import { MAX_BRIDGE_FRACTION, loopCacheKey } from '../core/keys';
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
  /** True when "close the loop by hand" would be a sensible thing to offer. */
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
    return {
      state: 'off',
      short: 'Not counted',
      detail: `${what} do not claim territory at the moment. ${
        activity.sportGuessed
          ? 'The type was guessed from the pace; correct it below if it is wrong, or'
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
    const gap = loops.endGapM;
    const snap = settings.loopParams.finishSnapM;
    let why: string;
    let offer = false;
    if (activity.forceClose) {
      why = 'Even with finish joined to start, the route encloses no ground wider than a street.';
    } else if (gap > snap) {
      why = `You finished ${shortLengthText(gap, u)} from where you started; a loop closes when that gap is ${shortLengthText(snap, u)} or less.`;
      offer = true;
    } else if (gap > MAX_BRIDGE_FRACTION * activity.distanceM && gap > settings.loopParams.gapM) {
      why = `Start and finish are ${shortLengthText(gap, u)} apart, which is too much of a run this short to call it a closed loop.`;
      offer = true;
    } else {
      why =
        'The route never goes all the way round anything: out and back along the same streets encloses no ground.';
    }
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
  const closed = loops.bridge
    ? ` The ${shortLengthText(loops.endGapM, u)} between finish and start was joined with a straight line (dashed on the map).`
    : '';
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
      canForceClose: false,
    };
  }
  const around = `${n === 1 ? 'One loop' : `${n} loops`} around ${areaText(loops.areaM2, u)}`;
  const gained = contribution.gainedM2;
  const extra = gained - loops.areaM2;
  let what: string;
  if (extra > Math.max(50, loops.areaM2 * 0.01)) {
    // Joining a loop to its neighbours also claims the sliver of street between them.
    what = `${around}, all of it new ground, plus ${areaText(extra, u)} of street between it and ground you already held (gaps narrower than ${shortLengthText(settings.loopParams.gapM, u)} are closed up).`;
  } else if (gained >= loops.areaM2 * 0.995) {
    what = `${around}, all of it new ground.`;
  } else {
    what = `${around}; ${areaText(gained, u)} of that was new ground.`;
  }
  return {
    state: 'claimed',
    short: `+${areaText(gained, u)}`,
    detail: `${what}${closed}${preview}${guessed}`,
    canForceClose: false,
  };
}
