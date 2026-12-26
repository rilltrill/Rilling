import type { LngLat } from '../types';

/**
 * Google "encoded polyline" codec. The wire format stores latitude first; this module speaks
 * GeoJSON order ([lng, lat]) on both sides. Strava uses precision 5; we store tracks at precision 6
 * (~0.1 m) so nothing visible is lost.
 */
export function encodePolyline(points: readonly LngLat[], precision = 6): string {
  const factor = 10 ** precision;
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  for (const p of points) {
    const lat = Math.round(p[1] * factor);
    const lng = Math.round(p[0] * factor);
    out += encodeSigned(lat - prevLat) + encodeSigned(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return out;
}

function encodeSigned(value: number): string {
  // Zig-zag encode without 32-bit bitwise ops so precision-6/7 deltas near the antimeridian are safe.
  let v = value < 0 ? -value * 2 - 1 : value * 2;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v % 32)) + 63);
    v = Math.floor(v / 32);
  }
  return out + String.fromCharCode(v + 63);
}

/** Decodes an encoded polyline. Malformed trailing bytes are ignored rather than thrown on. */
export function decodePolyline(encoded: string, precision = 5): LngLat[] {
  const factor = 10 ** precision;
  const points: LngLat[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const len = encoded.length;
  while (index < len) {
    const a = readSigned(encoded, index);
    if (!a) break;
    const b = readSigned(encoded, a.next);
    if (!b) break;
    index = b.next;
    lat += a.value;
    lng += b.value;
    points.push([lng / factor, lat / factor]);
  }
  return points;
}

function readSigned(s: string, start: number): { value: number; next: number } | null {
  let result = 0;
  let mult = 1;
  let i = start;
  for (;;) {
    if (i >= s.length) return null;
    const byte = s.charCodeAt(i++) - 63;
    if (byte < 0 || byte > 63) return null;
    result += (byte % 32) * mult;
    mult *= 32;
    if (byte < 0x20) break;
  }
  const value = result % 2 === 1 ? -(result + 1) / 2 : result / 2;
  return { value, next: i };
}
