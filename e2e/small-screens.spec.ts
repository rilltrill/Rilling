import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  connectSlowStrava,
  dock,
  gpxFile,
  importFiles,
  isPhoneLayout,
  openApp,
  openSection,
  settled,
  subline,
} from './helpers';

/*
 * Things that must fit where they are shown, on the smallest phones as on a desk: nothing cut
 * off by the edge of its sheet, nothing pushed under its neighbour.
 */

test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });

const PHONES = [
  { width: 390, height: 844 },
  { width: 375, height: 667 },
  { width: 320, height: 568 },
];
const DESK = { width: 1440, height: 900 };

/** Open the app at a size with the demo runs in it, their ground worked out. */
async function openDemo(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await openApp(page);
  await page.getByRole('button', { name: 'Try it with demo runs' }).click();
  // A busy machine takes its time over this.
  await expect(subline(page)).toHaveText(/^\d+ loops from \d+ runs$/, { timeout: 30_000 });
  await expect(page.locator('.jobbar')).toHaveCount(0, { timeout: 30_000 });
}

const boxOf = async (el: Locator) => {
  const box = (await el.boundingBox())!;
  return { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
};

// ------------------------------------------------------------------ the charts' value bubble

for (const size of [...PHONES, DESK]) {
  test(`at ${size.width}x${size.height} a chart's bubble is whole for every point`, async ({
    page,
  }) => {
    test.skip(isPhoneLayout(page) !== size.width < 700, 'Another test covers this layout');
    await openDemo(page, size);
    await dock(page, 'Stats').click();
    await expect(page.getByRole('heading', { name: 'Statistics', exact: true })).toBeVisible();

    for (const chart of await page.locator('figure.chart').all()) {
      const title = await chart.locator('figcaption, .chart-head').first().innerText();
      const plot = chart.locator('.chart-plot');
      const tip = chart.locator('.chart-tip');
      await plot.scrollIntoViewIfNeeded();
      await plot.locator('svg').focus();
      // The first press picks the latest point; from there, back to the first one.
      await page.keyboard.press('ArrowRight');
      await expect(tip).toBeVisible();
      const texts = new Set<string>();
      for (let step = 0; step < 80; step++) {
        const text = (await tip.innerText()).replace(/\n/g, ' / ');
        if (texts.has(text)) break;
        texts.add(text);
        const bubble = await boxOf(tip);
        const room = await boxOf(plot);
        const where = `${title.split('\n')[0]}, "${text}": bubble ${bubble.left}..${bubble.right}, plot ${room.left}..${room.right}`;
        expect(bubble.left, where).toBeGreaterThanOrEqual(room.left - 0.5);
        expect(bubble.right, where).toBeLessThanOrEqual(room.right + 0.5);
        // The figure itself, the bubble's first line, is never shortened: its text ends inside
        // the bubble.
        const figureEnds = await tip.locator('strong').evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return text.getBoundingClientRect().right;
        });
        expect(figureEnds, where).toBeLessThanOrEqual(bubble.right);
        // And the bubble does not lie on the very point it is about: the dot on the line, or the
        // top of the bar. (A month without new ground has no bar.)
        const mark = chart.locator('.dot, .bar.active');
        if (await mark.count()) {
          const drawn = await boxOf(mark.first());
          const at = {
            x: (drawn.left + drawn.right) / 2,
            y: Math.min(drawn.top + 5, drawn.bottom),
          };
          const covered =
            at.x > bubble.left && at.x < bubble.right && at.y > bubble.top && at.y < bubble.bottom;
          expect(covered, `${where}; its point at ${at.x},${at.y} is under the bubble`).toBe(false);
        }
        await page.keyboard.press('ArrowLeft');
      }
      // Every point was stepped through, not just one.
      expect(texts.size, title).toBeGreaterThan(5);
    }
  });
}

