import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { routePoints, type RouteOptions } from './helpers';

/*
 * A stand-in for the iPhone app's native shell, so that the page can be tested as it runs inside
 * the app without a Mac: the page is given the shell's real bridge script (the one iOS injects)
 * and a pretend native side that answers the calls the app makes, among them a pretend Apple
 * Health that holds workouts in the order they were saved.
 *
 * What this cannot show is the Swift side itself; that is built and started in a simulator by
 * .github/workflows/iphone.yml.
 */

/** One workout in the pretend Health app. */
export interface ShellWorkout {
  id: string;
  type: string;
  start: number;
  end: number;
  durationS?: number;
  distanceM?: number;
  indoor?: boolean;
  /** Stretches of [lat, lon, epoch ms]; none for a workout without a route. */
  route?: [number, number, number][][];
}

let serial = 0;

/** An outdoor workout along a test route (a square lap by default). */
export function healthWorkout(
  o: RouteOptions & { type?: string; indoor?: boolean; noRoute?: boolean },
): ShellWorkout {
  const start = Date.parse(o.start);
  const points = routePoints(o);
  const end = start + points.length * 3300;
  const workout: ShellWorkout = {
    id: `E2E00000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    type: o.type ?? 'HKWorkoutActivityTypeRunning',
    start,
    end,
    durationS: (end - start) / 1000,
    distanceM: o.sizeM * (o.shape === 'line' ? 1 : 4),
  };
  if (o.indoor) workout.indoor = true;
  if (!o.indoor && !o.noRoute) {
    workout.route = [points.map(([lat, lon], i) => [lat, lon, start + i * 3300])];
  }
  return workout;
}

/** What the page calls `window.__shell`: the pretend native side, for the test to look into. */
export interface Shell {
  /** Every call the page made to the native side, as "Plugin.method". */
  calls: string[];
  written: { path: string; data: string; directory?: string }[];
  shared: { files?: string[]; title?: string }[];
}

const KEY = 'e2e.shell.health';

/**
 * Make the page believe it runs inside the iPhone app. Call before the page is opened. The
 * pretend Health app keeps its workouts across reloads (as the real one does).
 */
export async function asIPhoneApp(page: Page, workouts: ShellWorkout[] = []): Promise<void> {
  const require = createRequire(import.meta.url);
  const ios = path.dirname(require.resolve('@capacitor/ios/package.json'));
  const bridge = await readFile(
    path.join(ios, 'Sources/Capacitor/assets/native-bridge.js'),
    'utf8',
  );

  const pretendNative = ({ key, initial }: { key: string; initial: ShellWorkout[] }) => {
    type Message = {
      type?: string;
      callbackId: string;
      pluginId: string;
      methodName: string;
      options: Record<string, unknown>;
    };
    const w = window as unknown as Record<string, any>;
    const load = (): ShellWorkout[] => {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw) as ShellWorkout[];
      localStorage.setItem(key, JSON.stringify(initial));
      return initial;
    };
    const shell = {
      calls: [] as string[],
      written: [] as unknown[],
      shared: [] as unknown[],
      listeners: {} as Record<string, string>,
      /** A workout is saved to Health (a run was finished). */
      add(workout: ShellWorkout) {
        localStorage.setItem(key, JSON.stringify([...load(), workout]));
      },
      /** The route of a workout that is in Health already arrives (the watch hands it over). */
      attachRoute(id: string, route: ShellWorkout['route']) {
        const all = load().map((w) => (w.id === id ? { ...w, route } : w));
        localStorage.setItem(key, JSON.stringify(all));
      },
      /** iOS opens the app with an address. */
      open(url: string) {
        const callbackId = shell.listeners.appUrlOpen;
        if (!callbackId) throw new Error('the app does not listen for addresses');
        w.Capacitor.fromNative({
          callbackId,
          pluginId: 'App',
          methodName: 'addListener',
          success: true,
          data: { url },
          save: true,
        });
      },
    };
    w.__shell = shell;

    const e7 = (degrees: number) => Math.round(degrees * 1e7);
    const answers: Record<
      string,
      Record<string, (o: Record<string, any>, m: Message) => unknown>
    > = {
      RillingHealth: {
        available: () => ({ available: true }),
        requestAccess: () => ({}),
        changes: (o) => {
          const all = load();
          const from = typeof o.anchor === 'string' ? Number(o.anchor.slice(3)) : 0;
          const slice = all.slice(from, from + Number(o.limit));
          return {
            workouts: slice.map(({ route: _route, ...workout }) => workout),
            deleted: [],
            anchor: `at-${from + slice.length}`,
            more: slice.length >= Number(o.limit),
          };
        },
        route: (o) => {
          const found = load().find((x) => x.id === o.id);
          if (!found) return { segments: [], missing: true };
          return {
            segments: (found.route ?? []).map((stretch) => ({
              lat: stretch.map((p) => e7(p[0])),
              lng: stretch.map((p) => e7(p[1])),
              time: stretch.map((p) => p[2]),
            })),
          };
        },
        keepAwake: () => ({}),
      },
      App: {
        // A listener is kept, not answered: the native side calls it when something happens.
        addListener: (o, m) => {
          shell.listeners[String(o.eventName)] = m.callbackId;
          return undefined;
        },
        removeListener: () => undefined,
      },
      Filesystem: {
        writeFile: (o) => {
          shell.written.push(o);
          return { uri: `file:///var/mobile/Containers/Data/Library/Caches/${o.path}` };
        },
      },
      Share: {
        share: (o) => {
          shell.shared.push(o);
          return { activityType: 'com.apple.DocumentManagerUICore.SaveToFiles' };
        },
      },
    };

    w.webkit = {
      messageHandlers: {
        bridge: {
          postMessage(message: Message) {
            if (message.type !== 'message' || message.pluginId === 'Console') return;
            shell.calls.push(`${message.pluginId}.${message.methodName}`);
            const answer = answers[message.pluginId]?.[message.methodName];
            // Health takes its time over a route when a test says so (see `slowRoutes`).
            const slow =
              message.pluginId === 'RillingHealth' && message.methodName === 'route'
                ? Number(localStorage.getItem(`${key}.slow`) ?? 0)
                : 0;
            const reply = (rest: Record<string, unknown>) =>
              setTimeout(
                () =>
                  w.Capacitor.fromNative({
                    callbackId: message.callbackId,
                    pluginId: message.pluginId,
                    methodName: message.methodName,
                    save: false,
                    ...rest,
                  }),
                1 + slow,
              );
            if (!answer) {
              reply({
                success: false,
                error: { message: 'not implemented', code: 'UNIMPLEMENTED' },
              });
              return;
            }
            const data = answer(message.options ?? {}, message);
            if (data !== undefined) reply({ success: true, data });
          },
        },
      },
    };
    // The bridge asks the native side a few things through prompt(); nobody is there to answer.
    w.prompt = () => null;
    // What iOS sets before it runs the bridge script.
    w.Capacitor = { DEBUG: false, isLoggingEnabled: false, Plugins: {} };
  };

  const method = (name: string, rtype?: string) => (rtype ? { name, rtype } : { name });
  const always = [
    method('addListener'),
    method('removeListener'),
    method('removeAllListeners', 'promise'),
  ];
  const headers = [
    {
      name: 'RillingHealth',
      methods: [
        ...always,
        ...['available', 'requestAccess', 'changes', 'route', 'keepAwake'].map((n) =>
          method(n, 'promise'),
        ),
      ],
    },
    { name: 'App', methods: always },
    { name: 'Filesystem', methods: [...always, method('writeFile', 'promise')] },
    { name: 'Share', methods: [...always, method('share', 'promise')] },
  ];

  await page.addInitScript(pretendNative, { key: KEY, initial: workouts });
  await page.addInitScript(
    `${bridge}\n;window.Capacitor.PluginHeaders = ${JSON.stringify(headers)};`,
  );
}

