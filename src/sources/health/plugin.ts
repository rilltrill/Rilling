import { registerPlugin } from '@capacitor/core';

/*
 * The web side of the iPhone app's Apple Health reader. The native side is
 * native/health/ios/Sources/RillingHealthPlugin/RillingHealthPlugin.swift; the two must agree on
 * the names and shapes below.
 *
 * Nothing here exists on the web: a website cannot read Apple Health. Callers check
 * `isNative()` first.
 */

/** One workout as Apple Health lists it. */
export interface HealthWorkout {
  /** Health's own identifier of the workout. */
  id: string;
  /** "HKWorkoutActivityTypeRunning" and so on, spelled as Apple's own export spells them. */
  type: string;
  /** Epoch milliseconds. */
  start: number;
  end: number;
  /** Seconds, pauses left out. */
  durationS?: number;
  distanceM?: number;
  /** The watch or app that recorded it. */
  source?: string;
  /** A treadmill or other indoor session. */
  indoor?: boolean;
}

export interface HealthChanges {
  workouts: HealthWorkout[];
  /** Health's identifiers of workouts removed from Health since the bookmark. */
  deleted: string[];
  /** The bookmark to pass next time. */
  anchor?: string;
  /** True when the limit cut the list short: ask again with the new bookmark. */
  more: boolean;
}

/** Parallel lists: degrees times ten million (whole numbers), and epoch milliseconds. */
export interface HealthRouteSegment {
  lat: number[];
  lng: number[];
  time: number[];
}

export interface HealthRoute {
  segments: HealthRouteSegment[];
  /** The workout is no longer in Health. */
  missing?: boolean;
  /** Health could not hand this route over just now (segments is empty then). */
  unreadable?: boolean;
}

export interface HealthPlugin {
  /** Whether this device has Apple Health at all. */
  available(): Promise<{ available: boolean }>;
  /**
   * Shows Apple's permission sheet the first time and returns at once afterwards. iOS never says
   * whether reading was allowed: a refusal looks like a Health app without workouts.
   */
  requestAccess(): Promise<void>;
  /** Workouts saved to Health since the bookmark (all of them without one), oldest entry first. */
  changes(options: { anchor?: string; limit: number }): Promise<HealthChanges>;
  /** The GPS route of one workout; no segments when it has none. */
  route(options: { id: string }): Promise<HealthRoute>;
  /** Keep the screen from locking while a long read runs (Health is shut on a locked iPhone). */
  keepAwake(options: { on: boolean }): Promise<void>;
}

export const Health = registerPlugin<HealthPlugin>('RillingHealth');