test('the bubble of a point tapped in the middle of a chart is not cut off on a phone', async ({
  page,
}) => {
  test.skip(!isPhoneLayout(page), 'This is about a tap on a phone');
  await openDemo(page, { width: 320, height: 568 });
  await dock(page, 'Stats').click();
  await expect(page.getByRole('heading', { name: 'Statistics', exact: true })).toBeVisible();
  const chart = page.locator('figure.chart').first();
  const plot = chart.locator('.chart-plot');
  await plot.scrollIntoViewIfNeeded();
  const room = await boxOf(plot);
  for (const share of [0.35, 0.5, 0.62, 0.75]) {
    await plot.locator('svg').click({
      position: { x: (room.right - room.left) * share, y: 60 },
    });
    const bubble = await boxOf(chart.locator('.chart-tip'));
    expect(bubble.left, `tap at ${share}`).toBeGreaterThanOrEqual(room.left - 0.5);
    expect(bubble.right, `tap at ${share}`).toBeLessThanOrEqual(room.right + 0.5);
  }
});

// ------------------------------------------------------------------ the three tiles of a run

for (const size of [
  ...PHONES,
  { width: 360, height: 640 },
  // Low and narrow, as in half of a split screen: the card lies across the screen there too. (It
  // once stood beside the map, some 200 px wide, with its labels cut to "New g…" and "L…".)
  { width: 412, height: 420 },
  { width: 360, height: 400 },
  // Lower still, and just wide enough for the card to stand beside the map, 306 px wide at the
  // least. (Across the screen it was a strip there: 63 px for all it says, the tiles cut off.)
  { width: 479, height: 320, beside: true },
  { width: 440, height: 320, beside: true },
  DESK,
]) {
  test(`at ${size.width}x${size.height} the figures on a run's tiles fit their tiles, in miles as in km`, async ({
    page,
  }) => {
    test.skip(isPhoneLayout(page) !== size.width < 700, 'Another test covers this layout');
    await openDemo(page, size);
    for (const units of ['km', 'miles']) {
      const card = page.locator('.runcard');
      if (await card.count())
        await card.getByRole('button', { name: 'Close', exact: true }).click();
      await openSection(page, 'Settings');
      await page.getByRole('group', { name: 'Units' }).getByRole('button', { name: units }).click();
      await openSection(page, 'Runs');
      await page.locator('.run-row', { hasText: 'Almost made it round' }).first().click();
      await expect(card).toBeVisible();
      // 38.6 acres in miles, 0.16 km² in km: the widest figures the demo has.
      await expect(card.locator('.tile dd').first()).toHaveText(
        units === 'miles' ? '38.6 acres' : '0.16 km²',
      );

      const tiles = await card.locator('.tile').evaluateAll((all) =>
        all.map((tile) => {
          const textEnds = (el: Element) => {
            const text = document.createRange();
            text.selectNodeContents(el);
            return text.getBoundingClientRect().right;
          };
          const box = tile.getBoundingClientRect();
          const style = getComputedStyle(tile);
          const label = tile.querySelector('dt')!;
          const figure = tile.querySelector('dd')!;
          return {
            label: label.textContent,
            figure: figure.textContent,
            left: box.left,
            right: box.right,
            // Where the tile's own room ends: inside its edge and its padding.
            roomEnds:
              box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth),
            figureEnds: textEnds(figure),
            figureLines: Math.round(
              figure.getBoundingClientRect().height /
                parseFloat(getComputedStyle(figure).lineHeight),
            ),
            labelCut: label.scrollWidth > label.clientWidth,
          };
        }),
      );
      expect(tiles.map((t) => t.label)).toEqual(['New ground', 'Enclosed', 'Loops']);
      for (const [i, tile] of tiles.entries()) {
        const what = `${units}, ${tile.label} "${tile.figure}": ${JSON.stringify(tile)}`;
        expect(tile.figureEnds, what).toBeLessThanOrEqual(tile.roomEnds + 0.5);
        expect(tile.figureLines, what).toBe(1);
        expect(tile.labelCut, what).toBe(false);
        if (i > 0) expect(tile.left, what).toBeGreaterThanOrEqual(tiles[i - 1]!.right);
      }

      // The tiles are there to be read when the card opens, not only after scrolling. (Measured
      // once the card has slid into place.)
      await card.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      const body = await boxOf(card.locator('.sheet-body'));
      const row = await boxOf(card.locator('.tiles'));
      const where = `${units}: tiles ${row.top}..${row.bottom}, the card's body ${body.top}..${body.bottom}`;
      expect(row.top, where).toBeGreaterThanOrEqual(body.top);
      expect(row.bottom, where).toBeLessThanOrEqual(body.bottom + 0.5);
      // And beside the map, where the card is as high as the screen allows, so is the beginning
      // of what it says about the run.
      if ('beside' in size) {
        const verdict = await boxOf(card.locator('.verdict'));
        expect(verdict.top + 22, `${units}: the verdict begins at ${verdict.top}`).toBeLessThan(
          body.bottom,
        );
      }
    }
  });
}

