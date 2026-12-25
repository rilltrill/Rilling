import { expect, test, type Locator, type Page } from '@playwright/test';
import { dock, isPhoneLayout, openApp, settled } from './helpers';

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

async function openDemo(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await openApp(page);
  await page.getByRole('button', { name: 'Try it with demo runs' }).click();
  await settled(page);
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
