import { getState, setState } from './store';

/**
 * The page's side of offline support (the other side is src/sw/sw.ts).
 *
 * A new version of the app arrives as a new service worker that installs quietly and then waits.
 * It is never switched in behind the user's back: an app that is open may be in the middle of an
 * import, and its scripts would no longer match the files being served. Instead the app shows
 * "A new version is ready" with an Update button.
 */

/** How often to ask the server for a new version when the app comes back to the foreground. */
const CHECK_EVERY_MS = 5 * 60_000;

let registration: ServiceWorkerRegistration | null = null;
let lastCheck = 0;
let reloading = false;

function reload(): void {
  if (reloading) return;
  reloading = true;
  location.reload();
}

function offerUpdate(): void {
  // Without a worker in charge this is the first install, not an update: nothing to offer.
  if (registration?.waiting && navigator.serviceWorker.controller) setState({ update: 'ready' });
}

function watch(worker: ServiceWorker | null): void {
  worker?.addEventListener('statechange', () => {
    if (worker.state === 'installed') offerUpdate();
  });
}

export function registerOffline(): void {
  // Only the built app: the development server serves modules a worker must never cache.
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;

  // The first time ever, the new worker takes over a page nothing was in charge of: no reload.
  // After that, a change means another version's worker took over (the user pressed Update, here
  // or in another window) and this page's scripts no longer match the files being served.
  let controlled = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (!controlled) {
      controlled = true;
      return;
    }
    // Do not pull the rug from under a running import; ask instead.
    if (getState().job) setState({ update: 'reload' });
    else reload();
  });

  const start = () => {
    sw.register('./sw.js')
      .then((reg) => {
        registration = reg;
        lastCheck = Date.now();
        offerUpdate();
        watch(reg.installing);
        reg.addEventListener('updatefound', () => watch(reg.installing));
      })
      .catch((err: unknown) => console.warn('Offline support is unavailable', err));
  };
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });

  // An installed app on a phone is hardly ever "loaded" again, only brought back to the front,
  // so that is when to look for a new version.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !registration) return;
    if (Date.now() - lastCheck < CHECK_EVERY_MS) return;
    lastCheck = Date.now();
    registration.update().catch(() => undefined); // offline: try again next time
  });
}

/** The Update button. */
export function applyUpdate(): void {
  const waiting = registration?.waiting;
  if (getState().update === 'ready' && waiting) {
    // The worker takes over, which fires `controllerchange` above, which reloads the page.
    setState({ update: 'reload' });
    waiting.postMessage({ type: 'activate-now' });
    // Should the worker have died in the meantime, a plain reload still gets the new version.
    setTimeout(reload, 4000);
    return;
  }
  reload();
}

export function dismissUpdate(): void {
  setState({ update: 'none' });
}
