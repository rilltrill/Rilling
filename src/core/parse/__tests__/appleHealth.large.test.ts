import { Zip, ZipDeflate, strToU8 } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ParsedActivity } from '../../types';
import { importAppleHealthExport, isAppleHealthExport } from '../appleHealth';
import type { ImportProgress, ImportSkip } from '../types';
import { openZip } from '../zip';

// A real export.xml is 1-4 GB of <Record> lines with the workouts at the very end. This test
// builds one of 150 MB, which is enough to notice an importer that decodes or keeps what it reads.

const MEGABYTE = 1024 * 1024;
const XML_MEGABYTES = 150;
const XML_NAME = 'apple_health_export/export.xml';
const ROUTE_NAME = 'apple_health_export/workout-routes/route_2024-05-01_8.06am.gpx';

const XML_HEAD =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n<!-- HealthKit Export Version: 14 -->\n' +
  '<!ELEMENT HealthData (ExportDate,Me,(Record|Workout|ActivitySummary)*)>\n]>\n' +
  '<HealthData locale="en_US">\n <ExportDate value="2026-12-01 09:00:00 +0100"/>\n';
const RECORD =
  ' <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Apple Watch" sourceVersion="10.4" ' +
  'device="&lt;&lt;HKDevice: 0x283c7b520&gt;, name:Apple Watch, manufacturer:Apple Inc., model:Watch, hardware:Watch6,2, software:10.4&gt;" ' +
  'unit="count/min" creationDate="2024-05-01 07:35:15 +0200" startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 07:35:10 +0200" value="142"/>\n';
const WORKOUTS =
  ' <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="31.5" durationUnit="min" sourceName="Apple Watch" startDate="2024-05-01 07:35:10 +0200" endDate="2024-05-01 08:06:40 +0200">\n' +
  '  <MetadataEntry key="HKIndoorWorkout" value="0"/>\n' +
  '  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" sum="5.01" unit="km"/>\n' +
  '  <WorkoutRoute sourceName="Apple Watch">\n   <FileReference path="/workout-routes/route_2024-05-01_8.06am.gpx"/>\n  </WorkoutRoute>\n' +
  ' </Workout>\n' +
  ' <Workout workoutActivityType="HKWorkoutActivityTypeYoga" duration="20" durationUnit="min" startDate="2024-05-02 18:00:00 +0200" endDate="2024-05-02 18:20:00 +0200"/>\n';
const XML_TAIL =
  ' <ActivitySummary dateComponents="2024-05-01" activeEnergyBurned="512"/>\n</HealthData>\n';

function routeGpx(): string {
  const start = Date.UTC(2024, 4, 1, 5, 35, 12);
  let points = '';
  for (let i = 0; i < 600; i++) {
    const time = new Date(start + i * 1000).toISOString().replace('.000Z', 'Z');
    points +=
      `<trkpt lon="${(13.4 + i * 0.00004).toFixed(6)}" lat="52.500000"><ele>35.1</ele><time>${time}</time>` +
      '<extensions><speed>2.7</speed><course>90.0</course><hAcc>4.7</hAcc><vAcc>3.1</vAcc></extensions></trkpt>\n';
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Apple Health Export"><trk><name>Route 2024-05-01 8:06am</name><trkseg>\n${points}</trkseg></trk></gpx>\n`;
}

/**
 * Builds the archive without ever holding the XML: the same megabyte of records is fed to the
 * compressor 150 times. The archive comes out at about a megabyte, written as a stream with the
 * sizes after each member's data, the way the phone writes it.
 */
function buildExport(): { blob: Blob; xmlBytes: number } {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const zip = new Zip((err, chunk) => {
    if (err) throw err;
    parts.push(chunk.slice());
  });

  const xml = new ZipDeflate(XML_NAME, { level: 1 });
  zip.add(xml);
  const head = strToU8(XML_HEAD);
  const megabyteOfRecords = strToU8(RECORD.repeat(Math.ceil(MEGABYTE / RECORD.length)));
  const tail = strToU8(WORKOUTS + XML_TAIL);
  xml.push(head);
  for (let i = 0; i < XML_MEGABYTES; i++) xml.push(megabyteOfRecords);
  xml.push(tail, true);

  const route = new ZipDeflate(ROUTE_NAME, { level: 6 });
  zip.add(route);
  route.push(strToU8(routeGpx()), true);
  zip.end();

  return {
    blob: new Blob(parts),
    xmlBytes: head.length + XML_MEGABYTES * megabyteOfRecords.length + tail.length,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('importAppleHealthExport on a large export', () => {
  it('scans 150 MB of records without turning them into text', async () => {
    const { blob, xmlBytes } = buildExport();
    expect(xmlBytes).toBeGreaterThan(XML_MEGABYTES * MEGABYTE);
    expect(blob.size).toBeLessThan(4 * MEGABYTE);
    const zip = await openZip(blob);
    expect(zip.entries.find((e) => e.name === XML_NAME)?.uncompressedSize).toBe(xmlBytes);
    expect(isAppleHealthExport(zip)).toBe(true);

    // Every byte that becomes text goes through a TextDecoder: count them.
    let decodedBytes = 0;
    let largestDecode = 0;
    const decode = TextDecoder.prototype.decode;
    vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (
      this: TextDecoder,
      input,
      options,
    ) {
      const size = input?.byteLength ?? 0;
      decodedBytes += size;
      largestDecode = Math.max(largestDecode, size);
      return decode.call(this, input, options);
    });

    const activities: ParsedActivity[] = [];
    const skips: ImportSkip[] = [];
    const progress: ImportProgress[] = [];
    const started = performance.now();
    await importAppleHealthExport(zip, {
      activity: (parsed) => void activities.push(parsed),
      skip: (skip) => void skips.push(skip),
      progress: (p) => void progress.push(p),
    });
    const elapsedMs = performance.now() - started;

    // The workouts at the very end were found, so all of the file was read.
    expect(skips).toEqual([]);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ sport: 'run', durationS: 1890, detail: 'full' });
    expect(activities[0]?.segments[0]?.lat).toHaveLength(600);

    // Text was made of the first lines of the XML, the two workouts and the route file: a few
    // hundred kilobytes, against the 150 MB that went through.
    expect(decodedBytes).toBeGreaterThan(0);
    expect(decodedBytes).toBeLessThan(MEGABYTE);
    expect(largestDecode).toBeLessThan(MEGABYTE);

    // Progress counts megabytes of the XML, a few times a second at most.
    const scan = progress.filter((p) => p.label === 'Scanning Apple Health records');
    const total = Math.ceil(xmlBytes / MEGABYTE);
    expect(scan[0]).toEqual({ label: 'Scanning Apple Health records', done: 0, total });
    expect(scan[scan.length - 1]).toEqual({
      label: 'Scanning Apple Health records',
      done: total,
      total,
    });
    for (const [i, p] of scan.entries()) {
      expect(p.total).toBe(total);
      if (i > 0) expect(p.done).toBeGreaterThanOrEqual((scan[i - 1] as ImportProgress).done);
    }
    // (The longer it took, the more reports there may be: on a busy machine both grow.)
    expect(scan.length).toBeLessThanOrEqual(2 + Math.ceil(elapsedMs / 250));

    // How long it took is not asserted: about one second on a developer machine, nearly all of
    // it spent unpacking, and many times that on a busy one. What makes it quick is counted
    // above (no megabyte of it was turned into text), and that the cost of the scan grows no
    // faster than the file does is shown in appleHealth.scanner.test.ts.
  }, 120_000);
});
