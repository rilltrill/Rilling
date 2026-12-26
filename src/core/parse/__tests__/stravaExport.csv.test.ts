import { describe, expect, it, vi } from 'vitest';
import { growth, proportional } from '../../__tests__/cost';
import { parseActivityDate, parseCsv } from '../stravaExport';

// Tables of megabytes are parsed here: on a busy machine a test may take many times longer than
// usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

describe('parseCsv', () => {
  it('splits plain records and fields', () => {
    expect(parseCsv('a,b,c\n1,2,3\n')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ]);
  });

  it('accepts Windows, Unix and old Mac line breaks, also mixed', () => {
    expect(parseCsv('a,b\r\nc,d\ne,f\rg,h\r\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'f'],
      ['g', 'h'],
    ]);
  });

  it('does not need a line break after the last record', () => {
    expect(parseCsv('a,b\nc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('only')).toEqual([['only']]);
    expect(parseCsv('a,"b"')).toEqual([['a', 'b']]);
  });

  it('keeps empty fields, at the start, in the middle and at the end', () => {
    expect(parseCsv(',a,,b,\n,,\n')).toEqual([
      ['', 'a', '', 'b', ''],
      ['', '', ''],
    ]);
    expect(parseCsv('a,')).toEqual([['a', '']]);
    expect(parseCsv('a,""\n"",b\n')).toEqual([
      ['a', ''],
      ['', 'b'],
    ]);
  });

  it('reads commas, line breaks and doubled quotes inside quoted fields', () => {
    expect(parseCsv('1,"Hello, world",x\n')).toEqual([['1', 'Hello, world', 'x']]);
    expect(parseCsv('1,"two\nlines\r\nor three",x\n2,y,z\n')).toEqual([
      ['1', 'two\nlines\r\nor three', 'x'],
      ['2', 'y', 'z'],
    ]);
    expect(parseCsv('"say ""hi"""\n')).toEqual([['say "hi"']]);
    expect(parseCsv('""""\n')).toEqual([['"']]);
    expect(parseCsv('"""",""""""\n')).toEqual([['"', '""']]);
    expect(parseCsv('"a""b""c","",""""\n')).toEqual([['a"b"c', '', '"']]);
    expect(parseCsv('"1,2","3\n4","5""6"')).toEqual([['1,2', '3\n4', '5"6']]);
  });

  it('keeps spaces, which are part of a field', () => {
    expect(parseCsv(' a , b\n" c "\n')).toEqual([[' a ', ' b'], [' c ']]);
  });

  it('skips a byte-order mark and lines with nothing on them', () => {
    expect(parseCsv('﻿id,name\n1,x\n')).toEqual([
      ['id', 'name'],
      ['1', 'x'],
    ]);
    expect(parseCsv('﻿"id",name\n')).toEqual([['id', 'name']]);
    expect(parseCsv('\n\r\n\na,b\n\n\nc,d\n\n\r\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    // A line of commas is a record of empty fields, not nothing.
    expect(parseCsv('a\n,\nb\n')).toEqual([['a'], ['', ''], ['b']]);
  });

  it('returns nothing for nothing', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('﻿')).toEqual([]);
    expect(parseCsv('\n')).toEqual([]);
    expect(parseCsv('\r\n\r\n')).toEqual([]);
    expect(parseCsv(undefined as unknown as string)).toEqual([]);
  });

  it('lets records have different numbers of fields', () => {
    expect(parseCsv('a,b,c\n1\n1,2,3,4,5\n')).toEqual([
      ['a', 'b', 'c'],
      ['1'],
      ['1', '2', '3', '4', '5'],
    ]);
  });

  it('treats a quote in the middle of an unquoted field as an ordinary character', () => {
    expect(parseCsv('5" of snow,6\' of mud\n')).toEqual([['5" of snow', "6' of mud"]]);
    expect(parseCsv('a"b"c,d\n')).toEqual([['a"b"c', 'd']]);
  });

  it('keeps text that follows a closing quote', () => {
    expect(parseCsv('"abc"def,g\n')).toEqual([['abcdef', 'g']]);
    expect(parseCsv('"a" ,b\n')).toEqual([['a ', 'b']]);
  });

  it('reads a quoted field that is never closed to the end of the text', () => {
    expect(parseCsv('a,"never closed\nb,c\n')).toEqual([['a', 'never closed\nb,c\n']]);
    expect(parseCsv('"')).toEqual([]);
    expect(parseCsv('x,"')).toEqual([['x', '']]);
    expect(parseCsv('"a""')).toEqual([['a"']]);
  });

  it('copes with text that is not CSV at all', () => {
    expect(parseCsv('\u0000\u0001\u0002')).toEqual([['\u0000\u0001\u0002']]);
    expect(parseCsv('<html>\n<body>hello, world</body>\n</html>')).toEqual([
      ['<html>'],
      ['<body>hello', ' world</body>'],
      ['</html>'],
    ]);
    expect(parseCsv('"'.repeat(7))).toEqual([['"""']]);
    expect(parseCsv(',')).toEqual([['', '']]);
  });

  it('keeps characters outside the basic plane and other scripts intact', () => {
    expect(parseCsv('Größe,"Été, déjà",跑步,😀🏃\n')).toEqual([
      ['Größe', 'Été, déjà', '跑步', '😀🏃'],
    ]);
  });

  it('parses 5 MB, at a cost in proportion to its length', async () => {
    // Roughly what a row of a real export looks like: numbers, a title, a free-text description.
    const row = (i: number) =>
      `${10_000_000_000 + i},"Jan 5, 2025, 6:30:00 PM",Morning Run ${i},Run,` +
      `"Felt good, mostly.\nSecond line with ""quotes"" and, commas, everywhere.",` +
      `3600,10.02,,,false,,,activities/${i}.fit.gz,,,3600.0,3500.0,10021.5\r\n`;
    /** A table of at least `bytes`, and how many activities it lists. */
    const table = (bytes: number): { text: string; count: number } => {
      const head = 'Activity ID,Activity Date,Activity Name,Activity Type,Activity Description\r\n';
      let count = 0;
      const parts: string[] = [];
      let size = head.length;
      while (size < bytes) {
        const line = row(count);
        parts.push(line);
        size += line.length;
        count += 1;
      }
      return { text: head + parts.join(''), count };
    };
    const SIZE = 5 * 1024 * 1024;
    const { text, count } = table(SIZE);

    const rows = parseCsv(text);

    expect(rows).toHaveLength(count + 1);
    expect(rows[count]).toEqual([
      String(10_000_000_000 + count - 1),
      'Jan 5, 2025, 6:30:00 PM',
      `Morning Run ${count - 1}`,
      'Run',
      'Felt good, mostly.\nSecond line with "quotes" and, commas, everywhere.',
      '3600',
      '10.02',
      '',
      '',
      'false',
      '',
      '',
      `activities/${count - 1}.fit.gz`,
      '',
      '',
      '3600.0',
      '3500.0',
      '10021.5',
    ]);
    // It takes some tens of milliseconds, and 64 times the table takes about 64 times as long:
    // a parser that looked back over what it has read, once per row, would take 64 x 64 times.
    const cost = await growth(
      [SIZE / 64, SIZE],
      (bytes) => (bytes === SIZE ? text : table(bytes).text),
      parseCsv,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  });

  it('stays quick on input built to make a careless parser crawl', async () => {
    // Each case at `n` units, with what the parser must make of it.
    const N = 1_024_000;
    const cases: [
      what: string,
      build: (n: number) => string,
      check: (rows: string[][], n: number) => void,
    ][] = [
      [
        'one field of doubled quotes',
        (n) => `"${'""'.repeat(n)}"`,
        (rows, n) => expect(rows[0]?.[0]).toHaveLength(n),
      ],
      [
        'one enormous quoted field',
        (n) => `id,"${'line, with comma\n'.repeat(n / 5)}",end\n`,
        (rows) => expect(rows).toHaveLength(1),
      ],
      [
        'a quote that is never closed, after many rows',
        (n) => `${'a,b,c\n'.repeat(n / 4)}"${'x,y\n'.repeat(n / 4)}`,
        (rows, n) => expect(rows).toHaveLength(n / 4 + 1),
      ],
      [
        'nothing but commas',
        (n) => ','.repeat(2 * n),
        (rows, n) => expect(rows[0]).toHaveLength(2 * n + 1),
      ],
      ['nothing but line breaks', (n) => '\r\n'.repeat(n), (rows) => expect(rows).toHaveLength(0)],
      [
        'nothing but quotes',
        (n) => '"'.repeat(2 * n + 1),
        (rows, n) => expect(rows[0]?.[0]).toHaveLength(n),
      ],
    ];
    for (const [what, build, check] of cases) {
      const text = build(N);
      check(parseCsv(text), N);
      // "Quick" means that the work grows as the input does: 64 times the input, about 64 times
      // the work. Crawling means going over the input again for every quote or comma in it,
      // which costs 64 x 64 times as much.
      const cost = await growth([N / 64, N], (n) => (n === N ? text : build(n)), parseCsv, 2);
      expect(cost.ratio, what).toBeLessThan(proportional(64));
    }
  });
});

describe('parseActivityDate', () => {
  const iso = (text: string) => {
    const millis = parseActivityDate(text);
    return millis === undefined ? undefined : new Date(millis).toISOString();
  };

  it('reads the form of an English export as UTC', () => {
    expect(parseActivityDate('Jan 5, 2025, 6:30:00 PM')).toBe(Date.UTC(2025, 0, 5, 18, 30, 0));
    expect(iso('Aug 1, 2020, 12:02:05 AM')).toBe('2020-08-01T00:02:05.000Z');
  });

  it.each([
    ['Jan 31, 2024, 1:02:03 AM', '2024-01-31T01:02:03.000Z'],
    ['Feb 29, 2024, 1:02:03 AM', '2024-02-29T01:02:03.000Z'],
    ['Mar 31, 2024, 1:02:03 AM', '2024-03-31T01:02:03.000Z'],
    ['Apr 30, 2024, 1:02:03 AM', '2024-04-30T01:02:03.000Z'],
    ['May 31, 2024, 1:02:03 AM', '2024-05-31T01:02:03.000Z'],
    ['Jun 30, 2024, 1:02:03 AM', '2024-06-30T01:02:03.000Z'],
    ['Jul 31, 2024, 1:02:03 AM', '2024-07-31T01:02:03.000Z'],
    ['Aug 31, 2024, 1:02:03 AM', '2024-08-31T01:02:03.000Z'],
    ['Sep 30, 2024, 1:02:03 AM', '2024-09-30T01:02:03.000Z'],
    ['Oct 31, 2024, 1:02:03 AM', '2024-10-31T01:02:03.000Z'],
    ['Nov 30, 2024, 1:02:03 AM', '2024-11-30T01:02:03.000Z'],
    ['Dec 31, 2024, 1:02:03 AM', '2024-12-31T01:02:03.000Z'],
  ])('knows every month: %s', (text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    // Midnight and noon are where 12-hour clocks trip people up: 12 AM is 00, 12 PM is 12.
    ['Jun 9, 2023, 12:00:00 AM', '2023-06-09T00:00:00.000Z'],
    ['Jun 9, 2023, 12:00:01 AM', '2023-06-09T00:00:01.000Z'],
    ['Jun 9, 2023, 12:59:59 AM', '2023-06-09T00:59:59.000Z'],
    ['Jun 9, 2023, 1:00:00 AM', '2023-06-09T01:00:00.000Z'],
    ['Jun 9, 2023, 11:59:59 AM', '2023-06-09T11:59:59.000Z'],
    ['Jun 9, 2023, 12:00:00 PM', '2023-06-09T12:00:00.000Z'],
    ['Jun 9, 2023, 12:59:59 PM', '2023-06-09T12:59:59.000Z'],
    ['Jun 9, 2023, 1:00:00 PM', '2023-06-09T13:00:00.000Z'],
    ['Jun 9, 2023, 11:59:59 PM', '2023-06-09T23:59:59.000Z'],
    ['Dec 31, 2023, 11:59:59 PM', '2023-12-31T23:59:59.000Z'],
    ['Jan 1, 2024, 12:00:00 AM', '2024-01-01T00:00:00.000Z'],
  ])('handles AM and PM: %s', (text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    ['Jan 1, 2025, 6:30:00 PM', '2025-01-01T18:30:00.000Z'],
    ['Jan 9, 2025, 6:30:00 PM', '2025-01-09T18:30:00.000Z'],
    ['Jan 09, 2025, 06:30:00 PM', '2025-01-09T18:30:00.000Z'],
    ['Jan 10, 2025, 10:30:00 PM', '2025-01-10T22:30:00.000Z'],
  ])('accepts single- and double-digit days and hours: %s', (text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    // Newer date formatters put a narrow no-break space in front of AM/PM.
    ['Jan 5, 2025, 6:30:00 PM', '2025-01-05T18:30:00.000Z'],
    ['Jan 5, 2025, 6:30:00 PM', '2025-01-05T18:30:00.000Z'],
    ['  Jan 5, 2025,  6:30:00 PM  ', '2025-01-05T18:30:00.000Z'],
    ['Jan 5, 2025, 6:30:00PM', '2025-01-05T18:30:00.000Z'],
    ['jan 5, 2025, 6:30:00 pm', '2025-01-05T18:30:00.000Z'],
    ['JAN 5, 2025, 6:30:00 P.M.', '2025-01-05T18:30:00.000Z'],
    ['January 5, 2025, 6:30:00 AM', '2025-01-05T06:30:00.000Z'],
    ['January 5, 2025 at 6:30:00 AM', '2025-01-05T06:30:00.000Z'],
    ['Sept 5, 2025, 6:30:00 AM', '2025-09-05T06:30:00.000Z'],
    ['Jan. 5, 2025, 6:30:00 AM', '2025-01-05T06:30:00.000Z'],
    ['Jan 5, 2025, 18:30:00', '2025-01-05T18:30:00.000Z'],
    ['Jan 5, 2025, 0:05:00', '2025-01-05T00:05:00.000Z'],
    // Day first, as British English writes it.
    ['5 Jan 2025, 18:30:00', '2025-01-05T18:30:00.000Z'],
    ['5 January 2025 at 6:30:00 pm', '2025-01-05T18:30:00.000Z'],
    ['31 Dec 2025 23:59:59', '2025-12-31T23:59:59.000Z'],
    // All numbers, year first.
    ['2018-03-11 09:15:27', '2018-03-11T09:15:27.000Z'],
    ['2018-03-11T09:15:27Z', '2018-03-11T09:15:27.000Z'],
    ['2018-03-11 09:15:27 UTC', '2018-03-11T09:15:27.000Z'],
    ['2018-03-11 09:15:27.500', '2018-03-11T09:15:27.000Z'],
  ])('tolerates harmless variations: %j', (text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    [''],
    ['   '],
    ['Jan 5, 2025'],
    ['6:30:00 PM'],
    ['Jan 5, 2025, 6:30 PM'],
    // Not a 12-hour clock time.
    ['Jan 5, 2025, 0:30:00 AM'],
    ['Jan 5, 2025, 13:30:00 PM'],
    ['Jan 5, 2025, 24:00:00'],
    ['Jan 5, 2025, 6:60:00 PM'],
    ['Jan 5, 2025, 6:30:60 PM'],
    // Dates that do not exist.
    ['Feb 29, 2025, 6:30:00 PM'],
    ['Feb 30, 2024, 6:30:00 PM'],
    ['Apr 31, 2024, 6:30:00 PM'],
    ['Jan 0, 2025, 6:30:00 PM'],
    ['Jan 32, 2025, 6:30:00 PM'],
    ['2025-13-01 10:00:00'],
    ['2025-00-10 10:00:00'],
    ['2025-02-30 10:00:00'],
    ['0099-01-01 10:00:00'],
    ['1969-12-31 23:59:59'],
    // Other languages, and forms whose day and month could be either way round.
    ['05.01.2025, 18:30:00'],
    ['5 janv. 2025 à 18:30:00'],
    ['5 mrt 2025 18:30:00'],
    ['5 de ene. de 2025 18:30:00'],
    ['Mär 5, 2025, 6:30:00 PM'],
    ['01/05/2025, 6:30:00 PM'],
    ['5/1/2025 18:30:00'],
    ['2025/01/05 18:30:00'],
    // Things an engine's own date parser might happily accept.
    ['Jan 5, 2025, 6:30:00 PM GMT+2'],
    ['Jan 5, 2025, 6:30:00 PM junk'],
    ['Sun Jan 05 2025 18:30:00 GMT+0100'],
    ['1736101800'],
    ['1736101800000'],
    ['today'],
    ['constructor 5, 2025, 6:30:00 PM'],
    ['Jan 5, 2025, 6:30:00 PM'.repeat(10)],
  ])('refuses %j', (text) => {
    expect(parseActivityDate(text)).toBeUndefined();
  });

  it('refuses things that are not text', () => {
    expect(parseActivityDate(undefined)).toBeUndefined();
    expect(parseActivityDate(null as unknown as string)).toBeUndefined();
    expect(parseActivityDate(1736101800000 as unknown as string)).toBeUndefined();
  });

  it('does not depend on the time zone of the computer', () => {
    const before = process.env.TZ;
    try {
      for (const zone of ['Pacific/Auckland', 'America/Los_Angeles', 'Asia/Kolkata', 'UTC']) {
        process.env.TZ = zone;
        expect(iso('Mar 30, 2025, 2:30:00 AM')).toBe('2025-03-30T02:30:00.000Z');
        expect(iso('Nov 2, 2025, 1:30:00 AM')).toBe('2025-11-02T01:30:00.000Z');
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});
