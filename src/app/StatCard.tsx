import { openPanel } from '../data/actions';
import { useApp } from '../data/store';
import { formatArea, plural } from './format';
import { LogoMark } from './icons';

/** The headline: how much ground is yours. Always visible; opens the statistics. */
export function StatCard() {
  const territory = useApp((s) => s.territory);
  const units = useApp((s) => s.settings.units);
  const runs = useApp((s) => s.activities.length);
  const ready = useApp((s) => s.ready);
  const busy = useApp((s) => s.job !== null);
  const area = formatArea(territory.areaM2, units);
  const withLoops = territory.contributions.length;

  let sub: string;
  if (!ready) sub = 'Loading…';
  else if (runs === 0) sub = 'Add runs to claim your first ground';
  // While loops are still being looked for, "no loops yet" would read as "your territory is gone".
  else if (withLoops === 0 && busy) sub = `Working out the ground of ${plural(runs, 'run')}…`;
  else if (withLoops === 0) sub = `No loops yet in ${plural(runs, 'run')}`;
  else sub = `${plural(territory.loopCount, 'loop')} from ${plural(withLoops, 'run')}`;

  return (
    <button className="statcard glass" onClick={() => openPanel('stats')}>
      <LogoMark size={40} />
      {/* The button is named by what is written on it, so that voice control and screen readers
          agree with the eye; only the hint about what it does is added for screen readers. */}
      <span className="statcard-text">
        <span className="eyebrow">Your territory</span>{' '}
        <span className="statcard-value">
          {area.value} <span className="statcard-unit">{area.unit}</span>
        </span>{' '}
        <span className="statcard-sub">{sub}</span>
        <span className="sr-only">. Open statistics.</span>
      </span>
    </button>
  );
}
