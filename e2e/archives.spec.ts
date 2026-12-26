import { expect, test } from '@playwright/test';
import { gzipSync, strToU8, zipSync } from 'fflate';
import {
  gpxFile,
  importFiles,
  importReport,
  openApp,
  openSection,
  routePoints,
  subline,
  territoryHa,
} from './helpers';

test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });

const SQUARE = { lat: 51.5, lon: -0.12, sizeM: 500 };

function zipFile(name: string, members: Record<string, Uint8Array>) {
  return { name, mimeType: 'application/zip', buffer: Buffer.from(zipSync(members)) };
}

test('a Strava account export is read as it comes: names from the list, routes from the files', async ({
  page,
}) => {
  // The column names of a real activities.csv that matter (a real one has about a hundred),
  // including the repeated ones: the later "Distance" is in metres, the first in kilometres.
  const header =
    'Activity ID,Activity Date,Activity Name,Activity Type,Activity Description,Elapsed Time,Distance,' +
    'Max Heart Rate,Relative Effort,Commute,Activity Private Note,Activity Gear,Filename,Athlete Weight,' +
    'Bike Weight,Elapsed Time,Moving Time,Distance';
  const row = (id: string, date: string, name: string, type: string, file: string) =>
    `${id},"${date}","${name}",${type},,700,2.00,,,false,,,${file},,,700.0,660.0,2000.0`;
  const csv = [
    header,
    row(
      '14000000001',
      'Mar 1, 2026, 7:00:00 AM',
      'Block, clockwise',
      'Run',
      'activities/14000000001.gpx',
    ),
    row(
      '14000000002',
      'Mar 5, 2026, 7:00:00 AM',
      'The north block',
      'Run',
      'activities/14000000002.gpx.gz',
    ),
    row('14000000003', 'Mar 6, 2026, 6:30:00 PM', 'Treadmill', 'Run', ''),
  ].join('\n');

  const first = gpxFile({ ...SQUARE, start: '2026-03-01T07:00:00Z', name: 'ignored' }).buffer;
  const second = gpxFile({
    ...SQUARE,
    lat: SQUARE.lat + 0.01,
    start: '2026-03-05T07:00:00Z',
    name: 'ignored',
  }).buffer;
  // A planned route (drawn in Strava's route builder, never run) must not claim anything.
  const planned = gpxFile({
    ...SQUARE,
    lat: SQUARE.lat + 0.05,
    sizeM: 2000,
    start: '2026-01-01T00:00:00Z',
  }).buffer;

  await openApp(page);
  await importFiles(page, [
    zipFile('export_12345678.zip', {
      'activities.csv': strToU8(csv),
      'activities/14000000001.gpx': first,
      'activities/14000000002.gpx.gz': gzipSync(second),
      'routes/Planned_loop.gpx': planned,
      'media/photo.jpg': new Uint8Array(2048),
      'profile.csv': strToU8('Email Address,First Name\nrunner@example.com,Robin\n'),
    }),
  ]);

  await expect(subline(page)).toHaveText('2 loops from 2 runs');
  expect(await territoryHa(page)).toBeCloseTo(50, 0);
  const report = await importReport(page);
  await expect(report).toContainText('2 runs added');
  await expect(report).toContainText('1 without a GPS route');

  await openSection(page, 'Runs');
  await expect(page.getByRole('button', { name: /Block, clockwise/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /The north block/ })).toBeVisible();
});

