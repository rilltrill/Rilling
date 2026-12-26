import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The Reload button of the crash screen. The fault that put the screen up may be in the version
 * of the app kept on the device; reloading that same version would only crash again. So Reload
 * must first get hold of a newer version when there is one, and must never leave the user waiting
 * on a screen that does nothing.
 */

vi.mock('../store', () => ({
  getState: () => ({ job: null, update: 'none' }),
  setState: () => undefined,
}));

class FakeWorker {
  state: 'installing' | 'installed' | 'redundant' = 'installing';
  readonly messages: unknown[] = [];
  private listeners: (() => void)[] = [];
  addEventListener(_type: 'statechange', listener: () => void): void {
    this.listeners.push(listener);
  }
  postMessage(message: unknown): void {
    this.messages.push(message);
  }
  become(state: FakeWorker['state']): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

interface FakeRegistration {
  installing: FakeWorker | null;
  waiting: FakeWorker | null;
  update: () => Promise<void>;
}

let reloads: number;
let registration: FakeRegistration | undefined;

async function pressReload(): Promise<void> {
  vi.resetModules();
  const { reloadToNewest } = await import('../offline');
  return reloadToNewest();
}

/** Let everything that is ready to happen, happen (no clock time passes). */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  reloads = 0;
  registration = undefined;
  vi.stubGlobal('location', {
    reload: () => {
      reloads++;
    },
  });
  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistration: async () => registration },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Reload on the crash screen', () => {
  it('just reloads where the browser keeps no offline copy at all', async () => {
    vi.stubGlobal('navigator', {});
    await pressReload();
    expect(reloads).toBe(1);
  });

  it('just reloads when no offline copy has been set up yet', async () => {
    await pressReload();
    expect(reloads).toBe(1);
  });

  it('switches to a newer version that is already waiting, instead of reloading the old one', async () => {
    const waiting = new FakeWorker();
    waiting.state = 'installed';
    registration = { installing: null, waiting, update: async () => undefined };
    await pressReload();
    expect(waiting.messages).toEqual([{ type: 'activate-now' }]);
    // The reload comes when the new version has taken over, not before...
    expect(reloads).toBe(0);
    // ...and should that news never arrive, a few seconds later all the same.
    await vi.advanceTimersByTimeAsync(4000);
    expect(reloads).toBe(1);
  });

  it('asks the server for a newer version and waits for it to finish downloading', async () => {
    const next = new FakeWorker();
    registration = {
      installing: null,
      waiting: null,
      update: async () => {
        registration!.installing = next;
      },
    };
    const pressed = pressReload();
    await settle();
    // Still downloading: nothing may happen yet.
    expect(reloads).toBe(0);
    expect(next.messages).toEqual([]);
    registration.installing = null;
    registration.waiting = next;
    next.become('installed');
    await pressed;
    expect(next.messages).toEqual([{ type: 'activate-now' }]);
    expect(reloads).toBe(0);
  });

  it('reloads as it is when there is no connection and nothing newer on the device', async () => {
    registration = {
      installing: null,
      waiting: null,
      update: async () => {
        throw new TypeError('Failed to fetch');
      },
    };
    await pressReload();
    expect(reloads).toBe(1);
  });

  it('reloads as it is when the server has nothing newer', async () => {
    registration = { installing: null, waiting: null, update: async () => undefined };
    await pressReload();
    expect(reloads).toBe(1);
  });

  it('reloads as it is when the newer version cannot be downloaded whole', async () => {
    const next = new FakeWorker();
    registration = {
      installing: null,
      waiting: null,
      update: async () => {
        registration!.installing = next;
      },
    };
    const pressed = pressReload();
    await settle();
    registration.installing = null;
    next.become('redundant');
    await pressed;
    expect(next.messages).toEqual([]);
    expect(reloads).toBe(1);
  });

  it('does not wait for ever on a server that never answers', async () => {
    registration = {
      installing: null,
      waiting: null,
      update: () => new Promise<void>(() => undefined),
    };
    const pressed = pressReload();
    await settle();
    expect(reloads).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await pressed;
    expect(reloads).toBe(1);
  });

  it('does not wait for ever on a download that never finishes', async () => {
    const next = new FakeWorker();
    registration = {
      installing: next,
      waiting: null,
      update: async () => undefined,
    };
    const pressed = pressReload();
    await vi.advanceTimersByTimeAsync(120_000);
    await pressed;
    expect(reloads).toBe(1);
  });

  it('reloads once however often the button is pressed', async () => {
    registration = { installing: null, waiting: null, update: async () => undefined };
    vi.resetModules();
    const { reloadToNewest } = await import('../offline');
    await Promise.all([reloadToNewest(), reloadToNewest(), reloadToNewest()]);
    expect(reloads).toBe(1);
  });
});
