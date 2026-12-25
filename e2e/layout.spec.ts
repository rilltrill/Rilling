import { expect, test, type Page } from '@playwright/test';
import {
  connectSlowStrava,
  importFiles,
  isPhoneLayout,
  openApp,
  openSection,
  settled,
  subline,
} from './helpers';

/*
 * What can be seen of a selected run: the run itself next to its card, on small and odd screens
 * and after the screen changes shape, and the dashed line that closes a loop.
 */

test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });

/** Metres per degree of latitude; good enough for laying out test routes. */
const M_PER_DEG = 111_320;

/** A run through the given corners ([metres east, metres north] of a place in London). */
function shapeFile(
  name: string,
  corners: [number, number][],
  start: string,
): { name: string; mimeType: string; buffer: Buffer } {
  const lat0 = 51.5;
  const lon0 = -0.12;
  const at = ([east, north]: [number, number]): [number, number] => [
    lat0 + north / M_PER_DEG,
    lon0 + east / (M_PER_DEG * Math.cos((lat0 * Math.PI) / 180)),
  ];
  const points: [number, number][] = [at(corners[0]!)];
  for (let c = 1; c < corners.length; c++) {
    const [aE, aN] = corners[c - 1]!;
    const [bE, bN] = corners[c]!;
    const steps = Math.max(1, Math.round(Math.hypot(bE - aE, bN - aN) / 10));
    for (let i = 1; i <= steps; i++) {
      points.push(at([aE + ((bE - aE) * i) / steps, aN + ((bN - aN) * i) / steps]));
    }
  }
  const t0 = Date.parse(start);
  const text = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="e2e" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><time>${start}</time></metadata>
<trk><name>${name}</name><type>running</type><trkseg>
${points
  .map(
    ([lat, lon], i) =>
      `<trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"><ele>12</ele><time>${new Date(t0 + i * 3300).toISOString()}</time></trkpt>`,
  )
  .join('\n')}
</trkseg></trk></gpx>`;
  return {
    name: `${name.toLowerCase().replace(/\W+/g, '-')}.gpx`,
    mimeType: 'application/gpx+xml',
    buffer: Buffer.from(text),
  };
}

/** Three kilometres along a canal and back on the other bank: a loop 60 m across. */
const CANAL = shapeFile(
  'Canal',
  [
    [0, 0],
    [3000, 0],
    [3000, 60],
    [0, 60],
    [0, 0],
  ],
  '2026-04-01T07:00:00Z',
);
/** The same turned on its end. */
const RIVER = shapeFile(
  'River north',
  [
    [0, 0],
    [0, 3000],
    [60, 3000],
    [60, 0],
    [0, 0],
  ],
  '2026-04-04T07:00:00Z',
);

/**
 * Where the selected run is drawn, and how much of it can really be seen. Null while the map is
 * still moving or has not drawn the run yet.
 */
async function selectedRun(page: Page) {
  return page.evaluate(() => {
    interface MapLike {
      isMoving(): boolean;
      getSource(id: string):
        | {
            serialize(): {
              data: {
                features: {
                  properties: { kind: string };
                  geometry: { coordinates: unknown };
                }[];
              };
            };
          }
        | undefined;
      project(at: [number, number]): { x: number; y: number };
    }
    const map = (window as unknown as { __rillingMap?: MapLike }).__rillingMap;
    const card = document.querySelector('.runcard');
    if (!map || !card || map.isMoving()) return null;
    const features = map.getSource('rl-selected')?.serialize().data.features ?? [];
    if (!features.length) return null;
    const run = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    let points = 0;
    let hidden = 0;
    // Seen: on the screen, with nothing but the map there to be touched.
    const seen = (x: number, y: number): boolean =>
      x >= 0 &&
      y >= 0 &&
      x <= window.innerWidth &&
      y <= window.innerHeight &&
      document.elementFromPoint(x, y)?.closest('.map') != null;
    const walk = (c: unknown, reach: number): void => {
      if (!Array.isArray(c)) return;
      if (typeof c[0] !== 'number') return c.forEach((part) => walk(part, reach));
      const p = map.project(c as [number, number]);
      run.left = Math.min(run.left, p.x - reach);
      run.right = Math.max(run.right, p.x + reach);
      run.top = Math.min(run.top, p.y - reach);
      run.bottom = Math.max(run.bottom, p.y + reach);
      points++;
      const corners: [number, number][] = [
        [-reach, -reach],
        [reach, -reach],
        [-reach, reach],
        [reach, reach],
      ];
      if (!corners.every(([dx, dy]) => seen(p.x + dx, p.y + dy))) hidden++;
    };
    for (const f of features) {
      const kind = f.properties.kind;
      // The filled ground lies under the route; the line and the dots are what must be seen.
      if (kind === 'loops') continue;
      // The dots are up to 8.5 px to their rim, the line 2 px to its edge.
      walk(f.geometry.coordinates, kind === 'start' || kind === 'finish' ? 8.5 : 2);
    }
    const cardBox = card.getBoundingClientRect();
    const mapBox = document.querySelector('.map')!;
    const canvas = mapBox.querySelector('canvas')!;
    return {
      run,
      points,
      hidden,
      // The map has taken on the size of the place it is shown in.
      mapSized:
        canvas.clientWidth === mapBox.clientWidth && canvas.clientHeight === mapBox.clientHeight,
      card: { left: cardBox.left, top: cardBox.top, right: cardBox.right, bottom: cardBox.bottom },
      page: { width: window.innerWidth, height: window.innerHeight },
    };
  });
}

/** Wait until the selected run has come to rest wholly in view, and say where. */
async function runInView(page: Page, what: string) {
  let seen: NonNullable<Awaited<ReturnType<typeof selectedRun>>> | null = null;
  let before = '';
  await expect
    .poll(
      async () => {
        const now = await selectedRun(page);
        const where = now ? JSON.stringify(now.run) : '';
        // At rest: drawn where it was a moment ago.
        const still = where === before;
        before = where;
        if (!now) return 'not drawn yet';
        // A layout of another size is still on its way while the page, or the map on it, is not
        // the size asked for.
        const size = page.viewportSize()!;
        if (now.page.width !== size.width || now.page.height !== size.height || !now.mapSized) {
          return 'not resized yet';
        }
        if (now.hidden > 0) {
          return `${now.hidden} of ${now.points} points hidden, run ${where}, card ${JSON.stringify(now.card)}`;
        }
        seen = now;
        return still ? 'in view' : 'still settling';
      },
      { message: what, timeout: 10_000, intervals: [250] },
    )
    .toBe('in view');
  return seen!;
}

/** Load the demo runs, and wait until their ground is worked out: a busy machine takes a while. */
async function loadDemo(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Try it with demo runs' }).click();
  await expect(subline(page)).toHaveText(/^\d+ loops from \d+ runs$/, { timeout: 30_000 });
  await expect(page.locator('.jobbar')).toHaveCount(0, { timeout: 30_000 });
}

async function openRun(page: Page, name: string): Promise<void> {
  const card = page.locator('.runcard');
  if (await card.count()) await card.getByRole('button', { name: 'Close', exact: true }).click();
  await openSection(page, 'Runs');
  const row = page.locator('.run-row', { hasText: name }).first();
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await expect(page.getByRole('region', { name: `Run: ${name}` })).toBeVisible();
}

// ------------------------------------------------------------------ a long thin run

for (const size of [
  // Between the map buttons and the card there is a strip some 50 px high on these two.
  { width: 375, height: 667 },
  { width: 390, height: 664 },
  { width: 390, height: 844 },
  { width: 320, height: 568 },
  // Too low for a card below all the map buttons (a small phone inside a browser's own bars):
  // the run has the strip beside the two buttons that stay, some 100 px high. On a phone 320 px
  // wide the headline once took all but 45 px of that strip, and the run was drawn under its card.
  { width: 320, height: 480, low: true },
  { width: 320, height: 441, low: true },
  { width: 360, height: 460, low: true },
  // Lower still, but too narrow for a card beside the map (half of a split screen): the card
  // stays across the screen, with the run above it.
  { width: 412, height: 420, low: true },
  { width: 360, height: 400, low: true },
]) {
  test(`on a ${size.width}x${size.height} phone a long thin run is shown above its card, whichever way it lies`, async ({
    page,
  }) => {
    test.skip(!isPhoneLayout(page), 'This is about the phone layout');
    await page.setViewportSize(size);
    await openApp(page);
    await importFiles(page, [CANAL, RIVER]);
    await expect(subline(page)).toHaveText('2 loops from 2 runs', { timeout: 30_000 });
    await settled(page);

    for (const name of ['Canal', 'River north']) {
      await openRun(page, name);
      const seen = await runInView(page, `${name} at ${size.width}x${size.height}`);
      // All of it above the card, on the screen, and big enough to make out.
      expect(seen.run.bottom, name).toBeLessThan(seen.card.top);
      expect(seen.run.left, name).toBeGreaterThan(0);
      expect(seen.run.right, name).toBeLessThan(size.width);
      expect(seen.run.top, name).toBeGreaterThan(0);
      const long = Math.max(seen.run.right - seen.run.left, seen.run.bottom - seen.run.top);
      // In the low strip a run that lies north to south has some 80 px to itself.
      expect(long, name).toBeGreaterThan(size.low ? 60 : 100);
    }
  });
}

test('on a low phone a run is in view above its card while a progress bar is up, and when the bar has gone', async ({
  page,
}) => {
  test.skip(!isPhoneLayout(page), 'This is about the phone layout');
  await page.setViewportSize({ width: 360, height: 460 });
  await openApp(page);
  await importFiles(page, [CANAL, RIVER]);
  await expect(subline(page)).toHaveText('2 loops from 2 runs', { timeout: 30_000 });
  await settled(page);
  // A sync with Strava that does not end. With a card open its bar stands where the headline
  // stood, beside the two map buttons: in the strip the run would have had.
  const strava = await connectSlowStrava(page);
  // Messages drop in over the top of the screen for a few seconds: let them go first.
  const messages = page.locator('.toast');

  for (const name of ['Canal', 'River north']) {
    await openRun(page, name);
    await expect(page.locator('.statcard')).toBeHidden();
    await expect(messages).toHaveCount(0, { timeout: 15_000 });
    const seen = await runInView(page, `${name} with the bar up`);
    expect(seen.run.bottom, name).toBeLessThan(seen.card.top);
  }

  // The bar goes: the card takes its room back, and the run moves to the strip that is free now.
  const withBar = (await page.locator('.runcard').boundingBox())!;
  await page.locator('.jobbar').getByRole('button', { name: 'Stop' }).click();
  await expect(page.locator('.jobbar')).toHaveCount(0);
  await expect(messages).toHaveCount(0, { timeout: 15_000 });
  const seen = await runInView(page, 'the bar gone');
  expect(seen.card.top).toBeLessThan(withBar.y - 30);
  expect(seen.run.bottom).toBeLessThan(seen.card.top);
  strava.answer();
});

// ------------------------------------------------------------------ the screen changes shape

for (const size of [
  { width: 390, height: 844 },
  { width: 375, height: 667 },
  { width: 320, height: 568 },
]) {
  test(`a ${size.width}x${size.height} phone turned on its side and back keeps the run in view`, async ({
    page,
  }) => {
    test.skip(!isPhoneLayout(page), 'This is about a phone');
    await page.setViewportSize(size);
    await openApp(page);
    await loadDemo(page);
    await openRun(page, 'Almost made it round');
    const upright = await runInView(page, 'as opened');

    await page.setViewportSize({ width: size.height, height: size.width });
    const onItsSide = await runInView(page, 'turned on its side');
    // Fitted again to what is free now, not merely somewhere on the screen.
    expect(onItsSide.run.bottom - onItsSide.run.top).toBeGreaterThan(60);

    await page.setViewportSize(size);
    const back = await runInView(page, 'turned back');
    expect(back.run.bottom).toBeLessThan(back.card.top);
    // And as large as it was to begin with.
    expect(back.run.bottom - back.run.top).toBeCloseTo(upright.run.bottom - upright.run.top, -1);

    // A phone opened on its side works the other way round too.
    await page.setViewportSize({ width: size.height, height: size.width });
    await runInView(page, 'on its side again');
  });
}

for (const size of [
  // The narrowest low windows in which the card stands beside the map. (Across the screen it
  // was a strip there, with some 60 px for all it says.)
  { width: 440, height: 380 },
  { width: 479, height: 360 },
  { width: 568, height: 320 },
  { width: 640, height: 360 },
  { width: 667, height: 375 },
  // A larger phone: wide enough on its side for the column of a computer screen, and as low.
  { width: 844, height: 390 },
]) {
  test(`on a phone held sideways (${size.width}x${size.height}) a run's card can be read, with the run beside it`, async ({
    page,
  }) => {
    test.skip(!isPhoneLayout(page), 'This is about a phone');
    await page.setViewportSize(size);
    await openApp(page);
    await loadDemo(page);
    await openRun(page, 'Almost made it round');
    const seen = await runInView(page, 'as opened');

    // What the card says about the run can be read without scrolling: the tiles and the verdict.
    const card = page.locator('.runcard');
    const body = (await card.locator('.sheet-body').boundingBox())!;
    for (const part of [card.locator('.tiles'), card.locator('.verdict')]) {
      const box = (await part.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(body.y);
      expect(box.y + box.height).toBeLessThanOrEqual(body.y + body.height + 0.5);
    }
    // The card's own buttons are not under the map's. (The message about the demo lies over the
    // top of the screen for a few seconds: it has to go first.)
    await expect(page.locator('.toast')).toHaveCount(0, { timeout: 15_000 });
    const close = (await card.getByRole('button', { name: 'Close', exact: true }).boundingBox())!;
    const hit = await page.evaluate(
      ([x, y]) =>
        document.elementFromPoint(x!, y!)?.closest('button')?.getAttribute('aria-label') ?? null,
      [close.x + close.width / 2, close.y + close.height / 2],
    );
    expect(hit).toBe('Close');
    // And the run is on the map beside the card, big enough to make out.
    expect(seen.run.left).toBeGreaterThan(seen.card.right);
    expect(seen.run.bottom - seen.run.top).toBeGreaterThan(100);
  });
}

