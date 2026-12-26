// Draws the app icon and writes every size the manifest and iOS need into public/icons/.
//
//   node scripts/make-icons.mjs
//
// The PNGs are committed, so this only has to be run again when the drawing below changes. It
// renders with the Chromium that Playwright installs (`npx playwright install chromium`).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const BG = '#0b0d10';
const INK = '#c6ff3d';

/**
 * The mark: one closed run with the ground inside it claimed, and the dot where it started.
 *
 * @param {object} o
 * @param {number} o.radius corner radius of the dark tile (0 = full bleed, the platform crops it)
 * @param {number} o.scale  size of the drawing inside the tile; "maskable" icons may be cropped to a
 *                          circle 80% of the width, so theirs is drawn smaller
 */
function svg({ radius, scale }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${radius}" fill="${BG}"/>
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">
    <path d="M168 150c58-46 152-48 206 2 46 43 40 104 4 146-24 28-28 52-52 86-38 54-124 62-176 14-46-42-52-98-30-146 14-32 12-74 48-102z"
      fill="${INK}" fill-opacity=".24" stroke="${INK}" stroke-width="30" stroke-linejoin="round"/>
    <circle cx="168" cy="150" r="27" fill="${BG}" stroke="${INK}" stroke-width="15"/>
  </g>
</svg>
`;
}

const TARGETS = [
  // Shown as they are (browser tabs, Android launcher fallbacks): rounded tile, transparent corners.
  { file: 'icon-192.png', size: 192, radius: 112, scale: 1, transparent: true },
  { file: 'icon-512.png', size: 512, radius: 112, scale: 1, transparent: true },
  // Cropped by the platform to its own shape: full bleed, drawing inside the safe zone.
  { file: 'icon-maskable-512.png', size: 512, radius: 0, scale: 0.74, transparent: false },
  // iOS rounds the corners itself and turns transparency black, so this one is opaque and square.
  { file: 'apple-touch-icon.png', size: 180, radius: 0, scale: 0.9, transparent: false },
];

await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, 'icon.svg'), svg({ radius: 112, scale: 1 }));

const browser = await chromium.launch();
try {
  for (const t of TARGETS) {
    const page = await browser.newPage({
      viewport: { width: t.size, height: t.size },
      deviceScaleFactor: 1,
    });
    const markup = svg(t).replace('<svg ', `<svg width="${t.size}" height="${t.size}" `);
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block}</style>${markup}`,
    );
    await page.screenshot({ path: join(OUT, t.file), omitBackground: t.transparent });
    await page.close();
    console.log('wrote', t.file);
  }
} finally {
  await browser.close();
}
