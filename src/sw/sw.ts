/// <reference lib="webworker" />

/**
 * The service worker: what makes Rilling open without a connection.
 *
 * It keeps one copy of the app's own files (the page, scripts, styles, fonts, icons) and answers
 * requests for them from that copy. Nothing else is touched: map tiles, Strava and every other
 * site go to the network exactly as if this file did not exist, and nothing the user imports ever
 * passes through here (that lives in IndexedDB).
 *
 * Updates: each build gets a new list of files and a new version (see the offline plugin in
 * vite.config.ts). The browser notices the changed file, installs the new worker next to the old
 * one, and the page offers "Update" (see src/data/offline.ts). Until the user accepts, the old
 * worker keeps serving the old, complete set of files, so a half-updated app can never be seen.
 *
 * The list also says what each file must contain. A new version is only accepted when every file
 * arrives exactly as it was built; otherwise the previous version stays in charge and the browser
 * tries again later.
 */
const sw = self as unknown as ServiceWorkerGlobalScope;

interface Precache {
  /** Changes whenever any file of the build changes. */
  version: string;
  /**
   * Every file of the build: its path relative to the app's folder, and the SHA-256 of its
   * contents (in hex) as they were when the build was made.
   */
  files: Record<string, string>;
}

// Replaced at build time with the base64 of the JSON list (base64 so that it is safe inside any
// kind of quotes the minifier may choose).
const precache = JSON.parse(atob('__RILLING_PRECACHE__')) as Precache;

/** The folder the app is served from, e.g. https://someone.github.io/Rilling/ */
const scope = new URL(sw.registration.scope);
const shellUrl = new URL('index.html', scope).href;

// Every project site of a github.io account shares one origin, and so one set of caches: ours are
// named after this app and its folder, and nobody else's are ever touched.
const cachePrefix = `rilling-shell-${scope.pathname}-`;
const cacheName = cachePrefix + precache.version;

async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The same answer (status, headers, contents) with no record of a redirect on the way to it. */
function withoutDetour(response: Response, body: ArrayBuffer): Response {
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // Any failure fails the whole install, and the previous version simply stays in charge.
      const fetched = await Promise.all(
        Object.entries(precache.files).map(async ([file, expected]) => {
          const url = new URL(file, scope).href;
          // 'reload' skips the browser's own cache: the host lets browsers reuse files for ten
          // minutes.
          const response = await fetch(new Request(url, { cache: 'reload' }));
          if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
          // 'reload' cannot skip the host's own caches. Right after a new version is published
          // one of them may still hand out the previous index.html, which asks for scripts that
          // no longer exist: stored under this version it would open as an empty page, on every
          // launch, with no update on offer. So every file must be the one this version was built
          // with.
          const body = await response.clone().arrayBuffer();
          if ((await sha256(body)) !== expected) {
            throw new Error(`${file}: not the file this version was built with`);
          }
          // Some hosts answer index.html by sending the browser on to the folder's address. The
          // file that arrives is the right one, but a browser will not open a page from an answer
          // that came by such a detour: stored as it came, the app could not be opened again,
          // with or without a connection. The same file in an answer of our own it accepts.
          return { url, response: response.redirected ? withoutDetour(response, body) : response };
        }),
      );
      // Stored only once all of them are known to be right, so that a failed attempt leaves
      // nothing half-filled behind.
      const cache = await caches.open(cacheName);
      await Promise.all(fetched.map(({ url, response }) => cache.put(url, response)));
    })(),
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(cachePrefix) && name !== cacheName)
          .map((name) => caches.delete(name)),
      );
      // Take over the page that installed us, so the very first visit already works offline.
      await sw.clients.claim();
    })(),
  );
});

// The page's "Update" button: stop waiting for old windows to close.
sw.addEventListener('message', (event) => {
  if ((event.data as { type?: unknown } | null)?.type === 'activate-now') void sw.skipWaiting();
});

sw.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;

  // Opening the app itself, with whatever is behind the "?" (Strava sends the browser back to
  // "…/?code=…"): always the stored page. Nothing is ever stored under such an address.
  const opensApp =
    request.mode === 'navigate' &&
    (url.pathname === scope.pathname || url.pathname === `${scope.pathname}index.html`);

  event.respondWith(
    (async () => {
      const cache = await caches.open(cacheName);
      const stored = await cache.match(opensApp ? shellUrl : request, { ignoreVary: true });
      // Not one of ours (or the browser threw the cache away under storage pressure): the network.
      return stored ?? fetch(request);
    })(),
  );
});
