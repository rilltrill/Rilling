import type { BBox } from '../core/types';

/**
 * Working out which part of the map can actually be seen. The app's cards and buttons float over
 * the map, and how much they cover depends on the screen, the text in a card and what is open, so
 * it is measured rather than assumed: a run is then fitted into the part that is really free.
 *
 * Nothing in here touches the page; the measuring is done by the caller.
 */

/** A rectangle in screen pixels, measured from the top-left corner of the map. */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Padding {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface Size {
  width: number;
  height: number;
}

/**
 * The least room, across and down, that must be left to draw in once the margins are taken off.
 * With less nothing fitted there could be made out. The search for a free patch and the map
 * itself both go by this one number (see `leavesRoom`): a patch the search hands out is one the
 * map accepts.
 */
export const MIN_ROOM_PX = 20;

/** Used when so much of the map is covered that there is no free patch worth aiming for. */
const FALLBACK_PADDING = 24;

/** How wide and tall a box of coordinates is on the map (in map units; only the ratio matters). */
export function bboxShape(bbox: BBox): { w: number; h: number } {
  const y = (lat: number) => {
    const clamped = Math.max(-85, Math.min(85, lat));
    return Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360));
  };
  const w = (Math.abs(bbox[2] - bbox[0]) * Math.PI) / 180;
  const h = Math.abs(y(bbox[3]) - y(bbox[1]));
  return { w: Number.isFinite(w) ? w : 0, h: Number.isFinite(h) ? h : 0 };
}

/**
 * Breathing room between what is shown and the edge of the free patch: enough that a start marker
 * on the very edge is whole, more where there is space to spare.
 */
export function marginFor(width: number, height: number): number {
  return Math.round(Math.max(14, Math.min(44, Math.min(width, height) * 0.08)));
}

/**
 * Whether a padding leaves enough of a map of this size to show something in. The map asks this
 * before it uses a padding; every padding `paddingFor` works out from a free patch passes.
 */
export function leavesRoom(size: Size, padding: Padding): boolean {
  return (
    size.width - padding.left - padding.right >= MIN_ROOM_PX &&
    size.height - padding.top - padding.bottom >= MIN_ROOM_PX
  );
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * The free rectangle in which a shape of the given proportions can be drawn largest. `bounds` is
 * the part of the screen that may be used at all (inside the notch and the rounded corners of a
 * phone), `obstacles` are the things lying over the map. Null when no usable patch is left.
 */
export function freeRect(
  bounds: Rect,
  obstacles: readonly Rect[],
  shape: { w: number; h: number },
): Rect | null {
  if (!(bounds.right - bounds.left > 0) || !(bounds.bottom - bounds.top > 0)) return null;
  const inside: Rect[] = [];
  for (const o of obstacles) {
    const r = {
      left: Math.max(bounds.left, o.left),
      top: Math.max(bounds.top, o.top),
      right: Math.min(bounds.right, o.right),
      bottom: Math.min(bounds.bottom, o.bottom),
    };
    if (r.right - r.left > 0 && r.bottom - r.top > 0) inside.push(r);
  }
  // Any largest free rectangle has each of its sides on the edge of the bounds or of an obstacle.
  const edges = (lo: number, hi: number, of: (r: Rect) => number[]) =>
    [...new Set([lo, hi, ...inside.flatMap(of)])].sort((a, b) => a - b);
  const xs = edges(bounds.left, bounds.right, (r) => [r.left, r.right]);
  const ys = edges(bounds.top, bounds.bottom, (r) => [r.top, r.bottom]);

  let best: Rect | null = null;
  let bestScale = 0;
  let bestArea = 0;
  for (let i = 0; i < xs.length; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      const w = xs[j]! - xs[i]!;
      if (w < MIN_ROOM_PX) continue;
      for (let k = 0; k < ys.length; k++) {
        for (let l = k + 1; l < ys.length; l++) {
          const h = ys[l]! - ys[k]!;
          const m = marginFor(w, h);
          // Too narrow or too low to draw in once the margins are off.
          if (w - 2 * m < MIN_ROOM_PX || h - 2 * m < MIN_ROOM_PX) continue;
          const rect = { left: xs[i]!, top: ys[k]!, right: xs[j]!, bottom: ys[l]! };
          if (inside.some((o) => overlaps(rect, o))) continue;
          // How large the shape comes out in this patch. A shape with no width (a run straight
          // north and back) only needs height, and the other way round; a single point needs
          // neither, and simply gets the roomiest patch.
          const scale = Math.min(
            shape.w > 0 ? (w - 2 * m) / shape.w : Infinity,
            shape.h > 0 ? (h - 2 * m) / shape.h : Infinity,
          );
          const area = w * h;
          const better =
            scale === Infinity
              ? area > bestArea
              : scale > bestScale * 1.0001 || (scale > bestScale * 0.9999 && area > bestArea);
          if (!better) continue;
          best = rect;
          bestArea = area;
          if (scale !== Infinity) bestScale = scale;
        }
      }
    }
  }
  return best;
}

