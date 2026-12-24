import { describe, expect, it, vi } from 'vitest';
import { growth, proportional } from '../../__tests__/cost';
import { createWorkoutScanner } from '../appleHealth';

// Tens of megabytes go through the scanner here: on a busy machine a test may take many times
// longer than usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

// The scanner sees export.xml as bytes arriving in chunks that are cut wherever the unpacker
// happens to stop. These tests drive it directly, with chunks cut by hand.

const encoder = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Feeds `bytes` to a fresh scanner, cut at the given offsets, and returns what it handed out. */
function scan(input: string | Uint8Array, cuts: number[] = [], maxBlockBytes?: number): string[] {
  const bytes = typeof input === 'string' ? bytesOf(input) : input;
  const found: string[] = [];
  const scanner = createWorkoutScanner((xml) => found.push(xml), maxBlockBytes);
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    // A copy per chunk, wiped after use: the scanner must not rely on a chunk staying intact.
    const chunk = bytes.slice(from, cut);
    scanner.push(chunk);
    chunk.fill(0x58);
    from = cut;
  }
  scanner.end();
  return found;
}

function scanInPiecesOf(size: number, input: string, maxBlockBytes?: number): string[] {
  const length = bytesOf(input).length;
  const cuts: number[] = [];
  for (let at = size; at < length; at += size) cuts.push(at);
  return scan(input, cuts, maxBlockBytes);
}

// A small file with everything around and inside workouts that could be taken for one. -------

const HEAD =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n' +
  '<!ELEMENT Workout ((MetadataEntry|WorkoutEvent|WorkoutRoute|WorkoutStatistics)*)>\n' +
  '<!ATTLIST Workout\n  workoutActivityType CDATA #REQUIRED\n>\n]>\n<HealthData locale="en_US">\n';
const RECORD = ' <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" value="61"/>\n';

const FULL_WORKOUT =
  '<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="31.5" durationUnit="min" sourceName="Zoë’s Apple Watch ⌚" startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 08:06:40 +0200">\n' +
  '  <MetadataEntry key="HKIndoorWorkout" value="0"/>\n' +
  '  <WorkoutEvent type="HKWorkoutEventTypePause" date="2024-05-01 07:50:00 +0200"/>\n' +
  '  <WorkoutActivity uuid="A1">\n   <WorkoutStatistics type="HKQuantityTypeIdentifierHeartRate" average="150"/>\n  </WorkoutActivity>\n' +
  '  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" sum="5.01" unit="km"/>\n' +
  '  <WorkoutRoute sourceName="Watch">\n   <FileReference path="/workout-routes/route_2024-05-01_8.06am.gpx"/>\n  </WorkoutRoute>\n' +
  ' </Workout>';
const SELF_CLOSING_WORKOUT =
  '<Workout workoutActivityType="HKWorkoutActivityTypeYoga" duration="20" durationUnit="min" startDate="2024-05-02 18:00:00 +0200" endDate="2024-05-02 18:20:00 +0200"/>';
const TRICKY_WORKOUT =
  // '>' and "/>" inside strings, both kinds of quotes, a line break inside the tag.
  '<Workout\n  workoutActivityType="HKWorkoutActivityTypeHiking" sourceName="a > b /> c"\n' +
  '  device=\'say "hi" > /dev/null />\' startDate="2024-05-03 09:00:00 +0200">\n' +
  '  <WorkoutRoute><FileReference path="/workout-routes/route_2024-05-03_11.00am.gpx"/></WorkoutRoute>\n' +
  ' </Workout >';
const WORKOUTS = [FULL_WORKOUT, SELF_CLOSING_WORKOUT, TRICKY_WORKOUT];

const DOCUMENT =
  HEAD +
  RECORD +
  ` ${FULL_WORKOUT}\n` +
  RECORD +
  ` ${SELF_CLOSING_WORKOUT}\n ${TRICKY_WORKOUT}\n` +
  ' <ActivitySummary dateComponents="2024-05-01" activeEnergyBurned="512"/>\n</HealthData>\n';

