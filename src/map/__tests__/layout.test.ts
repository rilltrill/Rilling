import { describe, expect, it, vi } from 'vitest';
import type { BBox } from '../../core/types';
import {
  JOIN_MARK,
  MIN_ROOM_PX,
  bboxShape,
  dotLook,
  dotZooms,
  freeRect,
  joinAtDot,
  joinMarkPicture,
  joinMarkStrength,
  joinMarkZooms,
  leavesRoom,
  lengthAtZoom0,
  marginFor,
  paddingChanged,
  paddingFor,
  dashSteps,
  type JoinAtDot,
  type Rect,
  type Size,
} from '../layout';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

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

/*
 * The line that closes a loop, and the dots at its ends. On a phone the line is often shorter on
 * screen than the dots are wide; the numbers below are in pixels as they would be measured on a
 * screenshot.
 */
describe('a dot at the end of a closing line', () => {
  const FINISH = { radius: 6, stroke: 2.5 };
  const START = { radius: 4.5, stroke: 2.5 };
  /** A line that is `px` long on screen at zoom 14, running east from the finish to the start. */
  const between = (px: number): { finish: JoinAtDot; start: JoinAtDot } => ({
    finish: { px0: px / 2 ** 14, away: [-1, 0], shared: true },
    start: { px0: px / 2 ** 14, away: [1, 0], shared: true },
  });
  /** How much of a line between the two dots is left to see, in pixels. */
  const seen = (px: number): number => {
    const { finish, start } = between(px);
    const f = dotLook(FINISH, finish, 14);
    const s = dotLook(START, start, 14);
    // The finish dot sits at 0 and reaches east from its (moved) centre, the start dot at `px`.
    const from = f.shift[0] + f.radius + f.stroke;
    const to = px + s.shift[0] - s.radius - s.stroke;
    return Math.min(px, to) - Math.max(0, from);
  };

  it('is drawn as ever when no line ends at it', () => {
    expect(dotLook(FINISH, null, 3)).toEqual({ radius: 6, stroke: 2.5, shift: [0, 0] });
    expect(dotLook(START, null, 18)).toEqual({ radius: 4.5, stroke: 2.5, shift: [0, 0] });
    expect(dotZooms(null)).toEqual([]);
  });

  it('is full-sized and in its place when the line is long enough to be seen past it', () => {
    for (const px of [44, 80, 400]) {
      const { finish } = between(px);
      expect(dotLook(FINISH, finish, 14)).toEqual({ radius: 6, stroke: 2.5, shift: [0, 0] });
      expect(seen(px)).toBeGreaterThan(28);
    }
  });

  it('leaves the line to be seen, down to the shortest in which a dash and a gap fit', () => {
    // 17 and 12 pixels are what a 40 m gap comes to with a whole run fitted on a phone; 8 on a
    // small one. Drawn at full size and in place the two dots cover 15.5 pixels between them.
    for (const px of [30, 24, 17, 14, 12, 8, 5, 4.2]) {
      expect(seen(px), `${px} px`).toBeGreaterThanOrEqual(Math.min(px, 14) - 1e-9);
    }
  });

  it('never steps back by more than its own radius, so it still sits on the end of the route', () => {
    for (const px of [1, 5, 8, 12, 17, 24, 30, 43]) {
      const { finish, start } = between(px);
      for (const [base, join] of [
        [FINISH, finish],
        [START, start],
      ] as const) {
        const look = dotLook(base, join, 14);
        expect(Math.hypot(...look.shift), `${px} px`).toBeLessThanOrEqual(
          look.radius + look.stroke + 1e-9,
        );
        expect(look.radius).toBeGreaterThanOrEqual(base.radius * 0.6 - 1e-9);
        expect(look.radius).toBeLessThanOrEqual(base.radius);
        // It moves along the line, away from it.
        expect(look.shift[1]).toBe(0);
        if (look.shift[0] !== 0) expect(Math.sign(look.shift[0])).toBe(join.away[0]);
      }
    }
  });

  it('gives up more room where the line has no dot at its other end', () => {
    // A line from the finish to a street run earlier: all of what is spare is this dot's.
    const alone: JoinAtDot = { px0: 17 / 2 ** 14, away: [0, -1], shared: false };
    const paired: JoinAtDot = { ...alone, shared: true };
    const a = dotLook(FINISH, alone, 14);
    const b = dotLook(FINISH, paired, 14);
    expect(Math.abs(a.shift[1])).toBeLessThan(Math.abs(b.shift[1]));
    // 17 pixels of line, 14 to be shown: it may lie on 3 of them, or on half that when shared.
    expect(a.radius + a.stroke + a.shift[1]).toBeCloseTo(3, 6);
    expect(b.radius + b.stroke + b.shift[1]).toBeCloseTo(1.5, 6);
  });

  it('stays on its place, at its usual size, while the line is too short to be seen as dashed', () => {
    // A 30 m gap in a run of some kilometres, fitted on a phone: 1.4 to 3.6 pixels. No dash and
    // gap fit in that. The dots once stepped back from it all the same, which showed a stub and
    // put the start's ring beside the start.
    for (const px of [1.4, 2.4, 3.6]) {
      const { finish, start } = between(px);
      expect(dotLook(FINISH, finish, 14), `${px} px`).toEqual({ ...FINISH, shift: [0, 0] });
      expect(dotLook(START, start, 14), `${px} px`).toEqual({ ...START, shift: [0, 0] });
    }
    // From 4.2 pixels on a dash and a gap show: the dots are small and clear of the whole line.
    for (const px of [4.2, 5.5, 8, 12]) {
      expect(seen(px), `${px} px`).toBeCloseTo(px, 6);
      expect(dotLook(START, between(px).start, 14).radius).toBeCloseTo(4.5 * 0.6, 6);
    }
    // In between they move apart, a little at a time.
    const part = dotLook(START, between(3.9).start, 14);
    expect(part.shift[0]).toBeGreaterThan(1);
    expect(part.shift[0]).toBeLessThan((2.7 + 1.5) * 1);
    expect(part.radius).toBeGreaterThan(2.7);
    expect(part.radius).toBeLessThan(4.5);
  });

  it('changes smoothly with the zoom, and only over the zooms the map is told about', () => {
    const { finish } = between(17);
    const zooms = dotZooms(finish);
    expect(zooms.length).toBeGreaterThan(4);
    for (let i = 1; i < zooms.length; i++) expect(zooms[i]!).toBeGreaterThan(zooms[i - 1]!);
    // 17 pixels at zoom 14: 3.6 pixels two levels below that, 44 a good zoom level above.
    expect(zooms[0]!).toBeCloseTo(14 + Math.log2(3.6 / 17), 6);
    expect(zooms[zooms.length - 1]!).toBeCloseTo(14 + Math.log2(44 / 17), 6);
    // Outside those zooms nothing changes any more.
    expect(dotLook(FINISH, finish, zooms[0]! - 3)).toEqual({ ...FINISH, shift: [0, 0] });
    const lowest = dotLook(FINISH, finish, zooms[0]!);
    expect(lowest.radius).toBeCloseTo(6, 6);
    expect(Math.hypot(...lowest.shift)).toBeCloseTo(0, 6);
    expect(dotLook(FINISH, finish, zooms[zooms.length - 1]! + 3)).toEqual({
      radius: 6,
      stroke: 2.5,
      shift: [0, 0],
    });
    // Between two neighbours the dot never jumps by more than a pixel or so.
    for (let i = 1; i < zooms.length; i++) {
      const before = dotLook(FINISH, finish, zooms[i - 1]!);
      const after = dotLook(FINISH, finish, zooms[i]!);
      expect(Math.abs(after.radius - before.radius)).toBeLessThan(1.5);
      expect(Math.abs(after.shift[0] - before.shift[0])).toBeLessThan(2.5);
    }
  });
});