test('an Apple Health export is read: workouts from the big file, routes from their own files', async ({
  page,
}) => {
  const points = routePoints({ ...SQUARE, start: '' });
  const t0 = Date.parse('2026-03-01T07:30:00Z');
  // Apple's route files: longitude first, one line per point, accuracy among the extras.
  const route =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="Apple Health Export" xmlns="http://www.topografix.com/GPX/1/1">\n' +
    '<metadata><time>2026-12-01T10:00:00Z</time></metadata>\n<trk><name>Route 2026-03-01 7:41am</name><trkseg>\n' +
    points
      .map(
        ([lat, lon], i) =>
          `<trkpt lon="${lon.toFixed(6)}" lat="${lat.toFixed(6)}"><ele>20.000000</ele>` +
          `<time>${new Date(t0 + i * 3300).toISOString().replace('.000', '')}</time>` +
          '<extensions><speed>3.030000</speed><course>90.000000</course><hAcc>3.500000</hAcc><vAcc>2.000000</vAcc></extensions></trkpt>',
      )
      .join('\n') +
    '\n</trkseg></trk></gpx>\n';

  const record =
    ' <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Watch" unit="count/min" ' +
    'creationDate="2026-03-01 07:35:00 +0000" startDate="2026-03-01 07:35:00 +0000" endDate="2026-03-01 07:35:00 +0000" value="151"/>\n';
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n<!-- HealthKit Export Version: 14 -->\n' +
    '<!ELEMENT HealthData (ExportDate,Me,(Record|Workout|ActivitySummary)*)>\n]>\n' +
    '<HealthData locale="en_GB">\n <ExportDate value="2026-12-01 10:00:00 +0000"/>\n' +
    ' <Me HKCharacteristicTypeIdentifierDateOfBirth="" HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexNotSet"/>\n' +
    record.repeat(3000) +
    ' <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="11.5" durationUnit="min" sourceName="Watch" ' +
    'creationDate="2026-03-01 07:42:00 +0000" startDate="2026-03-01 07:30:00 +0000" endDate="2026-03-01 07:41:30 +0000">\n' +
    '  <MetadataEntry key="HKIndoorWorkout" value="0"/>\n' +
    '  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" startDate="2026-03-01 07:30:00 +0000" endDate="2026-03-01 07:41:30 +0000" sum="2.0" unit="km"/>\n' +
    '  <WorkoutRoute sourceName="Watch" creationDate="2026-03-01 07:42:00 +0000" startDate="2026-03-01 07:30:00 +0000" endDate="2026-03-01 07:41:30 +0000">\n' +
    '   <FileReference path="/workout-routes/route_2026-03-01_7.41am.gpx"/>\n  </WorkoutRoute>\n </Workout>\n' +
    ' <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" durationUnit="min" sourceName="Watch" ' +
    'creationDate="2026-03-02 18:31:00 +0000" startDate="2026-03-02 18:00:00 +0000" endDate="2026-03-02 18:30:00 +0000">\n' +
    '  <MetadataEntry key="HKIndoorWorkout" value="1"/>\n </Workout>\n' +
    '</HealthData>\n';

  await openApp(page);
  await importFiles(page, [
    zipFile('export.zip', {
      'apple_health_export/export.xml': strToU8(xml),
      'apple_health_export/export_cda.xml': strToU8('<?xml version="1.0"?><ClinicalDocument/>'),
      'apple_health_export/workout-routes/route_2026-03-01_7.41am.gpx': strToU8(route),
    }),
  ]);

  await expect(subline(page)).toHaveText('1 loop from 1 run');
  expect(await territoryHa(page)).toBeCloseTo(25, 0);
  await expect(await importReport(page)).toContainText('1 run added');

  // The same workout arriving again, this time as a plain file, is recognised as the same run.
  await importFiles(page, [
    gpxFile({ ...SQUARE, start: '2026-03-01T07:30:00Z', name: 'Same run again' }),
  ]);
  await expect(subline(page)).toHaveText('1 loop from 1 run');
});

test('a plain zip of activity files works too', async ({ page }) => {
  await openApp(page);
  await importFiles(page, [
    zipFile('my-runs.zip', {
      'one.gpx': gpxFile({ ...SQUARE, start: '2026-03-01T07:00:00Z', name: 'One' }).buffer,
      'nested/two.gpx': gpxFile({
        ...SQUARE,
        lat: SQUARE.lat + 0.01,
        start: '2026-03-02T07:00:00Z',
        name: 'Two',
      }).buffer,
      'notes.txt': strToU8('not a run'),
    }),
  ]);
  await expect(subline(page)).toHaveText('2 loops from 2 runs');
});