test('in a low window too narrow for a card beside the map, the tiles of a run with a long name are in view', async ({
  page,
}) => {
  test.skip(!isPhoneLayout(page), 'This is about the phone layout');
  // Half of a split screen: the card lies across it, below the map buttons, some 140 px high.
  await page.setViewportSize({ width: 360, height: 330 });
  await openApp(page);
  const name = 'Lunch run along the canal and back again with Sam and the dog, slowly';
  await importFiles(page, [
    gpxFile({ lat: 51.5, lon: -0.12, sizeM: 400, start: '2026-04-03T07:00:00Z', name }),
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run', { timeout: 30_000 });
  await settled(page);
  await openSection(page, 'Runs');
  await page.locator('.run-row', { hasText: name }).first().click();
  const card = page.locator('.runcard');
  await expect(card).toBeVisible();
  await expect(card.locator('.tile dt')).toHaveText(['New ground', 'Enclosed', 'Loops']);

  // The name keeps to one line here. (On two lines it left 50 px under the card's head, and the
  // tiles are 60 px high.) Measured once the card has slid into place.
  await card.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const body = await boxOf(card.locator('.sheet-body'));
  const row = await boxOf(card.locator('.tiles'));
  const where = `tiles ${row.top}..${row.bottom}, the card's body ${body.top}..${body.bottom}`;
  expect(row.top, where).toBeGreaterThanOrEqual(body.top);
  expect(row.bottom, where).toBeLessThanOrEqual(body.bottom + 0.5);
  // The card's own buttons are still there to be pressed.
  await card.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(card).toHaveCount(0);
});

// ------------------------------------------------------------------ the territory colours

for (const size of [
  ...PHONES,
  { width: 360, height: 640 },
  // Low windows in which the sheet stands beside the map, at its narrowest and one pixel short
  // of the width at which the six stand in one row again.
  { width: 440, height: 320 },
  { width: 479, height: 320 },
  DESK,
]) {
  test(`at ${size.width}x${size.height} all six territory colours can be seen and pressed`, async ({
    page,
  }) => {
    test.skip(isPhoneLayout(page) !== size.width < 700, 'Another test covers this layout');
    await openDemo(page, size);
    await openSection(page, 'Settings');
    const colours = page.getByRole('group', { name: 'Territory colour' }).getByRole('button');
    await expect(colours).toHaveCount(6);
    const sheet = await boxOf(page.locator('.sheet'));
    for (const colour of await colours.all()) {
      const name = await colour.getAttribute('aria-label');
      const box = await boxOf(colour);
      expect(box.left, name!).toBeGreaterThanOrEqual(sheet.left);
      expect(box.right, name!).toBeLessThanOrEqual(sheet.right);
      // A press in its middle lands on it, not on the map beside the sheet.
      const hit = await colour.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return at?.closest('button') === el;
      });
      expect(hit, name!).toBe(true);
    }
    // No two lie on top of each other.
    const boxes = await Promise.all((await colours.all()).map(boxOf));
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        const apart =
          a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
        expect(apart).toBe(true);
      }
    }
    const mint = page.getByRole('button', { name: 'Mint', exact: true });
    await mint.click();
    await expect(mint).toHaveAttribute('aria-pressed', 'true');
  });
}

// ------------------------------------------------------------------ sheets on a phone held sideways

