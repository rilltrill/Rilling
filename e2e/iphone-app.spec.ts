import { expect, test, type Page, type Route } from '@playwright/test';
import {
  encodePolyline,
  openApp,
  openSection,
  routePoints,
  settled,
  subline,
  territoryHa,
} from './helpers';
import {
  asIPhoneApp,
  attachRoute,
  healthWorkout,
  openWithAddress,
  saveToHealth,
  shell,
  slowRoutes,
} from './shell';

/*
 * The page as it runs inside the iPhone app (see shell.ts for what stands in for the app):
 * Apple Health is read directly, files leave through the share sheet, Strava's sign-in comes
 * back through the app's own address, and nothing of the website's installing and updating
 * shows.
 */

test.use({
  locale: 'en-GB',
  timezoneId: 'Europe/London',
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
});

const block = (n: number, extra: Parameters<typeof healthWorkout>[0] | object = {}) =>
  healthWorkout({
    lat: 51.5,
    lon: -0.12 + n * 0.02,
    sizeM: 500,
    start: `2026-11-${String(10 + n).padStart(2, '0')}T07:00:00Z`,
    ...extra,
  });

const toast = (page: Page, text: string | RegExp) =>
  page.locator('.toast', { hasText: text }).first();

test('a first start offers Apple Health, and connecting reads the whole history', async ({
  page,
}) => {
  await asIPhoneApp(page, [
    block(0),
    block(1),
    block(2),
    // A treadmill run and a swim: no ground to claim, and nothing to miss.
    block(3, { indoor: true }),
    block(4, { type: 'HKWorkoutActivityTypeSwimming', noRoute: true }),
    // An outdoor run that was saved without its route: worth a word.
    block(5, { noRoute: true }),
  ]);
  await openApp(page);

  // The welcome screen leads with Health here, and does not ask to be installed.
  const connect = page.getByRole('button', { name: 'Connect Apple Health' });
  await expect(connect).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add runs another way' })).toBeVisible();
  await expect(page.getByText(/Home Screen/i)).toHaveCount(0);

  await connect.click();
  await expect(subline(page)).toHaveText('3 loops from 3 runs');
  expect(await territoryHa(page)).toBeCloseTo(75, 0);
  await expect(toast(page, 'Apple Health: 3 runs added · 1 without a GPS route')).toBeVisible();
  await settled(page);

  await openSection(page, 'Add runs');
  const card = page.locator('.card', {
    has: page.getByRole('heading', { name: 'Apple Health', exact: true }),
  });
  await expect(card).toContainText('Connected.');
  await expect(card).toContainText('Health has shown 6 workouts so far, 3 with a route.');
  await expect(card.getByRole('button', { name: 'Check now' })).toBeEnabled();
  // The export-file recipe is for the website; here Health is read directly.
  await expect(page.getByRole('heading', { name: 'Apple Health and Fitness' })).toHaveCount(0);
  // The report of what was read.
  await expect(page.locator('.card', { hasText: /^Apple Health ·/ })).toContainText(
    '3 runs added · 1 without a GPS route',
  );

  // The app's files are part of the app: no service worker, no "install" hint.
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations())).toHaveLength(0);

  const calls = (await shell(page)).calls;
  expect(calls.filter((c) => c === 'RillingHealth.changes')).toHaveLength(1);
  // A route is asked for with every outdoor workout, never for the treadmill.
  expect(calls.filter((c) => c === 'RillingHealth.route')).toHaveLength(5);
});

test('a run finished later is picked up, and nothing is read twice', async ({ page }) => {
  await asIPhoneApp(page, [block(0)]);
  await openApp(page);
  await page.getByRole('button', { name: 'Connect Apple Health' }).click();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await settled(page);

  await openSection(page, 'Add runs');
  const check = page.getByRole('button', { name: 'Check now' });
  await check.click();
  await expect(toast(page, 'Apple Health: nothing new.')).toBeVisible();

  await saveToHealth(page, block(1));
  await check.click();
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  expect(await territoryHa(page)).toBeCloseTo(50, 0);

  // Starting the app again: still connected, the runs are here, and Health is asked only for
  // what is new since.
  await settled(page);
  await saveToHealth(page, block(2));
  await page.reload();
  await expect(subline(page)).toHaveText('3 loops from 3 runs');
  await expect(toast(page, 'Apple Health: 1 run added')).toBeVisible();
  const calls = (await shell(page)).calls;
  expect(calls.filter((c) => c === 'RillingHealth.route')).toHaveLength(1);
});

