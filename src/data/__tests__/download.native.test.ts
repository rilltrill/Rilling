import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * In the iPhone app a generated file (a backup, the territory as GeoJSON) cannot be downloaded:
 * it is written to the app's temporary folder and handed to the iOS share sheet. What the app
 * says afterwards has to be true here too: a backup that was not saved must not be called saved.
 */

const shell = vi.hoisted(() => ({
  written: [] as { path: string; data: string; directory: string; encoding: string }[],
  shared: [] as { files?: string[]; title?: string }[],
  writeFails: null as Error | null,
  shareFails: null as unknown,
}));

vi.mock('../platform', async (original) => ({
  ...(await original<typeof import('../platform')>()),
  isNative: () => true,
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE', Documents: 'DOCUMENTS' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    writeFile: async (options: {
      path: string;
      data: string;
      directory: string;
      encoding: string;
    }) => {
      if (shell.writeFails) throw shell.writeFails;
      shell.written.push(options);
      return { uri: `file:///var/mobile/Containers/Data/Library/Caches/${options.path}` };
    },
  },
}));

vi.mock('@capacitor/share', () => ({
  Share: {
    share: async (options: { files?: string[]; title?: string }) => {
      shell.shared.push(options);
      if (shell.shareFails) throw shell.shareFails;
      return { activityType: 'com.apple.DocumentManagerUICore.SaveToFiles' };
    },
  },
}));

import { download } from '../download';

beforeEach(() => {
  shell.written.length = 0;
  shell.shared.length = 0;
  shell.writeFails = null;
  shell.shareFails = null;
  // Nothing of the web's ways out may be touched in the app.
  vi.stubGlobal('document', {
    createElement: () => {
      throw new Error('the app has no downloads');
    },
  });
  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15',
    share: () => {
      throw new Error('not the web share sheet');
    },
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('handing a file out of the iPhone app', () => {
  it('writes the file to the temporary folder and offers exactly that file to the share sheet', async () => {
    const how = await download('rilling-backup.json', '{"runs":[]}', 'application/json');
    expect(how).toBe('shared');
    expect(shell.written).toEqual([
      { path: 'rilling-backup.json', data: '{"runs":[]}', directory: 'CACHE', encoding: 'utf8' },
    ]);
    expect(shell.shared).toEqual([
      {
        files: ['file:///var/mobile/Containers/Data/Library/Caches/rilling-backup.json'],
        title: 'rilling-backup.json',
      },
    ]);
  });

  it.each([
    ['an Error', new Error('Share canceled')],
    ['the British spelling', new Error('Share cancelled')],
    ['a plain object', { message: 'Share canceled', code: 'UNKNOWN' }],
    ['a string', 'Share canceled'],
  ])('reports a share sheet closed without choosing as cancelled (%s)', async (_, thrown) => {
    shell.shareFails = thrown;
    expect(await download('a.json', '{}', 'application/json')).toBe('cancelled');
  });

  it('reports a share sheet that could not open as failed, not as saved', async () => {
    shell.shareFails = new Error('No presenting view controller');
    expect(await download('a.json', '{}', 'application/json')).toBe('failed');
  });

  it('reports a file that could not be written as failed, and offers nothing', async () => {
    shell.writeFails = new Error('No space left on device');
    expect(await download('a.json', '{}', 'application/json')).toBe('failed');
    expect(shell.shared).toEqual([]);
  });
});
