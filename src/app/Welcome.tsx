import { loadDemo, openPanel } from '../data/actions';
import { useApp } from '../data/store';
import { connectHealth } from '../sources/health';
import { InstallHint } from './InstallHint';

/** What a first-time visitor sees instead of an empty map. */
export function Welcome() {
  const busy = useApp((s) => s.job !== null);
  // The iPhone app can read Apple Health directly: one tap, and the whole history is in.
  const health = useApp((s) => s.health.available && !s.health.connected);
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
