import { useState } from 'react';
import { exportBackup, retrySaving } from '../data/actions';
import { useApp } from '../data/store';

/**
 * Stays on screen for as long as the browser is not storing what the page shows: a toast that
 * fades after twenty seconds is easy to miss, and what is at stake is every run added since.
 */
export function StorageBanner() {
  const failing = useApp((s) => s.storageError !== null);
  const runs = useApp((s) => s.activities.length);
  const busy = useApp((s) => s.job !== null);
  const [trying, setTrying] = useState(false);
  if (!failing) return null;
  return (
    <div className="update storage-warning glass" role="alert">
      <span>
        {runs
          ? 'This browser is not saving your runs right now. A backup file keeps them safe.'
          : 'This browser is not letting Rilling save anything right now.'}
      </span>
      <button
        className="btn small"
        disabled={trying || busy}
        onClick={() => {
          setTrying(true);
          void retrySaving().finally(() => setTrying(false));
        }}
      >
        Try again
      </button>
      {runs > 0 && (
        <button className="btn small primary" disabled={busy} onClick={() => void exportBackup()}>
          Back up
        </button>
      )}
    </div>
  );
}
