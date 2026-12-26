import { useRef } from 'react';
import {
  dismissImportReport,
  hasDemo,
  importFiles,
  loadDemo,
  removeDemo,
  summaryText,
} from '../data/actions';
import { isIOS, isNative } from '../data/platform';
import { useApp } from '../data/store';
import { relativeTimeText } from './format';
import { HealthSection } from './HealthSection';
import { IconUpload } from './icons';
import { InstallHint } from './InstallHint';
import { Sheet } from './Sheet';
import { StravaSection } from './StravaSection';

/**
 * iPhones grey out every file whose type they do not know as soon as a list of accepted types is
 * given, and they do not know .fit or .tcx. So on iOS the picker is left wide open.
 */
const IS_IOS = isIOS();

function ImportReport() {
  const report = useApp((s) => s.importReport);
  if (!report) return null;
  const { summary } = report;
  return (
    <section className="card">
      <h3>
        {report.title} · {relativeTimeText(report.at, Date.now())}
      </h3>
      <p>{summaryText(summary)}</p>
      {summary.withoutRoute > 0 && (
        <p className="fineprint">
          Activities without a GPS route (treadmill runs, gym sessions, manual entries) cannot claim
          territory and are left out.
        </p>
      )}
      {summary.notes?.map((note, i) => (
        <p className="note" key={i}>
          <span className="skipped-name">{note.name}</span> {note.text}.
        </p>
      ))}
      {summary.skippedCount > 0 && (
        <details className="more">
          <summary>
            {summary.skippedCount.toLocaleString()} file{summary.skippedCount === 1 ? '' : 's'}{' '}
            could not be used
          </summary>
          <ul className="skipped">
            {summary.skipped.map((skip, i) => (
              <li key={i}>
                <span className="skipped-name">{skip.name}</span>
                <span>{skip.reason}</span>
              </li>
            ))}
          </ul>
          {summary.skippedCount > summary.skipped.length && (
            <p className="fineprint">
              …and {(summary.skippedCount - summary.skipped.length).toLocaleString()} more.
            </p>
          )}
        </details>
      )}
      <button className="btn quiet small" onClick={dismissImportReport}>
        Hide
      </button>
    </section>
  );
}

/**
 * The everyday case once the history is in: one new run. Open for someone who has runs already;
 * folded away on a first visit, where the whole history further down is what is wanted.
 */
function LatestRun({ open, health }: { open: boolean; health: boolean }) {
  return (
    <details className="more recipe" open={open}>
      <summary>Adding just your latest run</summary>
      <ol className="steps">
        <li>
          On <strong>strava.com</strong> (the website in your browser, not the Strava app) open the
          run, press the <strong>…</strong> button and choose <strong>Export GPX</strong>.
        </li>
        <li>
          Press <strong>Choose files</strong> below and pick the file that was saved.
        </li>
      </ol>
      <p className="fineprint">
        If your phone&rsquo;s browser does not show that button, asking it for the desktop version
        of the site may bring it up.
      </p>
      {health ? (
        <p className="fineprint">
          Recorded with an Apple Watch, or with an app that saves to Health? Then there is nothing
          to do: Apple Health above brings the run in by itself.
        </p>
      ) : (
        <p className="fineprint">
          Not on Strava? Apple&rsquo;s Fitness and Health apps cannot save a single workout as a
          file. Repeat the Health export further down (it only adds the runs that are not here yet),
          or use an app that saves a workout as a GPX or FIT file.
        </p>
      )}
    </details>
  );
}

export function AddPanel() {
  const input = useRef<HTMLInputElement>(null);
  const busy = useApp((s) => s.job !== null);
  const demo = useApp((s) => hasDemo(s));
  const hasRuns = useApp((s) => s.activities.length > 0);
  // The iPhone app reads Apple Health directly; everywhere else the export file is the way in.
  const health = useApp((s) => s.health.available);

  return (
    <Sheet title="Add runs">
      <InstallHint />
      <HealthSection />
      <section className="card">
        <h3>Files</h3>
        <LatestRun open={hasRuns && !health} health={health} />
        <button className="dropzone" onClick={() => input.current?.click()} disabled={busy}>
          <IconUpload size={26} />
          <span className="dropzone-title">
            Choose files{IS_IOS ? '' : ' or drop them anywhere'}
          </span>
          <span className="dropzone-sub">
            GPX, TCX or FIT (also .gz) · a Strava export .zip · an Apple Health export .zip · a
            Rilling backup
          </span>
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          {...(IS_IOS
            ? {}
            : { accept: '.gpx,.tcx,.fit,.gz,.zip,.json,application/zip,application/gzip' })}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            void importFiles(files);
          }}
        />
        <p className="fineprint">
          Files are read here on your device and never uploaded. Runs you already have are
          recognised and skipped: importing a whole export again only adds the runs that are not
          here yet.
        </p>
      </section>

      <ImportReport />
      <StravaSection />

      <section className="card">
        <h3>Your whole Strava history, free</h3>
        <ol className="steps">
          <li>
            On strava.com open{' '}
            <strong>Settings → My Account → Download or Delete Your Account → Get Started</strong>{' '}
            and press <strong>Request Your Archive</strong>. (Nothing is deleted.)
          </li>
          <li>Strava emails a download link, usually within a few hours.</li>
          <li>
            Choose the downloaded <code>export_….zip</code> above. No need to unzip it.
          </li>
        </ol>
        <p className="fineprint">
          This carries every run at full GPS detail, needs no subscription, and stays in Rilling for
          good.
        </p>
      </section>

      {!health && (
        <section className="card">
          <h3>Apple Health and Fitness</h3>
          <p>
            {isNative()
              ? 'This device has no Apple Health of its own, so workouts recorded with an Apple Watch come in through the export Apple offers on the iPhone:'
              : 'Apple gives websites no way to read Fitness data directly, so workouts recorded with an Apple Watch come in through Apple’s own export:'}
          </p>
          <ol className="steps">
            <li>
              On your iPhone open <strong>Health</strong>, tap your picture (top right), then{' '}
              <strong>Export All Health Data</strong>. It can take a few minutes.
            </li>
            <li>
              Pick <strong>Save to Files</strong>, then choose that <code>export.zip</code> above.
            </li>
          </ol>
          <p className="fineprint">
            Only workout routes are read; the rest of the health archive is ignored and nothing
            leaves the phone. Doing the export again later only adds the workouts that are not here
            yet. For hands-off updates instead, let the Strava app import from Health (Strava →
            Settings → Applications, Services, and Devices → Health → Automatic Uploads) and connect
            Strava here.
          </p>
        </section>
      )}

      <section className="card">
        <h3>Demo</h3>
        <p>
          Fourteen made-up runs around Manhattan&rsquo;s Upper West Side, to see how it all works.
        </p>
        <div className="row">
          {demo ? (
            <button className="btn" onClick={() => void removeDemo()} disabled={busy}>
              Remove demo runs
            </button>
          ) : (
            <button className="btn" onClick={() => void loadDemo()} disabled={busy}>
              Load demo runs
            </button>
          )}
        </div>
      </section>
    </Sheet>
  );
}
