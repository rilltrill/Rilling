import { useEffect } from 'react';
import { dismissGain, showGain } from '../data/actions';
import { useApp } from '../data/store';
import { areaText, comparisonText } from './format';
import { IconClose } from './icons';
import { gainRunsText } from './runsList';

/** The little moment of triumph after new runs added ground. */
export function GainBanner() {
  const gain = useApp((s) => s.gain);
  const units = useApp((s) => s.settings.units);
  useEffect(() => {
    if (!gain) return;
    const timer = setTimeout(dismissGain, 14_000);
    return () => clearTimeout(timer);
  }, [gain]);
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
