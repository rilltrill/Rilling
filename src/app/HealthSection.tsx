import { useApp } from '../data/store';
import { checkHealth, connectHealth, disconnectHealth, rereadHealth } from '../sources/health';
import { relativeTimeText } from './format';
import { IconSync } from './icons';

/** Where iOS keeps the switches for what an app may read. Worded to hold on every iOS version. */
function WhereToAllow() {
  return (
    <>
      open the <strong>Health</strong> app, tap your picture (top right), then <strong>Apps</strong>{' '}
      → <strong>Rilling</strong>, and switch on <strong>Workouts</strong> and{' '}
      <strong>Workout Routes</strong>
    </>
  );
}

/**
 * Apple Health in the iPhone app: read directly, no export file. Only shown where it exists (the
 * app on a device with Health); on the web the export recipe further down takes its place.
 */
export function HealthSection() {
  const health = useApp((s) => s.health);
  const busy = useApp((s) => s.job !== null);
  if (!health.available) return null;

  if (!health.connected) {
    return (
      <section className="card">
        <h3>Apple Health</h3>
        <p>
          Read your workouts straight from Apple Health on this iPhone: every run, walk, hike and
          ride with its route, whether an Apple Watch recorded it or an app that saves to Health.
          New workouts are picked up each time you open Rilling.
        </p>
        {health.error && <p className="error-text">{health.error}</p>}
        <div className="row">
          <button
            className="btn primary"
            onClick={() => void connectHealth()}
            disabled={busy || health.checking}
          >
            Connect Apple Health
          </button>
        </div>
        <p className="fineprint">
          iOS then asks what Rilling may read: switch on <strong>Workouts</strong> and{' '}
          <strong>Workout Routes</strong>. Rilling only reads them, never changes anything in
          Health, and nothing leaves this iPhone.
        </p>
      </section>
    );
  }

  const read = health.lastCheckAt !== null;
  // Outdoor workouts that are not still being asked for their route: of these it is settled
  // whether they have one.
  const settled = health.outdoor - health.waiting - health.unreadable;
  const count = (n: number) => `${n.toLocaleString()} workout${n === 1 ? '' : 's'}`;
  return (
    <section className="card">
      <h3>Apple Health</h3>
      <p>
        Connected.{' '}
        {health.checking
          ? 'Reading…'
          : read
            ? `Last read ${relativeTimeText(health.lastCheckAt!, Date.now())}.`
            : health.seen > 0
              ? 'The first read is not finished; Check now carries on.'
              : 'Not read yet.'}{' '}
        {health.seen > 0 &&
          `Health has shown ${count(health.seen)} so far, ${health.withRoute.toLocaleString()} with a route.`}
      </p>
      {health.error && <p className="error-text">{health.error}</p>}
      {!health.checking && health.waiting > 0 && (
        <p className="note">
          {health.waiting === 1
            ? 'One workout is in Health without its route so far.'
            : `${health.waiting.toLocaleString()} workouts are in Health without their routes so far.`}{' '}
          A route can arrive a little after its workout; Rilling asks again each time it reads.
        </p>
      )}
      {!health.checking && health.unreadable > 0 && (
        <p className="note">
          {health.unreadable === 1
            ? 'Health could not hand over the route of one workout when Rilling last asked.'
            : `Health could not hand over the routes of ${health.unreadable.toLocaleString()} workouts when Rilling last asked.`}{' '}
          Rilling asks again each time it reads, for a few days; the other workouts are not held up.
        </p>
      )}
      {read && !health.checking && health.seen === 0 && (
        <p className="note">
          <strong>Health showed Rilling no workouts.</strong> Either there are none yet, or reading
          was not allowed; iOS does not tell an app which. To allow it, <WhereToAllow />, then press
          Check now.
        </p>
      )}
      {read && !health.checking && settled > 0 && health.withRoute === 0 && (
        <p className="note">
          <strong>None of your outdoor workouts came with a route.</strong> The likeliest reason is
          that routes are switched off for Rilling: <WhereToAllow />, then press Read everything
          again below.
        </p>
      )}
      {read && !health.checking && health.seen > 0 && health.outdoor === 0 && (
        <p className="note">
          Health has shown Rilling only workouts that have no route to draw: indoor sessions and
          sports other than running, walking, hiking and cycling. An outdoor run recorded with the
          Workout app, or with any app that saves its route to Health, will show up here.
        </p>
      )}
      <div className="row">
        <button
          className="btn primary"
          onClick={() => void checkHealth()}
          disabled={busy || health.checking}
        >
          <IconSync size={18} /> {health.checking ? 'Reading…' : 'Check now'}
        </button>
        <button className="btn quiet" onClick={disconnectHealth} disabled={health.checking}>
          Disconnect
        </button>
      </div>
      <p className="fineprint">
        Rilling reads Health each time you open it or come back to it, so a run you have just
        finished is here a moment after your watch has handed it to the iPhone. Workouts are only
        read, and nothing leaves this iPhone. A run you delete here is not read again, and a workout
        you delete in Health stays here until you delete it here too.
      </p>
      <details className="more">
        <summary>More</summary>
        <p>
          <strong>Read everything again</strong> goes through the whole Health history once more.
          Runs that are here already are recognised and left alone; runs you deleted here come back
          if Health still has them. Use it after switching on Workout Routes, or to undo a deletion.
        </p>
        <div className="row">
          <button
            className="btn"
            onClick={() => void rereadHealth()}
            disabled={busy || health.checking}
          >
            Read everything again
          </button>
        </div>
        <p className="fineprint">
          Disconnect stops the automatic reading and keeps every run that is here. To stop iOS
          letting Rilling read Health at all, switch it off in the Health app: your picture (top
          right) → Apps → Rilling.
        </p>
      </details>
    </section>
  );
}
