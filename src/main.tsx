import '@fontsource-variable/archivo/wdth.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { Crashed, ErrorBoundary } from './app/ErrorBoundary';
import './app/app.css';
import { init } from './data/actions';
import { registerOffline } from './data/offline';
import { initStrava } from './sources/strava';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallback={(error) => <Crashed error={error} />}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

void init().then(() => initStrava());

registerOffline();
