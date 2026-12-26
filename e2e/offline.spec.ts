import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { gpxFile, importFiles, openApp, subline, territoryHa } from './helpers';

test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });

/** The service worker takes charge of the page on its first visit; wait for that. */
async function untilOfflineReady(page: import('@playwright/test').Page): Promise<void> {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

test('after one visit the app and its territory open without a connection', async ({
  page,
  context,
}) => {
  await openApp(page);
  await untilOfflineReady(page);
  await importFiles(page, [
    gpxFile({
      lat: 51.5,
      lon: -0.12,
      sizeM: 500,
      start: '2026-03-01T07:00:00Z',
      name: 'Square one',
    }),
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  const area = await territoryHa(page);

  await context.setOffline(true);
  await page.reload();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toBe(area);

  // Strava sends the browser back to the app's address with things after a "?": that must open too.
  await page.goto('./?map=blank&anything=1');
  await expect(subline(page)).toHaveText('1 loop from 1 run');
});

test("only the app's own files are kept for offline use", async ({ page }) => {
  await openApp(page);
  await untilOfflineReady(page);
  const stored = await page.evaluate(async () => {
    const names = await caches.keys();
    const urls: string[] = [];
    for (const name of names)
      for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    return { names, urls };
  });
  expect(stored.names).toHaveLength(1);
  expect(stored.names[0]).toMatch(/^rilling-shell-/);
  expect(stored.urls.length).toBeGreaterThan(5);
  for (const url of stored.urls) {
    expect(new URL(url).origin).toBe(new URL(page.url()).origin);
    expect(url).not.toContain('?');
    expect(url).not.toMatch(/\.map$/);
  }
  expect(stored.urls.some((u) => u.endsWith('/index.html'))).toBe(true);
});

/**
 * The site under test, passed on at a second local address where a test can stage a publishing
 * mishap: a new version of the worker, and a host that for a while still hands out another page
 * than the one that version was built with. It can also be a host of another kind (one that
 * answers index.html by sending the browser on to the folder's address), lose the file the map is
 * in, or stop answering when asked for a new version.
 */
async function mirror(baseURL: string) {
  const upstream = new URL(baseURL);
  const site = {
    url: '',
    republished: false,
    stalePage: false,
    redirectsPage: false,
    withoutMap: false,
    silentAboutVersions: false,
    close: async () => {},
  };
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', upstream.origin);
      const file = path.pathname.slice(upstream.pathname.length) || 'index.html';
      if (site.redirectsPage && path.pathname.endsWith('/index.html')) {
        const folder = path.pathname.slice(0, -'index.html'.length);
        response.writeHead(308, { location: folder + path.search }).end();
        return;
      }
      // Never answered: a connection that has gone quiet.
      if (site.silentAboutVersions && file === 'sw.js') return;
      const mapFile = /^assets\/MapView-[^/]*\.js$/.test(file);
      if (site.withoutMap && mapFile) {
        response.writeHead(404, { 'content-type': 'text/html' }).end('<h1>404</h1>');
        return;
      }
      const reply = await fetch(path);
      let body = Buffer.from(await reply.arrayBuffer());
      if (file === 'sw.js' && site.republished) {
        body = Buffer.concat([body, Buffer.from('\n// published again\n')]);
      }
      if (file === 'index.html' && site.stalePage) {
        body = Buffer.concat([body, Buffer.from('\n<!-- the page of another version -->\n')]);
      }
      response.writeHead(reply.status, {
        'content-type': reply.headers.get('content-type') ?? 'application/octet-stream',
        // The browser may reuse files for ten minutes, as on the real host. Not the map's file:
        // a test that loses it must not find it again in the browser's own cache.
        'cache-control': mapFile ? 'no-store' : 'max-age=600',
      });
      response.end(body);
    })().catch(() => {
      response.writeHead(502).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  site.url = `http://localhost:${(server.address() as AddressInfo).port}${upstream.pathname}`;
  site.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      // A request left unanswered would keep the server open for good.
      server.closeAllConnections();
    });
  return site;
}

/** Look for a new version as the browser does on a visit; how its installation ended. */
function checkForUpdate(page: import('@playwright/test').Page): Promise<string> {
  return page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration())!;
    await registration.update();
    const worker = registration.installing;
    if (!worker) return registration.waiting ? 'installed' : 'nothing new';
    await new Promise<void>((resolve) => {
      const check = () => {
        if (worker.state !== 'installing') resolve();
      };
      worker.addEventListener('statechange', check);
      check();
    });
    return worker.state;
  });
}

