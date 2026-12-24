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