for (const size of [
  // The narrowest low window in which a sheet stands beside the map. (Under the headline, across
  // the screen, it was 131 px high there.)
  { width: 440, height: 320 },
  { width: 568, height: 320 },
  { width: 667, height: 375 },
  // Wide enough for the side column of a computer, and as low as the others.
  { width: 844, height: 390 },
]) {
  test(`on a phone held sideways (${size.width}x${size.height}) every sheet can be read, also while the banner about new ground is up`, async ({
    page,
  }) => {
    test.skip(!isPhoneLayout(page), 'This is about a phone');
    await openDemo(page, size);
    // The demo's ground is new: the banner about it is up for some 14 seconds. The message about
    // the demo lies over the top of the screen for a few seconds; it is sent away.
    const banner = page.locator('.gain');
    await expect(banner).toBeVisible();
    for (const message of await page.locator('.toast').all()) {
      await message
        .getByRole('button', { name: 'Dismiss' })
        .click({ timeout: 2000 })
        .catch(() => undefined);
    }
    await expect(page.locator('.toast')).toHaveCount(0);

    let withBanner = 0;
    for (const name of ['Runs', 'Stats', 'Add runs', 'Settings'] as const) {
      await dock(page, name).click();
      const sheet = page.locator('.sheet');
      await expect(sheet.getByRole('heading', { level: 2 })).toBeVisible();
      // Slid into place.
      await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      // The banner has given way to the sheet for as long as it lasts.
      const bannerUp = (await banner.count()) > 0;
      if (bannerUp) withBanner++;
      await expect(banner).toBeHidden();

      const box = await boxOf(sheet);
      const body = await boxOf(sheet.locator('.sheet-body'));
      const what = `${name}${bannerUp ? ', banner up' : ''}: sheet ${JSON.stringify(box)}`;
      // On the screen and above the dock, over most of the screen's height: not a sliver.
      expect(box.top, what).toBeGreaterThanOrEqual(0);
      expect(box.left, what).toBeGreaterThanOrEqual(0);
      expect(box.right, what).toBeLessThanOrEqual(size.width);
      expect(box.bottom, what).toBeLessThanOrEqual((await boxOf(page.locator('.dock'))).top);
      expect(box.bottom - box.top, what).toBeGreaterThanOrEqual(size.height * 0.65);
      expect(body.bottom - body.top, what).toBeGreaterThanOrEqual(150);
      // Nothing is cut off sideways.
      expect(
        await sheet.locator('.sheet-body').evaluate((el) => el.scrollWidth <= el.clientWidth),
        what,
      ).toBe(true);
      // Its Close button is not under one of the map's buttons, and closes it.
      const close = sheet.getByRole('button', { name: 'Close', exact: true });
      const pressed = await close.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return at === el || el.contains(at);
      });
      expect(pressed, what).toBe(true);
      await close.click();
      await expect(sheet).toHaveCount(0);
    }
    // The first sheet at least was opened while the banner was still up.
    expect(withBanner).toBeGreaterThan(0);
  });
}

test('on a phone held sideways the banner about new ground waits until the sheet over it is closed', async ({
  page,
}) => {
  test.skip(!isPhoneLayout(page), 'This is about a phone');
  await openDemo(page, { width: 568, height: 320 });
  const banner = page.locator('.gain');
  await expect(banner).toBeVisible();
  await dock(page, 'Runs').click();
  await expect(page.locator('.sheet')).toBeVisible();
  await expect(banner).toBeHidden();
  // Longer than the banner lasts: where it cannot be seen its seconds do not run.
  await page.waitForTimeout(15_000);
  await page.locator('.sheet').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('of new ground');
  // Seen again, it has its time and then goes as it does anywhere.
  await page.waitForTimeout(10_000);
  await expect(banner).toBeVisible();
  await expect(banner).toHaveCount(0, { timeout: 8_000 });
});