describe('createWorkoutScanner', () => {
  it('hands out each workout element as text, and nothing else', () => {
    expect(scan(DOCUMENT)).toEqual(WORKOUTS);
  });

  it('finds nothing in a file without workouts', () => {
    expect(scan('')).toEqual([]);
    expect(scan(HEAD + RECORD.repeat(50) + '</HealthData>')).toEqual([]);
  });

  it('does not take the children of a workout, or lookalikes, for workouts', () => {
    const lookalikes =
      '<WorkoutRoute a="1"/><WorkoutEvent a="1"/><WorkoutStatistics a="1"/><WorkoutActivity a="1"></WorkoutActivity>' +
      '<Workouts a="1"/><Workout_ a="1"/><Workout-x a="1"/><Workout:x a="1"/><Workout.x a="1"/>' +
      '<workout a="1"/><WORKOUT a="1"/><Workout>text</Workout><Workout/></Workout>' +
      '< Workout a="1"/><x:Workout a="1"/><!ELEMENT Workout EMPTY><?Workout a="1"?>&lt;Workout a="1"/&gt;';
    expect(scan(lookalikes)).toEqual([]);
    expect(scan(`${lookalikes}<Workout a="1"/>${lookalikes}`)).toEqual(['<Workout a="1"/>']);
  });

  it('accepts any white space after the tag name', () => {
    for (const space of [' ', '\n', '\t', '\r', '\r\n  ']) {
      const workout = `<Workout${space}a="1"/>`;
      expect(scan(`<x/>${workout}<y/>`), JSON.stringify(space)).toEqual([workout]);
    }
  });

  it('ends a workout at its own end tag, not at the end tag of a child', () => {
    const workout =
      '<Workout a="1"><WorkoutActivity><WorkoutEvent/></WorkoutActivity><WorkoutRoute></WorkoutRoute>' +
      '</WorkoutStatistics></Workoutx></ Workout></workout><FileReference path="late.gpx"/></Workout>';
    expect(scan(`${workout}<Record/>`)).toEqual([workout]);
  });

  it('tells a self-closing workout from one with children, whatever is in its strings', () => {
    expect(scan('<Workout a="1"/><Record/><Workout b="2"/>')).toEqual([
      '<Workout a="1"/>',
      '<Workout b="2"/>',
    ]);
    expect(scan('<Workout a="1" /><Record/>')).toEqual(['<Workout a="1" />']);
    // "/>" in a string does not end the tag...
    const open = '<Workout a="x/>" b=\'y/>\'><FileReference path="r.gpx"/></Workout>';
    expect(scan(`${open}<Record/>`)).toEqual([open]);
    // ...and a string ending in a slash does not make the tag self-closing.
    const slash = '<Workout a="x/"><FileReference path="r.gpx"/></Workout>';
    expect(scan(`${slash}<Record/>`)).toEqual([slash]);
  });

  it('finds every workout wherever the file is cut in two', () => {
    const bytes = bytesOf(DOCUMENT);
    for (let cut = 0; cut <= bytes.length; cut++) {
      expect(scan(bytes, [cut]), `cut at ${cut}`).toEqual(WORKOUTS);
    }
  });

  it('finds every workout when the file arrives in tiny pieces', () => {
    for (let size = 1; size <= 40; size++) {
      expect(scanInPiecesOf(size, DOCUMENT), `pieces of ${size}`).toEqual(WORKOUTS);
    }
  });

  it('finds every workout for random cuts, empty chunks included', () => {
    const bytes = bytesOf(DOCUMENT);
    let seed = 7;
    const random = (below: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % below;
    };
    for (let round = 0; round < 500; round++) {
      const cuts = Array.from({ length: 1 + random(6) }, () => random(bytes.length + 1)).sort(
        (a, b) => a - b,
      );
      expect(scan(bytes, cuts), `cuts at ${cuts.join(', ')}`).toEqual(WORKOUTS);
    }
  });

  it('recognises "<Workout " cut at every one of its bytes', () => {
    const before = '<Record value="1"/>\n ';
    const workout = '<Workout a="1"><WorkoutRoute/></Workout>';
    const offset = bytesOf(before).length;
    for (let k = 0; k <= '<Workout '.length; k++) {
      expect(scan(before + workout + before, [offset + k]), `after ${k} bytes`).toEqual([workout]);
      // The same with the end tag.
      const endTag = offset + bytesOf(workout).length - '</Workout>'.length;
      expect(scan(before + workout + before, [endTag + k]), `end tag after ${k} bytes`).toEqual([
        workout,
      ]);
    }
    // And with every byte of it in a chunk of its own.
    const cuts = Array.from({ length: 12 }, (_, k) => offset + k);
    expect(scan(before + workout + before, cuts)).toEqual([workout]);
  });

  it('does not lose a workout that starts right after a false start', () => {
    for (const falseStart of [
      '<',
      '<<',
      '<W',
      '<Wo<',
      '<Workou',
      '<Workout',
      '<Workout<',
      '</',
      '</Workout',
      '<WorkoutRoute',
    ]) {
      const text = `${falseStart}<Workout a="1"/>`;
      const length = bytesOf(text).length;
      for (let cut = 0; cut <= length; cut++) {
        expect(scan(text, [cut]), `${falseStart} cut at ${cut}`).toEqual(['<Workout a="1"/>']);
      }
    }
  });

  it('puts characters back together that a chunk boundary cut in two', () => {
    const workout =
      '<Workout sourceName="Zoë’s ⌚ 🏃‍♀️ 東京">\n <MetadataEntry key="k" value="é"/>\n</Workout>';
    const bytes = bytesOf(`<a/>${workout}<b/>`);
    for (let cut = 0; cut <= bytes.length; cut++) {
      expect(scan(bytes, [cut]), `cut at ${cut}`).toEqual([workout]);
    }
    expect(scanInPiecesOf(1, `<a/>${workout}<b/>`)).toEqual([workout]);
  });

  it('hands out a workout that is cut off by the start of the next one, as far as it goes', () => {
    const first =
      '<Workout a="1">\n <WorkoutRoute><FileReference path="one.gpx"/></WorkoutRoute>\n ';
    const second = '<Workout b="2"><FileReference path="two.gpx"/></Workout>';
    const text = `${RECORD}${first}${second}${RECORD}`;
    const length = bytesOf(text).length;
    for (let cut = 0; cut <= length; cut++) {
      expect(scan(text, [cut]), `cut at ${cut}`).toEqual([first, second]);
    }
    expect(scan(`${first}${first}${first}${second}`)).toEqual([first, first, first, second]);
  });

  it('hands out a last workout whose end tag never came, but not one whose start tag is incomplete', () => {
    const open = '<Workout a="1"><FileReference path="one.gpx"/>';
    expect(scan(`${RECORD}${open}`)).toEqual([open]);
    expect(scan(`${RECORD}${open}</Worko`)).toEqual([`${open}</Worko`]);
    expect(scan(`${RECORD}<Workout a="1"`)).toEqual([]);
    expect(scan(`${RECORD}<Workout a="1" b="`)).toEqual([]);
    expect(scan(`${RECORD}<Workout `)).toEqual([]);
    expect(scan(`${RECORD}<Workout`)).toEqual([]);
  });

  it('drops a start tag that runs into the next tag, and carries on from there', () => {
    const good = '<Workout b="2"/>';
    // The end of the tag is missing.
    expect(scan(`<Workout a="1" \n${good}<Record/>`)).toEqual([good]);
    // A quote is missing: without care, every string after it would be read inside out.
    expect(
      scan(
        `<Workout a="1 b="2">\n <MetadataEntry key="k" value="v"/>\n</Workout>\n${good}<Record/>${good}`,
      ),
    ).toEqual([good, good]);
    // The tag stops inside a string.
    expect(scan(`<Workout a="cut off he${good}<Record/>`)).toEqual([good]);
    const length = bytesOf(`<Workout a="1 b="2">\n${good}`).length;
    for (let cut = 0; cut <= length; cut++) {
      expect(scan(`<Workout a="1 b="2">\n${good}`, [cut]), `cut at ${cut}`).toEqual([good]);
    }
  });

  it('is not confused by bytes that are not text', () => {
    const workout = bytesOf('<Workout a="1"><FileReference path="r.gpx"/></Workout>');
    const junk = Uint8Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) % 256).map((b) =>
      b === 0x3c ? 0x3d : b,
    );
    const bytes = new Uint8Array(junk.length * 2 + workout.length);
    bytes.set(junk, 0);
    bytes.set(workout, junk.length);
    bytes.set(junk, junk.length + workout.length);
    expect(scan(bytes)).toEqual(['<Workout a="1"><FileReference path="r.gpx"/></Workout>']);
    expect(scan(bytes, [junk.length + 4, junk.length + 30])).toEqual([
      '<Workout a="1"><FileReference path="r.gpx"/></Workout>',
    ]);
    // Invalid UTF-8 inside a workout becomes replacement characters, not an exception.
    const broken = Uint8Array.from([
      ...bytesOf('<Workout a="'),
      0xff,
      0xfe,
      0xc3,
      ...bytesOf('"/>'),
    ]);
    expect(scan(broken)).toEqual(['<Workout a="���"/>']);
  });

  describe('with a limit on the size of one workout', () => {
    const small = '<Workout b="2"><FileReference path="small.gpx"/></Workout>';
    const huge = `<Workout a="1">${'<WorkoutEvent type="x"/>'.repeat(40)}</Workout>`;
    const limit = 200;

    it('drops a workout over the limit and finds the ones after it', () => {
      expect(bytesOf(huge).length).toBeGreaterThan(limit);
      expect(bytesOf(small).length).toBeLessThan(limit);
      expect(scan(`${small}${huge}${small}${RECORD}${small}`, [], limit)).toEqual([
        small,
        small,
        small,
      ]);
    });

    it('does so wherever the chunks are cut', () => {
      const text = `${RECORD}${small}${huge}${small}${RECORD}${huge}${huge}${small}`;
      const length = bytesOf(text).length;
      for (let cut = 0; cut <= length; cut++) {
        expect(scan(text, [cut], limit), `cut at ${cut}`).toEqual([small, small, small]);
      }
      for (const size of [1, 3, 50, 199, 200, 201, 500]) {
        expect(scanInPiecesOf(size, text, limit), `pieces of ${size}`).toEqual([
          small,
          small,
          small,
        ]);
      }
    });

    it('gives up on a workout that does not end, and keeps none of it', () => {
      const found: string[] = [];
      const scanner = createWorkoutScanner((xml) => found.push(xml), 1000);
      const filler = bytesOf('<WorkoutEvent type="x"/>'.repeat(100));
      const megabytes = 48;
      const pushes = Math.ceil((megabytes * 1024 * 1024) / filler.length);

      const before = process.memoryUsage().arrayBuffers;
      scanner.push(bytesOf('<Workout a="1">'));
      for (let i = 0; i < pushes; i++) scanner.push(filler);
      const held = process.memoryUsage().arrayBuffers - before;
      scanner.push(bytesOf('</Workout><Workout b="2"/>'));
      scanner.end();

      expect(found).toEqual(['<Workout b="2"/>']);
      // Had the scanner kept collecting, it would now hold 48 MB of copies.
      expect(held).toBeLessThan(4 * 1024 * 1024);
    });

    it('accepts a workout of exactly the limit', () => {
      const exact = `<Workout a="${'x'.repeat(100)}"/>`;
      // The limit counts what follows "<Workout".
      const size = bytesOf(exact).length - '<Workout'.length;
      expect(scan(exact, [], size)).toEqual([exact]);
      expect(scan(exact, [], size - 1)).toEqual([]);
      expect(scan(exact, [50], size)).toEqual([exact]);
      expect(scan(exact, [50], size - 1)).toEqual([]);
    });
  });

  it('can be used again after end()', () => {
    const found: string[] = [];
    const scanner = createWorkoutScanner((xml) => found.push(xml));
    scanner.push(bytesOf('<Workout a="1"><x/>'));
    scanner.end();
    scanner.push(bytesOf('</Workout><Workout b="2"/>'));
    scanner.end();
    expect(found).toEqual(['<Workout a="1"><x/>', '<Workout b="2"/>']);
  });

  it('gets through megabytes of records at a cost in proportion to their length', async () => {
    const MEGABYTE = 1024 * 1024;
    const records = bytesOf(RECORD.repeat(Math.ceil(MEGABYTE / RECORD.length)));
    /** Scans `megabytes` of records and the one workout after them. */
    const scanned = (megabytes: number): string[] => {
      const found: string[] = [];
      const scanner = createWorkoutScanner((xml) => found.push(xml));
      for (let i = 0; i < megabytes; i++) scanner.push(records);
      scanner.push(bytesOf(SELF_CLOSING_WORKOUT));
      scanner.end();
      return found;
    };
    expect(scanned(64)).toEqual([SELF_CLOSING_WORKOUT]);
    // 64 MB take about 64 times what one megabyte takes (some tens of milliseconds): nothing
    // is kept of records, so nothing gets slower as more of them have gone by.
    const grown = await growth(
      [1, 64],
      (megabytes) => megabytes,
      (megabytes) => scanned(megabytes),
    );
    expect(grown.ratio).toBeLessThan(proportional(64));
  });
});
