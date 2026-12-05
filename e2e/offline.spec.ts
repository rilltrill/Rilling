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
