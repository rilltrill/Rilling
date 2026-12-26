import { expect, type Locator, type Page, type Route } from '@playwright/test';

/** Metres per degree of latitude; good enough for laying out test routes. */
const M_PER_DEG = 111_320;

export interface RouteOptions {
  /** South-west corner (square) or start (line). */
  lat: number;
  lon: number;
  /** Side of the square, or length of the line, in metres. */
  sizeM: number;
  /** ISO time of the first point. */
  start: string;
  name?: string;
  shape?: 'square' | 'line';
}

/** The corners of a route, as [lat, lon] pairs, with a point every ten metres or so in between. */
export function routePoints(o: RouteOptions): [number, number][] {
  const dLat = o.sizeM / M_PER_DEG;
  const dLon = o.sizeM / (M_PER_DEG * Math.cos((o.lat * Math.PI) / 180));
  const corners: [number, number][] =
    o.shape === 'line'
      ? [
          [o.lat, o.lon],
          [o.lat, o.lon + dLon],
        ]
      : [
          [o.lat, o.lon],
          [o.lat + dLat, o.lon],
          [o.lat + dLat, o.lon + dLon],
          [o.lat, o.lon + dLon],
          [o.lat, o.lon],
        ];
  const steps = Math.max(2, Math.round(o.sizeM / 10));
  const points: [number, number][] = [corners[0]!];
  for (let c = 1; c < corners.length; c++) {
    const [aLat, aLon] = corners[c - 1]!;
    const [bLat, bLon] = corners[c]!;
    for (let i = 1; i <= steps; i++) {
      points.push([aLat + ((bLat - aLat) * i) / steps, aLon + ((bLon - aLon) * i) / steps]);
    }
  }
  return points;
}

/** A recorded run as a GPX file: a square lap by default, or a straight line. Pace about 5:30/km. */
export function gpxFile(o: RouteOptions): { name: string; mimeType: string; buffer: Buffer } {
  const t0 = Date.parse(o.start);
  const points = routePoints(o)
    .map(
      ([lat, lon], i) =>
        `<trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"><ele>12</ele><time>${new Date(t0 + i * 3300).toISOString()}</time></trkpt>`,
    )
    .join('\n');
  const name = o.name ?? 'Test run';
  const text = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="e2e" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><time>${o.start}</time></metadata>
<trk><name>${name}</name><type>running</type><trkseg>
${points}
</trkseg></trk></gpx>`;
  return {
    name: `${name.toLowerCase().replace(/\W+/g, '-')}.gpx`,
    mimeType: 'application/gpx+xml',
    buffer: Buffer.from(text),
  };
}

/** Google's "encoded polyline" at five decimals: the form Strava's API gives routes in. */
export function encodePolyline(points: [number, number][]): string {
  let out = '';
  let prevLat = 0;
  let prevLon = 0;
  const put = (value: number) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lat, lon] of points) {
    const iLat = Math.round(lat * 1e5);
    const iLon = Math.round(lon * 1e5);
    put(iLat - prevLat);
    put(iLon - prevLon);
    prevLat = iLat;
    prevLon = iLon;
  }
  return out;
}

/** Open the app on a plain background (no map server needed) and wait until stored data is read. */
export async function openApp(page: Page, query = ''): Promise<void> {
  // Relative to the base address, so the tests also work for a site served from a sub-folder.
  await page.goto(`./?map=blank${query}`);
  await expect(page.locator('.statcard-sub')).not.toHaveText('Loading…');
}

export function dock(page: Page, name: 'Runs' | 'Stats' | 'Add runs' | 'Settings'): Locator {
  return page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('button', { name, exact: true });
}

/** Open one of the four sections (leaving it open if it already is). */
export async function openSection(
  page: Page,
  name: 'Runs' | 'Stats' | 'Add runs' | 'Settings',
): Promise<void> {
  const tab = dock(page, name);
  if ((await tab.getAttribute('aria-pressed')) !== 'true') await tab.click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
}

/** Wait until the app has finished what it was doing (reading files, working out territory). */
export async function settled(page: Page): Promise<void> {
  await expect(page.locator('.jobbar')).toHaveCount(0);
}

/** True when the page is laid out as on a phone: sheets over the map instead of a side column. */
export function isPhoneLayout(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 700;
}

export async function importFiles(
  page: Page,
  files: { name: string; mimeType: string; buffer: Buffer }[],
): Promise<void> {
  // An earlier import must be over first: on a phone the sheet steps aside as it ends when it
  // added ground, and would take the file button away from under this one.
  await settled(page);
  await openSection(page, 'Add runs');
  await page.locator('.dropzone + input[type=file]').setInputFiles(files);
}

/**
 * The report of what the last import did, under "Add runs". On a phone that sheet closes when an
 * import has added ground (so the ground can be seen), so it is opened again here if need be.
 */
export async function importReport(page: Page): Promise<Locator> {
  await settled(page);
  await openSection(page, 'Add runs');
  return page.locator('.card', { hasText: /^Import/ });
}

/** The headline area in hectares, whatever unit the app chose to show it in (metric settings). */
export async function territoryHa(page: Page): Promise<number> {
  const unit = (await page.locator('.statcard-unit').innerText()).trim();
  const shown = (await page.locator('.statcard-value').innerText())
    .replace(unit, '')
    .replace(/,/g, '')
    .trim();
  const perUnit: Record<string, number> = { 'm²': 1e-4, ha: 1, 'km²': 100 };
  const factor = perUnit[unit];
  if (factor === undefined) throw new Error(`Unexpected area unit "${unit}"`);
  return Number(shown) * factor;
}

export const subline = (page: Page): Locator => page.locator('.statcard-sub');

/**
 * Connect the app to a stand-in for strava.com whose list of activities is not answered until
 * `answer` is called: the progress bar of the first sync, with its Stop button, stays up for as
 * long as a test needs it. Comes back with that bar showing.
 */
export async function connectSlowStrava(page: Page): Promise<{ answer: () => void }> {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  let answer = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('https://www.strava.com/oauth/authorize**', async (route: Route) => {
    const asked = new URL(route.request().url()).searchParams;
    const back = new URL(asked.get('redirect_uri')!);
    back.searchParams.set('map', 'blank');
    back.searchParams.set('state', asked.get('state')!);
    back.searchParams.set('code', 'c0de'.repeat(10));
    back.searchParams.set('scope', 'read,activity:read_all');
    await route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await page.route('https://www.strava.com/oauth/token', (route: Route) =>
    route.fulfill({
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        token_type: 'Bearer',
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_at: Math.floor(Date.now() / 1000) + 21_600,
        expires_in: 21_600,
        athlete: { id: 1, firstname: 'Robin', lastname: 'Example' },
      }),
    }),
  );
  await page.route('https://www.strava.com/api/v3/athlete/activities**', async (route: Route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: cors });
    }
    await held;
    // The sync may have been stopped by then, and nobody is waiting for the answer.
    await route
      .fulfill({ contentType: 'application/json', headers: cors, body: '[]' })
      .catch(() => undefined);
  });
  await openSection(page, 'Add runs');
  await page.getByRole('button', { name: 'Set up Strava' }).click();
  await page.getByLabel('Client ID').fill('123456');
  await page.getByLabel('Client Secret').fill('0123456789abcdef0123456789abcdef01234567');
  await page.getByRole('button', { name: 'Connect with Strava' }).click();
  await expect(page.locator('.jobbar').getByRole('button', { name: 'Stop' })).toBeVisible({
    timeout: 20_000,
  });
  return { answer };
}
