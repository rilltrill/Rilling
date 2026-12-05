import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { gpxFile, importFiles, openApp, openSection, subline, territoryHa } from './helpers';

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
  await expect(page.locator('.card', { hasText: '1 run added' })).toBeVisible();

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
