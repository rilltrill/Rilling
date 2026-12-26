import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isConnected,
  loadPending,
  loadSession,
  patchSession,
  savePending,
  saveSession,
  type PendingSignIn,
  type StravaSession,
} from '../session';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * Adversarial tests for what the Strava plugin keeps in the browser's localStorage: the user's API
 * keys and tokens, and the "anti-forgery" value of a sign-in that is under way.
 *
 * localStorage is hostile ground: it can be missing or forbidden (Safari with cookies blocked
 * throws on every access), full, written by another tab between a read and a write, and it can hold
 * whatever an older version of the app, or anything else on the same origin, left there.
 */

/** A stand-in for the browser's localStorage that can be told to misbehave. */
class MemoryStorage {
  private readonly items = new Map<string, string>();
  failReads = false;
  failWrites = false;
  writes = 0;

  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    if (this.failReads) throw new DOMException('The operation is insecure.', 'SecurityError');
    return this.items.get(String(key)) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failWrites)
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    this.writes++;
    this.items.set(String(key), String(value));
  }
  removeItem(key: string): void {
    if (this.failWrites) throw new DOMException('The operation is insecure.', 'SecurityError');
    this.writes++;
    this.items.delete(String(key));
  }
  clear(): void {
    this.items.clear();
  }
  keys(): string[] {
    return [...this.items.keys()];
  }
}

const T0 = Date.UTC(2026, 11, 5, 8, 0, 0);
const KEYS: StravaSession = {
  clientId: '123456',
  clientSecret: '0123456789abcdef0123456789abcdef01234567',
};
const CONNECTED: StravaSession = {
  ...KEYS,
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: Math.floor(T0 / 1000) + 21_600,
  athleteName: 'Robin Example',
  scope: 'read,activity:read_all',
};

let storage: MemoryStorage;

/** The one key under which the session lives, found without knowing its name. */
function sessionKey(): string {
  saveSession(KEYS);
  const keys = storage.keys();
  expect(keys).toHaveLength(1);
  storage.clear();
  return keys[0]!;
}