test('a workout that is in Health before its route waits for it', async ({ page }) => {
  // A run that ended half an hour ago: the watch has handed over the workout, not yet its route.
  const run = block(0, { start: new Date(Date.now() - 45 * 60_000).toISOString() });
  const route = run.route!;
  delete run.route;
  await asIPhoneApp(page, [run]);
  await openApp(page);
  await page.getByRole('button', { name: 'Connect Apple Health' }).click();

  // Not written off as a run without a route, and the empty screen says what is going on.
  await expect(
    toast(page, /nothing new yet, but one workout has no route in Health so far/),
  ).toBeVisible();
  await expect(
    page.getByText('Apple Health has a workout without its route so far.', { exact: false }),
  ).toBeVisible();
  await openSection(page, 'Add runs');
  const card = page.locator('.card', {
    has: page.getByRole('heading', { name: 'Apple Health', exact: true }),
  });
  await expect(card).toContainText('One workout is in Health without its route so far.');
  // While the route is still awaited, nothing says that routes are switched off.
  await expect(card).not.toContainText('None of your outdoor workouts came with a route');
  await expect(page.locator('.card', { hasText: /^Apple Health ·/ })).toHaveCount(0);

  // The route arrives. Health's list of workouts does not change, yet the next start finds it.
  await attachRoute(page, run.id, route);
  await page.reload();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await expect(toast(page, 'Apple Health: 1 run added')).toBeVisible();
  const calls = (await shell(page)).calls;
  // "The screen may lock" as the page starts (one loaded again in mid-read never said so), then
  // on for the read and off after it.
  expect(calls.filter((c) => c === 'RillingHealth.keepAwake')).toHaveLength(3);
});

test('a Health that holds only indoor sessions is not told that routes are switched off', async ({
  page,
}) => {
  await asIPhoneApp(page, [
    block(0, { indoor: true }),
    block(1, { type: 'HKWorkoutActivityTypeYoga', noRoute: true }),
  ]);
  await openApp(page);
  await page.getByRole('button', { name: 'Connect Apple Health' }).click();

  // The empty screen says what Health showed, and does not send the user to a switch.
  const note = page.locator('.welcome .note');
  await expect(note).toContainText('showed Rilling only workouts without a route to draw');
  await expect(note).not.toContainText('switch routes on');
  await openSection(page, 'Add runs');
  const card = page.locator('.card', {
    has: page.getByRole('heading', { name: 'Apple Health', exact: true }),
  });
  await expect(card).toContainText('Health has shown 2 workouts so far, 0 with a route.');
  await expect(card).toContainText('only workouts that have no route to draw');
  await expect(card).not.toContainText('None of your outdoor workouts came with a route');
});

test('a run deleted here stays deleted until everything is read again', async ({ page }) => {
  await asIPhoneApp(page, [block(0), block(1)]);
  await openApp(page);
  await page.getByRole('button', { name: 'Connect Apple Health' }).click();
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  await settled(page);

  await openSection(page, 'Runs');
  await page.locator('.run-row').first().click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Really delete' }).click();
  await expect(subline(page)).toHaveText('1 loop from 1 run');

  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(toast(page, 'Apple Health: nothing new.')).toBeVisible();
  await expect(subline(page)).toHaveText('1 loop from 1 run');

  await page.getByText('More', { exact: true }).click();
  await page.getByRole('button', { name: 'Read everything again' }).click();
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
});

test('a backup leaves through the share sheet', async ({ page }) => {
  await asIPhoneApp(page, [block(0)]);
  await openApp(page);
  await page.getByRole('button', { name: 'Connect Apple Health' }).click();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await settled(page);

  await openSection(page, 'Settings');
  await page.getByRole('button', { name: 'Save a backup' }).click();
  await expect(toast(page, /Backup with 1 run handed over/)).toBeVisible();

  const { written, shared } = await shell(page);
  expect(written).toHaveLength(1);
  expect(written[0]!.path).toMatch(/^rilling-backup-.*\.json$/);
  expect(written[0]!.directory).toBe('CACHE');
  const backup = JSON.parse(written[0]!.data) as { activities: unknown[] };
  expect(backup.activities).toHaveLength(1);
  expect(shared).toEqual([
    {
      files: [`file:///var/mobile/Containers/Data/Library/Caches/${written[0]!.path}`],
      title: written[0]!.path,
    },
  ]);
});

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };

/** A run as Strava lists it: a square block of streets, `n` blocks east of the first. */
const onStrava = (n: number) => {
  const square = routePoints({ lat: 51.5, lon: -0.12 + n * 0.02, sizeM: 500, start: '' });
  return {
    id: 9000000001 + n,
    name: 'Lunch loop',
    sport_type: 'Run',
    type: 'Run',
    start_date: `2026-11-${20 + n}T12:00:00Z`,
    distance: 2000,
    moving_time: 660,
    elapsed_time: 700,
    start_latlng: square[0],
    end_latlng: square[square.length - 1],
    map: {
      id: `a${9000000001 + n}`,
      summary_polyline: encodePolyline(square),
      resource_state: 2,
    },
  };
};

