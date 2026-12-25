import { expect, test, type Page, type Route } from '@playwright/test';
import {
  encodePolyline,
  gpxFile,
  importFiles,
  openApp,
  openSection,
  routePoints,
  settled,
  subline,
  territoryHa,
} from './helpers';

test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });

const CLIENT_ID = '123456';
const CLIENT_SECRET = '0123456789abcdef0123456789abcdef01234567';
const CODE = 'c0de'.repeat(10);
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization',
};

const SQUARE = routePoints({ lat: 51.5, lon: -0.12, sizeM: 500, start: '' });

/** What Strava's activity list looks like for an account with one outdoor run, one treadmill run and one ride. */
const ACTIVITIES = [
  {
    id: 9000000001,
    name: 'Lunch loop',
    sport_type: 'Run',
    type: 'Run',
    start_date: '2026-11-20T12:00:00Z',
    distance: 2000,
    moving_time: 660,
    elapsed_time: 700,
    start_latlng: SQUARE[0],
    end_latlng: SQUARE[SQUARE.length - 1],
    map: { id: 'a9000000001', summary_polyline: encodePolyline(SQUARE), resource_state: 2 },
  },
  {
    id: 9000000002,
    name: 'Treadmill',
    sport_type: 'Run',
    type: 'Run',
    start_date: '2026-11-21T12:00:00Z',
    distance: 5000,
    moving_time: 1500,
    trainer: true,
    start_latlng: [],
    end_latlng: [],
    map: { id: 'a9000000002', summary_polyline: '', resource_state: 2 },
  },
];

interface FakeStrava {
  tokenRequests: string[];
  listRequests: string[];
}

/** Stand in for strava.com: the consent page, the token endpoint and the activity list. */
async function fakeStrava(
  page: Page,
  baseURL: string,
  activities: unknown[] = ACTIVITIES,
): Promise<FakeStrava> {
  const seen: FakeStrava = { tokenRequests: [], listRequests: [] };
  await page.route('https://www.strava.com/oauth/authorize**', async (route: Route) => {
    const asked = new URL(route.request().url()).searchParams;
    expect(asked.get('client_id')).toBe(CLIENT_ID);
    expect(asked.get('response_type')).toBe('code');
    expect(asked.get('scope')).toBe('activity:read_all');
    expect(asked.get('redirect_uri')).toBe(baseURL);
    expect(asked.get('client_secret')).toBeNull();
    const back = new URL(asked.get('redirect_uri')!);
    back.searchParams.set('map', 'blank');
    back.searchParams.set('state', asked.get('state')!);
    back.searchParams.set('code', CODE);
    back.searchParams.set('scope', 'read,activity:read_all');
    await route.fulfill({ status: 302, headers: { location: back.href } });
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
    seen.listRequests.push(request.url());
    expect(request.headers()['authorization']).toBe('Bearer access-1');
    const pageNumber = new URL(request.url()).searchParams.get('page');
    await route.fulfill({
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify(pageNumber === '1' ? activities : []),
    });
  });
  // Signing out tells Strava; nobody is listening in a test.
  await page.route(/https:\/\/www\.strava\.com\/oauth\/(deauthorize|revoke)/, (route) =>
    route.fulfill({ status: 200, headers: CORS, body: '{}' }),
  );
  return seen;
}

test('connecting Strava fetches runs, and disconnecting removes them', async ({
  page,
  baseURL,
}) => {
  const strava = await fakeStrava(page, baseURL!);
  await openApp(page);
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  // Strava may ask for a picture before it shows the keys: the steps say what to do then.
  await expect(
    page.getByText(/If Strava asks for an app icon, any picture will do\./),
  ).toBeVisible();
  await page.getByLabel('Client ID').fill(CLIENT_ID);
  await page.getByLabel('Client Secret').fill(CLIENT_SECRET);
  await page.getByRole('button', { name: 'Connect with Strava' }).click();

  // Back from Strava: signed in, synced, and the one outdoor run has claimed its block.
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toBeCloseTo(25, 0);
  await expect(page.getByText('Connected as Robin Example.')).toBeVisible();
  await expect(page.locator('.card', { hasText: '1 without a GPS route' })).toBeVisible();

  // The one-time code is gone from the address bar and was traded exactly once.
  expect(page.url()).not.toContain('code=');
  expect(strava.tokenRequests).toHaveLength(1);
  const sent = new URLSearchParams(strava.tokenRequests[0]);
  expect(sent.get('grant_type')).toBe('authorization_code');
  expect(sent.get('code')).toBe(CODE);
  expect(sent.get('client_id')).toBe(CLIENT_ID);
  // Paging went on until an empty page came back.
  expect(strava.listRequests).toHaveLength(2);

  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(subline(page)).toHaveText('Add runs to claim your first ground');
});