test('a new version is only taken once every file arrives as it was built', async ({
  page,
  baseURL,
}) => {
  const site = await mirror(baseURL!);
  try {
    await page.goto(`${site.url}?map=blank`);
    await expect(subline(page)).not.toHaveText('Loading…');
    await untilOfflineReady(page);
    const storedPage = () =>
      page.evaluate(async () => {
        const texts: string[] = [];
        for (const name of await caches.keys()) {
          const cache = await caches.open(name);
          for (const request of await cache.keys()) {
            if (request.url.endsWith('/index.html'))
              texts.push(await (await cache.match(request))!.text());
          }
        }
        return texts;
      });
    const before = await storedPage();
    expect(before).toHaveLength(1);

    // A new version is published, but the host still hands out a page that does not belong to
    // it. Stored like that, the app would open as an empty page from then on.
    site.republished = true;
    site.stalePage = true;
    expect(await checkForUpdate(page)).toBe('redundant');
    expect(await storedPage()).toEqual(before);
    await expect(page.locator('.update')).toHaveCount(0);
    // The version in charge is whole and still opens without a connection.
    await page.context().setOffline(true);
    await page.reload();
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
    await page.context().setOffline(false);

    // The host has caught up: the next look takes the new version and offers it.
    site.stalePage = false;
    expect(await checkForUpdate(page)).toBe('installed');
    await expect(page.getByText('A new version of Rilling is ready.')).toBeVisible();
  } finally {
    await site.close();
  }
});

test('on a host that sends index.html on to the folder address the app opens again from its stored copy', async ({
  page,
  baseURL,
}) => {
  const site = await mirror(baseURL!);
  site.redirectsPage = true;
  try {
    await page.goto(`${site.url}?map=blank`);
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
    await untilOfflineReady(page);
    // The page was fetched for the stored copy by way of that redirect. A browser refuses to open
    // a page from an answer that came by such a detour, so it must not be stored as it came.
    await page.reload();
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
    await page.goto(`${site.url}index.html?map=blank`);
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
    // And without a connection.
    await page.context().setOffline(true);
    await page.reload();
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
    await page.goto(`${site.url}?map=blank&anything=1`);
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
  } finally {
    await page.context().setOffline(false);
    await site.close();
  }
});

test('Reload on the "map could not be loaded" screen shows that it is at work', async ({
  page,
  baseURL,
}) => {
  const site = await mirror(baseURL!);
  try {
    await page.goto(`${site.url}?map=blank`);
    await expect(subline(page)).toHaveText('Add runs to claim your first ground');
    await untilOfflineReady(page);
    // Some runs, so that the map is what the screen is about (not the welcome card over it).
    await page.getByRole('button', { name: 'Try it with demo runs' }).click();
    await expect(subline(page)).toHaveText(/^\d+ loops from \d+ runs$/, { timeout: 30_000 });
    await expect(page.locator('.jobbar')).toHaveCount(0, { timeout: 30_000 });
    // The file the map is in is lost: gone from the copy on this device and from the host.
    const dropped = await page.evaluate(async () => {
      let count = 0;
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          if (/\/assets\/MapView-[^/]*\.js$/.test(request.url) && (await cache.delete(request))) {
            count++;
          }
        }
      }
      return count;
    });
    expect(dropped).toBe(1);
    site.withoutMap = true;
    await page.reload();
    await expect(page.getByText('The map could not be loaded.')).toBeVisible();
    // Everything else still works.
    await expect(subline(page)).toHaveText(/^\d+ loops from \d+ runs$/);

    // Reload first asks the host for a newer version, and the host says nothing for a while.
    site.silentAboutVersions = true;
    const reload = page.locator('.map-failed').getByRole('button');
    await expect(reload).toHaveText('Reload');
    await expect(reload).toBeEnabled();
    // The line in which the wait is said is on the page from the start, and empty.
    const status = page.locator('.map-failed').getByRole('status');
    await expect(status).toHaveText('');
    // Every time the host is asked for a newer version is counted.
    await page.evaluate(() => {
      const ask = ServiceWorkerRegistration.prototype.update;
      const counted = window as unknown as { asked: number };
      counted.asked = 0;
      ServiceWorkerRegistration.prototype.update = function (this: ServiceWorkerRegistration) {
        counted.asked++;
        return ask.call(this);
      };
    });
    const loadedAgain = page.waitForEvent('load', { timeout: 20_000 });
    // Pressed from the keyboard, as by someone who does not see the screen.
    await reload.focus();
    await page.keyboard.press('Enter');
    // The press is seen to have done something: the button says so and is marked unavailable.
    await expect(reload).toHaveText('Looking for a newer version…');
    await expect(reload).toBeDisabled();
    // It is heard as well: the keyboard is still on the button (a switched-off button would have
    // lost it to the top of the page), and the wait is said in the status line.
    await expect(reload).toBeFocused();
    await expect(status).toHaveText('Looking for a newer version…');
    // Pressed again, by key and by pointer, it starts no second round.
    await page.keyboard.press('Enter');
    await reload.click({ force: true });
    expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1);
    // When the wait is over the page is loaded afresh, and the button is ready again.
    await loadedAgain;
    await expect(page.getByText('The map could not be loaded.')).toBeVisible();
    await expect(page.locator('.map-failed').getByRole('button')).toHaveText('Reload');
    await expect(page.locator('.map-failed').getByRole('button')).toBeEnabled();
  } finally {
    await site.close();
  }
});

