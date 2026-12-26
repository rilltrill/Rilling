import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import {
  dock,
  gpxFile,
  importFiles,
  importReport,
  isPhoneLayout,
  openApp,
  openSection,
  settled,
  subline,
  territoryHa,
} from './helpers';

// Half a kilometre square in London: 25 hectares.
const SQUARE = {
  lat: 51.5,
  lon: -0.12,
  sizeM: 500,
  start: '2026-03-01T07:00:00Z',
  name: 'Square one',
};

test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });

test('a first visit explains itself, and the demo claims ground', async ({ page }) => {
  await openApp(page);
  await expect(page.getByRole('heading', { name: /Your runs/ })).toBeVisible();
  await expect(subline(page)).toHaveText('Add runs to claim your first ground');

  await page.getByRole('button', { name: 'Try it with demo runs' }).click();
  await expect(subline(page)).toHaveText(/^\d+ loops from \d+ runs$/);
  expect(await territoryHa(page)).toBeGreaterThan(0);
});

test('a run around a block claims the ground inside it', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [gpxFile(SQUARE)]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toBeCloseTo(25, 0);
  await expect(await importReport(page)).toContainText('1 run added');

  // The run's own card says what it did.
  await openSection(page, 'Runs');
  await page.getByRole('button', { name: /Square one/ }).click();
  const card = page.getByRole('region', { name: 'Run: Square one' });
  await expect(card.locator('.verdict')).toContainText('all of it new ground');
  await expect(card.getByText('New ground', { exact: true })).toBeVisible();
});

test('the same file twice changes nothing', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [gpxFile(SQUARE)]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  const before = await territoryHa(page);
  await importFiles(page, [gpxFile(SQUARE)]);
  await expect(page.locator('.card', { hasText: '1 already here' })).toBeVisible();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toEqual(before);
});

test('an out-and-back run claims nothing and says why', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [
    gpxFile({ ...SQUARE, shape: 'line', sizeM: 1500, name: 'Straight out' }),
  ]);
  await expect(subline(page)).toHaveText('No loops yet in 1 run');
  await openSection(page, 'Runs');
  await page.getByRole('button', { name: /Straight out/ }).click();
  const card = page.getByRole('region', { name: 'Run: Straight out' });
  await expect(card.locator('.verdict')).not.toHaveText('Looking for loops…');
  await expect(card.locator('.verdict')).toHaveClass(/none/);
});

test('an overlapping loop only adds the part that is new', async ({ page }) => {
  await openApp(page);
  // The second square is the first one moved half its width to the east: half of it is new.
  const shiftLon = 250 / (111_320 * Math.cos((SQUARE.lat * Math.PI) / 180));
  await importFiles(page, [
    gpxFile(SQUARE),
    gpxFile({
      ...SQUARE,
      lon: SQUARE.lon + shiftLon,
      start: '2026-03-02T07:00:00Z',
      name: 'Square two',
    }),
  ]);
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  const area = await territoryHa(page);
  expect(area).toBeGreaterThan(36.5);
  expect(area).toBeLessThan(38.5);

  await openSection(page, 'Runs');
  await page.getByRole('button', { name: /Square two/ }).click();
  const verdict = page.getByRole('region', { name: 'Run: Square two' }).locator('.verdict');
  await expect(verdict).toContainText('of that was new ground');
});

test('territory survives a reload, and later runs build on it', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [gpxFile(SQUARE)]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  const first = await territoryHa(page);

  await page.reload();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toEqual(first);

  // A second, separate square a kilometre north, imported into the reloaded app.
  await importFiles(page, [
    gpxFile({
      ...SQUARE,
      lat: SQUARE.lat + 0.01,
      start: '2026-03-05T07:00:00Z',
      name: 'Square north',
    }),
  ]);
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  expect(await territoryHa(page)).toBeCloseTo(50, 0);
});