test('in a window on a computer between 441 and 520 px high the banner about new ground shows above the open panel, and has its time', async ({
  page,
}) => {
  test.skip(isPhoneLayout(page), 'This is about a window on a computer');
  await page.setViewportSize({ width: 1280, height: 500 });
  await openApp(page);
  await importFiles(page, [
    gpxFile({ lat: 51.5, lon: -0.12, sizeM: 400, start: '2026-04-03T07:00:00Z' }),
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run', { timeout: 30_000 });
  await settled(page);
  // On a computer the panel the runs were added through stays open. The banner does not wait
  // for it to be closed, as it does on a low phone: it might never be.
  const panel = page.locator('.sheet');
  await expect(panel.getByRole('heading', { name: 'Add runs', exact: true })).toBeVisible();
  const banner = page.locator('.gain');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('of new ground');
  expect((await boxOf(banner)).bottom).toBeLessThanOrEqual((await boxOf(panel)).top);
  // Its 14 seconds run while the panel is open, and then it goes.
  await expect(banner).toHaveCount(0, { timeout: 20_000 });
  await expect(panel).toBeVisible();
});

test('in a window on a computer as low as a phone held sideways the banner waits for the panel to be closed, as it does on the phone', async ({
  page,
}) => {
  test.skip(isPhoneLayout(page), 'This is about a window on a computer');
  // Up to 440 px high the layout is the low one on any device: the panel has the whole height,
  // 234 px of it for its contents here. With the banner above it, 129 would be left.
  await page.setViewportSize({ width: 1024, height: 400 });
  await openApp(page);
  await importFiles(page, [
    gpxFile({ lat: 51.5, lon: -0.12, sizeM: 400, start: '2026-04-03T07:00:00Z' }),
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run', { timeout: 30_000 });
  await settled(page);
  const panel = page.locator('.sheet');
  await expect(panel.getByRole('heading', { name: 'Add runs', exact: true })).toBeVisible();
  const banner = page.locator('.gain');
  await expect(banner).toHaveCount(1);
  await expect(banner).toBeHidden();
  const body = await boxOf(panel.locator('.sheet-body'));
  expect(body.bottom - body.top).toBeGreaterThanOrEqual(230);
  // Longer than the banner lasts: where it cannot be seen its seconds do not run.
  await page.waitForTimeout(15_000);
  await expect(banner).toHaveCount(1);
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('of new ground');
  // Seen, it has its time and then goes as it does anywhere.
  await page.waitForTimeout(10_000);
  await expect(banner).toBeVisible();
  await expect(banner).toHaveCount(0, { timeout: 8_000 });
});

// ------------------------------------------------------------------ the progress bar

/** Whether the progress bar keeps clear of the map buttons, and a press on Stop reaches Stop. */
async function progressBar(page: Page) {
  return page.locator('.jobbar').evaluate((bar) => {
    const stop = bar.querySelector('button')!;
    const s = stop.getBoundingClientRect();
    const b = bar.getBoundingClientRect();
    const pressed = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
    const under = [...document.querySelectorAll('.mapctl-group')]
      .map((group) => group.getBoundingClientRect())
      .filter(
        (g) =>
          g.width > 0 &&
          g.left < b.right &&
          b.left < g.right &&
          g.top < b.bottom &&
          b.top < g.bottom,
      );
    return {
      clearOfTheMapButtons: under.length === 0,
      stopCanBePressed: pressed === stop || stop.contains(pressed),
      onScreen: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
    };
  });
}

test('on a narrow phone the progress bar and its Stop button keep clear of the map buttons', async ({
  page,
}) => {
  test.skip(!isPhoneLayout(page), 'This is about a phone');
  await openDemo(page, { width: 320, height: 568 });
  // A sync with Strava that does not end: its bar stays up.
  const strava = await connectSlowStrava(page);
  const bar = page.locator('.jobbar');
  const fine = { clearOfTheMapButtons: true, stopCanBePressed: true, onScreen: true };

  // With nothing open, all the map buttons stand beside it.
  const sheet = page.locator('.sheet');
  if (await sheet.count()) await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show the routes of my runs' })).toBeVisible();
  expect(await progressBar(page), 'nothing open').toEqual(fine);

  // With a run's card open on a low screen the headline is gone, and the bar stands at the top,
  // beside the two buttons that stay. (A message drops in over the top of the screen for a few
  // seconds, as it does over the headline: the one about Strava has to go first.)
  await page.setViewportSize({ width: 320, height: 480 });
  await openSection(page, 'Runs');
  await page.locator('.run-row', { hasText: 'Almost made it round' }).first().click();
  await expect(page.locator('.runcard')).toBeVisible();
  await expect(page.locator('.statcard')).toBeHidden();
  await expect(page.locator('.toast')).toHaveCount(0, { timeout: 15_000 });
  expect(await progressBar(page), 'a card open on a low screen').toEqual(fine);

  // And Stop stops it.
  await bar.getByRole('button', { name: 'Stop' }).click();
  await expect(bar).toHaveCount(0);
  strava.answer();
});