describe('joinAtDot', () => {
  // 0.0006 degrees of longitude in London: 41.6 m, and 0.14 pixels at zoom 8... in short, a
  // length that doubles with every zoom level from what it is at zoom 0.
  const finish: [number, number] = [-0.12, 51.5];
  const start: [number, number] = [-0.1194, 51.5];

  it('measures the line as the map draws it', () => {
    const join = joinAtDot(finish, start, [[finish, start]])!;
    // The world is 512 pixels round at zoom 0.
    expect(join.px0).toBeCloseTo((0.0006 / 360) * 512, 9);
    expect(join.px0 * 2 ** 14.55).toBeCloseTo(20, 0);
    expect(join.away[0]).toBeCloseTo(-1, 6);
    expect(join.away[1]).toBeCloseTo(0, 6);
    expect(join.shared).toBe(true);
  });

  it('takes the line whichever way round it was drawn, and to within a few metres', () => {
    const nearly: [number, number] = [finish[0] + 0.00001, finish[1] - 0.00001];
    const join = joinAtDot(finish, start, [[start, nearly]])!;
    expect(join.away[0]).toBeCloseTo(-1, 1);
    expect(join.shared).toBe(true);
  });

  it('has no line for a dot that none ends at', () => {
    const elsewhere: [number, number] = [-0.13, 51.51];
    expect(joinAtDot(elsewhere, null, [[finish, start]])).toBeNull();
    expect(joinAtDot(finish, start, [])).toBeNull();
    // A line of no length is no line.
    expect(joinAtDot(finish, start, [[finish, finish]])).toBeNull();
  });

  it('points north as up the screen, and knows a line that ends on the route from one between the dots', () => {
    const south: [number, number] = [finish[0], 51.4996];
    const join = joinAtDot(finish, start, [[finish, south]])!;
    expect(join.away[0]).toBeCloseTo(0, 6);
    expect(join.away[1]).toBeCloseTo(-1, 6);
    expect(join.shared).toBe(false);
  });

  it('goes with a length on screen that doubles with every zoom level', () => {
    const px0 = lengthAtZoom0(finish, start);
    expect(px0).toBeCloseTo(joinAtDot(finish, start, [[finish, start]])!.px0, 12);
    // North-south, the map stretches a degree the further north it is.
    const north: [number, number] = [finish[0], finish[1] + 0.0006];
    expect(lengthAtZoom0(finish, north) / px0).toBeCloseTo(1 / Math.cos((51.5 * Math.PI) / 180), 3);
  });

  it('gets dashes of the usual size once it is long enough on screen, finer ones before', () => {
    const px0 = lengthAtZoom0(finish, start);
    const steps = dashSteps(px0);
    const last = steps[steps.length - 1]!;
    expect(last.dashes).toBe('usual');
    expect(px0 * 2 ** last.zoom).toBeCloseTo(30, 9);
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i]!.zoom).toBeGreaterThan(steps[i - 1]!.zoom);
    }
    // The map draws a dash 2^(zoom - whole zoom) times as long as it is asked to. Asked for 2
    // pixels at a whole zoom and for 1.4 from half-way to the next, it never draws one longer
    // than 2.9 pixels: two dashes and the gap between them fit on a line of 8.
    const asked = { fine: 2, finer: 2 / Math.SQRT2, usual: 3 };
    const dashAt = (zoom: number): number => {
      let dashes: keyof typeof asked = 'fine';
      for (const step of steps) if (zoom >= step.zoom) dashes = step.dashes;
      return asked[dashes] * 2 ** (zoom - Math.floor(zoom));
    };
    for (let zoom = last.zoom - 3; zoom < last.zoom; zoom += 0.01) {
      expect(dashAt(zoom), `zoom ${zoom.toFixed(2)}`).toBeLessThan(2.9);
      expect(dashAt(zoom)).toBeGreaterThanOrEqual(1.99);
    }
    expect(dashAt(last.zoom + 0.001)).toBeGreaterThanOrEqual(3);
    // A line of no length has no dashes to choose.
    expect(dashSteps(0)).toEqual([]);
  });

  it('is not thrown by a run across the antimeridian', () => {
    const west: [number, number] = [179.9998, -16.8];
    const east: [number, number] = [-179.9998, -16.8];
    const join = joinAtDot(west, east, [[west, east]])!;
    // 0.0004 degrees apart, not 359.9996.
    expect(join.px0).toBeCloseTo((0.0004 / 360) * 512, 9);
    expect(join.away[0]).toBeCloseTo(-1, 6);
    // The same place written a whole turn further on is still the same place.
    const turned = joinAtDot([west[0] - 360, west[1]], east, [[west, east]])!;
    expect(turned.px0).toBeCloseTo(join.px0, 9);
  });
});