// ------------------------------------------------------------------ a phone with a notch

for (const phone of [
  // Held sideways: the notch at one end of the screen, the same margin at the other end.
  { width: 844, height: 390, insets: { top: 0, left: 47, right: 47, bottom: 21 } },
  // Upright and low (the upper half of a split screen): the notch above.
  { width: 390, height: 500, insets: { top: 47, left: 0, right: 0, bottom: 34 } },
]) {
  test(`on a ${phone.width}x${phone.height} phone with a notch a run is shown clear of the notch, next to its card`, async ({
    page,
  }) => {
    test.skip(!isPhoneLayout(page), 'This is about a phone');
    await page.setViewportSize({ width: phone.width, height: phone.height });
    // The browser is told of the notch and the home bar as a phone reports them.
    const { insets } = phone;
    const browser = await page.context().newCDPSession(page);
    await browser.send('Emulation.setSafeAreaInsetsOverride', { insets });
    await openApp(page);
    // The page keeps clear of them.
    const dock = (await page.locator('.dock').boundingBox())!;
    expect(dock.x).toBeGreaterThanOrEqual(insets.left);
    expect(dock.y + dock.height).toBeLessThanOrEqual(phone.height - insets.bottom);
    await importFiles(page, [CANAL, RIVER]);
    await expect(subline(page)).toHaveText('2 loops from 2 runs', { timeout: 30_000 });
    await settled(page);

    for (const name of ['Canal', 'River north']) {
      await openRun(page, name);
      // The headline has given way to the card here. (The map once took the edge of the safe
      // part of the screen from the headline: without it, a run that lies north to south was
      // drawn in the margin beside the card on a phone held sideways, where the notch is.)
      await expect(page.locator('.statcard')).toBeHidden();
      const seen = await runInView(page, name);
      const where = `${name}: run ${JSON.stringify(seen.run)}, card ${JSON.stringify(seen.card)}`;
      expect(seen.run.left, where).toBeGreaterThanOrEqual(insets.left);
      expect(seen.run.right, where).toBeLessThanOrEqual(phone.width - insets.right);
      expect(seen.run.top, where).toBeGreaterThanOrEqual(insets.top);
      expect(seen.run.bottom, where).toBeLessThanOrEqual(phone.height - insets.bottom);
      // Beside the card on a phone held sideways, above it on one held upright.
      if (phone.width > phone.height) expect(seen.run.left, where).toBeGreaterThan(seen.card.right);
      else expect(seen.run.bottom, where).toBeLessThan(seen.card.top);
    }
  });
}

