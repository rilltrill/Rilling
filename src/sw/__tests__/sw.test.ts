import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * The service worker decides which copy of the app a phone keeps for offline use. If it ever
 * stored a mismatched set of files (the new scripts next to the previous page, say) the app would
 * open as an empty page with no way to update, so these tests are about what it refuses to store.
 *
 * The worker runs here against stand-ins for the browser: a pretend host that serves files, and a
 * pretend Cache Storage that records what was put into it.
 */

const SCOPE = 'https://someone.example/Rilling/';

type Listener = (event: Record<string, unknown>) => void;

class FakeCache {
  readonly entries = new Map<string, Response>();
  async put(url: string, response: Response): Promise<void> {
    this.entries.set(url, response);
  }
  async match(request: string | { url: string }): Promise<Response | undefined> {
    return this.entries.get(typeof request === 'string' ? request : request.url);
  }
}

class FakeCacheStorage {
  readonly stores = new Map<string, FakeCache>();
  async open(name: string): Promise<FakeCache> {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.stores.set(name, cache);
    }
    return cache;
  }
  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }
  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** One published version of the app: what the build listed, and what the host hands out. */
const BUILD = {
  'index.html': '<!doctype html><script type="module" src="./assets/index-NEW.js"></script>',
  'assets/index-NEW.js': 'console.log("the new version")',
  'icons/icon-192.png': 'not really a picture',
};
const PREVIOUS_PAGE = '<!doctype html><script type="module" src="./assets/index-OLD.js"></script>';

let listeners: Map<string, Listener>;
let cacheStorage: FakeCacheStorage;
/** What the host answers for each path; a missing path is a 404. */
let host: Map<string, string>;
let requested: { url: string; cache: string | undefined }[];
/** Paths the host answers by first sending the browser on to another address. */
let redirected: Set<string>;
/** The answers the host gave, by address, as the worker received them. */
let sent: Map<string, Response>;
let claimed: number;
let skippedWaiting: number;

/** Start the worker the way the browser does for a build with these files. */
async function startWorker(version: string, files: Record<string, string>): Promise<void> {
  const list = Object.fromEntries(
    Object.entries(files).map(([path, text]) => [path, sha256(text)]),
  );
  vi.stubGlobal('atob', () => JSON.stringify({ version, files: list }));
  vi.resetModules();
  // The worker is a plain script, not a module with exports: loading it is running it.
  const script: string = '../sw';
  await import(/* @vite-ignore */ script);
}

/** Fire an event at the worker and wait for whatever it asked the browser to wait for. */
async function dispatch(type: string, extra: Record<string, unknown> = {}): Promise<void> {
  let pending: Promise<unknown> = Promise.resolve();
  listeners.get(type)!({
    waitUntil: (promise: Promise<unknown>) => {
      pending = promise;
    },
    ...extra,
  });
  await pending;
}

/** The addresses stored under each version, in the app's own caches. */
function stored(): Record<string, string[]> {
  return Object.fromEntries(
    [...cacheStorage.stores].map(([name, cache]) => [
      name.replace('rilling-shell-/Rilling/-', ''),
      [...cache.entries.keys()].sort(),
    ]),
  );
}