/*
 * With a whole run of some kilometres on a phone, the line that closes its loop is two or three
 * pixels long and lies under the two dots. The run's card says the ends were joined with a dashed
 * line; the map then showed a run that looked as if it had come back to its very start.
 */
describe('the mark for a closing line too short to be seen', () => {
  const FINISH = { radius: 6, stroke: 2.5 };
  const START = { radius: 4.5, stroke: 2.5 };
  /** A line `px` long on screen at zoom 14, as it is known at the start dot. */
  const join = (px: number): JoinAtDot => ({ px0: px / 2 ** 14, away: [1, 0], shared: true });

  it('is there for as long as the dots lie on the line, and gone once the line shows dashes', () => {
    for (const px of [0.2, 1.4, 2.4, 3.6]) {
      expect(joinMarkStrength(join(px), 14), `${px} px`).toBe(1);
      // The dot is on its place at its usual size: nothing else on the map tells of the line.
      expect(dotLook(START, join(px), 14)).toEqual({ ...START, shift: [0, 0] });
    }
    for (const px of [4.2, 5.5, 12, 80, 400]) {
      expect(joinMarkStrength(join(px), 14), `${px} px`).toBe(0);
    }
    // In between the mark fades as the dots move apart.
    expect(joinMarkStrength(join(3.9), 14)).toBeCloseTo(0.5, 6);
    expect(joinMarkStrength(join(3.75), 14)).toBeGreaterThan(joinMarkStrength(join(4.05), 14));
  });

  it('is not drawn for a dot at which no line ends', () => {
    expect(joinMarkStrength(null, 3)).toBe(0);
    expect(joinMarkStrength(null, 18)).toBe(0);
    expect(joinMarkZooms(null)).toEqual([]);
    // A line of no length (finish and start on the same spot) is no line.
    expect(joinMarkStrength({ px0: 0, away: [1, 0], shared: true }, 14)).toBe(0);
    expect(joinMarkZooms({ px0: 0, away: [1, 0], shared: true })).toEqual([]);
  });

  it('fades between the two zooms the map is told, and nowhere else', () => {
    const line = join(17);
    const [shownUpTo, goneFrom] = joinMarkZooms(line);
    // 17 pixels at zoom 14: 3.6 and 4.2 pixels about two levels further out.
    expect(shownUpTo!).toBeCloseTo(14 + Math.log2(3.6 / 17), 6);
    expect(goneFrom!).toBeCloseTo(14 + Math.log2(4.2 / 17), 6);
    expect(joinMarkStrength(line, shownUpTo!)).toBeCloseTo(1, 6);
    expect(joinMarkStrength(line, shownUpTo! - 5)).toBe(1);
    expect(joinMarkStrength(line, goneFrom!)).toBeCloseTo(0, 6);
    expect(joinMarkStrength(line, goneFrom! + 5)).toBe(0);
    // The dots start to give way where the mark starts to fade: both are zooms the dots know.
    expect(dotZooms(line)[0]!).toBeCloseTo(shownUpTo!, 6);
    expect(dotZooms(line).some((zoom) => Math.abs(zoom - goneFrom!) < 1e-6)).toBe(true);
  });

  describe('its picture', () => {
    const INK = '#ffffff';
    const PAPER = '#0b0d10';
    /** The pixel that covers a place `x`, `y` screen pixels from the middle of the picture. */
    const pixelAt = (
      picture: ReturnType<typeof joinMarkPicture>,
      ratio: number,
      x: number,
      y: number,
    ) => {
      const col = Math.floor((x + picture.width / ratio / 2) * ratio);
      const row = Math.floor((y + picture.height / ratio / 2) * ratio);
      const at = (row * picture.width + col) * 4;
      return [...picture.data.slice(at, at + 4)];
    };
    const round = (radius: number, turn: number): [number, number] => [
      radius * Math.cos(turn * 2 * Math.PI),
      radius * Math.sin(turn * 2 * Math.PI),
    ];

    it('is a ring of dashes on a band, with nothing inside it and nothing outside', () => {
      for (const ratio of [1, 2, 3]) {
        const picture = joinMarkPicture(INK, PAPER, ratio);
        expect(picture.width).toBe(picture.height);
        expect(picture.data.length).toBe(picture.width * picture.height * 4);
        // Whole screen pixels, and an even number of them: the ring is centred on the dot.
        expect((picture.width / ratio) % 2).toBe(0);
        const half = picture.width / ratio / 2;
        expect(half).toBeGreaterThan(JOIN_MARK.radius + JOIN_MARK.band / 2);

        // The middle of each dash is ink, the middle of each gap is the band's colour: solid.
        // The band shows beside the dashes too (on a screen of one pixel to the pixel, as part
        // of the pixels there; on finer ones, as pixels of its own).
        const beside = JOIN_MARK.radius + (JOIN_MARK.width + JOIN_MARK.band) / 4;
        for (let n = 0; n < JOIN_MARK.dashes; n++) {
          const dash = (n + 0.25) / JOIN_MARK.dashes;
          const gap = (n + 0.75) / JOIN_MARK.dashes;
          expect(pixelAt(picture, ratio, ...round(JOIN_MARK.radius, dash))).toEqual([
            255, 255, 255, 255,
          ]);
          expect(pixelAt(picture, ratio, ...round(JOIN_MARK.radius, gap))).toEqual([
            0x0b, 0x0d, 0x10, 255,
          ]);
          expect(pixelAt(picture, ratio, ...round(beside, gap)).slice(0, 3)).toEqual([
            0x0b, 0x0d, 0x10,
          ]);
          const besideDash = pixelAt(picture, ratio, ...round(beside, dash));
          expect(besideDash[3]).toBeGreaterThan(0);
          if (ratio > 1) expect(besideDash.slice(0, 3)).toEqual([0x0b, 0x0d, 0x10]);
          else expect(besideDash[0]).toBeLessThan(255);
        }
        // Clear inside (where the dots are) and outside, all the way round.
        for (let turn = 0; turn < 1; turn += 1 / 90) {
          const inside = JOIN_MARK.radius - JOIN_MARK.band / 2 - 1;
          const outside = JOIN_MARK.radius + JOIN_MARK.band / 2 + 1;
          expect(pixelAt(picture, ratio, ...round(inside, turn))[3]).toBe(0);
          expect(pixelAt(picture, ratio, ...round(outside, turn))[3]).toBe(0);
        }
        expect(pixelAt(picture, ratio, 0, 0)[3]).toBe(0);
      }
    });

    it('has dashes and gaps as long as those of a closing line, clear of both dots', () => {
      // A closing line: dashes 2.5 px wide, 3 px long, 3 px apart.
      const each = (2 * Math.PI * JOIN_MARK.radius) / JOIN_MARK.dashes / 2;
      expect(each).toBeGreaterThan(2.8);
      expect(each).toBeLessThan(3.2);
      expect(JOIN_MARK.width).toBe(2.5);
      // The ring is centred on one dot; the other lies up to 3.6 px away while the ring is fully
      // drawn. The dashes pass outside the rim of the larger dot even then.
      const rim = FINISH.radius + FINISH.stroke + 3.6;
      expect(JOIN_MARK.radius - JOIN_MARK.width / 2).toBeGreaterThan(rim);
      expect(JOIN_MARK.radius - JOIN_MARK.width / 2).toBeGreaterThan(START.radius + START.stroke);
    });

    it('takes the colours it is given', () => {
      const light = joinMarkPicture('#14181d', '#ffffff', 2);
      expect(pixelAt(light, 2, ...round(JOIN_MARK.radius, 0.25 / JOIN_MARK.dashes))).toEqual([
        0x14, 0x18, 0x1d, 255,
      ]);
      expect(pixelAt(light, 2, ...round(JOIN_MARK.radius, 0.75 / JOIN_MARK.dashes))).toEqual([
        255, 255, 255, 255,
      ]);
    });
  });
});
