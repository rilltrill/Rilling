import { isNative } from './platform';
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

/** How long the Reload button of a crash screen waits for the server to say whether there is one. */
const ASK_SERVER_MS = 6000;
/** ...and for a new version it found to finish downloading, before it reloads as things are. */
const DOWNLOAD_MS = 25_000;
/** After asking a waiting version to take over: reload anyway if nothing has happened by then. */
const TAKE_OVER_MS = 4000;

let registration: ServiceWorkerRegistration | null = null;
let lastCheck = 0;
let reloading = false;
/** Set once a crash screen has asked for the newest version: reload as soon as it is in charge. */
let switching = false;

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
  // Only the built app: the development server serves modules a worker must never cache. And not
  // the iPhone app: its files are part of the app itself, and new versions come with app updates.
  if (!import.meta.env.PROD || isNative() || !('serviceWorker' in navigator)) return;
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
    // Do not pull the rug from under a running import; ask instead. (Unless the screen that asked
    // for the switch has nothing left to lose: see `reloadToNewest`.)
    if (getState().job && !switching) setState({ update: 'reload' });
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
    setTimeout(reload, TAKE_OVER_MS);
    return;
  }
  reload();
}

/** Resolves with the promise, or with undefined when it fails or takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

/** Resolves once a version that is being downloaded is ready to take over, or has failed. */
function downloaded(worker: ServiceWorker): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (worker.state !== 'installing') resolve();
    };
    worker.addEventListener('statechange', check);
    check();
  });
}

/**
 * The Reload button of a screen the app cannot get past by itself (see ErrorBoundary).
 *
 * A plain reload brings the same version back from the copy kept for offline use, fault and all,
 * however often it is pressed, and the "Update" offer is not on such a screen. So: ask the server
 * for a newer version first, let it finish downloading, and switch to it. Only when there is none
 * (or no connection) is the page reloaded as it is.
 */
export async function reloadToNewest(): Promise<void> {
  const sw = 'serviceWorker' in navigator ? navigator.serviceWorker : undefined;
  if (!sw) {
    reload();
    return;
  }
  const reg = registration ?? (await within(sw.getRegistration(), ASK_SERVER_MS)) ?? null;
  if (!reg) {
    reload();
    return;
  }
  // Fails at once without a connection; the time limit is for a connection that never answers.
  await within(reg.update(), ASK_SERVER_MS);
  if (reg.installing) await within(downloaded(reg.installing), DOWNLOAD_MS);
  const waiting = reg.waiting;
  if (!waiting) {
    reload();
    return;
  }
  // The worker takes over, which fires `controllerchange` (see registerOffline), which reloads.
  // Whatever was running on the page is lost to the fault already, so it does not hold this up.
  switching = true;
  waiting.postMessage({ type: 'activate-now' });
  setTimeout(reload, TAKE_OVER_MS);
}

export function dismissUpdate(): void {
  setState({ update: 'none' });
}