beforeEach(() => {
  listeners = new Map();
  cacheStorage = new FakeCacheStorage();
  host = new Map(Object.entries(BUILD));
  requested = [];
  redirected = new Set();
  sent = new Map();
  claimed = 0;
  skippedWaiting = 0;
  vi.stubGlobal('self', {
    registration: { scope: SCOPE },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    clients: {
      claim: async () => {
        claimed++;
      },
    },
    skipWaiting: async () => {
      skippedWaiting++;
    },
  });
  vi.stubGlobal('caches', cacheStorage);
  vi.stubGlobal('fetch', async (input: Request | string) => {
    const request = typeof input === 'string' ? new Request(input) : input;
    requested.push({ url: request.url, cache: request.cache });
    const path = request.url.slice(SCOPE.length);
    const body = request.url.startsWith(SCOPE) ? host.get(path) : undefined;
    const response =
      body === undefined
        ? new Response('<h1>404</h1>', { status: 404 })
        : new Response(body, { status: 200, headers: { 'content-type': 'text/x-test' } });
    // What a browser hands over after following a redirect: the file, marked as having come by
    // way of one.
    if (redirected.has(path)) Object.defineProperty(response, 'redirected', { value: true });
    sent.set(request.url, response);
    return response;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('installing a version', () => {
  it('stores every file of the build under its plain address, fetched past the browser cache', async () => {
    await startWorker('v2', BUILD);
    await dispatch('install');
    expect(stored()).toEqual({
      v2: [`${SCOPE}assets/index-NEW.js`, `${SCOPE}icons/icon-192.png`, `${SCOPE}index.html`],
    });
    expect(requested.map((r) => r.cache)).toEqual(['reload', 'reload', 'reload']);
    // What is stored is what the host sent, untouched.
    const page = await cacheStorage.stores
      .get('rilling-shell-/Rilling/-v2')!
      .match(`${SCOPE}index.html`);
    expect(await page!.text()).toBe(BUILD['index.html']);
  });

  it('stores a page that came by way of a redirect as a plain answer, which a browser will open', async () => {
    // Some hosts answer index.html by sending the browser on to the folder's address. A browser
    // refuses to open a page from an answer that is marked as redirected.
    redirected.add('index.html');
    await startWorker('v2', BUILD);
    await dispatch('install');
    const cache = cacheStorage.stores.get('rilling-shell-/Rilling/-v2')!;
    const page = (await cache.match(`${SCOPE}index.html`))!;
    expect(page.redirected).toBe(false);
    // The same file, with the same status and headers.
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/x-test');
    expect(await page.clone().text()).toBe(BUILD['index.html']);
    // Files that came straight are stored as the very answers the host gave.
    const script = `${SCOPE}assets/index-NEW.js`;
    expect(await cache.match(script)).toBe(sent.get(script));
    expect(await cache.match(`${SCOPE}index.html`)).not.toBe(sent.get(`${SCOPE}index.html`));
  });

  it('checks a page that came by way of a redirect like any other', async () => {
    redirected.add('index.html');
    host.set('index.html', PREVIOUS_PAGE);
    await startWorker('v2', BUILD);
    await expect(dispatch('install')).rejects.toThrow(/index\.html/);
    expect(stored()).toEqual({});
  });

  it('refuses the whole version when the host still hands out the previous page', async () => {
    // Right after publishing: the new worker and scripts are out, but one of the host's caches
    // still answers index.html with the page of the version before.
    host.set('index.html', PREVIOUS_PAGE);
    await startWorker('v2', BUILD);
    await expect(dispatch('install')).rejects.toThrow(/index\.html/);
    // Nothing of the refused version was kept, not even the files that were right.
    expect(stored()).toEqual({});
  });

  it('refuses a version of which any other file arrives changed', async () => {
    host.set('assets/index-NEW.js', 'console.log("something else")');
    await startWorker('v2', BUILD);
    await expect(dispatch('install')).rejects.toThrow(/index-NEW\.js/);
    expect(stored()).toEqual({});
  });

  it('refuses a version with a file the host does not have', async () => {
    host.delete('icons/icon-192.png');
    await startWorker('v2', BUILD);
    await expect(dispatch('install')).rejects.toThrow(/icon-192\.png: HTTP 404/);
    expect(stored()).toEqual({});
  });

  it('leaves the version in charge untouched when the next one is refused, and takes it on a later try', async () => {
    // The version in use, complete.
    const old = { 'index.html': PREVIOUS_PAGE, 'assets/index-OLD.js': 'console.log("old")' };
    host = new Map(Object.entries(old));
    await startWorker('v1', old);
    await dispatch('install');
    await dispatch('activate');
    const before = stored();
    expect(Object.keys(before)).toEqual(['v1']);

    // The next version is published, index.html is still the old one for a moment.
    host = new Map(Object.entries({ ...BUILD, 'index.html': PREVIOUS_PAGE }));
    await startWorker('v2', BUILD);
    await expect(dispatch('install')).rejects.toThrow();
    expect(stored()).toEqual(before);

    // A while later the host serves the new page everywhere: the same worker installs fine.
    host = new Map(Object.entries(BUILD));
    await startWorker('v2', BUILD);
    await dispatch('install');
    expect(Object.keys(stored()).sort()).toEqual(['v1', 'v2']);
    // Only once it takes over is the old copy dropped; other sites' caches are never touched.
    await cacheStorage.open('somebody-elses-cache');
    await cacheStorage.open('rilling-shell-/Other/-v9');
    await dispatch('activate');
    expect(Object.keys(stored()).sort()).toEqual(
      ['rilling-shell-/Other/-v9', 'somebody-elses-cache', 'v2'].sort(),
    );
    expect(claimed).toBe(2);
  });
});

describe('answering the page', () => {
  /** What the worker answers a request with; undefined when it leaves the request alone. */
  async function respond(
    url: string,
    mode = 'no-cors',
    method = 'GET',
  ): Promise<string | undefined> {
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({
      request: { url, mode, method },
      respondWith: (response: Promise<Response>) => {
        answer = response;
      },
    });
    return answer ? (await answer).clone().text() : undefined;
  }

  beforeEach(async () => {
    await startWorker('v2', BUILD);
    await dispatch('install');
    await dispatch('activate');
    requested.length = 0;
  });

  it('opens the stored page for the app address, whatever comes after the "?"', async () => {
    expect(await respond(SCOPE, 'navigate')).toBe(BUILD['index.html']);
    expect(await respond(`${SCOPE}?code=abc&state=rl-1`, 'navigate')).toBe(BUILD['index.html']);
    expect(await respond(`${SCOPE}index.html?map=blank`, 'navigate')).toBe(BUILD['index.html']);
    expect(requested).toEqual([]);
  });

  it('answers its own files from the stored copy and leaves everything else to the network', async () => {
    expect(await respond(`${SCOPE}assets/index-NEW.js`)).toBe(BUILD['assets/index-NEW.js']);
    expect(requested).toEqual([]);
    // Another site on the same host, another host, and anything that is not a plain read.
    expect(await respond('https://someone.example/Other/index.html')).toBeUndefined();
    expect(await respond('https://www.strava.com/api/v3/athlete/activities')).toBeUndefined();
    expect(await respond(`${SCOPE}index.html`, 'navigate', 'POST')).toBeUndefined();
  });

  it('takes over at once when the page asks for it, and not for any other message', async () => {
    listeners.get('message')!({ data: { type: 'something-else' } });
    listeners.get('message')!({ data: null });
    expect(skippedWaiting).toBe(0);
    listeners.get('message')!({ data: { type: 'activate-now' } });
    expect(skippedWaiting).toBe(1);
  });
});
