import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { cancelJob, closePanel, importFiles, selectRun } from '../data/actions';
import { reloadToNewest } from '../data/offline';
import { getState, useApp } from '../data/store';
import { AddPanel } from './AddPanel';
import { chartColor, inkOn } from './color';
import { Dock } from './Dock';
import { ErrorBoundary } from './ErrorBoundary';
import { GainBanner } from './GainBanner';
import { IconClose } from './icons';
import { MapControls } from './MapControls';
import { RunCard } from './RunCard';
import { RunsPanel } from './RunsPanel';
import { SettingsPanel } from './SettingsPanel';
import { StatCard } from './StatCard';
import { StatsPanel } from './StatsPanel';
import { StrandedCode } from './StravaSection';
import { Toasts } from './Toasts';
import { StorageBanner } from './StorageBanner';
import { UpdateBanner } from './UpdateBanner';
import { Welcome } from './Welcome';

// The map library is by far the heaviest part of the app; everything else shows without waiting for it.
const MapView = lazy(() => import('../map/MapView'));

function JobBar() {
  const job = useApp((s) => s.job);
  const known = !!job && job.total > 0;
  const percent = job && known ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  return (
    <>
      {/* Screen readers only announce changes inside something that was on the page already, so
          this line is always here and says what is being done (not every step of the count). */}
      <p className="sr-only" role="status">
        {job ? job.label : ''}
      </p>
      {job && (
        <div className="jobbar">
          <div className="jobbar-text">
            <span>{job.label}</span>
            {known && (
              <span className="jobbar-count">
                {job.done.toLocaleString()} / {job.total.toLocaleString()}
              </span>
            )}
            {job.cancellable && (
              <button className="icon-btn small" onClick={cancelJob} aria-label="Stop">
                <IconClose size={16} />
              </button>
            )}
          </div>
          <div className={`progress${known ? '' : ' indeterminate'}`}>
            <div className="progress-fill" style={known ? { width: `${percent}%` } : undefined} />
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The map is downloaded separately from the rest of the app. If that fails (no connection on a
 * first visit, or the app was updated while this page was open) everything else still works.
 * This stands where the map would be; what is said about it is `MapFailedNotice`.
 */
function MapUnavailable({ onShown }: { onShown: () => void }) {
  useEffect(onShown, [onShown]);
  return <div className="map map-loading" />;
}

/**
 * Says that the map could not be loaded. It stands in the column with the cards, above them, and
 * not where the map would be: on a phone the welcome card or an open sheet lies over that place,
 * and would cover the message and its button. (With room beside the column, the style sheet moves
 * it to the middle of the empty map.)
 */
function MapFailedNotice() {
  // Reload asks the server for a newer version first, which can take seconds on a bad connection
  // (the usual reason for being here). Until the page is replaced the button says so, as the one
  // on the crash screen does, and cannot start a second round.
  const [looking, setLooking] = useState(false);
  return (
    <div className="map-failed glass" role="alert">
      <p>
        <strong>The map could not be loaded.</strong> Your runs and statistics still work. Check
        your connection, then reload.
      </p>
      <button
        className="btn small"
        disabled={looking}
        onClick={() => {
          setLooking(true);
          void reloadToNewest();
        }}
      >
        {looking ? 'Looking for a newer version…' : 'Reload'}
      </button>
    </div>
  );
}

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

export function App() {
  const ready = useApp((s) => s.ready);
  const panel = useApp((s) => s.panel);
  const selectedId = useApp((s) => s.selectedId);
  const empty = useApp((s) => s.activities.length === 0);
  const color = useApp((s) => s.settings.color);
  const stranded = useApp((s) => s.strava.strandedCode);
  const busy = useApp((s) => s.job !== null);
  const [dropping, setDropping] = useState(false);
  const [mapFailed, setMapFailed] = useState(false);
  const noteMapFailed = useCallback(() => setMapFailed(true), []);

  // The territory colour is the app's accent everywhere.
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty('--accent', color);
    root.setProperty('--accent-ink', inkOn(color));
    root.setProperty('--chart', chartColor(color));
  }, [color]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const s = getState();
      if (s.selectedId) selectRun(null);
      else if (s.panel !== 'none') closePanel();
    };
    let depth = 0;
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDropping(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropping(false);
    };
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      void importFiles(Array.from(e.dataTransfer?.files ?? []));
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  if (stranded) return <StrandedCode code={stranded} />;

  const welcome = ready && empty && panel === 'none' && !selectedId;
  // On a phone a sheet (or the welcome card) reaches up over the lower map buttons. A run's card
  // does not: it stops below them, so the run it describes can be seen above it.
  const covered = welcome || (panel !== 'none' && !selectedId);

  // What is open, and whether the progress bar is up: the style sheet lays the screen out by these.
  const state = `${covered ? ' sheet-open' : ''}${selectedId ? ' card-open' : ''}${busy ? ' job-up' : ''}`;

  return (
    <main className={`app${state}`}>
      <ErrorBoundary fallback={() => <MapUnavailable onShown={noteMapFailed} />}>
        <Suspense fallback={<div className="map map-loading" />}>
          <MapView />
        </Suspense>
      </ErrorBoundary>

      <div className="column">
        <StatCard />
        <JobBar />
        <div className="column-body">
          {mapFailed && <MapFailedNotice />}
          <StorageBanner />
          <UpdateBanner />
          <GainBanner />
          {selectedId ? (
            <RunCard id={selectedId} />
          ) : panel === 'runs' ? (
            <RunsPanel />
          ) : panel === 'stats' ? (
            <StatsPanel />
          ) : panel === 'add' ? (
            <AddPanel />
          ) : panel === 'settings' ? (
            <SettingsPanel />
          ) : welcome ? (
            <Welcome />
          ) : null}
        </div>
        <Dock />
      </div>

      <MapControls />
      <Toasts />
      {dropping && (
        <div className="dropzone-overlay">
          <div>Drop to import</div>
        </div>
      )}
    </main>
  );
}
