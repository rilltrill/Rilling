import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { download } from '../download';

/*
 * A backup file is "the only way back" after a lost phone, so what the app says after making one
 * has to be true. This checks that `download` reports what really became of the file: in an
 * installed iPhone app there are no downloads, only the share sheet, and that can be closed
 * without saving or fail.
 */

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
const DESKTOP =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** Links the page clicked to start an ordinary download: their file names. */
let clicked: string[];
/** Files offered to the share sheet: their names. */
let shared: string[];

function browser(options: {
  userAgent: string;
  installed?: boolean;
  share?: (() => Promise<void>) | null;
  canShare?: boolean;
}): void {
  const navigator: Record<string, unknown> = {
    userAgent: options.userAgent,
    platform: '',
    maxTouchPoints: 0,
    standalone: options.installed === true,
  };
  if (options.share) {
    const share = options.share;
    navigator.share = (data: { files?: File[] }) => {
      shared.push(data.files?.[0]?.name ?? '?');
      return share();
    };
    navigator.canShare = () => options.canShare !== false;
  }
  vi.stubGlobal('navigator', navigator);
}

beforeEach(() => {
  clicked = [];
  shared = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const a = {
        href: '',
        download: '',
        rel: '',
        click: () => clicked.push(a.download),
        remove: () => undefined,
      };
      return a;
    },
    body: { append: () => undefined },
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:made-up');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const save = () => download('rilling-backup.json', '{}', 'application/json');

describe('handing a generated file to the user', () => {
  it('is an ordinary download in a browser', async () => {
    browser({ userAgent: DESKTOP });
    expect(await save()).toBe('downloaded');
    expect(clicked).toEqual(['rilling-backup.json']);
  });

  it('is an ordinary download in a Safari tab on an iPhone, share sheet or not', async () => {
    browser({ userAgent: IPHONE, share: () => Promise.resolve() });
    expect(await save()).toBe('downloaded');
    expect(shared).toEqual([]);
    expect(clicked).toEqual(['rilling-backup.json']);
  });

  describe('in the app installed on an iPhone', () => {
    it('goes through the share sheet, and is reported as handed over when that worked', async () => {
      browser({ userAgent: IPHONE, installed: true, share: () => Promise.resolve() });
      expect(await save()).toBe('shared');
      expect(shared).toEqual(['rilling-backup.json']);
      expect(clicked).toEqual([]);
    });

    it('is reported as not saved when the share sheet was closed', async () => {
      browser({
        userAgent: IPHONE,
        installed: true,
        share: () => Promise.reject(new DOMException('Share canceled', 'AbortError')),
      });
      expect(await save()).toBe('cancelled');
      expect(clicked).toEqual([]);
    });

    it('tries the ordinary way when sharing fails, without claiming that it worked', async () => {
      browser({
        userAgent: IPHONE,
        installed: true,
        share: () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')),
      });
      expect(await save()).toBe('unsure');
      expect(clicked).toEqual(['rilling-backup.json']);
    });

    it('does the same when files cannot be shared at all', async () => {
      browser({
        userAgent: IPHONE,
        installed: true,
        share: () => Promise.resolve(),
        canShare: false,
      });
      expect(await save()).toBe('unsure');
      expect(shared).toEqual([]);
      expect(clicked).toEqual(['rilling-backup.json']);

      clicked = [];
      browser({ userAgent: IPHONE, installed: true, share: null });
      expect(await save()).toBe('unsure');
      expect(clicked).toEqual(['rilling-backup.json']);
    });
  });
});
