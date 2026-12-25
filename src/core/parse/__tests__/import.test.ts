import { gzipSync, strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedActivity, SourceKind } from '../../types';
import { importAppleHealthExport, isAppleHealthExport } from '../appleHealth';
import { parseGpx } from '../gpx';
import { importFiles } from '../import';
import { decodeText, describeUnsupported, gunzip, parseActivityBytes, sniffFormat } from '../sniff';
import { importStravaExport, isStravaExport } from '../stravaExport';
import { parseTcx } from '../tcx';
import type {
  ImportFile,
  ImportNote,
  ImportProgress,
  ImportSink,
  ImportSkip,
  ZipArchive,
} from '../types';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// The XML parsers, the two export importers and the sport mapping belong to other modules with
// their own tests. Stand-ins keep these tests about the orchestration: what is recognised as
// what, in which order things reach the sink, and what is said about the files that are skipped.

vi.mock('../gpx', () => ({
  // One activity per <trk>, named after it. A track whose name begins with "recorded" says when
  // it was recorded; one whose name begins with "guessed" has a date that is only a stand-in;
  // any other has none.
  parseGpx: vi.fn((text: string): ParsedActivity[] =>
    [...text.matchAll(/<trk>\s*<name>([^<]*)<\/name>/g)].map((m) => ({
      name: m[1] as string,
      ...(/^recorded/.test(m[1] as string) ? { startTime: 1_750_000_000_000 } : {}),
      ...(/^guessed/.test(m[1] as string)
        ? { startTime: 1_750_000_000_000, startApprox: true }
        : {}),
      segments: [{ lat: [48.1, 48.2], lng: [11.5, 11.6] }],
    })),
  ),
}));

vi.mock('../tcx', () => ({
  // One activity per <Activity>, named after its <Id>.
  parseTcx: vi.fn((text: string): ParsedActivity[] =>
    [...text.matchAll(/<Activity[^>]*>\s*<Id>([^<]*)<\/Id>/g)].map((m) => ({
      name: m[1] as string,
      segments: [{ lat: [52.1, 52.2], lng: [4.5, 4.6] }],
    })),
  ),
}));

vi.mock('../sport', () => ({
  sportFromFit: vi.fn(() => 'run'),
  sportFromLabel: vi.fn(() => undefined),
}));

vi.mock('../appleHealth', () => ({
  isAppleHealthExport: vi.fn((zip: ZipArchive) =>
    zip.entries.some((e) => e.name === 'apple_health_export/export.xml'),
  ),
  importAppleHealthExport: vi.fn(async (zip: ZipArchive, sink: ImportSink) => {
    await sink.activity(
      { name: `apple (${zip.entries.length} entries)`, segments: [] },
      'apple-health',
    );
  }),
}));

vi.mock('../stravaExport', () => ({
  isStravaExport: vi.fn((zip: ZipArchive) => zip.entries.some((e) => e.name === 'activities.csv')),
  importStravaExport: vi.fn(async (zip: ZipArchive, sink: ImportSink) => {
    await sink.activity({ name: `strava (${zip.entries.length} entries)`, segments: [] }, 'strava');
  }),
}));

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function gpx(...trackNames: string[]): string {
  const tracks = trackNames
    .map(
      (n) =>
        `<trk><name>${n}</name><trkseg><trkpt lat="48.1" lon="11.5"/><trkpt lat="48.2" lon="11.6"/></trkseg></trk>`,
    )
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">${tracks}</gpx>\n`
  );
}

function tcx(id: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">' +
    `<Activities><Activity Sport="Running"><Id>${id}</Id></Activity></Activities></TrainingCenterDatabase>\n`
  );
}

/** A minimal FIT file: 12-byte header, `points` records, and a session saying "running". */
function fit(points = 3): Uint8Array {
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  // definition: local 0, little endian, global 20 (record): timestamp, lat, lng
  const messages = [0x40, 0, 0, 20, 0, 3, 253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85];
  for (let i = 0; i < points; i++) {
    messages.push(
      0,
      ...u32(1_100_000_000 + i),
      ...u32(573_000_000 + i * 1000),
      ...u32(137_000_000 + i * 1000),
    );
  }
  // definition: local 1, global 18 (session): sport; then one session with sport 1
  messages.push(0x41, 0, 0, 18, 0, 1, 5, 1, 0x00, 1, 1);
  const header = [12, 0x20, 0x54, 0x08, ...u32(messages.length), 0x2e, 0x46, 0x49, 0x54];
  return Uint8Array.from([...header, ...messages, 0, 0]); // the CRC is not checked
}

function file(name: string, content: string | Uint8Array): ImportFile {
  const bytes = typeof content === 'string' ? strToU8(content) : content;
  return { name, blob: new Blob([bytes.slice()]) };
}

function utf16(text: string, order: 'le' | 'be', bom = true): Uint8Array {
  const out: number[] = [];
  const push = (code: number) =>
    order === 'le' ? out.push(code & 0xff, code >> 8) : out.push(code >> 8, code & 0xff);
  if (bom) push(0xfeff);
  for (let i = 0; i < text.length; i++) push(text.charCodeAt(i));
  return Uint8Array.from(out);
}

