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
//
// A read of Health that takes long (the rest of a first read that was stopped) is not waited
// for beyond a moment: Strava's status and its way back from the sign-in must not hang on it.
const HEALTH_FIRST_MS = 15_000;
const atMost = (work: Promise<void>, ms: number): Promise<void> =>
  Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, ms))]);

void init()
  .then(() => atMost(initHealth(), HEALTH_FIRST_MS))
  .catch((err: unknown) => console.error('Apple Health could not be started', err))
  .then(() => initStrava())
  .catch((err: unknown) => console.error('Strava could not be started', err));

registerOffline();
