import { describe, expect, it } from 'vitest';
import type { BBox } from '../../core/types';
import {
  MIN_ROOM_PX,
  bboxShape,
  freeRect,
  leavesRoom,
  marginFor,
  paddingChanged,
  paddingFor,
  type Rect,
  type Size,
} from '../layout';

/**
 * Where on the screen a run is shown. The screens below are laid out by hand from what the app
 * looks like on those devices (the headline card top left, the map buttons down the right, the
 * dock along the bottom, a run's card above the dock), so the answers can be checked against a
 * picture rather than against the code.
 */

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({
  left,
  top,
  right,
  bottom,
});

function overlap(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An iPhone-sized screen with a run's card open. */
const PHONE: Size = { width: 390, height: 844 };
const PHONE_BOUNDS = rect(10, 10, 380, 834);
const HEADLINE = rect(10, 10, 326, 101);
const BUTTONS_TOP = rect(334, 10, 380, 100);
const BUTTONS_LOW = rect(334, 108, 380, 242);
const DOCK = rect(10, 772, 380, 834);
const CARD = rect(10, 429, 380, 764);
const PHONE_WITH_CARD = [HEADLINE, BUTTONS_TOP, BUTTONS_LOW, CARD, DOCK];

/** A box of coordinates that is `w` wide for every `h` it is tall on the map, at the equator. */
function boxOf(w: number, h: number): BBox {
  return [0, -h / 200, w / 100, h / 200];
}

/** Where a shape of proportions w:h ends up, drawn as large as the padding allows and centred. */
function shown(size: Size, padding: ReturnType<typeof paddingFor>, w: number, h: number): Rect {
  const roomW = size.width - padding.left - padding.right;
  const roomH = size.height - padding.top - padding.bottom;
  const scale = Math.min(w > 0 ? roomW / w : Infinity, h > 0 ? roomH / h : Infinity);
  const dw = w > 0 ? w * scale : 0;
  const dh = h > 0 ? h * scale : 0;
  const cx = padding.left + roomW / 2;
  const cy = padding.top + roomH / 2;
  return rect(cx - dw / 2, cy - dh / 2, cx + dw / 2, cy + dh / 2);
}

describe('bboxShape', () => {
  it('is as wide as tall for a square of ground at the equator', () => {
    const { w, h } = bboxShape([10, -0.5, 11, 0.5]);
    expect(w / h).toBeCloseTo(1, 3);
  });

  it('is taller on the map the further north the same degrees are', () => {
    // At 60 degrees north the map stretches north-south by two.
    const { w, h } = bboxShape([10, 59.5, 11, 60.5]);
    expect(h / w).toBeCloseTo(2, 1);
  });

  it('has no size for a single point, and survives coordinates that are not numbers', () => {
    expect(bboxShape([5, 50, 5, 50])).toEqual({ w: 0, h: 0 });
    expect(bboxShape([NaN, NaN, NaN, NaN])).toEqual({ w: 0, h: 0 });
    const poles = bboxShape([-180, -90, 180, 90]);
    expect(Number.isFinite(poles.w)).toBe(true);
    expect(Number.isFinite(poles.h)).toBe(true);
  });
});

describe('marginFor', () => {
  it('leaves at least room for a marker, and more where there is space', () => {
    expect(marginFor(60, 60)).toBe(14);
    expect(marginFor(316, 328)).toBe(25);
    expect(marginFor(2000, 1500)).toBe(44);
    expect(marginFor(2000, 100)).toBe(14);
  });
});

describe('freeRect', () => {
  it('is the whole screen when nothing lies over the map', () => {
    expect(freeRect(PHONE_BOUNDS, [], { w: 1, h: 1 })).toEqual(PHONE_BOUNDS);
  });

  it('puts a compact run beside the map buttons, above the card', () => {
    // Left of the buttons and below the headline there is a patch 324 wide and 328 tall; the
    // full-width strip between the buttons and the card is only 187 tall.
    expect(freeRect(PHONE_BOUNDS, PHONE_WITH_CARD, { w: 1, h: 1 })).toEqual(
      rect(10, 101, 334, 429),
    );
  });

  it('puts a long east-west run in the full-width strip under the buttons instead', () => {
    expect(freeRect(PHONE_BOUNDS, PHONE_WITH_CARD, { w: 4, h: 1 })).toEqual(
      rect(10, 242, 380, 429),
    );
  });

  it('gives a run straight north and back the tallest patch, whatever its width', () => {
    const got = freeRect(PHONE_BOUNDS, PHONE_WITH_CARD, { w: 0, h: 1 })!;
    expect(got.bottom - got.top).toBe(328);
    expect(got.top).toBe(101);
  });

  it('gives a single point the roomiest patch', () => {
    expect(freeRect(PHONE_BOUNDS, PHONE_WITH_CARD, { w: 0, h: 0 })).toEqual(
      rect(10, 101, 334, 429),
    );
  });

  it('uses the map beside the column on a wide screen', () => {
    const bounds = rect(16, 16, 1424, 884);
    const column = [rect(16, 16, 456, 107), rect(16, 115, 456, 806), rect(16, 814, 456, 884)];
    const buttons = [rect(1378, 16, 1424, 106), rect(1378, 114, 1424, 204)];
    const got = freeRect(bounds, [...column, ...buttons], { w: 1, h: 1 })!;
    expect(got.left).toBe(456);
    expect(got.top).toBe(16);
    expect(got.bottom).toBe(884);
    expect(got.right).toBe(1378);
  });

  it('has no answer when the map is all but covered', () => {
    expect(freeRect(PHONE_BOUNDS, [rect(0, 0, 390, 844)], { w: 1, h: 1 })).toBeNull();
    // A sliver 30 pixels high is left: nothing could be made out in it.
    expect(freeRect(PHONE_BOUNDS, [rect(0, 40, 390, 844)], { w: 1, h: 1 })).toBeNull();
    expect(freeRect(rect(0, 0, 0, 0), [], { w: 1, h: 1 })).toBeNull();
  });

  it('ignores things that lie outside the usable screen', () => {
    const outside = [rect(-200, -200, -10, 900), rect(400, 0, 500, 844), rect(0, 900, 390, 990)];
    expect(freeRect(PHONE_BOUNDS, outside, { w: 1, h: 1 })).toEqual(PHONE_BOUNDS);
  });

  it('never answers with a patch that is covered or off the screen, whatever lies where', () => {
    const r = rng(11);
    let answered = 0;
    for (let round = 0; round < 300; round++) {
      const obstacles: Rect[] = [];
      const count = 1 + Math.floor(r() * 6);
      for (let i = 0; i < count; i++) {
        const left = Math.floor(r() * 390) - 20;
        const top = Math.floor(r() * 844) - 20;
        obstacles.push(
          rect(left, top, left + 20 + Math.floor(r() * 300), top + 20 + Math.floor(r() * 400)),
        );
      }
      const shape = { w: r() < 0.1 ? 0 : 0.2 + r() * 3, h: r() < 0.1 ? 0 : 0.2 + r() * 3 };
      const got = freeRect(PHONE_BOUNDS, obstacles, shape);
      if (!got) continue;
      answered++;
      expect(got.left).toBeGreaterThanOrEqual(PHONE_BOUNDS.left);
      expect(got.top).toBeGreaterThanOrEqual(PHONE_BOUNDS.top);
      expect(got.right).toBeLessThanOrEqual(PHONE_BOUNDS.right);
      expect(got.bottom).toBeLessThanOrEqual(PHONE_BOUNDS.bottom);
      expect(got.right - got.left).toBeGreaterThanOrEqual(48);
      expect(got.bottom - got.top).toBeGreaterThanOrEqual(48);
      for (const o of obstacles) expect(overlap(got, o), JSON.stringify({ got, o })).toBe(false);
    }
    expect(answered).toBeGreaterThan(200);
  });
});

describe('paddingFor', () => {
  it('lands a run wholly above its card on a phone, clear of the headline and the buttons', () => {
    for (const [w, h] of [
      [1, 1],
      [1, 3],
      [3, 1],
      [8, 1],
      [1, 8],
    ] as const) {
      const padding = paddingFor(PHONE, PHONE_BOUNDS, PHONE_WITH_CARD, boxOf(w, h));
      const drawn = shown(PHONE, padding, w, h);
      // With room to spare for the start and finish markers on its edge.
      expect(drawn.bottom, `${w}:${h}`).toBeLessThanOrEqual(CARD.top - 14);
      for (const o of PHONE_WITH_CARD) {
        expect(overlap(drawn, o), `${w}:${h} over ${JSON.stringify(o)}`).toBe(false);
      }
      expect(drawn.right - drawn.left > 100 || drawn.bottom - drawn.top > 100, `${w}:${h}`).toBe(
        true,
      );
    }
  });

  it('follows the card when it grows: a taller card pushes the run further up', () => {
    const tall = [HEADLINE, BUTTONS_TOP, BUTTONS_LOW, rect(10, 250, 380, 764), DOCK];
    const before = paddingFor(PHONE, PHONE_BOUNDS, PHONE_WITH_CARD, boxOf(1, 1));
    const after = paddingFor(PHONE, PHONE_BOUNDS, tall, boxOf(1, 1));
    expect(after.bottom).toBeGreaterThan(before.bottom + 150);
    const drawn = shown(PHONE, after, 1, 1);
    expect(drawn.bottom).toBeLessThanOrEqual(250 - 14);
    expect(drawn.top).toBeGreaterThanOrEqual(HEADLINE.bottom);
  });

  it('works on the smallest phones, where the card leaves only a patch beside the buttons', () => {
    const size = { width: 320, height: 568 };
    const bounds = rect(10, 10, 310, 558);
    const over = [
      rect(10, 10, 256, 101),
      rect(264, 10, 310, 100),
      rect(264, 108, 310, 242),
      rect(10, 250, 310, 488),
      rect(10, 496, 310, 558),
    ];
    const padding = paddingFor(size, bounds, over, boxOf(1, 1));
    const drawn = shown(size, padding, 1, 1);
    for (const o of over) expect(overlap(drawn, o), JSON.stringify(o)).toBe(false);
    expect(drawn.bottom - drawn.top).toBeGreaterThan(90);
  });

  it('is the whole map with a margin when nothing is in the way', () => {
    const size = { width: 800, height: 600 };
    expect(paddingFor(size, rect(0, 0, 800, 600), [], boxOf(1, 1))).toEqual({
      top: 44,
      bottom: 44,
      left: 44,
      right: 44,
    });
  });

  it('falls back to a small even padding when no patch is left', () => {
    expect(paddingFor(PHONE, PHONE_BOUNDS, [rect(0, 0, 390, 844)], boxOf(1, 1))).toEqual({
      top: 24,
      bottom: 24,
      left: 24,
      right: 24,
    });
  });
});

describe('leavesRoom', () => {
  const size = { width: 375, height: 667 };

  it('wants a little room left across and down, and no more than that', () => {
    expect(leavesRoom(size, { top: 24, bottom: 24, left: 24, right: 24 })).toBe(true);
    // A strip 52 pixels high with its margins off: 24 pixels to draw in.
    expect(leavesRoom(size, { top: 256, bottom: 387, left: 24, right: 24 })).toBe(true);
    expect(
      leavesRoom(size, { top: 256, bottom: 667 - 256 - MIN_ROOM_PX, left: 24, right: 24 }),
    ).toBe(true);
    expect(
      leavesRoom(size, { top: 256, bottom: 667 - 256 - MIN_ROOM_PX + 1, left: 24, right: 24 }),
    ).toBe(false);
    expect(leavesRoom(size, { top: 24, bottom: 24, left: 200, right: 160 })).toBe(false);
    expect(leavesRoom(size, { top: 400, bottom: 400, left: 24, right: 24 })).toBe(false);
  });

  // The two screens on which a run used to be drawn behind its card: the patch was picked here
  // and then turned down by the map, which had a stricter rule of its own.
  it('accepts the low strip a long flat run is given on a 375x667 phone', () => {
    const bounds = rect(10, 10, 365, 657);
    const over = [
      rect(10, 10, 217, 101),
      rect(319, 10, 365, 100),
      rect(319, 108, 365, 242),
      rect(10, 294, 365, 587),
      rect(10, 595, 365, 657),
    ];
    // Three kilometres along a canal and back on the other bank, 60 metres apart.
    const canal = boxOf(50, 1);
    expect(freeRect(bounds, over, bboxShape(canal))).toEqual(rect(10, 242, 365, 294));
    const padding = paddingFor(size, bounds, over, canal);
    expect(leavesRoom(size, padding)).toBe(true);
    const drawn = shown(size, padding, 50, 1);
    for (const o of over) expect(overlap(drawn, o), JSON.stringify(o)).toBe(false);
    expect(drawn.right - drawn.left).toBeGreaterThan(300);
  });

  it('accepts the corridor beside a wide headline that a run straight north is given', () => {
    const tall = { width: 360, height: 740 };
    const bounds = rect(10, 10, 350, 730);
    const over = [
      rect(10, 10, 244, 101),
      rect(304, 10, 350, 100),
      rect(304, 108, 350, 242),
      rect(10, 307, 350, 660),
      rect(10, 668, 350, 730),
    ];
    const north = boxOf(0, 1);
    expect(freeRect(bounds, over, bboxShape(north))).toEqual(rect(244, 10, 304, 307));
    const padding = paddingFor(tall, bounds, over, north);
    expect(leavesRoom(tall, padding)).toBe(true);
    const drawn = shown(tall, padding, 0, 1);
    for (const o of over) expect(overlap(drawn, o), JSON.stringify(o)).toBe(false);
    expect(drawn.bottom - drawn.top).toBeGreaterThan(250);
  });

  it('holds for every padding worked out from a free patch, whatever lies where', () => {
    const r = rng(23);
    let answered = 0;
    for (let round = 0; round < 400; round++) {
      const obstacles: Rect[] = [];
      const count = 1 + Math.floor(r() * 6);
      for (let i = 0; i < count; i++) {
        const left = Math.floor(r() * 390) - 20;
        const top = Math.floor(r() * 844) - 20;
        obstacles.push(
          rect(left, top, left + 20 + Math.floor(r() * 360), top + 20 + Math.floor(r() * 500)),
        );
      }
      const w = r() < 0.15 ? 0 : 0.05 + r() * 6;
      const h = r() < 0.15 ? 0 : 0.05 + r() * 6;
      const got = freeRect(PHONE_BOUNDS, obstacles, bboxShape(boxOf(w, h)));
      const padding = paddingFor(PHONE, PHONE_BOUNDS, obstacles, boxOf(w, h));
      if (!got) continue;
      answered++;
      expect(leavesRoom(PHONE, padding), JSON.stringify({ got, padding })).toBe(true);
    }
    expect(answered).toBeGreaterThan(250);
  });
});

describe('paddingChanged', () => {
  const base = { top: 100, bottom: 400, left: 30, right: 80 };

  it('lets a pixel or two pass, so the map is not nudged about for nothing', () => {
    expect(paddingChanged(base, { ...base })).toBe(false);
    expect(paddingChanged(base, { ...base, bottom: 402 })).toBe(false);
    expect(paddingChanged(base, { ...base, top: 98, left: 31 })).toBe(false);
  });

  it('notices a card that has grown or shrunk', () => {
    expect(paddingChanged(base, { ...base, bottom: 403 })).toBe(true);
    expect(paddingChanged(base, { ...base, bottom: 330 })).toBe(true);
    expect(paddingChanged(base, { ...base, right: 20 })).toBe(true);
    expect(paddingChanged(base, { ...base, bottom: 401 }, 0)).toBe(true);
  });
});