test('a run whose start and finish Strava hid claims nothing until it is closed by hand', async ({
  page,
  baseURL,
}) => {
  // Strava leaves the first and last 300 m out of the line, and still says where the run began
  // and ended: the two ends of what it shows are 420 m apart, round a corner from each other.
  const hidden = {
    ...ACTIVITIES[0]!,
    map: { ...ACTIVITIES[0]!.map, summary_polyline: encodePolyline(SQUARE.slice(30, -30)) },
  };
  const strava = await fakeStrava(page, baseURL!, [hidden]);
  await openApp(page);
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  await page.getByLabel('Client ID').fill(CLIENT_ID);
  await page.getByLabel('Client Secret').fill(CLIENT_SECRET);
  await page.getByRole('button', { name: 'Connect with Strava' }).click();
  await expect(page.getByText('Connected as Robin Example.')).toBeVisible();
  await expect.poll(() => strava.listRequests.length).toBe(2);
  await settled(page);

  // No line is drawn to the hidden start and finish: whether the corner was run round is not
  // known, so no ground is claimed. The Strava card says so, and what can be done.
  await expect(subline(page)).toHaveText('No loops yet in 1 run');
  const note = page.getByText(/came from Strava without/);
  await expect(note).toHaveText(
    'At the last sync, 1 run came from Strava without its start or finish and was left open. If you did go all the way round, press “Close the loop” on the run’s card where it is offered. Or import your Strava export, described below: its files hold the whole route.',
  );

  // The runner did go all the way round.
  await openSection(page, 'Runs');
  await page.getByRole('button', { name: /Lunch loop/ }).click();
  await page.locator('section.runcard').getByRole('button', { name: 'Close the loop' }).click();
  await expect(subline(page)).toHaveText('1 loop from 1 run');
  // The block without the corner that the joining line cuts: 25 ha less a triangle of 4.5 ha
  // (the headline shows whole hectares).
  const closed = await territoryHa(page);
  expect(closed).toBeGreaterThanOrEqual(20);
  expect(closed).toBeLessThanOrEqual(21);

  // The next sync brings the run again. It stays closed, and there is nothing left to say.
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.poll(() => strava.listRequests.length).toBe(4);
  await settled(page);
  await expect(page.getByText('Connected as Robin Example.')).toBeVisible();
  await expect(note).toHaveCount(0);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
});

test('a run deleted here stays deleted when the next sync finds it on Strava', async ({
  page,
  baseURL,
}) => {
  const strava = await fakeStrava(page, baseURL!);
  // The same workout as Strava's "Lunch loop", recorded by a watch and imported as a file.
  const fromWatch = gpxFile({
    lat: 51.5,
    lon: -0.12,
    sizeM: 500,
    start: '2026-11-20T12:00:00Z',
    name: 'Loop from my watch',
  });
  await openApp(page);
  await importFiles(page, [fromWatch]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');

  await settled(page);
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  await page.getByLabel('Client ID').fill(CLIENT_ID);
  await page.getByLabel('Client Secret').fill(CLIENT_SECRET);
  await page.getByRole('button', { name: 'Connect with Strava' }).click();
  await expect(page.getByText('Connected as Robin Example.')).toBeVisible();
  await expect.poll(() => strava.listRequests.length).toBe(2);
  await settled(page);
  // Strava's copy was recognised as the run that is already here.
  await expect(subline(page)).toHaveText('1 loop from 1 run');

  await openSection(page, 'Runs');
  await page.getByRole('button', { name: /Loop from my watch/ }).click();
  const card = page.locator('section.runcard');
  await card.getByRole('button', { name: 'Delete', exact: true }).click();
  await card.getByRole('button', { name: 'Really delete' }).click();
  await expect(subline(page)).toHaveText('Add runs to claim your first ground');

  // The next sync lists the activity, and there is no copy of it here any more.
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.poll(() => strava.listRequests.length).toBe(4);
  // The progress bar stays up until the sync has stored whatever it found.
  await settled(page);
  await expect(subline(page)).toHaveText('Add runs to claim your first ground');

  // Importing the file again is how it comes back.
  await importFiles(page, [fromWatch]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
});

test('a sign-in that lands in a window which did not start it is never traded for a token', async ({
  page,
}) => {
  const tokenCalls: string[] = [];
  await page.route('**/oauth/token', (route) => {
    tokenCalls.push(route.request().url());
    return route.abort();
  });
  const state = 'rl-00112233445566778899aabbccddeeff';
  await page.goto(`./?map=blank&state=${state}&code=${CODE}&scope=read,activity:read_all`);

  await expect(page.getByRole('heading', { name: 'One more step' })).toBeVisible();
  await expect(page.getByText(`${CODE}.${state}`)).toBeVisible();
  expect(page.url()).not.toContain('code=');
  expect(tokenCalls).toHaveLength(0);

  await page.getByRole('button', { name: 'Stay in this window' }).click();
  await expect(subline(page)).toHaveText('Add runs to claim your first ground');
});

test('a pasted code only works for the sign-in that was started here', async ({ page }) => {
  const tokenCalls: string[] = [];
  await page.route('**/oauth/token', (route) => {
    tokenCalls.push(route.request().postData() ?? '');
    return route.abort();
  });
  await openApp(page);
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  await page.getByLabel('Client ID').fill(CLIENT_ID);
  await page.getByLabel('Client Secret').fill(CLIENT_SECRET);
  // Strava's page does not replace this one (an installed iPhone app stays alive underneath
  // Strava's sign-in sheet): "204 No Content" leaves the current page where it is.
  await page.route('https://www.strava.com/oauth/authorize**', (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.getByRole('button', { name: 'Connect with Strava' }).click();

  await expect(page.getByText('Waiting for Strava.')).toBeVisible();
  const box = page.getByLabel('Sign-in code or link');
  await box.fill(`${CODE}.rl-ffffffffffffffffffffffffffffffff`);
  await page.getByRole('button', { name: 'Use code' }).click();
  await expect(page.getByText(/belongs to a different sign-in attempt/)).toBeVisible();
  expect(tokenCalls).toHaveLength(0);
});