/** A workout is saved to Health while the app is open. */
export async function saveToHealth(page: Page, workout: ShellWorkout): Promise<void> {
  await page.evaluate(
    (w) => (window as unknown as { __shell: { add(w: unknown): void } }).__shell.add(w),
    workout,
  );
}

/** The route of a workout that Health already lists arrives after the workout itself. */
export async function attachRoute(
  page: Page,
  id: string,
  route: NonNullable<ShellWorkout['route']>,
): Promise<void> {
  await page.evaluate(
    ([i, r]) =>
      (
        window as unknown as { __shell: { attachRoute(i: unknown, r: unknown): void } }
      ).__shell.attachRoute(i, r),
    [id, route] as const,
  );
}

/** From now on Health takes this long to hand over each route (a long read, on a real phone). */
export async function slowRoutes(page: Page, ms: number): Promise<void> {
  await page.evaluate(([k, v]) => localStorage.setItem(`${k}.slow`, String(v)), [KEY, ms] as const);
}

/** iOS opens the app with an address (Safari following a link to the app). */
export async function openWithAddress(page: Page, url: string): Promise<void> {
  await page.evaluate(
    (u) => (window as unknown as { __shell: { open(u: string): void } }).__shell.open(u),
    url,
  );
}

export function shell(page: Page): Promise<Shell> {
  return page.evaluate(() => {
    const s = (window as unknown as { __shell: Shell }).__shell;
    return { calls: [...s.calls], written: [...s.written], shared: [...s.shared] };
  });
}