function pendingKey(): string {
  savePending({ state: 'rl-probe', startedAt: Date.now() });
  const keys = storage.keys();
  expect(keys).toHaveLength(1);
  storage.clear();
  return keys[0]!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the stored session', () => {
  it('is absent until something is saved, and comes back exactly as saved', () => {
    expect(loadSession()).toBeNull();
    saveSession(CONNECTED);
    expect(loadSession()).toEqual(CONNECTED);
    expect(loadSession()).not.toBe(CONNECTED);
  });

  it('is removed by saving null', () => {
    saveSession(CONNECTED);
    saveSession(null);
    expect(loadSession()).toBeNull();
    expect(storage.length).toBe(0);
  });

  it('lives under keys that start with "rilling.strava", which other tabs listen for', () => {
    // index.ts refreshes its status on `storage` events whose key starts with this prefix; a key
    // outside it would leave a second tab showing "connected" after the first one signed out.
    saveSession(CONNECTED);
    savePending({ state: 'rl-abc', startedAt: T0 });
    expect(storage.keys()).toHaveLength(2);
    for (const key of storage.keys()) expect(key.startsWith('rilling.strava')).toBe(true);
  });

  const unreadable: [string, string][] = [
    ['an empty string', ''],
    ['text that is not JSON', 'access-1'],
    ['JSON cut off half way', '{"clientId":"123456","clientSecr'],
    ['null', 'null'],
    ['a number', '42'],
    ['a string', '"123456"'],
    ['an array', '[]'],
    ['an object without keys', '{}'],
    ['a numeric client id', '{"clientId":123456,"clientSecret":"abc"}'],
    ['a missing secret', '{"clientId":"123456"}'],
    ['a null secret', '{"clientId":"123456","clientSecret":null}'],
    ['tokens without the API keys', '{"accessToken":"a","refreshToken":"r","expiresAt":1}'],
  ];
  for (const [label, text] of unreadable) {
    it(`is treated as absent when storage holds ${label}`, () => {
      const key = sessionKey();
      storage.setItem(key, text);
      expect(loadSession()).toBeNull();
      expect(isConnected(loadSession())).toBe(false);
      // Nothing to patch means nothing is written: a patch must not conjure up a session.
      expect(patchSession({ accessToken: 'x', refreshToken: 'y' })).toBeNull();
      expect(storage.getItem(key)).toBe(text);
    });
  }

  it('survives a browser that forbids storage altogether', () => {
    storage.failReads = true;
    storage.failWrites = true;
    expect(loadSession()).toBeNull();
    expect(() => saveSession(CONNECTED)).not.toThrow();
    expect(() => saveSession(null)).not.toThrow();
    expect(patchSession({ lastSyncAt: T0 })).toBeNull();
    expect(loadPending()).toBeNull();
    expect(() => savePending({ state: 'rl-x', startedAt: T0 })).not.toThrow();
    expect(() => savePending(null)).not.toThrow();
  });

  it('survives a browser where touching localStorage itself throws', () => {
    // Safari with "block all cookies": the property access is what fails, before any method call.
    vi.unstubAllGlobals();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    try {
      expect(loadSession()).toBeNull();
      expect(() => saveSession(CONNECTED)).not.toThrow();
      expect(patchSession({ lastSyncAt: T0 })).toBeNull();
      expect(loadPending()).toBeNull();
      expect(() => savePending({ state: 'rl-x', startedAt: T0 })).not.toThrow();
    } finally {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('keeps working in memory of the tab when storage is full', () => {
    saveSession(CONNECTED);
    storage.failWrites = true;
    expect(() => saveSession({ ...CONNECTED, accessToken: 'access-2' })).not.toThrow();
    // The old record is still what is stored: nothing half-written, nothing lost.
    expect(loadSession()).toEqual(CONNECTED);
  });
});

describe('patching the session', () => {
  it('changes only the fields it names', () => {
    saveSession(CONNECTED);
    const next = patchSession({ accessToken: 'access-2', expiresAt: 99 });
    expect(next).toEqual({ ...CONNECTED, accessToken: 'access-2', expiresAt: 99 });
    expect(loadSession()).toEqual(next);
  });

  it('removes a field patched to undefined, from storage too', () => {
    saveSession(CONNECTED);
    const next = patchSession({
      accessToken: undefined,
      refreshToken: undefined,
      expiresAt: undefined,
    });
    expect(next).toEqual({
      ...KEYS,
      athleteName: 'Robin Example',
      scope: 'read,activity:read_all',
    });
    expect(next && 'refreshToken' in next).toBe(false);
    const raw = storage.getItem(storage.keys()[0]!)!;
    expect(raw).not.toContain('refresh-1');
    expect(raw).not.toContain('access-1');
    expect(isConnected(loadSession())).toBe(false);
  });

  it('does not create a session where there is none', () => {
    // A token refresh that finishes after the user pressed "forget" must not bring the keys back.
    expect(patchSession({ accessToken: 'access-2', refreshToken: 'refresh-2' })).toBeNull();
    expect(storage.length).toBe(0);
    expect(storage.writes).toBe(0);
  });

  it('builds on what is in storage now, not on what this tab read earlier', () => {
    saveSession(CONNECTED);
    const stale = loadSession()!;
    // Another tab finishes a sync and rotates the tokens in the meantime.
    const key = storage.keys()[0]!;
    storage.setItem(
      key,
      JSON.stringify({
        ...CONNECTED,
        refreshToken: 'refresh-2',
        accessToken: 'access-2',
        lastSyncAt: 5,
      }),
    );
    const next = patchSession({ apiBase: 'https://api-v3.strava.com' });
    expect(next).toEqual({
      ...CONNECTED,
      refreshToken: 'refresh-2',
      accessToken: 'access-2',
      lastSyncAt: 5,
      apiBase: 'https://api-v3.strava.com',
    });
    expect(stale.refreshToken).toBe('refresh-1'); // the earlier copy is a copy
  });

  it('leaves the patch and earlier results untouched', () => {
    saveSession(CONNECTED);
    const patch = Object.freeze({ lastSyncAt: 1, athleteName: undefined });
    const first = patchSession(patch)!;
    const snapshot = { ...first };
    patchSession({ lastSyncAt: 2 });
    expect(first).toEqual(snapshot);
    expect(Object.keys(patch)).toEqual(['lastSyncAt', 'athleteName']);
  });

  it('applies a long random series of patches the way a plain object would take them', () => {
    let a = 20261205;
    const random = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const fields = [
      'accessToken',
      'refreshToken',
      'expiresAt',
      'athleteName',
      'scope',
      'lastSyncAt',
      'apiBase',
      'customApiBase',
    ] as const;
    saveSession(KEYS);
    const model: Record<string, unknown> = { ...KEYS };
    for (let round = 0; round < 500; round++) {
      const patch: Record<string, unknown> = {};
      const count = 1 + Math.floor(random() * 3);
      for (let i = 0; i < count; i++) {
        const field = fields[Math.floor(random() * fields.length)]!;
        const numeric = field === 'expiresAt' || field === 'lastSyncAt';
        const value =
          random() < 0.3 ? undefined : numeric ? Math.floor(random() * 1e9) : `v${round}.${i}`;
        patch[field] = value;
        if (value === undefined) delete model[field];
        else model[field] = value;
      }
      const result = patchSession(patch as Partial<StravaSession>);
      expect(result).toEqual(model);
      expect(loadSession()).toEqual(model);
      expect(isConnected(loadSession())).toBe(typeof model.refreshToken === 'string');
    }
  });
});

describe('isConnected', () => {
  it('goes by the refresh token alone', () => {
    expect(isConnected(null)).toBe(false);
    expect(isConnected(KEYS)).toBe(false);
    // An access token on its own dies within six hours and cannot be renewed.
    expect(isConnected({ ...KEYS, accessToken: 'access-1', expiresAt: 9e9 })).toBe(false);
    expect(isConnected({ ...KEYS, refreshToken: '' })).toBe(false);
    expect(isConnected({ ...KEYS, refreshToken: 'refresh-1' })).toBe(true);
    // Connected stays connected with an expired access token: that is what the refresh token is
    // for.
    expect(isConnected({ ...CONNECTED, expiresAt: 1 })).toBe(true);
  });
});

describe('a sign-in under way', () => {
  const pending: PendingSignIn = { state: 'rl-0123456789abcdef0123456789abcdef', startedAt: T0 };

  it('is remembered exactly, and forgotten on request', () => {
    expect(loadPending()).toBeNull();
    savePending(pending);
    expect(loadPending()).toEqual(pending);
    savePending(null);
    expect(loadPending()).toBeNull();
    expect(storage.length).toBe(0);
  });

  it('is kept apart from the session', () => {
    savePending(pending);
    saveSession(CONNECTED);
    saveSession(null);
    expect(loadPending()).toEqual(pending);
    saveSession(CONNECTED);
    savePending(null);
    expect(loadSession()).toEqual(CONNECTED);
  });

  it('runs out half an hour after it was started', () => {
    savePending(pending);
    vi.setSystemTime(T0 + 29 * 60_000);
    expect(loadPending()).toEqual(pending);
    vi.setSystemTime(T0 + 31 * 60_000);
    expect(loadPending()).toBeNull();
    vi.setSystemTime(T0 + 400 * 86_400_000);
    expect(loadPending()).toBeNull();
  });

  const unusable: [string, string][] = [
    ['text that is not JSON', 'rl-0123'],
    ['null', 'null'],
    ['a bare string', '"rl-0123456789abcdef0123456789abcdef"'],
    ['an array', '["rl-0123"]'],
    ['an object without a state', `{"startedAt":${T0}}`],
    ['a numeric state', `{"state":12345,"startedAt":${T0}}`],
    ['a null state', `{"state":null,"startedAt":${T0}}`],
    ['a null start time', '{"state":"rl-0123456789abcdef0123456789abcdef","startedAt":null}'],
  ];
  for (const [label, text] of unusable) {
    it(`is treated as absent when storage holds ${label}`, () => {
      storage.setItem(pendingKey(), text);
      expect(loadPending()).toBeNull();
    });
  }

  // Once a bug, since fixed (session.ts, loadPending): the age check is `Date.now() - p.startedAt >
  // 30 min`. When `startedAt` is missing or not a number the subtraction gives NaN, the comparison
  // is false, and the sign-in never runs out; when it lies in the future (the device clock was
  // wrong when the sign-in was started and has been corrected since) it stays good for however far
  // ahead that was. Either way the anti-forgery value outlives the half hour it is meant to be good
  // for.
  it.each([
    ['no start time', '{"state":"rl-0123456789abcdef0123456789abcdef"}'],
    [
      'a start time that is text',
      '{"state":"rl-0123456789abcdef0123456789abcdef","startedAt":"now"}',
    ],
    [
      'a start time ten years ahead',
      `{"state":"rl-0123456789abcdef0123456789abcdef","startedAt":${T0 + 3650 * 86_400_000}}`,
    ],
  ])('does not honour a record with %s', (_label, text) => {
    storage.setItem(pendingKey(), text);
    expect(loadPending()).toBeNull();
  });
});
