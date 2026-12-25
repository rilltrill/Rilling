import { useEffect, useRef, useState } from 'react';
import { ALL_SPORTS, DEFAULT_LOOP_PARAMS, type LoopParams, type Sport } from '../core/types';
import {
  deleteEverything,
  exportBackup,
  exportGeoJSON,
  importFiles,
  storageUse,
  updateSettings,
  type StorageUse,
} from '../data/actions';
import { isNative } from '../data/platform';
import { MAX_GAP_M, MAX_MIN_AREA_M2, TERRITORY_COLORS } from '../data/settings';
import { useApp } from '../data/store';
import { SPORT_PLURAL, areaText, shortLengthText } from './format';
import { IconCheck, IconDownload, IconTrash, IconUpload } from './icons';
import { Sheet } from './Sheet';

const MIN_AREAS = [0, 250, 500, 1000, 2500, 5000, 10_000, MAX_MIN_AREA_M2];

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          className={value === o.value ? 'on' : ''}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A slider that shows its value while dragged and commits shortly after it stops moving. */
function Slider({
  label,
  hint,
  min,
  max,
  step,
  value,
  format,
  onCommit,
}: {
  label: string;
  hint: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format: (v: number) => string;
  onCommit: (v: number) => void;
}) {
  const [local, setLocal] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => setLocal(value), [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <label className="slider">
      <span className="slider-head">
        <span>{label}</span>
        <output>{format(local)}</output>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={local}
        onChange={(e) => {
          const v = Number(e.target.value);
          setLocal(v);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => onCommit(v), 350);
        }}
      />
      <span className="fineprint">{hint}</span>
    </label>
  );
}