test('a window made smaller keeps the run in view', async ({ page }) => {
  test.skip(isPhoneLayout(page), 'This is about a window on a computer');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page);
  await loadDemo(page);
  await openRun(page, 'Almost made it round');
  const wide = await runInView(page, 'as opened');
  for (const size of [
    { width: 1100, height: 700 },
    { width: 900, height: 600 },
  ]) {
    await page.setViewportSize(size);
    const now = await runInView(page, `at ${size.width}x${size.height}`);
    expect(now.run.right).toBeLessThan(size.width);
    expect(now.run.bottom).toBeLessThan(size.height);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const again = await runInView(page, 'wide again');
  expect(again.run.bottom - again.run.top).toBeCloseTo(wide.run.bottom - wide.run.top, -1);
});

test('a map the user has moved is left where they put it when the window changes', async ({
  page,
}) => {
  test.skip(isPhoneLayout(page), 'This is about a window on a computer');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page);
  await loadDemo(page);
  await openRun(page, 'Almost made it round');
  await runInView(page, 'as opened');
  /** The zoom the map has come to rest at; null while it is still moving. */
  const zoomAtRest = () =>
    page.evaluate(() => {
      const map = (
        window as unknown as { __rillingMap: { getZoom(): number; isMoving(): boolean } }
      ).__rillingMap;
      return map.isMoving() ? null : map.getZoom();
    });
  const fitted = (await zoomAtRest())!;
  // Zoom out by hand, well away from the card.
  await page.mouse.move(1000, 450);
  await page.mouse.wheel(0, 600);
  await expect.poll(async () => (await zoomAtRest()) ?? fitted).toBeLessThan(fitted - 0.2);
  const chosen = (await zoomAtRest())!;
  await page.setViewportSize({ width: 1100, height: 700 });
  // Long enough for the run to have been fitted again, had the app been going to.
  await page.waitForTimeout(900);
  expect(await zoomAtRest()).toBeCloseTo(chosen, 5);
});

