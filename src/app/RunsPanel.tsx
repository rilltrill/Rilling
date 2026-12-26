import { useEffect, useMemo } from 'react';
import type { Activity } from '../core/types';
import { selectRun } from '../data/actions';
import { useApp } from '../data/store';
import { explainRun } from './explain';
import { areaText, dayText, distanceText, monthText } from './format';
import { RUNS_PAGE, runJustClosed, setRunsView, useRunsView } from './panelMemory';
import {
  RUNS_FILTERS,
  groupByMonth,
  matchesFilter,
  type RunRow,
  type RunsFilter,
} from './runsList';
import { Sheet } from './Sheet';

const SOURCE_BADGE: Partial<Record<Activity['source'], string>> = {
  strava: 'Strava',
  demo: 'Demo',
};

export function RunsPanel() {
  const activities = useApp((s) => s.activities);
  const loops = useApp((s) => s.loops);
  const contributions = useApp((s) => s.contributions);
  const settings = useApp((s) => s.settings);
  // Filter and length of the list outlive this component: it makes way for a run's card, and
  // has to come back as it was left when the card is closed.
  const { filter, limit } = useRunsView();

  const rows = useMemo<RunRow[]>(
    () =>
      activities.map((activity) => ({
        activity,
        verdict: explainRun(
          activity,
          loops.get(activity.id),
          contributions.get(activity.id),
          settings,
        ),
      })),
    [activities, loops, contributions, settings],
  );
  const counts = useMemo(() => {
    const c: Record<RunsFilter, number> = { all: rows.length, claimed: 0, none: 0, off: 0 };
    for (const r of rows)
      for (const f of ['claimed', 'none', 'off'] as const) if (matchesFilter(f, r.verdict)) c[f]++;
    return c;
  }, [rows]);
  const shown = useMemo(() => rows.filter((r) => matchesFilter(filter, r.verdict)), [rows, filter]);

  // Month headings, each with the ground gained that month.
  const groups = useMemo(
    () => groupByMonth(shown, limit, monthText, (id) => contributions.get(id)?.gainedM2 ?? 0),
    [shown, limit, contributions],
  );

  // Back from a run's card: put the keyboard on that run's row, and bring the row into view if
  // the card's arrows have wandered off to a run further up or down. (Runs after the sheet has
  // put focus on its heading, which is right for a list opened afresh.)
  useEffect(() => {
    const id = runJustClosed();
    if (!id) return;
    for (const row of document.querySelectorAll<HTMLElement>('.sheet .run-row')) {
      if (row.dataset['run'] !== id) continue;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
      break;
    }
  }, []);

  return (
    <Sheet title="Runs" panel="runs">
      {rows.length === 0 ? (
        <p className="empty">No runs yet. Add some under “Add runs”.</p>
      ) : (
        <>
          <div className="chips" role="group" aria-label="Filter runs">
            {RUNS_FILTERS.map((f) => (
              <button
                key={f.id}
                className={`chip${filter === f.id ? ' on' : ''}`}
                aria-pressed={filter === f.id}
                onClick={() => setRunsView({ filter: f.id, limit: RUNS_PAGE })}
              >
                {f.label}
                <span className="chip-count">{counts[f.id].toLocaleString()}</span>
              </button>
            ))}
          </div>
          {shown.length === 0 && <p className="empty">Nothing here.</p>}
          {groups.map((group) => (
            <div key={group.month} className="run-group">
              <h3 className="run-month">
                <span>{group.month}</span>
                {group.gained > 0 && (
                  <span className="run-month-gain">+{areaText(group.gained, settings.units)}</span>
                )}
              </h3>
              <ul className="run-list">
                {group.rows.map(({ activity, verdict }) => (
                  <li key={activity.id}>
                    <button
                      className="run-row"
                      data-run={activity.id}
                      onClick={() => selectRun(activity.id)}
                    >
                      <span className="run-main">
                        <span className="run-name">{activity.name}</span>
                        <span className="run-meta">
                          {activity.startApprox ? 'Undated, added ' : ''}
                          {dayText(activity.startTime)} ·{' '}
                          {distanceText(activity.distanceM, settings.units)}
                          {SOURCE_BADGE[activity.source]
                            ? ` · ${SOURCE_BADGE[activity.source]}`
                            : ''}
                        </span>
                      </span>
                      <span className={`run-verdict ${verdict.state}`}>
                        {verdict.state === 'claimed' && <span className="swatch" />}
                        {verdict.short}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {shown.length > limit && (
            <button
              className="btn wide"
              onClick={() => setRunsView({ limit: limit + RUNS_PAGE * 2 })}
            >
              Show older runs ({(shown.length - limit).toLocaleString()} more)
            </button>
          )}
        </>
      )}
    </Sheet>
  );
}
