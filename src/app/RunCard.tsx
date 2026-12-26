import { useEffect, useRef, useState } from 'react';
import { ALL_SPORTS, type Activity, type Sport } from '../core/types';
import { removeActivities, selectRun, updateActivity } from '../data/actions';
import { useApp } from '../data/store';
import { explainRun } from './explain';
import { SPORT_LABEL, areaText, dayText, distanceText, durationText } from './format';
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconExternal,
  IconEye,
  IconEyeOff,
  IconLoop,
  IconTrash,
} from './icons';
import { useRunsView } from './panelMemory';
import { RUNS_FILTERS, matchesFilter, neighbour } from './runsList';
import { useSheetFocus } from './Sheet';

/** Everything about one run: what it claimed, why (or why not), and the switches to overrule that. */
export function RunCard({ id }: { id: string }) {
  const activities = useApp((s) => s.activities);
  const loops = useApp((s) => s.loops);
  const contributions = useApp((s) => s.contributions);
  const settings = useApp((s) => s.settings);
  const overRuns = useApp((s) => s.panel === 'runs');
  const { filter } = useRunsView();
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => setConfirmDelete(false), [id]);
  const heading = useRef<HTMLHeadingElement>(null);
  useSheetFocus(heading);

  const index = activities.findIndex((a) => a.id === id);
  const activity = activities[index];
  if (!activity) return null;
  const runLoops = loops.get(id);
  const contribution = contributions.get(id);
  const verdict = explainRun(activity, runLoops, contribution, settings);
  // Opened from a filtered list, the arrows step through that list: someone working through
  // their "No loop" runs should not be handed every run in between.
  const listed =
    overRuns && filter !== 'all' ? RUNS_FILTERS.find((f) => f.id === filter) : undefined;
  const inList = (a: Activity) =>
    !listed ||
    matchesFilter(listed.id, explainRun(a, loops.get(a.id), contributions.get(a.id), settings));
  const newer = neighbour(activities, index, -1, inList);
  const older = neighbour(activities, index, 1, inList);
  const among = listed ? ` in “${listed.label}”` : '';
  const time = durationText(activity.durationS);
  // Fetched through Strava's API: a cache that the next sync would bring straight back, so there
  // is nothing to delete; "Don't count this run" is the way to keep it out. Runs from files
  // (the Strava export among them) are the user's own copies and can be deleted.
  const synced = activity.cachedAt !== undefined;
  const counted = verdict.state !== 'off';

  return (
    <section className="sheet runcard glass" aria-label={`Run: ${activity.name}`}>
      <header className="sheet-head">
        <div className="runcard-title">
          {/* Shown cut to a few lines (a name can run to a paragraph); read out in full. */}
          <h2 ref={heading} tabIndex={-1} title={activity.name}>
            {activity.name}
          </h2>
          <p className="run-meta">
            {activity.startApprox ? 'No recorded date, added ' : ''}
            {dayText(activity.startTime)}, {new Date(activity.startTime).getFullYear()} ·{' '}
            {distanceText(activity.distanceM, settings.units)}
            {time ? ` · ${time}` : ''}
          </p>
        </div>
        <div className="sheet-actions">
          <button
            className="icon-btn"
            disabled={!newer}
            onClick={() => newer && selectRun(newer.id)}
            aria-label={`Newer run${among}`}
            title={`Newer run${among}`}
          >
            <IconChevronLeft size={20} />
          </button>
          <button
            className="icon-btn"
            disabled={!older}
            onClick={() => older && selectRun(older.id)}
            aria-label={`Older run${among}`}
            title={`Older run${among}`}
          >
            <IconChevronRight size={20} />
          </button>
          <button className="icon-btn" onClick={() => selectRun(null)} aria-label="Close">
            <IconClose size={20} />
          </button>
        </div>
      </header>

      <div className="sheet-body">
        <dl className="tiles three">
          <div className="tile">
            <dt>New ground</dt>
            <dd>
              {counted && contribution ? areaText(contribution.gainedM2, settings.units) : '–'}
            </dd>
          </div>
          <div className="tile">
            <dt>Enclosed</dt>
            <dd>
              {runLoops && runLoops.polygons.length
                ? areaText(runLoops.areaM2, settings.units)
                : '–'}
            </dd>
          </div>
          <div className="tile">
            <dt>Loops</dt>
            <dd>{runLoops ? runLoops.polygons.length : '–'}</dd>
          </div>
        </dl>

        <p className={`verdict ${verdict.state}`}>{verdict.detail}</p>

        <div className="runcard-actions">
          {verdict.canForceClose && !activity.forceClose && (
            <button
              className="btn primary"
              onClick={() => void updateActivity(id, { forceClose: true })}
            >
              <IconLoop size={18} /> Close the loop
            </button>
          )}
          {activity.forceClose && (
            <button className="btn" onClick={() => void updateActivity(id, { forceClose: false })}>
              <IconLoop size={18} /> Undo closing by hand
            </button>
          )}
          <button
            className="btn"
            onClick={() => void updateActivity(id, { excluded: !activity.excluded })}
          >
            {activity.excluded ? <IconEye size={18} /> : <IconEyeOff size={18} />}
            {activity.excluded ? 'Count this run' : 'Don’t count this run'}
          </button>
          <label className="select-btn">
            <span className="sr-only">Type of activity</span>
            <select
              value={activity.sport}
              onChange={(e) => void updateActivity(id, { sport: e.target.value as Sport })}
            >
              {ALL_SPORTS.map((sport) => (
                <option key={sport} value={sport}>
                  {SPORT_LABEL[sport]}
                  {sport === activity.sport && activity.sportGuessed ? ' (guessed)' : ''}
                </option>
              ))}
            </select>
          </label>
          {activity.source === 'strava' && activity.externalUrl && (
            <a
              className="strava-link"
              href={activity.externalUrl}
              target="_blank"
              rel="noreferrer noopener"
            >
              View on Strava <IconExternal size={15} />
            </a>
          )}
          {!synced &&
            (confirmDelete ? (
              <button className="btn danger" onClick={() => void removeActivities([id])}>
                <IconTrash size={18} /> Really delete
              </button>
            ) : (
              <button className="btn quiet" onClick={() => setConfirmDelete(true)}>
                <IconTrash size={18} /> Delete
              </button>
            ))}
        </div>
        {synced && <p className="powered">Powered by Strava</p>}
      </div>
    </section>
  );
}