// ------------------------------------------------------------------ the line that closes a loop

/**
 * The closing line of the selected run, walked from end to end in quarter pixels: for each step
 * whether a dot lies over it, and how bright the screen is there.
 */
async function closingLine(page: Page) {
  const line = await page.evaluate(() => {
    interface MapLike {
      getSource(id: string): {
        serialize(): {
          data: {
            features: {
              properties: { kind: string };
              geometry: { type: string; coordinates: unknown };
            }[];
          };
        };
      };
      project(at: [number, number]): { x: number; y: number };
      queryRenderedFeatures(at: [number, number], o: { layers: string[] }): unknown[];
    }
    const map = (window as unknown as { __rillingMap: MapLike }).__rillingMap;
    const bridge = map
      .getSource('rl-selected')
      .serialize()
      .data.features.find((f) => f.properties.kind === 'bridge');
    if (!bridge) return null;
    const g = bridge.geometry;
    const coords = (
      g.type === 'MultiLineString' ? (g.coordinates as unknown[])[0] : g.coordinates
    ) as [number, number][];
    const a = map.project(coords[0]!);
    const b = map.project(coords[coords.length - 1]!);
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const steps: { x: number; y: number; dot: boolean }[] = [];
    for (let d = 0; d <= length; d += 0.25) {
      const x = a.x + ((b.x - a.x) * d) / length;
      const y = a.y + ((b.y - a.y) * d) / length;
      const dot =
        map.queryRenderedFeatures([x, y], { layers: ['rl-sel-finish', 'rl-sel-start'] }).length > 0;
      steps.push({ x, y, dot });
    }
    return { length, steps };
  });
  if (!line) return null;
  const xs = line.steps.map((s) => s.x);
  const ys = line.steps.map((s) => s.y);
  const clip = {
    x: Math.floor(Math.min(...xs)) - 2,
    y: Math.floor(Math.min(...ys)) - 2,
    width: Math.ceil(Math.max(...xs) - Math.min(...xs)) + 5,
    height: Math.ceil(Math.max(...ys) - Math.min(...ys)) + 5,
  };
  const picture = (await page.screenshot({ clip })).toString('base64');
  const brightness = await page.evaluate(
    async ([png, steps, clip]) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const perPx = image.width / clip.width;
      return steps.map((s) => {
        const [r, g, b] = ctx.getImageData(
          Math.round((s.x - clip.x) * perPx),
          Math.round((s.y - clip.y) * perPx),
          1,
          1,
        ).data;
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      });
    },
    [picture, line.steps, clip] as const,
  );
  // One letter a step: o under a dot, # a dash, . a gap, + in between.
  const clear = brightness.filter((_, i) => !line.steps[i]!.dot);
  const dark = Math.min(...clear);
  const light = Math.max(...clear);
  const drawn = line.steps
    .map((s, i) => {
      if (s.dot) return 'o';
      const level = (brightness[i]! - dark) / (light - dark || 1);
      return level > 0.6 ? '#' : level < 0.3 ? '.' : '+';
    })
    .join('');
  return {
    length: line.length,
    drawn,
    /** How much of the line no dot lies on, in pixels. */
    clear: clear.length / 4,
    contrast: light - dark,
    dashes: drawn.match(/#+/g)?.length ?? 0,
    gaps: (
      drawn
        .replace(/^[^#]*/, '')
        .replace(/[^#]*$/, '')
        .match(/\.+/g) ?? []
    ).length,
  };
}

for (const size of [
  { width: 390, height: 844 },
  { width: 375, height: 667 },
  { width: 320, height: 568 },
  { width: 1440, height: 900 },
  { width: 1280, height: 720 },
]) {
  test(`at ${size.width}x${size.height} the line the card says is drawn on the map is seen as dashes between the dots`, async ({
    page,
  }) => {
    test.skip(isPhoneLayout(page) !== size.width < 700, 'Another test covers this layout');
    await page.setViewportSize(size);
    await openApp(page);
    await loadDemo(page);
    await openRun(page, 'Almost made it round');
    await expect(page.locator('.runcard .verdict')).toContainText('(drawn on the map)');
    await runInView(page, 'as opened');
    // Let the map finish drawing what it has moved to.
    await page.waitForTimeout(600);

    const line = (await closingLine(page))!;
    const where = `${line.length.toFixed(1)} px: ${line.drawn}`;
    // The dots leave the line to be seen: 14 px of it, or all of it where it is shorter.
    expect(line.clear, where).toBeGreaterThanOrEqual(Math.min(line.length, 14) - 1.5);
    // What is seen is light dashes with dark between them, not one unbroken line.
    expect(line.contrast, where).toBeGreaterThan(80);
    expect(line.dashes, where).toBeGreaterThanOrEqual(2);
    expect(line.gaps, where).toBeGreaterThanOrEqual(1);
    // The longer the line, the more of them.
    if (line.length > 30) expect(line.dashes, where).toBeGreaterThanOrEqual(3);
  });
}

// ------------------------------------------------------------------ a closing line too short to see

/**
 * A long run, 24 km round a block of 8 km by 4, that stopped 25 m short of its start. Fitted on
 * a screen, the line that closes it is one to three pixels long and lies under the two dots.
 */
const NEARLY_ROUND = shapeFile(
  'Nearly round',
  [
    [0, 0],
    [8000, 0],
    [8000, 4000],
    [0, 4000],
    [0, 25],
  ],
  '2026-05-03T07:00:00Z',
);

/** The same way round, a little further north, all the way back to the start. */
const ALL_ROUND = shapeFile(
  'All the way round',
  [
    [0, 6000],
    [8000, 6000],
    [8000, 10000],
    [0, 10000],
    [0, 6000],
  ],
  '2026-05-04T07:00:00Z',
);

/**
 * What is drawn round the start of the selected run, on a circle `radius` pixels from it: how
 * many light dashes and how many dark gaps, and how long the closing line is on screen.
 */
async function roundTheStart(page: Page, radius: number) {
  const at = await page.evaluate(() => {
    interface MapLike {
      getSource(id: string): {
        serialize(): {
          data: {
            features: {
              properties: { kind: string };
              geometry: { type: string; coordinates: unknown };
            }[];
          };
        };
      };
      project(at: [number, number]): { x: number; y: number };
    }
    const map = (window as unknown as { __rillingMap: MapLike }).__rillingMap;
    const features = map.getSource('rl-selected').serialize().data.features;
    const place = (kind: string) => {
      const dot = features.find((f) => f.properties.kind === kind);
      return dot ? map.project(dot.geometry.coordinates as [number, number]) : null;
    };
    const start = place('start');
    const finish = place('finish');
    if (!start || !finish) return null;
    return {
      start: { x: start.x, y: start.y },
      lngLat: features.find((f) => f.properties.kind === 'start')!.geometry.coordinates as [
        number,
        number,
      ],
      apart: Math.hypot(finish.x - start.x, finish.y - start.y),
      closed: features.some((f) => f.properties.kind === 'bridge'),
    };
  });
  if (!at) return null;
  const reach = Math.ceil(radius) + 3;
  const clip = {
    x: Math.floor(at.start.x) - reach,
    y: Math.floor(at.start.y) - reach,
    width: 2 * reach + 1,
    height: 2 * reach + 1,
  };
  const picture = (await page.screenshot({ clip })).toString('base64');
  // Round the circle in steps of a quarter pixel.
  const steps = Math.round(2 * Math.PI * radius * 4);
  const brightness = await page.evaluate(
    async ([png, clip, start, radius, steps]) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const perPx = image.width / clip.width;
      const levels: number[] = [];
      for (let i = 0; i < steps; i++) {
        const turn = (i / steps) * 2 * Math.PI;
        const [r, g, b] = ctx.getImageData(
          Math.round((start.x + radius * Math.cos(turn) - clip.x) * perPx),
          Math.round((start.y + radius * Math.sin(turn) - clip.y) * perPx),
          1,
          1,
        ).data;
        levels.push(0.2126 * r! + 0.7152 * g! + 0.0722 * b!);
      }
      return levels;
    },
    [picture, clip, at.start, radius, steps] as const,
  );
  // One letter a step: # light, . dark, + in between. The map is the dark one here: what is
  // drawn of the run is white, what lies around it nearly black.
  let drawn = brightness.map((level) => (level > 180 ? '#' : level < 75 ? '.' : '+')).join('');
  // Begin in a gap, so that a dash across the place where the circle begins counts once.
  const gap = drawn.indexOf('.');
  if (gap > 0) drawn = drawn.slice(gap) + drawn.slice(0, gap);
  return {
    ...at,
    drawn,
    // A dash is what is light between two gaps, however soft its ends are drawn.
    dashes: drawn.split(/\.+/).filter((part) => part.includes('#')).length,
    gaps: drawn.match(/\.+/g)?.length ?? 0,
  };
}

for (const size of [
  { width: 390, height: 844 },
  { width: 1280, height: 720 },
]) {
  test(`at ${size.width}x${size.height} a closing line too short to be seen has a ring of dashes round the start instead`, async ({
    page,
  }) => {
    test.skip(isPhoneLayout(page) !== size.width < 700, 'Another test covers this layout');
    await page.setViewportSize(size);
    await openApp(page);
    await importFiles(page, [NEARLY_ROUND, ALL_ROUND]);
    await expect(subline(page)).toHaveText('2 loops from 2 runs', { timeout: 30_000 });
    await settled(page);
    await expect(page.locator('.toast')).toHaveCount(0, { timeout: 15_000 });

    await openRun(page, 'Nearly round');
    await expect(page.locator('.runcard .verdict')).toContainText('(dashed on the map)');
    await runInView(page, 'the run that stopped short');
    await page.waitForTimeout(600);
    // The ring passes half-way between the dots and the edge of its band: 13.5 px from the start.
    const ring = (await roundTheStart(page, 13.5))!;
    const where = `closing line ${ring.apart.toFixed(1)} px: ${ring.drawn}`;
    // The case this is about: the line cannot be seen, the dots lie on it.
    expect(ring.closed, where).toBe(true);
    expect(ring.apart, where).toBeLessThan(3.6);
    // Fourteen dashes and fourteen gaps go round. Without the ring only the route crosses this
    // circle, on its way out and on its way back.
    expect(ring.dashes, where).toBeGreaterThanOrEqual(12);
    expect(ring.gaps, where).toBeGreaterThanOrEqual(12);
    expect(ring.dashes, where).toBeLessThanOrEqual(15);

    // Zoomed in to where the line is 8 px long, it shows dashes of its own between the dots, and
    // the ring has gone.
    await page.evaluate(
      ([around, by]) => {
        interface MapLike {
          getZoom(): number;
          zoomTo(zoom: number, options: { around: [number, number]; duration: number }): void;
        }
        const map = (window as unknown as { __rillingMap: MapLike }).__rillingMap;
        map.zoomTo(map.getZoom() + by, { around, duration: 0 });
      },
      [ring.lngLat, Math.log2(8 / ring.apart)] as const,
    );
    await page.waitForTimeout(900);
    const closer = (await roundTheStart(page, 13.5))!;
    expect(closer.apart).toBeGreaterThan(7.5);
    expect(closer.dashes, `zoomed in: ${closer.drawn}`).toBeLessThanOrEqual(3);
    const line = (await closingLine(page))!;
    const seen = `${line.length.toFixed(1)} px: ${line.drawn}`;
    expect(line.clear, seen).toBeGreaterThanOrEqual(line.length - 1.5);
    expect(line.contrast, seen).toBeGreaterThan(80);
    expect(line.dashes, seen).toBeGreaterThanOrEqual(1);
    expect(line.gaps + line.dashes, seen).toBeGreaterThanOrEqual(2);

    // A run that came all the way back to its start has no ring: the two are told apart.
    await openRun(page, 'All the way round');
    await expect(page.locator('.runcard .verdict')).not.toContainText('dashed');
    await runInView(page, 'the run that came all the way round');
    await page.waitForTimeout(600);
    const none = (await roundTheStart(page, 13.5))!;
    expect(none.closed).toBe(false);
    expect(none.dashes, `no closing line: ${none.drawn}`).toBeLessThanOrEqual(3);
  });
}