/** What stands in for Strava: its sign-in page, its token desk and its list of activities. */
async function stravaStandIn(page: Page, listed: ReturnType<typeof onStrava>[]) {
  const seen = { asked: [] as URL[], tokenRequests: [] as string[], lists: 0 };
  // The shell hands Strava's page to Safari; the page inside the app stays where it is.
  await page.route('https://www.strava.com/oauth/authorize**', async (route: Route) => {
    seen.asked.push(new URL(route.request().url()));
    // "No content": the browser stays on the page it is on, as the page inside the app does.
    await route.fulfill({ status: 204 });
  });
  await page.route('https://www.strava.com/oauth/token', async (route: Route) => {
    seen.tokenRequests.push(route.request().postData() ?? '');
    await route.fulfill({
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify({
        token_type: 'Bearer',
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_at: Math.floor(Date.now() / 1000) + 21_600,
        expires_in: 21_600,
        athlete: { id: 1, firstname: 'Robin', lastname: 'Example' },
      }),
    });
  });
  await page.route('https://www.strava.com/api/v3/athlete/activities**', async (route: Route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const first = new URL(request.url()).searchParams.get('page') === '1';
    if (first) seen.lists++;
    await route.fulfill({
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify(first ? listed : []),
    });
  });
  return seen;
}

/** Type the keys and sign in at Strava, as far as the app being opened with the way back. */
async function connectStrava(page: Page, seen: Awaited<ReturnType<typeof stravaStandIn>>) {
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  await page.getByLabel('Client ID').fill('123456');
  await page.getByLabel('Client Secret').fill('0123456789abcdef0123456789abcdef01234567');
  await page.getByRole('button', { name: 'Connect with Strava' }).click();
  await expect.poll(() => seen.asked.length).toBe(1);
  const state = seen.asked[0]!.searchParams.get('state')!;
  await openWithAddress(
    page,
    `rilling://localhost/strava?state=${state}&code=${'c0de'.repeat(10)}&scope=read,activity:read_all`,
  );
  await expect(page.getByText('Connected as Robin Example.')).toBeVisible();
}

test("Strava's sign-in comes back through the app's own address", async ({ page }) => {
  const seen = await stravaStandIn(page, [onStrava(0)]);
  const { asked, tokenRequests } = seen;

  await asIPhoneApp(page);
  await openApp(page);
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  // What to type into Strava's form for the app.
  await expect(page.getByText('localhost', { exact: true }).first()).toBeVisible();
  await page.getByLabel('Client ID').fill('123456');
  await page.getByLabel('Client Secret').fill('0123456789abcdef0123456789abcdef01234567');
  // The app speaks of the iPhone, not of a browser.
  await expect(page.getByText('The keys are saved on this iPhone only')).toBeVisible();
  await page.getByRole('button', { name: 'Connect with Strava' }).click();

  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]!.searchParams.get('redirect_uri')).toBe('rilling://localhost/strava');
  const state = asked[0]!.searchParams.get('state')!;
  // While Safari shows Strava's page, the app says how the way back works here: no code is
  // shown anywhere in the app's sign-in.
  const waitingNote = page.locator('.note', { hasText: 'Waiting for Strava.' });
  await expect(waitingNote).toContainText('brings you back here by itself');
  await expect(waitingNote).not.toContainText('showed you a code');
  await expect(waitingNote.getByLabel('Address of the page Safari stopped on')).toBeVisible();
  await expect(waitingNote.getByRole('button', { name: 'Use address' })).toBeDisabled();

  // A link from somewhere else, with somebody else's code, opens the app: nothing happens.
  await openWithAddress(
    page,
    `rilling://localhost/strava?state=rl-${'66'.repeat(16)}&code=${'bad0'.repeat(10)}`,
  );
  // Safari follows Strava's redirect and iOS opens the app with it.
  await openWithAddress(
    page,
    `rilling://localhost/strava?state=${state}&code=${'c0de'.repeat(10)}&scope=read,activity:read_all`,
  );

  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await expect(page.getByText('Connected as Robin Example.')).toBeVisible();
  expect(tokenRequests).toHaveLength(1);
  expect(new URLSearchParams(tokenRequests[0]).get('code')).toBe('c0de'.repeat(10));
});

test('a Strava sync that falls due while Apple Health is being read is made once the read is over', async ({
  page,
}) => {
  const listed = [onStrava(1)];
  const seen = await stravaStandIn(page, listed);
  await asIPhoneApp(page, [block(0)]);
  await openApp(page);
  await page.getByRole('button', { name: 'Connect Apple Health' }).click();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  await settled(page);
  await openSection(page, 'Add runs');
  await connectStrava(page, seen);
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  await settled(page);
  const before = seen.lists;

  // An hour later there is a new run in Health and another on Strava, and Health is slow.
  await page.evaluate(() => {
    const session = JSON.parse(localStorage.getItem('rilling.strava.v1')!);
    session.lastSyncAt -= 3_600_000;
    localStorage.setItem('rilling.strava.v1', JSON.stringify(session));
  });
  listed.push(onStrava(2));
  await saveToHealth(page, block(3));
  await slowRoutes(page, 2500);
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.locator('.jobbar')).toBeVisible();
  // The app comes to the front in the middle of that read: Strava's sync is due, the bar is taken.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(600);
  await expect(page.locator('.jobbar')).toBeVisible();
  expect(seen.lists).toBe(before);

  // The read ends, and the sync that was due is made without anything further being pressed.
  await expect(subline(page)).toHaveText('4 loops from 4 runs', { timeout: 20_000 });
  expect(seen.lists).toBe(before + 1);
});