/**
 * The padding to hand to the map so that `bbox` lands in the free part of it. Falls back to a
 * small even padding when so much is covered that no useful patch is left.
 */
export function paddingFor(
  size: Size,
  bounds: Rect,
  obstacles: readonly Rect[],
  bbox: BBox,
): Padding {
  const rect = freeRect(bounds, obstacles, bboxShape(bbox));
  if (!rect) {
    return {
      top: FALLBACK_PADDING,
      bottom: FALLBACK_PADDING,
      left: FALLBACK_PADDING,
      right: FALLBACK_PADDING,
    };
  }
  const m = marginFor(rect.right - rect.left, rect.bottom - rect.top);
  return {
    top: rect.top + m,
    bottom: size.height - rect.bottom + m,
    left: rect.left + m,
    right: size.width - rect.right + m,
  };
}

/** True when two paddings differ by more than a pixel or two (not worth moving the map for less). */
export function paddingChanged(a: Padding, b: Padding, tolerance = 2): boolean {
  return (
    Math.abs(a.top - b.top) > tolerance ||
    Math.abs(a.bottom - b.bottom) > tolerance ||
    Math.abs(a.left - b.left) > tolerance ||
    Math.abs(a.right - b.right) > tolerance
  );
}

// ---------------------------------------------------------------------------------------------
// A closing line and the dots at its ends
// ---------------------------------------------------------------------------------------------

/**
 * The line that closes a loop is often only a few pixels long once a whole run is fitted on a
 * phone: shorter than the start and finish dots are wide, so drawn as usual the dots would lie on
 * top of it and nothing of it could be seen. So a dot at the end of such a line gives way to it:
 * it is drawn smaller, and steps back along the line (by no more than its own radius, so it still
 * sits on the end of the route) until the line shows. Zoomed in, where the line is long enough to
 * be seen past the dots, they are back at full size and in their place.
 */

/** A closing line that ends at a dot, as far as it bears on how that dot is drawn. */
export interface JoinAtDot {
  /** How long the line is on screen at zoom 0, in pixels. It doubles with every zoom level. */
  px0: number;
  /** Which way on screen the dot lies from the line's other end: a unit vector, y downwards. */
  away: [number, number];
  /** True when the line's other end has a dot too (finish joined to start). */
  shared: boolean;
}

/** How a dot is drawn: its radius and the width of its edge, and how far it is moved, in pixels. */
export interface DotLook {
  radius: number;
  stroke: number;
  shift: [number, number];
}

/** A line at least this long on screen is seen well enough past full-sized dots. */
const JOIN_CLEAR_OF_DOTS_PX = 44;
/** A dot is never drawn smaller than this share of its usual size. */
const DOT_MIN_SCALE = 0.6;
/** This much of a closing line is kept free of dots, or all of it when it is shorter. */
const JOIN_SHOWN_PX = 14;
/**
 * A closing line no longer than the first of these on screen is one stub whatever is done: no
 * dash and gap fit in it. From the second on they do. Up to the first the dots do not give way
 * (it would show nothing, and it moved the ring off the start by its own width); between the two
 * they move apart.
 */
const JOIN_NO_DASHES_PX = 3.6;
const JOIN_DASHES_FROM_PX = 4.2;

/** A closing line shorter than this on screen is drawn with finer dashes. */
const FINE_DASHES_BELOW_PX = 30;

/**
 * How far the dots have given way to a closing line this long on screen: not at all (0) while it
 * is too short to be seen as dashed, wholly (1) from where a dash and a gap fit.
 */
function givenWay(length: number): number {
  return Math.max(
    0,
    Math.min(1, (length - JOIN_NO_DASHES_PX) / (JOIN_DASHES_FROM_PX - JOIN_NO_DASHES_PX)),
  );
}

/** Where a place is on the map at zoom 0, in pixels (the whole world is 512 across). */
function worldPx([lng, lat]: readonly [number, number]): [number, number] {
  const clamped = Math.max(-85, Math.min(85, lat));
  const y = Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360));
  return [((lng + 180) / 360) * 512, ((1 - y / Math.PI) / 2) * 512];
}

/** How far apart two places are on the map at zoom 0, the short way round the world. */
function worldDelta(
  from: readonly [number, number],
  to: readonly [number, number],
): [number, number] {
  const a = worldPx(from);
  const b = worldPx(to);
  let dx = b[0] - a[0];
  dx -= Math.round(dx / 512) * 512;
  return [dx, b[1] - a[1]];
}

