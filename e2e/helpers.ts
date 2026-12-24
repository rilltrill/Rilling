import { expect, type Locator, type Page } from '@playwright/test';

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
