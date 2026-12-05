import { useEffect } from 'react';
import { dismissGain } from '../data/actions';
import { useApp } from '../data/store';
import { areaText, comparisonText, plural } from './format';
import { IconClose } from './icons';

/** The little moment of triumph after new runs added ground. */
export function GainBanner() {
  const gain = useApp((s) => s.gain);
  const units = useApp((s) => s.settings.units);
  useEffect(() => {
    if (!gain) return;
    const timer = setTimeout(dismissGain, 14_000);
    return () => clearTimeout(timer);
  }, [gain]);
  if (!gain) return null;
  const picture = comparisonText(gain.areaM2);
  return (
    <div className="gain" role="status">
      <div>
        <strong>+{areaText(gain.areaM2, units)}</strong> of new ground from{' '}
        {plural(gain.runs, 'run')}
        {picture ? <span className="gain-sub"> · {picture}</span> : null}
      </div>
      <button className="icon-btn small" onClick={dismissGain} aria-label="Dismiss">
        <IconClose size={16} />
      </button>
    </div>
  );
}