function megabytes(bytes: number): string {
  return bytes < 1_048_576
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export function SettingsPanel() {
  const settings = useApp((s) => s.settings);
  const runCount = useApp((s) => s.activities.length);
  const persistent = useApp((s) => s.persistent);
  const storageError = useApp((s) => s.storageError);
  const stravaConnected = useApp((s) => s.strava.connected);
  const healthConnected = useApp((s) => s.health.connected);
  const [use, setUse] = useState<StorageUse | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const restoreInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void storageUse().then(setUse);
  }, [runCount]);

  const rules = settings.loopParams;
  const setRule = (patch: Partial<LoopParams>) =>
    updateSettings({ loopParams: { ...rules, ...patch } });
  const toggleSport = (sport: Sport) => {
    const on = settings.countedSports.includes(sport);
    if (on && settings.countedSports.length === 1) return; // something has to count
    updateSettings({
      countedSports: on
        ? settings.countedSports.filter((s) => s !== sport)
        : [...settings.countedSports, sport],
    });
  };
  // A value between two steps shows as the next step up; one beyond the last, as the last.
  const areaStep = MIN_AREAS.findIndex((a) => a >= rules.minAreaM2);
  const areaIndex = areaStep < 0 ? MIN_AREAS.length - 1 : areaStep;
  const isDefault =
    rules.gapM === DEFAULT_LOOP_PARAMS.gapM &&
    rules.finishSnapM === DEFAULT_LOOP_PARAMS.finishSnapM &&
    rules.minAreaM2 === DEFAULT_LOOP_PARAMS.minAreaM2;

  return (
    <Sheet title="Settings">
      <section className="card">
        <h3>Look</h3>
        <div className="setting">
          <span>Territory colour</span>
          <div className="swatches" role="group" aria-label="Territory colour">
            {TERRITORY_COLORS.map((c) => (
              <button
                key={c.value}
                className={`swatch-btn${settings.color === c.value ? ' on' : ''}`}
                style={{ background: c.value }}
                aria-label={c.name}
                aria-pressed={settings.color === c.value}
                title={c.name}
                onClick={() => updateSettings({ color: c.value })}
              >
                {settings.color === c.value && <IconCheck size={16} />}
              </button>
            ))}
          </div>
        </div>
        <div className="setting">
          <span>Map</span>
          <Segmented
            label="Map"
            value={settings.mapTheme}
            options={[
              { value: 'dark', label: 'Dark' },
              { value: 'light', label: 'Light' },
            ]}
            onChange={(mapTheme) => updateSettings({ mapTheme })}
          />
        </div>
        <div className="setting">
          <span>Units</span>
          <Segmented
            label="Units"
            value={settings.units}
            options={[
              { value: 'metric', label: 'km' },
              { value: 'imperial', label: 'miles' },
            ]}
            onChange={(units) => updateSettings({ units })}
          />
        </div>
      </section>

      <section className="card">
        <h3>What claims territory</h3>
        <div className="chips" role="group" aria-label="Activities that claim territory">
          {ALL_SPORTS.map((sport) => {
            const on = settings.countedSports.includes(sport);
            return (
              <button
                key={sport}
                className={`chip${on ? ' on' : ''}`}
                aria-pressed={on}
                onClick={() => toggleSport(sport)}
              >
                {SPORT_PLURAL[sport]}
              </button>
            );
          })}
        </div>
        <p className="fineprint">
          Everything else still shows on the map as a faint route, it just claims nothing.
        </p>
      </section>

      <section className="card">
        <h3>What counts as a loop</h3>
        <Slider
          label="Start and finish"
          hint="Finish within this distance of where you started and the loop is closed for you with a straight line, unless that line would only cut a corner (the route already leads from one to the other by a short way). Then the last stretch straight on to ground you had already covered can be joined instead, up to half this distance."
          min={0}
          max={300}
          step={10}
          value={rules.finishSnapM}
          format={(v) => (v === 0 ? 'must meet' : shortLengthText(v, settings.units))}
          onCommit={(finishSnapM) => setRule({ finishSnapM })}
        />
        <Slider
          label="Near misses"
          hint={`Two parts of a route passing this close count as touching: the other pavement, a corner cut, GPS wobble. Neighbouring loops this close are joined into one patch, street included. The price: a loop has to be a little wider than this, and never less than about ${shortLengthText(21, settings.units)}, to claim anything. So keep it below the width of your narrowest block.`}
          min={5}
          max={MAX_GAP_M}
          step={1}
          value={rules.gapM}
          format={(v) => shortLengthText(v, settings.units)}
          onCommit={(gapM) => setRule({ gapM })}
        />
        <Slider
          label="Smallest loop"
          hint="Loops around less ground than this are ignored (laps of a traffic island, GPS scribbles at a red light). Raising it also clears away thin slivers along a street you ran out and back on with poor GPS."
          min={0}
          max={MIN_AREAS.length - 1}
          step={1}
          value={areaIndex}
          format={(i) =>
            MIN_AREAS[i] === 0 ? 'any size' : areaText(MIN_AREAS[i] ?? 0, settings.units)
          }
          onCommit={(i) => setRule({ minAreaM2: MIN_AREAS[i] ?? DEFAULT_LOOP_PARAMS.minAreaM2 })}
        />
        <button
          className="btn quiet small"
          disabled={isDefault}
          onClick={() => updateSettings({ loopParams: { ...DEFAULT_LOOP_PARAMS } })}
        >
          Back to the standard rules
        </button>
        <p className="fineprint">
          Changing a rule re-reads every run, so the whole territory follows.
        </p>
      </section>

      <section className="card">
        <h3>Your data</h3>
        <p>
          {runCount.toLocaleString()} run{runCount === 1 ? '' : 's'} on this device
          {use?.usedBytes ? `, using about ${megabytes(use.usedBytes)}` : ''}. Nothing is stored
          anywhere else, so a backup file is the only copy that survives{' '}
          {isNative() ? 'deleting the app' : 'clearing your browser'} or losing the phone.
        </p>
        {storageError && <p className="error-text">Storage is not working: {storageError}</p>}
        {persistent === false && !storageError && !isNative() && (
          <p className="fineprint">
            This browser has not promised to keep the data if the device runs low on space.
            Installing Rilling to your home screen, or simply using it regularly, makes that far
            less likely. A backup makes it not matter.
          </p>
        )}
        <div className="row">
          <button className="btn" onClick={() => void exportBackup()} disabled={runCount === 0}>
            <IconDownload size={18} /> Save a backup
          </button>
          <button className="btn" onClick={() => restoreInput.current?.click()}>
            <IconUpload size={18} /> Restore
          </button>
          <button className="btn" onClick={() => void exportGeoJSON()} disabled={runCount === 0}>
            <IconDownload size={18} /> Territory as GeoJSON
          </button>
        </div>
        <input
          ref={restoreInput}
          type="file"
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            void importFiles(files);
          }}
        />
        {confirmDelete && stravaConnected && (
          <p className="note">
            Strava stays connected, so the runs synced from it come back at the next sync. To keep
            them away, disconnect first under Add runs &rarr; Strava.
          </p>
        )}
        {confirmDelete && healthConnected && (
          <p className="note">
            Apple Health stays connected, so its workouts are read again the next time you open
            Rilling. To keep them away, disconnect first under Add runs &rarr; Apple Health.
          </p>
        )}
        <div className="row">
          {confirmDelete ? (
            <>
              <button
                className="btn danger"
                onClick={() => {
                  setConfirmDelete(false);
                  void deleteEverything();
                }}
              >
                <IconTrash size={18} /> Yes, delete all {runCount.toLocaleString()} runs
              </button>
              <button className="btn quiet" onClick={() => setConfirmDelete(false)}>
                Keep them
              </button>
            </>
          ) : (
            <button
              className="btn quiet"
              onClick={() => setConfirmDelete(true)}
              disabled={runCount === 0}
            >
              <IconTrash size={18} /> Delete all runs
            </button>
          )}
        </div>
      </section>

      <section className="card">
        <h3>About</h3>
        <p>
          Rilling is a single web page with no server behind it. Your runs are read, stored and
          drawn on this device. The only things fetched from the internet are the background map
          (from OpenFreeMap, which sees the area you look at, as any map does) and, if you connect
          it, your own activities from Strava.
        </p>
        <p className="fineprint">
          Map data © OpenStreetMap contributors. Rilling is not affiliated with Strava, Apple or
          INTVL.
        </p>
      </section>
    </Sheet>
  );
}
