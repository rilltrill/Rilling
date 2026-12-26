import { gzipSync, strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { ParsedActivity, SourceKind } from '../../types';
import { importFiles } from '../import';
import { MAX_UNPACKED_BYTES, gunzip, parseActivityBytes } from '../sniff';
import type { ImportFile, ImportSink, ImportSkip } from '../types';

// A file that unpacks to more than the limit is not read, and the report has to say so whichever
// way the file came in: on its own, in a plain ZIP, or in a Strava export. Nothing is mocked here
// but the limit itself: half a gigabyte of data per test is more than a test machine should be
// asked for, so every file is unpacked up to one megabyte instead.

const TEST_LIMIT = 1024 * 1024;
const TOO_LARGE = 'Too large to import (over 1 MB once unpacked)';

vi.mock('../sniff', async () => {
  const real = await vi.importActual<typeof import('../sniff')>('../sniff');
  return {
    ...real,
    parseActivityBytes: (bytes: Uint8Array, fileName?: string, limit?: number) =>
      real.parseActivityBytes(bytes, fileName, limit ?? 1024 * 1024),
  };
});

function gpx(name: string, points = 4): string {
  let track = '';
  for (let i = 0; i < points; i++) {
    track += `<trkpt lat="${(48.1 + i * 0.0001).toFixed(4)}" lon="11.5"><time>${new Date(Date.UTC(2025, 0, 5, 7, 0, i)).toISOString()}</time></trkpt>`;
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="test">' +
    `<trk><name>${name}</name><trkseg>${track}</trkseg></trk></gpx>\n`
  );
}

/**
 * A gzipped GPX recording of three megabytes: an honest beginning, then points without end. It
 * packs down to a few kilobytes, and by its first bytes it is a recording like any other.
 */
function oversized(): Uint8Array {
  const point = '<trkpt lat="48.1000" lon="11.5000"><time>2025-01-05T07:00:00Z</time></trkpt>';
  const text =
    '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="test"><trk><trkseg>' +
    point.repeat(Math.ceil((3 * TEST_LIMIT) / point.length));
  const packed = gzipSync(strToU8(text));
  expect(packed.length).toBeLessThan(64 * 1024);
  return packed;
}

function file(name: string, content: string | Uint8Array): ImportFile {
  const bytes = typeof content === 'string' ? strToU8(content) : content;
  return { name, blob: new Blob([bytes.slice()]) };
}

interface Recorder {
  sink: ImportSink;
  activities: { parsed: ParsedActivity; source: SourceKind }[];
  skips: ImportSkip[];
}

function recorder(): Recorder {
  const rec: Recorder = {
    activities: [],
    skips: [],
    sink: {
      activity: (parsed, source) => void rec.activities.push({ parsed, source }),
      skip: (skip) => void rec.skips.push(skip),
      progress: () => undefined,
    },
  };
  return rec;
}

async function imported(...files: ImportFile[]): Promise<Recorder> {
  const rec = recorder();
  await importFiles(files, rec.sink);
  return rec;
}

/** Name and number of points of everything that was handed on, in order. */
function handedOn(rec: Recorder): [string | undefined, number][] {
  return rec.activities.map(({ parsed }) => [
    parsed.name,
    parsed.segments.reduce((n, segment) => n + segment.lat.length, 0),
  ]);
}

describe('the limit on what one file may unpack to', () => {
  it('is 512 MB, and a file beyond it is marked as not read rather than as unreadable', () => {
    expect(MAX_UNPACKED_BYTES).toBe(512 * 1024 * 1024);
    const bomb = oversized();
    expect(gunzip(bomb, TEST_LIMIT)).toEqual({ ok: false, reason: TOO_LARGE, tooLarge: true });
    // The real function, with the limit passed in.
    expect(parseActivityBytes(bomb, 'long.gpx.gz', TEST_LIMIT)).toEqual({
      activities: [],
      reason: TOO_LARGE,
      tooLarge: true,
    });
    // Other reasons for having no activities do not carry the mark.
    expect(parseActivityBytes(strToU8('not a recording'), 'x.gpx', TEST_LIMIT)).toEqual({
      activities: [],
      reason: 'Not a GPX, TCX or FIT file',
    });
    expect(parseActivityBytes(gzipSync(new Uint8Array(0)), 'x.gpx.gz', TEST_LIMIT)).toEqual({
      activities: [],
      reason: 'Could not be unpacked (the .gz file is damaged or empty)',
    });
    // Just under the limit is read.
    const fits = parseActivityBytes(gzipSync(strToU8(gpx('fits', 5000))), 'fits.gpx.gz');
    expect(fits.activities).toHaveLength(1);
    expect(fits).not.toHaveProperty('tooLarge');
  });

  it('is reported for a file chosen on its own, and the files next to it are imported', async () => {
    const rec = await imported(
      file('before.gpx', gpx('before')),
      file('all-day.gpx.gz', oversized()),
      file('after.gpx.gz', gzipSync(strToU8(gpx('after')))),
    );
    expect(rec.skips).toEqual([{ name: 'all-day.gpx.gz', reason: TOO_LARGE }]);
    expect(handedOn(rec)).toEqual([
      ['before', 4],
      ['after', 4],
    ]);
  });

  it('is reported for a member of a plain ZIP', async () => {
    const rec = await imported(
      file(
        'runs.zip',
        zipSync({
          'a.gpx': strToU8(gpx('a')),
          'packed/all-day.gpx.gz': oversized(),
          'b.gpx': strToU8(gpx('b')),
        }),
      ),
    );
    expect(rec.skips).toEqual([{ name: 'runs.zip/packed/all-day.gpx.gz', reason: TOO_LARGE }]);
    expect(handedOn(rec)).toEqual([
      ['a', 4],
      ['b', 4],
    ]);
  });

  it('is reported for a recording of a Strava export, not counted as a run without a route', async () => {
    const header = 'Activity ID,Activity Date,Activity Name,Activity Type,Filename';
    const csv = [
      header,
      '1,"Jan 5, 2025, 7:00:00 AM",Morning,Run,activities/1.gpx',
      '2,"Jan 6, 2025, 7:00:00 AM",All day,Run,activities/2.gpx.gz',
      '3,"Jan 7, 2025, 7:00:00 AM",Treadmill,Run,',
      '4,"Jan 8, 2025, 7:00:00 AM",Evening,Run,activities/4.gpx.gz',
    ].join('\n');
    const rec = await imported(
      file(
        'export_1.zip',
        zipSync({
          'activities.csv': strToU8(csv),
          'activities/1.gpx': strToU8(gpx('one')),
          'activities/2.gpx.gz': oversized(),
          'activities/4.gpx.gz': gzipSync(strToU8(gpx('four'))),
          // In no row of the table: read as a loose file, and reported in the same words.
          'activities/9.gpx.gz': oversized(),
        }),
      ),
    );
    expect(rec.skips).toEqual([
      { name: 'All day', reason: `activities/2.gpx.gz: ${TOO_LARGE}` },
      { name: 'activities/9.gpx.gz', reason: TOO_LARGE },
    ]);
    // Only the treadmill run arrives without a route (which is how those get counted).
    expect(handedOn(rec)).toEqual([
      ['Morning', 4],
      ['Treadmill', 0],
      ['Evening', 4],
    ]);
    expect(rec.activities.every((a) => a.source === 'strava')).toBe(true);
  });
});
