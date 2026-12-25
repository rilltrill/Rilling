import { useEffect, useSyncExternalStore } from 'react';
import { dismissGain, showGain } from '../data/actions';
import { useApp } from '../data/store';
import { areaText, comparisonText } from './format';
import { IconClose } from './icons';
import { gainRunsText } from './runsList';

/**
 * A screen so low that the banner gives way to an open sheet or card: the style sheet hides it
 * there (`.gain` under this same condition in app.css), or nothing of the sheet could be read.
 * Any screen up to 440 px high, and a touch screen up to 520: not a window of that height on a
 * computer, where the banner shows above a panel as in a taller one.
 */
const LOW_SCREEN =
  '(max-height: 440px), (max-height: 520px) and (hover: none), (max-height: 520px) and (pointer: coarse)';

function useLowScreen(): boolean {
  return useSyncExternalStore(
    (changed) => {
      if (typeof matchMedia !== 'function') return () => undefined;
      const low = matchMedia(LOW_SCREEN);
      low.addEventListener('change', changed);
      return () => low.removeEventListener('change', changed);
    },
    () => typeof matchMedia === 'function' && matchMedia(LOW_SCREEN).matches,
  );
}

/** The little moment of triumph after new runs added ground. */
export function GainBanner() {
  const gain = useApp((s) => s.gain);
  const units = useApp((s) => s.settings.units);
  // Its seconds count only while it can be seen. Where it has given way to a sheet or a card it
  // waits, and has its time once that is closed: a phone held sideways imports runs with the
  // Add runs sheet open, and the banner would be over before anyone saw it.
  const somethingOpen = useApp((s) => s.panel !== 'none' || s.selectedId !== null);
  const outOfSight = useLowScreen() && somethingOpen;
  useEffect(() => {
    if (!gain || outOfSight) return;
    const timer = setTimeout(dismissGain, 14_000);
    return () => clearTimeout(timer);
  }, [gain, outOfSight]);
  const area = gain ? `+${areaText(gain.areaM2, units)}` : '';
  const from = gain ? gainRunsText(gain.runs, gain.imported) : '';
  const picture = gain ? comparisonText(gain.areaM2) : null;
  return (
    <>
      {/* Always on the page, so that a screen reader notices the moment the words arrive. */}
      <p className="sr-only" role="status">
        {gain ? `${area} of new ground${from ? ` ${from}` : ''}.` : ''}
      </p>
      {gain && (
        <div className="gain">
          <div className="gain-text">
            <span>
              <strong>{area}</strong> of new ground{from ? ` ${from}` : ''}
              {picture ? ` · ${picture}` : ''}
            </span>
            {gain.ids.length > 0 && (
              <button className="gain-show" onClick={showGain}>
                See it on the map
              </button>
            )}
          </div>
          <button className="icon-btn small" onClick={dismissGain} aria-label="Dismiss">
            <IconClose size={16} />
          </button>
        </div>
      )}
    </>
  );
}
