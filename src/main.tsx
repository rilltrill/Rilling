import '@fontsource-variable/archivo/wdth.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { Crashed, ErrorBoundary } from './app/ErrorBoundary';
import './app/app.css';
import { init } from './data/actions';
import { registerOffline } from './data/offline';
import { initHealth } from './sources/health';
import { initStrava } from './sources/strava';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallback={(error) => <Crashed error={error} />}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// One after the other: each may start a job of its own (a read, a sync), and there is one
// progress bar. Apple Health goes first: it is read on the iPhone itself and takes a moment,
// while Strava's sync waits on the network for as long as the network likes. Apple Health only
// exists in the iPhone app; elsewhere `initHealth` does nothing.
void init()
  .then(() => initHealth())
  .catch((err: unknown) => console.error('Apple Health could not be started', err))
  .then(() => initStrava())
  .catch((err: unknown) => console.error('Strava could not be started', err));

registerOffline();
