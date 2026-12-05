import { useMemo, useState } from 'react';
import type { Activity } from '../core/types';
import { selectRun } from '../data/actions';
import { useApp } from '../data/store';
import { explainRun, type Verdict } from './explain';
import { areaText, dayText, distanceText, monthText } from './format';
import { Sheet } from './Sheet';

type Filter = 'all' | 'claimed' | 'none' | 'off';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'claimed', label: 'With loops' },
  { id: 'none', label: 'No loop' },
  { id: 'off', label: 'Not counted' },
];

const PAGE = 150;

interface Row {
  activity: Activity;
  verdict: Verdict;
}

function matches(filter: Filter, verdict: Verdict): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'claimed':
      return verdict.state === 'claimed' || verdict.state === 'held';
    case 'none':
      return verdict.state === 'none';
    case 'off':
      return verdict.state === 'off';
  }
}

const SOURCE_BADGE: Partial<Record<Activity['source'], string>> = {
  strava: 'Strava',
  demo: 'Demo',
};

export function RunsPanel() {
  const activities = useApp((s) => s.activities);
  const loops = useApp((s) => s.loops);
  const contributions = useApp((s) => s.contributions);
  const settings = useApp((s) => s.settings);
  const [filter, setFilter] = useState<Filter>('all');
  const [limit, setLimit] = useState(PAGE);

  const rows = useMemo<Row[]>(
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
    const c: Record<Filter, number> = { all: rows.length, claimed: 0, none: 0, off: 0 };
    for (const r of rows)
      for (const f of ['claimed', 'none', 'off'] as const) if (matches(f, r.verdict)) c[f]++;
    return c;
  }, [rows]);
  const shown = useMemo(() => rows.filter((r) => matches(filter, r.verdict)), [rows, filter]);

  // Month headings, each with the ground gained that month.
  const groups = useMemo(() => {
    const out: { month: string; gained: number; rows: Row[] }[] = [];
    for (const row of shown.slice(0, limit)) {
      const month = monthText(row.activity.startTime);
      let group = out[out.length - 1];
      if (!group || group.month !== month) {
        group = { month, gained: 0, rows: [] };
        out.push(group);
      }
      group.rows.push(row);
      group.gained += contributions.get(row.activity.id)?.gainedM2 ?? 0;
    }
    return out;
  }, [shown, limit, contributions]);

  return (
    <Sheet title="Runs">
      {rows.length === 0 ? (
        <p className="empty">No runs yet. Add some under “Add runs”.</p>
      ) : (
        <>
          <div className="chips" role="group" aria-label="Filter runs">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                className={`chip${filter === f.id ? ' on' : ''}`}
                aria-pressed={filter === f.id}
                onClick={() => {
                  setFilter(f.id);
                  setLimit(PAGE);
                }}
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
                    <button className="run-row" onClick={() => selectRun(activity.id)}>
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
            <button className="btn wide" onClick={() => setLimit(limit + PAGE * 2)}>
              Show older runs ({(shown.length - limit).toLocaleString()} more)
            </button>
          )}
        </>
      )}
    </Sheet>
  );
}