test('a backup file brings everything back', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [gpxFile(SQUARE)]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  const before = await territoryHa(page);

  await openSection(page, 'Settings');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save a backup' }).click();
  const file = await (await download).path();
  const backup = await readFile(file);
  expect(JSON.parse(backup.toString()).activities).toHaveLength(1);

  await page.getByRole('button', { name: 'Delete all runs' }).click();
  await page.getByRole('button', { name: /Yes, delete all/ }).click();
  await expect(subline(page)).toHaveText('Add runs to claim your first ground');

  await importFiles(page, [
    { name: 'rilling-backup.json', mimeType: 'application/json', buffer: backup },
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toEqual(before);
});

// ------------------------------------------------------------------ finding your way around

/**
 * Where the selected run is drawn on the screen, next to what lies over the map. Null while the
 * map is still moving or has not drawn the run yet.
 */
async function selectedRunOnScreen(page: Page) {
  return page.evaluate(() => {
    interface MapLike {
      isMoving(): boolean;
      querySourceFeatures(source: string): { geometry: { coordinates: unknown } }[];
      project(at: [number, number]): { x: number; y: number };
    }
    const map = (window as unknown as { __rillingMap?: MapLike }).__rillingMap;
    const card = document.querySelector('.runcard');
    if (!map || !card || map.isMoving()) return null;
    const features = map.querySourceFeatures('rl-selected');
    if (!features.length) return null;
    const run = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    const walk = (c: unknown): void => {
      if (!Array.isArray(c)) return;
      if (typeof c[0] === 'number') {
        const p = map.project(c as [number, number]);
        run.left = Math.min(run.left, p.x);
        run.right = Math.max(run.right, p.x);
        run.top = Math.min(run.top, p.y);
        run.bottom = Math.max(run.bottom, p.y);
      } else c.forEach(walk);
    };
    for (const f of features) walk(f.geometry.coordinates);
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    const close = card.querySelector('button[aria-label="Close"]')!.getBoundingClientRect();
    const under = document.elementFromPoint(
      close.left + close.width / 2,
      close.top + close.height / 2,
    );
    return {
      run,
      card: box(card),
      headline: box(document.querySelector('.statcard')!),
      buttons: [...document.querySelectorAll('.mapctl-group')]
        .map(box)
        .filter((b) => b.right > b.left),
      // What a tap on the card's Close button would really land on.
      closeHits: under?.closest('button')?.getAttribute('aria-label') ?? null,
      body: card.querySelector('.sheet-body')!.clientHeight,
    };
  });
}

const LONG_NAME =
  'Sunday long run with the club along the river and back through the old town, then twice ' +
  'round the park because Sam wanted ice cream and we lost the dog near the bandstand';

for (const size of [
  { width: 390, height: 844 },
  { width: 375, height: 667 },
  { width: 320, height: 568 },
]) {
  test(`on a ${size.width}x${size.height} phone a run is shown above its card, clear of the map buttons`, async ({
    page,
  }) => {
    test.skip(!isPhoneLayout(page), 'This is about the phone layout');
    await page.setViewportSize(size);
    await openApp(page);
    // A name as long as a paragraph: as tall as a card gets.
    await importFiles(page, [gpxFile({ ...SQUARE, name: LONG_NAME })]);
    await expect(subline(page)).toHaveText('1 loop from 1 run');
    await settled(page);
    await openSection(page, 'Runs');
    await page.locator('.run-row').first().click();
    await expect(page.locator('.runcard')).toBeVisible();

    await expect
      .poll(async () => {
        const seen = await selectedRunOnScreen(page);
        // Settled when the whole run lies above the card.
        return seen !== null && seen.run.bottom < seen.card.top;
      })
      .toBe(true);
    const seen = (await selectedRunOnScreen(page))!;

    // The run: wholly on screen, above the card, below the headline, beside or below the buttons.
    expect(seen.run.left).toBeGreaterThan(0);
    expect(seen.run.right).toBeLessThan(size.width);
    expect(seen.run.top).toBeGreaterThan(0);
    expect(seen.run.bottom).toBeLessThan(seen.card.top - 8);
    for (const over of [seen.headline, ...seen.buttons]) {
      const apart =
        seen.run.right < over.left ||
        seen.run.left > over.right ||
        seen.run.bottom < over.top ||
        seen.run.top > over.bottom;
      expect(apart, `run ${JSON.stringify(seen.run)} is under ${JSON.stringify(over)}`).toBe(true);
    }
    // It is big enough to make out.
    expect(seen.run.bottom - seen.run.top).toBeGreaterThan(80);

    // The card: below every map button, so its own buttons can be pressed.
    expect(seen.buttons.length).toBeGreaterThan(0);
    for (const b of seen.buttons) expect(seen.card.top).toBeGreaterThanOrEqual(b.bottom);
    expect(seen.closeHits).toBe('Close');
    // The long name does not squeeze out what the card is for.
    expect(seen.body).toBeGreaterThan(100);
    const verdict = page.locator('.runcard .verdict');
    await verdict.scrollIntoViewIfNeeded();
    await expect(verdict).toBeInViewport();
    const lastButton = page.locator('.runcard-actions button').last();
    await lastButton.scrollIntoViewIfNeeded();
    await expect(lastButton).toBeInViewport();
    // The name is cut on screen but whole for a screen reader.
    await expect(page.getByRole('heading', { name: LONG_NAME })).toBeVisible();
  });
}

test('on a phone the Add sheet steps aside after an import that added ground', async ({ page }) => {
  test.skip(!isPhoneLayout(page), 'This is about the phone layout');
  await openApp(page);
  await importFiles(page, [
    gpxFile(SQUARE),
    gpxFile({
      ...SQUARE,
      shape: 'line',
      sizeM: 1500,
      name: 'Straight out',
      lat: SQUARE.lat + 0.02,
    }),
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await expect(page.locator('.toast', { hasText: '2 runs added' })).toBeVisible();
  await settled(page);
  // The sheet has gone, so the new ground can be seen; the banner counts the run that added it.
  await expect(page.getByRole('heading', { name: 'Add runs', exact: true })).toHaveCount(0);
  const banner = page.locator('.gain');
  await expect(banner).toContainText('of new ground from 1 of 2 new runs');
  await banner.getByRole('button', { name: 'See it on the map' }).click();
  await expect(page.getByRole('region', { name: 'Run: Square one' })).toBeVisible();
  // What was read is still there to look up.
  await expect(await importReport(page)).toContainText('2 runs added');
});

test('closing a run goes back to the list as it was left', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [
    gpxFile(SQUARE),
    gpxFile({ ...SQUARE, lat: SQUARE.lat + 0.01, start: '2026-03-03T07:00:00Z', name: 'North' }),
    gpxFile({ ...SQUARE, lat: SQUARE.lat + 0.02, start: '2026-03-04T07:00:00Z', name: 'Norther' }),
    gpxFile({ ...SQUARE, shape: 'line', sizeM: 1500, start: '2026-03-02T07:00:00Z', name: 'Out' }),
  ]);
  await expect(subline(page)).toHaveText('3 loops from 3 runs');
  await settled(page);
  await openSection(page, 'Runs');
  const withLoops = page.getByRole('button', { name: /^With loops/ });
  await withLoops.click();
  await expect(page.locator('.run-row')).toHaveCount(3);

  // Newest first: Norther (4 March), North (3 March), then Square one (1 March). "Out" (2 March)
  // lies between the last two but has no loop, so the arrows pass over it.
  await page.getByRole('button', { name: /^North\b/ }).click();
  const card = page.locator('.runcard');
  await expect(card).toHaveAttribute('aria-label', 'Run: North');
  await card.getByRole('button', { name: /^Older run/ }).click();
  await expect(card).toHaveAttribute('aria-label', 'Run: Square one');
  await expect(card.getByRole('button', { name: /^Older run/ })).toBeDisabled();
  await card.getByRole('button', { name: /^Newer run/ }).click();
  await expect(card).toHaveAttribute('aria-label', 'Run: North');

  await card.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  await expect(withLoops).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.run-row')).toHaveCount(3);
  // The keyboard is back on the run that was open.
  await expect(page.getByRole('button', { name: /^North\b/ })).toBeFocused();

  // Opened afresh, the list starts over with every run.
  await page.locator('.sheet').getByRole('button', { name: 'Close' }).click();
  await openSection(page, 'Runs');
  await expect(page.locator('.run-row')).toHaveCount(4);
});

test('a tap on a chart shows the value; opening the run is a second step, and leads back', async ({
  page,
}) => {
  await openApp(page);
  await importFiles(page, [
    gpxFile(SQUARE),
    gpxFile({ ...SQUARE, lat: SQUARE.lat + 0.01, start: '2026-03-03T07:00:00Z', name: 'North' }),
  ]);
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  await settled(page);
  await dock(page, 'Stats').click();
  await expect(page.getByRole('heading', { name: 'Statistics', exact: true })).toBeVisible();
  const chart = page.locator('figure.chart').first();
  await expect(chart.getByText('Pick a point on the chart to see its run.')).toBeVisible();
  const plot = chart.locator('svg');
  await plot.scrollIntoViewIfNeeded();
  const box = (await plot.boundingBox())!;
  // The far right of the chart is the latest run.
  await plot.click({ position: { x: box.width - 12, y: box.height / 2 } });
  // Still in the statistics: the value is shown, with a button for the run.
  await expect(page.getByRole('heading', { name: 'Statistics', exact: true })).toBeVisible();
  await expect(page.locator('.runcard')).toHaveCount(0);
  await expect(chart.locator('.chart-tip')).toContainText('North');
  await chart.getByRole('button', { name: 'Open this run' }).click();
  await expect(page.getByRole('region', { name: 'Run: North' })).toBeVisible();
  // Closing the run returns to the statistics.
  await page.locator('.runcard').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('heading', { name: 'Statistics', exact: true })).toBeVisible();
});

test('the "how often" shading comes with a key', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [gpxFile(SQUARE)]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await settled(page);
  if (isPhoneLayout(page)) {
    // On a phone the lower map buttons step aside for an open sheet.
    const sheet = page.locator('.sheet');
    if (await sheet.count()) await sheet.getByRole('button', { name: 'Close' }).click();
  }
  const key = page.locator('.heat-key');
  await expect(key).toHaveCount(0);
  const toggle = page.getByRole('button', { name: 'Shade ground by how often I have circled it' });
  await toggle.click();
  await expect(key).toBeVisible();
  await expect(key).toContainText('How often circled');
  await expect(key.locator('li')).toHaveText(['once', '5 times', '20 or more']);
  await toggle.click();
  await expect(key).toHaveCount(0);
});