function latin1(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

/** Deterministic bytes without any structure, standing in for a photo or a video. */
function noise(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = 99;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  out[0] = 0x00; // never accidentally a known signature
  return out;
}

interface Recorder {
  sink: ImportSink;
  /** Everything the sink was told, in order, as short strings. */
  log: string[];
  activities: { parsed: ParsedActivity; source: SourceKind }[];
  skips: ImportSkip[];
  progress: ImportProgress[];
  names(): (string | undefined)[];
}

function recorder(overrides: Partial<ImportSink> = {}): Recorder {
  const rec: Recorder = {
    log: [],
    activities: [],
    skips: [],
    progress: [],
    names: () => rec.activities.map((a) => a.parsed.name),
    sink: {
      activity(parsed, source) {
        rec.activities.push({ parsed, source });
        rec.log.push(`activity ${parsed.name ?? '(unnamed)'}`);
      },
      skip(skip) {
        rec.skips.push(skip);
        rec.log.push(`skip ${skip.name}`);
      },
      progress(progress) {
        rec.progress.push(progress);
        rec.log.push(`progress ${progress.done}/${progress.total} ${progress.label}`);
      },
      ...overrides,
    },
  };
  return rec;
}

class CountingBlob extends Blob {
  bytesRequested = 0;
  override slice(start?: number, end?: number, contentType?: string): Blob {
    this.bytesRequested += Math.max(0, Math.min(end ?? this.size, this.size) - (start ?? 0));
    return super.slice(start, end, contentType);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------------------------

describe('importFiles', () => {
  it('imports a mixed batch in order and explains what it skipped', async () => {
    const archive = zipSync({
      'runs/': new Uint8Array(0),
      'runs/monday.gpx': strToU8(gpx('zip monday')),
      '__MACOSX/runs/._monday.gpx': strToU8('resource fork'),
      'runs/.DS_Store': strToU8('finder data'),
      'runs/notes.txt': strToU8('felt good'),
      'runs/tuesday.fit': fit(4),
    });
    const files = [
      file('plain.gpx', gpx('plain gpx')),
      file('packed.gpx.gz', gzipSync(strToU8(gpx('gzipped gpx')))),
      file('watch.fit', fit(3)),
      file('strava.tcx', `          ${tcx('tcx after spaces')}`),
      file('holiday.jpg', noise(3000)),
      file('nothing.gpx', ''),
      file('bundle.zip', archive),
    ];
    const rec = recorder();
    await importFiles(files, rec.sink);

    expect(rec.log).toEqual([
      'progress 0/7 Reading plain.gpx',
      'activity plain gpx',
      'progress 1/7 Reading packed.gpx.gz',
      'activity gzipped gpx',
      'progress 2/7 Reading watch.fit',
      'activity (unnamed)',
      'progress 3/7 Reading strava.tcx',
      'activity tcx after spaces',
      'progress 4/7 Reading holiday.jpg',
      'skip holiday.jpg',
      'progress 5/7 Reading nothing.gpx',
      'skip nothing.gpx',
      'progress 6/7 Reading bundle.zip',
      'progress 0/3 Reading runs/monday.gpx',
      'activity zip monday',
      'progress 1/3 Reading runs/notes.txt',
      'skip bundle.zip/runs/notes.txt',
      'progress 2/3 Reading runs/tuesday.fit',
      'activity (unnamed)',
      'progress 7/7 Import finished',
    ]);
    expect(rec.activities.every((a) => a.source === 'file')).toBe(true);
    expect(rec.activities.every((a) => a.parsed.sourceId === undefined)).toBe(true);
    expect(rec.skips).toEqual([
      { name: 'holiday.jpg', reason: 'Not a GPX, TCX or FIT file' },
      { name: 'nothing.gpx', reason: 'The file is empty' },
      { name: 'bundle.zip/runs/notes.txt', reason: 'Not a GPX, TCX or FIT file' },
    ]);

    // The FIT files went through the real decoder.
    const watch = rec.activities[2]!.parsed;
    expect(watch.segments[0]!.lat).toHaveLength(3);
    expect(watch.sport).toBe('run'); // from the session message, via the (mocked) sport mapping
    expect(rec.activities[5]!.parsed.segments[0]!.lat).toHaveLength(4);

    // The parsers were given clean text and the name of the file it came from.
    const gpxCalls = vi.mocked(parseGpx).mock.calls;
    expect(gpxCalls.map((c) => c[1])).toEqual(['plain.gpx', 'packed.gpx', 'runs/monday.gpx']);
    expect(gpxCalls.every((c) => c[0].startsWith('<?xml'))).toBe(true);
    const tcxCalls = vi.mocked(parseTcx).mock.calls;
    expect(tcxCalls).toHaveLength(1);
    expect(tcxCalls[0]![0].startsWith('<?xml')).toBe(true);
    expect(tcxCalls[0]![1]).toBe('strava.tcx');

    expect(isAppleHealthExport).toHaveBeenCalledTimes(1);
    expect(isStravaExport).toHaveBeenCalledTimes(1);
    expect(importAppleHealthExport).not.toHaveBeenCalled();
    expect(importStravaExport).not.toHaveBeenCalled();
  });

  it('goes by content, whatever the file is called', async () => {
    const rec = recorder();
    await importFiles(
      [
        file('a-gpx-called.txt', gpx('gpx as txt')),
        file('a-fit-called.gpx', fit()),
        file('no-extension', tcx('tcx without extension')),
        file('a-tcx-called.fit', tcx('tcx as fit')),
        file('gzip-without-gz.gpx', gzipSync(strToU8(gpx('gzip as gpx')))),
        file('gzipped-fit.bin', gzipSync(fit(5))),
        file('gzipped.tcx.GZ', gzipSync(strToU8(tcx('gzipped tcx')))),
        file('a-zip-called.gpx', zipSync({ 'inside.xml': strToU8(gpx('gpx in zip')) })),
        file('a-gpx-called.zip', gpx('gpx as zip')),
      ],
      rec.sink,
    );
    expect(rec.skips).toEqual([]);
    expect(rec.names()).toEqual([
      'gpx as txt',
      undefined,
      'tcx without extension',
      'tcx as fit',
      'gzip as gpx',
      undefined,
      'gzipped tcx',
      'gpx in zip',
      'gpx as zip',
    ]);
    expect(rec.activities[5]!.parsed.segments[0]!.lat).toHaveLength(5);
    // The ".gz" is dropped from the name handed to the parser, in any letter case.
    expect(vi.mocked(parseTcx).mock.calls.map((c) => c[1])).toContain('gzipped.tcx');
  });

  it('decodes text in UTF-8 with a BOM, UTF-16 and legacy encodings', async () => {
    const legacy = gpx('Zürich – Üetliberg').replace('UTF-8', 'ISO-8859-1');
    const rec = recorder();
    await importFiles(
      [
        file('bom.gpx', Uint8Array.of(0xef, 0xbb, 0xbf, ...strToU8(gpx('Größe mit BOM')))),
        file('utf16le.gpx', utf16(gpx('UTF-16 LE ü'), 'le')),
        file('utf16be.gpx', utf16(gpx('UTF-16 BE ü'), 'be')),
        file('utf16-no-bom.gpx', utf16(gpx('UTF-16 no BOM'), 'le', false)),
        file('latin1.gpx', latin1(gpx('Zürich See').replace('UTF-8', 'ISO-8859-1'))),
        // Declared as Latin-1 but really UTF-8: the bytes win over the declaration.
        file('mislabelled.gpx', legacy),
        // Invalid UTF-8 and no declaration to go by: still imported, with a replacement character.
        file('broken.gpx', latin1('<gpx><trk><name>caf\xe9</name></trk></gpx>')),
      ],
      rec.sink,
    );
    expect(rec.skips).toEqual([]);
    expect(rec.names()).toEqual([
      'Größe mit BOM',
      'UTF-16 LE ü',
      'UTF-16 BE ü',
      'UTF-16 no BOM',
      'Zürich See',
      'Zürich – Üetliberg',
      'caf\ufffd',
    ]);
    for (const [textArg] of vi.mocked(parseGpx).mock.calls) {
      expect(textArg.startsWith('<')).toBe(true); // no byte-order mark left in front
    }
  });

  it('awaits a sink that returns promises, keeping everything in order', async () => {
    const events: string[] = [];
    let running = 0;
    let overlapped = false;
    const rec = recorder({
      async activity(parsed) {
        running += 1;
        if (running > 1) overlapped = true;
        events.push(`start ${parsed.name}`);
        // The first activities take longest, so any missing await would reorder the log.
        await new Promise((resolve) => setTimeout(resolve, parsed.name === 'one' ? 30 : 5));
        events.push(`end ${parsed.name}`);
        running -= 1;
      },
      progress(progress) {
        events.push(`progress ${progress.done}`);
      },
    });
    await importFiles(
      [
        file('double.gpx', gpx('one', 'two')),
        file('single.gpx', gpx('three')),
        file(
          'bundle.zip',
          zipSync({ 'a.gpx': strToU8(gpx('four')), 'b.gpx': strToU8(gpx('five')) }),
        ),
      ],
      rec.sink,
    );
    expect(overlapped).toBe(false);
    expect(events).toEqual([
      'progress 0',
      'start one',
      'end one',
      'start two',
      'end two',
      'progress 1',
      'start three',
      'end three',
      'progress 2',
      'progress 0',
      'start four',
      'end four',
      'progress 1',
      'start five',
      'end five',
      'progress 3',
    ]);
  });

  describe('cancellation', () => {
    it('stops quietly between files', async () => {
      const rec = recorder({ cancelled: () => rec.activities.length >= 2 });
      const files = ['a', 'b', 'c', 'd', 'e'].map((n) => file(`${n}.gpx`, gpx(n)));
      await expect(importFiles(files, rec.sink)).resolves.toBeUndefined();
      expect(rec.names()).toEqual(['a', 'b']);
      expect(rec.skips).toEqual([]);
      expect(rec.progress.map((p) => p.done)).toEqual([0, 1]);
      expect(parseGpx).toHaveBeenCalledTimes(2);
    });

    it('stops between the members of a ZIP and does not go on to the next file', async () => {
      const rec = recorder({ cancelled: () => rec.activities.length >= 3 });
      const members: Record<string, Uint8Array> = {};
      for (const n of ['m1', 'm2', 'm3', 'm4']) members[`${n}.gpx`] = strToU8(gpx(n));
      await importFiles(
        [
          file('first.gpx', gpx('first')),
          file('bundle.zip', zipSync(members)),
          file('last.gpx', gpx('last')),
        ],
        rec.sink,
      );
      expect(rec.names()).toEqual(['first', 'm1', 'm2']);
      expect(rec.log.at(-1)).toBe('activity m2');
      expect(rec.log.some((line) => line.includes('Import finished'))).toBe(false);
    });

    it('does nothing at all when already cancelled', async () => {
      const rec = recorder({ cancelled: () => true });
      await importFiles([file('a.gpx', gpx('a'))], rec.sink);
      expect(rec.log).toEqual([]);
    });
  });

  describe('archives', () => {
    it('hands an Apple Health export to its importer', async () => {
      const archive = zipSync({
        'apple_health_export/export.xml': strToU8('<HealthData/>'),
        'apple_health_export/workout-routes/route_2026-05-01.gpx': strToU8(gpx('route')),
        // Even with a Strava-looking file next to it, Apple Health is checked first.
        'activities.csv': strToU8('Activity ID'),
      });
      const rec = recorder();
      await importFiles([file('export.zip', archive)], rec.sink);
      expect(importAppleHealthExport).toHaveBeenCalledTimes(1);
      expect(vi.mocked(importAppleHealthExport).mock.calls[0]![1]).toBe(rec.sink);
      expect(importStravaExport).not.toHaveBeenCalled();
      expect(parseGpx).not.toHaveBeenCalled();
      expect(rec.activities).toEqual([
        { parsed: { name: 'apple (3 entries)', segments: [] }, source: 'apple-health' },
      ]);
      expect(rec.log).toEqual([
        'progress 0/1 Reading export.zip',
        'activity apple (3 entries)',
        'progress 1/1 Import finished',
      ]);
    });

    it('hands a Strava export to its importer', async () => {
      const archive = zipSync({
        'activities.csv': strToU8('Activity ID,Activity Date'),
        'activities/123.gpx': strToU8(gpx('123')),
      });
      const rec = recorder();
      await importFiles([file('export_12345.zip', archive)], rec.sink);
      expect(importStravaExport).toHaveBeenCalledTimes(1);
      expect(importAppleHealthExport).not.toHaveBeenCalled();
      expect(parseGpx).not.toHaveBeenCalled();
      expect(rec.activities.map((a) => a.source)).toEqual(['strava']);
    });

    it('reports a failing export importer against the archive and carries on', async () => {
      vi.mocked(importStravaExport).mockRejectedValueOnce(
        new Error('activities.csv has no header row'),
      );
      const archive = zipSync({ 'activities.csv': strToU8('') });
      const rec = recorder();
      await importFiles([file('export.zip', archive), file('after.gpx', gpx('after'))], rec.sink);
      expect(rec.skips).toEqual([
        { name: 'export.zip', reason: 'Could not be imported (activities.csv has no header row)' },
      ]);
      expect(rec.names()).toEqual(['after']);
    });

    it('imports gzipped members and passes over clutter, folders and nested archives', async () => {
      const archive = zipSync({
        'a/': new Uint8Array(0),
        'a/one.gpx.gz': gzipSync(strToU8(gpx('gz in zip'))),
        'a/two.tcx': strToU8(tcx('tcx in zip')),
        'a/.hidden.gpx': strToU8(gpx('hidden')),
        '.git/config.gpx': strToU8(gpx('in a hidden folder')),
        '__MACOSX/a/._one.gpx.gz': strToU8('fork'),
        'a/Thumbs.db': noise(100),
        'a/desktop.ini': strToU8('[.ShellClassInfo]'),
        'a/inner.zip': zipSync({ 'x.gpx': strToU8(gpx('nested')) }),
        'a/indoor.gpx': strToU8(gpx()), // a parser result without activities
        './relative.gpx': strToU8(gpx('dot slash')),
      });
      const rec = recorder();
      await importFiles([file('mix.zip', archive)], rec.sink);
      expect(rec.names()).toEqual(['gz in zip', 'tcx in zip', 'dot slash']);
      expect(rec.skips).toEqual([
        {
          name: 'mix.zip/a/inner.zip',
          reason: 'A ZIP inside another archive: unpack it and import the files inside',
        },
        {
          name: 'mix.zip/a/indoor.gpx',
          reason: 'No GPS track found (an indoor or manually entered activity?)',
        },
      ]);
      // Member progress counts only the five members that were actually looked at.
      expect(rec.progress.filter((p) => p.total === 5).map((p) => p.done)).toEqual([0, 1, 2, 3, 4]);
      expect(vi.mocked(parseGpx).mock.calls.map((c) => c[1])).toEqual([
        'a/one.gpx',
        'a/indoor.gpx',
        './relative.gpx',
      ]);
    });

    it('says so when a ZIP holds nothing to import', async () => {
      const rec = recorder();
      await importFiles(
        [
          file('empty.zip', zipSync({})),
          file(
            'only-clutter.zip',
            zipSync({ '__MACOSX/._x': strToU8('x'), 'dir/': new Uint8Array(0) }),
          ),
        ],
        rec.sink,
      );
      expect(rec.skips).toEqual([
        { name: 'empty.zip', reason: 'This ZIP archive contains no files' },
        { name: 'only-clutter.zip', reason: 'This ZIP archive contains no files' },
      ]);
    });

    describe('a folder called "routes" in a plain ZIP', () => {
      const PLANNED = (count: string): string =>
        `${count} in the folder "routes" left out: without recorded times, and in a Strava export ` +
        'that folder holds routes that were planned, not runs. To import them anyway, choose those ' +
        'files on their own';

      it('leaves what has no recorded times out when the archive holds anything else, and says so', async () => {
        // A Strava export whose activities.csv was taken out: no longer recognised as one.
        const rec = recorder();
        await importFiles(
          [
            file(
              'export_1.zip',
              zipSync({
                'activities/1.gpx': strToU8(gpx('ran this')),
                'routes/': new Uint8Array(0),
                'routes/Planned_loop.gpx': strToU8(gpx('only planned')),
                'routes/Another.gpx.gz': gzipSync(strToU8(gpx('planned too'))),
                'routes/.DS_Store': strToU8('finder data'),
                'media/photo.jpg': noise(2000),
              }),
            ),
          ],
          rec.sink,
        );
        expect(rec.names()).toEqual(['ran this']);
        expect(rec.skips).toEqual([
          { name: 'export_1.zip', reason: PLANNED('2 files') },
          { name: 'export_1.zip/media/photo.jpg', reason: 'Not a GPX, TCX or FIT file' },
        ]);
        // Progress counts every file that is read, that folder's first.
        expect(
          rec.progress.filter((p) => p.total === 4).map((p) => `${p.done} ${p.label}`),
        ).toEqual([
          '0 Reading routes/Planned_loop.gpx',
          '1 Reading routes/Another.gpx.gz',
          '2 Reading activities/1.gpx',
          '3 Reading media/photo.jpg',
        ]);
      });

      it('takes a recording for a run, whatever its folder is called', async () => {
        // Plenty of people keep their real runs in a folder of that name.
        const rec = recorder();
        await importFiles(
          [
            file(
              'My GPS.zip',
              zipSync({
                'My GPS/readme.txt': strToU8('my runs'),
                'My GPS/routes/2025-05-03.gpx': strToU8(gpx('recorded on the third')),
                'My GPS/routes/2025-05-04.gpx.gz': gzipSync(strToU8(gpx('recorded on the fourth'))),
                'My GPS/routes/idea.gpx': strToU8(gpx('drawn on a map')),
                // A date that is only a stand-in (the file's own, say) is no recording.
                'My GPS/routes/undated.gpx': strToU8(gpx('guessed date')),
                // One recording is enough: the file is taken as it would be on its own.
                'My GPS/ROUTES/both.gpx': strToU8(gpx('recorded lap', 'and its plan')),
                'My GPS/routes/notes.txt': strToU8('not a track at all'),
              }),
            ),
          ],
          rec.sink,
        );
        expect(rec.names()).toEqual([
          'recorded on the third',
          'recorded on the fourth',
          'recorded lap',
          'and its plan',
        ]);
        expect(rec.skips).toEqual([
          { name: 'My GPS.zip', reason: PLANNED('3 files') },
          { name: 'My GPS.zip/My GPS/readme.txt', reason: 'Not a GPX, TCX or FIT file' },
        ]);
      });

      it('says nothing when every file in that folder is a recording', async () => {
        const rec = recorder();
        await importFiles(
          [
            file(
              'runs.zip',
              zipSync({
                'routes/a.gpx': strToU8(gpx('recorded a')),
                'other/b.gpx': strToU8(gpx('b')),
              }),
            ),
          ],
          rec.sink,
        );
        expect(rec.names()).toEqual(['recorded a', 'b']);
        expect(rec.skips).toEqual([]);
      });

      it('goes by the folder at any depth and in any letter case, and by nothing else', async () => {
        const rec = recorder();
        await importFiles(
          [
            file(
              'mixed.zip',
              zipSync({
                'export_1/Routes/one.gpx': strToU8(gpx('planned one')),
                'export_1/ROUTES/deeper/two.gpx': strToU8(gpx('planned two')),
                'a/b/routes/three.gpx': strToU8(gpx('planned three')),
                // None of these is a folder called "routes".
                routes: strToU8(gpx('a file called routes')),
                'routes.gpx': strToU8(gpx('routes.gpx')),
                'my-routes/four.gpx': strToU8(gpx('my-routes')),
                'routes2/five.gpx': strToU8(gpx('routes2')),
                'workout-routes/six.gpx': strToU8(gpx('workout-routes')),
              }),
            ),
          ],
          rec.sink,
        );
        expect(rec.names()).toEqual([
          'a file called routes',
          'routes.gpx',
          'my-routes',
          'routes2',
          'workout-routes',
        ]);
        expect(rec.skips).toEqual([{ name: 'mixed.zip', reason: PLANNED('3 files') }]);
      });

      it('counts a single file as one', async () => {
        const rec = recorder();
        await importFiles(
          [
            file(
              'two.zip',
              zipSync({ 'run.gpx': strToU8(gpx('run')), 'routes/plan.gpx': strToU8(gpx('plan')) }),
            ),
          ],
          rec.sink,
        );
        expect(rec.names()).toEqual(['run']);
        expect(rec.skips).toEqual([{ name: 'two.zip', reason: PLANNED('1 file') }]);
      });

      it('imports the routes folder when the archive holds nothing else', async () => {
        // Someone who zips that folder on its own means the files in it.
        const rec = recorder();
        await importFiles(
          [
            file(
              'routes.zip',
              zipSync({
                'routes/': new Uint8Array(0),
                'routes/one.gpx': strToU8(gpx('one')),
                'routes/two.gpx': strToU8(gpx('two')),
                'routes/.DS_Store': strToU8('finder data'),
                '__MACOSX/routes/._one.gpx': strToU8('resource fork'),
              }),
            ),
            file('wrapped.zip', zipSync({ 'export/routes/three.gpx': strToU8(gpx('three')) })),
          ],
          rec.sink,
        );
        expect(rec.names()).toEqual(['one', 'two', 'three']);
        expect(rec.skips).toEqual([]);
      });

      it('hands it over as a note, not as a file that was skipped, to a report that keeps notes', async () => {
        const notes: ImportNote[] = [];
        const rec = recorder({ note: (note) => void notes.push(note) });
        await importFiles(
          [
            file(
              'export_1.zip',
              zipSync({
                'activities/1.gpx': strToU8(gpx('ran this')),
                'routes/plan.gpx': strToU8(gpx('plan')),
                'media/photo.jpg': noise(2000),
              }),
            ),
          ],
          rec.sink,
        );
        expect(notes).toEqual([{ name: 'export_1.zip', text: PLANNED('1 file') }]);
        expect(rec.skips).toEqual([
          { name: 'export_1.zip/media/photo.jpg', reason: 'Not a GPX, TCX or FIT file' },
        ]);
      });

      it('says so before anything about the other files, however many of those there are', async () => {
        // A report that keeps no notes apart keeps the first hundred lines only. An export with
        // its photos and its other tables has more files that cannot be used than that: said
        // last, the note about the routes would never be seen.
        const members: Record<string, Uint8Array> = {
          'activities/1.gpx': strToU8(gpx('ran this')),
          'routes/plan.gpx': strToU8(gpx('plan')),
        };
        for (let i = 0; i < 150; i++) members[`media/${i}.jpg`] = noise(200);
        const rec = recorder();
        await importFiles([file('export_1.zip', zipSync(members))], rec.sink);
        expect(rec.names()).toEqual(['ran this']);
        expect(rec.skips).toHaveLength(151);
        expect(rec.skips[0]).toEqual({ name: 'export_1.zip', reason: PLANNED('1 file') });
      });

      it('leaves a file in that folder out when it cannot be read at all', async () => {
        const rec = recorder();
        const archive = zipSync({
          'run.gpx': strToU8(gpx('run')),
          'routes/broken.gpx.gz': gzipSync(strToU8(gpx('recorded but damaged'))).slice(0, 40),
          'routes/huge.bin': noise(1_200_000),
        });
        await importFiles([file('odd.zip', archive)], rec.sink);
        expect(rec.names()).toEqual(['run']);
        expect(rec.skips).toEqual([{ name: 'odd.zip', reason: PLANNED('2 files') }]);
      });

      it('has said so already when the import is stopped, and reads no further', async () => {
        let cancelled = false;
        const rec = recorder({
          activity() {
            cancelled = true;
          },
          cancelled: () => cancelled,
        });
        await importFiles(
          [
            file(
              'stopped.zip',
              zipSync({
                'a.gpx': strToU8(gpx('a')),
                'b.gpx': strToU8(gpx('b')),
                'routes/plan.gpx': strToU8(gpx('plan')),
              }),
            ),
            file(
              'never-opened.zip',
              zipSync({ 'c.gpx': strToU8(gpx('c')), 'routes/plan.gpx': strToU8(gpx('plan')) }),
            ),
          ],
          rec.sink,
        );
        expect(rec.skips).toEqual([{ name: 'stopped.zip', reason: PLANNED('1 file') }]);
        expect(vi.mocked(parseGpx).mock.calls.map((c) => c[1])).toEqual([
          'routes/plan.gpx',
          'a.gpx',
        ]);
      });

      it('stops in the middle of that folder too, and then says nothing about it', async () => {
        let cancelled = false;
        const taken: (string | undefined)[] = [];
        const rec = recorder({
          activity(parsed) {
            taken.push(parsed.name);
            cancelled = true;
          },
          cancelled: () => cancelled,
        });
        await importFiles(
          [
            file(
              'stopped.zip',
              zipSync({
                'a.gpx': strToU8(gpx('a')),
                'routes/1.gpx': strToU8(gpx('recorded one')),
                'routes/2.gpx': strToU8(gpx('plan')),
              }),
            ),
          ],
          rec.sink,
        );
        expect(taken).toEqual(['recorded one']);
        expect(rec.skips).toEqual([]);
      });
    });

    it("reports a damaged ZIP with the reader's own explanation and carries on", async () => {
      const archive = zipSync({ 'a.gpx': strToU8(gpx('a')), 'b.gpx': strToU8(gpx('b')) });
      const rec = recorder();
      await importFiles(
        [file('half.zip', archive.slice(0, archive.length - 30)), file('after.gpx', gpx('after'))],
        rec.sink,
      );
      expect(rec.skips).toEqual([
        {
          name: 'half.zip',
          reason: 'Not a ZIP archive, or the file is incomplete (the index at its end is missing)',
        },
      ]);
      expect(rec.names()).toEqual(['after']);
    });

    it('skips an unreadable member without giving up on the others', async () => {
      const archive = zipSync({
        'a.gpx': strToU8(gpx('a')),
        'locked.gpx': strToU8(gpx('locked')),
        'c.gpx': strToU8(gpx('c')),
      });
      // Flip the "encrypted" bit of the second member in the central directory.
      const view = new DataView(archive.buffer);
      let record = view.getUint32(archive.length - 6, true);
      record +=
        46 +
        view.getUint16(record + 28, true) +
        view.getUint16(record + 30, true) +
        view.getUint16(record + 32, true);
      view.setUint16(record + 8, view.getUint16(record + 8, true) | 1, true);

      const rec = recorder();
      await importFiles([file('some.zip', archive)], rec.sink);
      expect(rec.names()).toEqual(['a', 'c']);
      expect(rec.skips).toEqual([
        {
          name: 'some.zip/locked.gpx',
          reason: '"locked.gpx" is password-protected and cannot be read',
        },
      ]);
    });

    it('identifies big members from their first bytes instead of unpacking them', async () => {
      const video = noise(3 * 1024 * 1024);
      const archive = zipSync({
        'clip.mp4': [video, { level: 0 }],
        'big.gpx': [strToU8(gpx('big one') + ' '.repeat(2 * 1024 * 1024)), { level: 6 }],
      });
      const blob = new CountingBlob([archive]);
      const rec = recorder();
      await importFiles([{ name: 'trip.zip', blob }], rec.sink);
      expect(rec.skips).toEqual([
        { name: 'trip.zip/clip.mp4', reason: 'Not a GPX, TCX or FIT file' },
      ]);
      expect(rec.names()).toEqual(['big one']);
      // The 3 MB video was not read: only its first slice was.
      expect(blob.bytesRequested).toBeLessThan(1024 * 1024);
    });

    it('refuses activity members beyond the size limit without unpacking them', async () => {
      const archive = zipSync({ 'huge.gpx': strToU8(gpx('huge')) });
      // Make the directory claim 300 MB for the (single) member.
      const view = new DataView(archive.buffer);
      view.setUint32(view.getUint32(archive.length - 6, true) + 24, 300 * 1024 * 1024, true);
      const rec = recorder();
      await importFiles([file('huge.zip', archive)], rec.sink);
      expect(rec.skips).toEqual([
        { name: 'huge.zip/huge.gpx', reason: 'Too large to import (300 MB; the limit is 256 MB)' },
      ]);
      expect(parseGpx).not.toHaveBeenCalled();
    });
  });

  describe('files that cannot be used', () => {
    it('gives specific reasons', async () => {
      const rec = recorder();
      await importFiles(
        [
          file('page.gpx', '<!DOCTYPE html>\n<html><head><title>Log in</title></head></html>'),
          file(
            'route.kml',
            '<?xml version="1.0"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>',
          ),
          file('activities.csv', 'Activity ID,Activity Date,Activity Name\n1,"May 1, 2026",Run\n'),
          file('indoor.gpx', gpx()),
          file('treadmill.fit', fit(0)),
          file(
            'junk.gz',
            Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0xff, 0xff, 0xff, 0xff, 0xff),
          ),
          file('twice.gpx.gz.gz', gzipSync(gzipSync(strToU8(gpx('twice'))))),
          file('notes.txt.gz', gzipSync(strToU8('just some notes'))),
          file('spaces.txt', '   \n\t  '),
        ],
        rec.sink,
      );
      expect(rec.activities).toEqual([]);
      expect(rec.skips).toEqual([
        {
          name: 'page.gpx',
          reason: 'This is a web page, not an activity file (the download may have failed)',
        },
        { name: 'route.kml', reason: 'KML is not supported: export the route as GPX instead' },
        { name: 'activities.csv', reason: 'Not a GPX, TCX or FIT file' },
        {
          name: 'indoor.gpx',
          reason: 'No GPS track found (an indoor or manually entered activity?)',
        },
        {
          name: 'treadmill.fit',
          reason: 'No GPS track found (an indoor or manually entered activity?)',
        },
        { name: 'junk.gz', reason: 'Could not be unpacked (the .gz file is damaged or empty)' },
        {
          name: 'twice.gpx.gz.gz',
          reason: 'Compressed twice: unpack it and import the file inside',
        },
        { name: 'notes.txt.gz', reason: 'Not a GPX, TCX or FIT file' },
        { name: 'spaces.txt', reason: 'Not a GPX, TCX or FIT file' },
      ]);
    });

    it('does not read a plain file over 512 MB', async () => {
      const head = strToU8(gpx('enormous'));
      const arrayBuffer = vi.fn(async () => {
        throw new Error('the whole file must not be read');
      });
      const slice = vi.fn((start = 0, end = head.length) => new Blob([head.slice(start, end)]));
      const blob = { size: 700 * 1024 * 1024, type: '', slice, arrayBuffer } as unknown as Blob;
      const rec = recorder();
      await importFiles(
        [{ name: 'enormous.gpx', blob }, file('after.gpx', gpx('after'))],
        rec.sink,
      );
      expect(rec.skips).toEqual([
        { name: 'enormous.gpx', reason: 'Too large to import (700 MB; the limit is 512 MB)' },
      ]);
      expect(arrayBuffer).not.toHaveBeenCalled();
      expect(slice).toHaveBeenCalledTimes(1);
      expect(rec.names()).toEqual(['after']);
    });

    it('turns a file that cannot be read at all into a skip', async () => {
      const blob = {
        size: 1000,
        type: '',
        slice: () => {
          throw new DOMException('The file could not be read', 'NotReadableError');
        },
      } as unknown as Blob;
      const rec = recorder();
      await importFiles([{ name: 'gone.gpx', blob }, file('after.gpx', gpx('after'))], rec.sink);
      expect(rec.skips).toEqual([
        { name: 'gone.gpx', reason: 'Could not be imported (The file could not be read)' },
      ]);
      expect(rec.names()).toEqual(['after']);
    });

    it('turns a throwing parser or a failing sink into a skip of that file only', async () => {
      vi.mocked(parseGpx).mockImplementationOnce(() => {
        throw new Error('parser bug');
      });
      let calls = 0;
      const rec = recorder();
      const original = rec.sink.activity;
      rec.sink.activity = (parsed, source) => {
        calls += 1;
        if (parsed.name === 'unstorable') throw new Error('database is full');
        return original(parsed, source);
      };
      await importFiles(
        [
          file('a.gpx', gpx('a')),
          file('b.gpx', gpx('unstorable', 'never reached')),
          file('c.gpx', gpx('c')),
        ],
        rec.sink,
      );
      expect(rec.skips).toEqual([
        { name: 'a.gpx', reason: 'Could not be imported (parser bug)' },
        { name: 'b.gpx', reason: 'Could not be imported (database is full)' },
      ]);
      expect(rec.names()).toEqual(['c']);
      expect(calls).toBe(2);
    });
  });

  it('accepts an empty batch', async () => {
    const rec = recorder();
    await importFiles([], rec.sink);
    expect(rec.log).toEqual([]);
  });

  it('imports a file larger than the sniffing window whole', async () => {
    const long = gpx('long one').replace('</gpx>', `<!-- ${'x'.repeat(100_000)} --></gpx>`);
    const rec = recorder();
    await importFiles([file('long.gpx', long), file('long.fit', fit(5000))], rec.sink);
    expect(rec.names()).toEqual(['long one', undefined]);
    expect(vi.mocked(parseGpx).mock.calls[0]![0]).toHaveLength(long.trimStart().length);
    expect(rec.activities[1]!.parsed.segments[0]!.lat).toHaveLength(5000);
  });
});

describe('sniffFormat', () => {
  it('recognises each format from its first bytes', () => {
    expect(sniffFormat(zipSync({ a: strToU8('a') }))).toBe('zip');
    expect(sniffFormat(zipSync({}))).toBe('zip'); // "PK\x05\x06": an archive with no members
    expect(sniffFormat(Uint8Array.of(0x50, 0x4b, 7, 8, 0x50, 0x4b, 3, 4))).toBe('zip');
    expect(sniffFormat(gzipSync(strToU8('x')))).toBe('gzip');
    expect(sniffFormat(fit())).toBe('fit');
    expect(sniffFormat(strToU8(gpx('a')))).toBe('gpx');
    expect(sniffFormat(strToU8(tcx('a')))).toBe('tcx');
    expect(sniffFormat(strToU8('\n\n   <gpx>'))).toBe('gpx');
    expect(sniffFormat(utf16(gpx('a'), 'be'))).toBe('gpx');
    expect(sniffFormat(utf16(tcx('a'), 'le'))).toBe('tcx');
  });

  it('accepts namespace prefixes, comments and odd capitalisation before the root', () => {
    expect(
      sniffFormat(strToU8('<?xml version="1.0"?><!-- made by hand --><ns0:gpx xmlns:ns0="x">')),
    ).toBe('gpx');
    expect(sniffFormat(strToU8('<tcx:TrainingCenterDatabase xmlns:tcx="x">'))).toBe('tcx');
    expect(sniffFormat(strToU8('<GPX version="1.0">'))).toBe('gpx');
    expect(sniffFormat(strToU8('<gpx/>'))).toBe('gpx');
  });

  it('goes by the outer element when one format mentions the other', () => {
    const gpxWithTcxInside = '<gpx><extensions><TrainingCenterDatabase/></extensions></gpx>';
    const tcxWithGpxInside =
      '<TrainingCenterDatabase><Notes><gpx></gpx></Notes></TrainingCenterDatabase>';
    expect(sniffFormat(strToU8(gpxWithTcxInside))).toBe('gpx');
    expect(sniffFormat(strToU8(tcxWithGpxInside))).toBe('tcx');
    // A namespace URL that merely contains the word is not a root element.
    expect(
      sniffFormat(
        strToU8('<x xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">'),
      ),
    ).toBe('unknown');
  });

  it('answers "unknown" for everything else, including nothing', () => {
    expect(sniffFormat(new Uint8Array(0))).toBe('unknown');
    expect(sniffFormat(Uint8Array.of(0x50))).toBe('unknown');
    expect(sniffFormat(strToU8('PK is not always a zip'))).toBe('unknown');
    expect(sniffFormat(strToU8('<gpxdata>'))).toBe('unknown');
    expect(sniffFormat(strToU8('lat,lon\n48.1,11.5\n'))).toBe('unknown');
    expect(sniffFormat(noise(5000))).toBe('unknown');
    expect(describeUnsupported(new Uint8Array(0))).toBe('The file is empty');
  });
});

describe('decodeText', () => {
  it('strips byte-order marks', () => {
    expect(decodeText(Uint8Array.of(0xef, 0xbb, 0xbf, 0x3c, 0x61, 0x3e))).toBe('<a>');
    expect(decodeText(utf16('<a>é</a>', 'le'))).toBe('<a>é</a>');
    expect(decodeText(utf16('<a>é</a>', 'be'))).toBe('<a>é</a>');
    expect(decodeText(new Uint8Array(0))).toBe('');
  });

  it('ignores a dangling last byte in UTF-16', () => {
    expect(decodeText(Uint8Array.of(...utf16('<a>', 'be'), 0x00))).toBe('<a>');
  });

  it('uses the declared encoding only when the bytes are not UTF-8', () => {
    const declared = '<?xml version="1.0" encoding="windows-1252"?><n>€ né</n>';
    expect(decodeText(Uint8Array.of(...latin1(declared.replace('€', '\x80'))))).toBe(declared);
    expect(decodeText(strToU8(declared))).toBe(declared);
    // A declared UTF-16 without the bytes to match is not believed.
    const liar = '<?xml version="1.0" encoding="UTF-16"?><n>caf\xe9</n>';
    expect(decodeText(latin1(liar))).toBe(liar.replace('\xe9', '\ufffd'));
    // An encoding nobody knows falls back to lenient UTF-8.
    const unknown = '<?xml version="1.0" encoding="x-klingon"?><n>caf\xe9</n>';
    expect(decodeText(latin1(unknown))).toBe(unknown.replace('\xe9', '\ufffd'));
  });
});

describe('gunzip', () => {
  const original = strToU8(gpx('gz').repeat(3000)); // ~500 kB, so several pieces are fed in

  const unpack = (bytes: Uint8Array, max?: number): Uint8Array => {
    const result = gunzip(bytes, max);
    if (!result.ok) throw new Error(`unexpected failure: ${result.reason}`);
    return result.bytes;
  };

  it('unpacks data larger than one feeding step', () => {
    const packed = gzipSync(noise(400_000)); // incompressible: the input itself spans many steps
    expect(packed.length).toBeGreaterThan(300_000);
    expect(Buffer.compare(unpack(packed), noise(400_000))).toBe(0);
    expect(Buffer.compare(unpack(gzipSync(original)), original)).toBe(0);
  });

  it('unpacks concatenated gzip streams as one', () => {
    const a = strToU8('first half, ');
    const b = strToU8('second half');
    const joined = Uint8Array.of(...gzipSync(a), ...gzipSync(b));
    expect(new TextDecoder().decode(unpack(joined))).toBe('first half, second half');
  });

  it('ignores junk after the compressed data', () => {
    const padded = Uint8Array.of(...gzipSync(strToU8('payload')), ...new Uint8Array(512));
    expect(new TextDecoder().decode(unpack(padded))).toBe('payload');
  });

  it('salvages the readable part of a file that was cut short', () => {
    // Text that deflates well but not absurdly, like real XML.
    const words = Array.from(noise(30_000), (b) => b.toString(16)).join(' ');
    const packed = gzipSync(strToU8(words));
    // Small enough to be fed to the inflater in one piece, like most real .gpx.gz files: the
    // case in which a strict reader would discard everything.
    expect(packed.length).toBeLessThan(64 * 1024);
    const partial = unpack(packed.slice(0, Math.floor(packed.length * 0.75)));
    expect(partial.length).toBeGreaterThan(words.length * 0.7);
    expect(partial.length).toBeLessThan(words.length * 0.8);
    expect(new TextDecoder().decode(partial)).toBe(words.slice(0, partial.length));

    // The same for a file spanning many pieces.
    const large = gzipSync(original);
    const largePartial = unpack(large.slice(0, Math.floor(large.length / 2)));
    expect(largePartial.length).toBeGreaterThan(original.length * 0.4);
    expect(Buffer.compare(largePartial, original.subarray(0, largePartial.length))).toBe(0);

    // Through the whole pipeline: the parser gets the text up to the cut.
    const filler = Array.from(noise(20_000), (b) => b.toString(16)).join('');
    const twoTracks = gpx('survives', 'is lost').replace(
      '</trk><trk>',
      `</trk><!-- ${filler} --><trk>`,
    );
    const packedGpx = gzipSync(strToU8(twoTracks));
    expect(packedGpx.length).toBeLessThan(64 * 1024);
    const result = parseActivityBytes(
      packedGpx.slice(0, Math.floor(packedGpx.length / 2)),
      'cut.gpx.gz',
    );
    expect(result.activities.map((a) => a.name)).toEqual(['survives']);
    expect(vi.mocked(parseGpx).mock.calls[0]![1]).toBe('cut.gpx');
    expect(parseActivityBytes(packedGpx).activities.map((a) => a.name)).toEqual([
      'survives',
      'is lost',
    ]);
  });

  it('gives up with a reason when nothing can be unpacked', () => {
    expect(gunzip(Uint8Array.of(0x1f, 0x8b))).toEqual({
      ok: false,
      reason: 'Could not be unpacked (the .gz file is damaged or empty)',
    });
    expect(gunzip(Uint8Array.of(0x1f, 0x8b, 9, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3)).ok).toBe(false); // unknown method
    expect(gunzip(gzipSync(new Uint8Array(0))).ok).toBe(false); // an empty file, gzipped
  });

  it('stops at the size limit', () => {
    const bomb = gzipSync(new Uint8Array(5_000_000));
    expect(bomb.length).toBeLessThan(10_000);
    expect(gunzip(bomb, 1024 * 1024)).toEqual({
      ok: false,
      reason: 'Too large to import (over 1 MB once unpacked)',
      tooLarge: true,
    });
    expect(unpack(bomb, 5_000_000)).toHaveLength(5_000_000);
  });
});