/** How long the straight line between two places is on screen at zoom 0, in pixels. */
export function lengthAtZoom0(
  from: readonly [number, number],
  to: readonly [number, number],
): number {
  return Math.hypot(...worldDelta(from, to));
}

/** Which dashes a closing line is drawn with: the usual ones, or one of two finer kinds. */
export type Dashes = 'usual' | 'fine' | 'finer';

/**
 * Which dashes a closing line (so long at zoom 0) gets at which zoom: `fine` to begin with, then
 * each step from its zoom on.
 *
 * Dashes of the usual size from the zoom at which the line is long enough on screen. Below that
 * it is only a few pixels long, and is drawn with finer dashes so that more than one of them
 * shows. The map itself draws dashes up to twice as long as asked for (they grow with the zoom
 * and fall back at every whole level), which is too coarse for so short a line: half-way between
 * two levels the pattern is therefore cut down once more.
 */
export function dashSteps(px0: number): { zoom: number; dashes: Dashes }[] {
  const usualFrom = Math.log2(FINE_DASHES_BELOW_PX / px0);
  if (!Number.isFinite(usualFrom)) return [];
  const steps: { zoom: number; dashes: Dashes }[] = [];
  // Four levels down the line is two pixels long: nothing to be seen of it either way.
  for (let zoom = Math.floor(usualFrom) - 4 + 0.5; zoom < usualFrom - 1e-6; zoom += 0.5) {
    steps.push({ zoom, dashes: Number.isInteger(zoom) ? 'fine' : 'finer' });
  }
  steps.push({ zoom: usualFrom, dashes: 'usual' });
  return steps;
}

/**
 * The closing line that ends at `dot`, if one of `lines` does (within a few metres: both are
 * worked out from the same route). `otherDot` is the dot at the route's other end.
 */
export function joinAtDot(
  dot: readonly [number, number],
  otherDot: readonly [number, number] | null,
  lines: readonly (readonly [readonly [number, number], readonly [number, number]])[],
): JoinAtDot | null {
  // Within three metres or so. (A pixel at zoom 0 is 78 km at the equator, less further north.)
  const near = (a: readonly [number, number], b: readonly [number, number]) =>
    Math.hypot(...worldDelta(a, b)) * 78_271.5 * Math.cos((a[1] * Math.PI) / 180) < 3;
  let found: JoinAtDot | null = null;
  for (const [first, second] of lines) {
    for (const [here, there] of [
      [first, second],
      [second, first],
    ] as const) {
      if (!near(here, dot)) continue;
      const [dx, dy] = worldDelta(there, dot);
      const px0 = Math.hypot(dx, dy);
      if (!(px0 > 0) || (found && found.px0 <= px0)) continue;
      found = {
        px0,
        away: [dx / px0, dy / px0],
        shared: otherDot !== null && near(there, otherDot),
      };
    }
  }
  return found;
}

/** How a dot of the given usual size is drawn at `zoom`, with a closing line ending at it or not. */
export function dotLook(
  base: { radius: number; stroke: number },
  join: JoinAtDot | null,
  zoom: number,
): DotLook {
  if (!join) return { radius: base.radius, stroke: base.stroke, shift: [0, 0] };
  const length = join.px0 * 2 ** zoom;
  // How far the dot gives way at all: not for a line too short to be seen as dashed, where it
  // stays on its place at its usual size, as for a run without such a line.
  const aside = givenWay(length);
  const smallest = Math.max(DOT_MIN_SCALE, Math.min(1, length / JOIN_CLEAR_OF_DOTS_PX));
  const scale = 1 - aside * (1 - smallest);
  const reach = (base.radius + base.stroke) * scale;
  // How much of the line this dot may lie on: its share of what is left over once the part to be
  // shown is taken off.
  const spare = Math.max(0, length - JOIN_SHOWN_PX);
  const mayCover = join.shared ? spare / 2 : spare;
  const back = aside * Math.max(0, Math.min(reach, reach - mayCover));
  return {
    radius: base.radius * scale,
    stroke: base.stroke * scale,
    shift: back > 0 ? [join.away[0] * back, join.away[1] * back] : [0, 0],
  };
}

/**
 * The zoom levels between which a dot changes with the line that ends at it, in steps fine enough
 * to draw the change smoothly. Below the first and above the last the dot stays as it is there.
 */