/** Whether the message about the map is whole on the screen, with nothing lying over it. */
function mapMessage(page: import('@playwright/test').Page) {
  return page.locator('.map-failed').evaluate((box) => {
    const button = box.querySelector('button')!;
    const b = button.getBoundingClientRect();
    const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    const r = box.getBoundingClientRect();
    const text = box.querySelector('p')!.getBoundingClientRect();
    const under = document.elementFromPoint(text.left + 4, text.bottom - 3);
    return {
      buttonOnTop: top === button || button.contains(top),
      textOnTop: under !== null && box.contains(under),
      onScreen: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
    };
  });
}

for (const size of [
  null,
  // Small phones, and one held sideways.
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 568, height: 320 },
]) {
  test(`on a first visit${size ? ` on a ${size.width}x${size.height} screen` : ''} the "map could not be loaded" message is not under the welcome card`, async ({
    page,
    baseURL,
  }) => {
    const site = await mirror(baseURL!);
    try {
      if (size) await page.setViewportSize(size);
      // The file the map is in never arrives; nothing is stored yet, and there are no runs.
      site.withoutMap = true;
      await page.goto(`${site.url}?map=blank`);
      const notice = page.locator('.map-failed');
      await expect(notice.getByText('The map could not be loaded.')).toBeVisible();
      // The welcome card is up, and so is everything else.
      await expect(page.locator('.welcome')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Try it with demo runs' })).toBeAttached();
      await expect(subline(page)).toHaveText('Add runs to claim your first ground');

      // The whole message is on the screen, and a tap in the middle of its button reaches the
      // button: nothing lies over it.
      expect(await mapMessage(page)).toEqual({
        buttonOnTop: true,
        textOnTop: true,
        onScreen: true,
      });
      // It is said once.
      await expect(page.getByText('The map could not be loaded.')).toHaveCount(1);

      // Pressed, the button answers: the page is loaded afresh (and the map is still missing).
      const loadedAgain = page.waitForEvent('load', { timeout: 20_000 });
      await notice.getByRole('button').click();
      await loadedAgain;
      await expect(notice.getByText('The map could not be loaded.')).toBeVisible();
    } finally {
      await site.close();
    }
  });
}

for (const size of [
  { width: 667, height: 375 },
  { width: 360, height: 400 },
]) {
  test(`without a map, on a low screen (${size.width}x${size.height}), Reload is not under a map button while the banner about new ground is up`, async ({
    page,
    baseURL,
  }) => {
    const site = await mirror(baseURL!);
    try {
      await page.setViewportSize(size);
      site.withoutMap = true;
      await page.goto(`${site.url}?map=blank`);
      await expect(page.getByText('The map could not be loaded.')).toBeVisible();
      // Runs arrive. The banner about their ground stands below the message and pushes it up,
      // to where the map's buttons would be: without a map there are none.
      await page.getByRole('button', { name: 'Try it with demo runs' }).click();
      await expect(page.locator('.gain')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('.jobbar')).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator('.mapctl')).toBeHidden();
      expect(await mapMessage(page)).toMatchObject({ buttonOnTop: true, textOnTop: true });
    } finally {
      await site.close();
    }
  });
}

test('the page forbids scripts from anywhere but the app itself', async ({ page }) => {
  await openApp(page);
  const policy = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute('content');
  expect(policy).toContain("script-src 'self'");
  expect(policy).not.toContain('unsafe-inline');
  expect(policy).not.toContain('unsafe-eval');
  // An inline script, as an attacker's injected markup would bring, must not run.
  const ran = await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__injected = true';
    document.head.append(script);
    return (window as unknown as { __injected?: boolean }).__injected === true;
  });
  expect(ran).toBe(false);
});
