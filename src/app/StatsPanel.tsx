import { useMemo } from 'react';
import { isCounted, selectRun } from '../data/actions';
import { useApp } from '../data/store';
import { GrowthChart, MonthlyChart, type GrowthPoint, type MonthBar } from './charts';
import { areaText, comparisonText, dateText, formatArea, formatDistance } from './format';
import { Sheet } from './Sheet';

const MONTHS_SHOWN = 12;

export function StatsPanel() {
  const activities = useApp((s) => s.activities);
  const territory = useApp((s) => s.territory);
  const settings = useApp((s) => s.settings);
  const units = settings.units;
  const now = useMemo(() => Date.now(), [territory]);

  const points = useMemo<GrowthPoint[]>(() => {
    const byId = new Map(activities.map((a) => [a.id, a]));
    const out: GrowthPoint[] = [];
    for (const c of territory.contributions) {
      const a = byId.get(c.activityId);
      if (a)
        out.push({
          id: a.id,
          t: a.startTime,
          name: a.name,
          gainedM2: c.gainedM2,
          totalM2: c.totalAfterM2,
        });
    }
    return out;
  }, [activities, territory]);

  const months = useMemo<MonthBar[]>(() => {
    const today = new Date(now);
    const out: MonthBar[] = [];
    for (let i = MONTHS_SHOWN - 1; i >= 0; i--) {
      out.push({
        t: new Date(today.getFullYear(), today.getMonth() - i, 1).getTime(),
        gainedM2: 0,
        runs: 0,
      });
    }
    for (const p of points) {
      const d = new Date(p.t);
      const t = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      const bar = out.find((m) => m.t === t);
      if (bar) {
        bar.gainedM2 += p.gainedM2;
        bar.runs++;
      }
    }
    return out;
  }, [points, now]);

  const counted = useMemo(
    () => activities.filter((a) => isCounted(a, settings)),
    [activities, settings],
  );
  const distance = formatDistance(
    counted.reduce((sum, a) => sum + a.distanceM, 0),
    units,
  );
  const top = useMemo(
    () =>
      points
        .slice()
        .sort((a, b) => b.gainedM2 - a.gainedM2)
        .slice(0, 5)
        .filter((p) => p.gainedM2 > 0),
    [points],
  );
  const topMax = top[0]?.gainedM2 ?? 0;
  const area = formatArea(territory.areaM2, units);
  const picture = comparisonText(territory.areaM2);

  return (
    <Sheet title="Statistics" panel="stats">
      {points.length === 0 ? (
        <p className="empty">
          No territory yet. It starts with the first run that goes all the way round something: a
          block, a park, a lake.
          {activities.length > 0 ? ' Open a run in the list to see why it did not count.' : ''}
        </p>
      ) : (
        <>
          <div className="hero">
            <span className="eyebrow">Your territory</span>
            <span className="hero-value">
              {area.value}
              <span className="hero-unit">{area.unit}</span>
            </span>
            {picture && <span className="hero-sub">{picture}</span>}
          </div>

          <dl className="tiles">
            <div className="tile">
              <dt>Loops</dt>
              <dd>{territory.loopCount.toLocaleString()}</dd>
            </div>
            <div className="tile">
              <dt>Runs with loops</dt>
              <dd>
                {points.length.toLocaleString()}
                <span className="tile-note"> of {counted.length.toLocaleString()}</span>
              </dd>
            </div>
            <div className="tile">
              <dt>Separate patches</dt>
              <dd>{territory.regionCount.toLocaleString()}</dd>
            </div>
            <div className="tile">
              <dt>Distance run</dt>
              <dd>
                {distance.value}
                <span className="tile-note"> {distance.unit}</span>
              </dd>
            </div>
          </dl>

          <GrowthChart points={points} units={units} now={now} onPick={selectRun} />
          {months.some((m) => m.gainedM2 > 0) && <MonthlyChart months={months} units={units} />}

          {top.length > 0 && (
            <section className="chart">
              <div className="chart-head">
                <span className="chart-title">Biggest land grabs</span>
                <span className="chart-sub">new ground from a single run</span>
              </div>
              <ol className="rank">
                {top.map((p) => (
                  <li key={p.id}>
                    <button className="rank-row" onClick={() => selectRun(p.id)}>
                      <span className="rank-name">{p.name}</span>
                      <span className="rank-value">{areaText(p.gainedM2, units)}</span>
                      <span className="rank-date">{dateText(p.t)}</span>
                      <span className="rank-track">
                        <span
                          className="rank-bar"
                          style={{ width: `${Math.max(2, (p.gainedM2 / topMax) * 100)}%` }}
                        />
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </>
      )}
    </Sheet>
  );
}