export function dotZooms(join: JoinAtDot | null): number[] {
  if (!join || !(join.px0 > 0)) return [];
  const zoomAt = (px: number) => Math.log2(px / join.px0);
  const between = (fromPx: number, toPx: number, steps: number) =>
    Array.from(
      { length: steps + 1 },
      (_, i) => zoomAt(fromPx) + ((zoomAt(toPx) - zoomAt(fromPx)) * i) / steps,
    );
  // Twice: where the dots begin to give way to the line, and where they come back over it.
  return [
    ...between(JOIN_NO_DASHES_PX, JOIN_DASHES_FROM_PX, 3),
    ...between(JOIN_SHOWN_PX, JOIN_CLEAR_OF_DOTS_PX, 8),
  ];
}

// ---------------------------------------------------------------------------------------------
// The mark for a closing line too short to be seen
// ---------------------------------------------------------------------------------------------

/**
 * With a whole run of some kilometres fitted on a phone, a closing line of 30 m is two pixels
 * long. The dots at its ends stay on their places then and lie over it, and the run would look
 * like one that came back to its very start, while its card says the ends were joined with a
 * dashed line. So the dot at the end of such a line gets a mark: a ring of dashes round it, for
 * as long as the line itself cannot be seen. Zoomed in to where the dots give way to the line and
 * its own dashes show, the ring is gone.
 */

/**
 * The ring of dashes, drawn like a closing line bent round the dot: dashes 2.5 px wide and 3 px
 * long with gaps as long, on a band of the colour around the route that shows a pixel either side
 * of them. Its radius is to the middle of the dashes: they keep clear of a finish dot (8.5 px to
 * its rim) that lies up to 3.6 px off the start the ring is centred on.
 */
export const JOIN_MARK = { radius: 13.5, width: 2.5, band: 4.5, dashes: 14 } as const;

/**
 * How strongly the mark round a dot is drawn at `zoom`: fully (1) while the closing line that
 * ends there is too short to be seen as dashed, fading as the dots move apart, not at all (0)
 * from where the line shows its own dashes, or when no line ends at the dot.
 */
export function joinMarkStrength(join: JoinAtDot | null, zoom: number): number {
  if (!join || !(join.px0 > 0)) return 0;
  return 1 - givenWay(join.px0 * 2 ** zoom);
}

/**
 * The two zooms between which the mark fades away: fully drawn up to the first, gone from the
 * second.
 */
export function joinMarkZooms(join: JoinAtDot | null): number[] {
  if (!join || !(join.px0 > 0)) return [];
  return [Math.log2(JOIN_NO_DASHES_PX / join.px0), Math.log2(JOIN_DASHES_FROM_PX / join.px0)];
}

/** A picture as the map takes one: rows of pixels, four numbers (red, green, blue, alpha) each. */
export interface Picture {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/**
 * The ring of dashes as a picture, `ratio` pixels to the screen pixel: dashes in `ink` on a band
 * of `paper` (both #rrggbb). Drawn here, pixel by pixel, because the map cannot dash a circle, and
 * so that it looks the same wherever the app runs.
 */
export function joinMarkPicture(ink: string, paper: string, ratio: number): Picture {
  const { radius, width, band, dashes } = JOIN_MARK;
  const colours = [ink, paper].map((colour) => {
    const rgb = parseInt(colour.slice(1), 16);
    return [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255] as const;
  });
  // A pixel of clear margin all round, so the edge of the picture never cuts the band.
  const size = 2 * Math.ceil(radius + band / 2 + 1);
  const side = Math.round(size * ratio);
  const data = new Uint8ClampedArray(side * side * 4);
  // Each pixel is tried at 4 x 4 places inside it. The shares of them that lie on a dash and on
  // the band beside the dashes are how much of each colour the pixel gets, and how solid it is:
  // that gives the ring smooth edges.
  const fine = 4;
  for (let row = 0; row < side; row++) {
    for (let col = 0; col < side; col++) {
      const share = [0, 0];
      for (let i = 0; i < fine; i++) {
        for (let j = 0; j < fine; j++) {
          const x = (col + (j + 0.5) / fine) / ratio - size / 2;
          const y = (row + (i + 0.5) / fine) / ratio - size / 2;
          const off = Math.abs(Math.hypot(x, y) - radius);
          if (off > band / 2) continue;
          // How far round the ring, in dashes: the first half of each is drawn, the second is
          // the gap.
          const round = (Math.atan2(y, x) / (2 * Math.PI) + 1) * dashes;
          share[off <= width / 2 && round % 1 < 0.5 ? 0 : 1]!++;
        }
      }
      const all = share[0]! + share[1]!;
      if (all === 0) continue;
      const at = (row * side + col) * 4;
      for (let c = 0; c < 3; c++) {
        data[at + c] = Math.round(
          (share[0]! * colours[0]![c]! + share[1]! * colours[1]![c]!) / all,
        );
      }
      data[at + 3] = Math.round((all / (fine * fine)) * 255);
    }
  }
  return { width: side, height: side, data };
}
