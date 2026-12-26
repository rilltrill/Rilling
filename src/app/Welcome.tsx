import { loadDemo, openPanel } from '../data/actions';
import { useApp } from '../data/store';
import { connectHealth } from '../sources/health';
import { InstallHint } from './InstallHint';

/** What a first-time visitor sees instead of an empty map. */
export function Welcome() {
  const busy = useApp((s) => s.job !== null);
  // The iPhone app can read Apple Health directly: one tap, and the whole history is in.
  const health = useApp((s) => s.health.available && !s.health.connected);
  // Connected, read, and still no runs: say why, or the screen looks as if nothing happened.
  const healthNote = useApp((s) => {
    const h = s.health;
    if (!h.available || !h.connected || h.checking) return null;
    if (h.error) return 'error';
    if (h.waiting > 0) return 'waiting';
    if (h.unreadable > 0) return 'unreadable';
    if (h.lastCheckAt === null) return null;
    if (h.seen === 0) return 'nothing';
    if (h.withRoute > 0) return null;
    return h.outdoor > 0 ? 'no-routes' : 'no-outdoor';
  });
  return (
    <section className="welcome glass" aria-label="Welcome">
      <h1>
        Your runs.
        <br />
        Your ground.
      </h1>
      <p>
        Run a loop and the ground inside it is yours. Rilling draws that territory from your own
        runs and nobody can take it: no rivals, no leaderboard, no account. A new run can only add
        to it.
      </p>
      <InstallHint />
      {healthNote && (
        <p className="note" role="status">
          {healthNote === 'error' &&
            'Apple Health is connected, but the last read did not work. Add runs shows why.'}
          {healthNote === 'waiting' &&
            'Apple Health has a workout without its route so far. Rilling asks again each time you open it.'}
          {healthNote === 'unreadable' &&
            'Apple Health could not hand over the route of a workout just now. Rilling asks again each time you open it.'}
          {healthNote === 'nothing' &&
            'Apple Health is connected but showed Rilling no workouts: either there are none yet, or reading was not allowed. Add runs says how to allow it.'}
          {healthNote === 'no-routes' &&
            'Apple Health is connected, but none of your outdoor workouts came with a route. Add runs says how to switch routes on.'}
          {healthNote === 'no-outdoor' &&
            'Apple Health is connected, but showed Rilling only workouts without a route to draw: indoor sessions and other sports. An outdoor run with its route will show up here.'}
        </p>
      )}
      <div className="welcome-actions">
        {health && (
          <button className="btn primary" onClick={() => void connectHealth()} disabled={busy}>
            Connect Apple Health
          </button>
        )}
        <button className={health ? 'btn' : 'btn primary'} onClick={() => openPanel('add')}>
          {health ? 'Add runs another way' : 'Add my runs'}
        </button>
        <button className="btn" onClick={() => void loadDemo()} disabled={busy}>
          Try it with demo runs
        </button>
      </div>
      <p className="fineprint">
        Works with Strava, Apple Health and GPX, TCX or FIT files. Everything stays on this device.
      </p>
    </section>
  );
}
