import { loadDemo, openPanel } from '../data/actions';
import { useApp } from '../data/store';
import { InstallHint } from './InstallHint';

/** What a first-time visitor sees instead of an empty map. */
export function Welcome() {
  const busy = useApp((s) => s.job !== null);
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
        <button className="btn primary" onClick={() => openPanel('add')}>
          Add my runs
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
